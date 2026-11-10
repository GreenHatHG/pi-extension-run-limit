import { describe, expect, it, vi } from "vitest";
import { createMockRuntime, type MockRuntime } from "./helpers/mockPi";

let rt: MockRuntime;

const mod = () => import("../src/index.ts");

async function setup(env: Record<string, string> = {}) {
	rt = createMockRuntime();
	process.env.PI_RUN_LIMIT = env.PI_RUN_LIMIT ?? "";
	if (env.PI_RUN_LIMIT === "") delete process.env.PI_RUN_LIMIT;
	const m = await mod();
	m.default(rt.pi);
	await rt.emit("session_start", { reason: "startup" });
	return m;
}

/** A stream delta event at the current (fake) clock. */
const delta = (type = "thinking_delta") => ({
	type,
	assistantMessageEvent: { type, delta: "x" },
});

/** Simulate a stream that starts now, emits a delta every 500ms, and finishes `spanMs` later. */
async function streamFor(spanMs: number) {
	vi.advanceTimersByTime(1);
	await rt.emit("message_update", delta());
	for (let t = 500; t < spanMs; t += 500) {
		vi.advanceTimersByTime(500);
		await rt.emit("message_update", delta());
	}
	vi.advanceTimersByTime(spanMs % 500);
	await rt.emit("message_update", { type: "done", assistantMessageEvent: { type: "done" } });
	await rt.emit("message_end", { message: { role: "assistant", content: [] } });
}

async function toolFor(spanMs: number) {
	await rt.emit("tool_execution_start", { toolCallId: "t", toolName: "bash", args: {} });
	vi.advanceTimersByTime(spanMs);
	await rt.emit("tool_execution_end", { toolCallId: "t", result: {}, isError: false });
}

