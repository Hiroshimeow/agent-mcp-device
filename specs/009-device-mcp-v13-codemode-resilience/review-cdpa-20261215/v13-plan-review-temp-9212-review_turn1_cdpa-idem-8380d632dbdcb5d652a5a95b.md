# REVIEW — MCP Device v13 execution plan, turn 1

Date: 2026-12-15 JST  
Role: independent REVIEW  
Decision: **PLAN** — the draft is not yet precise enough to hand to DEV as the execution contract. The P0 direction is good, but several security/correctness invariants remain implicit and therefore untestable.

## Evidence boundary

- I reviewed the complete plan supplied in the task and the REVIEW/RouteContract instructions.
- I verified the review workspace at `/opt/cdpa` on the explicitly selected `docker` device and verified the task record under `.plan/v13-plan-review-temp-9212/...`.
- I did **not** inspect or execute the G8 implementation checkout and make **no code, diff, build, or test-pass claim** about it.
- A read-only device-selection probe using only `path_hint="/opt/cdpa"` returned `DEVICE_SELECTION_AMBIGUOUS` because multiple owned online POSIX devices matched. I then selected the review device explicitly. This is review-environment evidence only, not implementation proof, but it reinforces the plan's requirement that ambiguous target resolution must fail closed.
- Relevant Skill guidance was loaded. Its progressive-loading model is consistent with the plan's discovery/load split: compact metadata first, full `SKILL.md` only after selection, supporting resources only when needed.
- Current official MCP specification was checked for protocol assumptions:
  - `2025-11-25` Streamable HTTP supports POST and GET and may use protocol session IDs.
  - `2026-07-28` changes Streamable HTTP to POST-only request traffic and removes protocol-level sessions.
  - `2026-07-28` authorization requires audience/resource binding and forbids token passthrough.
  Sources: official `modelcontextprotocol/modelcontextprotocol` specification paths `docs/specification/2025-11-25/basic/transports.mdx`, `docs/specification/2026-07-28/basic/transports/streamable-http.mdx`, and `docs/specification/2026-07-28/basic/authorization/security-considerations.mdx`.

## Blocking defects

### B1 — P0 target binding is described, but the authoritative request context is not defined

**Plan references:** Objectives 4; Phase 1 bullets 1–3; Phase 1 exit gate.

The draft says to “bind target and ownership per request” and that an explicit device ID takes precedence, but it does not define the single immutable authority object that every asynchronous layer must consume. Without that, a downstream broker/callback can still re-read mutable session state, a “selected device”, a path hint, or reconnect state after the request began. That is exactly the class of race the P0 is supposed to eliminate.

“Explicit device ID takes precedence” is also too weak as an authorization rule. A caller-supplied device ID is a selector, not proof of ownership. Path hints and client-reported metadata likewise cannot become authorization facts.

**Required correction**

Add a normative Phase 1 invariant: at authenticated ingress, resolve exactly once into an immutable request envelope containing at least `call_id`, authenticated principal/account, authenticated/registered client identity when available, session/request identity as applicable, authorized target device ID, target connection generation/epoch, negotiated protocol version, operation/effect class, and approval/authorization decision provenance. All downstream broker, gateway, device execution, result, telemetry, and UI paths must use that envelope and must not re-resolve target or principal from mutable global/session/client state.

Define target resolution order explicitly:
1. authenticate principal;
2. validate a caller-supplied device ID against that principal;
3. otherwise apply only a documented compatibility rule that resolves to exactly one authorized device;
4. ambiguous/missing/offline/ownership-mismatched targets fail before dispatch;
5. path hints may narrow discovery but never grant authority.

If legacy targetless calls are retained, specify the exact safe rule (for example, only when exactly one authorized device is eligible). Do not allow a session “selected device” race to choose a write target after request admission.

**Verification required**

Use deterministic barriers to pause after ingress resolution, mutate session selection/reconnect state, then resume the same request. Assert the mutation occurs only on the pinned device/generation. Assert all other device fixture state, including a sentinel, remains unchanged. Repeat across two accounts and overlapping calls.

