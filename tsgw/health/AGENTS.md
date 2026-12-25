# Pi Web 本机健康检查

## 运行与权限

Node 进程启动时读取 `PI_WEB_HEALTH_SOCKET`。未配置或为空时关闭。仅支持 Unix 文件系统 socket，限单个 Pi Web 进程。所有能以服务用户身份运行的本机程序都可以查询。不要通过 nginx、TCP、容器共享目录或公共 API 暴露它。

在服务环境设置下列变量，重启后生效。用实际绝对路径替换示例，选用服务用户控制的本地目录。

```sh
export PI_WEB_HEALTH_SOCKET="$HOME/.local/run/pi-web/web.sock"
export PI_WEB_HEALTH_CWD="$HOME/workspace"
export PI_WEB_SKIP_VERSION_CHECK=1
```

- socket 路径必须规范，macOS 最多 103 字节，Linux 最多 107 字节。直接父目录必须属于服务用户、权限恰为 `0700`、无符号链接。上一级须已存在。缺失的直接父目录会按 `0700` 创建。已有目录不自动改权。
- 在同目录随机临时名称上监听并设为 `0600`，再以硬链接发布，要求本地文件系统支持此操作。libuv 在关闭时会清理绑定名，临时名与发布名分开可保护后来接手的服务。启动时只回收同用户、探测明确返回 `ECONNREFUSED` 的旧 socket，在短锁内复核目录和文件身份。其他占用、探测超时、权限或路径异常都保留原件。启动失败只记录固定提示，Web 正常启动流程继续，更新器应将探针失败视为不可升级。
- HMR 和重复注册共用进程内监听器。`SIGINT`、`SIGTERM` 和正常退出按目录及 socket 的设备号、inode 清理。强杀遗留由下次启动处理。不要在部署脚本中无条件删除 socket。
- `PI_WEB_HEALTH_CWD` 是唯一允许的工作目录，必须是存在的规范绝对目录。仅按 URL 解码一次，完全匹配后才使用服务配置的路径。缺失或无效时两个目录查询关闭。选用与更新器约定相同的路径，仍遵循 Pi 的项目资源信任决定。

## 协议

每个连接一次 HTTP GET，无请求正文。拒绝其他方法、正文、额外参数、绝对 URL 和非精确路径。失败时检查 HTTP 状态，错误响应不含运行数据。禁止把 URL 分发到 Next、转发认证头、查询会话正文、终端输出、凭据或任意文件。

| 路径 | 成功响应及含义 |
| --- | --- |
| `/health/live` | `{"live":true}`，本进程可回答请求 |
| `/health/ready` | `{"ready":true}`，RPC 模块、启动时的 wakeup 恢复及状态模块已就绪。未完成或失败返回 503。Web 登录与网络入口由外部单独检查 |
| `/health/idle` | `idle`、`runningSessions`、`awaitingInput`、`activeTerminals`。摘要与 debug `run.running` 的 ID 取并集，等输入单独计数，终端为总数减已退出数，包括断开连接的活动终端。三项全零才空闲。只反映采样时刻，不阻止新任务 |
| `/health/version` | `currentVersion`、`updateAvailable`、`releaseUrl`。共用 Web 的更新状态与缓存。受管服务设置 `PI_WEB_SKIP_VERSION_CHECK=1`，避免访问注册表。`PI_OFFLINE` 同样跳过检查 |
| `/health/components` 或 `/health/components?cwd=…` | 脱敏 Plugins 响应。`packages` 仅保留包名、版本、状态、npm 包身份与 `counts.extensions`。本地或 Git 来源为 `null`。`standaloneExtensions` 仅名称和启用状态。`diagnostics` 只保留数组长度 |
| `/health/capabilities?cwd=…` | `settings.enabled`、`profiles.profiles`、`skills.skills` 和 `skills.diagnostics`。仅内置和全局角色，含启用、工具、资源开关、MCP、codemode、上下文继承和提示模式。模型、思考级别、扩展工具和预载技能仅保留是否设置。技能只返回名称，诊断只保留数组长度 |

```sh
curl --fail --unix-socket "$PI_WEB_HEALTH_SOCKET" http://localhost/health/idle
curl --fail --unix-socket "$PI_WEB_HEALTH_SOCKET" --get --data-urlencode "cwd=$PI_WEB_HEALTH_CWD" http://localhost/health/capabilities
```

## 接入与升级检查

- Node-only 公共入口 `index.ts` 提供 `startHealthSocket(startup)` 和 `stopHealthSocket()`。`instrumentation-node.ts` 的 `registerNodeInstrumentation()` 复用原有恢复 Promise，配置后异步加载模块。保留前面的认证校验、关闭处理和 SDK 预热。`instrumentation.ts` 的 Node 分支保持不变。
- `app/api/plugins/route.ts` 的 `readPlugins()` 在原位置执行信任判断。`lib/plugin-report.ts` 提取 `readPluginReport()`、资源计数、包元数据及与插件写路径共享的 `keyFor()`、`getPackageSource()`、`isDisabledPackage()`。普通 API 仍单独检查目录访问和写权限。健康检查不调用路由，不为权限判断扫描会话文件。
- `app/api/app-update/route.ts` 的 `GET()` 保留原有 JSON 和错误处理。`lib/app-update-status.ts` 的 `readAppUpdate()` 提取原有版本、通道、缓存和跳过逻辑。同步维护[发布模块接入清单](../release/AGENTS.md)。
- `lib/subagents.ts` 的 `listSubagentProfileSources()` 新增 `includeProject`，默认仍列出所有来源。健康检查传 `false`，不打开项目或工作区角色文件。
- 未修改的宿主依赖包括 `lib/rpc-manager.ts` 的运行、等待与 debug 查询，`lib/terminal-manager.ts` 的 `getTerminalStats()`，`lib/subagent-settings.ts` 的 `readSubagentSettings()` 和 `lib/project-trust.ts` 的 `getProjectTrustStatus()`。升级时核对注册表共享、关闭中会话和终端退出语义。不得启动会话、刷新租期或执行扩展。
- 技能查询使用 SDK 的 `DefaultPackageManager.resolve()` 和 `loadSkills()`。显式跳过缺包安装，按 `DefaultResourceLoader` 的启用路径与目录 `SKILL.md` 规则解析目录。升级 SDK 后对照 `lib/skills-service.ts` 复核路径、信任与诊断。角色与技能解析器在本地解析配置文档，响应不含说明、提示词或路径。

## 验证

在项目根运行。Unix 测试使用隔离 HOME、实际 HTTP socket、SDK 与崩溃子进程，覆盖占用、权限、重启、路径限制、脱敏和忙闲状态。Windows 跳过 Unix 用例。独立测试不能证明生产 Next 打包、登录或外部入口正常。

```sh
node --experimental-strip-types --test tsgw/health/*.test.mjs app/api/plugins/route.test.mjs lib/project-trust.test.mjs lib/subagents.test.mjs tsgw/release/{managed-update,update-route}.test.mjs tsgw/wakeups/startup.integration.test.mjs
node_modules/.bin/tsc --noEmit --incremental false
node_modules/.bin/eslint instrumentation-node.ts tsgw/health app/api/{plugins,app-update}/route.ts lib/{plugin-report,app-update-status,subagents}.ts
```
