import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import z from "@deepseek-ai/schemastery";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import os from "node:os";
import { parse } from "yaml";
import { createHash, randomUUID } from "node:crypto";
import { inflateRawSync } from "node:zlib";
//#region src/host-plumbing.ts
/**
* Shared plumbing for the whaletv-workbench host half: exec/git helpers,
* JSON request/response, atomic-ish config paths and package facts. Split
* out of index.ts in v0.8.0 (P4-25).
*/
/** Plugin id — matches the package name and the client bundle graph row. */
const CLIENT_ID = "whaletv-workbench";
/** This package's root directory (lib/index.js → lib → package root). */
const PACKAGE_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
/** Output captured per update step, truncated so JSON responses stay small. */
const MAX_STEP_OUTPUT = 32e3;
const execFileAsync = promisify(execFile);
/**
* pnpm 11 propagates its own workspace flags as `NPM_CONFIG_*` env vars
* (chiefly `NPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS`), which npm 11
* warns about as an unknown env config. Strip the known offenders before
* spawning any child so the noise never leaks into the plugin's captured
* output. Only pnpm's own subprocesses need this var; dropping it at the
* boundary does not disable the pnpm feature — pnpm still honors its
* pnpm-workspace.yaml / .npmrc config sources inside the child.
*
* Also force git into non-interactive mode: our plugin subprocess has no
* tty, so any credential prompt (git-credential-manager, ask-pass) hangs or
* crashes. Setting `GIT_TERMINAL_PROMPT=0` + `GCM_INTERACTIVE=Never` makes
* git fail fast with a readable "could not read Username" message when a
* private repo needs auth that isn't already cached.
*/
const NOISY_NPM_ENV_VARS = ["NPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS", "npm_config_manage_package_manager_versions"];
function sanitizedEnv() {
	const env = { ...process.env };
	for (const key of NOISY_NPM_ENV_VARS) delete env[key];
	env.GIT_TERMINAL_PROMPT = "0";
	env.GCM_INTERACTIVE = "Never";
	return env;
}
/** $DSH_HOME resolution, matching what the launcher and other bundles use. */
const DSH_HOME = process.env.DSH_HOME ?? join(os.homedir(), ".dsh");
/** Workbench-owned state directory (installed-skill registry, workbench.json). */
const WORKBENCH_STATE_DIR = join(DSH_HOME, "whaletv-workbench");
/**
* Resolve spawn options for this platform: npm/pnpm are .cmd shims on
* Windows and must run through the shell; git.exe spawns directly.
* @param command - bare command name (git / pnpm).
* @returns the execFile options for one invocation.
*/
function spawnOptions(command) {
	return { shell: process.platform === "win32" && (command === "pnpm" || command === "npm") };
}
/**
* Run one command; returns merged trimmed output. Defaults cwd to this
* plugin's package dir (where git operations for self-update live), but the
* skill-import route overrides cwd so clones happen in the staging root.
*/
async function run(command, args, cwd = PACKAGE_DIR) {
	try {
		const result = await execFileAsync(command, args, {
			cwd,
			windowsHide: true,
			maxBuffer: 4194304,
			env: sanitizedEnv(),
			...spawnOptions(command)
		});
		return `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
	} catch (error) {
		const failure = error;
		const output = `${failure.stdout ?? ""}${failure.stderr ?? ""}`.trim();
		const detail = failure.message ?? String(error);
		throw new Error(output === "" ? detail : `${output}\n${detail}`);
	}
}
/** git output, or undefined when the directory is not a git work tree. */
async function git(args) {
	try {
		return await run("git", args);
	} catch {
		return;
	}
}
/** Trim one step's captured output to the response budget. */
function truncate(output) {
	if (output.length <= 32e3) return output;
	return `${output.slice(0, MAX_STEP_OUTPUT)}\n… (已截断)`;
}
/**
* Collect a request body with a size cap. Resolves the parsed JSON; rejects
* with a readable message on oversize / stream errors / malformed JSON.
* @param req - the incoming request.
* @param maxBytes - upper bound for this specific request.
*/
function readJsonBody(req, maxBytes) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		let settled = false;
		const fail = (message) => {
			if (settled) return;
			settled = true;
			reject(new Error(message));
		};
		req.on("data", (chunk) => {
			size += chunk.length;
			if (size > maxBytes) {
				fail(`请求体过大（超过 ${maxBytes / 1024}KB）`);
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			if (settled) return;
			settled = true;
			try {
				resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
			} catch {
				reject(/* @__PURE__ */ new Error("请求体不是合法的 JSON"));
			}
		});
		req.on("error", () => {
			fail("读取请求体失败");
		});
	});
}
/**
* Trim a string field: non-strings and blank strings collapse to undefined
* (the field is dropped from the persisted item).
*/
function cleanString(value) {
	if (typeof value !== "string") return void 0;
	const trimmed = value.trim();
	return trimmed === "" ? void 0 : trimmed;
}
/** Read this package's version from its manifest. */
function readVersion() {
	try {
		return JSON.parse(readFileSync(join(PACKAGE_DIR, "package.json"), "utf8")).version ?? "unknown";
	} catch {
		return "unknown";
	}
}
/** Send one JSON response with a UTF-8 content type. */
function sendJson(res, status, body) {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Content-Length": Buffer.byteLength(payload),
		"Cache-Control": "no-cache"
	});
	res.end(payload);
}
//#endregion
//#region src/pnpm-approval.ts
/**
* pnpm build-approval plumbing for the tarball update channel (v0.8.10).
*
* pnpm ≥10 refuses lifecycle scripts of dependencies by default, and pnpm 11
* additionally treats a **git-hosted** dependency as needing a "prepare": the
* profile must carry an explicit approval, or `pnpm add github:...` dies with
*
*   [ERR_PNPM_IGNORED_BUILDS] Ignored build scripts:
*     whaletv-workbench@https://codeload.github.com/.../tar.gz/<sha>
*   Run "pnpm approve-builds" ...
*
*   [ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED] ... Add the package to "allowBuilds":
*     whaletv-workbench@git+https://github.com/...git#<sha>: true
*
* The approval key is pinned to the fetched commit, so every new release asks
* for a new key — a one-time manual `pnpm approve-builds` never unblocks the
* next update. This module extracts the key pnpm itself printed and merges it
* into the profile's `pnpm-workspace.yaml`, so the in-panel update keeps
* working without the user editing pnpm config by hand.
*
* This package ships a prebuilt `lib/`, so it genuinely needs no build step:
* the update command also skips lifecycle scripts for that reason.
*/
/** Our package name — only our own keys are ever approved. */
const PACKAGE_NAME = "whaletv-workbench";
/**
* Extract the approval keys pnpm demanded for THIS package from its refusal
* message. Covers both shapes pnpm prints: the tarball URL form that
* `ERR_PNPM_IGNORED_BUILDS` lists, and the `git+…#<sha>` form that
* `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED` asks to put into `allowBuilds`.
*
* @param message - the captured pnpm stderr/stdout.
* @returns unique keys, empty when the message was not an approval refusal.
*/
function approvalKeysFor(message) {
	const keys = (message.match(new RegExp(`${PACKAGE_NAME}@[^\\s,;)\\]"']+`, "g")) ?? []).map((key) => key.replace(/[.,;:]+$/, "")).filter((key) => key.includes("://"));
	return [...new Set(keys)];
}
/** Quote a value as a YAML double-quoted scalar. */
function yamlQuote(value) {
	return `"${value.replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`;
}
/**
* Merge build approvals into the profile's `pnpm-workspace.yaml`.
*
* Both spellings are written because pnpm split them across versions:
* `onlyBuiltDependencies` (the name-level list `pnpm approve-builds` writes on
* pnpm 10/early 11) and `allowBuilds` (the commit-pinned map newer pnpm
* demands). Unknown keys are ignored by the other version, and nothing is ever
* removed — an existing file keeps every line it had.
*
* @param profileDir - the dsh profile directory owning the install.
* @param keys - commit-pinned keys from `approvalKeysFor`.
* @returns whether the file changed, and an error when it could not be written.
*/
function grantBuildApproval(profileDir, keys) {
	const file = join(profileDir, "pnpm-workspace.yaml");
	try {
		const original = existsSync(file) ? readFileSync(file, "utf8") : "";
		let next = original;
		const newline = (text) => text === "" || text.endsWith("\n") ? "" : "\n";
		if (!/^onlyBuiltDependencies:/m.test(next)) next += `${newline(next)}onlyBuiltDependencies:\n  - ${PACKAGE_NAME}\n`;
		else if (!/^\s*-\s*"?whaletv-workbench"?\s*$/m.test(next)) next = next.replace(/^(onlyBuiltDependencies:[^\n]*\n)/m, `$1  - ${PACKAGE_NAME}\n`);
		const wanted = keys.map((key) => `  ${yamlQuote(key)}: true`);
		if (wanted.length > 0) {
			if (!/^allowBuilds:/m.test(next)) next += `${newline(next)}allowBuilds:\n${wanted.join("\n")}\n`;
			else {
				const missing = wanted.filter((line) => !next.includes(line.trim()));
				if (missing.length > 0) next = next.replace(/^(allowBuilds:[^\n]*\n)/m, `$1${missing.join("\n")}\n`);
			}
		}
		if (next === original) return {
			ok: true,
			changed: false
		};
		if (original !== "") writeFileSync(`${file}.whaletv.bak`, original, "utf8");
		const tmp = `${file}.${process.pid}.tmp`;
		writeFileSync(tmp, next, "utf8");
		renameSync(tmp, file);
		return {
			ok: true,
			changed: true
		};
	} catch (error) {
		return {
			ok: false,
			changed: false,
			error: error instanceof Error ? error.message : String(error)
		};
	}
}
/**
* Locate the dsh profile directory that owns this install.
*
* The old derivation (`packageDir/../..`) only holds for the flat
* `node_modules/<pkg>` layout; under a `link:`/junction install it points at
* the checkout's grandparent. Two robust sources instead:
*   1. a `node_modules/<pkg>` parent whose grandparent is a profile;
*   2. any profile under `$DSH_HOME/profiles` that lists this package as a
*      dependency (the link: case).
*
* @param packageDir - this package's root (the Host half's PACKAGE_DIR).
* @param dshHome - resolved $DSH_HOME.
* @returns the profile directory, or undefined when none can be proven.
*/
function resolveProfileDir(packageDir, dshHome) {
	const pkgParent = dirname(packageDir);
	if (basename(pkgParent) === "node_modules") {
		const candidate = dirname(pkgParent);
		if (existsSync(join(candidate, "package.json"))) return candidate;
	}
	try {
		const profilesRoot = join(dshHome, "profiles");
		for (const entry of readdirSync(profilesRoot)) {
			const candidate = join(profilesRoot, entry);
			const manifest = join(candidate, "package.json");
			if (!existsSync(manifest)) continue;
			if (JSON.parse(readFileSync(manifest, "utf8")).dependencies?.[PACKAGE_NAME] !== void 0) return candidate;
		}
	} catch {}
}
/**
* Whether a pnpm failure is the build-approval refusal (as opposed to a
* network or lockfile error), so the caller knows a retry can help.
* @param message - captured pnpm output.
*/
function isBuildApprovalRefusal(message) {
	return /ERR_PNPM_IGNORED_BUILDS|ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED|approve-builds|allowBuilds|needs to execute build scripts/i.test(message);
}
//#endregion
//#region src/semver.ts
/**
* Parse `x.y.z[-pre.release][+build]` into comparable parts. Missing numeric
* fields default to 0; build metadata is stripped (it never affects order).
* Non-numeric or absent cores collapse to zeros so a malformed string simply
* sorts as the lowest possible release rather than throwing.
*/
function parseVersion(value) {
	const withoutBuild = value.split("+", 1)[0] ?? "";
	const dash = withoutBuild.indexOf("-");
	const core = dash === -1 ? withoutBuild : withoutBuild.slice(0, dash);
	const pre = dash === -1 ? "" : withoutBuild.slice(dash + 1);
	const [major = 0, minor = 0, patch = 0] = core.split(".").map((part) => Number.parseInt(part, 10) || 0);
	return {
		major,
		minor,
		patch,
		prerelease: pre === "" ? [] : pre.split(".")
	};
}
/** Whether an identifier is a pure non-negative integer (numeric per SemVer §11). */
function isNumericIdentifier(identifier) {
	return /^\d+$/.test(identifier);
}
/**
* Compare two pre-release identifier lists per SemVer §11.
*   - An empty list (a release) always ranks HIGHER than a non-empty one.
*   - Numeric identifiers compare numerically; `rc.2` < `rc.10`.
*   - Numeric identifiers always rank lower than alphanumeric ones.
*   - A longer list ranks higher when all earlier identifiers are equal.
* @returns 1 when `a` > `b`, -1 when `a` < `b`, 0 when equal.
*/
function comparePrerelease(a, b) {
	if (a.length === 0 && b.length === 0) return 0;
	if (a.length === 0) return 1;
	if (b.length === 0) return -1;
	const shared = Math.min(a.length, b.length);
	for (let i = 0; i < shared; i++) {
		const ai = a[i];
		const bi = b[i];
		if (ai === bi) continue;
		const aNumeric = isNumericIdentifier(ai);
		const bNumeric = isNumericIdentifier(bi);
		if (aNumeric && bNumeric) {
			const diff = Number.parseInt(ai, 10) - Number.parseInt(bi, 10);
			if (diff !== 0) return diff > 0 ? 1 : -1;
			continue;
		}
		if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
		return ai > bi ? 1 : -1;
	}
	if (a.length === b.length) return 0;
	return a.length > b.length ? 1 : -1;
}
/**
* Whether `latest` is strictly newer than `installed` under SemVer precedence.
*
* Fixes the pre-release boundary the lexical comparison got wrong:
*   - `1.0.0-rc.2` vs `1.0.0-rc.10` → rc.10 is newer (numeric, not lexical);
*   - `1.0.0` vs `1.0.0-rc.1`      → the release is newer than its rc.
*/
function isSemverGt(latest, installed) {
	const l = parseVersion(latest);
	const i = parseVersion(installed);
	if (l.major !== i.major) return l.major > i.major;
	if (l.minor !== i.minor) return l.minor > i.minor;
	if (l.patch !== i.patch) return l.patch > i.patch;
	return comparePrerelease(l.prerelease, i.prerelease) > 0;
}
/**
* Pull the semver `version` field out of a package.json document, accepting
* only a well-formed `x.y.z[…]` value. Malformed JSON or a non-string /
* non-semver field yields undefined so the probe chain moves to the next
* source rather than trusting garbage.
*/
function parseVersionField(packageJson) {
	try {
		const version = JSON.parse(packageJson).version;
		return typeof version === "string" && /^\d+\.\d+\.\d+/.test(version) ? version : void 0;
	} catch {
		return;
	}
}
//#endregion
//#region src/update.ts
/**
* Self-update domain (roadmap P1): git-checkout pipeline, tarball channel
* (direct `pnpm add github:<repo>` since v0.8.1), version probe fallback
* chain, history, skip-marker state and rollback. Split out of index.ts in
* v0.8.0.
*/
/** Rolling self-update history (roadmap P1-9): the last N update attempts. */
const UPDATE_HISTORY_PATH = join(WORKBENCH_STATE_DIR, "updates.json");
const MAX_HISTORY_ENTRIES = 20;
/** How many incoming commits the update checker lists. */
const MAX_CHECK_COMMITS = 20;
/**
* Small update-checker state (roadmap P1-10): the skipped upstream head.
* Host-owned JSON for the same reason as installed-skills.json — the 0.1.7
* settings document is schema-projected from Config and is no place for
* runtime bookkeeping.
*/
const UPDATE_STATE_PATH = join(WORKBENCH_STATE_DIR, "update-state.json");
/**
* Run the self-update pipeline and record the attempt into the rolling
* history (roadmap P1-9). Never throws: every failure returns an
* actionable { ok: false, error } result. History writes are best-effort —
* a broken updates.json must never turn a good update into a panel error.
*/
async function runUpdate(ctx, updateRepo) {
	const startedAt = /* @__PURE__ */ new Date();
	const result = await runUpdatePipeline(ctx, updateRepo);
	setStage(result.ok ? "done" : "failed", result.ok ? "更新流程结束" : `更新失败：${result.error ?? "未知错误"}`);
	appendUpdateHistory({
		time: startedAt.toISOString(),
		ok: result.ok,
		...result.changed !== void 0 ? { changed: result.changed } : {},
		...result.rebuilt !== void 0 ? { rebuilt: result.rebuilt } : {},
		...result.needRestart !== void 0 ? { needRestart: result.needRestart } : {},
		...result.before !== void 0 ? { before: result.before } : {},
		...result.after !== void 0 ? { after: result.after } : {},
		...result.ok ? {} : { error: result.error }
	});
	return result;
}
/**
* Live stage of the running pipeline (roadmap ③). The panel polls it while an
* update is in flight, so a 30-second `pnpm add` is no longer a black box.
* Process-local on purpose: a restart clears it, and a fresh process has
* nothing running.
*/
const progress = {
	running: false,
	stage: "idle",
	detail: "空闲",
	startedAt: 0
};
/** Move the progress pointer (called between pipeline steps). */
function setStage(stage, detail) {
	progress.running = stage !== "idle" && stage !== "done" && stage !== "failed";
	progress.stage = stage;
	progress.detail = detail;
	if (progress.running && progress.startedAt === 0) progress.startedAt = Date.now();
	if (!progress.running) progress.startedAt = 0;
}
/** Snapshot for GET /update/progress. */
function readUpdateProgress() {
	return {
		ok: true,
		running: progress.running,
		stage: progress.stage,
		detail: progress.detail,
		...progress.running && progress.startedAt > 0 ? {
			startedAt: new Date(progress.startedAt).toISOString(),
			elapsedSeconds: Math.round((Date.now() - progress.startedAt) / 1e3)
		} : {}
	};
}
/** The update pipeline proper (no history side effects): git checkouts run
* pull → install → bundle → hot-inject; tarball installs (no .git) re-resolve
* the dependency with `pnpm add github:<repo>` (v0.8.1). */
async function runUpdatePipeline(ctx, updateRepo) {
	setStage("pull", "正在拉取远端提交…");
	const before = await git(["rev-parse", "HEAD"]);
	if (before === void 0) return runTarballUpdate(ctx, updateRepo);
	const remote = await git([
		"remote",
		"get-url",
		"origin"
	]);
	if (remote === void 0 || remote.trim() === "") return {
		ok: false,
		error: "未配置 git 远程仓库（origin）。请先执行 git remote add origin <仓库地址> 再重试。"
	};
	const libDrift = await git([
		"status",
		"--porcelain",
		"--",
		"lib"
	]);
	if (libDrift !== void 0 && libDrift.trim() !== "") await git([
		"checkout",
		"--",
		"lib"
	]);
	try {
		const pullOutput = await run("git", ["pull", "--ff-only"]);
		const after = await git(["rev-parse", "HEAD"]);
		const changed = after !== before;
		let installOutput = "";
		let bundleOutput = "";
		let rebuilt = false;
		if (changed) {
			setStage("install", "正在安装依赖（pnpm install）…");
			installOutput = await run("pnpm", ["install", "--no-frozen-lockfile"]);
			installOutput += `\n${await run(process.execPath, ["scripts/link-harness-deps.mjs"])}`;
			setStage("bundle", "正在重建 bundle（pnpm run bundle）…");
			bundleOutput = await run("pnpm", ["run", "bundle"]);
			setStage("inject", "正在热注入客户端 bundle…");
			ctx.clientModules.rebuilt(CLIENT_ID);
			rebuilt = true;
		}
		setStage("done", changed ? "更新完成" : "已是最新");
		const output = [
			`$ git pull --ff-only\n${pullOutput}`,
			changed ? `\n$ pnpm install\n${installOutput}` : "",
			changed ? `\n$ pnpm run bundle\n${bundleOutput}` : ""
		].filter((part) => part !== "").join("\n");
		let serverChanged = true;
		if (changed && before !== void 0 && after !== void 0) {
			const touched = await git([
				"diff",
				"--name-only",
				before,
				after,
				"--",
				"src/index.ts",
				"tsdown.config.ts",
				"package.json"
			]);
			serverChanged = touched === void 0 || touched.trim() !== "";
		}
		return {
			ok: true,
			changed,
			rebuilt,
			...before !== void 0 ? { before } : {},
			...after !== void 0 ? { after } : {},
			output: truncate(output),
			needRestart: changed && serverChanged
		};
	} catch (error) {
		return {
			ok: false,
			error: truncate(String(error instanceof Error ? error.message : error))
		};
	}
}
/**
* Fetch the update repo's default-branch package.json version (tarball update
* channel). Three sources are tried in order — mainland-China networks
* routinely block raw.githubusercontent.com while reaching api.github.com
* or the jsDelivr CDN, so the chain degrades instead of failing the check.
* Every attempt is recorded so a total failure can explain itself.
*
* Ref discipline: this repo's default branch is `main` (the dsh harness
* repo's is `master` — the first probe hardcoded /master/ and 404'd on all
* three sources). raw uses /HEAD/, the GitHub API omits ref, and jsDelivr
* pins @main explicitly because a version-less jsDelivr spec resolves the
* latest git TAG instead of the branch.
*/
async function fetchLatestTarballVersion(repo) {
	const attempts = [];
	const sources = [
		{
			name: "raw",
			url: `https://raw.githubusercontent.com/${repo}/HEAD/package.json`,
			parse: (body) => parseVersionField(body)
		},
		{
			name: "jsdelivr",
			url: `https://cdn.jsdelivr.net/gh/${repo}@main/package.json`,
			parse: (body) => parseVersionField(body)
		},
		{
			name: "api",
			url: `https://api.github.com/repos/${repo}/contents/package.json`,
			parse: (body) => {
				try {
					const envelope = JSON.parse(body);
					if (envelope.encoding !== "base64" || typeof envelope.content !== "string") return void 0;
					return parseVersionField(Buffer.from(envelope.content, "base64").toString("utf8"));
				} catch {
					return;
				}
			}
		}
	];
	for (const source of sources) {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 8e3);
		try {
			const response = await fetch(source.url, {
				signal: controller.signal,
				headers: {
					"User-Agent": "whaletv-workbench-update-check",
					Accept: "application/vnd.github+json"
				}
			});
			if (!response.ok) {
				attempts.push(`${source.url} -> HTTP ${response.status}`);
				continue;
			}
			const version = source.parse(await response.text());
			if (version !== void 0) return {
				version,
				attempts
			};
			attempts.push(`${source.url} -> 响应不含版本号`);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			attempts.push(`${source.url} -> ${message === "This operation was aborted" ? "超时(8s)" : message}`);
		} finally {
			clearTimeout(timer);
		}
	}
	return { attempts };
}
/**
* Tarball update (v0.7.4 → redesigned in v0.8.0, hardened in v0.8.10): run
* `pnpm add github:<repo>` directly in the profile directory. This bypasses
* the dsh plugin-manager's `installBundle` — which mis-reports a same-version
* re-add as `ambiguous-install` — and just does what we need: re-resolve the
* latest commit, update the lockfile, and hot-inject the client bundle.
*
* Two pnpm behaviours have to be handled for this to work on a host whose
* pnpm enforces the build allowlist (DSH Desktop bundles one):
*   - a git-hosted dependency is treated as needing a build, so the profile
*     must approve it — with a key pinned to the fetched commit, which means
*     every release needs a fresh approval;
*   - `--ignore-scripts` is correct for us anyway: this package ships a
*     prebuilt `lib/` and needs no lifecycle script at all.
* The refusal message names the key pnpm wants, so the update grants exactly
* that key and retries once instead of sending the user to `pnpm approve-builds`.
*/
async function runTarballUpdate(ctx, repo) {
	const spec = `github:${repo}`;
	const profileDir = resolveProfileDir(PACKAGE_DIR, DSH_HOME);
	if (profileDir === void 0) return {
		ok: false,
		tarball: true,
		error: "找不到安装本插件的 dsh profile 目录（$DSH_HOME/profiles 下没有声明该依赖的 profile）。请用 dsh 的插件管理器更新，或手动执行 pnpm add。"
	};
	const args = [
		"add",
		"--ignore-scripts",
		"--config.strict-dep-builds=false",
		spec
	];
	setStage("tarball", `正在通过 pnpm 安装 ${spec}（可能耗时数十秒）…`);
	const notes = [];
	try {
		let output;
		try {
			output = await run("pnpm", args, profileDir);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const keys = approvalKeysFor(message);
			if (!isBuildApprovalRefusal(message) || keys.length === 0) throw error;
			const granted = grantBuildApproval(profileDir, keys);
			if (!granted.ok) throw new Error(`${message}\n\n自动授权写入失败：${granted.error ?? "未知错误"}；请在 ${profileDir} 手动执行 pnpm approve-builds`);
			notes.push(`已在 ${join(profileDir, "pnpm-workspace.yaml")} 授权构建键：${keys.join("、")}${granted.changed ? "" : "（已存在）"}`);
			setStage("tarball", "已授权 pnpm 构建白名单，正在重试安装…");
			output = await run("pnpm", args, profileDir);
		}
		ctx.clientModules.rebuilt(CLIENT_ID);
		return {
			ok: true,
			tarball: true,
			needRestart: true,
			changed: true,
			output: truncate([
				`$ pnpm ${args.join(" ")} (cwd: ${profileDir})`,
				...notes,
				output,
				"",
				"已通过 pnpm 安装新版本；重启 dsh 后生效（面板顶栏「重启 dsh」可一键完成）。"
			].filter((part) => part !== "").join("\n"))
		};
	} catch (error) {
		const message = String(error instanceof Error ? error.message : error);
		return {
			ok: false,
			tarball: true,
			error: truncate(`pnpm add ${spec} 失败：${message}${isBuildApprovalRefusal(message) ? `\n\n该 profile 的 pnpm 要求为 git 依赖授权构建脚本。可在 profile 目录（${profileDir}）执行 \`pnpm approve-builds\`，或手动运行：pnpm add --ignore-scripts ${spec}` : ""}`)
		};
	}
}
/**
* Update checker (roadmap P1-8): fetch the origin remote and compare HEAD
* against its upstream — ahead/behind counts plus the newest incoming commit
* subjects — without touching the working tree. `skippedHead` is the user's
* skip marker; when the remote head equals it the result is flagged so the
* panel can show "skipped" instead of nagging. Never throws.
*/
async function runUpdateCheck(skippedHead, updateRepo) {
	const branch = await git([
		"rev-parse",
		"--abbrev-ref",
		"HEAD"
	]);
	if (branch === void 0) {
		const installedVersion = readVersion();
		const probe = await fetchLatestTarballVersion(updateRepo);
		if (probe.version === void 0) return {
			ok: false,
			upToDate: false,
			tarball: true,
			installedVersion,
			error: `无法获取最新版本信息。构建=${readVersion()}；目录=${PACKAGE_DIR}；探测：${probe.attempts.join(" ｜ ")}`
		};
		return {
			ok: true,
			upToDate: !isSemverGt(probe.version, installedVersion),
			tarball: true,
			installedVersion,
			latestVersion: probe.version
		};
	}
	let upstream = branch === "HEAD" ? void 0 : await git([
		"rev-parse",
		"--abbrev-ref",
		"--symbolic-full-name",
		"@{u}"
	]);
	if (upstream === void 0 || upstream.trim() === "") upstream = `origin/${branch}`;
	try {
		await run("git", [
			"fetch",
			"--quiet",
			upstream.includes("/") ? upstream.slice(0, upstream.indexOf("/")) : "origin"
		]);
	} catch (error) {
		return {
			ok: false,
			upToDate: false,
			branch,
			upstream,
			error: truncate(`git fetch 失败：${String(error instanceof Error ? error.message : error)}`)
		};
	}
	const behindOut = await git([
		"rev-list",
		"--count",
		`HEAD..${upstream}`
	]);
	const aheadOut = await git([
		"rev-list",
		"--count",
		`${upstream}..HEAD`
	]);
	const behind = behindOut === void 0 ? void 0 : Number.parseInt(behindOut.trim(), 10);
	const ahead = aheadOut === void 0 ? void 0 : Number.parseInt(aheadOut.trim(), 10);
	if (behind === void 0 || Number.isNaN(behind) || ahead === void 0 || Number.isNaN(ahead)) return {
		ok: false,
		upToDate: false,
		branch,
		upstream,
		error: "无法比较本地与远端（git rev-list 失败）——请确认分支 upstream 有效。"
	};
	const commits = [];
	if (behind > 0) {
		const logOutput = await git([
			"log",
			"--oneline",
			"--no-decorate",
			`-${Math.min(behind, MAX_CHECK_COMMITS)}`,
			`HEAD..${upstream}`
		]);
		for (const line of (logOutput ?? "").split("\n")) {
			const trimmed = line.trim();
			if (trimmed === "") continue;
			const split = trimmed.indexOf(" ");
			commits.push(split > 0 ? {
				sha: trimmed.slice(0, split),
				subject: trimmed.slice(split + 1)
			} : {
				sha: trimmed,
				subject: trimmed
			});
		}
	}
	const remoteHead = behind > 0 ? (await git([
		"rev-parse",
		"--short",
		upstream
	]))?.trim() : void 0;
	const marker = skippedHead.trim();
	return {
		ok: true,
		branch,
		upstream,
		upToDate: behind === 0,
		behind,
		ahead,
		...remoteHead !== void 0 && remoteHead !== "" ? { remoteHead } : {},
		...commits.length > 0 ? { commits } : {},
		...marker !== "" && remoteHead !== void 0 && remoteHead !== "" && remoteHead === marker ? { skipped: true } : {}
	};
}
/** Read the rolling update history; a missing/corrupt file is simply empty. */
function readUpdateHistory() {
	try {
		const parsed = JSON.parse(readFileSync(UPDATE_HISTORY_PATH, "utf8"));
		if (parsed === null || typeof parsed !== "object" || !Array.isArray(parsed.entries)) return [];
		return parsed.entries.filter((entry) => {
			return entry !== null && typeof entry === "object" && typeof entry.time === "string" && typeof entry.ok === "boolean";
		});
	} catch {
		return [];
	}
}
/** Append one attempt to the rolling history (newest first), capped, atomic. */
function appendUpdateHistory(entry) {
	try {
		const entries = [entry, ...readUpdateHistory()].slice(0, MAX_HISTORY_ENTRIES);
		mkdirSync(WORKBENCH_STATE_DIR, { recursive: true });
		const tmp = `${UPDATE_HISTORY_PATH}.${process.pid}.${Date.now()}.tmp`;
		writeFileSync(tmp, `${JSON.stringify({ entries }, null, 2)}\n`, "utf8");
		renameSync(tmp, UPDATE_HISTORY_PATH);
	} catch {}
}
/**
* Roll the working tree back to the state before the last successful update
* (roadmap P1-9): reset --hard to that entry's `before` SHA, rebuild the
* bundle, and hot-inject. Refuses a dirty worktree — a reset would destroy
* local edits. Never throws.
*/
async function runUpdateRollback(ctx) {
	const lastOk = readUpdateHistory().find((entry) => entry.ok === true && entry.changed === true && typeof entry.before === "string");
	if (lastOk === void 0) return {
		ok: false,
		error: "没有可回滚的成功更新记录（updates.json 为空或全部失败）。"
	};
	const dirty = await git(["status", "--porcelain"]);
	if (dirty !== void 0 && dirty.trim() !== "") return {
		ok: false,
		error: "工作区有未提交的本地修改，回滚会丢弃它们；请先 commit / stash 再试。"
	};
	const target = lastOk.before;
	setStage("rollback", `正在回滚到 ${target} 并重建 bundle…`);
	try {
		const resetOutput = await run("git", [
			"reset",
			"--hard",
			target
		]);
		const bundleOutput = await run("pnpm", ["run", "bundle"]);
		ctx.clientModules.rebuilt(CLIENT_ID);
		setStage("done", `已回滚到 ${target}`);
		appendUpdateHistory({
			time: (/* @__PURE__ */ new Date()).toISOString(),
			ok: true,
			changed: true,
			rebuilt: true,
			needRestart: true,
			after: target
		});
		return {
			ok: true,
			revertedTo: target,
			output: truncate(`$ git reset --hard ${target}\n${resetOutput}\n$ pnpm run bundle\n${bundleOutput}`),
			needRestart: true
		};
	} catch (error) {
		const message = truncate(String(error instanceof Error ? error.message : error));
		setStage("failed", `回滚失败：${message}`);
		appendUpdateHistory({
			time: (/* @__PURE__ */ new Date()).toISOString(),
			ok: false,
			error: `rollback: ${message}`
		});
		return {
			ok: false,
			error: message
		};
	}
}
/** Read the skipped-head marker (roadmap P1-10); missing file is empty. */
function readSkippedHead() {
	try {
		const marker = JSON.parse(readFileSync(UPDATE_STATE_PATH, "utf8"))?.skippedHead;
		return typeof marker === "string" ? marker : "";
	} catch {
		return "";
	}
}
/** Persist the skipped-head marker atomically; best-effort. */
function writeSkippedHead(sha) {
	try {
		mkdirSync(WORKBENCH_STATE_DIR, { recursive: true });
		const tmp = `${UPDATE_STATE_PATH}.${process.pid}.${Date.now()}.tmp`;
		writeFileSync(tmp, `${JSON.stringify({ skippedHead: sha }, null, 2)}\n`, "utf8");
		renameSync(tmp, UPDATE_STATE_PATH);
	} catch {}
}
/**
* Clear the skip marker after a successful update moved to a new head — the
* reminder re-arms for whatever comes next. Best-effort; never throws.
*/
function clearSkippedHead() {
	writeSkippedHead("");
}
//#endregion
//#region src/skills.ts
/**
* Skill domain (roadmap P3): the workbench-owned SkillProvider, git import
* (bundle/flat/batch), disk install/remove, versioning records and the
* catalog projection. Split out of index.ts in v0.8.0.
*/
/** Skill name must match dsh-skill's kebab-case identifier rule. */
const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/**
* Git URL surface accepted by the import route: HTTP(S) and SSH forms only.
* File paths (`file://`, plain absolute paths) are rejected — importing from
* a local directory would let anyone with route access clone off-disk stuff
* into $DSH_HOME/skills. Ref (branch/tag) is validated separately.
*/
const GIT_URL_PATTERN = /^(https?:\/\/|git@[^\s:]+:|ssh:\/\/)/;
/** Branch / tag / short SHA — no shell metacharacters, no path separators. */
const GIT_REF_PATTERN = /^[A-Za-z0-9._/-]+$/;
/**
* Recognize git errors that come from "no cached credentials for a private
* repo" and the OAuth 2.0 `invalid_client` family enterprise GitHub returns
* when SSO / OIDC rejects the HTTP Basic auth git tried. These are the
* exact strings git / GCM / the OAuth server emit. When one hits we
* replace the raw output with an actionable message pointing at the two
* viable workarounds (SSH with configured keys, or an SSO-authorized PAT).
*/
const GIT_AUTH_ERROR_PATTERN = /could not read Username|Authentication failed|Interactive logon|Invalid username or password|fatal: unable to access|Permission denied \(publickey\)|Client authentication failed|unsupported authentication method|unknown client|invalid_client/i;
function translateGitError(url, message) {
	if (!GIT_AUTH_ERROR_PATTERN.test(message)) return message;
	return [
		/Client authentication failed|unsupported authentication method|unknown client|invalid_client/i.test(message) ? `仓库 ${url} 拒绝了 HTTP 基本认证 —— 这个 host 用了 OAuth/SSO 保护（企业版 GitHub / GitLab 常见）。` : `无法访问仓库（认证失败）：${url}`,
		"",
		"git 命令行认证走不通 OAuth 流程；工作台子进程也没有交互终端。只有下面两条能跑通：",
		" 1. 改用 SSH 地址（git@host:owner/repo.git）+ 事先配好的 SSH key —— 完全绕开 HTTPS/OAuth。",
		" 2. 生成 Personal Access Token 并在企业 GHE 后台点「Enable SSO」授权该 token 通过 SSO；然后用 https://<user>:<token>@host/... 格式填进 URL 框。",
		"",
		`原始错误：${message.split("\n").slice(0, 6).join(" ｜ ")}`
	].join("\n");
}
/** dsh-skill-filesystem user-dsh root (rank 400). Written by the install route. */
const USER_DSH_SKILLS_DIR = join(DSH_HOME, "skills");
/** Staging root for shallow git clones during skill import; entries are removed after copy. */
const IMPORT_STAGING_DIR = join(WORKBENCH_STATE_DIR, ".staging");
/**
* Lifecycle holding areas (v0.8.20). dsh's own filesystem provider scans the
* skills root directly, so a skill can only leave the catalog by LEAVING the
* directory — flags alone would keep it visible. Both areas therefore hold
* the actual files:
*   - `.skills-suspended/` — 停用: kept for quick re-enable, out of every
*     provider's view (ours and dsh's alike).
*   - `.skills-trash/` — 卸载: recoverable for as long as the record stands;
*     `purge` is the only hard delete.
* Entries in both keep their original basename plus a stamp suffix for the
* trash so a later reinstall of the same name can never collide with the
* parked copy.
*/
const SUSPENDED_DIR = join(WORKBENCH_STATE_DIR, ".skills-suspended");
const TRASH_DIR = join(WORKBENCH_STATE_DIR, ".skills-trash");
/**
* Skill versioning records (roadmap P3-20): one line per workbench-installed
* skill with its Git origin / SHA / sub-path, enabling the per-skill
* "检查更新" (P3-21). Plain Host-owned JSON — not a settings field — so the
* settings schema stays flat and old user layers never need migrating.
*/
const INSTALLED_RECORDS_PATH = join(WORKBENCH_STATE_DIR, "installed-skills.json");
/**
* Small update-checker state (roadmap P1-10): the skipped upstream head.
* Host-owned JSON for the same reason as installed-skills.json — the 0.1.7
* settings document is schema-projected from Config and is no place for
* runtime bookkeeping.
*/
/** Read the skill versioning records (roadmap P3-20); missing file is empty. */
function readInstalledRecords() {
	try {
		const parsed = JSON.parse(readFileSync(INSTALLED_RECORDS_PATH, "utf8"));
		if (parsed === null || typeof parsed !== "object" || !Array.isArray(parsed.skills)) return [];
		return parsed.skills.filter((entry) => {
			const record = entry;
			return entry !== null && typeof entry === "object" && typeof record.name === "string" && record.name !== "" && typeof record.installedAt === "string";
		});
	} catch {
		return [];
	}
}
/** Merge new/updated records by name and persist atomically (roadmap P3-20). */
function upsertInstalledRecords(incoming) {
	if (incoming.length === 0) return;
	const byName = new Map(readInstalledRecords().map((record) => [record.name, record]));
	for (const record of incoming) byName.set(record.name, record);
	const merged = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
	try {
		mkdirSync(WORKBENCH_STATE_DIR, { recursive: true });
		const tmp = `${INSTALLED_RECORDS_PATH}.${process.pid}.${Date.now()}.tmp`;
		writeFileSync(tmp, `${JSON.stringify({ skills: merged }, null, 2)}\n`, "utf8");
		renameSync(tmp, INSTALLED_RECORDS_PATH);
	} catch {}
}
/** Drop records whose names are gone (post-remove), atomic, best-effort. */
function pruneInstalledRecords(names) {
	if (names.length === 0) return;
	const drop = new Set(names);
	const remaining = readInstalledRecords().filter((record) => !drop.has(record.name));
	try {
		mkdirSync(WORKBENCH_STATE_DIR, { recursive: true });
		const tmp = `${INSTALLED_RECORDS_PATH}.${process.pid}.${Date.now()}.tmp`;
		writeFileSync(tmp, `${JSON.stringify({ skills: remaining }, null, 2)}\n`, "utf8");
		renameSync(tmp, INSTALLED_RECORDS_PATH);
	} catch {}
}
/**
* Return the on-disk absolute path of a workbench-managed skill (directory
* bundle preferred; flat markdown accepted for compatibility with the
* dsh-skill-filesystem provider).
*/
function findManagedSkillPath(name) {
	return locateManagedSkill(name)?.path;
}
/**
* Locate a managed skill's files AND their shape — the lifecycle moves need
* to know whether they are renaming a directory or a single markdown file.
*/
function locateManagedSkill(name) {
	const bundleDir = join(USER_DSH_SKILLS_DIR, name);
	const bundleSkill = join(bundleDir, "SKILL.md");
	if (existsSync(bundleSkill) && statSync(bundleDir).isDirectory()) return {
		kind: "bundle",
		path: bundleDir
	};
	const flat = join(USER_DSH_SKILLS_DIR, `${name}.md`);
	if (existsSync(flat)) return {
		kind: "flat",
		path: flat
	};
}
/**
* Diagnostic payload for the "file on disk but not visible" case. Surfaces
* both what our Host thinks is the user-dsh root and what dsh's own skill
* registry returns from a live `snapshot()`, alongside relevant env vars.
* When they diverge, the mismatch shape (path differs, catalog empty, or
* both) tells us which layer to fix.
*/
async function buildSkillDebug(ctx) {
	let userDshSkillsContents = [];
	let readError;
	try {
		if (existsSync(USER_DSH_SKILLS_DIR)) userDshSkillsContents = readdirSync(USER_DSH_SKILLS_DIR);
	} catch (error) {
		readError = error instanceof Error ? error.message : String(error);
	}
	let snapshot;
	let snapshotError;
	try {
		snapshot = await ctx.skills.snapshot({});
	} catch (error) {
		snapshotError = error instanceof Error ? error.message : String(error);
	}
	return {
		ok: true,
		workbenchView: {
			dshHome: DSH_HOME,
			userDshSkillsDir: USER_DSH_SKILLS_DIR,
			userDshSkillsExists: existsSync(USER_DSH_SKILLS_DIR),
			userDshSkillsContents,
			...readError !== void 0 ? { readError } : {}
		},
		env: {
			DSH_HOME: process.env.DSH_HOME ?? null,
			DSH_AGENTS_HOME: process.env.DSH_AGENTS_HOME ?? null,
			DSH_BUNDLED_SKILL_DIR: process.env.DSH_BUNDLED_SKILL_DIR ?? null,
			USERPROFILE: process.env.USERPROFILE ?? null,
			HOME: process.env.HOME ?? null,
			cwd: process.cwd()
		},
		dshRegistry: {
			snapshot,
			...snapshotError !== void 0 ? { snapshotError } : {}
		}
	};
}
/**
* Assemble the GET /whaletv/workbench/skills payload from ctx.skills'
* catalog. `removable` is true only for skills whose files live inside
* $DSH_HOME/skills — those the install route wrote or the user placed by
* hand under our root. Skills from project/agent/bundled sources are read-only.
*/
async function buildSkillList(ctx, records) {
	try {
		const snap = await ctx.skills.snapshot({});
		const recordByName = new Map(records.map((record) => [record.name, record]));
		return {
			ok: true,
			skills: snap.skills.map((s) => ({
				name: s.name,
				description: s.description,
				...s.whenToUse !== void 0 ? { whenToUse: s.whenToUse } : {},
				source: s.source,
				provider: s.provider,
				removable: recordByName.has(s.name) || findManagedSkillPath(s.name) !== void 0,
				...recordByName.has(s.name) ? { origin: recordByName.get(s.name) } : {}
			})),
			complete: snap.complete,
			...buildSuspendedAndTrashed(records)
		};
	} catch (error) {
		return {
			ok: false,
			skills: [],
			complete: false,
			error: error instanceof Error ? error.message : String(error)
		};
	}
}
/**
* Write a skill definition into `$DSH_HOME/skills/<name>/SKILL.md` and add
* its name to the installed-skills registry. Chokidar inside
* dsh-skill-filesystem watches this root, so the model-facing catalog picks
* the new skill up on its next `agent/pre-step`.
*/
function installSkillOnDisk(name, content) {
	if (!SKILL_NAME_PATTERN.test(name)) throw new Error(`skill 名称必须为 kebab-case（^[a-z0-9]+(?:-[a-z0-9]+)*$），收到：${name}`);
	const bundleDir = join(USER_DSH_SKILLS_DIR, name);
	mkdirSync(bundleDir, { recursive: true });
	const target = join(bundleDir, "SKILL.md");
	const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, content, "utf8");
	renameSync(tmp, target);
	return target;
}
/**
* Shallow-clone a git repo and copy the skill body inside it into
* `$DSH_HOME/skills/<name>/`. Supports both bundle form
* (`<subPath>/SKILL.md` + adjacent resource files copied wholesale) and flat
* form (`<subPath>.md` copied to `<name>.md`).
*
* Safety:
*   - URL is restricted to http(s) / ssh — no `file://` or local paths.
*   - `--` before the URL and dest prevents git from interpreting them as flags.
*   - Ref is checked against `GIT_REF_PATTERN` — no `--upload-pack=` injection.
*   - Resolved source path is verified to stay inside the staging tree so a
*     malicious sub-path can't escape via `../..`.
*   - Staging clone is removed on both success and failure.
*
* @returns installed names, per-skill source sub-paths (versioning records,
*   roadmap P3-20), source head SHA, and captured git output
*/
async function importSkillFromGit(request) {
	const targetName = request.name?.trim() ?? "";
	const url = request.url?.trim() ?? "";
	const subPath = request.subPath?.trim() ?? "";
	const ref = request.ref?.trim() ?? "";
	if (!SKILL_NAME_PATTERN.test(targetName)) throw new Error(`目标名称必须为 kebab-case（^[a-z0-9]+(?:-[a-z0-9]+)*$），收到：${targetName || "<空>"}`);
	if (/^skill(?:\.md)?$/i.test(targetName)) throw new Error("名称 \"skill\" 冲突（SKILL.md 是 dsh 的 bundle 保留文件名）；请显式指定一个具体名称，例如 \"whaletv-dev-power\" / \"agent-engineering-framework\"。");
	if (!GIT_URL_PATTERN.test(url)) throw new Error(`仅支持 http/https/ssh 协议的 git 仓库地址；收到：${url || "<空>"}`);
	if (ref !== "" && !GIT_REF_PATTERN.test(ref)) throw new Error(`ref/branch 只能包含字母数字与 . _ - / ；收到：${ref}`);
	if (subPath.includes("..")) throw new Error("子路径不能包含 `..`（防止越权到仓库外）");
	mkdirSync(IMPORT_STAGING_DIR, { recursive: true });
	const staging = mkdtempSync(join(IMPORT_STAGING_DIR, "skill-"));
	try {
		const args = [
			"clone",
			"--depth",
			"1",
			"--no-tags",
			"--single-branch"
		];
		if (ref !== "") args.push("--branch", ref);
		args.push("--", url, staging);
		let gitOutput;
		try {
			gitOutput = await run("git", args, IMPORT_STAGING_DIR);
		} catch (error) {
			const raw = error instanceof Error ? error.message : String(error);
			try {
				removeStagingSafely(staging);
			} catch {}
			throw new Error(translateGitError(url, raw));
		}
		const source = subPath === "" ? staging : join(staging, subPath);
		if (!source.startsWith(staging)) throw new Error(`子路径解析出的目录越权：${source}`);
		if (!existsSync(source)) throw new Error(`仓库里未找到子路径：${subPath === "" ? "<repo 根目录>" : subPath}`);
		let sha;
		try {
			sha = (await run("git", [
				"rev-parse",
				"--short",
				"HEAD"
			], staging)).trim();
		} catch {}
		const sourcesFor = (names) => names.map((name) => ({
			name,
			subPath: subPath === "" ? "" : `${subPath.replace(/\/+$/, "")}/${name}`
		}));
		mkdirSync(USER_DSH_SKILLS_DIR, { recursive: true });
		const resolved = resolveSkillSource(source, statSync(source));
		if (resolved.kind === "bundle") {
			const dest = join(USER_DSH_SKILLS_DIR, targetName);
			installBundleDir(resolved.dir, dest, staging);
			return {
				installed: [targetName],
				writtenTo: join(dest, "SKILL.md"),
				...sha !== void 0 ? { sha } : {},
				sources: [{
					name: targetName,
					subPath
				}],
				output: gitOutput
			};
		}
		if (resolved.kind === "flat") {
			const dest = join(USER_DSH_SKILLS_DIR, `${targetName}.md`);
			if (existsSync(dest)) rmSync(dest, { force: true });
			cpSync(resolved.file, dest);
			return {
				installed: [targetName],
				writtenTo: dest,
				...sha !== void 0 ? { sha } : {},
				sources: [{
					name: targetName,
					subPath
				}],
				output: gitOutput
			};
		}
		if (resolved.kind === "batch") {
			const installed = [];
			const skipped = [];
			for (const child of resolved.children) {
				if (!SKILL_NAME_PATTERN.test(child)) {
					skipped.push({
						name: child,
						reason: "目录名不是 kebab-case（^[a-z0-9]+(?:-[a-z0-9]+)*$）"
					});
					continue;
				}
				if (/^skill(?:\.md)?$/i.test(child)) {
					skipped.push({
						name: child,
						reason: "目录名与保留字冲突（SKILL.md 的 bundle 保留字）"
					});
					continue;
				}
				const srcDir = join(resolved.root, child);
				const dest = join(USER_DSH_SKILLS_DIR, child);
				try {
					installBundleDir(srcDir, dest, staging);
					installed.push(child);
				} catch (error) {
					skipped.push({
						name: child,
						reason: error instanceof Error ? error.message : String(error)
					});
				}
			}
			if (installed.length === 0) throw new Error(`在 ${subPath === "" ? "<repo 根目录>" : subPath} 找到 ${resolved.children.length} 个候选，但没有一个可以安装：\n` + skipped.map((s) => ` - ${s.name}：${s.reason}`).join("\n"));
			return {
				installed,
				skipped: skipped.length > 0 ? skipped : void 0,
				writtenTo: USER_DSH_SKILLS_DIR,
				...sha !== void 0 ? { sha } : {},
				sources: sourcesFor(installed),
				output: gitOutput
			};
		}
		throw new Error(`在 ${subPath === "" ? "<repo 根目录>" : subPath} 未找到 SKILL.md 或 <name>.md，也没有子目录级别的 skill bundle`);
	} finally {
		try {
			removeStagingSafely(staging);
		} catch {}
	}
}
/**
* Windows-friendly recursive delete: retry with a short delay so Node's
* fs.rmSync can win the race against git.exe / antivirus still holding
* handles on freshly-written `.git/pack/*` files right after clone.
*
* `maxRetries` + `retryDelay` are documented options on Node ≥ 14.14 and
* are exactly designed for this scenario. `force: true` also overrides
* the read-only bit git sets on pack files.
*/
function removeStagingSafely(path) {
	rmSync(path, {
		recursive: true,
		force: true,
		maxRetries: 8,
		retryDelay: 250
	});
}
/**
* Sweep any stale `skill-*` directories left behind by past failed clones
* (Windows file-lock timing, dsh crashed mid-import, etc.). Runs once on
* plugin mount as a best-effort — a single retry cycle here is enough
* because whatever process was holding handles is long gone by now.
*/
function sweepStagingDir() {
	if (!existsSync(IMPORT_STAGING_DIR)) return;
	try {
		for (const entry of readdirSync(IMPORT_STAGING_DIR)) {
			if (!entry.startsWith("skill-")) continue;
			try {
				removeStagingSafely(join(IMPORT_STAGING_DIR, entry));
			} catch {}
		}
	} catch {}
}
/**
* Copy one bundle directory into $DSH_HOME/skills/<name>/, dropping any
* `.git` remains from the shallow clone. `staging` is only used to help
* the filter recognize the git dir path prefix — everything is otherwise
* relative to `srcDir`.
*/
function installBundleDir(srcDir, dest, staging) {
	if (existsSync(dest)) rmSync(dest, {
		recursive: true,
		force: true,
		maxRetries: 8,
		retryDelay: 250
	});
	cpSync(srcDir, dest, {
		recursive: true,
		filter: (src) => !src.startsWith(join(staging, ".git")) && basename(src) !== ".git"
	});
	const gitDir = join(dest, ".git");
	if (existsSync(gitDir)) rmSync(gitDir, {
		recursive: true,
		force: true,
		maxRetries: 8,
		retryDelay: 250
	});
}
/**
* Classify the cloned tree at `source` (may be a file or a directory).
*
* When source is a file:
*   - `.../SKILL.md` → bundle (walk up one level to the enclosing dir)
*   - `.../*.md` (any other markdown) → flat
*   - otherwise → none
*
* When source is a directory:
*   - `<source>/SKILL.md` exists → single bundle
*   - one or more `<source>/<child>/SKILL.md` exists → batch (list children)
*   - otherwise → none
*/
function resolveSkillSource(source, stat) {
	if (stat.isFile()) {
		if (/^SKILL\.md$/i.test(basename(source))) return {
			kind: "bundle",
			dir: dirname(source)
		};
		if (source.toLowerCase().endsWith(".md")) return {
			kind: "flat",
			file: source
		};
		return { kind: "none" };
	}
	if (!stat.isDirectory()) return { kind: "none" };
	if (existsSync(join(source, "SKILL.md"))) return {
		kind: "bundle",
		dir: source
	};
	try {
		const children = readdirSync(source).filter((entry) => {
			if (entry.startsWith(".")) return false;
			const childDir = join(source, entry);
			let childStat;
			try {
				childStat = statSync(childDir);
			} catch {
				return false;
			}
			if (!childStat.isDirectory()) return false;
			return existsSync(join(childDir, "SKILL.md"));
		});
		if (children.length > 0) return {
			kind: "batch",
			root: source,
			children
		};
	} catch {}
	return { kind: "none" };
}
/**
* Rank at which our workbench-owned provider announces its skills.
*
* dsh-skill-filesystem's `user-dsh` root sits at rank 400; we register at
* 450 so when both providers work the built-in wins duplicate names by
* rank. When dsh's provider isn't functioning (missing config, schema
* quirk, chokidar didn't fire on Windows), ours still surfaces the file
* — which is the reason this provider exists at all.
*/
const WORKBENCH_PROVIDER_RANK = 450;
const WORKBENCH_PROVIDER_NAME = "whaletv-workbench-user-dsh";
/**
* Parse the leading YAML frontmatter block of a SKILL.md. Returns empty
* front + full body when the file lacks frontmatter, so downstream logic
* can still surface the skill under its directory / filename identity.
*/
function parseFrontmatter(raw) {
	const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
	if (match === null) return {
		front: {},
		body: raw
	};
	try {
		const parsed = parse(match[1] ?? "");
		const front = {};
		if (parsed !== null && typeof parsed === "object") {
			if (typeof parsed.name === "string") front.name = parsed.name;
			if (typeof parsed.description === "string") front.description = parsed.description;
			const whenToUse = parsed["when-to-use"] ?? parsed.whenToUse;
			if (typeof whenToUse === "string") front.whenToUse = whenToUse;
			if (typeof parsed["disable-model-invocation"] === "boolean") front.disableModelInvocation = parsed["disable-model-invocation"];
			if (typeof parsed["user-invocable"] === "boolean") front.userInvocable = parsed["user-invocable"];
		}
		return {
			front,
			body: match[2] ?? ""
		};
	} catch {
		return {
			front: {},
			body: raw
		};
	}
}
function discoverWorkbenchSkills() {
	if (!existsSync(USER_DSH_SKILLS_DIR)) return [];
	const results = [];
	let entries;
	try {
		entries = readdirSync(USER_DSH_SKILLS_DIR);
	} catch {
		return [];
	}
	for (const entry of entries) {
		if (entry.startsWith(".")) continue;
		const abs = join(USER_DSH_SKILLS_DIR, entry);
		let stats;
		try {
			stats = statSync(abs);
		} catch {
			continue;
		}
		if (stats.isDirectory()) {
			const skillMd = join(abs, "SKILL.md");
			if (existsSync(skillMd) && SKILL_NAME_PATTERN.test(entry)) results.push({
				name: entry,
				path: skillMd,
				resourcePath: abs
			});
		} else if (stats.isFile() && entry.toLowerCase().endsWith(".md")) {
			const name = entry.slice(0, -3);
			if (SKILL_NAME_PATTERN.test(name)) results.push({
				name,
				path: abs
			});
		}
	}
	return results;
}
/**
* Register a workbench-owned skill provider scanning `$DSH_HOME/skills`.
* Held in a closure so the write routes can `invalidate()` after modifying
* the folder — dsh-skill-filesystem's chokidar can miss fresh writes on
* Windows, so an explicit invalidation makes catalog updates deterministic.
*
* @returns the invalidator, callable by handlers after a disk mutation.
*/
function registerWorkbenchSkillProvider(ctx) {
	const ref = { invalidate: () => {} };
	ctx.skills.registerProvider((control) => {
		ref.invalidate = control.invalidate;
		return {
			name: WORKBENCH_PROVIDER_NAME,
			list: async (_options) => {
				return discoverWorkbenchSkills().map((entry) => {
					let front = {};
					try {
						front = parseFrontmatter(readFileSync(entry.path, "utf8")).front;
					} catch {}
					return {
						name: entry.name,
						description: front.description ?? "",
						...front.whenToUse !== void 0 ? { whenToUse: front.whenToUse } : {},
						invocation: {
							modelInvocable: !(front.disableModelInvocation ?? false),
							userInvocable: front.userInvocable ?? true
						},
						source: "user-dsh",
						provider: WORKBENCH_PROVIDER_NAME,
						rank: WORKBENCH_PROVIDER_RANK,
						locator: entry.path,
						path: entry.path,
						...entry.resourcePath !== void 0 ? { resourceBase: {
							kind: "directory",
							path: entry.resourcePath
						} } : {}
					};
				});
			},
			get: async (candidate, _options) => {
				const path = typeof candidate.locator === "string" ? candidate.locator : void 0;
				if (path === void 0 || !existsSync(path)) return void 0;
				try {
					const { body } = parseFrontmatter(readFileSync(path, "utf8"));
					return {
						...candidate,
						content: body,
						path
					};
				} catch {
					return;
				}
			}
		};
	});
	return ref;
}
/**
* Move a workbench-installed skill out of `$DSH_HOME/skills` into the trash
* area (可恢复卸载). Nothing is deleted here — `purgeSkillTrash` is the only
* hard delete, and until then 恢复 puts the files back byte-identical via a
* same-volume rename. Refuses to touch anything outside the skills root —
* the only place install writes to.
*
* @returns the entry name the skill now has inside the trash dir (recorded
*   on the versioning record by the route so 恢复 can find it again).
*/
function removeSkillOnDisk(name) {
	if (!SKILL_NAME_PATTERN.test(name)) throw new Error(`skill 名称必须为 kebab-case，收到：${name}`);
	const located = locateManagedSkill(name);
	if (located === void 0) throw new Error(`未找到 skill：${name}（工作台只能停用/卸载自己写入 $DSH_HOME/skills 的 skill）`);
	const stamp = Date.now().toString(36);
	const flat = located.kind === "flat";
	const trashEntry = flat ? `${name}.${stamp}.md` : `${name}.${stamp}`;
	mkdirSync(TRASH_DIR, { recursive: true });
	const target = join(TRASH_DIR, trashEntry);
	try {
		renameSync(located.path, target);
	} catch (error) {
		try {
			if (flat) {
				cpSync(located.path, target);
				rmSync(located.path, {
					force: true,
					maxRetries: 8,
					retryDelay: 250
				});
			} else {
				installBundleDir(located.path, target, IMPORT_STAGING_DIR);
				rmSync(located.path, {
					recursive: true,
					force: true,
					maxRetries: 8,
					retryDelay: 250
				});
			}
		} catch {
			throw new Error(`移动到回收站失败：${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return { trashEntry };
}
/**
* Move a skill's files between the skills root and a lifecycle holding area
* (停用 → `.skills-suspended/`, 启用 → back). Same-volume rename is atomic;
* the copy+delete fallback covers the exotic cases rename can't.
*/
function moveSkillEntry(from, to, flat) {
	try {
		renameSync(from, to);
	} catch (error) {
		try {
			if (flat) {
				cpSync(from, to);
				rmSync(from, {
					force: true,
					maxRetries: 8,
					retryDelay: 250
				});
			} else {
				installBundleDir(from, to, IMPORT_STAGING_DIR);
				rmSync(from, {
					recursive: true,
					force: true,
					maxRetries: 8,
					retryDelay: 250
				});
			}
		} catch {
			throw new Error(`移动技能目录失败：${error instanceof Error ? error.message : String(error)}`);
		}
	}
}
/**
* 停用 / 启用 a workbench-installed skill. Suspended skills keep their
* versioning record but their files move out of the skills root, so every
* provider (ours and dsh's) stops listing them until they are enabled again.
* An enable refuses when the skills root grew a same-name entry in the
* meantime — overwriting silently would destroy the newer copy.
*/
function suspendSkillOnDisk(name, suspended) {
	if (!SKILL_NAME_PATTERN.test(name)) throw new Error(`skill 名称必须为 kebab-case，收到：${name}`);
	const record = readInstalledRecords().find((entry) => entry.name === name);
	if (suspended) {
		if (record?.trashedAt !== void 0) throw new Error(`「${name}」已在回收站，请先恢复再停用`);
		if (record?.disabled === true) throw new Error(`「${name}」已处于停用状态`);
		const located = locateManagedSkill(name);
		if (located === void 0) throw new Error(`未找到 skill：${name}（工作台只能停用自己写入 $DSH_HOME/skills 的 skill）`);
		const flat = located.kind === "flat";
		const suspendedEntry = flat ? `${name}.md` : name;
		mkdirSync(SUSPENDED_DIR, { recursive: true });
		const target = join(SUSPENDED_DIR, suspendedEntry);
		if (existsSync(target)) throw new Error(`停放区已有同名条目：${suspendedEntry}`);
		moveSkillEntry(located.path, target, flat);
		upsertInstalledRecords([{
			...record ?? {
				name,
				installedAt: (/* @__PURE__ */ new Date()).toISOString()
			},
			disabled: true,
			suspendedEntry
		}]);
		return;
	}
	if (record?.disabled !== true || record.suspendedEntry === void 0) throw new Error(`「${name}」不在停用列表中`);
	const src = join(SUSPENDED_DIR, record.suspendedEntry);
	if (!existsSync(src)) throw new Error(`停放区条目丢失：${record.suspendedEntry}`);
	const flat = record.suspendedEntry.endsWith(".md");
	const dest = join(USER_DSH_SKILLS_DIR, flat ? `${name}.md` : name);
	if (existsSync(dest)) throw new Error(`技能根目录已存在同名条目：${basename(dest)}；请先处理该条目再启用`);
	mkdirSync(USER_DSH_SKILLS_DIR, { recursive: true });
	moveSkillEntry(src, dest, flat);
	upsertInstalledRecords([stripLifecycle(record)]);
}
/**
* Restore a trashed skill back into `$DSH_HOME/skills` (恢复). Refuses when
* the root grew a same-name entry after the uninstall — the trash copy is
* never allowed to silently overwrite newer files.
*/
function restoreSkillFromTrash(name) {
	const record = readInstalledRecords().find((entry) => entry.name === name);
	if (record?.trashedAt === void 0 || record.trashEntry === void 0) throw new Error(`「${name}」不在回收站中`);
	const src = join(TRASH_DIR, record.trashEntry);
	if (!existsSync(src)) throw new Error(`回收站条目丢失：${record.trashEntry}`);
	const flat = record.trashEntry.endsWith(".md");
	const dest = join(USER_DSH_SKILLS_DIR, flat ? `${name}.md` : name);
	if (existsSync(dest)) throw new Error(`技能根目录已存在同名条目：${basename(dest)}；恢复会覆盖它，请先处理该条目`);
	mkdirSync(USER_DSH_SKILLS_DIR, { recursive: true });
	moveSkillEntry(src, dest, flat);
	upsertInstalledRecords([stripLifecycle(record)]);
	return { restoredTo: dest };
}
/**
* Hard-delete a trashed skill's files and drop its versioning record. The
* ONLY path that destroys skill data — everything else parks files.
*/
function purgeSkillTrash(name) {
	const record = readInstalledRecords().find((entry) => entry.name === name);
	if (record?.trashedAt === void 0 || record.trashEntry === void 0) throw new Error(`「${name}」不在回收站中`);
	const src = join(TRASH_DIR, record.trashEntry);
	if (existsSync(src)) rmSync(src, {
		recursive: true,
		force: true,
		maxRetries: 8,
		retryDelay: 250
	});
	pruneInstalledRecords([name]);
}
/**
* Prepare a clean record for a reinstall of `name`: drop any lifecycle
* state (the fresh files are on the skills root and active) and sweep away
* whatever parked copies the old record still pointed at, so they can't
* linger as orphans. Best-effort on the sweep; the returned record is exact.
*/
function clearSkillLifecycleForReinstall(name) {
	const previous = readInstalledRecords().find((entry) => entry.name === name);
	if (previous !== void 0) {
		if (previous.suspendedEntry !== void 0) try {
			rmSync(join(SUSPENDED_DIR, previous.suspendedEntry), {
				recursive: true,
				force: true,
				maxRetries: 4,
				retryDelay: 250
			});
		} catch {}
		if (previous.trashEntry !== void 0) try {
			rmSync(join(TRASH_DIR, previous.trashEntry), {
				recursive: true,
				force: true,
				maxRetries: 4,
				retryDelay: 250
			});
		} catch {}
	}
	return previous === void 0 ? {
		name,
		installedAt: (/* @__PURE__ */ new Date()).toISOString()
	} : stripLifecycle(previous);
}
/** Drop the lifecycle fields from a record (files are active again). */
function stripLifecycle(record) {
	const { disabled: _disabled, suspendedEntry: _suspended, trashedAt: _trashedAt, trashEntry: _trashEntry, ...rest } = record;
	return rest;
}
/**
* Project the suspended + trashed lists for GET /skills from the versioning
* records. The suspended rows re-read the parked SKILL.md's frontmatter for
* a description — best-effort, an unreadable body just means no description.
*/
function buildSuspendedAndTrashed(records) {
	const suspended = [];
	const trashed = [];
	for (const record of records) {
		if (record.trashedAt !== void 0) {
			trashed.push({
				name: record.name,
				trashedAt: record.trashedAt
			});
			continue;
		}
		if (record.disabled === true && record.suspendedEntry !== void 0) {
			let description;
			try {
				const skillMd = join(SUSPENDED_DIR, record.suspendedEntry, "SKILL.md");
				description = parseFrontmatter(readFileSync(skillMd, "utf8")).front.description;
			} catch {}
			suspended.push({
				name: record.name,
				...description !== void 0 && description !== "" ? { description } : {},
				installedAt: record.installedAt
			});
		}
	}
	return {
		suspended,
		trashed
	};
}
//#endregion
//#region src/skill-market.ts
/**
* Skill market (roadmap ③ / P3-22, v0.8.17): aggregate search across the two
* public skill registries and one-click install into `$DSH_HOME/skills`.
*
* Data sources (probed 2026-09-30, shapes verified live):
* - SkillHub (`api.skillhub.tencent.com`, Tencent CN mirror, ~176k skills):
*   search  GET /api/skills?keyword&page&pageSize&sortBy=downloads&order=desc
*   detail  POST /api/v1/skills/batch {slugs:[…]}   (NO readme in the payload)
*   body    GET  /api/v1/skills/{slug}/file?path=SKILL.md
*   zip     GET  /api/v1/download?slug={slug}
* - ClawHub (`clawhub.ai`, ex clawhub.com):
*   search  GET  /api/v1/search?q={keyword}&limit
*   detail  GET  /api/v1/skills/{slug}?ownerHandle={owner}   (readme may be
*          nested under `skill`)
*   zip     GET  /api/v1/download?slug={slug}&ownerHandle={owner}
*
* Install downloads a ZIP and unpacks it with a strict in-house extractor
* (`extractZipSafe`): central-directory driven, store+deflate, hard caps on
* entry count / uncompressed size, and a zip-slip guard on every path. The
* package must contain a SKILL.md at its root or one nested directory down.
*/
const SKILLHUB_API = "https://api.skillhub.tencent.com";
const CLAWHUB_API = "https://clawhub.ai";
const SEARCH_TIMEOUT_MS = 12e3;
const DOWNLOAD_TIMEOUT_MS = 6e4;
/** A skill package above this size is refused before download. */
const MAX_ZIP_BYTES = 20971520;
/** Zip-bomb caps for extraction. */
const MAX_ENTRIES = 800;
const MAX_TOTAL_UNCOMPRESSED = 67108864;
const MAX_FILE_UNCOMPRESSED = 8388608;
/** The dsh-visible skills root this module installs into. */
const MARKET_SKILLS_DIR = join(DSH_HOME, "skills");
/** HTTP GET returning parsed JSON with timeout and error containment. */
async function getJson(url, timeoutMs = SEARCH_TIMEOUT_MS) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetch(url, {
			signal: controller.signal,
			headers: { Accept: "application/json" }
		});
		const text = await response.text();
		if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 160)}`);
		return JSON.parse(text);
	} finally {
		clearTimeout(timer);
	}
}
/** HTTP POST with a JSON body, returning parsed JSON. */
async function postJson(url, body, timeoutMs = SEARCH_TIMEOUT_MS) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetch(url, {
			method: "POST",
			signal: controller.signal,
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json"
			},
			body: JSON.stringify(body)
		});
		const text = await response.text();
		if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 160)}`);
		return JSON.parse(text);
	} finally {
		clearTimeout(timer);
	}
}
async function getBuffer(url) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
	try {
		const response = await fetch(url, { signal: controller.signal });
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		const declared = Number(response.headers.get("content-length") ?? "0");
		if (declared > MAX_ZIP_BYTES) throw new Error(`包体 ${Math.round(declared / 1024 / 1024)}MB 超过上限`);
		const buffer = Buffer.from(await response.arrayBuffer());
		if (buffer.length > MAX_ZIP_BYTES) throw new Error(`包体超过 ${MAX_ZIP_BYTES / 1024 / 1024}MB 上限`);
		return buffer;
	} finally {
		clearTimeout(timer);
	}
}
async function searchSkillHub(keyword, page, pageSize) {
	const params = new URLSearchParams({
		page: String(page),
		pageSize: String(pageSize),
		sortBy: "downloads",
		order: "desc"
	});
	if (keyword !== "") params.set("keyword", keyword);
	return ((await getJson(`https://api.skillhub.tencent.com/api/skills?${params.toString()}`)).data?.skills ?? []).map((skill) => normalizeItem("skillhub", skill, {
		slug: String(skill.slug ?? skill.name ?? ""),
		summaryZh: String(skill.summary_zh ?? skill.description_zh ?? ""),
		author: String(skill.ownerName ?? ""),
		installRef: String(skill.slug ?? skill.name ?? ""),
		ownerHandle: ""
	}));
}
async function searchClawHub(keyword, limit) {
	return ((await getJson(`https://clawhub.ai/api/v1/search?${new URLSearchParams({
		q: keyword,
		limit: String(limit)
	}).toString()}`)).results ?? []).map((row) => {
		const reference = String(row.install?.reference ?? "");
		const [ownerHandle, slugFromRef] = reference.split("/");
		return normalizeItem("clawhub", row, {
			slug: String(row.slug ?? slugFromRef ?? ""),
			summaryZh: "",
			author: String(row.owner?.displayName ?? ownerHandle ?? ""),
			installRef: reference,
			ownerHandle: ownerHandle ?? "",
			stars: Number(row.metrics?.bookmarks ?? 0),
			installs: Number(row.metrics?.rolling60DayInstalls ?? 0)
		});
	});
}
/** Map one source row onto the normalized MarketItem shape, tolerating drift. */
function normalizeItem(source, row, overrides) {
	const stats = row.stats;
	const str = (key) => typeof row[key] === "string" ? row[key] : "";
	const num = (key) => typeof row[key] === "number" ? row[key] : 0;
	return {
		source,
		slug: overrides.slug,
		name: str("name") === "" ? overrides.slug : str("name"),
		displayName: str("displayName") === "" ? str("name") === "" ? overrides.slug : str("name") : str("displayName"),
		summary: str("summary") === "" ? str("description") : str("summary"),
		summaryZh: overrides.summaryZh ?? "",
		author: overrides.author ?? "",
		downloads: num("downloads") !== 0 ? num("downloads") : stats?.downloads ?? 0,
		installs: num("installs") !== 0 ? num("installs") : stats?.installs ?? 0,
		stars: num("stars") !== 0 ? num("stars") : stats?.stars ?? 0,
		iconUrl: str("iconUrl"),
		verified: row.verified === true || row.isAuthorVerified === true || row.official === true,
		version: str("version"),
		installRef: overrides.installRef,
		ownerHandle: overrides.ownerHandle
	};
}
/**
* Merge per-source result lists: dedupe by slug (case-insensitive), installed
* entries first, then by downloads. Exported for the smoke suite.
*
* @param parts - one list per queried source, in query order.
* @param installedNames - lowercase names already present in $DSH_HOME/skills.
*/
function mergeMarketResults(parts, installedNames) {
	const installed = new Set(installedNames.map((name) => name.toLowerCase()));
	const seen = /* @__PURE__ */ new Set();
	const merged = [];
	for (const part of parts) for (const item of part.items) {
		const key = (item.slug || item.name).toLowerCase();
		if (key === "" || seen.has(key)) continue;
		seen.add(key);
		merged.push({
			...item,
			installed: installed.has((item.slug || item.name).toLowerCase())
		});
	}
	merged.sort((a, b) => {
		if (a.installed !== b.installed) return a.installed ? -1 : 1;
		return b.downloads - a.downloads;
	});
	return merged;
}
/**
* Aggregate search across both sources. A source that fails is contained and
* reported; the other source still answers (multi-source failover).
*/
async function searchMarket(keyword, opts = {}) {
	const page = Math.max(1, opts.page ?? 1);
	const pageSize = Math.min(60, Math.max(1, opts.pageSize ?? 40));
	const wanted = opts.source === "skillhub" || opts.source === "clawhub" ? [opts.source] : ["skillhub", "clawhub"];
	const parts = [];
	const errors = [];
	await Promise.all(wanted.map(async (source) => {
		try {
			if (source === "skillhub") parts.push({
				source,
				items: await searchSkillHub(keyword, page, pageSize)
			});
			else parts.push({
				source,
				items: await searchClawHub(keyword, Math.min(pageSize, 30))
			});
		} catch (error) {
			errors.push(`${source}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}));
	return {
		ok: true,
		items: mergeMarketResults(parts, opts.installedNames ?? []),
		sources: parts.map((part) => part.source),
		errors
	};
}
/** Fetch the skill body (SKILL.md) from SkillHub's file API. */
async function skillHubFile(slug, path) {
	const url = `${SKILLHUB_API}/api/v1/skills/${encodeURIComponent(slug)}/file?path=${encodeURIComponent(path)}`;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS);
	try {
		const response = await fetch(url, { signal: controller.signal });
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		return await response.text();
	} finally {
		clearTimeout(timer);
	}
}
/** First string among the candidate fields a registry may name its page by. */
function pickSourceUrl(...candidates) {
	for (const candidate of candidates) if (typeof candidate === "string" && /^https?:\/\//.test(candidate)) return candidate;
}
/** Detail with source fallback and the best-effort README/body resolution. */
async function marketDetail(source, slug, ownerHandle) {
	const wanted = source === "clawhub" ? ["clawhub", "skillhub"] : ["skillhub", "clawhub"];
	const errors = [];
	let base;
	for (const trySource of wanted) try {
		if (trySource === "skillhub") {
			const item = (await postJson(`${SKILLHUB_API}/api/v1/skills/batch`, { slugs: [slug] })).items?.[0];
			const skill = item?.skill ?? {};
			const entryWide = item ?? {};
			const skillhubSource = pickSourceUrl(skill.homepage, skill.repository, skill.sourceUrl, entryWide.homepage, entryWide.sourceUrl);
			base = {
				source: "skillhub",
				name: String(skill.name ?? slug),
				displayName: String(skill.displayName ?? ""),
				summary: String(skill.summary ?? skill.description ?? ""),
				author: String((item?.owner)?.handle ?? ""),
				downloads: Number(skill.downloads ?? 0),
				installs: Number(skill.installs ?? 0),
				stars: Number(skill.stars ?? 0),
				verified: skill.verified === true,
				version: String((item?.latestVersion)?.version ?? ""),
				...skillhubSource !== void 0 ? { sourceUrl: skillhubSource } : {}
			};
		} else {
			const params = new URLSearchParams();
			if (ownerHandle !== void 0 && ownerHandle !== "") params.set("ownerHandle", ownerHandle);
			const data = await getJson(`${CLAWHUB_API}/api/v1/skills/${encodeURIComponent(slug)}?${params.toString()}`);
			const skill = data.skill;
			const clawSource = pickSourceUrl(data.homepage, data.repository, skill?.homepage, skill?.repository);
			base = {
				source: "clawhub",
				name: String(data.name ?? skill?.name ?? slug),
				displayName: String(data.displayName ?? ""),
				summary: String(data.summary ?? skill?.summary ?? ""),
				author: String(data.owner?.displayName ?? ownerHandle ?? ""),
				downloads: Number(data.downloads ?? 0),
				installs: Number(data.metrics?.rolling60DayInstalls ?? 0),
				stars: Number(data.metrics?.bookmarks ?? 0),
				verified: data.official === true,
				version: String(data.version ?? skill?.version ?? ""),
				...clawSource !== void 0 ? { sourceUrl: clawSource } : {}
			};
		}
		break;
	} catch (error) {
		errors.push(`${trySource}: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (base === void 0) throw new Error(`技能详情获取失败（${errors.join("；")}）`);
	let readme = "";
	try {
		if (base.source === "skillhub") readme = await skillHubFile(slug, "SKILL.md");
	} catch {}
	return {
		ok: true,
		...base,
		slug,
		readme
	};
}
/**
* Sanitize a market slug into a dsh-visible skill directory name: the skill
* providers only discover kebab-case directories, so everything else is
* transliterated instead of installed as an invisible directory.
*/
function sanitizeSkillDirName(slug) {
	const kebab = slug.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
	return kebab === "" ? "market-skill" : kebab;
}
/** Lowercase names of the skills already present in $DSH_HOME/skills. */
function readInstalledNamesForMarket() {
	if (!existsSync(MARKET_SKILLS_DIR)) return [];
	try {
		return readdirSync(MARKET_SKILLS_DIR).filter((entry) => /^[a-z0-9]/i.test(entry)).map((entry) => entry.toLowerCase());
	} catch {
		return [];
	}
}
/**
* Safe ZIP extraction: central-directory driven, store + deflate, with
* entry-count / size caps and a zip-slip guard on every path. Malicious or
* malformed archives throw instead of extracting partially.
* @param zipBuffer - the downloaded archive.
* @param targetDir - destination directory (created by the caller).
*/
function extractZipSafe(zipBuffer, targetDir) {
	let eocd = -1;
	const scanFrom = Math.max(0, zipBuffer.length - 22 - 65536);
	for (let i = zipBuffer.length - 22; i >= scanFrom; i -= 1) if (zipBuffer.readUInt32LE(i) === 101010256) {
		eocd = i;
		break;
	}
	if (eocd < 0) throw new Error("ZIP 解析失败：找不到中央目录（不是有效的 zip）");
	const entries = zipBuffer.readUInt16LE(eocd + 10);
	if (entries > MAX_ENTRIES) throw new Error(`ZIP 条目数 ${entries} 超过上限 ${MAX_ENTRIES}`);
	let ptr = zipBuffer.readUInt32LE(eocd + 16);
	let totalUncompressed = 0;
	targetDir = resolve(targetDir);
	for (let index = 0; index < entries; index += 1) {
		if (zipBuffer.readUInt32LE(ptr) !== 33639248) throw new Error("ZIP 解析失败：中央目录条目损坏");
		const method = zipBuffer.readUInt16LE(ptr + 10);
		const compressedSize = zipBuffer.readUInt32LE(ptr + 20);
		const uncompressedSize = zipBuffer.readUInt32LE(ptr + 24);
		const nameLength = zipBuffer.readUInt16LE(ptr + 28);
		const extraLength = zipBuffer.readUInt16LE(ptr + 30);
		const commentLength = zipBuffer.readUInt16LE(ptr + 32);
		const localOffset = zipBuffer.readUInt32LE(ptr + 42);
		const name = zipBuffer.toString("utf8", ptr + 46, ptr + 46 + nameLength);
		ptr += 46 + nameLength + extraLength + commentLength;
		if (name.endsWith("/") || name === "") continue;
		if (name.startsWith("__MACOSX/") || name.includes("/__MACOSX/") || name.endsWith(".DS_Store")) continue;
		const localNameLength = zipBuffer.readUInt16LE(localOffset + 26);
		const localExtraLength = zipBuffer.readUInt16LE(localOffset + 28);
		const dataStart = localOffset + 30 + localNameLength + localExtraLength;
		const rawData = zipBuffer.subarray(dataStart, dataStart + compressedSize);
		let content;
		if (method === 0) content = rawData;
		else if (method === 8) content = inflateRawSync(rawData, { maxOutputLength: MAX_FILE_UNCOMPRESSED });
		else throw new Error(`ZIP 条目 ${name} 使用了不支持的压缩方式 ${method}`);
		totalUncompressed += content.length;
		if (totalUncompressed > MAX_TOTAL_UNCOMPRESSED) throw new Error("ZIP 解压总量超过安全上限（疑似 zip bomb）");
		if (content.length !== uncompressedSize) throw new Error(`ZIP 条目 ${name} 解压后大小不符`);
		const safeName = name.split("\\").join("/");
		const outPath = resolve(targetDir, safeName);
		if (outPath !== targetDir && !outPath.startsWith(targetDir + sep)) throw new Error(`ZIP 条目 ${name} 试图写到目标目录之外，已拒绝`);
		mkdirSync(outPath.substring(0, outPath.lastIndexOf(sep)), { recursive: true });
		writeFileSync(outPath, content);
	}
}
/**
* Install one market skill: download the ZIP (with cross-source fallback),
* safe-extract into a staging dir, locate the SKILL.md, then install it under
* `$DSH_HOME/skills/<dirName>` via the same bundle installer the git import
* uses. Returns the installed directory name and display metadata.
*/
async function installMarketSkill(request) {
	const slug = request.slug.trim();
	const source = request.source === "clawhub" ? "clawhub" : "skillhub";
	const wanted = [source, source === "skillhub" ? "clawhub" : "skillhub"];
	const dirName = sanitizeSkillDirName(slug);
	let zipBuffer;
	const downloadErrors = [];
	for (const trySource of wanted) try {
		const params = new URLSearchParams({ slug });
		if (trySource === "clawhub" && request.ownerHandle !== void 0 && request.ownerHandle !== "") params.set("ownerHandle", request.ownerHandle);
		zipBuffer = await getBuffer(trySource === "skillhub" ? `${SKILLHUB_API}/api/v1/download?${params.toString()}` : `${CLAWHUB_API}/api/v1/download?${params.toString()}`);
		break;
	} catch (error) {
		downloadErrors.push(`${trySource}: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (zipBuffer === void 0) return {
		ok: false,
		error: `技能包下载失败（${downloadErrors.join("；")}）`
	};
	mkdirSync(WORKBENCH_STATE_DIR, { recursive: true });
	const stagingRoot = join(WORKBENCH_STATE_DIR, ".staging");
	mkdirSync(stagingRoot, { recursive: true });
	const staging = join(stagingRoot, `skill-market-${randomUUID()}`);
	try {
		mkdirSync(staging, { recursive: true });
		extractZipSafe(zipBuffer, staging);
		let srcDir = staging;
		if (!existsSync(join(srcDir, "SKILL.md"))) {
			const nested = readdirSync(srcDir, { withFileTypes: true }).filter((e) => e.isDirectory()).find((child) => existsSync(join(srcDir, child.name, "SKILL.md")));
			if (nested === void 0) return {
				ok: false,
				error: `下载的技能包中没有 SKILL.md（顶层内容：${readdirSync(srcDir).join("、") || "<空>"}）`
			};
			srcDir = join(srcDir, nested.name);
		}
		const meta = parseFrontmatter(readFileSync(join(srcDir, "SKILL.md"), "utf8"));
		const destDir = join(MARKET_SKILLS_DIR, dirName);
		installBundleDir(srcDir, destDir, staging);
		return {
			ok: true,
			dirName,
			name: meta.front.name ?? dirName,
			dir: destDir,
			source
		};
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error)
		};
	} finally {
		try {
			rmSync(staging, {
				recursive: true,
				force: true,
				maxRetries: 4
			});
		} catch {}
	}
}
//#endregion
//#region src/extras.ts
/**
* Panel-data extras (roadmap P2): launch-usage ledger, entry reachability
* probes and the per-origin favicon proxy. Split out of index.ts in v0.8.0.
*/
/**
* Launch-usage ledger (roadmap P2-12): `{ [itemId]: { count, lastUsed } }`,
* feeding the panel's 最近使用 rail. Capped by lastUsed recency.
*/
const USAGE_PATH = join(WORKBENCH_STATE_DIR, "usage.json");
const MAX_USAGE_ENTRIES = 500;
/** Per-probe timeout for the reachability checker (roadmap P2-16). */
const HEALTH_TIMEOUT_MS = 5e3;
/** Favicon cache (roadmap P2-17): per-origin icons under the state dir. */
const ICON_DIR = join(WORKBENCH_STATE_DIR, "icons");
const ICON_MAX_BYTES = 524288;
/**
* Hostnames the favicon proxy refuses: loopback / link-local / RFC1918
* literals and localhost. A local dashboard could otherwise be talked into
* fetching intranet URLs. DNS rebinding is out of scope for a 127.0.0.1
* tool (documented tradeoff, mirrors the git-import URL posture).
*/
const PRIVATE_HOST_PATTERN = /^(localhost|127\.|0\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[::1\]$|\[fc|\[fd|\[fe80)/i;
/** Read the usage ledger; a missing/corrupt file is simply empty. */
function readUsage() {
	try {
		const parsed = JSON.parse(readFileSync(USAGE_PATH, "utf8"));
		if (parsed === null || typeof parsed !== "object") return {};
		const usage = {};
		for (const [id, value] of Object.entries(parsed)) {
			const record = value;
			if (typeof record?.count === "number" && typeof record?.lastUsed === "string") usage[id] = {
				count: record.count,
				lastUsed: record.lastUsed
			};
		}
		return usage;
	} catch {
		return {};
	}
}
/** Increment one item's launch counter, pruning the ledger to the most recent ids. */
function recordUsage(itemId) {
	if (itemId === "" || itemId.length > 128) return;
	try {
		const usage = readUsage();
		usage[itemId] = {
			count: (usage[itemId]?.count ?? 0) + 1,
			lastUsed: (/* @__PURE__ */ new Date()).toISOString()
		};
		const capped = Object.entries(usage).sort(([, a], [, b]) => a.lastUsed < b.lastUsed ? 1 : -1).slice(0, MAX_USAGE_ENTRIES);
		mkdirSync(WORKBENCH_STATE_DIR, { recursive: true });
		const tmp = `${USAGE_PATH}.${process.pid}.${Date.now()}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(Object.fromEntries(capped), null, 2)}\n`, "utf8");
		renameSync(tmp, USAGE_PATH);
	} catch {}
}
/**
* One entry's reachability probe (roadmap P2-16): HEAD with a GET fallback
* for sites that reject HEAD (403/405), path existence for local targets.
*/
async function checkEntryHealth(item) {
	if (item.url !== void 0 && item.url !== "") {
		const probe = async (method) => {
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
			try {
				const response = await fetch(item.url, {
					method,
					redirect: "follow",
					signal: controller.signal
				});
				return {
					ok: response.status < 400,
					detail: `HTTP ${response.status}`
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					ok: false,
					detail: message === "This operation was aborted" ? `超时（>${HEALTH_TIMEOUT_MS / 1e3}s）` : message
				};
			} finally {
				clearTimeout(timer);
			}
		};
		const head = await probe("HEAD");
		if (head.ok || head.detail === "HTTP 404") return head;
		return probe("GET");
	}
	if (item.path !== void 0 && item.path !== "") return existsSync(item.path) ? {
		ok: true,
		detail: "路径存在"
	} : {
		ok: false,
		detail: "路径不存在"
	};
	return {
		ok: false,
		detail: "未配置目标"
	};
}
/** Probe every entry in the config (roadmap P2-16), keyed by item id.
*
* Probes run with bounded concurrency: the original loop awaited each entry
* in turn, so a config with many slow/offline URLs stretched GET /health
* into minutes (5s timeout × N entries). */
const HEALTH_CONCURRENCY = 8;
async function runHealthCheck(config) {
	const items = config.groups.flatMap((group) => group.items);
	const results = {};
	let cursor = 0;
	const worker = async () => {
		while (cursor < items.length) {
			const item = items[cursor];
			cursor += 1;
			results[item.id] = await checkEntryHealth(item);
		}
	};
	await Promise.all(Array.from({ length: Math.min(HEALTH_CONCURRENCY, items.length) }, worker));
	return results;
}
/**
* Whether a favicon origin may be fetched: http(s) only, non-private host.
* @returns an error reason, or undefined when allowed.
*/
function faviconOriginError(origin) {
	let parsed;
	try {
		parsed = new URL(origin);
	} catch {
		return "URL 无法解析";
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "仅支持 http(s)";
	if (parsed.pathname !== "/" && parsed.pathname !== "") return "只接受 origin（协议+主机），忽略路径";
	if (PRIVATE_HOST_PATTERN.test(parsed.hostname)) return "拒绝内网 / 环回地址";
}
/** Hash prefix shared by an origin's cache file and its negative marker. */
function faviconHash(origin) {
	return createHash("sha1").update(origin).digest("hex").slice(0, 16);
}
const FAVICON_MIME_BY_EXT = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".svg": "image/svg+xml",
	".ico": "image/x-icon"
};
/**
* Locate an origin's cached artifact by hash prefix. Saves write
* `<hash>.<content-type ext>` — png/svg/whatever — so lookup must scan the
* directory instead of probing one hardcoded extension. The original
* `faviconFile` looked for `<hash>.ico` while non-ico saves landed at
* `<hash>.png`, so every request missed and re-fetched.
*/
function findFaviconArtifact(origin, miss) {
	const hash = faviconHash(origin);
	let entries;
	try {
		if (!existsSync(ICON_DIR)) return void 0;
		entries = readdirSync(ICON_DIR);
	} catch {
		return;
	}
	const match = entries.find((name) => {
		const dot = name.lastIndexOf(".");
		if (dot <= 0 || name.slice(0, dot) !== hash) return false;
		const ext = name.slice(dot);
		return miss ? ext === ".miss" : ext !== ".miss" && ext in FAVICON_MIME_BY_EXT;
	});
	return match === void 0 ? void 0 : join(ICON_DIR, match);
}
/** How long a "no favicon here" marker stands before the next attempt. */
const FAVICON_MISS_TTL_MS = 6048e5;
function missMarkerIsFresh(marker) {
	try {
		return Date.now() - statSync(marker).mtimeMs < FAVICON_MISS_TTL_MS;
	} catch {
		return false;
	}
}
/** Record (or refresh) the origin's negative marker; best-effort. */
function writeMissMarker(origin) {
	try {
		writeFileSync(join(ICON_DIR, `${faviconHash(origin)}.miss`), "");
	} catch {}
}
/**
* Serve a cached favicon for the given origin (roadmap P2-17), downloading
* `<origin>/favicon.ico` on first use. Successful responses cache-forever
* per origin (content-addressed by origin hash); failures write a
* `.miss` negative marker (TTL below) so a dead icon costs one fetch per
* TTL window instead of one per panel render — the panel hides the img on
* error.
*/
async function serveFavicon(url) {
	const originError = faviconOriginError(url);
	if (originError !== void 0) return {
		status: 400,
		contentType: "text/plain; charset=utf-8",
		body: Buffer.from(originError),
		cache: "no-store"
	};
	mkdirSync(ICON_DIR, { recursive: true });
	const cached = findFaviconArtifact(url, false);
	if (cached !== void 0) {
		const ext = cached.slice(cached.lastIndexOf("."));
		return {
			status: 200,
			contentType: FAVICON_MIME_BY_EXT[ext] ?? "application/octet-stream",
			body: readFileSync(cached),
			cache: "public, max-age=604800"
		};
	}
	const missMarker = findFaviconArtifact(url, true);
	if (missMarker !== void 0 && missMarkerIsFresh(missMarker)) return {
		status: 404,
		contentType: "text/plain; charset=utf-8",
		body: Buffer.from("favicon 不可用"),
		cache: "no-store"
	};
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
	const fail = (detail) => {
		writeMissMarker(url);
		return {
			status: 404,
			contentType: "text/plain; charset=utf-8",
			body: Buffer.from(detail),
			cache: "no-store"
		};
	};
	try {
		const response = await fetch(new URL("/favicon.ico", url), {
			signal: controller.signal,
			redirect: "follow"
		});
		if (!response.ok) return fail("favicon 不可用");
		const contentType = (response.headers.get("content-type") ?? "").split(";")[0]?.trim() ?? "";
		const ext = Object.entries(FAVICON_MIME_BY_EXT).find(([, mime]) => mime === contentType)?.[0] ?? ".ico";
		const buffer = Buffer.from(await response.arrayBuffer());
		if (buffer.length === 0 || buffer.length > ICON_MAX_BYTES) return fail("favicon 尺寸异常");
		const target = join(ICON_DIR, `${faviconHash(url)}${ext}`);
		for (const name of readdirSync(ICON_DIR)) {
			const artifact = join(ICON_DIR, name);
			if (artifact !== target) {
				const dot = name.lastIndexOf(".");
				if (dot > 0 && name.slice(0, dot) === faviconHash(url)) rmSync(artifact, { force: true });
			}
		}
		writeFileSync(target, buffer);
		return {
			status: 200,
			contentType: contentType !== "" ? contentType : "image/x-icon",
			body: buffer,
			cache: "public, max-age=604800"
		};
	} catch (error) {
		return fail(`favicon 抓取失败：${error instanceof Error ? error.message : String(error)}`);
	} finally {
		clearTimeout(timer);
	}
}
//#endregion
//#region src/index.ts
/**
* whaletv-workbench Host half (Node): the workbench state, config save,
* one-click update, skills management, and follow-up-to-agent routes
* mounted on ctx.webServer plus a `whaletv-workbench` settings namespace.
*
* Routes (all under `/whaletv/workbench` served by one prefix seat):
*   GET  /state              → version / git facts / entry config
*   POST /config             → validate + persist workbench.json
*   POST /update             → git pull --ff-only → (changed) pnpm install
*                              → pnpm run bundle → ctx.clientModules.rebuilt
*   GET  /update/check       → fetch + ahead/behind + incoming commits
*   GET  /update/history     → rolling update-attempt log (updates.json)
*   GET  /update/progress    → live stage of the running update pipeline
*   POST /update/skip        → mark the upstream head as skipped
*   POST /update/rollback    → reset to the last update's before-SHA + rebuild
*   GET  /usage              → launch-count ledger (最近使用 rail)
*   POST /usage/record       → bump one item's launch counter
*   GET  /health             → reachability probe for every entry
*   GET  /icon?url=<origin>  → cached per-origin favicon proxy
*   GET  /skills             → invocation-neutral summaries from ctx.skills
*   POST /skills/install     → write a workbench-owned skill into
*                              $DSH_HOME/skills/<name>/SKILL.md and record it
*   POST /skills/import      → shallow-clone a git repo and copy the named
*                              skill body (bundle or flat markdown) into
*                              $DSH_HOME/skills/<name>/
*   POST /skills/remove      → park a workbench-owned skill in the trash
*                              area (recoverable; nothing deleted)
*   POST /skills/suspend     → 停用/启用: move a skill's files between the
*                              skills root and the suspended holding area
*   POST /skills/restore     → put a trashed skill's files back
*   POST /skills/purge       → hard-delete a trashed skill + its record
*   POST /skills/update      → re-clone the recorded origin and apply changes
*   GET  /skills/market/search  → aggregate SkillHub + ClawHub search
*   GET  /skills/market/detail  → one market skill's metadata + SKILL.md body
*   POST /skills/market/install → download + safe-extract a market skill ZIP
*   POST /session/followup   → ctx.agents.get(sessionId).followup(message)
*                              — the modern replacement for
*                              clipboard-copy + startSession pairing.
*
* The browser half calls these routes with same-origin fetch. The Host half
* stays intentionally thin and stable so most updates only reload the client
* bundle; when a pulled commit touches Host code, `needRestart` tells the
* user to restart dsh.
*
* @module whaletv-workbench
*/
const name = "whaletv-workbench";
const Config = z.object({
	updateRepo: z.string().default("KK-Irving/whaletv-workbench").volatile(),
	installedSkills: z.array(z.string()).default([]),
	skippedHead: z.string().default("")
});
/**
* Host services this plugin uses through ctx. `settings` (dsh SettingsForms
* on ≥ 0.1.7) is used once in apply() to turn off the auto-generated config
* page; the plugin's own bookkeeping lives in its JSON state documents
* instead of the settings document. The settings namespace is this plugin's
* profile entry id (`whaletv-workbench`, see cordis.patch.yml) — referenced
* by the generated page, not by this code.
*/
const inject = [
	"webServer",
	"clientModules",
	"skills",
	"agents",
	"settings"
];
/**
* All workbench routes live under this prefix. One `kind: 'prefix'`
* registration owns dispatch on the sub-path, reducing seven separate
* registrations to a single disposer.
*/
const ROUTE_PREFIX = "/whaletv/workbench";
/** Upper bounds for the payload the two JSON write routes accept. */
const MAX_CONFIG_BYTES = 524288;
const MAX_SKILL_BYTES = 262144;
const MAX_GROUPS = 50;
const MAX_ITEMS_PER_GROUP = 200;
const WORKBENCH_CONFIG_PATH = join(WORKBENCH_STATE_DIR, "workbench.json");
/** Legacy config location — read once for backward-compat, then migrated. */
const LEGACY_CONFIG_PATH = join(PACKAGE_DIR, "config", "workbench.json");
/** SHA accepted by the skip route: short (≥7) or full hex. */
const SHA_PATTERN = /^[0-9a-f]{7,40}$/i;
/**
* Read the entry config: `$DSH_HOME/whaletv-workbench/workbench.json` when
* present, falling back to the legacy plugin-dir path once (with implicit
* migration to the new location), then the shipped template. A broken file
* renders as a single error group so the panel remains usable.
*/
function readConfig() {
	const examplePath = join(PACKAGE_DIR, "config", "workbench.example.json");
	if (existsSync(WORKBENCH_CONFIG_PATH)) return parseConfigFile(WORKBENCH_CONFIG_PATH);
	if (existsSync(LEGACY_CONFIG_PATH)) {
		const parsed = parseConfigFile(LEGACY_CONFIG_PATH);
		try {
			writeConfig(parsed);
		} catch {}
		return parsed;
	}
	if (existsSync(examplePath)) return parseConfigFile(examplePath);
	return { groups: [] };
}
function parseConfigFile(path) {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8"));
		if (parsed === null || typeof parsed !== "object" || !Array.isArray(parsed.groups)) throw new Error(`${basename(path)} 必须是 { "groups": [...] } 结构`);
		return parsed;
	} catch (error) {
		return { groups: [{
			id: "broken",
			title: "配置读取失败",
			items: [{
				id: "broken",
				title: String(error),
				description: `检查 ${path}`
			}]
		}] };
	}
}
/**
* Collect a request body with a size cap. Resolves the parsed JSON; rejects
* with a readable message on oversize / stream errors / malformed JSON.
* @param req - the incoming request.
* @param maxBytes - upper bound for this specific request.
*/
/**
* Validate and normalize a raw WorkbenchConfig payload.
*/
function sanitizeConfig(raw) {
	if (raw === null || typeof raw !== "object" || !Array.isArray(raw.groups)) throw new Error("配置必须是 { \"groups\": [...] } 结构");
	const rawGroups = raw.groups;
	if (rawGroups.length > MAX_GROUPS) throw new Error(`分组数量超过上限（${MAX_GROUPS}）`);
	const seenGroupIds = /* @__PURE__ */ new Set();
	const seenItemIds = /* @__PURE__ */ new Set();
	return { groups: rawGroups.map((rawGroup, groupIndex) => {
		if (rawGroup === null || typeof rawGroup !== "object") throw new Error(`第 ${groupIndex + 1} 个分组不是对象`);
		const group = rawGroup;
		const id = cleanString(group.id);
		const title = cleanString(group.title);
		if (id === void 0) throw new Error(`第 ${groupIndex + 1} 个分组缺少 id`);
		if (title === void 0) throw new Error(`分组 ${id} 缺少标题`);
		if (seenGroupIds.has(id)) throw new Error(`分组 id 重复：${id}`);
		seenGroupIds.add(id);
		if (!Array.isArray(group.items)) throw new Error(`分组「${title}」的 items 必须是数组`);
		if (group.items.length > MAX_ITEMS_PER_GROUP) throw new Error(`分组「${title}」的条目数量超过上限（${MAX_ITEMS_PER_GROUP}）`);
		return {
			id,
			title,
			items: group.items.map((rawItem, itemIndex) => {
				if (rawItem === null || typeof rawItem !== "object") throw new Error(`分组「${title}」第 ${itemIndex + 1} 个条目不是对象`);
				const item = rawItem;
				const itemId = cleanString(item.id);
				const itemTitle = cleanString(item.title);
				if (itemId === void 0) throw new Error(`分组「${title}」第 ${itemIndex + 1} 个条目缺少 id`);
				if (itemTitle === void 0) throw new Error(`分组「${title}」第 ${itemIndex + 1} 个条目缺少标题`);
				if (seenItemIds.has(itemId)) throw new Error(`条目 id 重复：${itemId}`);
				seenItemIds.add(itemId);
				const cleaned = {
					id: itemId,
					title: itemTitle
				};
				const description = cleanString(item.description);
				const url = cleanString(item.url);
				const path = cleanString(item.path);
				const prompt = cleanString(item.prompt);
				if (description !== void 0) cleaned.description = description;
				if (url !== void 0) cleaned.url = url;
				if (path !== void 0) cleaned.path = path;
				if (prompt !== void 0) cleaned.prompt = prompt;
				return cleaned;
			})
		};
	}) };
}
/** Persist the workbench.json atomically (tmp file + rename). */
function writeConfig(config) {
	mkdirSync(WORKBENCH_STATE_DIR, { recursive: true });
	const tmp = `${WORKBENCH_CONFIG_PATH}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, "utf8");
	try {
		renameSync(tmp, WORKBENCH_CONFIG_PATH);
	} catch (error) {
		rmSync(tmp, { force: true });
		throw error;
	}
}
/** Read this package's version from its manifest. */
/** Assemble the GET /whaletv/workbench/state payload. */
async function buildState() {
	const [branch, head, remote] = await Promise.all([
		git([
			"rev-parse",
			"--abbrev-ref",
			"HEAD"
		]),
		git([
			"rev-parse",
			"--short",
			"HEAD"
		]),
		git([
			"remote",
			"get-url",
			"origin"
		])
	]);
	return {
		ok: true,
		version: readVersion(),
		packageDir: PACKAGE_DIR,
		installKind: head !== void 0 ? "git" : "tarball",
		git: {
			configured: head !== void 0,
			...branch !== void 0 ? { branch } : {},
			...head !== void 0 ? { head } : {},
			...remote !== void 0 ? { remote } : {}
		},
		config: readConfig(),
		capabilities: HOST_CAPABILITIES
	};
}
/**
* What THIS build of the Host half can serve. Kept in the loaded module (not
* derived from disk or package.json) so a newer client can detect that the
* running process predates a feature and degrade gracefully, instead of
* calling a route that answers "未知的工作台路由".
*/
const HOST_CAPABILITIES = ["progress", "history"];
/**
* Volatile Config fields (dsh ≥ 0.1.7 live-editable settings) resolve to
* accessor objects with a `.get()` method rather than plain values — unwrap
* before use. THE `updateRepo` BUG (v0.7.4–0.7.6): the raw accessor object
* was interpolated into the probe URLs, so every source was asked for
* `https://.../[object Object]/...` and answered 404/400/403.
*/
function readConfigValue(config, field) {
	const raw = config[field];
	const value = raw !== null && typeof raw === "object" && typeof raw.get === "function" ? raw.get() : raw;
	return typeof value === "string" && value.trim() !== "" ? value.trim() : "KK-Irving/whaletv-workbench";
}
/**
* Route a follow-up prompt into an existing live agent's inbox.
*
* Prefers the client-supplied sessionId; falls back to
* `ctx.agents.currentInitiator()` which is only meaningful when the caller
* itself already runs inside an agent-scoped async chain — usually not the
* case for an HTTP handler, so browsers should pass sessionId whenever the
* visible session id is known.
*/
function submitFollowup(ctx, request) {
	const prompt = request.prompt.trim();
	if (prompt === "") return {
		ok: false,
		error: "提示词不能为空"
	};
	const agent = request.sessionId !== void 0 && request.sessionId !== "" ? ctx.agents.get(request.sessionId) : ctx.agents.currentInitiator();
	if (agent === void 0) return {
		ok: false,
		error: request.sessionId === void 0 ? "未提供 sessionId 且当前请求无 initiator——请从前端传入当前会话 id" : `未找到会话：${request.sessionId}`
	};
	agent.followup(createUserMessage({
		content: [{
			type: "text",
			text: prompt
		}],
		source: { kind: "user" }
	}));
	return {
		ok: true,
		sessionId: agent.id
	};
}
/**
* Extract the sub-path a request landed on within the workbench route
* prefix. Strips the shared prefix and any query string.
*/
function subPath(req) {
	const noQuery = (req.url ?? "").split("?", 1)[0] ?? "";
	return noQuery.startsWith(ROUTE_PREFIX) ? noQuery.slice(18) : "";
}
/**
* Register the workbench routes and the settings namespace.
*
* One `kind: 'prefix'` seat covers every sub-path under
* `/whaletv/workbench/*` and dispatches internally; a closure-scoped
* `updating` flag prevents concurrent update runs and never leaks across
* plugin hot-reloads. The settings namespace joins the plugin's Host state
* to the browser card by name.
*
* @param ctx - host context populated with the injected services.
* @param config - schemastery-resolved config (composition entry + user layer + defaults).
*/
function apply(ctx, config) {
	sweepStagingDir();
	const settingsForms = ctx.settings;
	try {
		settingsForms?.configure?.({ auto: false });
	} catch {}
	const skillProvider = registerWorkbenchSkillProvider(ctx);
	let updating = false;
	ctx.effect(() => {
		const disposeRoutes = ctx.webServer.register({
			kind: "prefix",
			path: ROUTE_PREFIX,
			handler: (req, res) => {
				const sub = subPath(req);
				const method = req.method;
				if (sub === "/state" && (method === void 0 || method === "GET" || method === "HEAD")) {
					buildState().then((state) => {
						sendJson(res, 200, state);
					}, (error) => {
						sendJson(res, 500, {
							ok: false,
							error: String(error)
						});
					});
					return;
				}
				if (sub === "/config") {
					if (method !== "POST") {
						sendJson(res, 405, {
							ok: false,
							error: "仅支持 POST 请求"
						});
						return;
					}
					readJsonBody(req, MAX_CONFIG_BYTES).then((raw) => {
						try {
							writeConfig(sanitizeConfig(raw));
							sendJson(res, 200, { ok: true });
						} catch (error) {
							sendJson(res, 400, {
								ok: false,
								error: error instanceof Error ? error.message : String(error)
							});
						}
					}, (error) => {
						sendJson(res, 400, {
							ok: false,
							error: error instanceof Error ? error.message : String(error)
						});
					});
					return;
				}
				if (sub === "/update") {
					if (method !== "POST") {
						sendJson(res, 405, {
							ok: false,
							error: "仅支持 POST 请求"
						});
						return;
					}
					if (updating) {
						sendJson(res, 409, {
							ok: false,
							error: "已有更新正在进行中，请稍候。"
						});
						return;
					}
					updating = true;
					runUpdate(ctx, readConfigValue(config, "updateRepo")).then((result) => {
						if (result.ok && result.changed === true) clearSkippedHead();
						sendJson(res, result.ok ? 200 : 500, result);
					}, (error) => {
						sendJson(res, 500, {
							ok: false,
							error: String(error)
						});
					}).finally(() => {
						updating = false;
					});
					return;
				}
				if (sub === "/update/check" && (method === void 0 || method === "GET" || method === "HEAD")) {
					runUpdateCheck(readSkippedHead(), readConfigValue(config, "updateRepo")).then((result) => {
						sendJson(res, result.ok ? 200 : 500, result);
					}, (error) => {
						sendJson(res, 500, {
							ok: false,
							upToDate: false,
							error: String(error)
						});
					});
					return;
				}
				if (sub === "/update/history" && (method === void 0 || method === "GET" || method === "HEAD")) {
					sendJson(res, 200, {
						ok: true,
						entries: readUpdateHistory()
					});
					return;
				}
				if (sub === "/update/skip") {
					if (method !== "POST") {
						sendJson(res, 405, {
							ok: false,
							error: "仅支持 POST 请求"
						});
						return;
					}
					readJsonBody(req, 4096).then(async (raw) => {
						try {
							const request = raw;
							const sha = typeof request.sha === "string" ? request.sha.trim() : "";
							if (!SHA_PATTERN.test(sha)) throw new Error(`sha 必须是 7-40 位十六进制，收到：${sha || "<空>"}`);
							writeSkippedHead(sha.toLowerCase());
							sendJson(res, 200, {
								ok: true,
								skippedHead: sha.toLowerCase()
							});
						} catch (error) {
							sendJson(res, 400, {
								ok: false,
								error: error instanceof Error ? error.message : String(error)
							});
						}
					}, (error) => {
						sendJson(res, 400, {
							ok: false,
							error: error instanceof Error ? error.message : String(error)
						});
					});
					return;
				}
				if (sub === "/update/rollback") {
					if (method !== "POST") {
						sendJson(res, 405, {
							ok: false,
							error: "仅支持 POST 请求"
						});
						return;
					}
					if (updating) {
						sendJson(res, 409, {
							ok: false,
							error: "已有更新或回滚正在进行中，请稍候。"
						});
						return;
					}
					updating = true;
					runUpdateRollback(ctx).then((result) => {
						sendJson(res, result.ok ? 200 : 500, result);
					}, (error) => {
						sendJson(res, 500, {
							ok: false,
							error: String(error)
						});
					}).finally(() => {
						updating = false;
					});
					return;
				}
				if (sub === "/update/progress" && (method === void 0 || method === "GET" || method === "HEAD")) {
					sendJson(res, 200, readUpdateProgress());
					return;
				}
				if (sub === "/usage" && (method === void 0 || method === "GET" || method === "HEAD")) {
					sendJson(res, 200, {
						ok: true,
						usage: readUsage()
					});
					return;
				}
				if (sub === "/usage/record") {
					if (method !== "POST") {
						sendJson(res, 405, {
							ok: false,
							error: "仅支持 POST 请求"
						});
						return;
					}
					readJsonBody(req, 4096).then((raw) => {
						try {
							const itemId = typeof raw.itemId === "string" ? raw.itemId.trim() : "";
							if (itemId === "") throw new Error("itemId 不能为空");
							recordUsage(itemId);
							sendJson(res, 200, { ok: true });
						} catch (error) {
							sendJson(res, 400, {
								ok: false,
								error: error instanceof Error ? error.message : String(error)
							});
						}
					}, (error) => {
						sendJson(res, 400, {
							ok: false,
							error: error instanceof Error ? error.message : String(error)
						});
					});
					return;
				}
				if (sub === "/health" && (method === void 0 || method === "GET" || method === "HEAD")) {
					runHealthCheck(readConfig()).then((results) => {
						sendJson(res, 200, {
							ok: true,
							results
						});
					}, (error) => {
						sendJson(res, 500, {
							ok: false,
							error: String(error)
						});
					});
					return;
				}
				if (sub === "/icon" && (method === void 0 || method === "GET" || method === "HEAD")) {
					serveFavicon(new URL(req.url ?? "/", "http://localhost").searchParams.get("url") ?? "").then((icon) => {
						res.writeHead(icon.status, {
							"Content-Type": icon.contentType,
							"Content-Length": icon.body.length,
							"Cache-Control": icon.cache
						});
						res.end(method === "HEAD" ? void 0 : icon.body);
					}, (error) => {
						sendJson(res, 500, {
							ok: false,
							error: String(error)
						});
					});
					return;
				}
				if (sub === "/skills" && (method === void 0 || method === "GET" || method === "HEAD")) {
					buildSkillList(ctx, readInstalledRecords()).then((payload) => {
						sendJson(res, payload.ok ? 200 : 500, payload);
					}, (error) => {
						sendJson(res, 500, {
							ok: false,
							skills: [],
							complete: false,
							error: String(error)
						});
					});
					return;
				}
				if (sub === "/skills/debug" && (method === void 0 || method === "GET" || method === "HEAD")) {
					buildSkillDebug(ctx).then((payload) => {
						sendJson(res, 200, payload);
					}, (error) => {
						sendJson(res, 500, {
							ok: false,
							error: String(error)
						});
					});
					return;
				}
				if (sub === "/skills/install") {
					if (method !== "POST") {
						sendJson(res, 405, {
							ok: false,
							error: "仅支持 POST 请求"
						});
						return;
					}
					readJsonBody(req, MAX_SKILL_BYTES).then(async (raw) => {
						try {
							const request = raw;
							const skillName = cleanString(request.name);
							const content = typeof request.content === "string" ? request.content : "";
							if (skillName === void 0) throw new Error("skill 名称不能为空");
							if (content.trim() === "") throw new Error("skill 内容不能为空");
							const writtenTo = installSkillOnDisk(skillName, content);
							upsertInstalledRecords([{
								...clearSkillLifecycleForReinstall(skillName),
								installedAt: (/* @__PURE__ */ new Date()).toISOString()
							}]);
							skillProvider.invalidate();
							sendJson(res, 200, {
								ok: true,
								writtenTo
							});
						} catch (error) {
							sendJson(res, 400, {
								ok: false,
								error: error instanceof Error ? error.message : String(error)
							});
						}
					}, (error) => {
						sendJson(res, 400, {
							ok: false,
							error: error instanceof Error ? error.message : String(error)
						});
					});
					return;
				}
				if (sub === "/skills/import") {
					if (method !== "POST") {
						sendJson(res, 405, {
							ok: false,
							error: "仅支持 POST 请求"
						});
						return;
					}
					readJsonBody(req, MAX_SKILL_BYTES).then(async (raw) => {
						try {
							const request = raw;
							if (typeof request.url !== "string") throw new Error("url 必须是字符串");
							if (typeof request.name !== "string") throw new Error("name 必须是字符串");
							const outcome = await importSkillFromGit(request);
							skillProvider.invalidate();
							const installedAt = (/* @__PURE__ */ new Date()).toISOString();
							const sourceByName = new Map((outcome.sources ?? []).map((entry) => [entry.name, entry.subPath]));
							upsertInstalledRecords(outcome.installed.map((name) => ({
								...clearSkillLifecycleForReinstall(name),
								sourceUrl: request.url,
								...outcome.sha !== void 0 ? { sha: outcome.sha } : {},
								...sourceByName.get(name) !== void 0 && sourceByName.get(name) !== "" ? { subPath: sourceByName.get(name) } : {},
								...typeof request.ref === "string" && request.ref.trim() !== "" ? { ref: request.ref.trim() } : {},
								installedAt
							})));
							sendJson(res, 200, {
								ok: true,
								installed: outcome.installed,
								...outcome.skipped !== void 0 ? { skipped: outcome.skipped } : {},
								...outcome.writtenTo !== void 0 ? { writtenTo: outcome.writtenTo } : {},
								output: truncate(outcome.output)
							});
						} catch (error) {
							sendJson(res, 400, {
								ok: false,
								error: error instanceof Error ? error.message : String(error)
							});
						}
					}, (error) => {
						sendJson(res, 400, {
							ok: false,
							error: error instanceof Error ? error.message : String(error)
						});
					});
					return;
				}
				if (sub === "/skills/remove") {
					if (method !== "POST") {
						sendJson(res, 405, {
							ok: false,
							error: "仅支持 POST 请求"
						});
						return;
					}
					readJsonBody(req, MAX_SKILL_BYTES).then(async (raw) => {
						try {
							const skillName = cleanString(raw.name);
							if (skillName === void 0) throw new Error("skill 名称不能为空");
							const { trashEntry } = removeSkillOnDisk(skillName);
							upsertInstalledRecords([{
								...readInstalledRecords().find((entry) => entry.name === skillName) ?? {
									name: skillName,
									installedAt: (/* @__PURE__ */ new Date()).toISOString()
								},
								trashedAt: (/* @__PURE__ */ new Date()).toISOString(),
								trashEntry
							}]);
							skillProvider.invalidate();
							sendJson(res, 200, { ok: true });
						} catch (error) {
							sendJson(res, 400, {
								ok: false,
								error: error instanceof Error ? error.message : String(error)
							});
						}
					}, (error) => {
						sendJson(res, 400, {
							ok: false,
							error: error instanceof Error ? error.message : String(error)
						});
					});
					return;
				}
				if (sub === "/skills/suspend") {
					if (method !== "POST") {
						sendJson(res, 405, {
							ok: false,
							error: "仅支持 POST 请求"
						});
						return;
					}
					readJsonBody(req, MAX_SKILL_BYTES).then(async (raw) => {
						try {
							const request = raw;
							const skillName = cleanString(request.name);
							if (skillName === void 0) throw new Error("skill 名称不能为空");
							suspendSkillOnDisk(skillName, request.suspended !== false);
							skillProvider.invalidate();
							sendJson(res, 200, { ok: true });
						} catch (error) {
							sendJson(res, 400, {
								ok: false,
								error: error instanceof Error ? error.message : String(error)
							});
						}
					}, (error) => {
						sendJson(res, 400, {
							ok: false,
							error: error instanceof Error ? error.message : String(error)
						});
					});
					return;
				}
				if (sub === "/skills/restore") {
					if (method !== "POST") {
						sendJson(res, 405, {
							ok: false,
							error: "仅支持 POST 请求"
						});
						return;
					}
					readJsonBody(req, MAX_SKILL_BYTES).then(async (raw) => {
						try {
							const skillName = cleanString(raw.name);
							if (skillName === void 0) throw new Error("skill 名称不能为空");
							restoreSkillFromTrash(skillName);
							skillProvider.invalidate();
							sendJson(res, 200, { ok: true });
						} catch (error) {
							sendJson(res, 400, {
								ok: false,
								error: error instanceof Error ? error.message : String(error)
							});
						}
					}, (error) => {
						sendJson(res, 400, {
							ok: false,
							error: error instanceof Error ? error.message : String(error)
						});
					});
					return;
				}
				if (sub === "/skills/purge") {
					if (method !== "POST") {
						sendJson(res, 405, {
							ok: false,
							error: "仅支持 POST 请求"
						});
						return;
					}
					readJsonBody(req, MAX_SKILL_BYTES).then(async (raw) => {
						try {
							const skillName = cleanString(raw.name);
							if (skillName === void 0) throw new Error("skill 名称不能为空");
							purgeSkillTrash(skillName);
							skillProvider.invalidate();
							sendJson(res, 200, { ok: true });
						} catch (error) {
							sendJson(res, 400, {
								ok: false,
								error: error instanceof Error ? error.message : String(error)
							});
						}
					}, (error) => {
						sendJson(res, 400, {
							ok: false,
							error: error instanceof Error ? error.message : String(error)
						});
					});
					return;
				}
				if (sub === "/skills/update") {
					if (method !== "POST") {
						sendJson(res, 405, {
							ok: false,
							error: "仅支持 POST 请求"
						});
						return;
					}
					readJsonBody(req, MAX_SKILL_BYTES).then(async (raw) => {
						try {
							const name = cleanString(raw.name);
							if (name === void 0) throw new Error("name 不能为空");
							const record = readInstalledRecords().find((entry) => entry.name === name);
							if (record === void 0) throw new Error(`没有「${name}」的安装记录，无法检查更新`);
							if (record.trashedAt !== void 0) throw new Error(`「${name}」已在回收站：请先恢复再检查更新`);
							if (record.disabled === true) throw new Error(`「${name}」处于停用状态：请先启用再检查更新`);
							if (record.sourceUrl === void 0 || record.sourceUrl === "") throw new Error(`「${name}」是手写技能，没有来源仓库可更新`);
							const outcome = await importSkillFromGit({
								url: record.sourceUrl,
								name,
								...record.subPath !== void 0 && record.subPath !== "" ? { subPath: record.subPath } : {},
								...record.ref !== void 0 && record.ref !== "" ? { ref: record.ref } : {}
							});
							skillProvider.invalidate();
							const sha = outcome.sha;
							const changed = sha !== void 0 && record.sha !== void 0 && sha !== record.sha;
							if (sha !== void 0) upsertInstalledRecords([{
								...record,
								sha,
								installedAt: (/* @__PURE__ */ new Date()).toISOString()
							}]);
							sendJson(res, 200, {
								ok: true,
								changed,
								...sha !== void 0 ? { sha } : {},
								installed: outcome.installed
							});
						} catch (error) {
							sendJson(res, 400, {
								ok: false,
								error: error instanceof Error ? error.message : String(error)
							});
						}
					}, (error) => {
						sendJson(res, 400, {
							ok: false,
							error: error instanceof Error ? error.message : String(error)
						});
					});
					return;
				}
				if (sub === "/skills/market/search" && (method === void 0 || method === "GET" || method === "HEAD")) {
					const url = new URL(req.url ?? "/", "http://localhost");
					searchMarket(url.searchParams.get("q") ?? "", {
						source: url.searchParams.get("source") ?? void 0,
						page: Number.parseInt(url.searchParams.get("page") ?? "1", 10) || 1,
						installedNames: readInstalledNamesForMarket()
					}).then((result) => {
						sendJson(res, 200, result);
					}, (error) => {
						sendJson(res, 500, {
							ok: false,
							items: [],
							sources: [],
							errors: [String(error)]
						});
					});
					return;
				}
				if (sub === "/skills/market/detail" && (method === void 0 || method === "GET" || method === "HEAD")) {
					const url = new URL(req.url ?? "/", "http://localhost");
					const slug = url.searchParams.get("slug") ?? "";
					if (slug === "") {
						sendJson(res, 400, {
							ok: false,
							error: "slug 不能为空"
						});
						return;
					}
					marketDetail(url.searchParams.get("source") ?? "skillhub", slug, url.searchParams.get("owner") ?? void 0).then((detail) => {
						sendJson(res, 200, { ...detail });
					}, (error) => {
						sendJson(res, 502, {
							ok: false,
							error: error instanceof Error ? error.message : String(error)
						});
					});
					return;
				}
				if (sub === "/skills/market/install") {
					if (method !== "POST") {
						sendJson(res, 405, {
							ok: false,
							error: "仅支持 POST 请求"
						});
						return;
					}
					readJsonBody(req, 8192).then(async (raw) => {
						try {
							const request = raw;
							const slug = typeof request.slug === "string" ? request.slug.trim() : "";
							if (slug === "") throw new Error("slug 不能为空");
							if (!/^[a-z0-9][a-z0-9._-]*$/i.test(slug)) throw new Error(`slug 含非法字符：${slug}`);
							const outcome = await installMarketSkill({
								source: request.source,
								slug,
								...typeof request.ownerHandle === "string" && request.ownerHandle !== "" ? { ownerHandle: request.ownerHandle } : {}
							});
							if (!outcome.ok) throw new Error(outcome.error);
							upsertInstalledRecords([{
								...clearSkillLifecycleForReinstall(outcome.dirName),
								installedAt: (/* @__PURE__ */ new Date()).toISOString(),
								market: {
									source: outcome.source === "clawhub" ? "clawhub" : "skillhub",
									slug,
									...request.ownerHandle !== void 0 && request.ownerHandle !== "" ? { ownerHandle: request.ownerHandle } : {}
								}
							}]);
							skillProvider.invalidate();
							sendJson(res, 200, {
								ok: true,
								name: outcome.name,
								dir: outcome.dir
							});
						} catch (error) {
							sendJson(res, 400, {
								ok: false,
								error: error instanceof Error ? error.message : String(error)
							});
						}
					}, (error) => {
						sendJson(res, 400, {
							ok: false,
							error: error instanceof Error ? error.message : String(error)
						});
					});
					return;
				}
				if (sub === "/session/followup") {
					if (method !== "POST") {
						sendJson(res, 405, {
							ok: false,
							error: "仅支持 POST 请求"
						});
						return;
					}
					readJsonBody(req, MAX_SKILL_BYTES).then((raw) => {
						try {
							const request = raw;
							if (typeof request.prompt !== "string") throw new Error("prompt 必须是字符串");
							const result = submitFollowup(ctx, request);
							sendJson(res, result.ok ? 200 : 404, result);
						} catch (error) {
							sendJson(res, 400, {
								ok: false,
								error: error instanceof Error ? error.message : String(error)
							});
						}
					}, (error) => {
						sendJson(res, 400, {
							ok: false,
							error: error instanceof Error ? error.message : String(error)
						});
					});
					return;
				}
				sendJson(res, 404, {
					ok: false,
					error: `未知的工作台路由：${sub}`
				});
			}
		});
		return () => {
			disposeRoutes();
		};
	}, "whaletv-workbench: http routes");
}
//#endregion
export { Config, apply, approvalKeysFor, grantBuildApproval, inject, isBuildApprovalRefusal, mergeMarketResults, name, resolveProfileDir, sanitizeSkillDirName };