### B2 — “at most once by us” is not closed under client retry, reconnect, or lost response

**Plan references:** Phase 1 bullet 2; Phase 1 bullet 3; Phase 5 transport fault matrix.

The draft correctly says ambiguous writes return `UNKNOWN_EFFECT` and are not auto-replayed, and correctly avoids claiming globally exactly-once effects. But it does not define what happens when the **client** reissues the same logical request after a lost response, when a gateway retries a request, or when a reconnect causes the same logical operation to re-enter with a new transport request ID.

Without a logical operation identity and deduplication/rejection rule at the actual dispatch boundary, “we do not auto-replay” does not establish “dispatched at most once by us.”

**Required correction**

Define a logical operation key and its trust source. Prefer a server-issued or server-validated operation ID bound to principal + target + operation, with bounded deduplication state at the closest trusted pre-dispatch boundary. Distinguish:
- transport retransmission of the same logical operation;
- user/model intentionally issuing a new operation;
- not-dispatched/retry-safe failure;
- dispatched/result-lost `UNKNOWN_EFFECT`.

If durable deduplication cannot be guaranteed, say so explicitly and make the contract “no internal automatic replay; repeated external requests are new effects unless they reuse an accepted operation key.” Do not imply stronger semantics.

**Verification required**

Fault-inject response loss immediately before/after device dispatch, duplicate the same logical operation through reconnect, and retry with both same and new operation IDs. Assert the documented number of fixture writes, not only response codes/logs.

### B3 — The protocol matrix is too vague to be an acceptance gate

**Plan references:** Phase 1 bullet 3 (“2025 stateful POST/GET-SSE … and 2026 stateless paths”); Phase 5 bullets 1–2.

There are multiple 2025 MCP revisions, and the current 2026 transport change is specifically version `2026-07-28`. “2025 stateful” and “2026 stateless” are not precise protocol identifiers. In particular, `2026-07-28` removes the GET stream and protocol-level sessions, but POST responses may still be SSE streams. Treating “2026” as simply “stateless” risks testing the wrong transport semantics.

**Required correction**

Replace year labels with an explicit supported-version matrix. For each negotiated version, list:
- exact protocol version;
- initialization/version-negotiation behavior;
- POST/GET/DELETE behavior;
- protocol session-ID behavior;
- request/response SSE behavior;
- reconnect/retry semantics;
- client/harnesses that actually exercise that version.

Example only if supported by product truth: `2025-11-25` legacy Streamable HTTP with optional session IDs and GET stream; `2026-07-28` POST-only/sessionless protocol behavior. Include `2025-03-26`, `2025-06-18`, or deprecated `2024-11-05` only if they are truly supported.

**Verification required**

Every release-gated transport test must record the negotiated version and assert version-specific wire behavior. “Untested protocol/platform remains OPEN” should refer to named rows, not year buckets.

### B4 — Code Mode has no explicit delegation/authorization contract for nested calls

**Plan references:** Objectives 1; Phase 4 bullets 1 and 3.

“Reuse existing authorization/approval” and “per-call auth” are directionally correct but insufficient. The plan does not say whether approval of the outer `code` invocation grants authority for all nested tools, which identity is the actor for each nested call, whether scopes can widen during execution, or what authorization material is visible inside the sandbox.

This is a confused-deputy risk. Current MCP authorization guidance also requires audience/resource binding and forbids token passthrough; a Code Mode runner must not become a generic credential-forwarding deputy.

**Required correction**

Add a normative Code Mode delegation model:
- the sandbox receives **no raw MCP/OAuth/device credentials** and no ambient host secrets;
- it receives only typed capability/proxy objects for the allowed tool surface;
- every nested call crosses a trusted host broker outside the sandbox;
- that broker re-authorizes the **original authenticated principal** against the exact tool, effect class, target, arguments/scope, and current authorization policy;
- target pinning from the request envelope cannot be widened by sandbox code;
- an outer approval is either explicitly a bounded capability grant or it is not authority for nested writes; define this, do not leave it implicit;
- any step-up/approval is bounded, auditable, non-forgeable, expires, and cannot be replayed for a different principal/target/tool;
- downstream API access uses separate audience-correct credentials; no token passthrough.

