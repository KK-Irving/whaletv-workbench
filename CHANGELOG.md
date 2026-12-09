# Changelog

Notable changes per version. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) loosely; pre-1.0 minor bumps carry feature-level changes because the API surface is still shaping up.

## 0.8.21 — 2026-12-09

### Fixed

- **对齐 harness master（dsh alignment 恢复绿）。** 周度对齐检查在 12-07 转红暴露了
  三处上游漂移，逐一修复：
  - **`link-harness-deps.mjs` 索引改为广度优先**：harness 把框架层（cordis /
    schemastery / cosmokit 等 13 个包）从 `packages/` 迁到 `vendor/`，而旧的
    深度优先索引带着 400 个 manifest 的配额在 `packages/**` 深处耗尽——
    实测恰好 401 个停下，`@deepseek-ai/cordis` / `@deepseek-ai/schemastery`
    根本没进索引，导致类型检查大面积 TS2307。现改 BFS + 配额 2000（实测全树
    472 个 manifest 完整入索引，vendor 浅层必然先于深层入队）；包名未变，
    导入面无需迁移。
  - **`@types/react` 18 → 19**（peer `react` 放宽为 `^18.2.0 || ^19.0.0`）：
    harness 已迁 React 19 类型，其 primitives 的 d.ts 以 React 19 的
    `ReactNode`（含 `bigint`）签名，用 18 类型做 JSX 检查产生几十个 TS2786。
    React 19 类型是超集，对仍跑 React 18 运行时的旧版 dsh 同样兼容。
  - **`openPath` 跨版本迁移**：`remote.session.openWorkspacePath` 在 master 上
    被移除，继任者是 workspace-files API 的 `remote.desktopFiles.open({ path })`。
    按本仓库既有的结构化访问模式改写：优先新接口、缺失时回退旧接口、两者皆无
    给出可读报错——一个构建同时兼容新旧运行时，inject 清单不变。
  - 修复后本地以「harness master lib + React 19 类型」全量 `tsc --noEmit` 为
    0 错误（等价 CI 对齐检查的第 8 步），全链 smoke 绿，client bundle 重建。

## 0.8.20 — 2026-10-15

### Added

- **技能生命周期完整化：停用 / 启用、卸载进回收站、恢复、彻底删除。** 之前卸载是
  直接硬删（这也是面板迟迟不提供删除按钮的原因）；现在整个生命周期都可控：
  - **停用 / 启用**（`POST /skills/suspend`）：技能文件移出 `$DSH_HOME/skills/`
    到工作台状态目录的停放区（`.skills-suspended/`）——dsh 自带的
    dsh-skill-filesystem 与工作台自有 provider 都直接扫技能根目录，只加标记
    挡不住它们的发现，所以停用必须是物理移出。启用移回；期间若技能根目录出现
    同名条目则拒绝覆盖。
  - **卸载进回收站**（`POST /skills/remove` 语义变更）：文件移入 `.skills-trash/`
    （带时间戳后缀，重装同名永不互相覆盖），版本记录保留 `trashedAt` + 条目名。
    **不再有任何静默硬删路径。**
  - **恢复**（`POST /skills/restore`）：原样放回技能根目录；根目录同名时拒绝。
  - **彻底删除**（`POST /skills/purge`）：唯一硬删路径，删停放副本 + 记录，
    面板经危险色确认弹窗。
  - 重装（手写/导入/市场）自动清掉同名的停放/回收站副本，不留孤儿。
  - `GET /skills` 投影新增 `suspended` / `trashed` 两组列表（旧 Host 无此字段，
    客户端按 undefined 隐藏）。
  - 面板：已装卡片新增「停用」「卸载」按钮（卸载走确认弹窗）；列表下方新增
    「已停用」「回收站」两个区块，分别提供「启用」与「恢复 / 彻底删除」。
  - 已停用 / 已在回收站的技能，「检查更新」给出可读的 400 而不是静默覆盖。
- **在途请求取消**：新增 `src/client/net.ts` 请求注册表——每个 Host 请求带
  AbortController，面板卸载（关闭或热替换）时统一 abort。此前面板关闭瞬间的
  在途请求会把结果/错误写进已卸载组件或残留 store（「更新失败」假警报）。所有
  会把错误写入用户可见状态的 catch 路径（更新流 / 技能区 / 市场 / 数据加载）
  都加了 abort 静默。
- **市场详情来源链接**：SkillHub / ClawHub 详情响应里自报的 homepage /
  repository 字段原样透传为 `sourceUrl`，详情弹窗展示「来源页面」链接（经
  客户端开页路由）；来源不提供就不显示，**不合成任何 URL**。
- **发版工程**：`pnpm run release:notes` 生成 `.artifacts/release-v<版本>.md`
  （兼容 dsh 版本行 + CHANGELOG 对应条目 + lib/ 产物 SHA256SUMS）与
  `SHA256SUMS`，发 GitHub Release 直接粘贴；新增 Issue 模板（bug / feature
  结构化表单）；新增 AGENTS.md 固化跨 Agent 仓库约定。

### Changed

- smoke-host 新增完整生命周期集成断言（装 → 停 → 启 → 卸 → 恢复 → 彻底删除 →
  投影校验 → 未知名 400）；`needRestart` 纪律不变：本版含 Host 改动，更新后需
  重启 dsh web 生效。

## 0.8.19 — 2026-10-08

### Removed

- **移除「面板内重启 dsh」功能（含路由、UI、徽标、helper 与 ADR）。** 面板不再提供
  任何主动重启 harness 的入口：
  - 删除 Host 侧 `GET /restart/plan`、`POST /restart` 两条路由与 `src/restart.ts`
    （分离助手重启机制、回环校验 `isLoopbackRequest` 一并移除）；`HOST_CAPABILITIES`
    去掉 `restart`，只保留 `progress` / `history`。
  - 删除客户端 `useRestart` hook、顶栏「重启 dsh」按钮、「服务端待重启」与桌面端
    外部入口徽标、重启遮罩层，以及相关 CSS（`skewBadge` / `restartOverlay` /
    `restartTitle` / `restartHint`）与 `HOST_SKEW_HINT` 文案。
  - 删除 wire 类型 `WorkbenchRestartPlan` / `WorkbenchRestartResult` 及
    `contract` 的 `restartPlan` / `restart` 两个方法。
  - 删除 ADR `0003-restart-is-manual-on-desktop.md`；README 架构图 / 目录结构、
    ROADMAP ADR 行同步去除对应条目。
  - smoke-host 增加防回归断言：`/restart/plan` 与 `/restart` 均返回 404。
- **保留** 更新结果里的 `needRestart` 文字提示：Host 代码变更后，面板与更新历史
  仍会提示「需重启 dsh」，由用户用托盘菜单「重启 Web 服务」手动完成——移除的只是
  插件代替用户执行重启这件事，不是「是否需要重启」的告知。

## 0.8.18 — 2026-10-08

### Fixed

