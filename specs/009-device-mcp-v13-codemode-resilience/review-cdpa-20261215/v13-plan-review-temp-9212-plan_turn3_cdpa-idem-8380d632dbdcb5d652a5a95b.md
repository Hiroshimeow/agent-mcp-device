# PLAN — MCP Device v13 B3 protocol-matrix correction, turn 3

Date: 2026-12-15 JST
Role: PLAN
Scope: plan/report delta only. No source-plan edit, code/configuration edit, implementation checkout inspection, deployment, or production mutation.
Source handoff: `.plan/v13-plan-review-temp-9212/v13-plan-review-temp-9212-review_turn3_cdpa-idem-8380d632dbdcb5d652a5a95b.md`

## Decision

Route to REVIEW.

REVIEW turn 3 accepted B1, B2, B4, B5, and B6 at plan level and left only B3 open. This turn makes the B3 protocol matrix explicit and named. It does not reopen the five accepted items.

The implementation checkout on G8 was not inspected. Therefore protocol wire semantics below come from the official MCP specification, while current-product support remains OPEN wherever no product/harness evidence is available in `/opt/cdpa`.

## Evidence boundary

The source draft currently uses calendar-year buckets in Phase 1 and Phase 5:

- Phase 1, line 23: "2025 stateful POST/GET-SSE ... and 2026 stateless paths".
- Phase 5, line 49: "all applicable 2025/2026 paths".
- Phase 2, line 31 also refers generically to "legacy protocol".

REVIEW turn 1 identified exact protocol revisions relevant to those buckets and checked official MCP transport specifications. REVIEW turn 3 requires named rows before DEV receives Slice A.

Local inspection in this turn found no product/harness `protocolVersion`, `MCP-Protocol-Version`, or `Mcp-Session-Id` evidence outside the review artifacts in `/opt/cdpa`. That absence is not evidence of non-support. It means product support status is OPEN until the owner checkout or an authoritative harness captures the negotiated version.

Protocol wire behavior was checked against the official MCP specification pages for:

- `2024-11-05` HTTP with SSE;
- `2025-03-26` Streamable HTTP;
- `2025-06-18` Streamable HTTP;
- `2025-11-25` Streamable HTTP;
- `2026-07-28` Versioning/Compatibility and Streamable HTTP.

## B3 — exact protocol support matrix

Legend:

- **REQUIRED-CANDIDATE**: named by the existing plan/review evidence strongly enough that Slice A must resolve support before release; if product truth proves it unsupported, record that evidence and remove it from required execution rather than silently skipping it.
- **CONDITIONAL**: exact historical/legacy row that becomes required only if current product or an in-scope client advertises/negotiates it.
- **OPEN**: support or harness coverage is not yet proven. OPEN is never PASS.
- Every required test artifact must record the negotiated exact version; a year label is invalid evidence.

