---
created_at: 2026-11-02
updated_at: 2026-11-02
topic: agent-overthinking-harness-mitigation-patterns
status: decision-only
affected_modules: [pi-watchdog, pi-extension-run-limit, pi-harness-design]
tags: [overthinking, agent-harness, budget, turn-limit, research, steering]
---

# Harness-level patterns against agent overthinking and wrong-path drift

## 1. Context & Problem
Coding agents burn 50+ minutes after the root cause is already found (e.g. a 70-minute single exchange whose fix was visible in `git diff HEAD` at minute 10). Question: what can the agent harness (pi) do at the layer above the model? Goal was a concrete, evidence-backed mechanism list, then implement the highest-ROI slice.

## 2. Pitfalls & Failed Attempts (Gotchas - DO NOT REPEAT)
- **Attempt**: prompt-level "don't overthink / be concise" instructions.
  - **Failure Reason**: no fetched source shows it works alone. Every effective mechanism found is harness-enforced (gates, blocks, injected budget lines), not advisory.
- **Attempt**: raising turn/token budgets to fix failures.
  - **Failure Reason**: SWE-agent data (arXiv 2405.15793): "agents succeed quickly and fail slowly" — resolved runs median ~12 steps vs ~21 for failures; budget is not the binding constraint.
- **Attempt**: trusting the model's own "I'm done" as a stop condition.
  - **Failure Reason**: "the model is the least reliable judge of its own output" (Cursor doctrine). Agent-written mock suites as the only gate fail the same way: agents optimize "tests pass", including by writing tests that cannot fail.
- **Anti-pattern observed live**: mock tests that structurally cannot reproduce the bug (mock never makes ctx stale) all pass and prove nothing. A check that cannot fail is not a check.

## 3. Decision & Verified Solution
- **Chosen Approach**: layered harness mechanisms, implemented in ROI order. Slice 1 shipped: `pi-extension-run-limit` (see `20261102-run-limit-overrun-steer-plugin.md`). Remaining slices are future work.
- **Key Patterns (evidence-backed)**:
  1. **Hypothesis checkpoint gate** (highest ROI for debugging drift): before expensive verification calls, require a stored artifact — SYMPTOM / RECENT CHANGE (`git diff HEAD`, mandatory first step) / SUSPECT file:line / falsifiable HYPOTHESIS / CHEAPEST TEST / EXPECT IF TRUE / IF FALSE. Rule: no second verification call unless expectation failed AND hypothesis changed. Stop condition = root cause + one discriminating observation, not "everything verified".
  2. **Soft budget reminders injected into context**: Codex ships the exact prompt fragment (`codex-rs/prompts/templates/goals/budget_limit.md`): "do not start new substantive work… wrap up this turn soon". Dynamic budget (start at p25, one-time extension if no patch yet) beats fixed by 12–24% (arXiv 2510.16786, ICSE '26).
  3. **No-progress / duplicate-call breaker**: fingerprint `(tool, normalized args, result digest)`; 2× identical → warning, 3× → block. Per-tool thresholds for legit pollers; re-arm after compaction.
  4. **Read-only exploration subagents** (Claude Code `Explore`/`Plan` model): keep archaeology out of the main turn; pass the budget INTO the subagent (claude-code#90565 failure: subagent burned all tool uses on research, never saw its own cap).
  5. **Watchdog as escalation**: when firing with unchanged diff, inject hypothesis artifact + budget state and force a decision (change hypothesis / fresh-context subagent / report blocked), not a generic nudge.
- **Minimal Code / Command Reference**:
  ```
  # Codex budget warning (canonical injected text, github.com/openai/codex):
  "The active thread goal has reached its token budget… do not start new
  substantive work for this goal. Wrap up this turn soon: summarize useful
  progress, identify remaining work or blockers."
  ```

## 4. Hard Constraints for Future AI
- ALWAYS enforce in harness code, never in prompt prose alone.
- NEVER abort a run hard on budget exhaustion — summarize/submit existing work instead (SWE-agent submits existing edits; discarding loses work).
- ALWAYS gate expensive verification on a falsifiable expectation; reject cheapest-tests that cannot fail (mock-only repros).
- NEVER let a subagent start without a budget stated in its prompt.
- Implementation detail: Codex-family models stall if prompted for preambles/status updates — make checkpoints structured artifacts, not chatty preambles.
