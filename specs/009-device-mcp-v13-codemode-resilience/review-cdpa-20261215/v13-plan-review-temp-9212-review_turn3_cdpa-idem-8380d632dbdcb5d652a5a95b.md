# REVIEW — MCP Device v13 plan delta review, turn 3

Date: 2026-12-15 JST  
Role: independent REVIEW  
Decision: **PLAN** — five of six prior blockers are adequately closed at plan level; B3 remains an acceptance blocker because the revision still does not contain the exact named protocol rows that the prior review required before DEV handoff.

## Evidence reviewed

- Handoff reviewed: `.plan/v13-plan-review-temp-9212/v13-plan-review-temp-9212-plan_turn2_cdpa-idem-8380d632dbdcb5d652a5a95b.md`.
- The handoff exists and is non-empty. SHA-256: `3173267701788fb6304d6c7e03273992dad1226a81b15eb43ed5d25ad00df8d1`.
- Prior acceptance contract reviewed from REVIEW turn 2: `.plan/v13-plan-review-temp-9212/v13-plan-review-temp-9212-review_turn2_cdpa-idem-8380d632dbdcb5d652a5a95b.md`.
- This is plan-level review only. No implementation checkout/runtime verification, deployment, or production claim is made.

## Delta verdict

| ID | Verdict | Evidence / reason |
| --- | --- | --- |
| B1 immutable authority/target envelope | **PASS at plan level** | The PLAN report now requires one immutable ingress envelope, one-time authorized target resolution, pinned generation/epoch, fail-closed stale/offline/ownership behavior, no downstream mutable re-resolution, and deterministic barrier-based cross-account/cross-target tests. |
| B2 retry/dedup/UNKNOWN_EFFECT | **PASS at plan level** | The PLAN report now defines explicit effect states, same-vs-new operation behavior, conflicting-key rejection, response-loss boundaries, no automatic replay after ambiguous dispatch, and actual fixture-write-count assertions. It explicitly limits the guarantee if durable cross-restart dedup is unavailable. |
| B3 exact protocol matrix | **OPEN — acceptance blocker** | The PLAN report correctly says year labels are insufficient, but it still defers the actual protocol rows: line 92 says Phase 0 “must enumerate exact protocol/version identifiers,” line 241 says “exact rows remain evidence work,” and line 251 says they are “intentionally not fabricated.” REVIEW turn 2 explicitly required that **named protocol rows replace year labels before DEV handoff**. A requirement to discover the rows later is not the same as the required matrix. |
| B4 Code Mode delegated authorization | **PASS at plan level** | The revision makes the original principal authoritative, keeps credentials outside the sandbox, re-authorizes every nested call through a trusted broker, forbids scope/target widening, requires bounded replay-resistant delegation handles, and keeps Code Mode OFF pending proof. |
| B5 isolation threat model | **PASS at plan level** | The hostile-code attacker model, deny-by-default resource/host access invariants, resource bounds, cancellation behavior, secret non-exposure, fail-closed behavior, and independent security review gate are explicit. |
| B6 independent P0 slice | **PASS at plan level** | Slice A is now independently releasable with explicit correctness gates and exact-candidate evidence; attribution/UI, noise/skills, and Code Mode are separately sliced and explicitly non-blocking for the P0 hotfix. The forced skill-creation criterion was also corrected to allow evidence-backed NO_CHANGE. |

## Failed criterion B3

The prior acceptance criterion was not merely “require exact rows eventually.” It required the revised execution contract itself to replace calendar-year buckets with named protocol/version rows and their wire behaviors.

The current handoff still leaves DEV to discover what the release matrix is while implementing the same P0 work that is supposed to be gated by that matrix. That preserves an avoidable ambiguity: DEV cannot know which protocol rows are mandatory for Slice A acceptance until after implementation starts, and REVIEW cannot tell whether a skipped row is unsupported, optional, or a release blocker.

## Required PLAN correction

Make one narrow B3 correction; do not reopen B1/B2/B4/B5/B6.

Add an explicit protocol support matrix to the plan/report. For every protocol version supported or claimed by the current product, name the exact version identifier and record:

- support status and evidence source;
- initialization/version negotiation behavior;
- allowed HTTP methods;
- session-ID behavior/lifetime;
- POST response streaming/SSE behavior and any GET stream behavior;
- reconnect/resume and retry semantics relevant to side effects;
- client/harness coverage;
- whether the row is **required for Slice A**, optional, unsupported, or currently OPEN.

Do not invent support. Use authoritative local product/spec/harness evidence. If a version's support status cannot yet be established, name the exact candidate row only when there is evidence for that candidate and mark it **OPEN — support status unresolved**; do not collapse it back to “2025” or “2026.” If the product evidence shows different exact versions than the examples discussed in REVIEW turn 1, use the product evidence.

The matrix must exist before DEV receives Slice A as an implementation contract. Any required row without evidence remains OPEN and blocks a release claim, but discovery of the required rows themselves must no longer be deferred to implementation.

## Verification for next REVIEW handoff

PLAN should return only after:

1. the revised PLAN report is non-empty and contains the named exact protocol/version matrix;
2. each row has required/optional/unsupported/OPEN status and a stated evidence source;
3. each required Slice A row specifies the wire/session/retry behavior that B1/B2 tests must exercise;
4. no calendar-year bucket is used as a substitute for an exact version row;
5. B1/B2/B4/B5/B6 remain unchanged except for cross-references needed to the matrix.

No external/manual approval is required, so PAUSE is not appropriate. DEV handoff is premature only because B3 remains unresolved.

CDPA-RESULT 6fe41696698c6556c3e6bea6: {"route":"PLAN","handoff":".plan/v13-plan-review-temp-9212/v13-plan-review-temp-9212-review_turn3_cdpa-idem-8380d632dbdcb5d652a5a95b.md"}
