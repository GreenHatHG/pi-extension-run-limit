---
created_at: 2026-12-10
updated_at: 2026-12-12
topic: pi-extension-run-limit-tool-call-loop-breaker
status: resolved
affected_modules: [pi-extension-run-limit]
tags: [pi, extension, loop-breaker, tool-loop, calibration, steer, run-limit]
---

# pi-extension-run-limit: repeated-identical-tool-call breaker (third tripwire)

## 1. Context & Problem
A pi web-research sub-agent (2026-12-10, pi-kit) made 13 consecutive `get_search_content` calls with IDENTICAL args (`{"responseId":"..."}`) and byte-identical results over ~7 minutes, then 6 identical failing `fetch_content` calls. Neither existing tripwire could catch it: the 30-min work-time fuse was too slow (only ~7 min burned), and the thinking-loop breaker watches thinking text — the thinking between the repeated calls stayed short and VARIED. The signal was in the tool-call stream, which nothing watched.

## 2. Pitfalls & Failed Attempts (Gotchas - DO NOT REPEAT)
- **Attempt**: args-only matching (same tool + same args).
  - **Failure Reason**: measured on the full corpus (2,380 sessions), a healthy session re-ran the same bash command 18x while its OUTPUT EVOLVED each time (legit exploration). Args-only fires on it. Args+identical-result matching removes every result-differing run >= 4 (all 3 were legit).
- **Attempt**: threshold N=3 for all results.
  - **Failure Reason**: healthy per-session max identical run is p99 = 3 — N=3 sits ON the boundary. Without the control-tool allowlist N=3 fires on 31 sessions, 21 of them pure `stop_watchdog` repeats. N=4 + allowlist fires on 7 sessions, all 7 manually inspected = genuine stuck loops (0 false positives).
- **Attempt (found by verification data)**: allowing `watchdog_decide`/`stop_watchdog` repeats to count.
  - **Failure Reason**: these tools repeat BY DESIGN under watchdog nudges (max observed by-design run: 45 "continue" replies). They account for 21/31 corpus false positives at N=3. Must be allowlisted.
- **Attempt**: comparing result text directly per call.
  - **Failure Reason**: results can be tens of KB; hash (sha256, first 16 hex) keeps comparison O(1).
