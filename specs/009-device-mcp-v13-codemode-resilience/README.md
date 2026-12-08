# Spec Kit 009: Device MCP v13 Code Mode and Connection Resilience

**Created:** 2026-12-09. **State:** DRAFT / new continuation scope; implementation and production acceptance NOT DONE.

This is a **new, distinct specification**. The frozen v13 candidate at `E:\git-project\agent-mcp-device-v13-candidate-20261129` (historic sealed SHA `dd275771...`) remains an immutable release baseline; do not change its checkout, release artifacts, runtime, tag, or soak records during this documentation update. The canonical Spec 009 history is in `E:\git-project\agent-mcp-device` (main, v1.0.11); actual v13 implementation must run in the isolated `E:\git-project\agent-mcp-device-v13-codemode-1209` worktree (branch `feat/device-v13-codemode-resilience-1209`, base v1.0.12 `dd275771...`). The sealed candidate stays read-only. Existing Spec 006 remains a separate active Memory Palace workstream; Spec 008 in the sealed checkout is the *v12 platform baseline*, not a v13 plan.

## Read in order
1. [spec.md](spec.md): user scenarios, functional requirements and acceptance criteria.
2. [plan.md](plan.md): architectural options, phased execution, source ownership and rollback.
3. [tasks.md](tasks.md): granular executable checklist; all tasks initially OPEN.
4. [research.md](research.md): external primary sources, transport version differences, open questions.

## Historical evidence (not current proof)
- Old team `device-mcp-v13-p07-20261201`, task `cdpa-idem-995af382d82e8d1d7ff7cd35`, is BLOCKED at REVIEW hop 14, `response_terminal_missing`; **do not Resume** it.
- Handoff `E:\git-project\cdpa\.plan\device-mcp-v13-p07-20261201\device-mcp-v13-p07-20261201-plan_turn6_cdpa-idem-995af382d82e8d1d7ff7cd35.md` requires final 12h-soak verification AND disposition of HIGH MCP SDK advisories. Prior report noted 10 HIGH and 4 MODERATE audit findings, not cleared by inherited status.
- Sealed candidate `E:\git-project\agent-mcp-device-v13-candidate-20261129`, Git branch `feat/device-v13-20261129`, historical SHA `dd275771...`; verify fresh. The v13 candidate's package tag `v1.0.12` does not by itself identify the sealed release.

## Execution principles
- A new CDPA successor inherits the original P07 goal **plus** this specification, but has a **new team and request identity**. Old teams and receipts remain read-only history.
- Do not conflate historical P07 release acceptance with new Code Mode acceptance. Report each independently; no premature DONE.
- Work only in verified task-owned files, use independent tests, preserve other services and customer data. Never restart or mutate production MCP ports 8101/8102 without fresh owner authority and rollback evidence.
