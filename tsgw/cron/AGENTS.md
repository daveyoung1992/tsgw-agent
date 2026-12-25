# Router periodic checks in Pi Web

## Boundaries

The Web host starts one scheduler per instance, even with no browser or session open. The approved Router npm registration supplies `src/core/cron/server.js` (protocol 1). Router owns the task catalog, timing, HTTP probe policy, snapshots and outbox. Only the instance's `pi-toolkit-cron.json` opts in. Keep credentials, deployment settings and local catalogs out of Git. The first release supports fixed intervals and registered public health endpoints. A healthy check never opens a session. Web notices do not start model runs. Preserve the independent one-shot wakeup implementation.

## Scheduled agent checks

The optional Agent runner uses a fresh in-memory SDK session with a restricted resource loader. Only explicitly scoped tools from `agent-tools.ts` are available. GitHub goes through the host CLI. Notion goes through the Router callback and its pinned SDK runtime. Do not expose general MCP, shell or scheduling tools. Keep the task's source project separate from HTTP probe authorization. A reply needs explicit permission, a previously read external comment, and a durable reservation before the write. Never retry an ambiguous external write. Tests use disposable fake endpoints, mocked CLI tools and faux models. Do not run them against actual accounts.

## Integration inventory

| Location | Contract to recheck after upstream changes |
|---|---|
| `instrumentation-node.ts` | `registerNodeInstrumentation` starts the optional host without blocking ordinary startup. Shutdown stops new work. No SDK timer in browser code or extension reloads. |
| `lib/rpc-manager.ts` | `cronSessions` coordinates live, opening and closing wrappers. `startRpcSession` attaches the bridge only for ordinary parent sessions. An initial `/cron create` can precede the first conversational message. Persist that fresh source with mode `0600` and reopen its buffer before binding. Never recreate a missing prior target this way. |
| `app/api/tsgw/cron/route.ts` | Require a configured password or OIDC method and the proxy session check. Keep same-origin write protection. Reads use `action` query parameters. POST uses JSON and `X-Pi-Cron: 1`. No browser or model access to maintenance or arbitrary process execution. Preserve the existing API proxy authentication. |
| `components/AppShell.tsx` | `useCronAvailability` and the lazy `CronPanelTrigger` share toolbar space with wakeups. Opening the dialog closes the prior top panel. Test narrow screens, task details and session links. |
| `tsgw/AGENTS.md` | Public browser entry is `index.ts`. Server code is isolated in `server.ts`. The SDK bridge is a separate lightweight module. |

## Reliability

`server.ts` verifies the installed package, registration and protocol. The private Unix socket forwards non-owner requests and accepts local updater control. `writer.ts` prevents a new writer during late SDK submissions, including lease loss. Unknown or malformed writer evidence fails closed. A live PID reused after a crash can delay takeover. Investigate before removing any witness. Never discard a maintenance marker to bypass a hold.

`target.ts` distinguishes verified absence from incomplete discovery. Recovered intents use the original reserved ID, immutable content and non-overwriting atomic publication. `adapter.ts` rechecks the binding and wrapper after asynchronous operations. `delivery.ts` verifies disk receipts by delivery ID across branches and counts pending SDK work beyond timeouts. `notices.ts` projects per-session read acknowledgments. `Panel.tsx` displays confirmed and unresolved deliveries independently. Only an observed message can be acknowledged in the notification view. Permanent storage failure can prevent writing any session alert. Render a global health warning instead of reconstructing state from chat history.

## Verification

Run from the Web repository with Node 24. For Chromium coverage set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` and `CRON_NOTICE_CHROME_EXECUTABLE` to an isolated test browser if needed. The offline browser test opts in with `CRON_NOTICES_E2E=1`.

```sh
node_modules/.bin/tsc --noEmit --incremental false
npm run lint
CRON_NOTICES_E2E=1 node --test tsgw/cron/*.test.mjs
npm test
node tsgw/cron/command-smoke.mjs "$ROUTER_CANDIDATE"
node tsgw/cron/e2e.mjs "$WEB_CANDIDATE" "$ROUTER_CANDIDATE"
node tsgw/cron/e2e.mjs "$WEB_CANDIDATE" "$ROUTER_CANDIDATE" --timed
node tsgw/cron/e2e.mjs "$WEB_CANDIDATE" "$ROUTER_CANDIDATE" --agent
node tsgw/cron/compat.mjs "$WEB_OLD" "$WEB_CANDIDATE" "$ROUTER_OLD" "$ROUTER_CANDIDATE"
node tsgw/cron/soak.mjs "$ROUTER_CANDIDATE" 600
```

Use actual extracted packages in separate test directories. Web requires its matching `node_modules`. Do not build in a development worktree or run tests against a live agent directory. The browser and compatibility tests use the password form endpoint and its session cookie. The compatibility test exercises authenticated session creation and wakeup access for all four pairings. The command smoke test uses an offline SDK parent and counts model requests. The browser exercise creates a task, closes the page, forces a local endpoint failure, restarts the isolated server, then checks unread state and recovery on a narrow viewport. The `--timed` variant schedules real 60-second checks with pages closed and adds one immediate check during the outage to verify deduplication. The soak test uses the source host adapter and an extracted Router with a real local HTTP fixture, no browser, three intervals and one restart. Test state and screenshots stay in the temporary paths printed by the scripts. No package publication or production configuration is required.
