/**
 * pi-extension-run-limit
 *
 * One job: when an exchange accumulates more than `maxrun` minutes of LLM WORK time, interrupt it
 * once with a plain steer message that forces the AI to re-examine its hypothesis or wrap up.
 * Work time = model streaming (thinking/text/toolcall deltas) + tool execution. Pure network wait
 * (TTFT, stalls between deltas) and idle time between turns do NOT count.
 *
 * Design notes:
 * - Stream time: accumulate on `message_update` deltas; each delta event timestamps "now", so gaps
 *   (network stalls) naturally contribute 0 — we count the span between consecutive deltas, and
 *   drop spans > STALL_GAP_MS as network wait.
 * - Tool time: `tool_execution_start` → `tool_execution_end`.
 * - The fuse spans the whole exchange (multiple agent runs from nudges/steers); it fires once and
 *   only a real user message re-arms it.
 *
 * Trigger evidence: real exchange durations sit at p90 ≈ 12–19 min, max 77 min; only ~7% pass 20 min,
 * so maxrun=20 never interrupts healthy work but catches runaway exchanges.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadEnvConfig, overrunText, type RunLimitConfig } from "./config";

/** Status-bar key (only shown while a run is live and armed; never fights another extension's line). */
const STATUS_KEY = "run-limit";

/**
 * Tools that just wait on another agent (subagent, verifier, advisor); their wall time is not
 * this session's work — the delegate's own session counts itself. Without this a 10-minute
 * spawn_sub wait silently burns 10 minutes of parent fuse time.
 */
const DELEGATION_TOOLS = new Set(["spawn_sub", "web_research", "verification", "advisor"]);

/**
 * Sub-agent results tell the model to wait via a bash call like
 * `tmux -L pi-sub wait-for <name>-done` — that bash wall time is delegation wait too
 * (real case: a 24m29s wait fired a false overrun at 25min).
 */
const SUBAGENT_WAIT_RE = /\btmux\s+-L\s+\S*sub\S*\s+wait-for\b/;

function isDelegationWait(toolName: string, args: unknown): boolean {
	if (DELEGATION_TOOLS.has(toolName)) return true;
	if (toolName === "bash") {
		const command = (args as { command?: unknown } | undefined)?.command;
		if (typeof command === "string" && SUBAGENT_WAIT_RE.test(command)) return true;
	}
	return false;
}

/** tool_execution_end carries no args, so delegation-wait call ids are remembered at start. */
const skippedToolCalls = new Set<string>();

/** Messages the run-limit itself sent; they must not reset the exchange clock. */
const OVERRUN_CUSTOM_TYPE = "run-limit-overrun";

/**
 * A gap between consecutive stream deltas longer than this is network wait, not model work.
 * Real generation emits deltas far more often than every 10s; stalls in real sessions hit 30s+.
 */
const STALL_GAP_MS = 10_000;

