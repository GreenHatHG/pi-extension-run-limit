import { describe, expect, it } from "vitest";
import {
	DEFAULT_MAXCALL,
	DEFAULT_MAXREP,
	DEFAULT_MAXRUN_MINUTES,
	loadEnvConfig,
	loopText,
	overrunText,
	parseRunLimitConfig,
	toolLoopText,
} from "../src/config";

describe("parseRunLimitConfig", () => {
	it("empty input gives defaults", () => {
		const r = parseRunLimitConfig("");
		expect(r.ok && r.config).toEqual({
			maxrunMinutes: DEFAULT_MAXRUN_MINUTES,
			maxrep: DEFAULT_MAXREP,
			maxcall: DEFAULT_MAXCALL,
		});
	});

	it("maxrun=30 sets minutes", () => {
		const r = parseRunLimitConfig("maxrun=30");
		expect(r.ok && r.config.maxrunMinutes).toBe(30);
	});

	it("maxrun=0 is kept as the disable value", () => {
		const r = parseRunLimitConfig("maxrun=0");
		expect(r.ok && r.config.maxrunMinutes).toBe(0);
	});

	it("negative or non-numeric maxrun is a strict error, not a guess", () => {
		expect(parseRunLimitConfig("maxrun=-5").ok).toBe(false);
		expect(parseRunLimitConfig("maxrun=abc").ok).toBe(false);
	});

	it("message= glues the rest of the line", () => {
		const r = parseRunLimitConfig("maxrun=15 message=focus on the diff");
		expect(r.ok && r.config.maxrunMinutes).toBe(15);
		expect(r.ok && r.config.message).toBe("focus on the diff");
	});

	it("unknown keys are rejected", () => {
		expect(parseRunLimitConfig("timeout=5").ok).toBe(false);
	});

	it("maxrep parses; 0 is kept as the disable value", () => {
		const r8 = parseRunLimitConfig("maxrep=8");
		const r0 = parseRunLimitConfig("maxrep=0");
		expect(r8.ok && r8.config.maxrep).toBe(8);
		expect(r0.ok && r0.config.maxrep).toBe(0);
		expect(parseRunLimitConfig("maxrep=abc").ok).toBe(false);
	});

	it("maxcall parses; 0 is kept as the disable value", () => {
		const r6 = parseRunLimitConfig("maxcall=6");
		const r0 = parseRunLimitConfig("maxcall=0");
		expect(r6.ok && r6.config.maxcall).toBe(6);
		expect(r0.ok && r0.config.maxcall).toBe(0);
		expect(parseRunLimitConfig("maxcall=abc").ok).toBe(false);
	});
});

describe("loadEnvConfig", () => {
	it("unset env gives defaults", () => {
		expect(loadEnvConfig({}).config).toEqual({
			maxrunMinutes: DEFAULT_MAXRUN_MINUTES,
			maxrep: DEFAULT_MAXREP,
			maxcall: DEFAULT_MAXCALL,
		});
	});

	it("0/false disables", () => {
		expect(loadEnvConfig({ PI_RUN_LIMIT: "0" }).config?.maxrunMinutes).toBe(0);
		expect(loadEnvConfig({ PI_RUN_LIMIT: "false" }).config?.maxrunMinutes).toBe(0);
	});

	it("1/true gives defaults", () => {
		expect(loadEnvConfig({ PI_RUN_LIMIT: "1" }).config?.maxrunMinutes).toBe(DEFAULT_MAXRUN_MINUTES);
	});

	it("key=value form parses", () => {
		expect(loadEnvConfig({ PI_RUN_LIMIT: "maxrun=30" }).config?.maxrunMinutes).toBe(30);
	});

	it("malformed values return an error", () => {
		expect(loadEnvConfig({ PI_RUN_LIMIT: "bogus" }).error).toBeDefined();
	});
});

describe("loopText", () => {
	it("names the repeat count and demands a hypothesis checkpoint", () => {
		const t = loopText(6);
		expect(t).toContain("6 times");
		expect(t).toContain("hypothesis");
		expect(t).toContain("[Automated thinking-loop breaker");
	});

	it("appends the extra order when given", () => {
		expect(loopText(6, "focus")).toContain("Task instruction: focus");
	});
});

describe("toolLoopText", () => {
	it("names the tool, the run length, and demands an approach change", () => {
		const t = toolLoopText("get_search_content", 4);
		expect(t).toContain("4 consecutive identical");
		expect(t).toContain('"get_search_content"');
		expect(t).toContain("Do not call it again");
		expect(t).toContain("[Automated tool-call-loop breaker");
	});

	it("appends the extra order when given", () => {
		expect(toolLoopText("bash", 4, "focus")).toContain("Task instruction: focus");
	});
});

describe("overrunText", () => {
	it("names elapsed and limit minutes and demands a hypothesis", () => {
		const t = overrunText(22, 20);
		expect(t).toContain("22 minutes");
		expect(t).toContain("limit 20");
		expect(t).toContain("hypothesis");
		expect(t).toContain("[Automated run-overrun");
	});

	it("appends the extra order when given", () => {
		expect(overrunText(22, 20, "focus")).toContain("Task instruction: focus");
	});
});
