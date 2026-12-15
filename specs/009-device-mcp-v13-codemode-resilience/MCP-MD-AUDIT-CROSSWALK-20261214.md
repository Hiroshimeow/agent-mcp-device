# MCP `md` tool-surface audit: Spec009 acceptance crosswalk

Captured on G8 HP450, 2026-12-14 (JST). This document incorporates the operator's 2026-12-14 audit supplied in chat (C1-C2, M1-M16, N1-N4). It extends, rather than replaces, D009-001..027. Initial state: no audit finding is independently accepted. Statuses below reflect source/schema inspection, not production validation.

## Scope and proof constraints

- Authoritative development worktree: `/mnt/ssd256gb/Workspace/git_project/agent-mcp-device-v13-spec009-g8-20261214`; branch `feat/device-v13-spec009-g8-20261214`.
- Starting committed HEAD at takeover: `1a6b0dba7083196fadf4d3c5d936aee81fefa33d`.
- WIP changes are present and intentionally uncommitted; review existing diffs and tests before staging.
- User's audit observed 15 tools and no online devices in a different client/session. The current authenticated `md` connector exposed 19 tool actions with nonempty descriptions, and G6/G8 were online at takeover. These facts are not evidence of parity across every client or Gateway version.
- Primary source for public Gateway schema: `control-plane/scripts/device-execution-tool-definitions.mjs`, `control-plane/scripts/custom-tools/index.mjs`. Device-server tools and Gateway-exposed tools differ; inventory them separately.
- Preserve production ports 8101/8102, G8 CDPA 9225, noVNC 9226, prior dirty worktrees and the sealed v13 candidate. Validate any isolated listener's port and owner immediately before starting.
- Each row remains open until there is a failing/reproducing fixture where applicable, corrected implementation, exact SHA and test receipt, negative tests, cross-client verification, and independent REVIEW/AUDIT as required.

## Audit-to-Spec009 matrix

| Finding | Current observation at takeover | Spec009 owner / acceptance requirement | Gate |
|---|---|---|---|
| **C1: bloated skill_catalog** | `known_version` can return unchanged; on change it still enumerates every skill and resource. | D009-005/017/018. Verify real bytes/token count; add bounded `name/names`, `detail`, `limit/cursor`, stable version and bounded response. Test current and previous clients. | OPEN |
| **C2: unrestricted shell command interface** | Public `shell_execute` still accepts freeform `command`. Existing broker authorization is not proven to enforce allowlist/approval for every side effect. | D009-007/008/019/026. Threat-model trusted direct mode separately from sandbox; test authorization, path/shell validation, audit and malicious commands without breaking authorized operators. | OPEN |
| **M1: empty descriptions** | Current exposed connector metadata has nonempty descriptions for all 19 actions; historical 15-tool audit may describe a different revision/client. | D009-005/017. Test real MCP `tools/list` for every supported client/version, descriptions, annotations, limits and example usage. | PARTIAL / UNVERIFIED CLIENTS |
| **M2: no list_processes/get_process** | Device core contains `list_processes`; public Gateway tool set examined does not expose a matched retained-session discovery API. | D009-021. Define owned-device/session inventory with bounded filters, status, PID and restart recovery. Verify authorization and no cross-owner enumeration. | OPEN |
| **M3: completed session logs unavailable** | `read_process_output` description promises bounded retention after exit. Actual retention and lost-session recovery not independently checked. | D009-021/023. Prove finished session can be located/read, exact exit status, cursor/offset and retention expiry. | OPEN |
| **M4: timeout semantics ambiguous** | One-shot maximum 28s; retained `start_process` foreground maximum 30s; explicit termination exists. | D009-021/023/024. Test timeout=0 policy, `COMPLETED/RUNNING/TIMED_OUT_STILL_RUNNING/TERMINATED/UNKNOWN_EFFECT` states, detach/reconnect and mutating-call no-replay. | PARTIAL |
| **M5: no layered health_check** | `list_devices` returns online/capability metadata but is not a proof of server, transport, permission and device health across layers. | D009-010/011/025. Design bounded read-only health tool with clear offline/unverified/auth states and E2E validation. | OPEN |
| **M6: no command audit-log retrieval** | A public read-only audit-log query was not identified in examined Gateway tools; recording implementation has not been independently audited. | D009-007/014/021. Correlation IDs, actor/device/session, denied/accepted operations, secret redaction, immutable or protected logs, pagination and retention. | OPEN |
| **M7: inconsistent cursor and offset** | `read_process_output` has legacy offset plus opaque cursor and mutual exclusion; other tools have distinct pagination contracts. | D009-018/020/021. Single documented cursor lifecycle and `next_cursor/has_more/truncated` plus explicit snapshot identity and legacy compatibility. | PARTIAL |
| **M8: write_file silently overwrites** | Public description explicitly says it creates or completely overwrites; no documented `overwrite=false` default or expected hash guard. | D009-018/020 with added file-write safety gate. Create-vs-replace modes, explicit `overwrite`, `expected_hash`/ETag, atomic write and proven conflict rejection. Preserve authorized compatibility or version the contract. | OPEN |
| **M9: secret/environment handling** | No separate verified public secret-reference/injection contract for shell commands. | D009-007/008/018. Redacted secret refs, minimal environment, no trace/log exposure; negative injection tests. | OPEN |
| **M10: external_tool_call_write authorization** | Write lane exists; ownership/allowlist/side-effect disclosure must be inspected, not assumed absent. | D009-007/014. Per-target authorization, approval and trace verification, denied side-effect test, ambiguous-send reconciliation. | OPEN |
| **M11: Windows shell ambiguity** | Gateway schema includes safe shell enum; `shellResolved` and Linux HTTP tests have receipts, independent Windows 5.1/7 and CMD remain. | D009-019/026. Prove `powershell/pwsh/cmd/bash/sh` forwarding and exact resolved shell, default compatibility and path injection rejection. | PARTIAL |
| **M12: encoding, newline and path contract** | UTF-8 search issues were reproduced/fixed; file-write BOM/newline/UNC semantics not independently accepted. | D009-018/020. Explicit UTF-8, BOM/newline policy, normalization on Windows/UNC, exact byte roundtrips and rejection cases. | PARTIAL |
| **M13: missing directory/glob/grep/batch APIs** | Device server contains file/search primitives; public Gateway surface is narrower. | D009-017/020. Inventory actual public surface and add only justified bounded operations with authorization, cursor, per-file failures, cancellation. | OPEN |
| **M14: absent system/process metrics** | No reviewed public per-device/system metrics tool; soak measurements remain pending. | D009-013/021. Bounded CPU/RSS/disk and process metrics with platform handling, permission and redaction; ensure 12h soak collects real samples. | OPEN |
| **M15: schema naming and constraints inconsistent** | Mixed camelCase/snake_case and aliased image paths exist; `head/tail/maxBytes` lack uniform integer bounds. | D009-005/018/020/026. Audit all public schemas, bound numerical inputs, define canonical names and compatibility aliases with negative schema tests. | OPEN |
| **M16: no write idempotency key** | Exact no-replay classification is being improved; no universal public side-effect idempotency contract is proven. | D009-011/012/022. Opaque request key, dedup/receipt model by owning service; never automatically retry ambiguous external writes. | OPEN |
| **N1: write_file dry_run missing** | `edit_file` supports dry-run; reviewed `write_file` does not. | D009-018/020. Optional preflight with authorization/size/path proof, no write effects, accurate conflict results. | OPEN |
| **N2: edit_file expected hash/atomicity** | `edit_file` has exact replacement counts, but no public expected-hash concurrency guard. | D009-018/020. `expected_hash`, atomic commit, conflict on concurrent edit, no partial writes. | OPEN |
| **N3: confusing tool names** | Tools have improved descriptions; renaming existing names can break clients. | D009-005/017. Verify names/annotations/examples; prefer compatibility-safe aliases or descriptions, never unilateral removal. | PARTIAL |
| **N4: process log offsets/retention** | Page limit of 65,536 and retained output exist; `earliest_available_offset`, rotation and retention policy not verified. | D009-018/021/023. Stable cursor/offset, log rotation, expired-session errors, bounded memory and no cross-owner disclosure. | OPEN |

