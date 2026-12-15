# PLAN — MCP Device v13 plan correction handoff, turn 2

Date: 2026-12-15 JST
Role: PLAN
Scope: plan/report only; no implementation, code/configuration edit, deployment, or production mutation.
Source handoff: `.plan/v13-plan-review-temp-9212/v13-plan-review-temp-9212-review_turn2_cdpa-idem-8380d632dbdcb5d652a5a95b.md`

## Decision

Route to REVIEW. The independent review identified six plan-level acceptance blockers (B1-B6). This report makes those blockers normative and testable as a plan delta. It does not claim repository or runtime verification; the implementation checkout remains outside this review task.

The P0 wrong-device correctness candidate is separated from attribution/UI, noise/skills, and Code Mode. Code Mode remains OFF unless its isolation and delegated-authorization prerequisites are independently proven. Skill creation/evolution is evidence-driven and may validly result in no change.

## B1 — Immutable request authority and target binding

### Revised invariant

Every inbound tool request must produce exactly one immutable request envelope at authenticated ingress before any asynchronous dispatch. The envelope contains, at minimum:

- authenticated principal/account identity from the trusted transport/session;
- request/session correlation ID;
- logical operation ID when the client/protocol supplies a trusted one, otherwise a server-generated correlation identity that is not treated as durable dedup proof;
- explicitly requested device ID, if any;
- path hint or other target-selection inputs, if supported;
- resolved device ID;
- authorization decision and authorization scope used for that resolution;
- connection generation/epoch pinned for the selected device;
- side-effect classification;
- request creation time/deadline and cancellation identity.

Target resolution occurs once at ingress. Explicit device ID has precedence over hints and must be authorized. If no unique authorized target can be resolved, the request fails before dispatch. Downstream broker, callbacks, delayed completions, UI observation, retry handling, and Code Mode nested calls must consume the pinned envelope and must not re-resolve target or authority from mutable selected-device state, current session defaults, UI state, or later path-hint evaluation.

Reconnect generation mismatch, stale epoch, ownership mismatch, or missing target fails closed. No silent fallback to another device is allowed.

### Deterministic verification

Use barriers rather than timing-only races:

1. Two accounts, two devices, and multiple sessions.
2. Start overlapping identical calls with different pinned targets.
3. Pause both after ingress resolution and before broker dispatch.
4. Mutate session-selected device/default target and reconnect one device.
5. Release dispatch in reversed order.
6. Assert fixture writes occurred only on the pinned authorized target and that unrelated sentinels are unchanged.
7. Deliver completions in reversed/delayed order and assert correlation remains with the original envelope.
8. Repeat for explicit target, ambiguous path hint, offline target, ownership mismatch, stale epoch, cancellation, and timeout.

PASS requires zero observed target substitution or cross-account effect in the deterministic matrix. Any unsupported or untested protocol/client row remains OPEN.

Release slice gated: P0 correctness.

## B2 — Side-effect retry, duplicate, and UNKNOWN_EFFECT semantics

### Revised invariant

"At most once by us" is not used as a global exactly-once claim.

For each side-effecting logical operation, the control plane must track a bounded state machine:

- RECEIVED: request accepted, not dispatched;
- NOT_DISPATCHED: dispatch definitely did not occur; retry may be declared safe;
- DISPATCHED: exactly one broker dispatch was issued for this accepted operation identity;
- CONFIRMED: completion is correlated to the pinned operation/target/generation;
- UNKNOWN_EFFECT: dispatch may have occurred but final effect cannot be proven;
- REJECTED: authorization/target/protocol validation failed before dispatch.

A transport/client retry is considered the same operation only when a trusted operation identity is available and validated within the same authorization/target scope. Same trusted identity with conflicting principal, target, payload identity, or scope is rejected. A new identity is a new operation and is not silently deduplicated.

If durable cross-restart deduplication is not implemented and evidenced, the contract must say so explicitly. In that case the guarantee is limited to one dispatch per accepted in-memory operation instance/generation; a retry after ambiguous result loss returns UNKNOWN_EFFECT or requires a caller decision and is never automatically replayed as a write.

### Deterministic verification

Cover both response-loss boundaries:

1. Failure before broker dispatch => NOT_DISPATCHED; retry-safe.
2. Failure after broker dispatch but before result receipt => UNKNOWN_EFFECT; no automatic replay.
3. Result received but response to caller lost => same trusted operation identity returns/reconstructs the prior outcome only if the bounded dedup store proves it; otherwise UNKNOWN_EFFECT, not a second write.
4. Duplicate same-key/same-scope requests => one fixture write maximum where dedup is supported.
5. Same key with changed target/principal/payload identity => reject.
6. Expired/unknown key => behavior explicitly matches documented retention semantics.

Assertions must count actual fixture writes per device, not only logs.

PASS requires the implementation contract and tests to distinguish retry-safe from ambiguous-effect cases without claiming global exactly-once semantics.

Release slice gated: P0 correctness.

## B3 — Exact supported protocol matrix

### Revised invariant

Year labels such as "2025 stateful" and "2026 stateless" are insufficient release criteria. Before implementation/release gating, Phase 0 must enumerate exact protocol/version identifiers actually supported by the current product and clients. Each row records:

