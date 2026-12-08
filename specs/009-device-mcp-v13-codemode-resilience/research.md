# Research Notes: MCP Code Mode + Transport Reliability

**Research date:** 2026-12-09. These are external baseline facts and options, not a claim that the repo implements them. Verify SDK version/actual code before choosing an implementation.

## Code Mode options (official Cloudflare sources)
- Cloudflare's official guide describes two patterns: **single `code` tool** wrapping a manageable typed MCP tool catalog, or **`search` + `execute`** for a large OpenAPI catalog, composing nested calls and returning compact output. `@cloudflare/codemode` is marked **experimental** and uses an isolated Worker sandbox. The `codeMcpServer()` wrapper is presently SDK-v1 oriented; check compatibility before use. https://developers.cloudflare.com/agents/model-context-protocol/guides/build-codemode-mcp-server/
- Cloudflare's publisher model enforces credentials and per-operation approvals in upstream handlers, not just at the outer code executor. Sandboxed model code must not directly access network, OS or credentials. https://developers.cloudflare.com/agents/model-context-protocol/guides/build-codemode-mcp-server/ and https://developers.cloudflare.com/agents/tools/codemode/api-reference/
- The Cloudflare Dynamic Worker Loader is an example, **not proof** it works in self-hosted G8 Node/PM2 without external services. Evaluate real target runtime and local isolation. Reject unsafe Node vm/eval/worker-thread-only fallback.
- Benchmark typed-schema footprint, dependent-call latency, output reduction and CPU/memory, not marketing token numbers. Preserve original per-tool permissions.

## Transport contract changed between protocol eras
- Official `2026-07-28` Streamable HTTP spec removes GET stream and protocol sessions; per-request POST can return JSON or request-scoped SSE and in-flight requests must not be assumed replayable. https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2026-07-28/basic/transports/streamable-http.mdx
- Official `2025-11-25` transport spec discusses GET/SSE, optional sessions and Last-Event-ID resumption. Do not apply those rules blindly to 2026 negotiated clients. https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2025-11-25/basic/transports.mdx
- The official TS SDK examples show stateless and stateful Streamable HTTP variants. The installed v13 candidate reported `@modelcontextprotocol/server@2.0.0` and `@modelcontextprotocol/sdk@1.30.0` historically, so verify the exact installed stack before upgrades. https://ts.sdk.modelcontextprotocol.io/server and https://ts.sdk.modelcontextprotocol.io/v2/api/%40modelcontextprotocol/node/streamableHttp.html
- TS client transport includes reconnect/backoff/stream-end hooks but also deliberate-cancel suppression; avoid implementing competing retry loops above and below transport. https://github.com/modelcontextprotocol/typescript-sdk/blob/main/packages/client/src/client/streamableHttp.ts

## Existing local evidence (must reverify)
- CDPA P07 `PLAN_turn6` report lists 14 production npm audit findings (10 HIGH, 4 MODERATE), affecting server/SDK/Zod ranges in the historical installed package; actual exploitability remains unresolved. Some require bounds on JSON-RPC batch count and total tool-input elements. Read exact advisory list and independent REVIEW before deciding; no waiver based only on stateless configuration.
- P07 release is a frozen candidate separate from current `main`, so changes for Code Mode/connection stability need a new versioned proof, not retroactive P07 PASS.
- An MCP disconnection might be transport, reverse proxy, authentication, server restart, idle timer, or device-broker link. Log request/attempt correlation and endpoint/version in each probe. Do not automatically classify every failure as retryable.

## Research acceptance questions
1. What real sandbox is available on G6/G8 without adding unapproved cloud services, and what resources can it *actually* access?
2. Which precise tools are exposed to the agent and what independent authorization guards run inside composed calls?
3. Which MCP protocol versions do production clients negotiate, and which retry owner currently acts on disconnect?
4. How are an accepted non-idempotent call and an unobserved final response reconciled without duplicate side effects?
5. What are measured baseline availability/latency/error rates, and what version-specific client matrix must pass before deployment?

This file is research and a design gate, **not** authorization to restart, publish, deploy or edit production.
