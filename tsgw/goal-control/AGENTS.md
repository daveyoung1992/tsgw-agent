# Goal 会话控制桥

## 契约

仅普通 Web 父会话在自己的 SDK 事件总线上监听 `pi-web.goal-control.v1`。`index.ts` 导出 `attachGoalControl`、频道名和 `GoalControl` 类型。扩展在 `session_start` 或命令处理器内同步请求，未收到回调即无能力。每次重载重新获取。

```js
let control
pi.events.emit('pi-web.goal-control.v1', {
  sessionId: ctx.sessionManager.getSessionId(),
  accept(value) { control = value },
})
```

- `activeInput()` 覆盖到达后等待绑定、准入、引用展开、MCP、SDK 预检、steer / follow-up 用户队列、压缩暂存及其重新投递。已派发给注册命令的输入（含 `/goal`）和已起跑的本轮不占用。插件仍须检查 SDK 的 `ctx.hasPendingMessages()` 和结算事件中的自定义消息。
- `hasChildren()` 复用 `hasUnsettledSubagentRun`，覆盖本进程内置子代理运行和等待交付且未收取的通知。通知交付失败或进程重启后不提供历史证明，插件仍负责未决动作对账。
- `subscribeStop(fn)` 返回解除函数。回调应同步撤权。`abort`、`abort_bash`、`abort_compaction`、重载和关闭先撤销发送绑定再同步通知。原生 Stop 不清除订阅。重载或关闭使旧控制对象失效，查询保守返回 true。
- 可选 `bindAttempts(permit)` 在空闲时独占绑定，返回幂等解绑函数。仅在已核实的 SDK 1.10.0 `openai-responses` 物理模型和显式 `sse` 下提供。`auto`、WebSocket、原生扩展 provider、定制 stream 或已有绑定均不提供。每次父请求的 `options.fetch` 调用前同步检查 `permit() === true`，包括 SDK 内层重试，拒绝重定向。旧 stream 和已捕获的 fetch 解绑后不能发送。仅恢复仍归本绑定所有的函数。模型、传输或 SDK 适配器身份变化时拒绝，其他会话重载也可能导致 SDK 重建注册表，需重新核验后再用。
- 以可信 SDK 和已加载扩展为边界。命名、摘要等不同 routing ID 的请求独立，直接调用 provider、子代理和底层网络重传不在计数范围。SDK 保温可能复用请求选项，逐次发送验收使用 `cacheWarming: off`。不承诺在途调用已取消。
- `enter()` 在单条 Goal 运行内观察本会话公开的 `agent.steer` 和 `followUp` 入队，收集附件并返回解除函数。`drafts.ts` 按 SDK 队列更新移除已消费项，不读私有字段。`stopAndRecall()` 先将排队文本、附件及压缩暂存从发送队列移出，再中止。自动中止保留在原会话内存中，使用已有 Recall 取回。待确认的草稿阻止新提示和空闲回收，不跨进程保存。正常停止、客户端重试及过期确认按回执 ID 去重。禁止记录草稿正文。

## 目标面板

普通父会话的 Router 可通过 `registerPanel(provider)` 注册同步读取和异步控制，返回注销函数。旧扩展没有注册时不显示面板。面板按当前注册、分支、目标 ID 和控制版本校验操作。持续计量和普通进度事件不使按钮失效。仅向当前会话的 SSE 发送展示字段，刷新和重连重读当前状态。用户操作通过同源会话命令 `goal_action` 发送，不能凭过期操作拉起会话。

输入区上方显示目标、累计活动时间、总体进度和暂停原因。展开查看清单、运行中的子代理数量、Token 和完成结果。移除只结束跟踪，保留会话记录。当前工具可以返回，未决写入须先核查。普通 Stop 仍单独控制当前任务。

## 模块外接入与升级核对