- negotiated MCP/protocol version;
- initialization sequence;
- HTTP method(s);
- session-ID requirements and lifetime;
- SSE/stream behavior;
- reconnect/resume behavior;
- client retry behavior relevant to side effects;
- supported client/harness;
- stateful/stateless semantics actually observed;
- required vs optional release coverage.

No protocol row may be marked PASS merely because another row from the same calendar year passed.

### Verification

Every release-gated test artifact records the negotiated protocol version and client/harness. Required rows must execute the B1/B2 target and response-loss cases. Optional/unavailable rows remain OPEN or explicitly deferred with reason; they are not silently generalized from a nearby version.

Release slice gated: P0 correctness for the exact required rows; later feature slices inherit the same matrix where applicable.

## B4 — Code Mode delegated authorization

### Revised invariant

Code Mode has no independent ambient authority. The sandbox never receives raw account credentials, refresh tokens, device secrets, or a generic host callback capable of bypassing policy.

Nested tool calls are mediated by a trusted host broker that carries the original authenticated principal and a bounded delegation context. For every nested call the broker must re-run authorization against:

- the original principal;
- the requested tool/action;
- the pinned device/target scope;
- side-effect/approval policy;
- delegation lifetime and call budget;
- audience-correct downstream credentials held only by the trusted broker.

Code Mode cannot widen device scope, principal scope, approval scope, tool set, network audience, or credential audience beyond what the originating request is authorized to use. Client-reported agent/model identifiers are metadata only and never authorization principals.

Delegation tokens/handles, if used, must be unforgeable, bounded in lifetime/scope, replay-resistant for the intended use, and useless outside the trusted broker.

### Verification

Required negative tests:

- unauthorized nested call produces zero side effects;
- sandbox attempts to alter target/principal metadata are ignored/rejected;
- replay/forged delegation handle is rejected;
- nested call after cancellation/deadline is rejected;
- reconnect does not silently widen/re-resolve device authority;
- direct-mode and Code Mode authorize equivalent calls under the same policy.

Code Mode remains OFF until this model is implemented and independently reviewed.

Release slice gated: Code Mode only. It does not block the P0 correctness hotfix.

## B5 — Code Mode isolation threat model and pass/fail boundary

### Revised invariant

Threat model: user/model-supplied Code Mode program is arbitrary hostile code. It may attempt filesystem reads/writes, environment/credential access, process creation, native/import escape, network access, IPC abuse, host-object/prototype abuse, resource exhaustion, output flooding, cancellation resistance, and unauthorized nested tool calls.

The trusted computing base must be named before implementation. Node `vm`, unrestricted worker threads, or unrestricted host callbacks alone are not accepted as a security boundary.

The deployable isolation candidate must enforce measurable invariants:

- no host filesystem access except explicitly mounted/virtualized inputs;
- no ambient environment or credential access;
- no arbitrary outbound network;
- no arbitrary process/spawn/native module/import escape;
- no direct IPC to privileged host services;
- typed broker RPC is the only path to authorized Device tools;
- CPU, wall time, memory, process/thread count, nested-call count, and output are bounded;
- cancellation tears down the isolated execution and prevents later nested calls;
- secrets never appear in sandbox-visible error/output/telemetry;
- isolation failure is fail-closed.

### Verification

Run malicious escape cases for each invariant plus infinite loop, allocation pressure, output flood, cancellation, nested-call abuse, and reconnect. Obtain independent security review of the exact isolation candidate and exact boundary configuration.

If no candidate meets these invariants in the target deployment environment, Code Mode remains OFF and is recorded as blocked by a missing isolation prerequisite rather than replaced with a weaker pseudo-sandbox.

Release slice gated: Code Mode only.

## B6 — Independent P0 release slice and dependency order

### Revised release slicing

The broad v13 work is split into independently reviewable candidates:

### Slice A — P0 wrong-device correctness

Contains only changes required for immutable authority/target binding, correlation, stale-generation rejection, and side-effect retry/UNKNOWN_EFFECT semantics, plus the minimum observability needed to prove them.

Required gates:

- B1 deterministic target/race matrix passes on all required protocol rows;
- B2 response-loss/retry matrix passes with actual per-device write counts;
- zero cross-account effects in the tested matrix;
- explicit target never silently falls back;
- stale/reconnect completions cannot be attributed to a new generation;
- no ambiguous side-effect is auto-replayed;
- compatibility tests for supported existing direct clients pass or an explicit migration is documented;
- exact candidate bytes/hash are independently verified;
- soak/fault evidence, where required by existing P07/Spec 009 gates, is run on the exact Slice A candidate bytes;
- remaining untested required rows stay OPEN.

Slice A may be reviewed/released independently when its own gates pass. It must not wait for noise optimization, skill evolution, UI agent labeling, or Code Mode.

### Slice B — attribution/UI

Adds requested device, confirmed execution device only when evidence exists, call ID, elapsed/state, and agent/client labels with explicit provenance. Unknown remains unknown. Client-supplied identifiers are labeled as client-reported and are never treated as authenticated identity.