**Verification required**

After an authorized read, malicious code must fail to perform an unauthorized write; after authorization for device A, code must fail to call device B; sandbox code must fail to read/print credentials; replayed capability material must fail outside its bound call/principal/target/scope.

### B5 — “deployable isolation boundary” needs a threat model and measurable pass/fail criteria

**Plan references:** Phase 4 bullet 2; Phase 4 bullet 3.

The plan correctly rejects Node `vm`, unrestricted workers, and host callbacks as security boundaries and keeps Code Mode OFF. However, “prove a deployable isolation boundary” is not a testable requirement until the attacker model and trusted computing base are stated.

**Required correction**

Before implementation, define the minimum threat model:
- attacker controls arbitrary Code Mode source;
- attacker may attempt filesystem/env/process/network access, dynamic import/module loading, native/addon access, IPC abuse, proxy-object abuse, CPU/memory/output exhaustion, cancellation races, and nested-call privilege escalation;
- host broker and authorization service are trusted; sandbox code is not.

Define pass/fail invariants, independent of a particular technology:
- default-deny filesystem, network, process creation, imports/native modules, and host object access;
- only explicitly exposed typed RPC capabilities cross the boundary;
- CPU, wall time, memory, process/thread count, output, nested-call count/concurrency are bounded;
- cancellation tears down the isolated execution and cannot leave orphan privileged work;
- sandbox compromise cannot expose credentials or bypass the host authorization broker.

Code Mode must remain OFF until a concrete candidate passes this matrix and independent security review. If no candidate meets it, the correct result is “prerequisite unavailable,” not a weaker sandbox.

### B6 — The plan couples a P0 hotfix to a very large feature/release program

**Plan references:** Objectives and priority; Phase 0; Phases 2–4; Phase 5; Execution and review handoff.

The draft says wrong-device is P0 and should be prioritized, but the overall release path mixes P0 remediation with noise work, skill evolution, Code Mode research, UI attribution, upstream archaeology, Office ownership review, SBOM/license checks, a broad protocol fault matrix, and a 12-hour final-bytes soak. Some are valid v13 gates, but they should not force the urgent P0 correction to share one constantly changing “final bytes” candidate.

This is both overengineering risk and an evidence-validity problem: every non-P0 change after a P0 soak invalidates the “final bytes” proof.

**Required correction**

Split the execution contract into independently releasable slices:
1. **P0 correctness candidate:** target/auth envelope, replay semantics, deterministic cross-device/cross-account tests, minimal telemetry needed to prove behavior, required supported protocol rows.
2. **Attribution/UI candidate:** provenance display only after the underlying event model is authoritative.
3. **Noise/skills candidate:** compatibility-preserving output/catalog work with separate measurements.
4. **Code Mode candidate:** research/implementation behind OFF-by-default gating until isolation + delegation proof exists.

Run the 12-hour soak on the exact bytes of whichever candidate is actually proposed for release. Do not make the P0 fix wait for speculative Code Mode or skill-evolution implementation. Conversely, do not reuse P0 soak evidence after later feature changes.

**Verification required**

The revised plan must identify which slice can ship independently, its exact gates, and which later phases are explicitly non-blocking for that P0 candidate.

## Important non-blocking issues

### I1 — Agent attribution needs an explicit provenance taxonomy

**Plan references:** Phase 1 UI bullet; Objectives 4.

“Verifiable source” is undefined. Correlation proves that events belong to a call; it does not prove an agent identity. Define distinct fields/labels for:
- authenticated user/principal;
- authenticated or registered MCP client identity, when cryptographically/authorization-system verified;
- host-signed agent identity, only if such a mechanism actually exists;
- client-reported `clientInfo` / display label;
- unknown.

Never display a client-reported label as an authenticated “agent.” Add spoof tests for `clientInfo.name`, duplicated/reused call IDs, stale events, and cross-session injection. “Unknown stays unknown” is correct and should remain the default.