## Required immediate work and checkpoints

1. Capture the current dirty Git tree and all relevant untracked source/tests without resetting it. A verified recovery checkpoint exists at `.plan/spec009-g8-evidence/takeover-20261214-1400/` with a tracked diff, relevant untracked archive, state inventory and SHA256 checks. `.codegraph/` is deliberately excluded and left untouched.
2. Independently rerun focused relevant suites against the exact current dirty bytes. Inspect `npm test` for silent inner assertion failures and run `test/v12` and `control-plane/tests` explicitly.
3. Reconcile C1..N4 with the D009-001..027 acceptance matrix; add missing subgates, but do **not** mark an entire D009 checked from one smoke test.
4. Implement safe, backward-compatible fixes by risk order: conditional file write and authorization, process recovery and output paging, skill catalog bounds, health/metrics, schema and audit integrity.
5. Finish isolated Code Mode sandbox and nested authorization before enabling; broaden >=100 real fault cycles beyond one repeated disconnect scenario; run authentic >=12h soak on exact candidate and independent TEST/REVIEW/AUDIT.
6. Do not commit/push the entire dirty working tree until each owned change has passed its appropriate test and a diff inspection. Scope checkpoints by feature, not by convenience.

## Independent acceptance record

| Condition | Takeover status |
|---|---|
| Existing latest committed source | `1a6b0dba7083196fadf4d3c5d936aee81fefa33d` |
| Source WIP | 33 tracked modifications plus relevant untracked tests/research; no staged content at takeover |
| Existing acceptance matrix | `ACCEPTANCE-G8.md` contains all D009-001..027, all still OPEN or NOT_MEASURED |
| Code Mode | Research Dockerfile and negative probe only, not authorized product integration |
| >=100 fault-cycle matrix | Single 100-cycle post-dispatch disconnect fixture passed; full scenario matrix OPEN |
| 12h new final candidate soak | NOT_MEASURED |
| Independent security/release acceptance | OPEN / NO-GO |

This file is a requirements crosswalk and audit intake, **not** a release approval or proof that historical findings have been fixed.
