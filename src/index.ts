/**
 * pi-extension-run-limit
 *
 * One job: when an exchange accumulates more than `maxrun` minutes of LLM WORK time, interrupt it
 * with a plain steer message that forces the AI to re-examine its hypothesis or wrap up, aborting
 * the stuck run if needed. Work time = model streaming (thinking/text/toolcall generation) + tool
 * execution. Pure network wait (TTFT, dead-stream stalls) and idle time between turns do NOT count.
 *
 * Counting model (single 1s tick; events only maintain liveness markers, never write time):
 * - workMs   confirmed work: exact tool spans (event start→end) + settled stream spans.
 * - pending  unconfirmed stream time of the current inter-delta gap; a delta or stream end
 *            confirms it (commits into workMs), a gap over STALL_GAP_MS voids it (set to 0).
 * - The fuse fires from CONFIRMED work only: workMs + the open tool span (so hung tools with no
 *            end event still trip it). Pending NEVER fires the fuse — a dead stream's pending is
 *            voided at STALL_GAP_MS, so firing on pending would abort on pure network wait.
 * - TTFT is excluded: stream counting arms on the first content delta, not on stream start.
 * - Fires at most 2 times per exchange: first after maxrun of net work, second after another
 *            maxrun of net work. A real user message resets everything.
 *
 * Why no threshold lower than 60s: research shows multi-second gaps are usually server-side work
 * (prefill–decode interference, reasoning summaries arriving seconds apart, tool-arg generation),
 * not network. Only the implausible tail (dead connections) is treated as a stall.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CONTROL_TOOLS, loadEnvConfig, loopText, overrunText, type RunLimitConfig, toolLoopText } from "./config";
import { ThinkingLoopDetector } from "./loopdetect";
import { canonicalizeArgs, hashResult, ToolLoopDetector } from "./toolloop";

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
 * A gap between consecutive stream deltas longer than this is a dead stream (network stall),
 * not model work: the gap's pending time is voided. Deliberately high — documented model-side
 * pauses (reasoning summaries, tool-arg generation, server prefill interference) stay counted.
 */
const STALL_GAP_MS = 60_000;

/** Timer tick. Worst-case fire latency after a crossing; short enough for a 20min fuse. */
const TICK_MS = 1_000;

/** Max fuse fires per exchange (each after maxrun of net work since the previous fire). */
const MAX_FIRES = 2;

/** Custom message type for the loop breaker's steer (loop breaker has its own latch). */
const LOOP_CUSTOM_TYPE = "run-limit-loop";

/** Custom message type for the repeated-call breaker (its own latch, same exchange semantics). */
const TOOL_LOOP_CUSTOM_TYPE = "run-limit-tool-loop";