### I2 — The Phase 3 positive creation test conflicts with “no overskill”

**Plan references:** Phase 3 bullets 2–4.

The plan says skill creation/evolution must be evidence-backed and avoid overskill, but then requires that “a real encountered issue leads to one useful created or revised skill.” That turns creation into a test obligation and can manufacture a skill where none is warranted.

**Correction**

Make the positive case conditional: if a real repeated/reusable failure meets the documented threshold and the caller has write authority for that scope, create/update one skill and verify fresh-context lazy discovery. Otherwise, a valid Phase 3 result is a negative proof that no skill was created because the threshold was not met.

Also define creation scopes (session/project/user), authorized write roots, realpath/symlink checks, optimistic version/CAS behavior for evolution, atomic update + rollback, and whether a newly created skill is merely drafted, installed, enabled, or auto-discoverable. Default should not silently widen activation.

### I3 — Noise control must not rely on arbitrary transport truncation of structured results

**Plan references:** Phase 2 bullets 1–2.

Producer-level paging/projection is appropriate. A generic transport hard limit that slices a JSON/tool result can create malformed data, false success, or unusable continuation state.

**Correction**

For structured results, producers must emit valid bounded pages with explicit `has_more`/cursor metadata. The transport may enforce a hard ceiling by rejecting/returning a typed oversize error, but should not byte-truncate a machine-readable result. Bind continuation state to principal, target, query/filter/sort, catalog/result version, expiry, and authorization scope.

Keep schema/tool-discovery cost separate from tool-result cost in measurements. The current review environment itself reports a `utf8_bytes_div_4_estimate` token estimate, which supports the plan's statement that bytes/4 is not a real token count.

### I4 — Harness availability and release requirements need required/optional labels

**Plan references:** Phase 0 bullet 2; Phase 1 bullet 3; Phase 5 bullet 1.

Phrases such as “where available” and “where feasible” are reasonable for exploration but weak as release criteria. Define which clients/platforms are required because they are supported, which are best-effort observability, and who can waive an unavailable row. An unavailable supported row is OPEN, not PASS; an unsupported harness should not block release just because it was listed during baseline research.

### I5 — Upstream issue/PR archaeology should remain evidence, not architecture

**Plan references:** Phase 0 bullet 3; Phase 1 bullet 1.

The named upstream changes are useful leads, but the plan should avoid making the list itself a gate. The gate is whether local invariants are satisfied. For each upstream item, record the exact local invariant/test it informs; otherwise defer it. This reduces scope and prevents cargo-cult imports.

## Positive findings to preserve

- Phase 1 distinguishes wrong telemetry from wrong actual side effects.
- `UNKNOWN_EFFECT` with no automatic replay after ambiguous writes is the correct conservative direction.
- The plan explicitly rejects a global exactly-once claim.
- It requires actual fixture writes plus an unrelated sentinel, not log-only assertions.
- It keeps Code Mode OFF when no credible isolation boundary exists.
- It separates skill discovery from full loading and avoids loading all created skills.
- It says client-reported identifiers are not authorization principals and preserves “unknown” attribution.
- It preserves dirty/untracked work and prohibits release/deployment/destructive Git operations under this plan.

## Required PLAN action before DEV handoff

Revise the plan, without broadening scope, to make B1–B6 normative and testable. In particular:
1. define the immutable request/authorization/target envelope and resolution precedence;
2. define logical-operation replay/dedup semantics;
3. replace year-based protocol language with exact supported versions and wire behaviors;
4. define Code Mode nested-call delegation and credential boundaries;
5. define the sandbox threat model/pass criteria;
6. split the P0 candidate from non-P0 feature candidates and attach exact release gates to each.

Then have REVIEW re-check only those deltas plus the resulting acceptance matrix. Verification is plan-level; no implementation checkout is required for that re-review.

CDPA-RESULT 29e480ba48f8edcfa7c2a163: {"route":"PLAN","handoff":".plan/v13-plan-review-temp-9212/v13-plan-review-temp-9212-review_turn1_cdpa-idem-8380d632dbdcb5d652a5a95b.md"}