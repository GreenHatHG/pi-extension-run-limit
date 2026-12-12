import { describe, expect, it, vi } from "vitest";
import { createMockRuntime, type MockRuntime } from "./helpers/mockPi";

let rt: MockRuntime;

const mod = () => import("../src/index.ts");

/** Fake timers MUST be active before setup(): session_start arms the 1s tick interval. */
async function setup(env: Record<string, string> = {}) {
	vi.useFakeTimers();
	rt = createMockRuntime();
	process.env.PI_RUN_LIMIT = env.PI_RUN_LIMIT ?? "";
	if (env.PI_RUN_LIMIT === "") delete process.env.PI_RUN_LIMIT;
	const m = await mod();
	m.default(rt.pi);
	await rt.emit("session_start", { reason: "startup" });
	return m;
}

function teardown() {
	vi.useRealTimers();
}

/** A stream delta event at the current (fake) clock. */
const delta = (type = "thinking_delta") => ({
	type,
	assistantMessageEvent: { type, delta: "x" },
});

/** Simulate a stream that emits a delta every 500ms and finishes `spanMs` later. */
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

async function toolFor(spanMs: number, name = "bash", args: unknown = {}) {
	await rt.emit("tool_execution_start", { toolCallId: "t", toolName: name, args });
	vi.advanceTimersByTime(spanMs);
	await rt.emit("tool_execution_end", { toolCallId: "t", result: {}, isError: false });
}

/** The run settles after an abort; the queued steer is delivered then. */
async function settle() {
	await rt.emit("agent_settled", { aborted: true });
}

describe("run-limit extension", () => {
	it("session_start with no env arms the default limit and clears the status line", async () => {
		await setup();
		expect(rt.statusBars.get("run-limit")).toBeUndefined();
	});

	it("PI_RUN_LIMIT=0 disables everything", async () => {
		await setup({ PI_RUN_LIMIT: "0" });
		await streamFor(60 * 60_000);
		expect(rt.sentMessages).toHaveLength(0);
		teardown();
	});

	it("a malformed PI_RUN_LIMIT errors and disables the fuse", async () => {
		await setup({ PI_RUN_LIMIT: "bogus" });
		expect(rt.notifications.some((n) => n.kind === "error" && n.msg.includes("run-limit"))).toBe(true);
		await streamFor(60 * 60_000);
		expect(rt.sentMessages).toHaveLength(0);
		teardown();
	});

	it("thinking-only stream past the limit aborts and fires; re-arms once after another maxrun of work", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=1" });
		await streamFor(61 * 60_000);
		// two fires inside one 61min stream: at 1min and 2min of net work (max 2 per exchange)
		await settle();
		expect(rt.sentMessages).toHaveLength(2);
		const { message, options } = rt.sentMessages[0]!;
		expect(message.customType).toBe("run-limit-overrun");
		expect(message.content).toContain("[Automated run-overrun");
		expect(options).toEqual({ triggerTurn: true });
		expect(rt.aborts).toHaveLength(2); // the stuck streams were aborted

		// REGRESSION (2026-12-11 floor-gold session): the steer sent right after ctx.abort() was
		// swallowed by the aborting run — the session went idle and never continued. Now the
		// steer is held back until the aborted run settles, then delivered via triggerTurn.

		// spent: a third maxrun of work does not fire again
		await streamFor(61 * 60_000);
		await settle();
		expect(rt.sentMessages).toHaveLength(2);
		expect(rt.statusBars.get("run-limit")).toContain("fired");
		teardown();
	});

	it("REGRESSION (2026-12-11 floor-gold): the steer is held until agent_settled, not sent into the aborting run", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=1" });
		// a fire mid-stream: the steer must NOT be sent while the run is still alive
		await streamFor(120_000);
		// the stream ended but the aborted run has not settled yet: nothing delivered
		expect(rt.sentMessages).toHaveLength(0);
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		const { message, options } = rt.sentMessages[0]!;
		expect(message.customType).toBe("run-limit-overrun");
		expect(options).toEqual({ triggerTurn: true });
		// a second settle delivers nothing more
		await rt.emit("agent_settled", { aborted: true });
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		teardown();
	});

	it("tool execution time counts toward the limit, including shell waits", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=1" });
		await toolFor(61 * 60_000);
		// a hung tool is caught by the tick's open-span check; the second fire at +1min net
		// work also lands while the tool is still open
		await settle();
		expect(rt.sentMessages).toHaveLength(2);
		expect(rt.aborts).toHaveLength(2);
		teardown();
	});

	it("REGRESSION (2026-11-10 fund-trading-demo session): a bash tmux wait-for on a sub-agent does not count", async () => {
		// web_research returns instantly, but the model then blocks in bash:
		//   tmux -L pi-sub wait-for research-...-done  (timeout 1800)
		// That wait lasted 24m29s and fired a false 25min overrun.
		await setup({ PI_RUN_LIMIT: "maxrun=1" });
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
		// hung-tool open span + event span both land: fires at 1min and 2min net work
		await settle();
		expect(rt.sentMessages).toHaveLength(2);
		teardown();
	});

	it("REGRESSION (real pi event order): agent_start -> message_start(user) -> tool_execution_start still fires", async () => {
		// pi emits agent_start BEFORE the user message_start that triggered it. The old code set
		// exchangeStartedAt on agent_start and immediately wiped it on message_start -> fuse never armed.
		await setup({ PI_RUN_LIMIT: "maxrun=1" });
		await rt.emit("agent_start", {});
		await rt.emit("message_start", {
			message: { role: "user", content: [{ type: "text", text: "please debug this" }] },
		});
		await toolFor(61 * 60_000);
		// fires at 1min and 2min net work (both during the still-open tool)
		await settle();
		expect(rt.sentMessages).toHaveLength(2);
		teardown();
	});

	it("a real user message resets the exchange; watchdog-steered runs keep accumulating", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=1" });
		await streamFor(61 * 60_000);
		await settle();
		expect(rt.sentMessages).toHaveLength(2); // fired twice (1min and 2min net work)

		// watchdog nudge: new agent run, but the "user" message is an automated injection
		await rt.emit("message_start", {
			message: { role: "user", content: [{ type: "text", text: "[Automated watchdog check] keep going" }] },
		});
		// fires spent this exchange
		await streamFor(61 * 60_000);
		await settle();
		expect(rt.sentMessages).toHaveLength(2);

		// a real user message resets everything
		await rt.emit("message_start", {
			message: { role: "user", content: [{ type: "text", text: "new question from me" }] },
		});
		await streamFor(30_000);
		await settle();
		expect(rt.sentMessages).toHaveLength(2); // still two; new exchange only 30s of work
		teardown();
	});

	it("stream time and tool time accumulate across the same exchange", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=1" });
		await streamFor(40 * 60_000);
		await toolFor(40 * 60_000);
		// 80min combined > 1min limit; fires at 1min and 2min net work
		await settle();
		expect(rt.sentMessages).toHaveLength(2);
		teardown();
	});

	it("short healthy work never fires and status shows live progress", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=30" });
		await streamFor(30_000);
		await toolFor(10_000);
		expect(rt.sentMessages).toHaveLength(0);
		expect(rt.statusBars.get("run-limit")).toContain("39s/30m");
		teardown();
	});
});

