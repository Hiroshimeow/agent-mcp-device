# Tasks: Device MCP v13 Code Mode + Connection Resilience (Spec 009)

**Status 2026-12-09:** all OPEN. Check only with actual SHA, raw test/log evidence and independent verification. P07 release and this new feature are separate gates.

## P0: Historic P07 continuation (release evidence)
- [ ] **D009-001 [PLAN]** Confirm original `device-mcp-v13-p07-20261201` manifest, latest REVIEW hop 14 prompt and substantive PLAN turn 6 report; reconcile all newer reports, verify old task BLOCKED/non-writer. Verify current repository/source/production ownership and rollback.
- [ ] **D009-002 [TEST]** Verify actual continuous P07 12h monitor log and final runtime identity; perform read-only fresh health/cross-client probes; classify gaps and failed/expired samples. Do not reuse stale PASS.
- [ ] **D009-003 [REVIEW]** Reassess all high MCP SDK advisories noted in P07 PLAN turn 6 against installed code, body/batch/tool-input limits, session handling, reachability and version. State FIX/NOT_APPLICABLE/BLOCKED per advisory.
- [ ] **D009-004 [AUDIT]** Close P07 only with exact candidate/rollback, independent TEST and advisory evidence; if patched bytes needed, mark old soak insufficient and require new staged validation.

## P1: Code Mode design/research
- [ ] **D009-005 [PLAN]** Inventory current Device/Gateway tool contracts, scopes, approval flow, transport versions and client usage. Reproduce context-token cost with actual tool schemas.
- [ ] **D009-006 [DEV]** Prototype sandbox isolation safely on isolated G6/G8 test instance, compare `code` and `search + execute` patterns; select one with evidence. Fail closed if secure sandbox is unavailable.
- [ ] **D009-007 [REVIEW]** Threat-model arbitrary JS, nested MCP calls, permission bypass, secret leakage, FS/process/network escape, resource exhaustion and tool-schema spoofing. Approve one owner/contract; no Node `eval` shortcut.
- [ ] **D009-008 [DEV]** Implement opt-in Code Mode with typed proxies, existing auth per call, sandbox quotas, audit/correlation, bounded outputs, cancellation and fallbacks. Keep direct tools unchanged.
- [ ] **D009-009 [TEST]** Cover 2+ composed real calls; nested unauthorized call rejection, host escape, infinite loop, invalid schema, secret redaction, disabled-mode parity and typed results. Record reproducible token and latency measurements.

## P2: Reliable execution/transport
- [ ] **D009-010 [PLAN]** Capture actual disconnect baseline: device + gateway + CDPA side, endpoint versions, network state, time, response identities, 401/429/503 vs lost stream and intentional cancellation. No guessing from stale error text.
- [ ] **D009-011 [DEV]** Implement one protocol-version-aware connection owner: bounded jitter/backoff, heartbeat/probe, restart/idle reconciliation and classified errors. Do not auto-resend ambiguous writes; preserve request ID and approval.
- [ ] **D009-012 [TEST]** Fault inject at least 100 cycles: handshake/idle, GET/SSE on 2025 era where supported, sessionless POST/SSE on 2026 era, dropped final ACK, server restart, TCP reset, auth expiry, 429, malformed result and client cancel. Require explicit terminal or UNKNOWN_EFFECT.
- [ ] **D009-013 [TEST]** Run measured isolated 12h soak, controlled process restart and multiple-client stress, recording full interval continuity, client recovery p50/p95, in-flight loss, latency, RSS/CPU and log references. Never simulate a passing 12h soak.
- [ ] **D009-014 [REVIEW/AUDIT]** Independently verify transport owner, exactly-once side-effect behavior, no cross-session leaks, rollback, raw log provenance and security policy.

## P3: Handoff and release
- [ ] **D009-015 [PLAN]** Compare existing P07 acceptance to new Code Mode/resilience acceptance, keep distinct immutable SHA and test matrix. Summarize PASS/FAIL/NOT_MEASURED and remaining owner decisions.
- [ ] **D009-016 [AUDIT]** If all applicable gates PASS and release owner authorizes, package/deploy with rollback then verify final health and fresh 12h proof on final bytes; otherwise no release claim. Spawn narrowly scoped successor for remaining independent work without duplicating side effects.

## Verification record template
Every checked task includes: owner, exact SHA/path, timestamp and host, input and command, exit code, raw log location, expected vs observed, compatibility matrix, security disposition, rollback, and next owner. Do not mark unchecked tasks DONE from historical receipts.