- **`isSemverGt` 的预发布版本比较纠错（影响 tarball 更新通道的「检查更新」）。**
  旧实现把整段预发布标签当字符串字典序比较，导致两处误判：
  - **数字标识符错序**：`1.0.0-rc.2` 被判为比 `1.0.0-rc.10` 新（`'rc.2' > 'rc.10'`
    字典序为真）——`rc` 系列只要进位到两位数就比较翻车；
  - **正式版与预发布倒置**：`1.0.0` 被判为**不**比 `1.0.0-rc.1` 新（注释写的是
    「正式版高于自身预发布」，代码却做反了），`1.0.0-rc.1` 反被判为比 `1.0.0` 新。
  由于 tarball 通道按本插件 `package.json` 版本与更新仓库版本比对，而对齐的 dsh
  走 `-rc.N` 预发布号，这条比较的边界必须准确。现按 SemVer §11 实现：发行三元组
  逐段数值比较，预发布尾段逐标识符比较（纯数字标识符按**数值**排序，故 `rc.2`
  排在 `rc.10` 之前；数字标识符低于字母数字标识符；标识符更长者更高），正式版恒高于
  其任何预发布；构建元数据（`+…`）不参与排序。

### Added

- **纯函数单测（`node --test`，`pnpm run test:unit`）。** 新增
  `scripts/unit.mjs`，覆盖版本比较的正式/预发布/混合标识符/构建元数据/畸形输入边界，
  以及 `parseVersionField` 的提取与拒绝路径。与三个 mock 驱动的 smoke 不同，本套件
  **不需要构建产物、也不需要链接 `@deepseek-ai/*` peer**：它直接导入新拆出的零依赖
  叶子模块 `src/semver.ts`（Node 做类型擦除），因此在全新 CI 检出与开发机上行为一致。
  已前置进 `smoke` / `smoke:ci` 链（在 lint 之后、脚本 smoke 之前）。

### Changed

- **版本比较逻辑抽成独立叶子模块 `src/semver.ts`**（`isSemverGt` /
  `parseVersionField`），不引入任何 node builtin 或 dsh 依赖，供单测直接导入；
  `src/update.ts` 从该模块导入并原样 re-export，对外接口与行为（除上述纠错外）不变。

## 0.8.17 — 2026-09-30

### Added

- **技能市场（P3-22 落地，聚合双源）**：技能区新增「已装 / 市场」切换。市场面板聚合
  **SkillHub**（`api.skillhub.tencent.com`，腾讯云国内镜像，17 万+ 技能，支持中文）
  与 **ClawHub**（`clawhub.ai`）两个社区：关键词搜索（按下载量排序、同 slug 去重、
  已装置顶）、来源徽标 + 认证标 + 下载/收藏热度、点「详情」看 **SKILL.md 正文**
  （SkillHub file API 渲染为面板内 Markdown），「安装」下载 ZIP 并经**自研安全解包**
  （中央目录驱动、store+deflate、条目数/解压总量/单文件三重上限、逐条目 zip-slip
  防护）落到 `$DSH_HOME/skills/<kebab-slug>`，写入市场来源的版本记录（为后续
  「市场技能检查更新」留痕），并触发 provider 立即失效。
- 外部请求全部由 **Host 代理**（浏览器页面无法跨过两个社区缺失的 CORS 头）；
  任一数据源失败被隔离上报，另一源照常应答。
- 新路由：`GET /skills/market/search`、`GET /skills/market/detail`、
  `POST /skills/market/install`（`src/skill-market.ts`，纯函数
  `mergeMarketResults` / `sanitizeSkillDirName` 导出供冒烟断言）。
- SkillsSection 打开时不再渲染市场搜索的状态（切到「市场」才挂载），避免后台
  请求。

## 0.8.16 — 2026-09-30

### Changed

- **WorkbenchPanel 拆分完成（P4-26 收尾）**：`WorkbenchPanel.tsx` 1661 → 589 行，
  拆出 `src/client/panel/` 的 11 个职责单一的文件——
  - 纯函数：`entry-helpers.ts`（目标解析/草稿/重排代数）、`notices.ts`
    （自动关闭窗口/热注入存活标记/HOST 偏斜文案）；
  - 组件：`ItemForm.tsx` / `ItemCard.tsx` / `RecentBar.tsx` /
    `UpdateCheckBanner.tsx` / `ConfirmDialog.tsx`；
  - 领域 hooks：`usePanelData.ts`（数据加载 + 可达性）、`useUpdateFlow.ts`
    （更新流 + 进度轮询 + 通知自动关闭）、`useEntriesEditing.ts`
    （编辑态 + 持久化 + 拖拽/键盘重排）、`useRestart.ts`（计划探测 + 受守卫的
    重启流程）。
  纯内部重组：对外 `contract.ts` 与全部行为不变，逐字搬移；顺带把
  `toggleEditMode` 在 setState updater 内嵌套调用其它 setState 的反模式
  （React 18 StrictMode 下 updater 必须纯）改为顺序调用。

## 0.8.15 — 2026-09-30

### Changed

- **「重启 dsh」按钮移到「刷新」旁边。** 之前排在最右侧（✕ 之前），把
  刷新 / 检查更新 / 编辑 往中间挤，排版难看。现在与「刷新」同属维护类操作
  放在一起；两个状态徽标（服务端待重启 / 手动重启入口）保持在右侧原位。

## 0.8.14 — 2026-09-30

### Docs

- **新增 ADR 0003：桌面端不做面板内重启**
  （`docs/adr/0003-restart-is-manual-on-desktop.md`）——把 0.8.9 → 0.8.13 这段
  弯路连同证据落成决策记录：桌面端 harness 是 Electron shell 的 IPC 子进程，双方
  协议里没有 restart；子进程自行退出会被判为崩溃；子进程命令行缺少 shell 注入的
  `ELECTRON_RUN_AS_NODE=1`，手工运行会启动第二个实例并抢占端口与单实例锁。结论：
  只有普通 Node CLI 宿主由插件重启，桌面端 / systemd 一律手动并给出精确入口，
  **且桌面端不再返回任何可复制命令**；dsh 若将来开放重启通道，本 ADR 需重评。
- README 目录结构标注现有三个 ADR；ADR 0001 中指向尚不存在的 0003 的引用改为就地
  说明；ROADMAP P4-29 更新为实际编号（原计划的 `0003-update-via-git-pull` 顺延为
  `0004`，覆盖 0.8.1 直连 `pnpm add` 与 0.8.10 构建白名单自动授权两件事）。
- `src/restart.ts` 模块注释同步到 0.8.13 之后的真实行为（原文仍在描述已移除的
  `app.relaunch()` 方案）。

## 0.8.13 — 2026-09-30

### Fixed

- **「重启 dsh」在桌面端会把应用搞坏——已改为诚实的指引。** 0.8.12 试图让桌面端
  走 Electron 重启，更早的版本则给出「可复制的启动命令」；后者直接造成了故障：
  - 桌面端的 harness 是 **shell（Electron 主进程）的 IPC 子进程**
    （`spawn(node, [hostEntry…], { stdio: […, 'ipc'] })`），双方协议里只有
    `shutdown` / `quit-inspection` / `update-tasks`，**没有 restart**；子进程自行
    退出会被 shell 判定为崩溃（日志里的 `dsh desktop host stopped`）；
  - 弹窗给出的命令（`Harness.exe <hostEntry>`）缺少 shell 注入的
    `ELECTRON_RUN_AS_NODE=1`，手工运行等于**启动第二个应用实例**：抢占
    `127.0.0.1:19387` → `EADDRINUSE` 崩溃日志 + 单实例锁 →「已打开了进程」，
    只能杀进程恢复。
  现在：桌面端返回 `relaunchable: false` 且**不再返回任何可复制命令**；面板也不再
  渲染重启按钮，改为显示入口徽标（托盘菜单 →「Restart App and Host」/「重启 App
  和 Host」），说明按宿主形态给出。只有真正的 Node CLI 宿主保留「分离助手等待父
  进程退出再拉起」的重启路径。

