# TSGW fork 模块规则

## 目录与职责

- fork 自有功能的主体代码及对应测试放在根目录 `tsgw/<模块名>/`，以功能模块为边界，不继续平铺到上游 `lib/`、`components/` 等目录。跨模块调整按实际职责逐项维护，不顺带迁移无关功能。
- 模块内先平铺；按真实职责、规模或运行环境需要再拆子目录，不预设 `services/`、`utils/` 等层级，不为未来需求建立通用框架或统一注册器。
- 每个模块必须有自己的 `AGENTS.md`。本文件规定统一要求，模块规则补充具体边界。

## 公共入口与文档索引

- 模块对外的 TypeScript API 统一经 `index.ts` 导出；外部调用使用 `@/tsgw/<模块名>`，模块内部可直接引用实现文件。公开入口不是导出全部内部文件的聚合器。
- 按运行环境保留必要专用入口：login2 和 wakeups 的 Node-only helper 走 `server.ts`。CAT 模块保留独立的 `global-error.tsx`。Agent 会话通过 `agent-tracing/sdk-runtime.ts` 记录 SDK stream 的认证来源。
- release 使用原生 CommonJS `index.js` 与 `index.d.ts`，外部 CLI/API 使用模块根路径或显式 `index.js`；不保留旧文件的转发壳。发布用的 `.mjs` 脚本使用显式命令入口。
- 模块规则集中在各模块 `AGENTS.md`；用户行为、设计或操作文档按真实职责同模块存放，wakeups 设计位于 `docs/tsgw-wakeups-design.md`。根主题文档只保留 fork 薄索引。以下命令均在项目根运行。
- 每项规则或操作只保留一处正式来源，其余位置使用摘要和链接。文档不超过 500 行；正文维护当前行为、关键取舍、操作步骤和仍有效的限制，已完成计划、逐轮审阅/验收、旧授权及临时证据交由 Git、CI 和会话历史承载，不另建版本台账或归档副本。

| 模块 | 公共 API / 专用入口 | 正式文档 |
| --- | --- | --- |
| [cat-monitoring](cat-monitoring/AGENTS.md) | `index.ts`：跨环境本地错误日志；error boundary 独立 | 模块规则 |
| [oidc](oidc/AGENTS.md) | Web authentication and OIDC | [Configuration](oidc/README.md) |
| [health](health/AGENTS.md) | Private Unix socket | [Checks](health/AGENTS.md) |
| [secret-env](secret-env/AGENTS.md) | Child process credential isolation | Module rules |
| [login2](login2/AGENTS.md) | `index.ts`：页面默认导出；`server.ts`：来源 IP helper | [行为与素材](login2/README.md) |
| [release](release/AGENTS.md) | `index.js` / `index.d.ts`：包身份及更新通道；`.mjs`：显式构建命令 | [发布说明](release/README.md) |
| [branding](branding/AGENTS.md) | `index.ts`：图标 URL、metadata 与 manifest 图标 | 模块规则 |
| [notice-dismiss](notice-dismiss/AGENTS.md) | `index.ts`：关闭按钮；`useNoticeDismiss.ts`：独立 Hook 入口 | 模块规则；[浏览器回归](notice-dismiss/e2e.mjs) |
| [selection-actions](selection-actions/AGENTS.md) | `index.ts` 提供选区浮窗的位置、复制按钮和浏览器偏好 | 模块规则 |
| [session-title](session-title/AGENTS.md) | `index.ts`：`TITLE_PROMPT` | 模块规则 |
| [goal-control](goal-control/AGENTS.md) | Node-only `index.ts`：普通会话的可选 Goal 控制桥 | 模块规则 |
| [session-management](session-management/AGENTS.md) | Node-only `index.ts`：共享清单、通知受理、读取、改名、归档与工具注册 | 模块规则；[调用技能](session-management/skills/tsgw-session-management/SKILL.md) |
| [debug](debug/AGENTS.md) | `index.ts`：`DebugPage` | [当前界面与数据边界](debug/DESIGN.md) |
| [cors](cors/AGENTS.md) | `index.ts`：Origin 匹配、Host 合并、CORS proxy 包装 | [配置与接入](cors/README.md) |
| [agent-tracing](agent-tracing/AGENTS.md) | `sdk-runtime.ts`：SDK stream 认证标记；运行时 tracing 已停用 | 模块规则 |
| [cron](cron/AGENTS.md) | `server.ts` Node-only Router host | [Integration](cron/AGENTS.md) |
| [wakeups](wakeups/AGENTS.md) | `index.ts`：全局状态入口／类型；`server.ts`：工具、runtime、observer、查询与终态清理 | [行为与设计](../docs/tsgw-wakeups-design.md)；[调用技能](wakeups/skills/tsgw-session-wakeup/SKILL.md) |

## 接入与上游改动清单

模块的 `AGENTS.md` 必须列明：

1. 功能范围、明确排除的能力、入口及对外接口。
2. 为接入功能而修改的全部模块外文件，尤其是上游文件；逐项写出具体函数、类型、配置项或文档章节，以及修改原因。
3. 区分必要注册、调用、生命周期衔接与共享代码调整；共享调整必须说明必要性及影响，不能以复用为由顺带改写无关上游流程。
4. 模块依赖但未修改的宿主接口，以及升级上游时需要重新核对的行为。
5. 可执行的验证命令、验收条件与已知验证限制；验证证据引用项目已有记录，不另建重复台账。

修改任意接入点时，同步更新模块清单。不要把文件挪入本目录就宣称完成解耦：宿主依赖必须明确、可检查。

持续迭代以减少上游合并成本为约束：新增 fork 功能优先在自身模块内实现，尽量不改动上游已有功能、显示条件、刷新机制和共享 API；确需宿主接入时，只保留必要注册、调用和生命周期衔接，不为新增功能顺带调整已有逻辑。不得为了减少表面改动而复制会话管理、发送机制或另建一套注册表、锁及状态机。跨环境共享常量也不得引入浏览器对服务端模块的依赖。

## 验证与操作边界

- 引用工具时使用实际声明名称（如 `codemode`），不自行加空格或改变大小写；代码标识符和真实界面标签保持原样。
- 测试保护真实行为和稳定外部契约，不约束文案措辞、示例数量或内部源码写法。删除低价值检查不以另造复杂测试替代；协议字段、公开资源、认证与发布边界的静态验证仍有价值，不能因采用字符串断言而一刀切删除。
- 模块测试与代码同目录存放；根 `package.json` 的 `scripts.test` 必须包含 `tsgw/**/*.test.mjs`，目录调整后检查包括 release 在内的全部模块测试确实被发现，覆盖发布 fixture。CI 另有 release 的定向测试入口。
- 按改动范围运行真实实现测试、TypeScript 检查和 lint；禁止在开发工作树执行 `next build`。不得通过跳过原有失败用例或降低检查来宣称通过。
- 已合并且工作区干净（含未跟踪文件）的任务 worktree 与已合并临时分支，应在合并收尾时删除；需保留上游贡献分支或未完成成果时明确说明，不能强制丢弃改动。
- 保持项目既有权限边界；目录整理不代表已获提交、合并、推送、发布或部署授权。
