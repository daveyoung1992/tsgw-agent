# login2 模块

## 公共入口与范围

- `index.ts` 默认导出 `LoginPage`，具名导出 `AuthRecovery`、`PiAccessAuth`、`readPiAccessAuth()`、`submitPiAccessPassword()`、`safeLoginDestination()`、`oidcLoginHref()` 和 `getPiAccessCopy()`。宿主只从 `@/tsgw/login2` 引用这些客户端接口。
- `server.ts` 只导出展示来源 IP 的 `getPiLoginSourceIp()`。`login-source-ip.ts` 依赖 `node:net`，不得进入客户端依赖图。认证配置、会话签发、密码限流、OIDC 协议和回调由服务端管理，浏览器不接触凭证配置或令牌。
- `LoginPage.tsx`、`usePiAccess.ts` 管理页面和阶段，`PiAccessScene.tsx`、`PiAccessReticle.tsx`、`pi-access.module.css` 管理展示，`PiAccessAudio.tsx` 和 `pi-access-voices.ts` 管理六段音频。三语文案在 `pi-access-copy.ts`。行为、素材与操作说明见 [README.md](README.md)。
- `pi-access-auth.ts` 校验会话状态和密码提交结果，`login-navigation.ts` 校验回跳目标并生成 OIDC 入口。`AuthRecovery.tsx` 只在客户端挂载 `auth-recovery.ts` 的恢复逻辑。测试和独立浏览器脚本均放在本目录。

## 模块外接入点清单

| 文件、函数或配置 | 接入及原因 | 维护约束 |
| --- | --- | --- |
| `app/login2/page.tsx` 默认导出 | 注册 `/login2`，仅重导出 `LoginPage` | 保留 `"use client"`，页面主体留在模块 |
| `app/login/page.tsx` 的 `LoginForm()`、`safeDestination()`、`submit()` | 经典入口共享状态、文案、安全目标、密码提交和 OIDC 导航 | 保留经典表单、显示密码开关、限流提示。获取状态前或失败时不得显示密码框 |
| `app/layout.tsx` 的 `RootLayout()` | 在 `children` 前挂一次 `AuthRecovery`，让普通页面及 `/debug` 的首批请求也受保护 | 保持布局为服务端组件。客户端布局效果卸载时撤销自身包装，兼容 Strict Mode |
| `app/api/web-auth/route.ts` 的 `GET()`、`getPiLoginSourceIp` import | 在会话状态响应中附带展示用 `X-Pi-Source-IP` | 仅 IP helper 属于本模块，认证与状态字段由宿主提供 |
| `proxy.ts` 的 `proxy()`、`routeRequest()`、`config.matcher` | 未认证页面进入 `/login2`，保留查询及 `/debug`。登录页应用嵌入策略，静态素材保持公开 | 已登录仍可访问 `/login2` 点击复查。API 只根据明确的认证标志恢复 |
| `components/SettingsPanel.tsx` 的 `logOut()` | DELETE 成功并清理浏览器草稿后跳转 `/login2` | 自动过期恢复不触发主动登出或清理草稿 |
| `public/login2/assets/` | 固定地址的 `emblem-source.png`、`emblem.webp`、MIT 声明及六段 MP3 | 不迁移、不重生成或改写音频 |
| `tsgw/release/smoke.mjs` 的 `startPiAccess` import | 共用开始操作 | 使用 `../login2/login2-start.mjs` 专用浏览器辅助入口 |
| `package.json` 的 `scripts.test` / `files` | 既有 `tsgw/**/*.test.mjs` 发现模块测试，打包 `tsgw/login2/README.md` | 保持包身份和依赖边界 |
| `README.md`、`AGENTS.md`、`tsgw/AGENTS.md`、`docs/agents/files-and-access.md` 的 Default web login、`docs/agents/client-platform.md` 的启动跳转索引 | 入口指向模块说明 | 不在上游浏览器启动流程复制 fork 规则 |

## 宿主依赖与升级检查

1. 核对本机 Next 的布局、页面与客户端边界指南，确保根布局仍早于页面请求安装恢复逻辑，路由薄重导出、CSS Modules、公开素材和 `@/` 别名可用。检查 `hooks/useI18n.tsx` 的 `I18nProvider`、`useI18n()`，以及 `PiAccessScene.tsx` 从根 `package.json` 读取的版本。
2. 核对 `GET /api/web-auth` 五字段、展示头、表单 POST 后的会话复查、OIDC 顶层 GET、错误回跳与受保护 API 的 401 标志。`lib/login-destination.ts` 的同源检查仍是基础，本模块另外排除登录循环和规范化后以双斜线开头的路径。不得让 Node-only 认证实现进入浏览器。
3. 核对页面请求仍使用浏览器 `fetch`、上传使用 `XMLHttpRequest`、会话、文件监听、终端与模型授权使用 `EventSource`。这些宿主调用点不单独修改。包装仅观察响应和断线，不读取业务响应体、不接管流重连、不重试写入。新传输方式需另行检查覆盖范围。
4. 保留开场手势、六段原速预加载、有界等待、静音、可见性和减少动态效果。已有会话只在点击后 GET 复查。仅在有密码入口时提示输入，失效后按复查结果显示可用方式，不能提交遮罩。固定编号 9527、等级 3、来源 IP 和主机名只作展示。
5. 核对主动退出的草稿清理顺序、嵌入策略、已登录访问、发布 smoke 的 `startPiAccess()` 和脚本根路径。`login2-start.mjs` 的 `assertPasswordAuth()` 是密码测试环境五字段精确断言，供 `login2.mjs` 和 `login2-voice-timing.mjs` 共用。

## 验证

在项目根目录执行以下检查。

```sh
node --experimental-strip-types --test tsgw/login2/*.test.mjs app/api/web-auth/route.test.mjs components/SettingsPanel.test.mjs lib/web-auth-proxy.test.mjs lib/login-destination.test.mjs lib/frame-ancestors.test.mjs
node_modules/.bin/eslint app/layout.tsx app/login/page.tsx app/login2/page.tsx tsgw/login2
node_modules/.bin/tsc --noEmit --incremental false
node --check tsgw/login2/login2.mjs
node tsgw/login2/login2.mjs
```

最后一条会在 `127.0.0.1:30141` 启动独占 Next dev，先检查端口和同工作树开发锁。禁止运行 `next build`。脚本使用隔离 agent 目录和固定测试密码，在 `test-results/login2/` 写入截图和日志。覆盖真实密码与 Cookie、401 与 SSE 恢复、两种登录页面、三语布局、移动端、减少动态效果和六音频行为。`login2-oidc.mjs` 的登录方式与失败回跳通过 Playwright 路由模拟，外部身份提供方的真实授权和回调需单独验收。