## 0.8.12 — 2026-09-30

### Fixed

- **桌面端（Electron）不再只是「给你一条命令自己重启」。** 之前只要检测到
  `process.versions.electron` 就一律判定「无法自救重启」，重启按钮因此退化成
  复制命令——对桌面端用户等于没有这个功能。现在按宿主实际情况分三种策略：
  - **`electron`**：当前进程就是桌面端主进程（harness 入口被交给 Electron
    二进制作为主脚本运行）时，直接调用 Electron 官方重启 API
    `app.relaunch()` + `app.exit()`——干净退出、以同样参数重开，无需 PID 操作；
  - **`helper`**：普通 Node CLI 宿主，仍走「分离助手等父进程退出后再拉起」
    的路径（含托管方抢跑窗口）；
  - **`manual`**：只有两种确实做不到的情况才让用户手动——systemd 托管
    （退出会连带 unit 的 cgroup 杀掉替代进程）与启动入口无法识别。
  `GET /restart/plan` 现在返回 `strategy` 字段，确认弹窗也按策略说明会发生
  什么（例如「应用窗口会关闭并自动重新打开」）。

## 0.8.11 — 2026-09-30

### Fixed

- **「重启 dsh」在更新后立刻点会报「未知的工作台路由：/restart/plan」。**
  这是 host/client 版本偏斜，不是路由错误：客户端 bundle 在更新后会热注入，
  而 **Host 半只在 dsh 进程启动时加载**——所以刚更新完的那段时间，面板比它
  对话的服务端新，路由还不存在。现在：
  - `GET /state` 额外返回 `capabilities`（**随已加载的代码走**，不是从磁盘
    package.json 读的版本号——那个在更新后就已经是新版本了），面板据此判断
    服务端是否支持重启；
  - 服务端不支持时，面板显示「服务端待重启」徽标，点击给出可操作说明：
    **先用托盘菜单「重启 Web 服务」重启一次 dsh**，之后面板内重启即可用；
  - 老版本 Host（没有 `capabilities` 字段）仍会返回原文错误，面板把这条
    错误翻译成同一段说明，不再直接把原始报错抛给用户。

## 0.8.10 — 2026-09-30

### Fixed

- **tarball 更新被 pnpm 的构建白名单拦住，每次必失败。** 在启用
  build-approval 的宿主上（DSH Desktop 自带的就是），`pnpm add
  github:…` 会因为「git 托管依赖需要 prepare」而报
  `[ERR_PNPM_IGNORED_BUILDS]` / `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`，
  且要求的白名单键**绑定到本次抓取的 commit**——手动 `pnpm approve-builds`
  批准过一次，下个版本又会被拦。修复分三层（`src/pnpm-approval.ts`）：
  1. 更新命令加 `--ignore-scripts`（本包 `lib/` 是预构建提交的，根本不需要
     生命周期脚本）并显式 `--config.strict-dep-builds=false`；
  2. 若仍被拒，从 pnpm 打印的报错里**取出它要求的键**，合并写入 profile 的
     `pnpm-workspace.yaml`（同时写 `onlyBuiltDependencies` 与 `allowBuilds`
     两种拼法，保留原文件所有行，幂等），随后重试一次；
  3. 仍失败时给出可复制的手动命令，而不是一句 "approve-builds"。
- **profile 目录推导在 `link:`/junction 安装下会指向仓库的上级目录。** 原
  `packageDir/../..` 只对 `node_modules/<pkg>` 平铺成立；现在改为优先用
  可证明的来源：`node_modules` 的祖父目录，或 `$DSH_HOME/profiles/*` 中
  声明了本依赖的 profile。找不到时直接报错，不再盲目对错误目录执行 pnpm。

冒烟新增：两种真实拒绝报文的关键字提取、白名单合并（保留原内容 + 幂等）、
以及 link: 场景下的 profile 定位。

## 0.8.9 — 2026-09-30

Update-loop release (roadmap ③): restart from the panel, watch the update
progress, read the whole history.

### Added

- **一键重启 dsh（面板内）** — the update flow kept telling users to restart
  the harness by hand. `GET /restart/plan` reports how this host can be
  restarted and whether the panel may do it; `POST /restart` (loopback-only,
  forwarded requests refused) writes a detached helper into the plugin's own
  state directory, answers the request, then exits. The helper waits for the
  process to die, gives a supervising launcher a few seconds to bring the
  harness back, and only then starts the replacement itself. Embedded
  (Electron) and service-managed (systemd) hosts report `relaunchable: false`
  and receive the exact command to copy instead of a button that would kill
  the app. The panel shows a 重启中… overlay, polls until the host answers
  again, then reloads the page.
- **更新进度实时反馈** — `GET /update/progress` exposes the running pipeline's
  stage (pull → install → bundle → inject, or the tarball `pnpm add`), and the
  panel polls it once a second while an update is in flight. A `pnpm add` used
  to be 30+ seconds of a frozen button.
- **完整更新历史** — the rolling `updates.json` log (time / ok / before→after /
  needRestart / error) is expandable in the footer; the data was already on
  the wire for the rollback affordance.

### Note

Smoke coverage stops at the loopback guard, the plan shape and the idle
progress payload: actually restarting would kill the harness running the
tests. The restart button is therefore the one path shipped without an
end-to-end run. If the harness ever fails to come back, the tray menu's
「重启 Web 服务」 (or rerunning `dsh web`) is the fallback.

## 0.8.8 — 2026-09-30

Engineering-gate release: reproducible builds, a `lib/` drift gate, and lint.

### Fixed

- **The client bundle was not reproducible.** lightningcss mixes the CSS-module
  filename into every class hash, and the CSS virtual module id carried the
  absolute path — so the same sources built in two directories produced
  different `lib/client.js` bytes. Worse, even two builds *in the same
  directory* differed: lightningcss hands its export map back in randomized
  hash order. Class hashes and virtual ids are now project-root-relative and
  the emitted export keys are sorted, so a rebuild with no source change is a
  byte-for-byte no-op (verified across directories).

### Added

- **`pnpm run check:lib` — committed `lib/` must equal a fresh build.** `lib/`
  ships in the repository so installs need no build step, but nothing stopped a
  source edit from being pushed without rebuilding (every user then installs
  stale code). The gate normalizes dependency paths (rolldown's `//#region`
  comments and sourcemap sources leak the checkout location), runs in CI right
  after the build step, and is part of the local `pnpm run smoke` chain.
- **`pnpm run lint` — minimal eslint gate** (`@eslint/js` +
  `typescript-eslint` + `react-hooks` + `globals`, flat config). It caught real
  problems on the first run: an unused `readlinkSync` import and a dead
  `workspaces` binding in the scripts, two stale `no-eval` directives (ESLint
  does not report *indirect* eval), an unnecessary `actions` dependency, and
  the client panel's `reloadUsage` being read before its declaration — the
  exact use-before-define the code review had flagged by hand.

## 0.8.7 — 2026-09-30

### Changed

- **Reachability results clear themselves after 10s.** The ✓/✗ badges from
  检查可达性 (and the "✓ n / m 可达" summary line) are a snapshot of one probe
  run, not permanent state — they now close on the same 10s window as the
  other informational notices instead of sitting on the cards until the next
  run. A probe still in flight is never cut short: the countdown starts when
  its results land.

## 0.8.6 — 2026-09-30

### Changed

