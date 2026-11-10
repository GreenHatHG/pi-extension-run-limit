---
created_at: 2026-11-02
updated_at: 2026-11-10
topic: pi-extension-run-limit-overrun-steer
status: resolved
affected_modules: [pi-extension-run-limit, pi-watchdog]
tags: [pi, extension, overthinking, steer, watchdog, budget, run-limit]
---

# pi-extension-run-limit: run-overrun interrupt to stop overthinking exchanges

## 1. Context & Problem
A pi coding-agent session burned 70 minutes on a bug whose root cause was visible in `git diff HEAD` after 10 minutes. The extra time went into unfalsifiable "verification" (mock tests that could not fail, session JSONL archaeology). Harness-level fix wanted: interrupt an over-long exchange with one message that forces re-examination or wrap-up. Evidence from real sessions: exchange durations p90 ≈ 12–19 min, p95 ≈ 26–29 min, max 77 min; only ~7% pass 20 min.

## 2. Pitfalls & Failed Attempts (Gotchas - DO NOT REPEAT)
- **Attempt**: pure `context`-event injection (append a reminder line before each LLM call).
  - **Failure Reason**: lands only at the next LLM call. If the turn grinds on tool calls, nothing forces a decision. User explicitly rejected: "先打断再注入" (interrupt first, then inject).
- **Attempt**: new standalone plugin that also owns a decide tool + countdown (full watchdog clone).
  - **Failure Reason**: duplicates pi-watchdog state and risks conflicts (status bar, decision turns). Rejected in favor of the plain-steer-only design.
- **Attempt (found by adversarial verification)**: reset `firedThisExchange = false` in the `agent_start` handler.
  - **Failure Reason**: a watchdog nudge or the plugin's own steer starts a NEW agent run inside the SAME exchange. Re-arming on every run caused a double (and repeat) interrupt — violated "once per exchange". Fix: `agent_start` only starts the clock if `exchangeStartedAt === null`; the fire latch resets ONLY on a real user message.
- **Gotcha**: an exchange may contain multiple agent runs (watchdog nudges, steers). "Exchange" ≠ "run". Duration fuse must span runs; latch must span runs too.
- **Gotcha**: injected messages start with `[Automated` — the `message_start` reset filter treats any user-role message starting with `[Automated` as not-a-real-user-message. Never prefix real user turns with `[Automated`.
- **Gotcha**: a `pi.sendMessage` from inside a running tool defers to turn_end (see pi-watchdog `decide-tool.ts` comments); `deliverAs: "steer"` from an event handler is the safe path.
- **Attempt (v2, FAILED in production — root cause of the 2026-11-03 kitmux bug)**: wall-clock fuse checked ONLY on `tool_execution_start`, with `exchangeStartedAt` set in `agent_start` and reset in `message_start`.
  - **Failure Reason**: pi emits `agent_start` BEFORE the user `message_start` that caused it (agent loop: `emit(agent_start)` → `for initialMessages: emit(message_start)`). The user-message reset ran right after the clock was set and wiped it to `null`. Every later `tool_execution_start` hit the `exchangeStartedAt === null` guard and returned early — the fuse never armed. A real 24-min session (kitmux, ~90 tool calls) got zero warnings. Unit tests missed it because they hand-ordered `agent_start` → `tool_execution_start` without the interleaved `message_start`.
- **Attempt (v2b, REJECTED)**: a 30s `setInterval` timer to catch no-tool stretches.
  - **Failure Reason**: counts idle and network wait as work. User's actual spec: only LLM work counts — thinking, tool calls, shell waits; NOT network request waits. Timer contradicts the semantics.
- **Attempt (v3, FAILED in production — root cause of the 2026-11-10 fund-trading-demo false overrun)**: exclude delegation via tool NAME only (`DELEGATION_TOOLS = {spawn_sub, web_research, verification, advisor}`).
  - **Failure Reason**: `spawn_sub`/`web_research` return instantly; the REAL waiting happens later in a plain `bash` call: `tmux -L pi-sub wait-for <name>-done` (the sub-agent result text instructs the model to run exactly this). One such bash wait lasted 24m29s and fired a false overrun at 25min (limit 20). Tool-name exclusion only skips the start call, never the blocking wait.
- **Research facts (verified via web, 2024–2026)**: SWE-agent "agents succeed quickly, fail slowly" (arXiv 2405.15793); overthinking score inversely correlates with performance, selecting low-overthinking trajectories wins ~30% at 43% less compute (arXiv 2502.08235); dynamic turn budgets beat fixed by 12–24% (arXiv 2510.16786). All effective mitigations are harness-enforced (gates, blocks, injected budget warnings), never prompt-advisory.

## 3. Decision & Verified Solution (v3 — work-time fuse, 2026-11-03; v3.1 subagent-wait exclusion, 2026-11-10)
- **Chosen Approach**: separate atomic plugin `~/projects/pi-extension-run-limit` (user prefers one-repo-per-extension). One job: accumulate **LLM WORK TIME** per exchange; past `maxrun` minutes, send ONE steer: `pi.sendMessage({customType:"run-limit-overrun", ...}, {triggerTurn:true, deliverAs:"steer"})`. Work time = (a) model streaming: span between consecutive `message_update` deltas, gaps > 10s (`STALL_GAP_MS`) treated as network stall and dropped, TTFT never counted (first delta starts the tick); (b) tool execution wall time `tool_execution_start`→`tool_execution_end` (includes shell waits); (c) watchdog decision windows (`pi-watchdog:nudge` → `continuation`/`stopped`/`fold`) are FROZEN — time inside neither counts nor resets prior accumulation. No timer. `message_end` (assistant) is an extra fuse checkpoint covering thinking-only stretches with no tools. Verified: 27/27 unit tests, 21 adversarial probes, E2E in real pi (maxrun=1 + two 35s sleeps → exactly one overrun steer in session JSONL).
- **Why accumulation beats wall-clock**: a fuse should measure what the user pays for (model+tool work), and it is immune to the `agent_start`/`message_start` event-order race — neither event touches the accumulator; only a real user `message_start` resets it.
- **Key Changes**:
  - `src/index.ts`: hooks `session_start` (env config), `agent_start` (clock only), `message_start` (reset on real user message only), `tool_execution_start` (fuse check + fire once)
  - `src/config.ts`: strict key=value parser (same style as pi-watchdog), `PI_RUN_LIMIT` env, `maxrun` minutes default 20, `0` disables, `message=` extra order