export default function runLimitExtension(pi: ExtensionAPI): void {
	let cfg: RunLimitConfig | undefined;
	/** Confirmed work ms of the current exchange; null while idle (no work seen yet). */
	let workMs: number | null = null;
	/** Unconfirmed stream ms of the current inter-delta gap. */
	let pendingMs = 0;
	/** Timestamp of the last stream delta; armed stream only. */
	let lastStreamTick: number | null = null;
	/** Open non-delegation tool execution start time; null when no tool is open. */
	let toolStartedAt: number | null = null;
	/** Fires used this exchange; a real user message resets. */
	let fires = 0;
	/** Steers waiting for the aborted run to settle; delivered on agent_settled. */
	const pendingSteers: Array<{ customType: string; content: string }> = [];
	/** effective reading at the last fire; the next fire needs maxrun of net work past it. */
	let lastFireMark = 0;
	/** Watchdog decision window (nudge → continuation/stopped): counting is frozen, not reset. */
	let watchdogFrozen = false;
	/** Stuck-thinking-loop detector for the current assistant message; null while idle. */
	let loopDetector: ThinkingLoopDetector | null = null;
	/** Fires used by the loop breaker this exchange (its own latch, independent of the fuse). */
	let loopFires = 0;
	/** Repeated-identical-call detector; reset on a real user message, latched per exchange. */
	let toolLoop = new ToolLoopDetector();
	/** Monotonic round counter: parallel duplicates inside one assistant message count once. */
	let toolRound = 0;
	/** Calls in flight (start seen, end not yet); keyed by toolCallId. */
	const inFlight = new Map<string, { name: string; argsKey: string; round: number }>();
	/** Fires used by the call-loop breaker this exchange (its own latch). */
	let toolLoopFires = 0;
	/** The 1s tick; started at session_start, runs for the whole session. */
	let tick: ReturnType<typeof setInterval> | undefined;
	/** Last tick timestamp, for dt. */
	let lastTickAt = 0;

	function resetExchange(): void {
		workMs = null;
		pendingMs = 0;
		lastStreamTick = null;
		toolStartedAt = null;
		fires = 0;
		lastFireMark = 0;
		pendingSteers.length = 0;
		watchdogFrozen = false;
		loopDetector = null;
		loopFires = 0;
		toolLoop = new ToolLoopDetector();
		toolRound = 0;
		inFlight.clear();
		toolLoopFires = 0;
		skippedToolCalls.clear();
	}

	function fmt(min: number): string {
		return min >= 1 ? `${Math.floor(min)}m` : `${Math.round(min * 60)}s`;
	}

	/** Work time the fuse may act on: committed spans + the open tool span (hung tools included). */
	function confirmedMs(): number {
		return (workMs ?? 0) + (toolStartedAt !== null ? Date.now() - toolStartedAt : 0);
	}

	function displayMs(): number {
		return confirmedMs() + pendingMs;
	}

	function updateStatus(ctx: ExtensionContext | undefined): void {
		if (!ctx) return;
		try {
			if (!cfg || cfg.maxrunMinutes === 0 || displayMs() === 0) {
				ctx.ui.setStatus(STATUS_KEY, undefined);
				return;
			}
			const armed = fires > 0 ? " fired" : "";
			ctx.ui.setStatus(STATUS_KEY, `⏱ ${fmt(displayMs() / 60000)}/${fmt(cfg.maxrunMinutes)}${armed}`);
		} catch {
			// No-UI setups like print mode: ignore
		}
	}

	/** Commit the pending gap into confirmed work (a delta or stream end confirmed it). */
	function commitPending(): void {
		if (pendingMs <= 0) return;
		if (workMs === null) workMs = 0;
		workMs += pendingMs;
		pendingMs = 0;
	}

	/** Queue an abort steer; delivered on agent_settled, after the aborted run has torn down. */
	function queueSteer(customType: string, content: string): void {
		pendingSteers.push({ customType, content });
	}

	/** Re-send the queued steers once the run has settled.
	 *
	 * Why not sendMessage(deliverAs: "steer") right after ctx.abort(): the abort tears the whole
	 * run down; the steer is delivered into context by the aborting loop, but the still-aborted
	 * signal kills the response turn it triggers — the session then goes idle with the steer
	 * unanswered (real case 2026-12-11 floor-gold session: overrun custom_message at
	 * 00:39:10.168, assistant stopReason "aborted" 2ms later, then dead until the user typed
	 * manually). Re-sending after settle with triggerTurn starts a fresh run with a clean abort
	 * controller, so the model actually answers.
	 */
	function deliverPendingSteers(): void {
		if (pendingSteers.length === 0) return;
		const queued = pendingSteers.splice(0);
		for (const { customType, content } of queued) {
			try {
				pi.sendMessage({ customType, content, display: true }, { triggerTurn: true });
			} catch {
				// Stale session makes every pi call throw; the fuse just stays spent for this fire.
			}
		}
	}

	function tickOnce(): void {
		const now = Date.now();
		const dt = now - lastTickAt;
		lastTickAt = now;
		if (!cfg || cfg.maxrunMinutes === 0 || watchdogFrozen) return;
		if (lastStreamTick !== null) {
			const gap = now - lastStreamTick;
			if (gap <= STALL_GAP_MS) pendingMs += dt;
			else pendingMs = 0; // dead stream: void the whole gap's pending time
		}
		// Fire decision from confirmed work only — pending is excluded (see header note).
		if (fires < MAX_FIRES) {
			const confirmed = confirmedMs();
			if (confirmed - lastFireMark >= cfg.maxrunMinutes * 60_000) {
				fires++;
				lastFireMark = confirmed;
				try {
					ctxAbort();
					queueSteer(OVERRUN_CUSTOM_TYPE, overrunText(Math.floor(confirmed / 60000), cfg.maxrunMinutes, cfg.message));
				} catch {
					// A stale session makes every pi call throw; the fuse just stays spent for this fire.
				}
			}
		}
		updateStatus(currentCtx);
	}

	/** Abort needs a live ctx; event handlers each get one, the tick does not. */
	let currentCtx: ExtensionContext | undefined;
	function ctxAbort(): void {
		try {
			currentCtx?.abort();
			currentCtx?.ui.notify(
				`run-limit: work time exceeded ${cfg?.maxrunMinutes}m, run aborted and re-examine notice sent`,
				"warning",
			);
		} catch {
			// Stale session: nothing to abort into.
		}
	}

	pi.on("session_start", (_event, ctx) => {
		currentCtx = ctx;
		const loaded = loadEnvConfig();
		if (loaded.error) {
			ctx.ui.notify(`run-limit: ${loaded.error}`, "error");
			cfg = { maxrunMinutes: 0, maxrep: 0, maxcall: 0 };
		} else {
			cfg = loaded.config;
		}
		resetExchange();
		lastTickAt = Date.now();
		if (tick) clearInterval(tick);
		tick = setInterval(tickOnce, TICK_MS);
		tick.unref?.();
		tickOnce(); // evaluate once immediately so tests via advanceTimersByTime(1) see state
		updateStatus(ctx);
	});

	pi.on("agent_settled", () => {
		deliverPendingSteers();
	});

	// Stream deltas are liveness markers. First delta arms stream counting (TTFT excluded);
	// each delta confirms the previous gap's pending time. No time is written here.
	pi.on("message_update", (event) => {
		if (!cfg || cfg.maxrunMinutes === 0) return;
		const ev = event.assistantMessageEvent;
		if (!ev) return;
		if (ev.type === "start") {
			lastStreamTick = null; // TTFT: nothing counts until the first content delta
			pendingMs = 0;
			loopDetector = cfg.maxrep > 0 && loopFires < 1 ? new ThinkingLoopDetector(cfg.maxrep) : null;
			toolRound++; // every new assistant message starts a new call round
			return;
		}
		if (ev.type === "done" || ev.type === "error") {
			commitPending();
			lastStreamTick = null;
			loopDetector = null;
			return;
		}
		// Content delta: if this is the first, arm; otherwise confirm the gap that just ended.
		if (lastStreamTick === null) {
			pendingMs = 0;
		} else {
			commitPending();
		}
		lastStreamTick = Date.now();
		checkThinkingLoop(ev, currentCtx);
	});

	/** Abort + steer once the current stream's thinking repeats one sentence too often. */
	function checkThinkingLoop(ev: { type: string; delta?: string }, ctx: ExtensionContext | undefined): void {
		if (!loopDetector || ev.type !== "thinking_delta" || typeof ev.delta !== "string") return;
		const repeats = loopDetector.observe(ev.delta);
		if (repeats < (cfg?.maxrep ?? Infinity)) return;
		loopFires++;
		loopDetector = null; // one break per message; exchange latch keeps the total at 1
		try {
			ctx?.abort();
			queueSteer(LOOP_CUSTOM_TYPE, loopText(repeats, cfg?.message));
			ctx?.ui.notify(`run-limit: stuck thinking loop detected (${repeats} repeats), aborted`, "warning");
		} catch {
			// Stale session: the abort already happened or nothing was running.
		}
	}

	// Tool execution is work with exact event boundaries: start→end span is added once, on end.
	pi.on("tool_execution_start", (event) => {
		if (isDelegationWait(event.toolName, event.args)) {
			skippedToolCalls.add(event.toolCallId);
			return;
		}
		inFlight.set(event.toolCallId, {
			name: event.toolName,
			argsKey: canonicalizeArgs(event.args),
			round: toolRound,
		});
		if (!cfg || cfg.maxrunMinutes === 0 || watchdogFrozen) return;
		toolStartedAt = Date.now();
	});

	pi.on("tool_execution_end", (event, ctx) => {
		const skipped = skippedToolCalls.delete(event.toolCallId);
		const flight = inFlight.get(event.toolCallId);
		inFlight.delete(event.toolCallId);
		if (skipped) return;
		if (flight) checkToolLoop(event, flight, ctx);
		// A tool open across the freeze was already committed at nudge time; toolStartedAt is null.
		if (toolStartedAt === null) return;
		if (workMs === null) workMs = 0;
		workMs += Date.now() - toolStartedAt;
		toolStartedAt = null;
		updateStatus(ctx);
	});

	/** Abort + steer once the same call repeats with identical output (stuck retry loop). */
	function checkToolLoop(
		event: { toolName: string; result: unknown; isError: boolean },
		flight: { name: string; argsKey: string; round: number },
		ctx: ExtensionContext | undefined,
	): void {
		if (!cfg || cfg.maxcall === 0 || toolLoopFires > 0) return;
		if (CONTROL_TOOLS.has(event.toolName)) return;
		// Same call with a DIFFERENT error flag is progress (retry now failing or now succeeding),
		// so it cannot extend the run — the detector compares isError too.
		const runLen = toolLoop.observe(
			flight.name,
			flight.argsKey,
			hashResult(event.result),
			event.isError === true,
			flight.round,
		);
		// Identical error results are pure waste earlier than identical success results
		// (calibration: every identical-error run >= 3 was a true loop).
		const threshold = event.isError ? Math.max(cfg.maxcall - 1, 2) : cfg.maxcall;
		if (runLen < threshold) return;
		toolLoopFires++;
		try {
			ctx?.abort();
			queueSteer(TOOL_LOOP_CUSTOM_TYPE, toolLoopText(flight.name, runLen, cfg.message));
			ctx?.ui.notify(`run-limit: repeated identical "${flight.name}" call x${runLen}, aborted`, "warning");
		} catch {
			// Stale session: the abort already happened or nothing was running.
		}
	}

	// Fuse checkpoint after each finished assistant message: covers streams that end mid-budget
	// so the status/fuse reflects the committed total promptly. Same-exchange runs continue
	// accumulating; only a real user message resets.
	pi.on("message_end", (event, ctx) => {
		if (event.message.role !== "assistant") return;
		updateStatus(ctx);
	});

	// A real user message resets the exchange. Custom messages we sent ourselves must not.
	// Watchdog messages mark the decision window: nudge freezes counting (its check turn is
	// watchdog overhead, not task work); continuation/stopped/fold end the freeze.
	pi.on("message_start", (event, ctx) => {
		currentCtx = ctx;
		if (event.message.role === "custom") {
			const ct = (event.message as { customType?: string }).customType;
			if (ct === "pi-watchdog:nudge") {
				watchdogFrozen = true;
				// An open tool's pre-freeze elapsed time is real work: commit it now. Nulling
				// toolStartedAt also makes its later end event a no-op, so the frozen span
				// (watchdog overhead, not task work) never lands in workMs.
				if (toolStartedAt !== null) {
					if (workMs === null) workMs = 0;
					workMs += Date.now() - toolStartedAt;
					toolStartedAt = null;
				}
			} else if (ct === "pi-watchdog:continuation" || ct === "pi-watchdog:stopped" || ct === "pi-watchdog:fold")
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