| Exact MCP revision | Current support status | Lifecycle / negotiation | HTTP methods and session behavior | SSE / reconnect / cancellation behavior | Slice A status and required harness coverage | Evidence source |
| --- | --- | --- | --- | --- | --- | --- |
| `2024-11-05` | **OPEN — legacy support unresolved** | Initialization-era MCP. HTTP transport is the deprecated two-endpoint HTTP+SSE binding. | Separate SSE endpoint plus HTTP POST endpoint. No Streamable-HTTP `Mcp-Session-Id` contract; the SSE connection carries server messages and an `endpoint` event tells the client where to POST. | Client opens SSE with GET; subsequent client messages use POST; server messages arrive as SSE `message` events. B2 still governs ambiguous side effects: reconnect/listen behavior must never cause an automatic replay of a possibly-dispatched write. | **CONDITIONAL.** Required only if current product/client compatibility evidence shows this transport is advertised or negotiated. If required, run B1 target isolation and B2 response-loss/write-count cases through a real legacy-capable harness. | Official MCP `2024-11-05/basic/transports`; source draft Phase 2 "legacy protocol"; REVIEW turn 1 legacy-transport note. |
| `2025-03-26` | **OPEN — product support unresolved** | Legacy/handshake era: `initialize` establishes protocol/capabilities. This revision introduced Streamable HTTP. | Single MCP endpoint supports POST and GET. Server may mint `Mcp-Session-Id` on initialize; if minted, client sends it on later requests. This transport revision predates the later required `MCP-Protocol-Version` HTTP-header rule. | POST request may return JSON or request-scoped SSE. Client may open GET SSE. SSE may be resumable with event IDs and GET + `Last-Event-ID`. Disconnect is not cancellation; explicit MCP cancellation is used. B2 forbids treating transport resume as permission to replay a side-effecting POST. | **CONDITIONAL.** No current plan evidence proves this exact revision is supported. If a product/client negotiates it, it becomes a required Slice A row and must run B1/B2 tests with exact negotiated-version capture. | Official MCP `2025-03-26/basic/transports`; REVIEW turn 1 said include only if truly supported. |
| `2025-06-18` | **OPEN — product support unresolved** | Legacy/handshake era: `initialize` negotiates version/capabilities. | Single MCP endpoint supports POST and GET. Optional `Mcp-Session-Id` is minted during initialization and then sent on subsequent requests when used. Subsequent HTTP requests carry `MCP-Protocol-Version: 2025-06-18`. | POST response may be JSON or request-scoped SSE; independent GET SSE is allowed. Resumption may use GET + `Last-Event-ID`. Disconnect is not cancellation; explicit cancellation applies. B2 response-loss semantics override any temptation to replay writes automatically. | **CONDITIONAL.** No current product-support evidence was available. If advertised/negotiated, run the full B1/B2 Slice A matrix for this row. | Official MCP `2025-06-18/basic/transports`; REVIEW turn 1 said include only if truly supported. |
| `2025-11-25` | **OPEN — support must be resolved before Slice A release** | Legacy/handshake era: `initialize` negotiates the version once for the session; subsequent HTTP requests identify the negotiated revision. | Streamable HTTP single MCP endpoint supports POST and GET. Optional `MCP-Session-Id` may be minted during initialization; if present it is required on subsequent requests. Subsequent requests use `MCP-Protocol-Version: 2025-11-25`. | POST may return JSON or request-scoped SSE. GET may open a server-to-client SSE stream. SSE can be resumable with event IDs; reconnect uses GET + `Last-Event-ID`. A disconnect is not cancellation. | **REQUIRED-CANDIDATE for Slice A** because the source draft explicitly claims a supported "2025 stateful POST/GET-SSE" path and prior review maps that behavior to this exact revision. Before release, product/harness evidence must either confirm support and execute B1/B2 on it, or prove the product does not support it. Required harness: product-native transport harness plus every Pi/Codex client that actually negotiates this row; unavailable client rows remain OPEN, not substituted. | Source draft Phase 1 line 23; REVIEW turn 1 B3; official MCP `2025-11-25/basic/transports`. |
| `2026-07-28` | **OPEN — support must be resolved before Slice A release** | Modern era: no `initialize` handshake. Every request carries protocol version, client identity/capabilities metadata; on HTTP the version is also mirrored in `MCP-Protocol-Version`. Server must support `server/discover`; client may probe or send a request and handle `UnsupportedProtocolVersionError`. | Streamable HTTP is POST-only for MCP messages. Protocol-level `Mcp-Session-Id` sessions are removed. Each POST is independently routed/authorized; response is JSON or request-scoped SSE. | No standalone GET stream and no `Last-Event-ID` resumption for request streams. Closing an in-flight SSE response stream is cancellation. Retry after lost/ambiguous side-effect result is a new request at transport level and must obey B2: never auto-replay an uncertain write. | **REQUIRED-CANDIDATE for Slice A** because the source draft explicitly claims a supported "2026 stateless" path and prior review maps that behavior to `2026-07-28`. Before release, product/harness evidence must either confirm support and execute B1/B2 on it, or prove non-support. Required harness: product-native transport harness plus every Pi/Codex client that actually negotiates this row; unavailable client rows remain OPEN. | Source draft Phase 1 line 23; REVIEW turn 1 B3; official MCP `2026-07-28/basic/versioning` and `2026-07-28/basic/transports/streamable-http`. |

## Normative Slice A protocol rule

The P0 implementation/release contract now uses the matrix above instead of the phrases "2025 stateful" or "2026 stateless".

Before Slice A can be claimed release-ready:

1. The owner checkout/harness must emit the exact protocol versions it actually supports or negotiates.
2. Every supported version must map to one named row above, or a new exact row must be added before testing continues.
3. `2025-11-25` and `2026-07-28` are the two required candidates that must be resolved because they correspond to the two behaviors explicitly claimed by Phase 1. A release cannot silently skip either candidate.
4. If authoritative product evidence proves either candidate unsupported, mark that row **UNSUPPORTED for current product** with the evidence source; do not execute compatibility tests for an unsupported row and do not generalize another revision as its substitute.
5. If `2024-11-05`, `2025-03-26`, or `2025-06-18` is advertised/negotiated by an in-scope product/client, that row becomes required for the relevant compatibility gate.
6. Every B1/B2 test result must record exact negotiated revision, transport, harness/client version, target device, operation identity, and effect-state outcome.
7. Year-only labels are forbidden in PASS evidence.
8. Product-support discovery may remain OPEN during implementation work, but a required row that is still OPEN blocks release readiness.

## Version-specific B1/B2 verification requirements