export default function runLimitExtension(pi: ExtensionAPI): void {
	let cfg: RunLimitConfig | undefined;
	/** Accumulated work ms of the current exchange; null while idle. */
	let workMs: number | null = null;
	/** Set once an exchange has fired, so a 3-hour exchange gets exactly one interrupt. */
	let firedThisExchange = false;
	/** Timestamp of the last counted stream delta, for gap-based accumulation. */
	let lastStreamTick: number | null = null;
	/** Open tool execution start time, for tool-time accumulation. */
	let toolStartedAt: number | null = null;
	/** Watchdog decision window (nudge → continuation/stopped): stream+tool time is frozen, not reset. */
	let watchdogFrozen = false;

	function resetExchange(): void {
		workMs = null;
		firedThisExchange = false;
		lastStreamTick = null;
		toolStartedAt = null;
		watchdogFrozen = false;
		skippedToolCalls.clear();
	}

	function fmt(min: number): string {
		return min >= 1 ? `${Math.floor(min)}m` : `${Math.round(min * 60)}s`;
	}

	function updateStatus(ctx: ExtensionContext | undefined): void {
		if (!ctx) return;
		try {
			if (!cfg || cfg.maxrunMinutes === 0 || workMs === null) {
				ctx.ui.setStatus(STATUS_KEY, undefined);
				return;
			}
			const elapsedMin = workMs / 60000;
			const armed = firedThisExchange ? " fired" : "";
			ctx.ui.setStatus(STATUS_KEY, `⏱ ${fmt(elapsedMin)}/${fmt(cfg.maxrunMinutes)}${armed}`);
		} catch {
			// No-UI setups like print mode: ignore
		}
	}

	/** Count stream work since the last tick; gaps > STALL_GAP_MS are network wait, dropped. */
	function countStreamTime(now: number): void {
		if (lastStreamTick !== null && workMs !== null) {
			const gap = now - lastStreamTick;
			if (gap <= STALL_GAP_MS) workMs += gap;
		}
		lastStreamTick = now;
	}

	/** Check the fuse; fires at most once per exchange. */
	function checkFuse(ctx: ExtensionContext | undefined): void {
		if (!cfg || cfg.maxrunMinutes === 0 || firedThisExchange || workMs === null) return;
		const elapsedMin = workMs / 60000;
		if (elapsedMin < cfg.maxrunMinutes) {
			updateStatus(ctx);
			return;
		}
		firedThisExchange = true;
		updateStatus(ctx);
		try {
			pi.sendMessage(
				{
					customType: OVERRUN_CUSTOM_TYPE,
					content: overrunText(Math.floor(elapsedMin), cfg.maxrunMinutes, cfg.message),
					display: true,
				},
				{ triggerTurn: true, deliverAs: "steer" },
			);
			ctx?.ui.notify(`run-limit: work time exceeded ${cfg.maxrunMinutes}m, re-examine notice sent`, "warning");
		} catch {
			// A stale session makes every pi call throw; the fuse just stays spent for this exchange.
		}
	}

	pi.on("session_start", (_event, ctx) => {
		const loaded = loadEnvConfig();
		if (loaded.error) {
			ctx.ui.notify(`run-limit: ${loaded.error}`, "error");
			cfg = { maxrunMinutes: 0 };
		} else {
			cfg = loaded.config;
		}
		resetExchange();
		updateStatus(ctx);
	});

	// Stream deltas ARE model work (thinking, text, toolcall generation). We accumulate the span
	// between consecutive deltas; network stalls and TTFT (first delta of a message) add nothing.
	pi.on("message_update", (event) => {
		if (!cfg || cfg.maxrunMinutes === 0 || firedThisExchange || watchdogFrozen) return;
		const ev = event.assistantMessageEvent;
		if (!ev) return;
		if (ev.type === "start") {
			// New LLM response begins: close any previous tick so TTFT is not counted.
			lastStreamTick = null;
			return;
		}
		if (ev.type === "done" || ev.type === "error") {
			countStreamTime(Date.now());
			lastStreamTick = null;
			return;
		}
		if (workMs === null) workMs = 0;
		countStreamTime(Date.now());
	});

	// Tool execution IS work (including shell command waits): count wall time start→end.
	pi.on("tool_execution_start", (event) => {
		if (isDelegationWait(event.toolName, event.args)) {
			skippedToolCalls.add(event.toolCallId);
			return;
		}
		if (!cfg || cfg.maxrunMinutes === 0 || firedThisExchange || watchdogFrozen) return;
		if (workMs === null) workMs = 0;
		toolStartedAt = Date.now();
		// A tool call starting also closes any open stream tick.
		if (lastStreamTick !== null) {
			countStreamTime(toolStartedAt);
			lastStreamTick = null;
		}
	});

	pi.on("tool_execution_end", (event, ctx) => {
		const skipped = skippedToolCalls.delete(event.toolCallId);
		if (skipped) return;
		if (watchdogFrozen) {
			toolStartedAt = null;
			return;
		}
		if (toolStartedAt === null) return;
		if (workMs !== null && !firedThisExchange) workMs += Date.now() - toolStartedAt;
		toolStartedAt = null;
		if (firedThisExchange) return;
		checkFuse(ctx);
	});

	// Fuse checkpoint after each finished assistant message (covers thinking-only stretches that
	// end without tools). Same-exchange runs continue accumulating; only a real user message resets.
	pi.on("message_end", (event, ctx) => {
		if (event.message.role !== "assistant" || watchdogFrozen) return;
		if (firedThisExchange) return;
		checkFuse(ctx);
	});

	// A real user message resets the exchange. Custom messages we sent ourselves must not.
	// Watchdog messages mark the decision window: nudge freezes counting (its check turn is watchdog
	// overhead, not task work); continuation/stopped end the freeze. Accumulated workMs is kept.
	pi.on("message_start", (event, ctx) => {
		if (event.message.role === "custom") {
			const ct = (event.message as { customType?: string }).customType;
			if (ct === "pi-watchdog:nudge") watchdogFrozen = true;
			else if (ct === "pi-watchdog:continuation" || ct === "pi-watchdog:stopped" || ct === "pi-watchdog:fold")
				watchdogFrozen = false;
			return;
		}
		if (event.message.role !== "user") return;
		const content = event.message.content;
		const text = Array.isArray(content)
			? content
					.filter((b): b is { type: "text"; text: string } => b.type === "text")
					.map((b) => b.text)
					.join(" ")
			: typeof content === "string"
				? content
				: "";
		if (text.startsWith("[Automated")) return; // our own and the watchdog's injections
		resetExchange();
		updateStatus(ctx);
	});
}
