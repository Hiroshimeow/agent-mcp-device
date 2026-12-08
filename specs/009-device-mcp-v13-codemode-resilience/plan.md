# Implementation Plan: Device MCP v13 Code Mode and Connection Resilience

**Feature:** 009-device-mcp-v13-codemode-resilience | **Date:** 2026-12-09 | **Status:** DRAFT | **Implementation worktree:** G6 `E:\git-project\agent-mcp-device-v13-codemode-1209`, branch `feat/device-v13-codemode-resilience-1209`, exact base `dd275771e72bdb42d8fa7e37f94ba24db66b72ab` (v1.0.12). `E:\git-project\agent-mcp-device` main is v1.0.11 and must not receive v13 production-code changes.
**Historic release candidate (READ-ONLY):** `E:\git-project\agent-mcp-device-v13-candidate-20261129`, reported SHA `dd275771...`. No automatic source sync to G8.

## Phase 0: Reconstruct truth and protect the sealed release
1. Read actual original CDPA task manifest `E:\git-project\cdpa\.plan\device-mcp-v13-p07-20261201\cdpa-idem-995af382d82e8d1d7ff7cd35\current-phase-p07-release-12h-soak-for-device-mcp-v13-continuing-from-p0.json` and latest substantive PLAN turn 6; old task BLOCKED at REVIEW hop 14, not DONE. Last role prompt requested REVIEW of `plan_turn6`.
2. Verify current G6 and G8 Git SHA, live PM2 owners, allowed devices, artifact hashes, 12h soak log chronology, previously planned restart, and rollback artifact. Historical PASS is not fresh proof. Do not resume old task.
3. Disposition each high-severity SDK issue reported by PLAN turn 6, with affected version, upstream patch, reachability in current request/transport/auth configuration, mitigations and independent REVIEW. If a real bug requires patched bytes, recut and requalify the candidate; the old soak no longer proves the changed build.

**Gate P0:** immutable release/source identity mapped and active owner identified, without mutating production.

## Phase 1: Research and Code Mode architecture
- Inventory the actual Device/Gateway tool registry, tool schemas, capabilities, auth and approval handlers, protocol version, `structuredContent`, and direct client contracts. Existing `src/mcp-device.ts`, `src/tool-dispatcher.ts`, `src/device/gateway-secure-transport.ts` are orientation points, **not** claims of ownership without code inspection.
- Compare single `code` wrapper against typed search+execute; run a sandbox feasibility spike on the actual G6/G8 Node 22 runtime. Cloudflare's `@cloudflare/codemode` is experimental and its standard sandbox needs Dynamic Worker Loader; do not silently add an external Cloudflare dependency or execute model code in the Node host.
- Choose one sandbox with demonstrable process/OS isolation, no direct host network/FS/secret access, enforced resource quotas and cancellation. If unavailable, record blocker and keep Code Mode OFF.
- Design a minimal code invocation interface that exposes only approved, typed proxies; every invocation calls existing auth/approval and policy owners, including inside composed calls. Keep a request-scoped correlation context.
- Record before/after tool manifest token footprint, actual end-to-end serial vs composed latency, output caps, and fallback behavior.

**Gate P1:** threat model, spike, selected owner, contracts, guard tests and explicit rollout flag.

## Phase 2: Bounded implementation
- Implement one opt-in Code Mode path with schema-derived typed APIs, sandbox, per-operation authorization, audit identifiers, output truncation, timeout/cancel and clean error classification. No second independent device tool dispatcher.
- Add unit/integration/real MCP client tests for authorized sequential composition, unauthorized operations, nested approvals, malformed code, infinite loops, memory pressure, cancellation, impossible tool names, direct host access, and legacy direct tool parity.
- Never change release candidate/production just to make a demo pass.

**Gate P2:** compile + regression + security tests PASS on recorded SHA and independent REVIEW.

## Phase 3: Connection resilience
- Capture baseline disconnect signatures and their frequency by actual endpoint/client/version: unauthorized, server restart, idle timeout, SSE stream reset, 429, request deadline, client cancellation, DNS/TLS/TCP drop, ambiguous accepted side effect.
- Version-aware transport: MCP 2026-07-28 uses sessionless POST/scoped SSE per request and removes GET stream/session at protocol level; 2025-11-25 supports sessions/resumption in a different contract. Select behavior from negotiated version and installed SDK, not from assumptions.
- Centralize connection/retry decision and last known request execution ID. Bounded jittered exponential backoff only for idempotent retryable calls, propagate UNKNOWN_EFFECT rather than replay writes, preserve identity/approval and per-client isolation.
- Add synthetic fault injection and 100-cycle reconnect matrix, cold boot/idle, 12h isolated soak with timestamped samples and controlled restart. Preserve exact failure logs and compare with baseline.

**Gate P3:** zero silent loss, zero unintended duplicate side effects in the test matrix, measurable reconnect report.

## Phase 3b: Historical MCP-Device feedback becomes executable v13 tests

Read `operator-feedback-20261209.md` and D009-017..022 before implementation/review. Reproduce the actual reported failures (skill catalog, output/input limits, device affinity/shell mismatches, head/tail and partial file reads, bounded searches, retained process status and disconnects). Choose the existing module that owns each behavior; do not add parallel failure/retry layers. Implement only applicable fixes behind independently verified tests. A gateway/output-limit incident reported against old G6/CDPA is a research lead, not proof of a v13 defect until reproduced.

**Gate P3b:** for each issue mark REPRODUCED+FIXED / ALREADY_FIXED / NOT_APPLICABLE / EXTERNAL_OWNER / BLOCKED with recorded SHA, commands, raw logs and an independent REVIEW. Preserve the original feedback ledger statuses as history until their own owners actually reconcile them.

## Phase 4: Independent acceptance and release decision
- TEST independently reruns exact binaries and environments; REVIEW inspects code, auth, transport-version logic and failure handling; AUDIT validates evidence/source/soak, rollback and P07 release advisory disposition.
- Keep **historic P07 release decision** separate from **Code Mode/connection resilience acceptance**. A new Code Mode build cannot inherit old P07 soak. For changed deployed bytes, repeat 12h and authorized deployment/rollback only after gates; otherwise state NOT_MEASURED/BLOCKED.
- Check that an old blocked CDPA team was not resumed or replayed. Publish report and next continuation plan if external prerequisites remain.

## Ownership boundaries
| Owner | Scope | No-go |
| --- | --- | --- |
| Source repository | new Spec 009, isolated code/tests behind opt-in flag | changing Spec 006 or old frozen v13 candidate |
| Device MCP tools/dispatcher | existing auth and executable tool owner | bypassing tool policy through Code Mode |
| Gateway/transport | existing connection/session authority; choose one retry owner | duplicate retry loops or silent mutating-call replay |
| CDPA | fresh task identity and role reports | resuming/replaying old blocked task |
| Release owner | approved deployment, rollback and monitoring | unapproved 8101/8102 restart, publish or tag |

## External references
See [research.md](research.md) for official sources and protocol-era differences. Preserve local exact source/path evidence in each task report, not only external URLs.