- **Gotcha**: `Map.delete()` returns a boolean, not the deleted value — using its return as the stored entry silently passes `false` into the handler (TS caught it only as a type error on a different arg).
- **Gotcha (from adversarial verification)**: `canonicalizeArgs(undefined)` serializes as `"null"` — identical key as an explicit `null` arg (JSON.stringify(undefined) → undefined → `?? "null"`). Deterministic and harmless in practice (pi tool args are objects); do NOT "fix" by special-casing undefined unless a real collision appears.
- **Gotcha (verification workflow)**: the independent verifier runs its own probes with `toEqual` (exact-object semantics) on the steer options — extra keys would fail. Keep the delivered `sendMessage` options exactly `{ triggerTurn: true }`.
- **Gotcha (updated 2026-12-12)**: the steer is NOT sent inline anymore. `deliverAs: "steer"` right after `ctx.abort()` strands the message in the aborting run (see the main doc's v4 pitfall). All breakers now queue + deliver from `agent_settled`.
- **Gotcha**: parallel duplicate toolCalls inside ONE assistant message are a single model decision. Counting each as a repeat would let one parallel batch of 4 identical calls false-fire. Handled with a monotonic "round" counter incremented on each assistant `message_update` start event; duplicates within one round never extend the run.
- **Gotcha**: `tool_execution_end` carries no args — args must be canonicalized at `tool_execution_start` and carried in an in-flight map keyed by `toolCallId` (same pattern as the delegation-wait skip set).
- **Gotcha**: pi emits calls/results as separate events; orphan ends (no matching start) must be ignored, and delegation-skipped ids must be checked BEFORE the in-flight map (both use the same id space).

## 3. Decision & Verified Solution
- **Chosen Approach**: third tripwire `ToolLoopDetector` in `src/toolloop.ts`, wired in `src/index.ts` at `tool_execution_start`/`tool_execution_end`. Fires when one `(toolName, canonicalized-args)` call repeats N times CONSECUTIVELY and all N results are byte-identical. N = `maxcall` (default 4); identical ERROR results fire one earlier (3) — every identical-error run >= 3 in the corpus was a true loop. Latch once per exchange, reset on a real user message, steer queued on fire and delivered after `agent_settled` with `{ triggerTurn: true }` (see main doc v4), customType `run-limit-tool-loop`. Excludes `CONTROL_TOOLS` (`stop_watchdog`, `watchdog_decide`) and delegation waits.
- **Calibration data (full local corpus, streaming scan, no sampling: 2,380 sessions / 147 projects / 427k lines / ~947 MB)**:
  - Healthy per-session max consecutive identical-args run: p50=1, p95=2, p99=3, p99.5=4, max=45 (control tool).
  - Identical-args runs >= 2: 298 total; among runs >= 3, identical-result vs differing = 28 vs 2 — result identity separates hardest at the tail.
  - Firing counts: N=3 args-only 31 / +result-identical 28 / +control-tool-excluded 8; N=4: 16 / 14 / **7 (all 7 genuine, 0 false positives)**; N=5: 4.
  - Known true loops all caught at 4: get_search_content x13 (2026-12-10), fetch_content x6 identical errors (same session), web_search x39 `Error: No query provided` (2026-12-04), bash x5/x4 stuck, edit x4 identical failing edit.
  - Scanner + raw stats: `/tmp/calib_scan.py`, `/tmp/calib_stats.pkl` (sub-agent deliverable: `/tmp/pi-sub-calibrate-a-repeated-identical-tool-call-loxr/result.md`).
- **Key Changes**:
  - `src/toolloop.ts`: `ToolLoopDetector.observe(name, argsKey, resultHash, isError, round)` -> run length; `canonicalizeArgs` (recursive key-sort JSON), `hashResult` (sha256/16).
  - `src/index.ts`: in-flight map `toolCallId -> {name, argsKey, round}` filled at start, consumed at end; `checkToolLoop` with per-exchange latch `toolLoopFires`; round counter `toolRound` incremented per assistant message start.
  - `src/config.ts`: `maxcall` key (default `DEFAULT_MAXCALL = 4`, 0 disables), `toolLoopText` steer line, `CONTROL_TOOLS` set.
- **Minimal Code / Command Reference**:
  ```ts
  pi.on("tool_execution_start", (event) => {
    if (isDelegationWait(event.toolName, event.args)) { skippedToolCalls.add(event.toolCallId); return; }
    inFlight.set(event.toolCallId, { name: event.toolName, argsKey: canonicalizeArgs(event.args), round: toolRound });
  });
  pi.on("tool_execution_end", (event, ctx) => {
    const flight = inFlight.get(event.toolCallId); inFlight.delete(event.toolCallId);
    if (skippedToolCalls.delete(event.toolCallId)) return;
    if (flight) checkToolLoop(event, flight, ctx);
  });
  // detector: consecutive run of same key extends only when result hash AND isError match;
  // duplicates within one round (parallel batch) never extend
  ```
  Config: `PI_RUN_LIMIT="maxrun=30 maxcall=4"` (0 disables). Verify: `pnpm test` (51 passing incl. 9 new call-loop tests), `pnpm typecheck`, `pnpm exec biome check src tests` (note: `pnpm check:biome` fails on a schema-version mismatch in biome.json even on a clean tree — pre-existing, not from this change).
- **Verification (independent, 2026-12-10)**: adversarial verifier re-ran the suite plus 18 of its own probes against the real src (boundaries at exactly 2/3 and 3/4, parallel-batch round collapse, orphan tool_execution_end, args key-order vs array-order semantics, error→success flag flip mid-run resets the run, control-tool + delegation allowlists, latch and re-arm, malformed maxcall). All 10 acceptance criteria PASS, no regressions in fuse/thinking-loop/watchdog-freeze paths.

## 4. Hard Constraints for Future AI
- ALWAYS require identical RESULTS, not just identical args — args-only false-fires on legit exploration re-runs whose output evolves (real 18x bash case).
- ALWAYS allowlist control tools (`stop_watchdog`, `watchdog_decide`) — they repeat by design; max by-design run observed: 45.
- NEVER count parallel duplicates inside one assistant message as repeats — use the round counter.
- ALWAYS carry args via the in-flight map at start; `tool_execution_end` has no args.
- NEVER lower the default below 4 — healthy corpus p99 = 3; N=4 + identical-result + allowlist is the only config with zero false positives.
- Error results MAY fire one earlier (3) — calibrated: every identical-error run >= 3 was a true loop; keep `Math.max(cfg.maxcall - 1, 2)` so maxcall=2 does not create a 1-call tripwire.
- Keep the latch per exchange (reset only on a real user message), same as the thinking-loop breaker; the fuse's 2-fire budget stays independent.
- A mutating tool (edit) with identical SUCCESS results >= 4 would also match — none appeared in the corpus, but if one ever false-fires, extend the allowlist by (tool, read-only-ness) rather than weakening the threshold.
