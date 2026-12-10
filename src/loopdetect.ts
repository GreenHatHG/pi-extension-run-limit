/**
 * Stuck-thinking-loop detector.
 *
 * Splits streamed thinking into sentence chunks, normalizes them (lowercase, punctuation and
 * whitespace stripped), and counts repeats of the most frequent chunk. Calibrated on ~11.5k real
 * thinking blocks (>= 3k chars) from this user's sessions: healthy p99 = 3 repeats, the true
 * loops all sat at >= 6. Median fire point on real incidents: ~6k chars into the stream.
 */

/** Normalized chunk must be at least this many chars; shorter ones repeat by accident. */
const MIN_CHUNK_CHARS = 12;

/**
 * Chunks must contain at least this many words of >= 3 letters. Pure key:value enumerations
 * (e.g. "recruiting: true" ×6–49 during API-error retry storms, 13 real false positives) have
 * two words; every observed true-loop chunk has three or more. CJK has no spaces: one CJK run
 * of >= 6 chars already carries multi-word content.
 */
const MIN_WORDS = 3;

/** Keep the sentence-split carry buffer bounded even if a "sentence" never terminates. */
const MAX_CARRY_CHARS = 4_000;

/** Stop widening the sample after this many counted chars; keeps counting O(1) per delta. */
const MAX_SAMPLE_CHARS = 200_000;

/** Strip punctuation/whitespace and lowercase so trivial rewording still matches. */
function normalize(sentence: string): string {
	return sentence
		.toLowerCase()
		.replace(/[\s'".,;:!?`*_\-—()[\]{}]/g, "")
		.trim();
}

function qualifies(normalizedChunk: string, raw: string): boolean {
	if (normalizedChunk.length < MIN_CHUNK_CHARS) return false;
	// Count words on the RAW sentence (normalization strips whitespace, which would glue all
	// words into one giant token).
	const words = raw.toLowerCase().match(/[a-z]{3,}/g) ?? [];
	if (words.length >= MIN_WORDS) return true;
	// Scripts without latin words (CJK has no spaces): one CJK run of >= 6 chars carries
	// multi-word content. Other scripts (e.g. Arabic) are not covered — known limitation.
	const cjk = normalizedChunk.match(/[\u4e00-\u9fff]{6,}/g) ?? [];
	return cjk.length > 0;
}

export class ThinkingLoopDetector {
	private readonly maxrep: number;
	private readonly counts = new Map<string, number>();
	/** Sentence text not yet terminated by [.!?。]; flushed once the next delta completes it. */
	private carry = "";
	private total = 0;

	constructor(maxrep: number) {
		this.maxrep = maxrep;
	}

	/** Feed one thinking delta; returns the current max repeat count (0 while disabled). */
	observe(delta: string): number {
		if (this.maxrep <= 0) return 0;
		const buf = this.carry + delta;
		const parts = buf.split(/(?<=[.!?。])\s+/);
		const endsSentence = /(?<=[.!?。])\s+$/.test(buf);
		// The tail part is only complete when the buffer ends on a sentence terminator;
		// otherwise it stays in the carry buffer until a later delta completes it.
		this.carry = endsSentence ? "" : (parts[parts.length - 1] ?? "").slice(-MAX_CARRY_CHARS);
		const complete = endsSentence ? parts : parts.slice(0, -1);
		for (const part of complete) {
			const chunk = normalize(part);
			if (!qualifies(chunk, part)) continue;
			this.total += chunk.length;
			if (this.total > MAX_SAMPLE_CHARS) return this.max();
			this.counts.set(chunk, (this.counts.get(chunk) ?? 0) + 1);
		}
		return this.max();
	}

	private max(): number {
		let max = 0;
		for (const n of this.counts.values()) if (n > max) max = n;
		return max;
	}
}