Tests include parallel calls, missing/stale events, account isolation, XSS, and desktop/mobile rendering.

### Slice C — noise and lazy skills

Noise changes are evidence-driven and compatibility-preserving. Full machine-readable contracts remain available to existing clients; projection/filter/paging/default changes require baseline evidence and explicit compatibility decision.

Skill discovery remains compact and bounded; full skill content loads only after selection. Creation/evolution requires evidence of a recurring/useful gap, scope/ownership, duplicate/semantic-overlap checks, provenance/version, validation, and rollback.

Critically, the acceptance criterion is not "must create or evolve one skill." A valid outcome is NO_CHANGE when evidence does not justify a new/revised skill. Positive demonstration is required only when a real encountered issue justifies a change. Negative cases must prove the system does not create or auto-load unnecessary skills.

### Slice D — Code Mode

Requires B4 and B5 before enablement. Code Mode is OFF by default until authorization delegation, isolation, malicious-code tests, resource limits, cancellation, and independent security review pass. Direct mode remains supported.

## Additional plan-quality corrections retained from turn 1

1. Agent attribution uses a trust model: authenticated principal, server correlation, device execution evidence, and client-reported agent/model labels are separate fields. No UI field may imply stronger identity than its source proves.
2. Noise budgets are selected from measured task success, model-visible content where observable, wire bytes, latency, and compatibility. No universal bytes/4 token claim and no invented reduction target.
3. Skill evolution is not a self-modifying loop. Untrusted web/tool output cannot promote itself into persistent instructions without the defined validation/ownership path.
4. Office/XLSX work stays outside this plan except for ownership/compatibility review; it is not pulled into P0.
5. Tests prefer deterministic barriers, explicit state transitions, actual fixture side effects, and exact protocol rows over timing-dependent assertions and log-only success criteria.

## Non-goals

- No code or configuration changes in this PLAN turn.
- No source-plan edit in this PLAN turn; this report is the reviewable delta/handoff.
- No deployment, release, push, dependency upgrade, or production mutation.
- No claim that G8 implementation files or runtime behavior were verified.
- No requirement to complete Code Mode/noise/skills before a correct P0 candidate can be independently reviewed.

## Acceptance matrix for REVIEW

| ID | Acceptance condition | Status from this PLAN report |
| --- | --- | --- |
| B1 | Immutable ingress envelope; one-time target/auth resolution; no downstream mutable re-resolution; deterministic race tests | DISPOSITION PROVIDED — REVIEW must judge adequacy |
| B2 | Explicit side-effect state machine; trusted duplicate semantics; no replay after UNKNOWN_EFFECT; write-count tests | DISPOSITION PROVIDED — REVIEW must judge adequacy |
| B3 | Exact supported protocol-version rows replace year buckets before release gating; negotiated version recorded per test | DISPOSITION PROVIDED — exact rows remain evidence work, not invented here |
| B4 | Original-principal brokered delegation; no raw credentials; target non-widening; per-call authorization | DISPOSITION PROVIDED — Code Mode remains OFF |
| B5 | Explicit hostile-code threat model and measurable isolation invariants; independent security review | DISPOSITION PROVIDED — Code Mode remains OFF |
| B6 | P0 Slice A independently releasable; B/C/D non-blocking; exact-candidate verification | DISPOSITION PROVIDED — REVIEW must judge adequacy |

## Evidence and limitations

- REVIEW turn 2 explicitly reported that the original source draft remained unchanged and that B1-B6 were OPEN because no PLAN delta existed.
- This report supplies that missing PLAN delta only.
- It relies on the already-completed REVIEW findings and workflow evidence. It does not add repository/runtime verification.
- The exact supported MCP protocol-version rows are intentionally not fabricated; Phase 0 must measure and enumerate them before a release claim.

## Handoff to REVIEW

REVIEW should compare only this delta against the six B1-B6 criteria from its turn-2 report.

Exact REVIEW action:

1. Verify each B1-B6 criterion now has a normative invariant, deterministic verification, and release-slice disposition.
2. Reject any wording that still permits target/authority re-resolution after ingress or automatic replay after UNKNOWN_EFFECT.
3. Confirm Code Mode authorization cannot exceed the originating principal/target scope and remains OFF without a proven isolation candidate.
4. Confirm P0 Slice A is independently reviewable and not blocked by attribution/UI, noise/skills, or Code Mode.
5. Confirm skill evolution accepts evidence-backed NO_CHANGE and therefore does not force artificial skill creation.
6. Keep any unverified exact protocol/platform/client row OPEN rather than inferring PASS.

If REVIEW accepts the plan-level corrections, it may route the appropriate implementation scope onward under the existing RouteContract. If any B1-B6 item remains ambiguous, return the exact failed criterion and required wording/test correction to PLAN; do not route to DEV on that unresolved criterion.

CDPA-RESULT 4ced3f2002465a103bb4302c: {"route":"REVIEW","handoff":".plan/v13-plan-review-temp-9212/v13-plan-review-temp-9212-plan_turn2_cdpa-idem-8380d632dbdcb5d652a5a95b.md"}