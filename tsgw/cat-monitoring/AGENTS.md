# CAT Monitoring 模块

## 运行时

浏览器、Node 和 Edge 均停用 CAT/Sentry 运行时初始化和外发。应用没有遥测启用开关，`SENTRY_DSN` 也不会启用应用遥测。浏览器不再请求 `/api/cat-config`，该路由及认证豁免已撤除。Next 的 React 错误界面和 Node 启动逻辑继续使用。

`index.ts` 提供跨环境的 `logAgentError()` 和 `logAgentEventError()`，宿主从 `@/tsgw/cat-monitoring` 引用。日志写入浏览器控制台或服务端 stderr。正常 AbortError 和手动关闭 SSE 仍不记为故障。原始 provider、prompt 和 extension 错误在服务端记录一次，初始 `session_start` 失败沿用原有警告及启动通知重播。会话、工具和模型追踪的停用说明见 [Agent tracing](../agent-tracing/AGENTS.md)。

## 模块外接入与升级核对

| 文件 / 接入点 | 运行时行为 |
| --- | --- |
| 根 `instrumentation.ts` 的 `register()`、`onRequestError()` | Node 分支只注册应用服务。Node 和 Edge 的请求错误只写本地控制台。旧 `sentry.server.config.ts` 与 `instrumentation-client.ts` 已撤除。 |
| `app/global-error.tsx` | 重导出模块的 React error boundary，保留原 `NextError` 界面，渲染错误写浏览器控制台。 |
| `app/api/cat-config/route.ts`、`proxy.ts` 的 `routeRequest()` | 撤除公开配置路由及认证豁免。 |
| `lib/agent-client.ts`、`hooks/useAgentSession.ts` 的 `ensureNewSession()` | 请求故障写浏览器控制台，保留原异常和草稿逻辑。 |
| `lib/agent-event-connection.ts`、`lib/agent-event-stream.ts` | SSE 连接失败及服务端启动故障写本地日志，保留重连和 `startup_error`。 |
| `app/api/agent/new/route.ts` 的 POST、`app/api/agent/[id]/route.ts` 的 POST / GET | 请求错误写服务端日志，保留 HTTP 状态及现有响应字段。 |
| `lib/agent-session-wrapper.ts` 的 `emit()` | 记录原始失败事件，初始扩展错误沿用既有告警，订阅者重播时不再记一次。 |
| `next.config.ts`、`.github/workflows/tsgw-npm.yml`、`package.json` | CAT 构建接入、归档及补传已停用，当前契约见 [TSGW npm 发布](../release/README.md#工作流与产物)。 |

Next 本地说明位于 `node_modules/next/dist/docs/app/` 的 `guides/instrumentation.md` 和 `api-reference/file-conventions/instrumentation{,-client}.md`。升级时检查各环境的启动入口、配置注入和错误回调，确认运行时未初始化遥测客户端且错误仍可本地诊断。

## 验证

```bash
node --experimental-strip-types --test tsgw/cat-monitoring/cat-{monitoring,agent-client,agent-event-connection,new-session,startup-events.integration}.test.mjs tsgw/agent-tracing/wrapper.test.mjs lib/web-auth-proxy.test.mjs
node_modules/.bin/tsc --noEmit --incremental false
E2E_BASE_URL=http://127.0.0.1:30141 node tsgw/cat-monitoring/e2e.mjs
```

单测检查本地日志、原有失败行为、内存 transport 零 envelope 和启动入口。浏览器回归复用指定的本地测试服务并拦截外站请求，检查浏览器收到异常且没有 CAT 配置或 envelope 请求。禁止在开发工作树运行 `next build`。
