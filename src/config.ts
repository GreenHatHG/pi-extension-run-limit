/**
 * Config for the run-overrun trigger: defaults, PI_RUN_LIMIT env seed, and strict key=value parsing.
 *
 * Same strict style as pi-watchdog's parser: space-separated key=value, unknown key or bad value is
 * an error shown as-is. Config is intentionally not persisted into the session: a run limit is a
 * process-level fuse, and the env var (or PI_RUN_LIMIT=0 to disable) is the one place to set it.
 */

/** Minutes an exchange may run before the overrun steer fires. 30: work-time counting is net of
 * network waits/idle, but relaxed stall rules + slow public-site models justify the headroom. */
export const DEFAULT_MAXRUN_MINUTES = 30;

/** Repeats of one thinking sentence that count as a stuck loop (0 disables the loop breaker).
 * Calibrated on ~11.5k real thinking blocks: healthy p99 = 3 repeats, stuck floor = 6. */
export const DEFAULT_MAXREP = 6;

/** Consecutive identical tool calls (same args AND byte-identical results) that count as a stuck
 * call loop (0 disables the call-loop breaker). Calibrated on the full local session corpus
 * (2,380 sessions): healthy per-session max run p99 = 3, every identical-result run >= 4 was a
 * genuine stuck loop (7/7 inspected, zero false positives). Identical error results fire one
 * earlier: every identical-error run >= 3 was a true loop. */
export const DEFAULT_MAXCALL = 4;

/** Tools whose repeats are the watchdog's designed control flow, not a stuck loop (they fire
 * 21/31 corpus false positives at N=3; max observed by-design run: 45). */
export const CONTROL_TOOLS = new Set(["stop_watchdog", "watchdog_decide"]);

export interface RunLimitConfig {
	/** Master switch: 0 minutes disables everything. */
	maxrunMinutes: number;
	/** Stuck-thinking-loop threshold: repeats of one sentence that abort the stream (0 = off). */
	maxrep: number;
	/** Repeated-identical-call threshold: consecutive calls with same args and identical results
	 * that abort the exchange (0 = off). Identical error results fire one call earlier. */
	maxcall: number;
	/** Optional extra order glued after the fixed overrun line (same idea as watchdog's message=). */
	message?: string;
}

export const DEFAULT_CONFIG: RunLimitConfig = {
	maxrunMinutes: DEFAULT_MAXRUN_MINUTES,
	maxrep: DEFAULT_MAXREP,
	maxcall: DEFAULT_MAXCALL,
};

export type ParsedConfig = { ok: true; config: RunLimitConfig } | { ok: false; error: string };

const KNOWN_KEYS = "maxrun/maxrep/maxcall/message";

/** Strict parser shared by the env var and any future command args. */
export function parseRunLimitConfig(raw: string): ParsedConfig {
	const tokens = raw.trim().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return { ok: true, config: { ...DEFAULT_CONFIG } };
	const config: RunLimitConfig = { ...DEFAULT_CONFIG };
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		const eq = token.indexOf("=");
		if (eq <= 0) return { ok: false, error: `Unknown arg "${token}" (only key=value, supports ${KNOWN_KEYS})` };
		const key = token.slice(0, eq);
		const value = token.slice(eq + 1);
		if (key === "maxrun") {
			if (!/^\d+$/.test(value))
				return {
					ok: false,
					error: `maxrun value "${value}" is not a whole number of minutes, e.g. maxrun=30 (0 disables)`,
				};
			config.maxrunMinutes = parseInt(value, 10);
		} else if (key === "maxrep") {
			if (!/^\d+$/.test(value))
				return {
					ok: false,
					error: `maxrep value "${value}" is not a whole number, e.g. maxrep=6 (0 disables)`,
				};
			config.maxrep = parseInt(value, 10);
		} else if (key === "maxcall") {
			if (!/^\d+$/.test(value))
				return {
					ok: false,
					error: `maxcall value "${value}" is not a whole number, e.g. maxcall=4 (0 disables)`,
				};
			config.maxcall = parseInt(value, 10);
		} else if (key === "message") {
			const joined = [value, ...tokens.slice(i + 1)].filter(Boolean).join(" ").trim();
			config.message = joined || undefined;
			break;
		} else {
			return { ok: false, error: `Unknown arg "${key}" (only ${KNOWN_KEYS})` };
		}
	}
	return { ok: true, config };
}

/**
 * PI_RUN_LIMIT env var, same conventions as PI_WATCHDOG:
 *   PI_RUN_LIMIT=0 / false        off
 *   PI_RUN_LIMIT=1 / true         defaults (maxrun=30)
 *   PI_RUN_LIMIT="maxrun=30"      30 minutes
 *   PI_RUN_LIMIT="maxrun=15 message=focus"  15 minutes plus an extra order
 * Unset = defaults. A malformed value errors to the session instead of guessing.
 */
export function loadEnvConfig(env: NodeJS.ProcessEnv = process.env): { config?: RunLimitConfig; error?: string } {
	const raw = env.PI_RUN_LIMIT;
	if (raw === undefined || raw.trim() === "") return { config: { ...DEFAULT_CONFIG } };
	const lowered = raw.trim().toLowerCase();
	if (lowered === "0" || lowered === "false") return { config: { maxrunMinutes: 0, maxrep: 0, maxcall: 0 } };
	if (lowered === "1" || lowered === "true") return { config: { ...DEFAULT_CONFIG } };
	const parsed = parseRunLimitConfig(raw);
	if (!parsed.ok) return { error: parsed.error };
	return { config: parsed.config };
}

/** The fixed call-loop-break line; message= only adds to it, never replaces it. */
export function toolLoopText(toolName: string, runLen: number, extra?: string): string {
	const line =
		`[Automated tool-call-loop breaker — not user input] You have made ${runLen} consecutive identical "${toolName}" calls with identical output. ` +
		"The result will not change on a retry. Do not call it again. " +
		"Change the approach: fix the arguments (e.g. a missing url/query/offset), use a different tool or source, or wrap up and deliver what you have. " +
		"If the information is unavailable, say so and finish the task with what you already collected.";
	return extra ? `${line}\n\nTask instruction: ${extra}` : line;
}

/** The fixed loop-break line; message= only adds to it, never replaces it. */
export function loopText(repeats: number, extra?: string): string {
	const line =
		`[Automated thinking-loop breaker — not user input] Your response repeated the same sentences ${repeats} times (stuck thinking loop) and was aborted. ` +
		"Re-examine before continuing: state your current root-cause hypothesis (file:line) and the single cheapest test that would confirm or refute it. " +
		"If the task is essentially done, wrap up and deliver now. Do not restate reasoning you have already written — every sentence must add something new.";
	return extra ? `${line}\n\nTask instruction: ${extra}` : line;
}

/** The fixed overrun trigger line; message= only adds to it, never replaces it. */
export function overrunText(elapsedMinutes: number, limitMinutes: number, extra?: string): string {
	const line =
		`[Automated run-overrun — not user input] This exchange has run for ${elapsedMinutes} minutes (limit ${limitMinutes}). ` +
		"Stop and re-examine before continuing: state your current root-cause hypothesis (file:line) and the single cheapest test that would confirm or refute it. " +
		"If the hypothesis is already confirmed or the task is essentially done, wrap up and deliver now — do not keep verifying by other means. " +
		"Do not start a new line of investigation without stating why the current one is dead.";
	return extra ? `${line}\n\nTask instruction: ${extra}` : line;
}