- **Minimal Code / Command Reference**:
  ```ts
  // work-time accumulator: stream deltas (gap-based), tool spans, watchdog freeze
  pi.on("message_update", (event) => {
    if (firedThisExchange || watchdogFrozen) return;
    const ev = event.assistantMessageEvent;
    if (ev?.type === "start") { lastStreamTick = null; return; } // TTFT not counted
    if (workMs === null) workMs = 0;
    countStreamTime(Date.now()); // gaps > STALL_GAP_MS(10s) dropped as network stall
  });
  pi.on("tool_execution_start", () => { if (watchdogFrozen) return; workMs ??= 0; toolStartedAt = Date.now(); });
  pi.on("tool_execution_end", () => { if (watchdogFrozen) { toolStartedAt = null; return; } if (toolStartedAt) workMs += Date.now() - toolStartedAt; checkFuse(ctx); });
  pi.on("message_end", (e, ctx) => { if (e.message.role === "assistant" && !watchdogFrozen) checkFuse(ctx); });
  // reset ONLY on real user message; watchdog custom types toggle the freeze, never reset
  pi.on("message_start", (event) => {
    if (event.message.role === "custom") {
      const ct = event.message.customType;
      if (ct === "pi-watchdog:nudge") watchdogFrozen = true;
      else if (ct === "pi-watchdog:continuation" || ct === "pi-watchdog:stopped" || ct === "pi-watchdog:fold") watchdogFrozen = false;
      return;
    }
    if (event.message.role !== "user") return;
    if (textOf(event.message).startsWith("[Automated")) return;
    resetExchange(); // workMs=null, latch=false, freeze=false
  });
  ```
  Install: `pi install ~/projects/pi-extension-run-limit`. Daily driver: `PI_WATCHDOG="timeout=5 mode=keep" PI_RUN_LIMIT="maxrun=20"`.
- **Default rationale**: `maxrun=20` sits just above p90 of measured real exchanges (40 sessions, ~90 exchanges) — never interrupts healthy work, catches the 30–80 min runaways. No percentile auto-adaptation: small sample + idle outliers (24h user-away) break it; matches watchdog's "strict, no guessing" philosophy.
- **v3.1 (2026-11-10) — bash subagent-wait exclusion**: a bash command matching `\btmux\s+-L\s+\S*sub\S*\s+wait-for\b` is a delegation wait; skip it like `spawn_sub`. Since `tool_execution_end` events carry NO `args`, `tool_execution_start` records skipped `toolCallId`s in a set and `tool_execution_end` checks/deletes from it. Set is cleared in `resetExchange()`. Narrow regex on purpose: other tmux usage (`new-session`, `kill-session`, quoted socket `'pi-sub'`) still counts — over-counting is the safe direction. Verified: 28/28 tests, tsc + biome clean, 8 independent adversarial probes (id reuse after reset, duplicate end, orphan end, undefined args).

## 4. Hard Constraints for Future AI
- NEVER reset the fire latch or accumulator in `agent_start` — only a real (non-`[Automated`) user `message_start` resets, and pi emits `agent_start` BEFORE that `message_start`, so any clock set in `agent_start` will be wiped by design.
- NEVER check the fuse only on `tool_execution_start` — thinking-only stretches with no tools would be invisible; add the assistant `message_end` checkpoint.
- NEVER count network wait: drop stream gaps > `STALL_GAP_MS` (10s) and never count TTFT (reset `lastStreamTick` on `start` events).
- ALWAYS freeze (not reset) during watchdog decision windows: `pi-watchdog:nudge` freezes stream+tool counting; `continuation`/`stopped`/`fold` unfreeze. Resetting would let a nudge-loop evade the fuse forever (19min→nudge→reset→19min...).
- NEVER send the overrun as a `watchdog_decide` check or own the persistent status bar — plain steer + transient status only, or it conflicts with pi-watchdog.
- ALWAYS send the steer via `deliverAs: "steer"` + `triggerTurn: true` (interrupt mid-run); `followUp` waits for agent settle, `nextTurn` never interrupts.
- NEVER make the plugin's own injected message reset the exchange (prefix all injections with `[Automated`).
- NEVER delegate-exclude by tool NAME alone — subagent waiting happens in later `bash` `tmux -L pi-sub wait-for` calls; match the command shape too.
- ALWAYS track skipped delegation tool calls by `toolCallId` in a set — `tool_execution_end` has no `args`, so end-time name/command matching is impossible.
- ALWAYS regression-test the REAL pi event order (`agent_start` → user `message_start` → tools) — hand-ordered events hid the v2 bug.
- NEVER build prompt-only "don't overthink" mitigations — harness-enforced gates only.
- Prefer `context`-event injection ONLY for soft per-call reminders; for forced checkpoints, interrupt via steer.
