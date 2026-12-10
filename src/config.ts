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

export interface RunLimitConfig {
	/** Master switch: 0 minutes disables everything. */
	maxrunMinutes: number;
	/** Optional extra order glued after the fixed overrun line (same idea as watchdog's message=). */
	message?: string;
}

export const DEFAULT_CONFIG: RunLimitConfig = {
	maxrunMinutes: DEFAULT_MAXRUN_MINUTES,
};

export type ParsedConfig = { ok: true; config: RunLimitConfig } | { ok: false; error: string };

const KNOWN_KEYS = "maxrun/message";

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
	if (lowered === "0" || lowered === "false") return { config: { maxrunMinutes: 0 } };
	if (lowered === "1" || lowered === "true") return { config: { ...DEFAULT_CONFIG } };
	const parsed = parseRunLimitConfig(raw);
	if (!parsed.ok) return { error: parsed.error };
	return { config: parsed.config };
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