describe("run-limit extension", () => {
	it("session_start with no env arms the default limit and clears the status line", async () => {
		await setup();
		expect(rt.statusBars.get("run-limit")).toBeUndefined();
	});

	it("PI_RUN_LIMIT=0 disables everything", async () => {
		await setup({ PI_RUN_LIMIT: "0" });
		vi.useFakeTimers();
		try {
			await streamFor(60 * 60_000);
			expect(rt.sentMessages).toHaveLength(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("a malformed PI_RUN_LIMIT errors and disables the fuse", async () => {
		await setup({ PI_RUN_LIMIT: "bogus" });
		expect(rt.notifications.some((n) => n.kind === "error" && n.msg.includes("run-limit"))).toBe(true);
		vi.useFakeTimers();
		try {
			await streamFor(60 * 60_000);
			expect(rt.sentMessages).toHaveLength(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("thinking-only stream past the limit fires exactly one steer (no tools involved)", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=1" });
		vi.useFakeTimers();
		try {
			await streamFor(61 * 60_000);
			expect(rt.sentMessages).toHaveLength(1);
			const { message, options } = rt.sentMessages[0]!;
			expect(message.customType).toBe("run-limit-overrun");
			expect(message.content).toContain("[Automated run-overrun");
			expect(options).toEqual({ triggerTurn: true, deliverAs: "steer" });
			// more work in the same exchange does not re-fire
			await streamFor(60 * 60_000);
			expect(rt.sentMessages).toHaveLength(1);
			expect(rt.statusBars.get("run-limit")).toContain("fired");
		} finally {
			vi.useRealTimers();
		}
	});

	it("tool execution time counts toward the limit, including shell waits", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=1" });
		vi.useFakeTimers();
		try {
			await toolFor(61 * 60_000);
			expect(rt.sentMessages).toHaveLength(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("REGRESSION (2026-11-10 fund-trading-demo session): a bash tmux wait-for on a sub-agent does not count", async () => {
		// web_research returns instantly, but the model then blocks in bash:
		//   tmux -L pi-sub wait-for research-...-done  (timeout 1800)
		// That wait lasted 24m29s and fired a false 25min overrun.
		await setup({ PI_RUN_LIMIT: "maxrun=1" });
		vi.useFakeTimers();
		try {
			await rt.emit("tool_execution_start", {
				toolCallId: "w",
				toolName: "bash",
				args: { command: 'tmux -L pi-sub wait-for research-abc-done 2>&1; echo "exit=$?"', timeout: 1800 },
			});
			vi.advanceTimersByTime(30 * 60_000); // 30min of sub-agent wait
			await rt.emit("tool_execution_end", { toolCallId: "w", result: {}, isError: false });
			expect(rt.sentMessages).toHaveLength(0);

			// a regular bash call afterwards still counts
			await toolFor(61 * 60_000);
			expect(rt.sentMessages).toHaveLength(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("network stalls do not count: gaps over 10s between deltas are dropped", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=1" });
		vi.useFakeTimers();
		try {
			// 5 minutes of 20s-gapped deltas = 0 counted work (every gap > 10s stall threshold)
			vi.advanceTimersByTime(1);
			await rt.emit("message_update", delta());
			for (let i = 0; i < 15; i++) {
				vi.advanceTimersByTime(20_000);
				await rt.emit("message_update", delta());
			}
			await rt.emit("message_end", { message: { role: "assistant", content: [] } });
			expect(rt.sentMessages).toHaveLength(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("TTFT (wait before the first delta) does not count", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=1" });
		vi.useFakeTimers();
		try {
			// 10 minutes of stall before the first delta, then a short burst
			vi.advanceTimersByTime(10 * 60_000);
			await rt.emit("message_update", { type: "start", assistantMessageEvent: { type: "start" } });
			await streamFor(30_000);
			expect(rt.sentMessages).toHaveLength(0);
			// only the 30s of real generation counted, not the 10min TTFT
			expect(rt.statusBars.get("run-limit")).toContain("30s/1m");
		} finally {
			vi.useRealTimers();
		}
	});

	it("REGRESSION (real pi event order): agent_start -> message_start(user) -> tool_execution_start still fires", async () => {
		// pi emits agent_start BEFORE the user message_start that triggered it. The old code set
		// exchangeStartedAt on agent_start and immediately wiped it on message_start -> fuse never armed.
		// New model accumulates work, so this order must still fire.
		await setup({ PI_RUN_LIMIT: "maxrun=1" });
		vi.useFakeTimers();
		try {
			// real order: agent_start fires first (pi bundle: emit agent_start, then message_start)
			await rt.emit("agent_start", {});
			await rt.emit("message_start", {
				message: { role: "user", content: [{ type: "text", text: "please debug this" }] },
			});
			await toolFor(61 * 60_000);
			expect(rt.sentMessages).toHaveLength(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("a real user message resets accumulated work; watchdog-steered runs keep accumulating", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=1" });
		vi.useFakeTimers();
		try {
			await streamFor(50 * 60_000);
			expect(rt.sentMessages).toHaveLength(1); // fired at 50min
			// watchdog nudge: new agent run, but the "user" message is an automated injection
			await rt.emit("message_start", {
				message: { role: "user", content: [{ type: "text", text: "[Automated watchdog check] keep going" }] },
			});
			await streamFor(50 * 60_000);
			// fuse already spent this exchange -> still exactly one
			expect(rt.sentMessages).toHaveLength(1);

			// a real user message resets everything
			await rt.emit("message_start", {
				message: { role: "user", content: [{ type: "text", text: "new question from me" }] },
			});
			await streamFor(30_000);
			expect(rt.sentMessages).toHaveLength(1); // still one; new exchange only 30s of work
		} finally {
			vi.useRealTimers();
		}
	});

	it("stream time and tool time accumulate across the same exchange", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=1" });
		vi.useFakeTimers();
		try {
			await streamFor(40 * 60_000);
			await toolFor(40 * 60_000);
			// 80min combined > 1min limit, fired at tool end (crossing happened mid-tool)
			expect(rt.sentMessages).toHaveLength(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("short healthy work never fires and status shows live progress", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=20" });
		vi.useFakeTimers();
		try {
			await streamFor(30_000);
			await toolFor(10_000);
			expect(rt.sentMessages).toHaveLength(0);
			expect(rt.statusBars.get("run-limit")).toContain("0s/20m");
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("run-limit watchdog-freeze semantics", () => {
	it("REGRESSION: time inside the watchdog decision window (nudge → continuation) is excluded, not reset", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=70" });
		vi.useFakeTimers();
		try {
			await streamFor(30 * 60_000); // 30min real work
			// watchdog nudge opens the decision window; its check turn burns 30min of generation
			await rt.emit("message_start", {
				message: { role: "custom", customType: "pi-watchdog:nudge", content: "check", display: true },
			});
			await streamFor(30 * 60_000);
			// continuation closes the window: real work resumes
			await rt.emit("message_start", {
				message: { role: "custom", customType: "pi-watchdog:continuation", content: "keep going", display: true },
			});
			await streamFor(45 * 60_000); // 75min counted (nudge turn excluded) >= 70min -> fires
			expect(rt.sentMessages).toHaveLength(1);
			const content = rt.sentMessages[0]!.message.content as string;
			// counted work = 30 + 45 = 75min, nudge turn's 30min excluded
			const m75 = Number(content.match(/run for (\d+) minutes/)![1]);
			expect(m75).toBeGreaterThanOrEqual(70);
			expect(m75).toBeLessThanOrEqual(76);
		} finally {
			vi.useRealTimers();
		}
	});

	it("nudge does not reset accumulated work; stopped also unfreezes", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=65" });
		vi.useFakeTimers();
		try {
			await streamFor(30 * 60_000);
			await rt.emit("message_start", {
				message: { role: "custom", customType: "pi-watchdog:nudge", content: "check", display: true },
			});
			await streamFor(90 * 60_000); // frozen, no accumulation
			await rt.emit("message_start", {
				message: { role: "custom", customType: "pi-watchdog:stopped", content: "", display: true },
			});
			await streamFor(40 * 60_000); // 70min counted (frozen turn excluded) >= 65 -> fires
			expect(rt.sentMessages).toHaveLength(1);
			const m70 = Number((rt.sentMessages[0]!.message.content as string).match(/run for (\d+) minutes/)![1]);
			expect(m70).toBeGreaterThanOrEqual(65);
			expect(m70).toBeLessThanOrEqual(71);
		} finally {
			vi.useRealTimers();
		}
	});

	it("tool calls inside the decision window do not count", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=60" });
		vi.useFakeTimers();
		try {
			await streamFor(30 * 60_000);
			await rt.emit("message_start", {
				message: { role: "custom", customType: "pi-watchdog:nudge", content: "check", display: true },
			});
			await toolFor(90 * 60_000); // frozen -> not counted
			await rt.emit("message_start", {
				message: { role: "custom", customType: "pi-watchdog:continuation", content: "go", display: true },
			});
			await streamFor(35 * 60_000); // 65min counted >= 60 -> fires
			expect(rt.sentMessages).toHaveLength(1);
			const m65 = Number((rt.sentMessages[0]!.message.content as string).match(/run for (\d+) minutes/)![1]);
			expect(m65).toBeGreaterThanOrEqual(60);
			expect(m65).toBeLessThanOrEqual(66);
		} finally {
			vi.useRealTimers();
		}
	});
});