describe("run-limit stream counting semantics", () => {
	it("TTFT (wait before the first delta) does not count", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=1" });
		// 10 minutes of stall before the first delta, then a short burst
		vi.advanceTimersByTime(10 * 60_000);
		await rt.emit("message_update", { type: "start", assistantMessageEvent: { type: "start" } });
		await streamFor(30_000);
		expect(rt.sentMessages).toHaveLength(0);
		// only the 30s of real generation counted, not the 10min TTFT
		expect(rt.statusBars.get("run-limit")).toContain("29s/1m");
		teardown();
	});

	it("a stream that goes silent (dead network) voids its pending time: no burn, no fire", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=1" });
		vi.advanceTimersByTime(1);
		await rt.emit("message_update", delta());
		// 20s of real generation, then silence. The fuse only counts confirmed work, and pending
		// (the silent gap) never fires it — so the effective total can reach the limit but the
		// abort must not fire while the gap is unknowable; past 60s the gap voids entirely.
		vi.advanceTimersByTime(20_000);
		await rt.emit("message_update", delta());
		vi.advanceTimersByTime(10 * 60_000); // gap way past the 60s stall threshold
		expect(rt.sentMessages).toHaveLength(0);
		expect(rt.aborts).toHaveLength(0);
		// the gap is still past the void threshold, so the fresh 20s contribute nothing either:
		// display shows only the committed 20s of real generation
		vi.advanceTimersByTime(20_000);
		await rt.emit("message_update", delta());
		expect(rt.statusBars.get("run-limit")).toContain("20s/1m");
		teardown();
	});

	it("pending stream time never fires the fuse: committed work under the limit stays silent", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=1" });
		vi.advanceTimersByTime(1);
		await rt.emit("message_update", delta());
		// 50s of real generation, then a healthy-looking gap that crosses the limit with pending
		vi.advanceTimersByTime(50_000);
		await rt.emit("message_update", delta());
		vi.advanceTimersByTime(30_000); // effective 80s > 60s, but only ~50s is confirmed
		expect(rt.sentMessages).toHaveLength(0);
		expect(rt.aborts).toHaveLength(0);
		// a delta confirming the gap commits it; the next 1s tick fires from confirmed work
		vi.advanceTimersByTime(1);
		await rt.emit("message_update", delta());
		vi.advanceTimersByTime(1_000);
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		expect(rt.aborts).toHaveLength(1);
		teardown();
	});

	it("REGRESSION: a tool open across the watchdog nudge commits only its pre-freeze span", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=1" });
		await streamFor(30_000); // 30s real work
		await rt.emit("tool_execution_start", { toolCallId: "t", toolName: "bash", args: {} });
		vi.advanceTimersByTime(60_000); // 1min open before the nudge
		await rt.emit("message_start", {
			message: { role: "custom", customType: "pi-watchdog:nudge", content: "check", display: true },
		});
		vi.advanceTimersByTime(40 * 60_000); // frozen window, tool still open
		await rt.emit("message_start", {
			message: { role: "custom", customType: "pi-watchdog:continuation", content: "go", display: true },
		});
		await rt.emit("tool_execution_end", { toolCallId: "t", result: {}, isError: false });
		// confirmed = 30s stream + 60s pre-freeze tool span; the 40min frozen span is excluded
		expect(rt.statusBars.get("run-limit")).toContain("1m/1m");
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		const m = Number((rt.sentMessages[0]!.message.content as string).match(/run for (\d+) minutes/)![1]);
		expect(m).toBe(1); // 90s confirmed, frozen 40min NOT included (would read 41m)
		teardown();
	});
});

