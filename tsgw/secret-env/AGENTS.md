# Web 私有环境变量

`index.ts` 统一维护 `PI_WEB_PASSWORD`、`PI_WEB_SESSION_SECRET`、`PI_WEB_OIDC_CLIENT_SECRET` 和 `PI_WEB_HEALTH_SOCKET`。最后一项是私有健康检查 Unix socket 的路径，按宿主内部信息过滤。只匹配这四个名称，保留项目自有变量。模块可供浏览器端的 MCP 解析器导入，禁止在模块加载时读取环境值。

- `isPrivateWebEnvName()` 检查已按调用方规则处理大小写的变量名。`findPrivateWebEnvMention()` 在命令文本中忽略大小写查找名称。`withoutPrivateWebEnv()` 返回过滤后的副本。`WEB_PASSWORD_VARIABLE` 兼容上游导出。
- 宿主接入通过相对路径 `../tsgw/secret-env/index` 使用公共入口。`lib/plugin-updates.test.mjs` 等使用未配置 `@` 别名的 jiti。Node strip-types 直接加载的模块测试使用显式 `./index.ts` 后缀。

## 接入清单

- `lib/project-command-env.ts` 的 `isHostRuntimeVariable()` 过滤项目命令、Bash、PowerShell、Git、npx、插件检查和 MCP stdio 继承的环境。`lib/git-environment.ts`、`lib/npx.ts`、`lib/plugin-updates.ts` 同步相关注释。
- `lib/terminal-manager.ts` 的 `shellEnvironment()` 过滤 PTY，`runsForegroundProgram()` 过滤 `ps`。`lib/open-in-file-manager.ts` 的 `launchFileManager()` 和 `lib/skill-updates.ts` 的 `resolveGitTreeHash()` 给文件管理器和三个 Git 子进程显式传入过滤后的环境。POSIX 名称精确匹配，Windows 忽略大小写。
- `lib/mcp-config-values.ts` 的 `findPrivateWebEnvReference()` 检查 SDK 解析的 stdio env、HTTP headers、OAuth clientSecret。`findWebPasswordField()`、`webPasswordField`、`web-password` 保持上游接口。`lib/mcp-config-read.ts` 的 `describeServer()` 在 SDK 缺失时保守检查文本。`lib/mcp-add.ts` 的 `mcpHostEnvNames()` 排除私有变量，`prepareMcpAdd()` 拒绝导入。`lib/mcp-entry-request.ts` 的 `readConnectableMcpEntry()` 与 `lib/mcp-transport.ts` 的 `createPiWebMcpTransportFactory()` 在 SDK 展开前拒绝引用。错误只报告字段和变量名。
- `lib/{project-command-env,terminal-manager,git-changes,npx,plugin-updates}.test.mjs` 验证子进程过滤。终端 VM 测试需显式提供模块给 `require`。`lib/mcp-{config-values,config-read,add,transport}.test.mjs` 覆盖配置读写、拒绝、转义和真实 stdio。

## 上游升级与验证

复核 SDK 的 `getConfigValueEnvVarNames()`、`isCommandConfigValue()`、`createDefaultTransport()`、OAuth 解析字段和 `inheritEnv: false`。MCP 模板按名称忽略大小写，`!command` 按明文提及拦截。SDK 自行启动的任意命令及第三方扩展可访问宿主环境，引用检测只覆盖显式名称。服务端认证和健康检查仍需读取原始环境。检查 `lib/` 新增子进程时，避免直接继承 `process.env`。

在仓库根目录运行，使用临时目录和本地测试服务。验收要求四个名称均被过滤，普通变量与转义文字保留，原始环境不变。

```sh
node --experimental-strip-types --test tsgw/secret-env/*.test.mjs lib/{project-command-env,terminal-manager,git-changes,worktree,file-tree-visibility,npx,plugin-updates,skill-updates,open-in-file-manager}.test.mjs lib/mcp*.test.mjs app/api/mcp/**/*.test.mjs components/mcp*.test.mjs
node_modules/.bin/tsc --noEmit --incremental false
node_modules/.bin/eslint tsgw/secret-env lib/{project-command-env,terminal-manager,open-in-file-manager,skill-updates,mcp-config-values,mcp-config-read,mcp-entry-request,mcp-add,mcp-transport}.ts
```
