# Operator injection: v13 MCP-Device reliability and Code Mode
**Date:** 2026-12-09 | **For active CDPA task:** `device-mcp-v13-codemode-stability-1209` (`cdpa-idem-65ec8e054150edf0c3b96372`) | **State:** NEW work items; not implemented or accepted.

## Verified source, scope and priority
Source: G6 `E:\git-project\cdpa\.plan\cdpa-improvement-feedback.md` (read-only). A scan of this exact file found **18 retrospective entries** mentioning `Component: MCP-Device`: **9 PENDING**, 2 APPLIED, 4 DEFERRED, 3 REJECTED. Those statuses apply to *their old CDPA feedback entries*, not to v13 source test results. Do not rewrite old statuses merely to claim v13 fixed something. Verify on actual v13 Device/Gateway paths and clients.

**Current user's direct directive:** Research, independently REVIEW, implement and test the relevant corrections **inside this Device MCP v13 scope**. **Exact implementation owner:** `E:\git-project\agent-mcp-device-v13-codemode-1209`, branch `feat/device-v13-codemode-resilience-1209`, based on sealed candidate commit `dd275771e72bdb42d8fa7e37f94ba24db66b72ab`. **CDPA report owner (legacy accepted task manifest):** `E:\git-project\agent-mcp-device`. Do not write Device v13 code into main v1.0.11; do not write to the sealed candidate worktree. Original accepted PLAN hop must not be resent. Continue existing Spec009 Code Mode and connection-resilience work; do not interpret this as permission to edit unrelated CDPA or sealed candidate production.

## Named PENDING entries to triage (9)
1. `cdpa-v3pi-impl-20261201`: ThinkBook `get_skill` / shell_execute internal errors; ambiguous `path_hint` G6; PowerShell `&&`; oversized search outputs.
2. `device-mcp-v13-p05-20261201`: outbound gateway limit on large `shell_execute` output; ambiguous device selection. **Directly predecessor-related.**
3. `device-mcp-v13-p06-20261201`: large stdout/stderr rejected instead of bounded preview+spill path; **directly predecessor-related**. Other CDPA successor admission problem is CDPA-owned and needs separate routing.
4. `cdpa-v3pi-review-fix-impl-20261201`: unstable specialized connector `get_skill` and file reads; ambiguous selection; retained long process reporting.
5. `askable-a04-review2-1203`: `read_text_file(tail=...)` returned full/wrong range; batch read one missing file fails other valid reads.
6. `voicebot-rag-research-20261202`: `get_skill` failed twice including using_superpowers; ambiguous path_hint; oversize JSON/repo outputs; large input write exceeded hard request size.
7. `voicebot-rag-e2e-plan-20261202`: local repo skill exists at `.agents/skills/cdpa-self-repair/SKILL.md` yet `load_skill` returned Unknown skill.
8. `mcd-receipt-p01-20261205`: shell differences and unavailable `rg` on FJP; output overflow; recursive search timed out at 28s, need bounded/paged search and retained process status.
9. `cdpa-004-v7-b-t005-6cfd438e`: large Windows command wrapper error/MemoryError, shell default incorrectly CMD vs PowerShell, need bounded output and explicit shell metadata.

Also inspect APPLIED (2), DEFERRED (4), REJECTED (3) incidents as **historical evidence**, not mandatory rework. Re-test suspected duplicate issues on current v13 and skip only with exact source/command/exit evidence.

## Scoped v13 implementation requirements (add to Spec009 tasks without losing D009-001..016)
**F01 — Skill catalog availability:** `get_skill` must return an actionable typed result or a bounded, usable fallback to `skill_catalog` + `load_skill`, including correct project-local skill discovery. No generic internal exception for predictable missing skill; differentiate unavailable target vs missing skill.
**F02 — Output and input budgets:** For stdout/stderr exceeding gateway limits return bounded preview, exact byte count, `truncated`, secure persisted spill reference + SHA (if authorized) or explicit safe pagination. Never treat truncated data as complete; avoid cross-account spill leakage; expiration/cleanup tests. Huge input writes should have explicit chunk/append/stream strategy with stable ids and hash.
**F03 — Device binding and shell:** `path_hint` ambiguity returns ranked names, IDs and project-affinity evidence without silently executing on wrong host; user/task explicit device_id wins. Advertise actual shell (`PowerShell`/`CMD`/`bash`), do not run shell-dependent command syntax through the wrong interpreter; test Windows and Linux.
**F04 — File reads/search:** Enforce head/tail exact bounds on return; provide per-file errors in batched reads; bounded recursive searches with cursor/timeouts and no unbounded directory traversal.
**F05 — Long-running work:** Retained process id, RUNNING/EXITED, exit code, incremental output, cancellation ownership, transport reconnect observation; distinguish broker connection loss from command failure. No generic process kill.
**F06 — Version-aware protocol stability:** Classify auth expiry, intentional cancel, 429, TCP drop, idle, server restarts and lost final ACK, correlate request/attempt IDs, retry idempotent reads only and never replay uncertain writes. Test actual negotiated MCP versions. At least 100 deterministic disconnect cycles and honest isolated 12h soak per Spec009 gates.

## Research constraints (primary sources)
- Cloudflare's Code Mode MCP server guide: https://developers.cloudflare.com/agents/model-context-protocol/guides/build-codemode-mcp-server/ . Two patterns: single typed `code` tool or `search`+`execute`. The isolated Cloudflare Worker loader is not a drop-in sandbox for self-hosted Node 22; verify available isolation locally. Per-operation authorization remains in host handlers. Feature is experimental.
- MCP 2026-07-28 changes: https://blog.modelcontextprotocol.io/posts/2026-07-28/ and https://ts.sdk.modelcontextprotocol.io/v2/migration/support-2026-07-28 . No protocol session/handshake for 2026 era, while 2025-11-25 legacy session/SSE uses different recovery semantics; test both if clients actually negotiate both.
- No unsafe `eval`/host `vm` as security boundary, no credentials or filesystem to untrusted code, no fake tool sandbox or invented test metrics.

## Immediate executable plan for the active PLAN/DEV/TEST/REVIEW task
1. Read THIS file, the existing `spec.md`, `plan.md`, `tasks.md`, `research.md`, old P07 PLAN6 report and actual v13 code/owners. Triage each F01–F06 into APPlicable/DUPLICATE/EXTERNAL/BLOCKED with source evidence. Keep old 18 feedback statuses unchanged.
2. Amend Spec009 tasks with narrowly scoped implementation and fault-injection tests; include precise owner, files, auth boundary, test command and fail state. Work sequentially; no speculative refactor.
3. Research Code Mode, choose a secure deployable self-hosted sandbox and one tool interface; implement opt-in only when real isolation proof passes. Independently REVIEW nested tool authorization, token redaction and non-idempotent replay rules.
4. Implement and test v13 connector stability (skill/read/shell/output/process) and transport resilience in owned source. TEST/REVIEW independently reproduce each incident and verify fixes; record raw failure and recovery evidence.
5. Historical P07 release-soak/security disposition stays distinct. Sealed v13 candidate checkout and production 8101/8102 are READ ONLY without separately verified deployment authority. Do not claim DONE on missing 12h soak or unpatched security advisories.

This is an **operator-provided task input** for future role hops; do NOT send a duplicate prompt into a Stop-visible ChatGPT tab. A CDPA goal revision should apply from the next hop after the current accepted PLAN finishes.