describe("stuck thinking-loop breaker", () => {
	/** Emit the same sentence repeatedly as thinking deltas. */
	async function loopThinking(times: number, sentence = "actually let me reconsider the harness design here") {
		for (let i = 0; i < times; i++) {
			vi.advanceTimersByTime(500);
			await rt.emit("message_update", {
				type: "thinking_delta",
				assistantMessageEvent: { type: "thinking_delta", delta: `${sentence}. ` },
			});
		}
	}

	it("aborts and steers a checkpoint when one sentence repeats maxrep times", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=30" });
		await rt.emit("message_update", { type: "start", assistantMessageEvent: { type: "start" } });
		await loopThinking(6);
		expect(rt.aborts).toHaveLength(1);
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		const { message, options } = rt.sentMessages[0]!;
		expect(message.customType).toBe("run-limit-loop");
		expect(message.content).toContain("[Automated thinking-loop breaker");
		expect(options).toEqual({ triggerTurn: true });
		teardown();
	});

	it("fires at most once per exchange even if the retry loops again", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=30" });
		await rt.emit("message_update", { type: "start", assistantMessageEvent: { type: "start" } });
		await loopThinking(6);
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		// a fresh message that loops again: latch holds
		await rt.emit("message_update", { type: "start", assistantMessageEvent: { type: "start" } });
		await loopThinking(6);
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		expect(rt.aborts).toHaveLength(1);
		teardown();
	});

	it("healthy varied thinking never fires", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=30" });
		await rt.emit("message_update", { type: "start", assistantMessageEvent: { type: "start" } });
		for (let i = 0; i < 30; i++) {
			await rt.emit("message_update", {
				type: "thinking_delta",
				assistantMessageEvent: { type: "thinking_delta", delta: `step ${i}: read file ${i} and check line ${i}. ` },
			});
		}
		expect(rt.aborts).toHaveLength(0);
		expect(rt.sentMessages).toHaveLength(0);
		teardown();
	});

	it("PI_RUN_LIMIT=0 disables the loop breaker too", async () => {
		await setup({ PI_RUN_LIMIT: "0" });
		await rt.emit("message_update", { type: "start", assistantMessageEvent: { type: "start" } });
		await loopThinking(10);
		expect(rt.aborts).toHaveLength(0);
		expect(rt.sentMessages).toHaveLength(0);
		teardown();
	});

	it("key:value enumerations do not count as loops (API-retry false positive)", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=30" });
		await rt.emit("message_update", { type: "start", assistantMessageEvent: { type: "start" } });
		for (let i = 0; i < 20; i++) {
			await rt.emit("message_update", {
				type: "thinking_delta",
				assistantMessageEvent: { type: "thinking_delta", delta: `recruiting: true, post ${i} reviewed. ` },
			});
		}
		expect(rt.aborts).toHaveLength(0);
		teardown();
	});

	it("a real user message re-arms the loop breaker", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=30" });
		await rt.emit("message_update", { type: "start", assistantMessageEvent: { type: "start" } });
		await loopThinking(6);
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		await rt.emit("message_start", {
			message: { role: "user", content: [{ type: "text", text: "try again please" }] },
		});
		await rt.emit("message_update", { type: "start", assistantMessageEvent: { type: "start" } });
		await loopThinking(6);
		await settle();
		expect(rt.sentMessages).toHaveLength(2);
		expect(rt.aborts).toHaveLength(2);
		teardown();
	});

	it("REGRESSION (2026-12-07 doubao-translate): repeated Chinese design paragraphs abort mid-stream", async () => {
		// The real incident: 97k chars of thinking, same sentences x33, user killed it manually
		// at ~40min. The breaker must catch a sentence repeated past the threshold.
		await setup({ PI_RUN_LIMIT: "maxrun=30" });
		await rt.emit("message_update", { type: "start", assistantMessageEvent: { type: "start" } });
		const sentence = "其实插件的隧道套接字就是插件自己的 tssh 隧道创建的那个套接字，所以请求会被捕获。";
		for (let i = 0; i < 8; i++) {
			vi.advanceTimersByTime(500);
			await rt.emit("message_update", {
				type: "thinking_delta",
				assistantMessageEvent: { type: "thinking_delta", delta: `${sentence}\n\n` },
			});
		}
		expect(rt.aborts).toHaveLength(1);
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		teardown();
	});
});

