# Feature Specification: Device MCP v13 Code Mode and Reliable Connections

**Spec ID:** 009 | **Date:** 2026-12-09 | **Status:** DRAFT / work approved for research and bounded implementation; release approval separate.

## Context and goals
Continue the historic P07 release/12h-soak goal from `device-mcp-v13-p07-20261201` without reusing its task, and add an opt-in **Code Mode** that lets an authorized agent compose multiple existing MCP operations in one sandboxed execution. Separately eliminate *silent* disconnects and false-success on reconnect in the Device/Gateway execution path. No promised availability figure is accepted without measurement.

## Users and independently testable scenarios
- **US1 / Code Mode:** An authorized caller discovers a compact typed catalog and performs two sequential permitted device tool calls inside an isolated JS runtime, returning only a bounded selected result. Direct individual tools retain unchanged behavior.
- **US2 / Boundaries:** An unauthorized or unapproved operation inside the code fails **before** side effects, including within nested calls. No credentials, host filesystem, subprocess or arbitrary network is accessible to generated code except through separately authorized tool proxies.
- **US3 / Resilience:** Network drops mid-call; client/server surface an explicit status (complete, safe-to-retry, uncertain, failed). Only calls proven idempotent are automatically retried. Non-idempotent calls are reconciled by durable identity, never silently replayed.
- **US4 / Compatibility:** Existing clients on the negotiated supported MCP protocol keep working; 2025-era stream+session behaviors cannot be assumed to apply to the 2026-07-28 session-less POST protocol.
- **US5 / Release integrity:** Prior P07 12h soak, rollback and advisory applicability are independently evaluated against the exact deployed bytes. Code Mode rollout has its own isolated acceptance and rollback.

## Functional requirements
- **FR-001** Code Mode is opt-in and disabled by default until authorization, sandbox and regression gates pass.
- **FR-002** Expose a small discovery+execution surface: evaluate single `code` tool wrapping typed existing MCP functions vs `search`+`execute`. Select with measured schema/token footprint and compatibility; do not ship both competing paths without evidence.
- **FR-003** Execute agent-written JS in a true isolation boundary with CPU/wall/memory/concurrency/output quotas, cancellation and deterministic errors. Do **not** treat host `eval`, `new Function`, Node `vm`, or unrestricted worker threads as sufficient security.
- **FR-004** Every underlying call uses the existing device identity, tool authorization, scope, approver and audit boundaries; no code-level privilege elevation or bypass. Secrets and tokens never enter code context or results.
- **FR-005** Typed signatures and argument validation derive from current approved MCP schemas; disallow undeclared tool names, prototype pollution, dynamic imports and unauthorized side channels. Return compact structured results with truncation flag.
- **FR-006** Preserve legacy MCP direct-tools contract and current clients. Code Mode must not overwrite Memory Palace or Context semantics.
- **FR-007** Track correlation and ownership across request, tool invocation, transport, attempt and side effect; redact sensitive contents, avoid verbose logging/PII.
- **FR-008** Model connection lifecycle as negotiated-version-specific: handshake, authentication, heartbeat/probe, stream or POST, session expiry, reconnect, request result reconciliation and controlled shutdown.
- **FR-009** Exponential bounded retry with jitter only for safe read-only/idempotent operations; count failures, backoff, reconnect outcomes. Do not retry 401/403, manual approval, or ambiguous writes as network failures.
- **FR-010** Distinguish intentional close/cancel from network loss; no global process kill/reset and no cross-client session mixing.
- **FR-011** Support fault-injection scenarios (DNS/TLS/socket reset, lost ACK, idle timeout, partial SSE, process restart, 401/429/503) with evidence for each relevant protocol era and client.
- **FR-012** Preserve exact P07 identity, immutable artifact/rollback and Security Advisory review (P07 PLAN turn 6). Do not silently upgrade dependencies, invalidate soak evidence, or publish the candidate without requalification.

## Acceptance / success criteria
- **SC-001:** At least one real sandboxed composition of >=2 authorized Device tools works with typed validation and bounded structured results. No claim based on a mocked executor.
- **SC-002:** Unauthorized nested tool calls, escape attempts, direct host file/network/process access and secret disclosure probes are rejected before side effects. Independent security review required.
- **SC-003:** Code Mode disabled is parity-equivalent to existing direct MCP calls; existing Windows/Linux clients and credentials continue to work. Tests on exactly recorded SHA.
- **SC-004:** Reconnection matrix records >=100 deterministic fault-injected cycles or a justified smaller minimum backed by a test plan; every call reaches an explicit terminal or `UNKNOWN_EFFECT` state. No duplicate side effect for ambiguous writes.
- **SC-005:** At least 12h continuous isolated connectivity/soak with timestamped samples, deliberate restart and long idle intervals, plus cold reconnect proof. Report failed and skipped samples truthfully; a short smoke never counts as a 12h soak.
- **SC-006:** Independently verify old P07 security advisory applicability and 12h release evidence, or mark P07 release gate BLOCKED. An existing npm warning is not a waiver.
- **SC-007:** Publish reproducible benchmark of p50/p95 operations, latency overhead, reconnect delay, error counts, token/context footprint, memory and CPU; thresholds chosen from measured baseline, not invented values.
- **SC-008:** Staged rollback proves direct-mode restoration and no loss of request identity, authorization or existing settings. No production rollout without explicit release authority.

## Safety and scope
Implement only on `E:\git-project\agent-mcp-device-v13-codemode-1209`, branch `feat/device-v13-codemode-resilience-1209` (base `dd275771...`). CDPA's previously accepted task still stores reports under its original main-repository workspace; these reports do not authorize implementation on v1.0.11 main. Historic P07 deployed instance (8101/8102), G8 user state, release tarballs and sealed checkout remain unchanged during research/tests. Distinguish approved implementation work from authorization to deploy, push or publish. Retain other active Spec 006 work unmodified.
