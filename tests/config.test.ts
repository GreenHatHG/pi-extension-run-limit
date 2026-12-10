import { describe, expect, it } from "vitest";
import {
	DEFAULT_MAXREP,
	DEFAULT_MAXRUN_MINUTES,
	loadEnvConfig,
	loopText,
	overrunText,
	parseRunLimitConfig,
} from "../src/config";

describe("parseRunLimitConfig", () => {
	it("empty input gives defaults", () => {
		const r = parseRunLimitConfig("");
		expect(r.ok && r.config).toEqual({ maxrunMinutes: DEFAULT_MAXRUN_MINUTES, maxrep: DEFAULT_MAXREP });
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
});

describe("loadEnvConfig", () => {
	it("unset env gives defaults", () => {
		expect(loadEnvConfig({}).config).toEqual({ maxrunMinutes: DEFAULT_MAXRUN_MINUTES, maxrep: DEFAULT_MAXREP });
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