| 接入点 | 用途 |
| --- | --- |
| `lib/rpc-manager.ts` 的 `startRpcSession` | 给普通父会话传入原有 `eventBus`，排除 Chat only、侧聊和子代理。 |
| `lib/agent-session-wrapper.ts` 的 `AgentSessionWrapperOptions`、构造器 | 在 SDK 创建会话后、扩展绑定前连接总线，传入即时输入和子代理查询。与相邻 Node 模块一样使用相对路径加载模块根入口，已有 Jiti 测试未配置 `@` 别名。 |
| 同类 `runPrompt`、`deliverParkedPrompt` | 在串行准入内覆盖异步预检，注册命令派发、SDK 接受、失败或释放时交回标记。 |
| 同类 `send`、`ensureExtensionsBound`、`shutdown`、`destroy` | Stop、扩展请求退出和宿主关闭的同步通知与释放。 |
| 同类 `runReload`、`createExtensionCommandContextActions` | 先作废旧控制，紧接项目可信检查调用 SDK 重载，`beforeSessionStart` 重新核对适配器。保留 `lib/project-trust.test.mjs` 对两处重载顺序的校验。 |
| `AgentSessionWrapper.mergedQueuedMessages`、`emit`、`resetIdleTimer`、`send` | 已撤回草稿只显示在可取回列表，保持至 `goal_draft_ack`。普通会话沿用原队列。 |
| `hooks/useAgentSession.ts` 的 `restoreRecalledPrompts`、`handleAbort`、`handleRecallQueue` | 回填原会话并确认交接。当前页面对重复回执去重，不保证进程退出后的草稿恢复。 |
| `AgentSessionWrapper.hasGoalDraft` 和 `lib/rpc-manager.ts` 的 `setRpcSessionTools` | 尚有未取回草稿时阻止切换工具、复制和重载。 |
| `components/ChatWindow.tsx` 的 `ChatWindow` | 在普通父会话输入区挂载 `GoalPanel`。客户端单独导入组件，避免加载 Node 端桥。 |
| `lib/agent-events.ts`、`lib/agent-event-connection.ts` 的 `AgentEventConnection` | 接收 `goal_panel` 展示快照并在连接断开后清理。 |
| `app/api/agent/[id]/route.ts` 的 POST、`AgentSessionWrapper.send/onEvent/navigateTree` | 校验存活会话，处理控制、快照重放和分支变更。 |
| `lib/subagent-runtime.ts` 的 `countUnsettledSubagentRuns` 和子任务完成路径 | 统计未收取的子任务，回收前通过 `AgentSessionWrapper.goalChildren` 留存本轮计数。 |
| `lib/message-display.ts`、`components/MessageView.tsx`、`hooks/useAgentSession.ts` | 按 Goal ID 和修订号合并实时与持久消息，保留原条目。运行结束后的旧请求不能覆盖新结果。用 `node --test hooks/goal-delivery.test.mjs components/MessageView.test.mjs` 回归。 |
| `tsgw/AGENTS.md`、`docs/agents/sessions.md` | 模块索引与会话文档入口。 |

升级时复核 `createEventBus()` 同步调用、`prompt` 预检顺序、`pendingMessageCount`、子代理收取标记、`AgentSession.reload()` 的注册表重置、`agent.streamFunction` 的会话 ID、`ModelRuntime` 和 Responses 对 `options.fetch` 的转发及重试。`attempts.ts` 直接复用 `agent-tracing/sdk-runtime.ts` 的 Node 专用 `inheritRuntimeStreamAuth`，它未从 tracing 根入口导出。保留同一 SDK 的认证标记，不能重新标记未知 stream。禁止外部请求和线上验证。

## 本地验证

```bash
node --test --test-timeout=12000 tsgw/goal-control/*.test.mjs
node --experimental-strip-types --test lib/rpc-manager-stop-queue.integration.test.mjs lib/rpc-manager-compaction-queue*.test.mjs lib/rpc-manager-shutdown.test.mjs lib/subagent-parent-completion.integration.test.mjs tsgw/agent-tracing/sdk-runtime.integration.test.mjs
node_modules/.bin/tsc --noEmit --incremental false
node_modules/.bin/eslint hooks/useAgentSession.ts lib/agent-session-wrapper.ts lib/rpc-manager.ts tsgw/goal-control/
```

使用隔离临时目录、真实 SDK 和环回 SSE。MCP 等待使用可控宿主，子代理状态用运行表与待交付通知夹具，配合已有子代理集成测试。预期 503 后放行重试共两次 HTTP，拒绝重试只有一次，解绑后迟到请求为零。浏览器验收使用隔离构建和模拟响应，确认正常交付、刷新重连、草稿回填和回执确认。队列批次以回执 FIFO 保留。已解除入队观察后才进入 SDK 的迟到消息需再执行 Recall 或 Stop。仅测试本机模拟上游，未覆盖跨客户端同时取回、进程退出或实际供应商。
