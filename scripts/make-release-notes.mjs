#!/usr/bin/env node
/**
 * Release-notes builder: assemble what a GitHub Release body needs from the
 * repo itself, so publishing a tag is one paste instead of a scramble.
 *
 *   node scripts/make-release-notes.mjs
 *
 * Outputs (untracked, under .artifacts/):
 *   - release-v<version>.md  — title, dsh compatibility line, the CHANGELOG
 *                              entry for this version, SHA256SUMS table
 *   - SHA256SUMS             — sha256sum-format digests of every lib/ file
 *
 * The CHANGELOG section is matched by heading (`## <version> —`) up to the
 * next `## ` heading, so the release body can never drift from the changelog.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const OUT_DIR = join(ROOT, '.artifacts')

const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const version = manifest.version
if (typeof version !== 'string' || !/^\d+\.\d+\.\d+/.test(version)) {
  console.error(`make-release-notes: package.json version 非法：${String(version)}`)
  process.exit(1)
}

// dsh compatibility comes from the README marker check-version enforces.
const readme = readFileSync(join(ROOT, 'README.md'), 'utf8')
const compat = /对齐 dsh ([^\s）*]+)/.exec(readme)?.[1] ?? 'unknown'

// The CHANGELOG entry for this version: from the version heading's line to
// the next `## ` heading. Plain slicing — a regex with `\n?$` and the m flag
// would zero-match at any line start ($ also asserts line starts in m mode).
const changelog = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8')
const headingRe = new RegExp(`^## ${version.replace(/\./g, '\\.')} — `, 'm')
const headingMatch = headingRe.exec(changelog)
if (headingMatch === null) {
  console.error(`make-release-notes: CHANGELOG.md 里没有 ${version} 的条目 —— 先补 CHANGELOG 再发版`)
  process.exit(1)
}
const bodyStart = changelog.indexOf('\n', headingMatch.index) + 1
const nextHeading = changelog.indexOf('\n## ', bodyStart)
const entry = (nextHeading === -1 ? changelog.slice(bodyStart) : changelog.slice(bodyStart, nextHeading)).trim()
if (entry === '') {
  console.error(`make-release-notes: CHANGELOG.md 里 ${version} 的条目是空的`)
  process.exit(1)
}

// Digest every committed build output. lib/ ships in the repo, so the
// release's checksums describe exactly what `dsh plugin add` installs.
const libDir = join(ROOT, 'lib')
if (!existsSync(libDir)) {
  console.error('make-release-notes: lib/ 不存在 —— 先 pnpm run bundle')
  process.exit(1)
}
const files = readdirSync(libDir).filter(name => name !== '.map' && !name.endsWith('.map')).sort()
const sums = files.map((name) => {
  const digest = createHash('sha256').update(readFileSync(join(libDir, name))).digest('hex')
  return { name, digest }
})
const sha256File = sums.map(line => `${line.digest}  ${line.name}`).join('\n') + '\n'

const body = [
  `# whaletv-workbench v${version}`,
  '',
  `- **兼容 dsh**：${compat}（升级 dsh 大版本后请以 CI 对齐工作流的结论为准）`,
  `- **安装**：\`dsh plugin --profile web add github:KK-Irving/whaletv-workbench\`，或桌面端插件管理界面搜索本地目录`,
  `- **产物校验**：下方 SHA256SUMS 对应仓库内 \`lib/\`（随包分发、零构建安装）`,
  '',
  '## 变更',
  '',
  entry,
  '',
  '## SHA256SUMS',
  '',
  '```',
  sha256File.trimEnd(),
  '```',
  '',
].join('\n')

mkdirSync(OUT_DIR, { recursive: true })
const bodyPath = join(OUT_DIR, `release-v${version}.md`)
writeFileSync(bodyPath, body, 'utf8')
writeFileSync(join(OUT_DIR, 'SHA256SUMS'), sha256File, 'utf8')
console.log(`make-release-notes: OK — ${bodyPath} + SHA256SUMS（${files.length} 个 lib 文件，兼容 dsh ${compat}）`)
