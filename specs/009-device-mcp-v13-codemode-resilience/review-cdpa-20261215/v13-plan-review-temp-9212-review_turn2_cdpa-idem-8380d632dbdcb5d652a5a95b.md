# REVIEW — MCP Device v13 plan recovery review, turn 2

Date: 2026-12-15 JST  
Role: independent REVIEW  
Decision: **PLAN** — do not hand this execution contract to DEV yet. Turn 1's required plan corrections were never materialized into a reviewable artifact, so the acceptance blockers remain open.

## Delta evidence

This turn is a recovery/delta review, not a repetition of the original review.

- The authoritative review draft remains `.plan/v13-plan-review-input/V13-PLAN-20261215.md`, SHA-256 `97d4af125cd9dc486d7da5aa279a69c90926f316b44d8ef4d2bb59f7010fd839`, mtime `2026-12-15 11:20:37 +0000`. Its relevant Phase 1/4/5 language is still the same language reviewed in turn 1.
- Turn 1 REVIEW report is present at `.plan/v13-plan-review-temp-9212/v13-plan-review-temp-9212-review_turn1_cdpa-idem-8380d632dbdcb5d652a5a95b.md`, SHA-256 `57ad9352a247d2113ab8d42b2a8c49538d8aa9ac79d65281e5e7666919edcf93`.
- The expected PLAN report `.plan/v13-plan-review-temp-9212/v13-plan-review-temp-9212-plan_turn1_cdpa-idem-8380d632dbdcb5d652a5a95b.md` does not exist.
- Workflow evidence records PLAN hop 2 routing to REVIEW with `validation_error: report file is missing`. Hops 3 and 4 were report-only repair attempts with the same missing-report validation failure; hop 5 exhausted repair and was abandoned on manual role restart. The recorded assistant response in each attempt was only the route JSON, not a plan delta.
- No implementation checkout was inspected or executed in this turn, consistent with the task boundary. No code, configuration, plan source, deployment, or production state was modified.

## Acceptance status

Turn 1 required PLAN to make B1-B6 normative and testable before DEV handoff. Because there is no revised plan artifact and the source draft is unchanged, all six required criteria remain **OPEN**:

| Criterion | Current evidence | Required PLAN correction |
| --- | --- | --- |
| B1 immutable request authority | Phase 1 lines 21-25 still say “bind target and ownership per request” but do not define one immutable ingress envelope consumed by all async layers. | Define the immutable request/authorization/target envelope, exact target-resolution precedence, authorization source, pinned connection generation/epoch, and a rule forbidding downstream re-resolution from mutable session/client state. Add deterministic barrier/race tests. |
| B2 retry/dedup semantics | Line 22 still says “dispatched at most once by us” and `UNKNOWN_EFFECT`, but has no logical operation identity or trusted duplicate rule for client/gateway retry after result loss. | Define logical operation identity and trust source, same-key vs new-key behavior, bounded dedup/rejection point, and the weaker contract if durable dedup is unavailable. Add pre/post-dispatch response-loss tests that assert actual fixture write counts. |
| B3 exact protocol matrix | Lines 23 and 49 still use year buckets (“2025 stateful”, “2026 stateless”, “2025/2026 paths”). | Replace year buckets with exact supported protocol-version rows and version-specific initialization, HTTP method, session-ID, SSE, reconnect/retry behavior, plus required client/harness coverage. Each release-gated test must record negotiated version. |
| B4 Code Mode delegation | Lines 42-44 still say reuse authorization/per-call auth without defining nested-call authority or credential handling. | Define original-principal delegation through a trusted host broker, no raw credentials in sandbox, exact per-nested-call authorization, bounded approval/capability semantics, target non-widening, audience-correct downstream credentials, and replay resistance. |
| B5 isolation threat model | Line 43 still requires a “deployable isolation boundary” but does not state the attacker model, trusted computing base, or measurable isolation invariants. | State arbitrary-code attacker capabilities and pass/fail invariants for filesystem/network/process/import/native/IPC/host-object denial, typed RPC-only capabilities, CPU/wall/memory/process/output/nested-call bounds, cancellation cleanup, and credential non-exposure. Keep Code Mode OFF unless a concrete candidate passes independent security review. |
| B6 P0 release slice | Lines 10, 46-54 still make the broad v13 program and final-bytes verification read as one release path, despite saying P0 is prioritized. | Split the plan into independently releasable candidates: P0 correctness; attribution/UI; noise/skills; Code Mode. State exact gates for the P0 candidate and mark later slices non-blocking for that hotfix. Run soak/evidence on the exact bytes of the candidate actually proposed for release. |

The important turn-1 issues I1-I5 remain applicable as plan-quality corrections, but they are not the reason for this route. The blocking reason is narrower: the required B1-B6 delta does not exist.

## Exact PLAN action

PLAN must now produce a **reviewable plan delta/report**, without editing code or deployment state and without broadening scope. The report should contain replacement normative text or a precise patch-equivalent for the affected sections and an acceptance matrix mapping each of B1-B6 to:

1. the exact revised invariant/contract;
2. the exact deterministic verification;
3. the release slice it gates;
4. required vs optional platform/client rows;
5. the condition under which the item is PASS, OPEN, or explicitly deferred.

For B3, named protocol rows must replace year labels. For B6, the P0 correctness candidate must be independently shippable and must not wait on speculative Code Mode or skill evolution.

## Verification for the next handoff

Before routing back to REVIEW, verify all of the following:

- the PLAN report exists at the route-required path and is non-empty;
- it contains explicit dispositions for B1, B2, B3, B4, B5, and B6;
- no criterion is satisfied only by referring back to the unchanged original wording;
- the P0 candidate has exact standalone gates and later feature slices are explicitly non-blocking;
- no code/configuration/source-plan edit or deployment claim is presented as review evidence;
- the handoff names the PLAN report path so REVIEW can compare only the delta against turn 1.

Do not route to DEV until this plan-level acceptance matrix is present. No external/manual prerequisite is needed, so PAUSE is not appropriate.

CDPA-RESULT 446dc17eeaec1a4b741390b4: {"route":"PLAN","handoff":".plan/v13-plan-review-temp-9212/v13-plan-review-temp-9212-review_turn2_cdpa-idem-8380d632dbdcb5d652a5a95b.md"}