- **Informational notices close themselves after 10s** — the update-result
  footer (「工作台已更新并自动重载。」/「已是最新版本，无需更新。」/ rollback
  outcomes) and the "已是最新" check banner now disappear on their own
  instead of waiting for the ✕. One timer covers both surfaces, so a new
  notice restarts the countdown cleanly.
- **An available update never auto-closes.** When the check finds a newer
  version (tarball: 有新版本 x → y; git: 远端有 N 个新提交) the banner stays
  until it is applied or explicitly dismissed — a notice carrying a 更新
  button must not vanish before it can be clicked. Check failures keep their
  重试 affordance for the same reason.

## 0.8.5 — 2026-09-30

Interaction-safety release: the panel now behaves like a real dialog,
destructive actions confirm in-product, and reordering is reachable without
a mouse.

### Fixed

- **A first Enter in the search box ran the top match.** With nothing
  highlighted, a stray Enter right after typing could launch a local program
  (path entries). The first Enter now only moves the cursor; the second runs
  the highlighted entry.
- **Multi-target entries lied about their button.** A hand-edited item
  carrying url + prompt rendered two buttons that both read 「打开网页」
  while one of them ran the skill action. Each target now renders its own
  fixed label, and the url/path/prompt precedence lives in one
  `entryTarget()` helper (the old code derived "configured" by comparing a
  Chinese label, so a copy tweak silently changed behaviour).
- **Drag state could stick.** `dragend` never cleared the drag ref, so a drop
  outside every target left the highlight behind. Drags now dim the source
  card, draw an insertion bar on the hovered target and outline the group
  body.

### Added

- **Real dialog semantics for the panel** — `role="dialog"` + `aria-modal`,
  routed through dsh's own modal layer (`useModalLayer`): Escape closes the
  panel, Tab is trapped inside it, the search box takes initial focus, focus
  returns to the invoking control on close, and a nested dialog takes Escape
  first.
- **In-product confirmations** — the `window.confirm` ×3 and `window.alert`
  sites became a themed `Modal` (`ConfirmDialog`), with the danger tone on
  destructive actions.
- **Keyboard reorder** — ↑/↓ buttons per entry in edit mode (drag was
  pointer-only), disabled automatically at the group's edges.
- Small CSS fixes: `.danger` uses the theme's error token, `.item` is
  `min-height` so multiple action buttons cannot clip, and `line-clamp` now
  ships alongside its `-webkit-` counterpart.

## 0.8.4 — 2026-09-30

### Fixed

- **In-panel update no longer looks like a crash.** A successful 更新 rebuilds
  and hot-injects the client bundle, which disposes the plugin's client half
  and mounts the fresh one — with a fresh module-scope store, so the open
  panel vanished the instant the update landed (the update itself had
  succeeded, which is why reopening showed the new version). The
  update/rollback flow now leaves a short-lived sessionStorage marker; the
  fresh mount consumes it, reopens the panel by itself and refills the
  state/history surfaces, so the flow reads as "updated and reloaded"
  instead of "crashed".
- Removed the last stale "通过 dsh 插件管理器安装" copy from the tarball
  update banner (that channel has been a direct `pnpm add` since 0.8.1).

## 0.8.3 — 2026-09-30

Hygiene release: two real cache/perf fixes plus a full dead-code sweep
surfaced by turning on `noUnusedLocals`.

### Fixed

- **favicon proxy cache never hit.** Lookups probed `<hash>.ico` while saves
  wrote `<hash>.<content-type ext>` — every panel render re-fetched the icon
  and rewrote it. Lookup now scans the icon directory by hash prefix, and
  failures write a 7-day `<hash>.miss` negative marker, so a dead icon costs
  one fetch per TTL window instead of one per render.
- **`GET /health` probed entries sequentially** — a config with many slow or
  offline URLs stretched the route into minutes (5s timeout × N entries).
  Probes now run with bounded concurrency (8).
- `removeSkillOnDisk` uses the same `maxRetries`/`retryDelay` rmSync posture
  as the staging sweep; a bare rmSync could lose the Windows file-handle
  race against git.exe / antivirus.

### Changed

- **Removed the never-consumed Config fields `gitRemote` / `customSkillDirs`**
  — settings-page visible since dsh 0.1.7 but read by nothing (the update
  channel uses `git remote get-url origin` and `updateRepo` only).
- **Removed the dead `onRemove` plumbing in the skills UI** (the delete
  button was deliberately removed in ddcf42f; the Host `/skills/remove`
  route and the `removeSkill` transport action stay for future reinstatement).
- Stale copy/docs aligned with the v0.8.1 direct-`pnpm add` tarball update
  (panel banner, `shared.ts` field docs, README, `update.ts` module doc).

### Cleaned

- Deleted the v0.8.0 split leftovers: `src/index.ts.pre-split.bak`, 51
  adjacent-duplicate docblocks, and 12 orphaned comment blocks left at the
  old partition boundaries.
- Enabled `noUnusedLocals` / `noUnusedParameters` (target aligned to ES2024,
  obsolete tsconfig `paths` workaround removed) and removed everything they
  surfaced: ~10 dead imports in `src/index.ts`, the orphaned
  `TarballPluginManager` / `pluginManagerLike` seam in `update.ts`, unused
  type imports across the client half, and `clsx` in `SkillsSection`.
  `WorkbenchUsageRecordResult` — previously a dead type — is now wired into
  its only caller.

## 0.8.2 — 2026-09-30

Cleanup release: dead dependency removal and documentation refresh.

### Changed

- **Removed `pluginManager` from inject** — the direct pnpm approach
  (v0.8.1) replaced the last `ctx.pluginManager` usage; the declared
  dependency was dead weight.
- **README 目录结构** updated to reflect the v0.8.x module layout
  (host-plumbing / update / skills / extras / SkillsSection / ADR dir).

## 0.8.1 — 2026-09-30

Update-flow validation release: exists purely so the desktop app can test
the full in-panel update loop (检查更新 → 有新版本 → 更新 → 重启) against
a real version bump.

## 0.8.0 — 2026-09-30

Structure release: the two monolith files are split into domain modules,
completing roadmap P4-25/26.

### Changed

- **Host split**: `src/index.ts` (2105 → 822 lines) partitioned into
  `host-plumbing.ts` (exec/JSON/paths), `update.ts` (update pipeline +
  probe + history + rollback + skip state), `skills.ts` (provider + import
  + records + catalog), `extras.ts` (usage + health + favicon), and a slim
  `index.ts` (Config + apply + route dispatch). Split by a one-shot
  mechanical script partitioning at top-level declaration boundaries.
- **Panel split**: `WorkbenchPanel.tsx` (1514 → 1143 lines) — SkillsSection
  extracted to `SkillsSection.tsx` (469 lines, self-contained component).

## 0.7.7 — 2026-09-30

Fixed the tarball update check for real — the self-identifying diagnostics
shipped in the previous build exposed the actual bug.

### Fixed

- **`updateRepo` was interpolated as `[object Object]`.** dsh ≥ 0.1.7
  resolves **volatile** Config fields to accessor objects (`.get()`), not
  plain strings; v0.7.4 declared `updateRepo` volatile and interpolated it
  raw, so every probe source was asked for
  `https://.../[object Object]/...` and answered 404/400/403 — exactly what
  the per-source diagnostics then reported. Volatile fields are now
  unwrapped at read time (with the default as fallback), and the probe
  error self-identifies the build, package directory, and exact URLs
  probed, so a stale host module betrays itself immediately.

## 0.7.6 — 2026-09-30