describe("repeated identical tool-call breaker", () => {
	/** One completed tool call: start → end with the given result. Unique ids per call. */
	let callSeq = 0;
	async function toolCall(opts: { name?: string; args?: unknown; result?: unknown; isError?: boolean }) {
		callSeq++;
		const id = `call-${callSeq}`;
		await rt.emit("message_update", { type: "start", assistantMessageEvent: { type: "start" } });
		await rt.emit("tool_execution_start", {
			toolCallId: id,
			toolName: opts.name ?? "get_search_content",
			args: opts.args ?? {},
		});
		await rt.emit("tool_execution_end", {
			toolCallId: id,
			toolName: opts.name ?? "get_search_content",
			result: opts.result ?? "same doc text",
			isError: opts.isError ?? false,
		});
		await rt.emit("message_update", { type: "done", assistantMessageEvent: { type: "done" } });
	}

	it("REGRESSION (2026-12-10 pi-kit research session): 13 identical get_search_content calls abort and steer", async () => {
		// The real incident: 7 minutes of the same paginated fetch returning the same doc
		// header, identical args {responseId}, byte-identical results.
		await setup({ PI_RUN_LIMIT: "maxrun=30" });
		for (let i = 0; i < 13; i++) {
			await toolCall({ args: { responseId: "mxhjjij5owyt1h" }, result: "# Extensions doc body" });
		}
		expect(rt.aborts).toHaveLength(1);
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		const { message, options } = rt.sentMessages[0]!;
		expect(message.customType).toBe("run-limit-tool-loop");
		expect(message.content).toContain("[Automated tool-call-loop breaker");
		expect(message.content).toContain('"get_search_content"');
		expect(options).toEqual({ triggerTurn: true });
		teardown();
	});

	it("fires one call earlier on identical error results (calibrated: error loops are pure waste)", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=30" });
		for (let i = 0; i < 3; i++) {
			await toolCall({ name: "fetch_content", args: { mode: "raw" }, result: "Error: No URL provided", isError: true });
		}
		expect(rt.aborts).toHaveLength(1);
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		teardown();
	});

	it("identical args with DIFFERING results never fire (legit bash exploration re-runs)", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=30" });
		for (let i = 0; i < 20; i++) {
			await toolCall({ name: "bash", args: { command: "grep -rn pattern src" }, result: `match ${i}` });
		}
		expect(rt.aborts).toHaveLength(0);
		expect(rt.sentMessages).toHaveLength(0);
		teardown();
	});

	it("healthy non-consecutive repeats never fire (re-read after edit is fine)", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=30" });
		for (let i = 0; i < 6; i++) {
			await toolCall({ name: "read", args: { path: "src/index.ts" }, result: "file body" });
			await toolCall({ name: "bash", args: { command: "git diff HEAD" }, result: "diff text" });
		}
		expect(rt.aborts).toHaveLength(0);
		expect(rt.sentMessages).toHaveLength(0);
		teardown();
	});

	it("control tools (watchdog decide/stop) never fire even on identical repeats", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=30" });
		for (let i = 0; i < 8; i++) {
			await toolCall({ name: "watchdog_decide", args: { decision: "continue" }, result: "ok" });
		}
		expect(rt.aborts).toHaveLength(0);
		expect(rt.sentMessages).toHaveLength(0);
		teardown();
	});

	it("a real user message re-arms the call-loop breaker", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=30" });
		for (let i = 0; i < 4; i++) {
			await toolCall({ args: { responseId: "x" }, result: "doc" });
		}
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		await rt.emit("message_start", {
			message: { role: "user", content: [{ type: "text", text: "try fetching again" }] },
		});
		for (let i = 0; i < 4; i++) {
			await toolCall({ args: { responseId: "x" }, result: "doc" });
		}
		await settle();
		expect(rt.sentMessages).toHaveLength(2);
		expect(rt.aborts).toHaveLength(2);
		teardown();
	});

	it("maxcall=0 disables the call-loop breaker", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=30 maxcall=0" });
		for (let i = 0; i < 10; i++) {
			await toolCall({ args: { responseId: "x" }, result: "doc" });
		}
		expect(rt.aborts).toHaveLength(0);
		expect(rt.sentMessages).toHaveLength(0);
		teardown();
	});

	it("the fuse and the call-loop breaker latch independently", async () => {
		// the loop breaker fires once per exchange even while the fuse still has budget
		await setup({ PI_RUN_LIMIT: "maxrun=1" });
		for (let i = 0; i < 4; i++) {
			await toolCall({ args: { responseId: "x" }, result: "doc" });
		}
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		for (let i = 0; i < 4; i++) {
			await toolCall({ args: { responseId: "x" }, result: "doc" });
		}
		// second run latched (one per exchange), and the few seconds of tool time never hit 1min
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		teardown();
	});
});

