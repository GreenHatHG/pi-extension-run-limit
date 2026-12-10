# pi-extension-run-limit

pi extension: interrupts an over-long exchange with one steer message that forces the AI to re-examine its hypothesis or wrap up.

## Why

Coding agents fail slow: a debugging exchange can grind for 30–80 minutes after the root cause is already known, burning the time on endless "verify the verification". Evidence from real sessions: exchange durations sit at p90 ≈ 12–19 min, max 77 min. The fuse sits at 30 minutes of net work: work-time counting already excludes network waits and idle, but relaxed stall rules plus slow public-site models justify the headroom, and it still catches the 60–80 min runaways.

## What it does

- Tracks each exchange (a real user message → all the work it spawned) with a **work-time fuse**: only time the LLM or tools actually spend counts.
  - Model streaming (thinking, text, tool-call generation): counted via span between consecutive stream deltas; network stalls (gaps > 10s) and TTFT are **not** counted.
  - Tool execution, including shell command waits: counted wall time start→end.
  - Idle time between turns: not counted.
- When accumulated work time passes `maxrun` minutes, sends **one** steer message:
  - interrupt the current turn (queued between tool calls, before the next LLM call),
  - text forces a checkpoint: state the current root-cause hypothesis (file:line) + the single cheapest test, wrap up if done, and never start a new line of investigation without stating why.
- Fires at most once per exchange. Only a new real user message resets the clock.
- Composes with `pi-watchdog`: it sends only a plain steer message (`deliverAs: "steer"`), touches no watchdog state, owns no persistent status line (it shows `⏱ 12m/30m` only while a run is live).
  - If the watchdog is installed, its decision windows are **excluded from work time** (frozen, never reset): from a `pi-watchdog:nudge` until the matching `continuation`/`stopped`/`fold`, neither stream nor tool time counts — the check turn is watchdog overhead, not task work. Without the watchdog, nothing changes.

## Config

`PI_RUN_LIMIT` env var, same strict `key=value` style as `PI_WATCHDOG`:

```
PI_RUN_LIMIT=0                                # off
PI_RUN_LIMIT=1                                # defaults (maxrun=30)
PI_RUN_LIMIT="maxrun=30"                      # 30 minutes
PI_RUN_LIMIT="maxrun=15 message=focus on the diff"
```

Keys: `maxrun` (whole minutes, `0` disables), `message` (extra order glued after the fixed overrun line).

Daily driver together with the watchdog:

```
PI_WATCHDOG="timeout=5 mode=keep" PI_RUN_LIMIT="maxrun=30"
```

## Install

```
pi install ~/projects/pi-extension-run-limit
```

## Tests

```
pnpm test        # vitest
pnpm typecheck   # tsc --noEmit
pnpm check:biome
```
