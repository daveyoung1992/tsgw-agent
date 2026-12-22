# Offline unit tests

Run from the repository root with Node.js 22 or newer, using the built-in test runner.

```sh
node --test test/*.test.js test/goal-v3/*.test.js
```

Both globs contain test files. The suite uses the checked-in source, skills, profile templates, fixtures and Node.js built-ins. It requires no dependency installation, SDK checkout, Pi session, gateway credentials or network access. Use an environment that supports temporary files, symlinks and hard links (for example, Linux or macOS).

## Coverage

| Area | Test files | Main behavior |
| --- | --- | --- |
| Goal | `goal.test.js`, `goal-growth.test.js` | Legacy state, accounting, commands and continuation |
| Goal v3 | `goal-v3-*.test.js`, `goal-panel-policy.test.js`, `goal-review.test.js` | State migration and validation, limits, evidence, workflow grants, panel changes and review barriers |
| Goal v3 host interaction | `goal-control-channel.test.js`, `goal-v3/faults.test.js`, `goal-v3/failure.test.js` | Control channel negotiation, stale work, write failures, recovery, reconciliation, tool failures and settlement |
| Router | `router.test.js`, `hybrid.test.js`, `telemetry.test.js` | V1 and V2 policy parsing, model scope, overrides, classification, quota ranking, capabilities, cancellation and telemetry caching |
| MCP | `mcp.test.js` | Adapter validation, registration, tool exposure, direct and nested authorization, write confirmation, namespace attribution and concurrency |
| Discussion | `discussion*.test.js` | Input, controller, rounds, report and issue handling, trusted role eligibility and team assignment |
| Toolkit | `agents.test.js`, `agent-diagnostics.test.js`, `context.test.js`, `orchestration.test.js`, `specialists.test.js`, `toolkit.test.js`, `engineering.test.js` | Profile permissions, diagnostics, prompt guidance, skill discovery, local resources and notices |

## Fixtures and isolation

- `test/fixtures/routing-policy.json` is a synthetic V2 policy with fictitious model IDs, families, subscription plans and free pools. Router and hybrid tests use scripted model responses and in-memory registries.
- Telemetry uses stubbed `fetch` and a controllable clock. Discussion team tests reject network and socket calls. The MCP host is simulated and receives only fixture registration data. The public adapter IDs, the Notion OAuth endpoint and the WorkBuddy quota identifier exercise the runtime's protocol-specific rules as inert test data.
- Configuration and filesystem tests use disposable directories under the platform temporary directory, and remove them during teardown. Environment variables used to exercise configuration are assigned test values or cleared and restored by the tests.
- Goal v3 host fault cases use an in-memory session, fake event handlers and controllable time. No model inference is required.

## Scope of migration

The suite includes portable unit tests and local asset checks from the development tests. The following development test groups are outside this suite:

- Deployment probes `toolkit-sdk.js` and `goal-sdk.js`, plus the `catalog.js`, `effective.js`, `codemode-sdk.js`, `sdk-smoke.js`, `profiles-host.mjs`, `live-delegation.js` and `live-goal.js` host or SDK exercises.
- Goal v3 SDK/host integration tests `goal-v3/bridge.test.js`, `goal-v3/lifecycle.test.js`, `goal-v3/recovery.test.js`, `goal-v3/responses.test.js` and `goal-v3/stop.test.js`. They exercise real SDK queues, disk sessions, Codemode, Responses transport or the Pi Web wrapper and require a compatible SDK installation or host checkout.
- Web integration suites `discussion-web/`, `goal-web/` and `notion-web/`, including their host and OAuth integration fixtures.
- Legacy deployment and packaging tests `stage.test.js`, `release.test.js`, `preview.test.js`, `npm-package.test.js`, and the staged release integration case in `agents.test.js`.
- The experimental Discussion trial adapter case in `discussion-team.test.js` and the temporary Git repository/worktree integration case in `engineering.test.js`.

This suite verifies Router's portable logic and contracts. Full SDK, Web host, OAuth and deployment acceptance require their respective integration environments.

## Verification

The initial migrated suite has 24 top-level test files, two Goal v3 test files and one JSON fixture. The command above passed all 244 tests with Node.js 24.22.3 on macOS, both in the normal shell and with a cleared environment (only a minimal PATH and a nonexistent HOME).
