/**
 * Repeated-identical-tool-call detector.
 *
 * Tracks CONSECUTIVE identical calls: same tool name + canonically identical arguments, and
 * requires the results to be byte-identical too. Calibrated on the full local session corpus
 * (2,380 sessions / 427k lines / ~947 MB, streaming scan, no sampling):
 * - Healthy per-session max identical run: p95 = 2, p99 = 3, p99.5 = 4.
 * - Every identical-result run >= 4 in the corpus was a genuine stuck loop (7/7 sessions
 *   inspected; zero false positives). Threshold: 4.
 * - Identical-args runs with DIFFERING results are legitimate (bash exploration re-runs while
 *   output evolves, max observed run 18) — which is why result identity is required, not
 *   args-only matching.
 * - Every identical-ERROR run >= 3 in the corpus was a true loop (39x, 6x, 5x, 4x observed),
 *   so identical error results fire one call earlier: threshold 3.
 * - Control tools (stop_watchdog, watchdog_decide) repeat by design under watchdog nudges —
 *   they are allowlisted by the caller, not here.
 */

import { createHash } from "node:crypto";

interface CallEvent {
	key: string;
	hash: string;
	isError: boolean;
	round: number;
}

/** Recursively key-sort and serialize args so key order differences still match. */
export function canonicalizeArgs(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map(canonicalizeArgs).join(",")}]`;
	const obj = value as Record<string, unknown>;
	return `{${Object.keys(obj)
		.sort()
		.map((k) => `${JSON.stringify(k)}:${canonicalizeArgs(obj[k])}`)
		.join(",")}}`;
}

/** Result identity is compared by hash: results can be tens of KB per call. */
export function hashResult(result: unknown): string {
	const text = typeof result === "string" ? result : (JSON.stringify(result) ?? "");
	return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

export class ToolLoopDetector {
	/** Last completed call event, for run extension comparison. */
	private prev: CallEvent | null = null;
	private runLen = 0;

	/**
	 * Feed one completed tool call; returns the current consecutive-identical run length.
	 * `round` identifies the assistant message the call was emitted in: parallel duplicate
	 * calls inside ONE message are a single model decision, not a repeat, so they never
	 * extend the run (no false fire from one parallel batch).
	 */
	observe(name: string, argsKey: string, resultHash: string, isError: boolean, round: number): number {
		const ev: CallEvent = { key: `${name}\u0000${argsKey}`, hash: resultHash, isError, round };
		if (this.prev && this.prev.key === ev.key) {
			if (ev.round === this.prev.round) return this.runLen;
			this.runLen = ev.hash === this.prev.hash && ev.isError === this.prev.isError ? this.runLen + 1 : 1;
		} else {
			this.runLen = 1;
		}
		this.prev = ev;
		return this.runLen;
	}
}