CN-network-proof version probe for the tarball update channel.

### Fixed

- **检查更新 no longer fails on unreachable raw.githubusercontent.com.** The
  tarball version probe now tries three sources in order — raw (live HEAD),
  the jsDelivr CDN (CN-friendly edge cache, may lag master by up to 12h),
  and the GitHub contents API (base64) — first successful answer wins. All
  requests carry an explicit User-Agent.

## 0.7.5 — 2026-09-30

Validation release against **dsh 0.2.0-rc.2** (435 files changed upstream from
0.1.7-alpha.1). **Zero source changes required**: the de-dependency strategy
from 0.7.1/0.7.2 (Host-owned JSON state, structural plugin-manager access,
no settings seam, lib committed) absorbed the entire major transition —
tsc against the rebuilt 0.2.0 faces passes with no errors and the full smoke
suite is green.

### Changed

- Re-linked peer junctions to the 0.2.0 checkout/profile generation
  (19 stale entries pruned); `lib/client.js` rebuilt against the 0.2.0
  externals table.
- Alignment target and verified version matrix now: dsh 0.2.0-rc.2
  (master), with the weekly dsh-alignment workflow tracking master.

## 0.7.4 — 2026-09-30

Real updates for tarball installs: the panel now drives the dsh plugin
manager, so 检查更新/更新 work in the desktop app instead of degrading.

### Added

- **Tarball update channel (v0.7.4)**: for installs without `.git`,
  检查更新 compares the installed version against the update repo's master
  `package.json` (raw.githubusercontent, 8s timeout), and 更新 calls
  `ctx.pluginManager.installBundle('github:<repo>')` — the same official
  pipeline the desktop app uses (GitHub connectivity precheck, registry
  fallbacks, failure rollback, bundle re-selection). `updateRepo` is a
  volatile Config field (default `KK-Irving/whaletv-workbench`), editable
  in the generated settings page.
- `/state` now reports `installKind: 'git' | 'tarball'`.

### Changed

- The check-result banner branches by install kind: tarball shows
  「已安装 x → 最新 y」with a single 更新 button (skip/commit-list are
  git-only); completion reads "重启 dsh 后生效" (the manager marks an
  existing dependency restart-required).
- 0.7.3's "应用内安装" badge is gone — both install kinds have a working
  update path now.

## 0.7.3 — 2026-09-30

Install-kind-aware update UX: tarball installs (the dsh desktop app and
`plugin add github:`) ship no `.git`, so the git-based 检查更新/一键更新
can never apply there — the panel now says so instead of surfacing a raw
git error.

### Changed

- **Panel header degrades by install kind.** For tarball installs the
  检查更新 button is replaced by an "应用内安装" badge whose tooltip points
  at the desktop app's plugin manager (reinstall there = update to latest
  main). Git-checkout installs keep the full check/apply flow.
