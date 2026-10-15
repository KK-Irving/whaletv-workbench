# whaletv-workbench 仓库协作规则

本仓库由 AI Agent 与人协作维护。本文件固化跨 Agent 的硬约定：任何改动（无论由谁执行）都遵守这里的边界，与 docs/DESIGN.md（设计）、docs/ROADMAP.md（路线）、docs/adr/（决策记录）互补。

## 运行基线

- 目标 dsh 版本以 README「当前版本」行标注的对齐版本为准；升级 dsh 只允许改类型断言与外部面，不允许顺手重构。
- Node ≥ 22、pnpm ≥ 11。类型检查 `pnpm run check:types`，lint `pnpm run lint`。
- 验证链：`pnpm run smoke`（本地全链）或 `pnpm run smoke:ci`（无 harness peer 的环境）。改完必须全绿才能提交。

## 架构边界（不可越过）

- 双面插件：Host 半（`src/index.ts` + 领域模块）与 Browser 半（`src/client/`）。Host 刻意轻量稳定——绝大多数更新只重建 client 并热注入；任何让 `needRestart` 变 true 的改动都要在 CHANGELOG 里说明。
- 所有 HTTP 路由挂在**一个** `kind: 'prefix'` 席位（`/whaletv/workbench`），内部按子路径分发。不新增第二个路由注册。
- 双面共享 wire 类型只放 `src/shared.ts`；Host 服务注入面见 `inject` 数组，新增注入必须同步 smoke-apply 的期望。
- 零依赖纯函数（版本比较等）放叶子模块（如 `src/semver.ts`），不 import 任何 node builtin 之外的包——unit 套件直接导入它们，必须在无构建、无 peer 的 fresh checkout 上可跑。
- 版本化簿记（installed-skills.json / updates.json / update-state.json / workbench.json）只放 `$DSH_HOME/whaletv-workbench/`，不进 Config schema、不进 git。

## 安全不变量

- 子进程只用 `execFile` + 数组参数 + 硬编码命令；不拼接用户输入。Windows 上 pnpm/npm 的 `shell: true` 仅因 .cmd shim，参数仍全硬编码。
- git 子进程 env 必须经 `sanitizedEnv()`（去 npm 噪音 + 非交互凭据）。
- 技能文件只写 `$DSH_HOME/skills/`，名称 kebab-case 强校验；git 导入只收 http(s)/ssh URL、ref 过白名单、子路径拒 `..`、staging 用后即清。
- HTTP 路由的 JSON body 有大小上限与字段白名单；写文件一律 tmp + rename 原子替换；favicon 代理拒内网/环回源。
- 技能生命周期：卸载进回收站、停用移出技能根目录；**彻底删除是唯一硬删路径**，必须经确认弹窗。

## 变更纪律

- 改了 `src/` 必须重建并一起提交 `lib/`（`pnpm run bundle`），`check:lib` 漂移门是硬门。
- 版本三处一致（package.json / README / docs/DESIGN.md），`check:version` 会拦。
- 每次发版在 CHANGELOG.md 顶部加条目；纯函数行为变化补 `scripts/unit.mjs` 断言；新增/变更路由补 smoke-host 断言（含安全边界拒绝路径）。
- 文档与注释只描述本项目自身的设计与取舍，不引用任何外部参考项目。
- 提交信息用 Conventional Commits（`fix(scope):` / `feat(scope):` / `docs(scope):` / `build:`），正文说清 what/why/how/test。
