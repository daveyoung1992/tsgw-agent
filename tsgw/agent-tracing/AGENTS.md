# Agent Tracing 模块

## 运行时

Agent、模型与工具 spans 已从应用运行时停用。普通会话、重开的会话、侧聊及子代理均使用 SDK 自身的 stream。包装器保留事件、队列、终止和重播逻辑，provider、prompt 及 extension 错误见 [本地日志规则](../cat-monitoring/AGENTS.md)。

`sdk-runtime.ts` 的 `createAgentSessionWithRuntimeStreamAuth()` 和 `inheritRuntimeStreamAuth()` 保留给 Goal 请求控制。入口只保存原生 stream 的认证来源，Goal 绑定期间由同一 SDK 将标记继承给许可检查包装。初始化、采样和 span 实现仅由模块内隔离测试显式加载。`@sentry/nextjs` 仅作开发依赖，用于内存 transport 回归。发布前检查锁文件和实际生产依赖集。服务端会话代码直接引用 `sdk-runtime.ts`，避免从聚合入口加载 tracer。

## 宿主接入与升级核对

| 文件 / 接入点 | 当前行为 |
| --- | --- |
| `lib/rpc-manager.ts` 的 `startRpcSession()` | 用 SDK 创建会话并记录认证标记，供随后挂载的 Goal 请求检查使用。保留 `modelFallbackMessage`、扩展绑定顺序和侧聊行为。 |
| `lib/rpc-manager.ts` 的 `SUBAGENT_CONTROLLER.registerSession()`、`lib/agent-session-wrapper.ts` | wrapper 构造、事件订阅和销毁均与 tracer 解耦，日志保留在原始事件边界。 |
| `lib/subagent-runtime.ts` 的创建入口和 `TurnLimitedSession` | 直接使用 SDK `createAgentSessionFromServices()`，保留原生 `finishTurn`。 |
| `tsgw/goal-control/attempts.ts` 的 `attemptBinding()` | 保留 `inheritRuntimeStreamAuth()` 及同一 SDK 的认证语义。 |
| `lib/pi-types.ts` 的 `AgentSessionLike.agent.streamFunction` | 保留公开 stream 类型，供 SDK 和会话夹具使用。 |

- SDK 的 `dist/core/agent-session.js` 使用私有 `WeakMap` 比较 stream 与原有 `ModelRuntime`。以外置 SDK 的 `getPackageDir()` 定位内部入口并核对 `AgentSession` 类身份，确保读写同一模块实例。避免使用构建时被固化的 `import.meta.url`；未知扩展 stream 保留 SDK 的认证行为。
- `StreamFn` 可同步或异步返回同一个事件流。Goal 控制需保留原生 stream 的 receiver、参数、结果、认证和替换后的所有权，详见 [Goal 控制桥](../goal-control/AGENTS.md)。
- 升级时验证普通会话的 stream 身份、子代理原生创建、Goal OAuth 标记和 SDK 的摘要、压缩、模型切换。复核 Next 运行时无遥测客户端，应用原始事件路径只写本地日志。

## 本地验证

```bash
node --experimental-strip-types --test tsgw/agent-tracing/wrapper.test.mjs tsgw/agent-tracing/sdk-runtime.integration.test.mjs tsgw/goal-control/goal-control.test.mjs lib/subagent-model-runtime.integration.test.mjs
```

`wrapper.test.mjs` 用内存 transport 验证零 span、零异常外发、原有 stream 身份及工具事件重播。隔离的 tracer 回归仍使用内存 transport，真实 SDK 集成使用本地 faux provider。[SDK 搬迁夹具](sdk-runtime.bundle.test.mjs) 验证外置 SDK 的模块身份和迁移路径。生产产物与运行时服务验收属于各自发布和部署流程。