- Host `/update/check` and `/update` return an actionable message for
  tarball installs (update via the desktop app's plugin manager) instead of
  "请先关联远程仓库".

## 0.7.2 — 2026-09-30

Zero-friction install release: the built `lib/` is now committed to the repo,
so a GitHub tarball install carries its own artifacts and needs **no build
scripts** — which removes pnpm 11's `allowBuilds` gate for every profile
(web, the Electron-managed desktop profile, CI) permanently.

### Changed

- **`lib/` is committed and the `prepare` script is gone.** GitHub tarball
  installs previously had to run `prepare` (tsc build) at install time, and
  pnpm 11 blocks build scripts of git-hosted packages unless the consuming
  profile allowlists the exact `name@tarball-URL` — a URL that changes with
  every upstream commit (verified experimentally: plain-name and glob
  allowBuilds keys do not match). Shipping `lib/` removes the script, the
  gate, and the per-commit allowlist treadmill in one move. Rebuild locally
  with `pnpm run bundle` and commit the refreshed `lib/` together with the
  source change.
- **Removed dead packaging pieces**: `scripts/maybe-prepare.mjs` (the
  prepare gate it implemented no longer exists) and the `SettingsCard`
  tombstone files (removed in 0.7.1; the editor toolchain now has a working
  delete path).

### Migration

- Existing installs keep working; `dsh plugin add` re-resolves the updated
  tarball and no longer needs any `allowBuilds` entry (existing entries in
  profile `pnpm-workspace.yaml` files are harmless and can be deleted).

## 0.7.1 — 2026-09-03

Alignment release for dsh **0.1.7-alpha.1**, plus the CI fix for 0.7.0's
first GitHub Actions run.

### Fixed

- **CI no longer fails on the host smoke's harness-only imports.** The built
  `lib/index.js` keeps three bare value imports (`yaml`,
  `@deepseek-ai/dsh-llm`, `@deepseek-ai/schemastery`) that only resolve
  through `link-harness-deps` junctions; a fresh CI runner has none, so
  smoke-host died with ERR_MODULE_NOT_FOUND. It now pre-flights those deps
  and prints an explicit SKIP marker (exit 0) when they are absent — the
  weekly dsh-alignment workflow remains the authoritative host-half gate.

### Changed

- **Alignment with the 0.1.7 settings seam — by removing our dependency on
  it.** 0.1.7 replaced `SettingsProvider.installSection` with `SettingsForms`
  (a Config-schema projection keyed by profile entry id) and the client
  `settingsScope` service with `configForms`. Rather than chase both seams a
  third time, the plugin now:
  - keeps its own bookkeeping in Host-owned JSON documents
    (`installed-skills.json` for ownership/versioning — already the case —
    and a new `update-state.json` for the skipped update head), so the write
    routes no longer touch the settings document at all;
  - declares `gitRemote` / `customSkillDirs` as **volatile** Config fields,
    which dsh ≥ 0.1.7 projects into a live-editable auto-generated Plugins
    settings page (`ctx.settings.configure({ auto: false })` keeps that as
    the single surface);
  - **drops the custom settings card** (`settings.plugins.tab` tab,
    `SettingsCard`, `settingsScope` inject) — the generated page replaces it.
- **`link-harness-deps` is resilient per package**: one locked or
  un-removable junction (running dsh, antivirus) is reported in a failure
  list instead of crashing the whole repair run.
- The 0.1.7 profile fallback can itself ship dangling junctions (packages
  re-pointed into an experimental workspace path that is not installed); the
  checkout repair pass now heals those too, provided the harness checkout's
  `lib` faces are built (`pnpm run build:lib` in the checkout — the
  dsh-alignment workflow does exactly this).

### Migration

- Stored user layers carrying `installedSkills` / `skippedHead` still
  validate (the fields remain in the schema, deprecated and inert); the live
  values now live in `installed-skills.json` / `update-state.json`.
- After pulling this release, run `pnpm run link:harness` once in a normal
  terminal (it needs junction create/delete rights), and build the harness
  checkout's client faces if you typecheck against it.

## 0.7.0 — 2026-09-03

Roadmap execution release: P1 (update experience), the core of P2 (workbench
capabilities) and P3 (skill versioning), per [ROADMAP.md](./docs/ROADMAP.md).

### Added

- **Update experience (P1)**, modeled on x-hub's upgrade chain:
  - `GET /update/check` — "检查更新" split from "更新": fetches the remote,
    reports ahead/behind and the newest 20 incoming commits without touching
    the working tree; the panel shows a commit-list banner with apply/skip.
  - `GET /update/history` + `POST /update/rollback` — every update attempt is
    recorded to `$DSH_HOME/whaletv-workbench/updates.json` (capped at 20);
    the panel's footer shows the last successful update and a "回滚上一版本"
    button (`git reset --hard` to the recorded before-SHA + rebuild; refuses
    a dirty worktree).
  - `POST /update/skip` — "跳过此版本": marks the upstream head
    (`skippedHead` settings field) so the checker flags it instead of
    nagging; a successful update clears the marker.
- **最近使用 rail (P2-12)**: `GET /usage` + `POST /usage/record` track per-item
  launch counts (`usage.json`, capped at 500); the panel renders the top 10
  as clickable chips above the groups.
- **Alt+W toggles the panel (P2-13)** from anywhere on the page.
- **Search keyboard navigation (P2-14)**: ↑↓ move a visible cursor across
  the flattened matches, Enter runs the selected entry, the cursor row
  scrolls into view.
- **Drag reorder (P2-15)**: in edit mode, entries drag within and across
  groups; drops land before a target card or append to the group body.
- **Reachability check (P2-16)**: `GET /health` probes every entry (HEAD
  with GET fallback for 403/405 shields, 5s timeout; path existence for
  local targets); edit mode grows a "检查可达性" button and cards show ✓/✗
  badges with detail tooltips.
- **Favicon proxy (P2-17)**: `GET /icon?url=<origin>` caches per-origin
  favicons under the workbench state dir (private-network origins refused,
  512KB cap) and web cards show the icon.
- **Skill versioning (P3-20)**: installs/imports now record
  `$DSH_HOME/whaletv-workbench/installed-skills.json` — per-skill source
  URL, sub-path, ref, and source-head SHA; `/skills` exposes the record as
  `origin`, and skill cards show "来源：… @ sha · date".
- **Per-skill "检查更新" (P3-21)**: `POST /skills/update` re-clones the
  recorded origin and applies a newer head (`changed` reports whether the
  SHA moved); the button only appears for skills with a Git origin.
- **Smoke covers the security boundaries (P4-28)**: the host smoke now
  asserts that git-import rejects `file://` URLs, the reserved `skill` name,
  non-kebab names, ref metacharacters, and `..` traversal before any
  subprocess spawns; that `/update/skip` validates the SHA charset; and that
  the favicon proxy refuses loopback origins.

### Removed

- **Skill panel editor** (P3-23 prototype, removed in the same-cycle review):
  an accidental edit could silently corrupt an installed SKILL.md, and
  delete + reinstall is the safer recovery for ordinary users. The
  `GET /skills/source` route went with the UI — no dead surface shipped.
- **Standalone header「更新」button**: merged into a single two-phase flow —
  「检查更新」fetches and shows the commit banner, and the banner's 更新
  button is the only path that pulls (mirrors x-hub's check → dialog →
  apply pattern; the two parallel entries duplicated each other).

### Fixed

- **CI no longer fails on the host smoke's harness-only imports.** The built
  `lib/index.js` keeps three bare value imports (`yaml`,
  `@deepseek-ai/dsh-llm`, `@deepseek-ai/schemastery`) that only resolve
  through `link-harness-deps` junctions; a fresh CI runner has none, so
  smoke-host died with ERR_MODULE_NOT_FOUND. It now pre-flights those deps
  and prints an explicit SKIP marker (exit 0) when they are absent — the
  weekly dsh-alignment workflow remains the authoritative host-half gate.
- **Install-over-existing no longer erases versioning records**: writing a
  skill that already has an origin record (e.g. reinstalling the same name
  through the inline install form) now preserves the previous
  sourceUrl/sha/subPath/ref and only refreshes the install timestamp.

### Changed

- Settings tab label is plain registrant-owned text on
  `settings.plugins.tab` (0.6.1's migration, now with an explicit order).

## 0.6.1 — 2026-09-03

Alignment release for dsh **0.1.6-alpha.2**. The 0.1.6 client surface moved
twice under this plugin: the sessions catalog dropped the `current` field
(navigation moved to view owners) and the keyed `settings.plugin.item` card
slot was replaced by feature-owned tabs in `settings.plugins.tab`. Plus the
roadmap P0 hardening: CI, version-consistency gate, and precise restart
signaling (see [ROADMAP.md](./docs/ROADMAP.md)).

### Fixed

- **`referenceSkill` reads the on-screen session the dsh ≥ 0.1.6 way.**
  `SessionListState` no longer carries `current`; the client now finds the
  session retained by the `mainView` source in `list.getSnapshot().byId` —
  the same heuristic ui-layout's `DocumentTitle` and the workspace browser
  use. No on-screen session → the panel keeps its "open a session first"
  hint.
- **Settings card registers into `settings.plugins.tab`.** The keyed
  `settings.plugin.item` seam is gone upstream; the workbench now
  contributes a feature-owned tab (id `whaletv-workbench`, order 50,
  plain-string label) whose inject face binds the `whaletv-workbench`
  settings scope exactly as before. The `SettingsCard` component itself is
  unchanged. `smoke-apply` expectations moved with it.

### Added

- **CI** (`.github/workflows/ci.yml`): install → `check:version` → bundle →
  mock smoke on every push/PR. Deliberately harness-type-free; real dsh
  types are covered by the weekly alignment job.
- **dsh alignment workflow** (`.github/workflows/align.yml`): weekly cron +
  manual dispatch on Windows — clones `deepseek-ai/deepseek-harness`,
  builds its lib faces, links peers, then runs `tsc --noEmit` + full smoke
  against harness HEAD. This is the drift alarm the mock smokes can't
  provide (the 0.5.0 breakage shipped green).
- **`pnpm run check:version`** (`scripts/check-version.mjs`): fails when
  README.md / docs/DESIGN.md `当前版本 **v…**` markers disagree with
  package.json — the three copies had drifted (v0.5.1 vs 0.6.0).
- **`pnpm run smoke` now gates types**: check:version → `tsc --noEmit` →
  three contract smokes. `smoke:ci` is the harness-free subset for CI.

### Changed

- **`needRestart` is host-diff-precise.** The update pipeline now answers
  "restart needed?" by diffing the pulled range for `src/index.ts` /
  `tsdown.config.ts` / `package.json` instead of always true-on-change;
  client-only pulls hot-inject without the restart nag. The panel message
  branches on the field.
- **`link-harness-deps.mjs` works without `$DSH_HOME`.** The peer-repair
  pass (peerDependencies → harness checkout) now runs even when the flat
  fallback directory is absent — the prerequisite for the CI alignment job
  and for fresh-clone setups.
- Dead code cleanup: the no-op `void readdirSync` tail in `apply()`, the
  identity ternary in the skill-import traversal guard, and a divergent
  `ctx.get('settings')` spelling in the import route now match the rest of
  the file.

## 0.6.0 — 2026-09-03

### Added

- **「打开网页」可在 dsh 桌面客户端内新标签页打开.** `openUrl` 在检测到
  Electron 客户端桥（`window.dshDesktop`）时，给 `window.open` 的 features
  追加 `dsh-tab` 标记；配套的 dsh-web-launcher 主进程（v2.0.6+，`electron/src/main/index.js`
  的 window-open 处理器）把带该标记的 URL 收进客户端自己的标签页，而不是
  `shell.openExternal` 交给系统默认浏览器。普通浏览器忽略未知 feature，
  行为回落为默认浏览器新标签页——两端任缺其一都不劣化。

### Changed

- **侧边栏入口悬停效果与 dsh 原生一致.** 入口按钮原先用不透明的
  `--dsw-specific-sidebar-nav-item-hover`（该 token 实际属于设置弹窗导航格）
  加自创几何（34px 高 / 8px 圆角 / 13px 字号 / 次级墨水悬停变色），与紧邻的
  Settings 触发行及全站悬停面不一致。现完全对齐：42px 高 / 12px 圆角 /
  14px/22px / 主色墨水、共享的半透明 `--dsw-alias-interactive-bg-hover`、
  ±2px 光学外扩、激活态 `interactive-bg-active`、折叠栏 36×36 圆形；原生
  `title` 提示换成 dsh 样式化 `Tooltip`（`delayMs: 500`，宽栏禁用）。

## 0.5.1 — 2026-09-01

### Changed

- **技能专区「使用」改为在当前会话内联引用 skill.** 原先「使用」走
  `agent.followup()` 把"请调用技能：xxx"作为一轮对话发出（无会话时退回新建
  会话），现在改为把 `/<技能名>` 写进**当前会话**的输入框并关闭面板，由用户
  确认后回车，通过 dsh 的 `/` 技能触发器在当前会话内联引用该 skill。实现走
  `ctx.sessions`（取 `list.getSnapshot().current` 与 `scope(id)`）+
  `ctx.conversation.input.for(scope).setDraft(\`/\${name}\`)`；两个服务经
  `ctx.get(...)` 显式取用并断言到客户端 `ISessions` / `IConversation`
  类型，避开 Host 侧 core `dsh-session` 的 `sessions: SessionStore` 环境
  合并冲突。无当前会话时弹提示，请先打开/新建会话。
- **客户端注入 + peer 依赖.** client `inject` 增加 `sessions`、
  `conversation`；`peerDependencies` 增加
  `@deepseek-ai/dsh-api-session-controller`、
  `@deepseek-ai/dsh-client-ui-conversation`。注入面 `WorkbenchInjected` 新增
  `referenceSkill(name)`，`followup` 仍保留给 `prompt` 类型的条目卡片
  （"在会话中使用"）。client bundle 的外部 require 不变（仍只有 react /
  jsx-runtime / dsh-client-store / dsh-client-ui-primitives——两个新服务是
  cordis service，经 `ctx.get` 取用，不进模块表）。

## 0.5.0 — 2026-09-01

Alignment release for dsh **0.1.2-alpha.3** (after `be531688f3 refactor(client):
migrate consumers and remove Runtime` and the 0.1.2 client-surface
reorganizations). On current dsh, the 0.4.0 client bundle crashed at
materialization (`require("@deepseek-ai/dsh-client-runtime/client") missed the
module table`) and the host settings seam failed to typecheck — this release
removes every removed-upstream import and re-points the affected seams.

### Fixed

- **Client bundle no longer requires removed packages.** The client runtime
  package (`@deepseek-ai/dsh-client-runtime`) was removed upstream on
  2026-08-23, so the 0.4.0 artifact threw at every page load. `ClientContext`
  now comes from `@deepseek-ai/cordis`, the store moves to
  `@deepseek-ai/dsh-client-store` (a platform seed), and the settings-card
  types to `@deepseek-ai/dsh-client-ui-settings/client`.
- **Path opening via the session-controller RPC.** The client workspaces
  service lost `openPath`/`startSession`; the workbench now calls
  `ctx.remote.session.openWorkspacePath({ path })` (with a friendly error on
  the `RemoteResult` failure arm) and `ctx.uiWorkspace.startSession()`. The
  client `inject` list becomes `['slots', 'settingsScope', 'uiWorkspace',
  'remote', 'remote.session']` and the `ctx.slots` type merge is pulled from
  `@deepseek-ai/dsh-client-ui-renderer/client`.
- **Settings seam on the new service API.** The standalone
  `installSettingsSection` / `settingsNamespace` helpers were folded into
  `SettingsProvider` as `ctx.settings.installSection(owner, ns, schema, entry,
  hooks)`; the namespace is now the plain `'whaletv-workbench'` literal
  (runtime + type-level validation replaced the old helper).
- **`tsdown` externals trimmed to the shrunken platform table.**
  `dsh-client-web-react`, `dsh-client-schema-form`, `dsh-client-ui-attachment`
  and `dsh-client-runtime/client` are gone from the build; the built bundle
  requires exactly `react`, `react/jsx-runtime`, `@deepseek-ai/dsh-client-store`
  and `@deepseek-ai/dsh-client-ui-primitives`. The deprecated `noExternal`
  option became `deps.alwaysBundle`.

### Changed

- **`link-harness-deps.mjs` heals dangling junctions.** dsh's flat fallback
  (`$DSH_HOME/profiles/node_modules`) only rewrites entries in the current
  installation generation, so packages dsh removed or renamed left dangling
  junctions that broke TS resolution. The script now (1) prunes dangling
  junctions with no discoverable source, and (2) repairs/creates the
  `@deepseek-ai/*` peer set from the harness checkout (`DSH_HARNESS_ROOT` or
  the sibling `../deepseek-harness`), indexed by walking `packages/**`.
- **`dsh.client.inject` graph edges** drop the removed
  `@deepseek-ai/dsh-client-runtime` row; the three UI rows (sidebar, layout,
  settings-plugins) remain. Peer dependencies updated to match the new type
  sources (`dsh-client-store`, `dsh-client-ui-settings`, `dsh-client-ui-workspace`,
  `dsh-client-ui-renderer`, `dsh-api-remotes` added; runtime / web-react /
  schema-form removed).

### Notes

- Install/uninstall changes the profile bundle stack, which current dsh does
  not hot-reload — restart `dsh web` after `dsh plugin add` / `remove`
  (README updated accordingly). The in-panel self-update remains hot.

## 0.4.0 — 2026-08-18

Focus of this release: turning "工作台技能" from a fragile shim on top of
dsh-skill-filesystem into a first-class local skill manager. Every path
that touched `$DSH_HOME/skills` was hardened, several catastrophic UI
regressions were fixed, and Git-based skill imports learned to actually
handle the shapes real skill repositories ship in.

### Added

- **Workbench-owned `SkillProvider`** (`ctx.skills.registerProvider`) — the
  panel's "工作台技能" section no longer depends on dsh-skill-filesystem
  behaving. Our provider scans `$DSH_HOME/skills` directly, parses YAML
  frontmatter, and coexists with dsh's built-in provider at rank 450 (built-in
  user-dsh sits at 400, so it wins duplicate names when both are healthy;
  ours fills the gap otherwise).
- **Batch skill import** — a Git repo whose subtree is a directory of
  `<child>/SKILL.md` bundles installs every child in one go. Each child
  bundle uses its own directory name as the skill identity; the form's
  target-name field is ignored in batch mode.
- **`SKILL.md`-aware source resolution** — when the sub-path points at a
  `SKILL.md` file, the importer walks up to the enclosing directory and
  installs it as a bundle (with adjacent `references/` / `scripts/` /
  `assets/` copied along), instead of the old behavior that treated it as
  a flat single-file skill.
- **Persistent success notice** for install / import — shows the installed
  names, the on-disk path, batch results, and whether the catalog has picked
  the skill up. Dismissible via ✕; no longer disappears with the form.
- **`GET /whaletv/workbench/skills/debug`** — diagnostic endpoint returning
  our resolved `$DSH_HOME/skills` path, the directory contents we see, the
  relevant env vars (`DSH_HOME` / `DSH_AGENTS_HOME` / `USERPROFILE`), and
  the raw dsh skill registry snapshot side-by-side. Answers "why is the
  panel empty but the file is on disk?" in one request.
- **Git auth failure translation** — the raw git output (`Interactive
  logon failed`, `could not read Username`, OAuth 2.0 `invalid_client`)
  is replaced by an actionable message that points at SSH URL / SSO-authorized
  PAT / manual pre-cache. HTTP fatal chains no longer overwhelm the panel.
- **Windows staging cleanup** — `fs.rmSync` now retries 8× / 250ms so
  git.exe's still-open pack file handles don't strand a half-clone. An
  additional startup sweep clears any leftover `.staging/skill-*` from
  crashes before the current version landed.
- **Debug diagnostics on the browser console** — `[whaletv-workbench] /skills →`
  logs the raw payload on every reload, so users can see `complete` /
  `skills.length` without popping DevTools' Network tab.

### Changed

- **Bundle-vs-flat detection** now enumerates three shapes and reports each
  in the response: `bundle` (single skill with SKILL.md), `flat` (a lone
  `.md` file), or `batch` (parent directory of bundles). Anything else fails
  with a specific "found N candidates, none installable" message.
- **Auto-derived skill name** in the Git-import form skips a `SKILL.md`
  leaf (`whaletv-dev-power/SKILL.md` → `whaletv-dev-power`, not `skill`),
  and the Host rejects the reserved name `skill` even if a user types it
  manually.
- **Provider invalidation on every write route** — install / import / remove
  each call `skillProvider.invalidate()` after mutating disk, so the next
  `snapshot()` re-scans deterministically instead of waiting on chokidar.
- **Non-interactive Git** — every `execFile` child receives
  `GIT_TERMINAL_PROMPT=0` and `GCM_INTERACTIVE=Never`. Git fails fast when
  a credential prompt would have hung, and the friendly translation replaces
  the raw error.
- **Skill install form help text** now enumerates the four supported shapes
  (bundle dir, SKILL.md file, flat `*.md`, batch parent) plus the private-repo
  auth options.
- **`inject` list** on the Host plugin includes `settings` — Cordis's inject
  check rejected `ctx.settings.update(...)` in the skill-write routes
  otherwise ("cannot get property settings without inject").
- **Smoke tests** — `smoke-host.mjs` verifies the inject list contract and
  mocks `ctx.skills.registerProvider` so the new workbench provider
  registration doesn't false-fail the harness.

### Fixed

- **Panel crash on "+ 新建技能"** — a stray reference to a removed React
  state (`output`) threw `ReferenceError` at click time, unmounting the
  overlay. All four call-sites cleaned up.
- **`settings.plugin.item` slot** — the type declaration flipped from
  `list` to `keyed` in `dsh-client-ui-settings-plugins@0.1.0-rc.7`; the
  card registration now spells `key: 'whaletv-workbench'` and includes a
  code comment recording which knob to flip together with the type file
  next time it ping-pongs.
- **Flat-file naming bug** — `subPath: whaletv-dev-power/SKILL.md`
  previously ended up at `$DSH_HOME/skills/whaletv-dev-power.md` (a lone
  Markdown file). Now correctly installs the whole enclosing directory
  as a bundle.
- **NPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS noise** — pnpm 11's exported
  env var is now stripped from every spawn we own, keeping the plugin's
  captured output clean.

### Notes

Requires a full `dsh web` restart after upgrading — the Host module
changed, and `ctx.clientModules.rebuilt()` only refreshes the browser
bundle. See [README §安装](./README.md#安装) for the install command.

## 0.3.0 — 2026-08-17

Major alignment with the official DeepSeek Harness plugin surface: this release
turns the workbench from a "shortcut launcher plugin" into a first-class
`dsh plugin add`-installable bundle that also manages harness skills through
`ctx.skills`, seeds sessions through `agent.followup()`, and edits its prefs
through the standard `ctx.settings` + settings card seam.

### Added
- **Official bundle manifest** (`dsh.bundle.patch` + repo-root `cordis.patch.yml`) — `dsh plugin --profile web add ...` now auto-mounts the plugin; `dsh plugin ... remove whaletv-workbench` removes it in one command.
- **Workbench skills panel** — a dedicated "工作台技能" section reads live from `ctx.skills.snapshot()`, with:
  - Inline "手写正文" install form (name / description / Markdown body → wrapped in YAML frontmatter, written to `$DSH_HOME/skills/<name>/SKILL.md`).
  - "从 Git 仓库导入" install form (URL / branch / sub-path / target name) — shallow-clones an http(s)/ssh repo, copies bundle-form (`<subPath>/SKILL.md` + assets) or flat-form (`<subPath>.md`) into `$DSH_HOME/skills/<name>/`.
  - Per-skill "使用" button — routes through `agent.followup()` when a session is known, falls back to clipboard + new session when not.
  - Per-skill "删除" button — only for skills the workbench itself wrote (project / agent / bundled sources stay read-only).
- **Settings namespace `whaletv-workbench`** registered via `installSettingsSection`, with a browser card on the settings page's Plugins tab. Fields: `gitRemote`, `customSkillDirs`, and the internal `installedSkills` registry.
- **`Learn more`** README section linking to the official harness reference pages.
- **`prepare` script gate** (`scripts/maybe-prepare.mjs`) — respects `DSH_SKIP_PREPARE=1`, and skips a redundant bundle when `lib/client.js` already exists.
- **LICENSE (MIT)** and `package.json` license / repository / bugs / homepage fields.
- **CHANGELOG.md** (this file).

### Changed
- **Route consolidation** — three exact routes (`/state`, `/config`, `/update`) plus the new skills/session routes now register as a single `kind: 'prefix'` seat on `/whaletv/workbench` and dispatch internally.
- **Config storage moved** — user's `workbench.json` now lives at `$DSH_HOME/whaletv-workbench/workbench.json` instead of `<plugin>/config/workbench.json`. First read migrates the legacy path automatically; nothing to do.
- **Update flow footer** — when `git pull` reports no new commits, the notification auto-dismisses after 5s and exposes an ✕ close button instead of blindly stacking the log output.
- **Peer deps expanded** — `@deepseek-ai/dsh-agent`, `dsh-llm`, `dsh-session`, `dsh-settings`, `dsh-skill`, `dsh-client-ui-settings-plugins`, and `schemastery` are now required for the new surfaces.
- **Sanitized child env** — every `execFile` / `spawnSync` this plugin issues strips `NPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS` before spawning, so pnpm 11 → npm 11 noise never leaks into the plugin's captured output.
- **Example config** (`config/workbench.example.json`) dropped its "技能" group — real skills come from `ctx.skills`, and duplicating them as prompt cards is confusing. Existing user configs are untouched.

### Fixed
- `updating` flag moved into the `apply()` closure — a hot-reloaded plugin no longer leaks a stale in-flight guard into its next mount.
- Settings card slot registration uses `id` (list slot), not `key` — the cookbook example spelled it `key`, but the runtime type declares `kind: 'list'`, so registration was rejected with "list slot ... requires options.id".
- Update notification popup no longer stacks a scrollbar for the "already up to date" case; the whole footer sizes to content, only the log block scrolls when it exists.

## 0.2.0 and earlier

Initial dual-face plugin: sidebar entry + `shell.overlay` panel with grouped
entry cards (web / docs / apps / prompt skills), in-panel config editing,
one-click self-update pipeline (git pull → pnpm install → bundle →
`ctx.clientModules.rebuilt`). See git history for details.
