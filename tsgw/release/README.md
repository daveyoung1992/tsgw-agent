# TSGW npm 发布

`tsgw-agent` 由 `.github/workflows/tsgw-npm.yml` 发布。包名、CLI、仓库身份和源版本持久化在 manifest 与 lock 中；CI 只为产物赋版本号。上游发布说明见 [docs/release.md](../../docs/release.md)，fork 使用本指南。

## 受管安装

本 fork 的现行发布与安装规则见[根目录 AGENTS.md](../../AGENTS.md#managed-npm-releases)。日常发布只走下文的 OIDC `publish` 和 `verify`。首次暂存与凭据检查仅保留作初始化记录。受管实例从 npm 的作用域包更新，服务启动前设置 `PI_WEB_SKIP_VERSION_CHECK=1`。此时 `/api/app-update` 返回当前版本且不查询注册表。该开关不限制显式 CLI `update` 或 `update --check`，受管环境不要调用这两个命令。

## 独立 fork 的凭据检查

在 `tsgw` 分支的 Actions 页面运行 `Check npm staging access`。工作流只在指定 fork 上接受仓库所有者触发，凭据来自 `npm` 环境的 `NPM_STAGE_TOKEN`。成功表示官方注册表识别该凭据。作用域写权限、暂存、人工批准和 OIDC 需分别验证。验证完成或首次暂存完成后，按照实际用途撤销不再使用的临时凭据。

## 独立作用域的预览发行

独立 fork 由仓库所有者在 `tsgw` 分支选择 `Pi Web npm next` 工作流。发布身份通过 `pi-web-npm.patch` 在临时检出中应用，CLI 保留 `tsgw-agent` 命令。主源码已撤除上游监控初始化、配置路由、构建归档和上传。Sentry 仅供本地测试。后文原仓通道仅适用于对应上游仓库。

1. 默认的 `check` 构建 `@youngwawapro/tsgw-agent@next`，校验实际归档，运行 Chromium 安装验收并复查摘要。它不使用发布密钥。仓库所有者也可在推送到 `tsgw` 的末次提交信息中加入 `[npm-check]`，运行同样的检查并保留一天构建制品。该标记优先于自动发布开关，整次推送跳过发布任务。更新上游后复核补丁范围、运行时依赖和归档检查，确认没有恢复监控。发布包排除 Next.js 构建日志、诊断、类型和文件追踪清单，避免附带构建机路径及源码清单。部分 Next 服务端清单和组件引用需要保留一致的绝对路径。工作流要求 GitHub 托管 runner 和标准检出路径，验证归档内的 Next 构建根。本机仅能运行离线检查，本机制品不得暂存或发布。静态检查只覆盖已知标识。
2. 首次执行 `stage` 前确认包名、仓库归属和账号公开邮箱。首次暂存会产生公开占位版本。使用 `npm` 环境里的短期 `NPM_STAGE_TOKEN`，核对账号后暂存，维护者在 npm 网页使用双重验证审批。暂存成功后撤销并删除临时密钥。状态不明时先查记录，避免重复操作。
3. 在该包绑定 `daveyoung1992/tsgw-agent`、`pi-web-npm.yml`、`npm` 环境的可信发布者，允许直接发布。仅在已批准的 `next` 存在后使用 `publish`。发布后核对注册表返回的完整性。环境限制到 `tsgw` 分支。仅在确认需要每次推送发布预览时设置仓库变量 `PI_WEB_NPM_AUTO_NEXT=true`。

### 显式请求发布

仓库所有者也可以把已审查的提交快进推到 `tsgw`，末次提交信息完整写作 `release: publish scoped Web preview [npm-next]`。该入口走相同的构建、受保护环境、OIDC 发布和只读核验。普通推送保持原有行为，`[npm-check]` 只构建。切勿为等待注册表同步而重复提交。

### 发布后的核对

npm 可能先接收制品，再异步公开新版本。开始上传前会记录尝试标记。即使发布命令因连接中断而失败，工作流仍可根据该标记核对实际结果。取消工作流或执行器丢失时需独立核对。独立的 `verify` 任务只读注册表，用同一运行首次构建的文件验证 SHA-256、发布版本的 SHA-512 完整性和 `next` 标签。每次间隔 30 秒，最多等待 40 次。目标版本摘要不符或标签已移到更新版本时立即报错。

若仅校验超时，先看原运行的 `release` 步骤和注册表，再在构建制品保留期内单独重跑 `verify`。避免重跑整个工作流或新建发布。每个运行仅首次尝试允许写 npm。确需再次发布时，先确认上次的版本和接收状态。若制品已过期，请用留存的摘要核对公开包。

## 通道与版本

| 推送对象 | 产物版本 | npm 标签 |
| --- | --- | --- |
| `tsgw` 分支 | `<源 version>-dev.<run_number>.<run_attempt>.g<sha 前 12 位>` | `next` |
| `vX.Y.Z` 标签 | `X.Y.Z` | `latest` |

- 仅 `tossp/tsgw-agent` 的上述 ref 进入发布；默认分支和其他分支不发布。
- 稳定标签必须是严格 SemVer、等于该提交的源 `package.json.version`，且提交属于 `origin/tsgw` 历史。
- 源 `package.json`、lock 根及 `packages[""].version` 保持一致；预览版本不回写 Git。CI 校验除版本字段外的包身份、依赖等字段均未变化。
- 正式版和预览版统一用 GitHub Actions OIDC；不依赖本机 npm 登录，不配置 `NPM_TOKEN` / `NODE_AUTH_TOKEN` 回退。
- CLI/Web 更新检查保持原安装通道；源码链接分别指向稳定标签和 `tsgw`，无需创建 GitHub Release。
- fork 的日常 npm 发布仅走本工作流。上游 `publish.yml` 的 npm job 保留 `agegr/pi-web` 仓库守卫，`check-tag`、容器发布和 `scripts.release` 保持上游行为；正式 `v*` 标签仍可能同时发布容器。

## 日常发布

预览版：

```sh
git switch tsgw
git fetch origin
npm run lint
node_modules/.bin/tsc --noEmit
npm test
git push origin tsgw
```

推送前整合远端 `tsgw` 的新增提交。安装预览版使用 `npm install -g tsgw-agent@next`。

稳定版先更新并提交 manifest 与 lock 的目标版本，再按名称推送标签：

```sh
release_version=$(node -p "require('./package.json').version")
git tag -a "v$release_version" -m "v$release_version"
git push origin tsgw
git push origin "v$release_version"
```

不得用 `git push --tags`。正式发布后同步提升 manifest 与 lock 的源版本，供下一轮预览使用。上游 `npm run release` 只修改版本、提交并创建标签，不执行构建或发布。

### 发布验收

从本次流水线读取实际版本和 SHA，分别检查构建、npm 和镜像 job。手动核验可回读 npm 和国内镜像。

```sh
gh run list --repo tossp/tsgw-agent --workflow tsgw-npm.yml --branch tsgw --limit 5
npm view tsgw-agent dist-tags --json --registry=https://registry.npmjs.org
# 将版本占位符替换为本次发布日志中的值。
npm view tsgw-agent@X.Y.Z-dev.N.A.gSHA version dist.integrity --json --registry=https://registry.npmjs.org
npm view tsgw-agent@next version dist.integrity --json --prefer-online --registry=https://registry.npmmirror.com
```

官方包元数据要同时包含精确版本和指向它的目标标签。国内镜像还要返回相同的 `dist.integrity`。发布已受理但仍在传播时，继续只读核验。镜像验收以 `mirror` job 摘要中的 `verified` 为准。

## 工作流与产物

工作流的 runner、Actions 和 npm 固定版本以 [YAML](../../.github/workflows/tsgw-npm.yml) 为准，不另维护“最新版本”快照。

| job | 流程与结果 |
| --- | --- |
| `build` | 干净安装 → lint、类型检查、全量源测试和 release 契约测试 → 派生版本并核对字段 → 生产构建 → 清理 source map → 打包 → 从 tgz 全新安装并验证 CLI、登录和原生终端。 |
| `publish` | 只消费同次构建的 `tsgw-npm-<version>` artifact，校验唯一 tgz、`SHA256SUMS`、包身份、版本、通道和 `release.json` 后通过 OIDC 发布；不重新构建。artifact 保留 7 天。 |
| `mirror` | npm 发布成功后，等待官方源可见，按需请求国内镜像同步并回读。验收结果写入本 job 的摘要。 |

预览版与稳定版均使用 Next.js 的 webpack 构建。CI 在打包前删除 `.next` 下的 `.map` 文件，打包校验也拒绝包含 map 的 tgz 清单。CAT/Sentry 构建接入和 S3 归档已停用，共用流程只上传验收过的 npm artifact。

### 发布保护

- CI 在版本赋值前运行源测试，并确认 release 定向测试已被发现。
- 预览发布前确认 `origin/tsgw` 仍指向本次 SHA，旧提交跳过后续发布。
- 精确版本预检只有 HTTP `404` 放行；`200` 表示已存在，其他状态、超时和网络错误均阻断。
- 稳定发布不得降低 `latest`；只有首次暂存的确切占位值 `0.0.0-stage` 按尚无稳定版处理，其他异常值不放行。
- workflow 按 ref 串行，publish 再用固定组 `tsgw-npm-publish` 跨 ref 串行，均不取消进行中的运行。
- 镜像 job 每 30 秒读一次包元数据，最多用 31 次读请求等待官方源。官方可见后给国内镜像约一分钟自行更新。若国内源仍落后，再确认官方标签后最多发一次同步请求，并用最多 11 次读请求验收国内源。超时单独告警，保留 npm 发布结果。镜像 job 无 npm 凭据。

版本、打包和冒烟脚本入口及升级检查见 [模块规则](AGENTS.md)。

## 可信发布配置

维护者在 npm 的 Trusted Publisher 中核对：

| 字段 | 值 |
| --- | --- |
| Organization or user | `tossp` |
| Repository | `tsgw-agent` |
| Workflow filename | `tsgw-npm.yml` |
| Environment name | `npm` |
| Allowed actions | `Allow npm publish` |

`npm publish --tag` 属于 publish；本工作流不调用 `npm dist-tag`，无需扩大该项权限。`repository.url` 必须指向 `git+https://github.com/tossp/tsgw-agent.git`。

GitHub 的 `npm` environment 只允许 `tsgw` 与 `v*`，可设置人工审批；无需 npm token secret。publish job 使用 GitHub 托管 runner 和 `id-token: write`，不向 `setup-node` 传 `registry-url`。

新包初始化与日常 OIDC 发布是独立操作。若确需初始化新包，另行核实授权和最小凭据范围；保留的 `.github/workflows/tsgw-npm-bootstrap.yml` 只消费 `TSGW_NPM_BOOTSTRAP_RUN_ID` 指向的已验收 artifact，使用临时环境 Secret `NPM_STAGE_TOKEN` 暂存，不本机首发、不重建。暂存完成后删除临时 Secret/变量，并由维护者在 npm 撤销 token、审批和配置可信发布。已有包日常发布不使用该入口，也不操作旧 `@tossp/tsgw-agent` 包。

## 排障与收尾

- **版本已存在或发布结果未知**：先核验精确版本、标签和原运行日志，不直接重跑发布或修改 dist-tag。
- **预检网络错误或 5xx**：尚不能确认版本是否存在；恢复后先只读核验，再决定是否重试尚未发布的任务。
- **`latest` 比目标版本新**：拒绝旧标签降级，使用更高的目标稳定版本。
- **`ENEEDAUTH`**：核对包是否存在、可信关系是否有效，以及仓库、工作流文件名、environment、`Allow npm publish`、托管 runner 和 OIDC 权限；不以本机登录或 token 回退绕过。
- **“origin/tsgw moved”**：该运行的提交已不是分支 head，应跟踪新提交对应的运行。
- **注册表 `404`、标签旧值或 `0.0.0-stage`**：区分新版本尚不可见与没有正式版；占位版本不能作为稳定版验收。
- **源测试失败或 `.next/dev`、`.next/server/route-cache` 污染**：修复或使用干净检出，不跳过检查、不从开发 `.next` 打包。

## 本地生产验收

优先使用发布 CI。需要本地构建时，使用最终提交的独立 worktree；不在正在开发的工作树运行 `next build`：

```sh
git worktree add --detach ../tsgw-build HEAD
```

未提交改动不在该快照中。验收前核对 HEAD、manifest/lock 和全部未跟踪文件；存在污染则停止，不删除他人成果。构建目录不得带有 `.next`、宿主 `.env*`、npmrc、共享依赖软链或活动 dev 锁。完成后移除干净的临时 worktree。

1. 使用 `createSmokeEnvironment()` 创建私有 HOME、agent、XDG、临时目录、npm cache 和双 npmrc。只显式传入工具链 PATH、语言和已安装的 Chromium 缓存，依赖通过 `npm ci --include=dev` 独立安装。
2. 执行 `npm run build`，再按 CI 的做法运行 `find .next -type f -name '*.map' -delete`。
3. 对空产物目录依次运行 `node tsgw/release/pack.mjs <outDir>` 和 `node tsgw/release/smoke.mjs <outDir>`。pack 要求生产 BUILD_ID，并检查 dev 数据、map 和敏感文件。smoke 从同一 tgz 联网安装，用 Chromium 验证登录和原生 PTY。已撤除的监控配置接口应在匿名时受认证保护，登录后返回 404。浏览器遇到配置或上报请求即失败。
4. npm 12 只在临时 userconfig 为已验 tgz 的 `file:<绝对路径>` 与 manifest 指定的 node-pty 版本放行生命周期脚本。安装仍执行必要的 macOS helper 权限修复。npm 11 使用既有的生命周期行为。
5. 安装、服务、页面异常均使冒烟失败。收尾分别检查服务组、PID、端口及 PTY。遇到非预期晚期退出仍回收子进程并报告失败。

安装访问公开 npm registry。失败夹具保持私有权限，可能包含随机测试凭据。成功后移除安装和 HOME 夹具，报告保留日志、退出状态及截图。详细约束见 [模块规则](AGENTS.md#宿主依赖与打包约束)。

无需构建或 Chromium 即可运行独立回归。

```sh
node --test tsgw/release/*.test.mjs
```
