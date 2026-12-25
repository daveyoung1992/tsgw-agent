# TSGW npm 发布与更新通道

## 范围与入口

本模块集中维护 fork 的版本派生、打包校验、安装冒烟、发布工作流契约测试，以及 CLI/Web 共用的包身份和更新通道规则。发布、安装及更新的操作说明见 [README.md](README.md)。

- `pi-web-npm.patch` 在隔离检出中更换发行身份。范围仅限 README、manifest、lock 根、version、pack 和 smoke。生产隐私保护始终在源码层启用。
- `pi-web-guard.mjs` 检查仓库、预览版本、清单、文件摘要及压缩包内部的已知监控和隐私标记。在安装前和发布前核对同一制品及 Next 的构建根。GitHub 托管路径或 Next 元数据字段变化时先核对真实布局，避免在公开日志里输出意外路径。`pi-web-guard.test.mjs` 覆盖旧版残留、版本、工作流和制品负例。禁止把个人目录、私有项目、域名或扫描字典写入公开检查规则。
- `version.mjs`：`deriveRelease()`、`prepareVersion()`；默认以调用者工作目录为项目根，仅 CI 赋值版本字段。
- `mirror.mjs`：独立验收官方 npm 与国内镜像，按需发一次同步请求，并回读标签、版本和完整性。运行仅依赖 Node 和仓库 manifest。
- `pack.mjs`：`verifyPack()`、`readPackResult()`、`packRelease()`；校验生产构建和包内容，生成原有归档与摘要。
- `oidc-e2e.mjs` 在独立生产构建目录运行 `node tsgw/release/oidc-e2e.mjs`，使用临时 HTTPS 入口、跨站签名 IdP、Chromium 和私有 Unix socket。需 OpenSSL 3，可用 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` 指定测试浏览器。不访问生产账号。
- `smoke.mjs`：安装已打包产物，在独立临时 prefix 中验证 CLI、生产启动、登录、安装目录内的 OIDC 和 Unix socket、旧配置接口匿名 401 与认证后 404、浏览器无监控请求和使用相同登录 Cookie 的原生终端；`terminal-output.mjs` 重组 SSE 输出。
- `smoke-environment.mjs`：仅测试子进程的环境允许列表、私有 HOME/agent/npm cache/双 npmrc，以及基于已验 tgz 精确 file 来源的临时 npm 12 生命周期放行；不继承宿主运行时、代理或凭据。
- `smoke-lifecycle.mjs`：记录服务退出码/信号和主动关闭状态，收尾本次独立 CLI/Next 组，逐项复核 PID/PTY/端口并统一执行 smoke 成功判定。非预期晚期退出不能变成成功；leader 已退出也仍清理其组。
- `build.test.mjs`：验证发布工作流、Next.js 配置和打包前 source map 清理。用临时文件执行清理步骤。
- `smoke-isolation.test.mjs` 验证私有 HOME、agent 和 npm 配置。`smoke-install-scripts.test.mjs` 用当前 npm 离线安装无依赖的测试 tgz 并验证 postinstall。`smoke-lifecycle.test.mjs` 使用真实晚期退出、独立进程组与持端口子进程验证清理及最终状态。
- `index.js` / `index.d.ts`：原生 CommonJS 公共 API（外部使用模块根路径或显式 `index.js`，不保留旧文件转发壳）；包身份、SemVer、`next` / `latest` 通道、注册表元数据与源码链接。JS 保持原生 CommonJS，根 manifest 固定从 `../../package.json` 加载，不依赖 cwd、TypeScript 转译或 Next 编译。
- `*.test.mjs` 使用真实实现、工作流内联脚本及临时 fixture，注册表与镜像请求使用模拟响应。`managed-update.test.mjs` 单独加载开启 `PI_WEB_SKIP_VERSION_CHECK` 的 Web 路由，验证零注册表请求。显式 CLI 更新独立于该开关。

登录与 Playwright 登录辅助属于 `../login2/`。

## 模块外接入与共享修改

| 文件 / 位置 | 必要接线及原因 |
| --- | --- |
| `bin/pi-web-options.js`：`COMMAND_NAME` require | 从本模块原始 CJS 读取命令名，CLI 无需编译即可运行 |
| `bin/pi-web-update.js`：包身份/通道 helper require | 更新检查和安装继续遵循当前包及当前通道；不改 npm 调用和更新决策 |
| `lib/app-update-status.ts` 的 `readAppUpdate()` 及 `app/api/app-update/route.ts` | Web 更新端点与[本机健康检查](../health/AGENTS.md)共用包及通道选择、刷新缓存和超时。`PI_OFFLINE` 或 `PI_WEB_SKIP_VERSION_CHECK=1` 时跳过请求 |
| `lib/pi-web-options.test.mjs`：helper require | 测试跟随新路径，保留命令名断言 |
| `.github/workflows/tsgw-npm.yml` 的发布测试、版本、构建、打包及冒烟步骤 | `Release helper tests` 显式运行 `tsgw/release/*.test.mjs`。两通道共用构建，打包前清理 `.next` 中的 source map |
| `.github/workflows/tsgw-npm.yml`：`publish.outputs.published` 和 `mirror` job | 仅成功执行发布才启动镜像验收。独立 job 使用只读仓库权限，等待传播期间释放 npm 发布并发组 |
| `.github/workflows/pi-web-npm.yml` | 独立作用域的预览构建和一次性暂存。仓库所有者在 `tsgw` 推送的末次提交可用 `[npm-check]` 单独触发构建验收，即使自动预览开启也跳过整个发布任务。应用补丁后检查清单和锁文件。不得向构建、测试和打包步骤提供发布凭据。先检查压缩包，再安装测试。审批后的日常发布使用可信发布者。仓库所有者可在非强制推送时使用发行说明中完整的 `[npm-next]` 提交信息主动请求发版。仅首次尝试允许发布。独立 `verify` 任务重读同一制品与 npm 元数据，不使用发布环境或写权限。超时先查是否已被接收，不能直接重发。 |
| `.github/workflows/pi-web-npm-check.yml` | 独立的 fork 认证检查。仅仓库所有者在 `tsgw` 手动触发或更新此文件时运行。无检出、制品或发布权限请求，只向 npm 官方身份接口发送 GET，不打印身份、凭据和响应。 |
| `.github/workflows/tsgw-npm-bootstrap.yml`：版本公式注释 | 仅修正文档性源码路径，初始化与认证行为不变 |
| `package.json` 的 `files` 和 `scripts.test` | 包内保留原始运行时文件与发布文档，排除 `.next` 下的 source map、构建 trace、诊断、类型和 `.nft.json` 文件追踪清单。`npm test` 通过 `tsgw/**/*.test.mjs` 发现所有模块测试 |
| 根 `README.md`、`AGENTS.md`、`tsgw/AGENTS.md`、`e2e/README.md` | 根 `AGENTS.md` 规定作用域包的 OIDC 发布与受管安装边界。发布说明索引指向本模块 `README.md`，登录行为见 `../login2/README.md` |

没有通用共享代码重构。`bin/run-records.js` 的既有 `tsgw-agent` 进程识别保持原样；`lib/pi-web-cli-commands.test.mjs` 通过实际 `runUpdate()` 验证稳定版与预览版的同通道更新。

## 宿主依赖与打包约束

- CLI 宿主：`bin/pi-web.js`、`pi-web-commands.js`、`pi-web-options.js`、`pi-web-update.js`、`run-records.js`、`process-lifecycle.js`；仍使用宿主的全局 npm / npx 判断、运行记录和进程生命周期。
- Web 宿主：更新路由、`lib/api-types.ts`、`NEXT_PUBLIC_APP_VERSION`、`PI_WEB_SKIP_VERSION_CHECK`、`PI_OFFLINE`、`createRefreshingCache()`；保留上游接口与缓存行为。
- 根 `package.json` / lock 持久化包身份、依赖和源版本；依赖既有 `semver`。Sentry 仅用于隔离测试，列为开发依赖。
- `files` 须包含 `next.config.ts`、`tsgw/release/index.js`、`tsgw/login2/README.md` 和 `tsgw/release/README.md`。CLI 直接 require release 的原生 CJS，Next 读取包内原始配置。
- 包内继续要求生产 `.next/BUILD_ID`、登录路由、既有公开资产和文档。归档/冒烟依赖 npm、Git、tar、Playwright Chromium、原生 PTY；构建与打包必须使用干净 CI 或隔离目录，不能污染开发 `.next`。
- CI 先运行源测试，再派生版本。pack 和 smoke 验收的同一 tgz 用于发布或初始化。
- smoke 的全局式 npm 安装仍联网解析公开 registry 依赖并执行必要生命周期；npm 12 只在临时 userconfig 精确允许已校验 tgz 的 `file:<绝对路径>` 来源与源 manifest 指定的 node-pty 版本，不用 manifest 名称/版本代替 file 来源，不全局放开。npm 11 保留原生命周期行为；本包的 macOS helper 权限修复不得跳过。测试密码只传给安装后的服务进程。
- smoke 使用回环临时端口；POSIX `detached:true` 使本次 CLI PID 成为 PGID，`bin/pi-web.js` 的非 detached Next 子进程继承该组。清理只对这个已知组执行有界 TERM/KILL，不发现或终止实际服务。无论 leader 是否活着，均清理该组，再逐项复查本次 Node PID、端口复用、PTY DELETE/404 与真实 shell PID 退出；一项失败不能跳过其余核查。报告写独立临时目录（含 `server-exit.json` 的退出码/信号/主动关闭状态），成功删除 HOME/prefix；失败保留 0700 fixture，包含随机测试凭据的可能性不能据此上传。日志只移除本次已知密码/Basic/Cookie 值，不新增产品脱敏策略。

## 升级检查

1. 核对 CLI 入口仍直接支持 Node CommonJS，根 manifest 定位正确；Web 编译能找到随文件迁移的 `.d.ts`。
2. 核对包身份/通道、版本派生、lock 字段以及工作流触发、权限、OIDC 和上游容器行为无漂移。
3. 检查 `next.config.ts` 原始导入及 CLI 原始 require 的依赖全部在 npm `files`；不要以 Next 编译成功替代安装后可用性检查。
4. 检查 `npm test` 的 `tsgw/**/*.test.mjs` 发现包括 release 在内的全部模块。CI 的 release 测试入口必须发现并执行本模块的用例。
5. 核对 smoke 的 `../login2/login2-start.mjs`、登录资产/API、终端 SSE 和安装目录契约仍符合宿主。
6. 核对模块文档、固定根索引和打包断言引用当前路径。

## 验证

在项目根运行：

```sh
node --test tsgw/release/*.test.mjs
node --test lib/pi-web-cli-commands.test.mjs lib/pi-web-options.test.mjs
node_modules/.bin/eslint tsgw/release bin/pi-web-options.js bin/pi-web-update.js app/api/app-update/route.ts lib/app-update-status.ts lib/pi-web-cli-commands.test.mjs lib/pi-web-options.test.mjs
node_modules/.bin/tsc --noEmit
node bin/pi-web.js --version
node bin/pi-web.js --help
```

源测试覆盖同通道更新、异常元数据拒绝、发布保护和必需的包内文件。完整生产安装验收在干净 CI 或独立 worktree 执行。验证流程见 [README.md](README.md)。