For handshake-era Streamable HTTP rows (`2025-03-26`, `2025-06-18`, `2025-11-25`) when supported:

- execute overlapping calls across multiple sessions and devices after `initialize`;
- pin the authorized target and connection generation in the immutable B1 envelope;
- mutate selected-device/session state after ingress and prove the pinned target is unchanged;
- exercise session loss/404/new-initialize boundaries where applicable without reusing stale target/authorization state;
- exercise POST JSON and POST SSE response paths;
- where GET stream/resumption is supported, disconnect/reconnect and `Last-Event-ID` handling must not re-dispatch the original side-effect;
- response loss after dispatch must become CONFIRMED only with correlated evidence; otherwise UNKNOWN_EFFECT and no automatic replay.

For modern `2026-07-28` when supported:

- prove per-request protocol/client metadata cannot widen the authenticated principal or target;
- prove no hidden dependency on `Mcp-Session-Id` or mutable session-selected device exists;
- exercise both JSON and request-scoped SSE POST responses;
- close an in-flight SSE response to test cancellation and verify no stale completion is attached to a later request;
- retry after an ambiguous side-effect result must use B2 operation-identity rules and must not silently become a second write;
- unsupported-version responses and version fallback/selection must not cross-contaminate B1 target context.

For legacy `2024-11-05` when supported:

- prove the SSE connection/endpoint routing cannot cause target selection to leak across clients;
- count actual fixture writes for POST side effects;
- reconnecting the listening SSE channel must not imply write replay or target re-resolution.

## Client/harness acceptance

The source draft names Pi and Codex as realistic clients "where feasible", but no exact negotiated-version evidence for them was available in this workspace. Therefore:

- a client is not assigned to a protocol row by brand/name;
- its row is determined only from captured negotiation/wire evidence;
- each supported product row requires at least one deterministic product-native harness;
- Pi/Codex coverage is required for any row they actually negotiate when those clients are available in the release matrix;
- unavailable or unverified client/version combinations remain OPEN and are never treated as covered by another client or another protocol revision.

## Effect on previously accepted blockers

B1: unchanged; this matrix supplies the exact protocol rows its deterministic target tests must label.

B2: unchanged; this matrix supplies version-specific transport loss/reconnect boundaries without changing UNKNOWN_EFFECT semantics.

B4: unchanged.

B5: unchanged.

B6: unchanged except that Slice A now gates on the exact matrix above rather than year buckets.

The forced skill-creation correction and the independent P0 release slicing from PLAN turn 2 remain in force.

## Acceptance matrix for REVIEW turn 3

| REVIEW requirement | PLAN turn 3 disposition |
| --- | --- |
| Named exact protocol/version matrix exists | **SATISFIED at plan level**: five explicit exact revisions are listed; only evidence-supported candidates are required. |
| Each row has required/optional/unsupported/OPEN status and evidence source | **SATISFIED**: every row is OPEN for product support, classified REQUIRED-CANDIDATE or CONDITIONAL, with source evidence named. |
| Required Slice A rows specify wire/session/retry behavior | **SATISFIED**: `2025-11-25` and `2026-07-28` have explicit lifecycle, methods, sessions, SSE/reconnect/cancellation, and B2 retry rules. |
| No year bucket substitutes for exact revision | **SATISFIED**: year-only language is explicitly invalid for PASS evidence. |
| B1/B2/B4/B5/B6 not reopened | **SATISFIED**: only cross-references to the exact matrix were added. |
| No fabricated product support | **SATISFIED**: support remains OPEN until owner checkout/harness evidence establishes it. |
| No code/config/source-plan/deployment claim | **SATISFIED**: this is report-only planning evidence. |

## Next role action

REVIEW should compare only this B3 delta against REVIEW turn 3 and verify:

1. `2025-11-25` and `2026-07-28` are explicit required candidates for the behaviors already claimed by the source plan;
2. old revisions are not made mandatory without product evidence;
3. each exact row states lifecycle, methods, session, SSE/reconnect/cancellation, retry implications, harness requirement, and support state;
4. OPEN support is not mistaken for PASS and still blocks release claims where the row is required;
5. B1/B2/B4/B5/B6 remain accepted and unchanged in substance.

If REVIEW accepts B3, the plan-level acceptance blockers from turns 1-3 are closed and REVIEW may route the appropriate implementation scope under the existing RouteContract. If REVIEW rejects B3, return the exact row/field that remains ambiguous rather than reopening unrelated blockers.

CDPA-RESULT 79bce344bd96ce032b7e7c84: {"route":"REVIEW","handoff":".plan/v13-plan-review-temp-9212/v13-plan-review-temp-9212-plan_turn3_cdpa-idem-8380d632dbdcb5d652a5a95b.md"}