describe("run-limit watchdog-freeze semantics", () => {
	it("REGRESSION: time inside the watchdog decision window (nudge → continuation) is excluded, not reset", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=70" });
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
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		const content = rt.sentMessages[0]!.message.content as string;
		// counted work = 30 + 45 = 75min, nudge turn's 30min excluded
		const m75 = Number(content.match(/run for (\d+) minutes/)![1]);
		expect(m75).toBeGreaterThanOrEqual(70);
		expect(m75).toBeLessThanOrEqual(76);
		teardown();
	});

	it("nudge does not reset accumulated work; stopped also unfreezes", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=65" });
		await streamFor(30 * 60_000);
		await rt.emit("message_start", {
			message: { role: "custom", customType: "pi-watchdog:nudge", content: "check", display: true },
		});
		await streamFor(90 * 60_000); // frozen, no accumulation
		await rt.emit("message_start", {
			message: { role: "custom", customType: "pi-watchdog:stopped", content: "", display: true },
		});
		await streamFor(40 * 60_000); // 70min counted (frozen turn excluded) >= 65 -> fires
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		const m70 = Number((rt.sentMessages[0]!.message.content as string).match(/run for (\d+) minutes/)![1]);
		expect(m70).toBeGreaterThanOrEqual(65);
		expect(m70).toBeLessThanOrEqual(71);
		teardown();
	});

	it("tool calls inside the decision window do not count", async () => {
		await setup({ PI_RUN_LIMIT: "maxrun=60" });
		await streamFor(30 * 60_000);
		await rt.emit("message_start", {
			message: { role: "custom", customType: "pi-watchdog:nudge", content: "check", display: true },
		});
		await toolFor(90 * 60_000); // frozen -> not counted
		await rt.emit("message_start", {
			message: { role: "custom", customType: "pi-watchdog:continuation", content: "go", display: true },
		});
		await streamFor(35 * 60_000); // 65min counted (frozen tool excluded) >= 60 -> fires
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		const m65 = Number((rt.sentMessages[0]!.message.content as string).match(/run for (\d+) minutes/)![1]);
		expect(m65).toBeGreaterThanOrEqual(60);
		expect(m65).toBeLessThanOrEqual(66);
		teardown();
	});
});
