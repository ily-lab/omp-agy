/** Failures that real agy only shows now and then, played by fake-agy.ts. Real omp, no network, no quota. */
import { afterAll, expect, mock, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import { type Json, Omp, open } from "./driver";
import { clearUsageCache, ensureAccountLink, parseModelsOutput, readModels, readUsage, toLimits } from "../quota";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "omp-agy-fake-"));
const EXT = path.join(import.meta.dir, "..", "index.ts");
const FAKE_AGY = path.join(import.meta.dir, "fake-agy.ts");
const MODEL = "agy/gemini-4-neon";

/** Mock @oh-my-pi/pi-ai so importing ./index.ts in unit tests never touches npm or network. */
const kCursorExecResolved = Symbol("kCursorExecResolved");
class MockEventStream {
	readonly events: Json[] = [];
	#resolve?: (value: Json) => void;
	readonly #done = new Promise<Json>(resolve => {
		this.#resolve = resolve;
	});
	push(event: Json): void {
		const usageSnapshot = event.partial?.usage ? { ...event.partial.usage } : undefined;
		this.events.push({ ...event, usageSnapshot });
		if (event.type === "done") this.#resolve?.(event.message);
		else if (event.type === "error") this.#resolve?.(event.error);
	}
	result(): Promise<Json> {
		return this.#done;
	}
}
mock.module("@oh-my-pi/pi-ai", () => ({ AssistantMessageEventStream: MockEventStream }));
mock.module("@oh-my-pi/pi-ai/utils/block-symbols", () => ({ kCursorExecResolved }));

const prevEnv = { AGY_BIN: process.env.AGY_BIN, OMP_AGY_DIR: process.env.OMP_AGY_DIR, OMP_AGY_MINUTE_MS: process.env.OMP_AGY_MINUTE_MS };
process.env.AGY_BIN = FAKE_AGY;
process.env.OMP_AGY_DIR = path.join(ROOT, "inproc-accounts");
process.env.OMP_AGY_MINUTE_MS = "400";
const agyMod = await import("../index");
for (const [key, value] of Object.entries(prevEnv)) {
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

const cleanupFns: (() => void | Promise<void>)[] = [];

afterAll(async () => {
	for (const fn of cleanupFns) {
		try {
			await fn();
		} catch {}
	}
	await Promise.all([...open].map(omp => omp.close()));
	fs.rmSync(ROOT, { recursive: true, force: true });
});

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/* ── Quota tests ──────────────────────────────────────────────────────────────────────── */

test("turns agy's quota into limits", () => {
	const groups = [
		{ name: "Gemini Models", buckets: [{ window: "weekly", remaining_fraction: 0.575, reset_time: "2026-12-27T05:53:36Z" }, { window: "5h" }] },
		{ name: "Claude and GPT models", buckets: [{ window: "weekly", remaining_fraction: 1 }] },
	];
	const limits = toLimits("agy", { command: { data: { groups } } });
	expect(limits.map(limit => [limit.label, limit.amount.remainingFraction, limit.status])).toEqual([
		["Gemini Models (weekly)", 0.575, "ok"],
		["Gemini Models (5 hours)", 0, "exhausted"],
		["Claude and GPT models (weekly)", 1, "ok"],
	]);
	expect(limits[0]?.window.resetsAt).toBe(Date.UTC(2026, 11, 27, 5, 53, 36));
	expect(limits[2]?.window.resetsAt).toBeUndefined();
});

test("toLimits guards missing groups and formats non-weekly windows accurately", () => {
	expect(toLimits("agy", null)).toEqual([]);
	expect(toLimits("agy", {})).toEqual([]);
	expect(toLimits("agy", { command: { data: {} } })).toEqual([]);
	expect(toLimits("agy", { command: { data: { groups: [{ name: "Empty" }] } } })).toEqual([]);
	const limits = toLimits("agy", {
		command: {
			data: {
				groups: [
					{
						name: "Gemini",
						buckets: [
							{ window: "daily", remaining_fraction: 0.8 },
							{ window: "2h", remaining_fraction: 0.5 },
							{ window: "burst", remaining_fraction: 0.05 },
						],
					},
				],
			},
		},
	});
	expect(limits.map(l => [l.label, l.window.label, l.window.durationMs, l.status])).toEqual([
		["Gemini (daily)", "Daily", 24 * 3_600_000, "ok"],
		["Gemini (2 hours)", "2 Hour", 2 * 3_600_000, "ok"],
		["Gemini (burst)", "burst", undefined, "warning"],
	]);
});

test("ensureAccountLink handles dangling symlinks and repeated calls without EEXIST", () => {
	const dir = path.join(ROOT, "quota-symlink");
	const link = path.join(dir, "home", ".gemini", "antigravity-cli");
	fs.mkdirSync(path.dirname(link), { recursive: true });
	// Dangling symlink pointing to a non-existent wrong path.
	fs.symlinkSync(path.join(dir, "missing-old-target"), link);
	expect(fs.existsSync(link)).toBe(false);
	const home = ensureAccountLink(dir);
	expect(home).toBe(path.join(dir, "home"));
	expect(fs.readlinkSync(link)).toBe(path.join(dir, "antigravity-acp"));
	// Second call when target dir STILL does not exist (dangling symlink to right target) must not throw EEXIST.
	expect(() => ensureAccountLink(dir)).not.toThrow();
	expect(fs.readlinkSync(link)).toBe(path.join(dir, "antigravity-acp"));
});

test("readUsage caches warm limits, deduplicates concurrent calls, and falls back on HARD_THROTTLE", async () => {
	const dir = path.join(ROOT, "quota-throttle");
	fs.mkdirSync(dir, { recursive: true });
	const stateFile = path.join(dir, "state.txt");
	const callsFile = path.join(dir, "calls.txt");
	const prevState = process.env.FAKE_USAGE_STATE;
	const prevCalls = process.env.FAKE_USAGE_CALLS;
	process.env.FAKE_USAGE_STATE = stateFile;
	process.env.FAKE_USAGE_CALLS = callsFile;
	try {
		clearUsageCache();
		// 1. Cold start HARD_THROTTLE -> graceful empty fallback, never throws SyntaxError.
		fs.writeFileSync(stateFile, "throttle500\n");
		const cold = await readUsage(FAKE_AGY, path.join(dir, "acct-cold"));
		expect(cold.throttled).toBe(true);
		expect(toLimits("agy-cold", cold)).toEqual([]);

		// 2. Warm start + concurrent singleflight deduplication -> only 1 subprocess call.
		fs.writeFileSync(callsFile, "");
		fs.writeFileSync(stateFile, "ok\nthrottle500\n");
		let now = 1000;
		const acctWarm = path.join(dir, "acct-warm");
		const [a, b] = await Promise.all([
			readUsage(FAKE_AGY, acctWarm, { cacheTtlMs: 60_000, now: () => now }),
			readUsage(FAKE_AGY, acctWarm, { cacheTtlMs: 60_000, now: () => now }),
		]);
		expect(a).toEqual(b);
		expect(toLimits("agy-warm", a).length).toBe(3);
		expect(fs.readFileSync(callsFile, "utf8").trim().split("\n").filter(Boolean).length).toBe(1);

		// 3. After TTL expires, Google returns HTTP 500 HARD_THROTTLE -> serves stale cached limits cleanly.
		now += 120_000;
		const stale = await readUsage(FAKE_AGY, acctWarm, { cacheTtlMs: 60_000, now: () => now });
		expect(stale.throttled).toBeUndefined();
		expect(toLimits("agy-warm", stale).length).toBe(3);
	} finally {
		if (prevState === undefined) delete process.env.FAKE_USAGE_STATE;
		else process.env.FAKE_USAGE_STATE = prevState;
		if (prevCalls === undefined) delete process.env.FAKE_USAGE_CALLS;
		else process.env.FAKE_USAGE_CALLS = prevCalls;
	}
});

/* ── Pure helper unit tests ───────────────────────────────────────────────────────────── */

test("effortFor clamps unsupported higher levels to max supported and defaults undefined to high", () => {
	expect(agyMod.effortFor({ id: "gemini-4-carbon" }, "xhigh")).toBe("high");
	expect(agyMod.effortFor({ id: "gemini-4-carbon" }, "max")).toBe("high");
	expect(agyMod.effortFor({ id: "gemini-4-neon" }, "xhigh")).toBe("xhigh");
	expect(agyMod.effortFor({ id: "gemini-4-neon" }, "max")).toBe("xhigh");
	expect(agyMod.effortFor({ id: "gemini-4-neon" }, undefined)).toBe("high");
	expect(agyMod.effortFor({ id: "gemini-4-carbon" }, undefined)).toBe("high");
	expect(agyMod.effortFor({ id: "gemini-4-neon" }, "auto")).toBe("high");
	expect(agyMod.effortFor({ id: "gemini-4-neon" }, "minimal")).toBe("low");
	expect(agyMod.effortFor({ id: "gemini-4-neon" }, "xhigh", ["low", "medium", "high"])).toBe("high");
	expect(agyMod.effortFor({ id: "gemini-pro-orchestrator-neon" }, "high")).toBeUndefined();
	expect(agyMod.effortFor({ id: "gemini-4-neon" }, "high", [])).toBeUndefined();
});

test("parseConfigOptions, thinkingHeadline, and parseRetryLine parse real agy formats", () => {
	expect(
		agyMod.parseConfigOptions([
			{ id: "model", currentValue: "gemini-4-neon" },
			{ id: "thought_level", currentValue: "high", options: [{ group: "Levels", options: [{ value: "low" }, { value: "high" }] }] },
		]),
	).toEqual({ model: "gemini-4-neon", effort: "high", offeredEfforts: ["low", "high"] });

	expect(agyMod.thinkingHeadline("**Phase 1**\nfoo\n\n**Phase 2: checking tests**\nbar")).toBe("Thinking: Phase 2: checking tests");
	expect(agyMod.thinkingHeadline("   \n\n  ")).toBe("Thinking…");

	const r429 = agyMod.parseRetryLine(
		"I1226 18:02:50.123456 1234 machine_generate.go:598] Run: attempt 2 failed (HTTP 429 RESOURCE_EXHAUSTED), retrying in 16s",
	);
	expect(r429).toEqual({
		attempt: 2,
		reason: "Google rate limit (429)",
		delay: "16s",
		delaySec: 16,
		label: "Google rate limit (429) · attempt 2 · retrying in 16s",
	});

	const r503 = agyMod.parseRetryLine(
		"I1218 04:57:56.734182  484674 machine_generate.go:598] Run: attempt 1 failed (transport error (Unavailable, HTTP 503): No capacity available for model gemini-4-neon-high on the server), retrying in 1m4s",
	);
	expect(r503?.reason).toBe("Google model capacity (503)");
	expect(r503?.delaySec).toBe(64);
	// A local port of 42902 is no rate limit.
	const post = 'request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": dial tcp: ';
	expect(
		agyMod.summarizeRetry(`${post}lookup daily-cloudcode-pa.googleapis.com on 10.0.0.2:53: write udp 10.0.0.1:42902->10.0.0.2:53: write: operation not permitted`),
	).toBe("DNS lookup of daily-cloudcode-pa.googleapis.com failed (operation not permitted)");
	expect(agyMod.summarizeRetry(`${post}10.0.0.3:443: connect: connection refused`)).toBe(
		"Can't reach daily-cloudcode-pa.googleapis.com (connection refused)",
	);
	expect(agyMod.parseRetryLine("I1218 04:57:56 ordinary log line")).toBeUndefined();
});

test("pruneSteps keeps only the newest N files and leaves .tmp files untouched", () => {
	const dir = path.join(ROOT, "prune-steps");
	fs.mkdirSync(dir, { recursive: true });
	const base = Date.now() - 300_000;
	for (let i = 0; i < 215; i++) {
		const file = path.join(dir, `step-${String(i).padStart(3, "0")}`);
		fs.writeFileSync(file, "{}");
		const t = (base + i * 1000) / 1000;
		fs.utimesSync(file, t, t);
	}
	fs.writeFileSync(path.join(dir, "inflight.tmp"), "{}");
	agyMod.pruneSteps(dir, 200);
	const remaining = fs.readdirSync(dir).sort();
	expect(remaining).toContain("inflight.tmp");
	const nonTmp = remaining.filter(name => !name.endsWith(".tmp"));
	expect(nonTmp.length).toBe(200);
	expect(nonTmp[0]).toBe("step-015");
	expect(nonTmp.at(-1)).toBe("step-214");
});

/* ── Direct in-process agyExtension UI & streaming tests ──────────────────────────────── */

function createMockHost(sessionId: string) {
	const providers = new Map<string, Json>();
	const handlers = new Map<string, ((...args: any[]) => any)[]>();
	const workingMessages: (string | undefined)[] = [];
	const notifications: { message: string; level: string }[] = [];
	const pi: Json = {
		registerProvider(name: string, config: Json) {
			providers.set(name, config);
		},
		on(event: string, fn: (...args: any[]) => any) {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
		},
		registerCommand() {},
		sendMessage() {},
	};
	agyMod.default(pi as never);
	const ctx: Json = {
		hasUI: true,
		cwd: ROOT,
		sessionManager: { getSessionId: () => sessionId },
		hasPendingMessages: () => false,
		ui: {
			setWorkingMessage: (msg?: string) => workingMessages.push(msg),
			notify: (message: string, level: string) => notifications.push({ message, level }),
			select: async () => undefined,
			input: async () => undefined,
		},
	};
	for (const fn of handlers.get("session_start") ?? []) fn({}, ctx);
	const shutdown = () => {
		for (const fn of handlers.get("session_shutdown") ?? []) fn({}, ctx);
	};
	cleanupFns.push(shutdown);
	return { provider: providers.get("agy")!, workingMessages, notifications, shutdown };
}

test("mirrors thinking headlines (including post-tool thoughts), streams live usage, and refuses toolless side turns", async () => {
	const sessionId = `inproc-live-${crypto.randomUUID()}`;
	const { provider, workingMessages, shutdown } = createMockHost(sessionId);
	const model = provider.models.find((m: Json) => m.id === "gemini-4-neon");
	const stream = provider.streamSimple(
		model,
		{
			tools: [{ name: "task", description: "task", parameters: { type: "object" } }],
			messages: [{ role: "user", content: "LIVE_USAGE", timestamp: Date.now() }],
		},
		{ sessionId, cwd: ROOT, reasoning: "high" },
	) as MockEventStream;
	const message = await stream.result();
	expect(message.stopReason).toBe("stop");

	// Live usage was already applied to message.usage DURING streaming (not just at finish).
	const firstThinkingDelta = stream.events.find(e => e.type === "thinking_delta" && e.delta.includes("Inspecting live usage"));
	expect(firstThinkingDelta).toBeDefined();
	expect(firstThinkingDelta!.usageSnapshot).toMatchObject({ totalTokens: 1500, output: 250, input: 1250 });
	expect(message.usage.totalTokens).toBe(2100);
	expect(message.usage.output).toBe(600);
	expect(message.usage.input).toBe(1500);

	// Thinking headline mirrored before AND after the native tool call, and cleared cleanly on native/text/finish.
	expect(workingMessages).toContain("Thinking: Inspecting live usage");
	expect(workingMessages).toContain("Thinking: After native tool");
	expect(workingMessages.at(-1)).toBeUndefined();

	// Toolless / side requests (titles, /btw, toolChoice: "none", fork) fail closed without acting as a raw model proxy.
	for (const [req, opts] of [
		[{ tools: [], messages: [{ role: "user", content: "hi", timestamp: Date.now() }] }, { sessionId, cwd: ROOT }],
		[
			{ tools: [{ name: "task", description: "task", parameters: { type: "object" } }], messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
			{ sessionId, cwd: ROOT, toolChoice: "none" },
		],
		[
			{ tools: [{ name: "task", description: "task", parameters: { type: "object" } }], messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
			{ sessionId, cwd: ROOT, cursorRole: "fork" },
		],
	] as [Json, Json][]) {
		const sideStream = provider.streamSimple(model, req, opts) as MockEventStream;
		const sideMsg = await sideStream.result();
		expect(sideMsg.stopReason).toBe("error");
		expect(sideMsg.errorMessage).toContain("does not serve toolless or side completion requests");
	}

	shutdown();
});

test("tails --log-file for 503 retries in <1s, clears setWorkingMessage on next session/update, and unlinks log on exit", async () => {
	const sessionId = `inproc-retry-${crypto.randomUUID()}`;
	const { provider, workingMessages, notifications, shutdown } = createMockHost(sessionId);
	const model = provider.models.find((m: Json) => m.id === "gemini-4-neon");
	const logsDir = path.join(ROOT, "inproc-accounts", ".logs");
	const beforeLogs = new Set(fs.existsSync(logsDir) ? fs.readdirSync(logsDir) : []);

	const startedAt = Date.now();
	const stream = provider.streamSimple(
		model,
		{
			tools: [{ name: "task", description: "task", parameters: { type: "object" } }],
			messages: [{ role: "user", content: "RETRY503_THEN_USAGE", timestamp: Date.now() }],
		},
		{ sessionId, cwd: ROOT, reasoning: "high" },
	) as MockEventStream;

	// Wait for the retry working message to appear while the turn is still in backoff (< 1 s).
	let seenAt: number | undefined;
	const deadline = Date.now() + 2000;
	while (Date.now() < deadline) {
		if (workingMessages.some(msg => msg?.includes("Google model capacity (503)"))) {
			seenAt = Date.now();
			break;
		}
		await Bun.sleep(25);
	}
	expect(seenAt).toBeDefined();
	expect(seenAt! - startedAt).toBeLessThan(1500);

	const createdLogs = (fs.existsSync(logsDir) ? fs.readdirSync(logsDir) : []).filter(name => !beforeLogs.has(name));
	expect(createdLogs.length).toBeGreaterThanOrEqual(1);

	// Wait until usage_update clears the retry message BEFORE final text arrives.
	const msg = await stream.result();
	expect(msg.stopReason).toBe("stop");
	const retryIdx = workingMessages.findIndex(m => m?.includes("Google model capacity (503)"));
	expect(retryIdx).toBeGreaterThanOrEqual(0);
	expect(workingMessages.slice(retryIdx + 1)).toContain(undefined);
	expect(notifications.some(n => n.level === "warning" && n.message.includes("Google model capacity (503)"))).toBe(true);

	// Shutdown kills agy and unlinks the temp --log-file.
	shutdown();
	await Bun.sleep(150);
	for (const name of createdLogs) expect(fs.existsSync(path.join(logsDir, name))).toBe(false);
});

/* ── Real omp --mode rpc end-to-end tests ─────────────────────────────────────────────── */

interface Setup {
	start: (extra?: string[], env?: Record<string, string>) => Omp;
	/** What the stand-in was sent. */
	sent: (method: string) => Json[];
	/** Raw entries logged by fake-agy.ts. */
	rawLog: () => Json[];
	env: Record<string, string>;
	dir: string;
}

function fake(name: string, run: (setup: Setup) => Promise<void>): void {
	const dir = path.join(ROOT, name.replace(/\W+/g, "-"));
	const log = path.join(dir, "log");
	const env = {
		AGY_BIN: FAKE_AGY,
		OMP_AGY_DIR: path.join(dir, "accounts"),
		OMP_AGY_MINUTE_MS: "400",
		FAKE_LOG: log,
	};
	const rawLog = () =>
		fs.existsSync(log)
			? fs
					.readFileSync(log, "utf8")
					.split("\n")
					.filter(Boolean)
					.map(line => JSON.parse(line))
			: [];
	const sent = (method: string) => rawLog().filter(message => message.method === method).map(message => message.params);
	const start = (extra: string[] = [], more = {}) => {
		fs.mkdirSync(dir, { recursive: true });
		return new Omp(dir, MODEL, ["--no-title", ...extra], { ...env, ...more });
	};
	test.concurrent(name, () => run({ start, sent, rawLog, env, dir }), 90_000);
}

/** The texts of the user's messages, one entry per prompt sent to agy. */
const texts = (prompts: Json[]): string[] => prompts.map(({ prompt }) => prompt.map((block: Json) => block.text).join("\n"));

fake("reports a quota warning as an error, not an answer", async ({ start }) => {
	await expect(start().ask("WARN")).rejects.toThrow("quota");
});

fake("a blank answer names the error agy gave up on", async ({ start }) => {
	await expect(start().ask("GAVE_UP")).rejects.toThrow("Last error: DNS lookup of daily-cloudcode-pa.googleapis.com failed");
});

fake("reports a blank answer as an error", async ({ start }) => {
	await expect(start().ask("BLANK")).rejects.toThrow("without an answer");
});

fake("ends a turn that agy never ends", async ({ start }) => {
	const omp = start();
	expect(await omp.ask("HANG")).toContain("partial answer");
	expect(await omp.ask("hello")).toContain("done");
});

fake("gives up on silence, and the next message works", async ({ start }) => {
	const omp = start();
	await expect(omp.ask("SILENT")).rejects.toThrow("stopped responding");
	expect(await omp.ask("hello")).toContain("done");
});

fake("stops while agy is still starting", async ({ start }) => {
	const omp = start([], { FAKE_MUTE: "1" });
	omp.send("prompt", { message: "hello" });
	await omp.until(event => event.type === "agent_start");
	const started = Date.now();
	await omp.call("abort");
	await omp.until(event => event.type === "prompt_result");
	expect(Date.now() - started).toBeLessThan(5000);
	expect((await omp.agyPids()).length).toBe(0);
});

fake("sends a refused message again with the next one", async ({ start, sent }) => {
	const omp = start();
	await expect(omp.ask("REFUSE this")).rejects.toThrow();
	await omp.ask("hello");
	expect(texts(sent("session/prompt")).at(-1)).toContain("REFUSE this");
});

fake("rolls back seen keys when prompt rejects after an intervening usage_update", async ({ start, sent }) => {
	const omp = start();
	await expect(omp.ask("REFUSE_WITH_USAGE this")).rejects.toThrow();
	await omp.ask("hello");
	expect(texts(sent("session/prompt")).at(-1)).toContain("REFUSE_WITH_USAGE this");
});

fake("does not send a stopped message again", async ({ start, sent }) => {
	const omp = start();
	await omp.ask("first");
	const from = omp.events.length;
	omp.send("prompt", { message: "HANG here" });
	await omp.until(event => event.type === "message_update", from);
	await omp.call("abort");
	await omp.ask("something else");
	const prompts = texts(sent("session/prompt"));
	expect(prompts.filter(text => text.includes("HANG here")).length).toBe(1);
	expect(prompts.at(-1)).toContain("something else");
});

fake("shows what agy reports after its turn, without being asked", async ({ start, sent }) => {
	const omp = start();
	await omp.ask("DAEMON");
	await omp.until(event => event.type === "message_end" && JSON.stringify(event.message).includes("REPORT: the daemon"));
	expect(await omp.ask("hello")).toContain("done");
	expect(texts(sent("session/prompt")).join()).not.toContain("agy continued");
});

fake("closes an idle agy and resumes its conversation later", async ({ start, sent }) => {
	const omp = start();
	const first = await omp.ask("hello");
	expect((await omp.agyPids()).length).toBe(1);
	await Bun.sleep(6000);
	expect((await omp.agyPids()).length).toBe(0);
	expect(await omp.ask("again")).not.toBe(first);
	expect(sent("session/resume").length).toBe(1);
	expect(texts(sent("session/prompt")).at(-1)).not.toContain("hello");
});

fake("forks the conversation when another omp still has it open", async ({ start, sent, dir }) => {
	const first = start();
	await first.ask("hello");
	const session = [...new Bun.Glob("s/**/*.jsonl").scanSync(dir)][0]!;
	const copy = path.join(dir, "copy.jsonl");
	fs.copyFileSync(path.join(dir, session), copy);
	const second = start(["--resume", copy]);
	await second.ask("again");
	expect(sent("session/fork").length).toBe(1);
	expect(sent("session/resume").length).toBe(0);
});

fake("skips redundant set_config_option RPCs using session/new configOptions and clamps carbon xhigh", async ({ start, sent }) => {
	const initialConfig = [
		{ id: "model", currentValue: "gemini-4-neon" },
		{
			id: "thought_level",
			currentValue: "high",
			options: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }],
		},
	];
	const omp = start(["--thinking", "high"], { FAKE_CONFIG_OPTIONS: JSON.stringify(initialConfig) });
	await omp.ask("first");
	// session/new already matched gemini-4-neon + high -> zero redundant set_config_option RPCs!
	expect(sent("session/set_config_option")).toEqual([]);

	// Effort-only change on same model -> sends ONLY thought_level, never resets model!
	await omp.call("set_thinking_level", { level: "xhigh" });
	await omp.ask("second");
	expect(sent("session/set_config_option").map(p => [p.configId, p.value])).toEqual([["thought_level", "xhigh"]]);

	// Switch to gemini-4-carbon (max effort: high) while thinking is xhigh -> sends model, clamps to high (already current -> no xhigh RPC!).
	await omp.use("agy/gemini-4-carbon");
	await omp.ask("third");
	expect(sent("session/set_config_option").map(p => [p.configId, p.value])).toEqual([
		["thought_level", "xhigh"],
		["model", "gemini-4-carbon"],
	]);
});

fake("surfaces 429 retry backoff via --log-file in <1s and unlinks temp log on exit", async ({ start, rawLog }) => {
	const omp = start();
	const answer = await omp.ask("RETRY429");
	expect(answer).toContain("recovered 429");
	const notify = omp.events.find(
		event => event.type === "extension_ui_request" && event.method === "notify" && String(event.message).includes("Google rate limit (429)"),
	);
	expect(notify).toBeDefined();
	expect(notify!.message).toContain("attempt 1");
	expect(notify!.message).toContain("retrying in 4s");

	const started = rawLog().find(entry => entry.meta === "started" && entry.logFile);
	expect(started?.logFile).toBeTruthy();
	await omp.close();
	await Bun.sleep(150);
	expect(fs.existsSync(started!.logFile)).toBe(false);
});

fake("detached daemon survives session/cancel (Esc) and agy SIGKILL, and stops cleanly via daemon_stop", async ({ start }) => {
	const omp = start();
	const from = omp.events.length;
	omp.send("prompt", { message: "START_DAEMON" });
	const update = await omp.until(event => event.type === "message_update" && JSON.stringify(event).includes("dev-srv"), from);
	const payloadText = update.message.content.find((b: Json) => b.type === "text")!.text;
	const { toolNames, daemon, doomedPid } = JSON.parse(payloadText);

	expect(toolNames).toContain("daemon_start");
	expect(toolNames).toContain("daemon_list");
	expect(toolNames).toContain("daemon_stop");
	expect(isAlive(daemon.pid)).toBe(true);

	try {
		// Press Esc -> sends session/cancel, which in fake-agy kills agy's own child (ForceStopTree).
		await omp.call("abort");
		await omp.until(event => event.type === "prompt_result", from);
		await Bun.sleep(100);
		expect(isAlive(doomedPid)).toBe(false);
		expect(isAlive(daemon.pid)).toBe(true);

		// Even SIGKILLing agy itself must NOT kill the detached omp-managed daemon.
		for (const pid of await omp.agyPids()) process.kill(pid, "SIGKILL");
		await Bun.sleep(150);
		expect(isAlive(daemon.pid)).toBe(true);

		// Next turn reconnects agy and can list and stop the surviving daemon cleanly.
		const listed = await omp.ask("LIST_DAEMONS");
		expect(listed).toContain(daemon.id);
		expect(listed).toContain("running");

		const stopped = await omp.ask(`STOP_DAEMON ${daemon.id}`);
		expect(stopped).toContain(`Stopped daemon ${daemon.id}`);
		expect(isAlive(daemon.pid)).toBe(false);
	} finally {
		try {
			process.kill(-daemon.pid, "SIGKILL");
		} catch {}
	}
});

fake("kills the old busy agy process on account switch while detached daemons survive", async ({ start, dir }) => {
	const other = path.join(dir, "accounts", "other", "antigravity-acp");
	fs.mkdirSync(other, { recursive: true });
	fs.writeFileSync(path.join(other, "antigravity-oauth-token"), "{}");

	const omp = start();
	const from = omp.events.length;
	omp.send("prompt", { message: "START_DAEMON" });
	const update = await omp.until(event => event.type === "message_update" && JSON.stringify(event).includes("dev-srv"), from);
	const payloadText = update.message.content.find((b: Json) => b.type === "text")!.text;
	const { daemon, doomedPid } = JSON.parse(payloadText);
	await omp.call("abort");
	await omp.until(event => event.type === "prompt_result", from);
	expect(isAlive(doomedPid)).toBe(false);
	expect(isAlive(daemon.pid)).toBe(true);

	const reply = await omp.ask("BUSY_CHILD");
	const match = reply.match(/busy pid=(\d+) child=(\d+)/);
	expect(match).not.toBeNull();
	const agyPid = Number(match![1]);
	const childPid = Number(match![2]);
	expect(isAlive(agyPid)).toBe(true);
	expect(isAlive(childPid)).toBe(true);

	try {
		// Switching accounts must terminate the old agy and its owned child (preventing ghost loops),
		// while detached omp-managed daemons survive and stay controllable.
		await omp.use("agy-other/gemini-4-neon");
		const otherReply = await omp.ask("LIST_DAEMONS");
		expect(otherReply).toContain(daemon.id);
		expect(otherReply).toContain("running");
		expect(isAlive(agyPid)).toBe(false);
		expect(isAlive(childPid)).toBe(false);
		expect(isAlive(daemon.pid)).toBe(true);

		const stopped = await omp.ask(`STOP_DAEMON ${daemon.id}`);
		expect(stopped).toContain(`Stopped daemon ${daemon.id}`);
		expect(isAlive(daemon.pid)).toBe(false);
	} finally {
		for (const pid of [agyPid, childPid]) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
		}
		try {
			process.kill(-daemon.pid, "SIGKILL");
		} catch {}
	}
});

fake("terminates pre-compaction agy with active background task and timers immediately on compact", async ({ start, dir }) => {
	const marker = path.join(dir, "ghost-marker.log");
	const omp = start([], { OMP_AGY_MINUTE_MS: "100" });
	// Give omp enough history (> keepRecentTokens) to actually perform compaction.
	await omp.ask(`turn one ${"alpha ".repeat(10_000)}`);
	await omp.ask(`turn two ${"beta ".repeat(10_000)}`);
	const reply = await omp.ask(`GHOST_TIMER ${marker}`);
	const match = reply.match(/ghost pid=(\d+) child=(\d+)/);
	expect(match).not.toBeNull();
	const oldAgyPid = Number(match![1]);
	const oldChildPid = Number(match![2]);
	expect(isAlive(oldAgyPid)).toBe(true);
	expect(isAlive(oldChildPid)).toBe(true);

	try {
		await omp.call("compact");
		// Even before any post-compaction prompt is sent, the old agy and its background task must be dead.
		expect(isAlive(oldAgyPid)).toBe(false);
		expect(isAlive(oldChildPid)).toBe(false);

		// Remove any ticks written before compaction and verify no ghost timer fires afterwards.
		fs.rmSync(marker, { force: true });
		await Bun.sleep(450);
		expect(fs.existsSync(marker)).toBe(false);

		// Next turn spawns a fresh agy cleanly and leaves at most 1 (never the old) agy process running.
		const nextReply = await omp.ask("after compact");
		const nextMatch = nextReply.match(/done (\d+)/);
		expect(nextMatch).not.toBeNull();
		expect(Number(nextMatch![1])).not.toBe(oldAgyPid);
		const pids = await omp.agyPids();
		expect(pids).not.toContain(oldAgyPid);
		expect(pids.length).toBeLessThanOrEqual(1);
	} finally {
		for (const pid of [oldAgyPid, oldChildPid]) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
		}
	}
});

fake("lets a run without a user finish while a command is left over", async ({ env, dir }) => {
	fs.mkdirSync(dir, { recursive: true });
	const child = Bun.spawn(["omp", "-p", "--no-session", "--no-extensions", "-e", EXT, "--model", MODEL, "LEFTOVER"], {
		cwd: dir,
		env: { ...process.env, ...env },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "ignore",
	});
	expect(await new Response(child.stdout).text()).toContain("answered anyway");
});

fake("gives an added account the normal permission and trust rules atomically", async ({ env, dir }) => {
	const account = path.join(dir, "accounts", "x", "antigravity-acp");
	fs.mkdirSync(account, { recursive: true });
	fs.writeFileSync(path.join(account, "antigravity-oauth-token"), "{}");
	fs.writeFileSync(path.join(account, "settings.json"), JSON.stringify({ model: "kept" }));
	const child = Bun.spawn(["omp", "-p", "--no-session", "--no-extensions", "-e", EXT, "--model", "agy-x/gemini-4-neon", "hello"], {
		cwd: dir,
		env: { ...process.env, ...env },
		stdin: "ignore",
		stdout: "ignore",
		stderr: "ignore",
	});
	await child.exited;
	const settings = JSON.parse(fs.readFileSync(path.join(account, "settings.json"), "utf8"));
	const normalPath = path.join(os.homedir(), ".gemini/antigravity-cli/settings.json");
	const normal = fs.existsSync(normalPath) ? JSON.parse(fs.readFileSync(normalPath, "utf8")) : {};
	const expected: Json = { model: "kept" };
	for (const key of ["permissions", "toolPermission", "allowNonWorkspaceAccess", "artifactReviewPolicy", "trustedWorkspaces"]) {
		if (normal[key] !== undefined) expected[key] = normal[key];
	}
	expect(settings).toEqual(expected);
	expect(fs.readdirSync(account).filter(name => name.endsWith(".tmp"))).toEqual([]);
});

test("resolveAgyBinary checks AGY_BIN, PATH, common install locations, then falls back to 'agy'", () => {
	const { resolveAgyBinary } = agyMod;
	expect(resolveAgyBinary({ AGY_BIN: "/custom/agy" }, () => "/usr/bin/agy", () => true, "/home/u", "linux")).toBe("/custom/agy");
	expect(resolveAgyBinary({}, () => "/opt/homebrew/bin/agy", () => false, "/Users/u", "darwin")).toBe("/opt/homebrew/bin/agy");
	expect(resolveAgyBinary({}, () => null, p => p === "/home/u/.local/bin/agy", "/home/u", "linux")).toBe("/home/u/.local/bin/agy");
	expect(resolveAgyBinary({}, () => null, p => p === "/opt/homebrew/bin/agy", "/Users/u", "darwin")).toBe("/opt/homebrew/bin/agy");
	expect(resolveAgyBinary({}, () => null, () => false, "/home/u", "linux")).toBe("agy");
});

test("parseModelsOutput and readModels discover base models and sorted efforts from agy models", async () => {
	const parsed = parseModelsOutput(
		[
			"Fetching available models...",
			"gemini-4-neon-xhigh\tGemini Neon (XHigh)",
			"gemini-4-neon-low\tGemini Neon (Low)",
			"gemini-pro-orchestrator\tOrchestrator (Carbon)",
			"claude-opus-5-5-high\tClaude Opus 5.5 (High)",
			"claude-opus-5-5-low\tClaude Opus 5.5 (Low)",
			"",
		].join("\n"),
	);
	expect(parsed).toEqual([
		{ id: "gemini-4-neon", name: "Gemini Neon", efforts: ["low", "xhigh"] },
		{ id: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)", efforts: [] },
		{ id: "claude-opus-5-5", name: "Claude Opus 5.5", efforts: ["low", "high"] },
	]);

	const live = await readModels(FAKE_AGY);
	expect(live.map(m => m.id)).toEqual([
		"gemini-4-neon",
		"gemini-4-carbon",
		"gemini-helium",
		"gemini-pro-orchestrator-neon",
		"gemini-pro-orchestrator",
		"claude-opus-5-5",
	]);
	expect(live.find(m => m.id === "claude-opus-5-5")?.efforts).toEqual(["low", "medium", "high"]);
});

test("/agy refresh discovers models, reads added-account email from agy logs (never token file), and /agy remove cleans up", async () => {
	const inprocAccounts = path.join(ROOT, "inproc-accounts");
	const workDir = path.join(inprocAccounts, "work");
	fs.mkdirSync(path.join(workDir, "antigravity-acp"), { recursive: true });
	// Deliberately put an invalid/sentinel payload in the OAuth token file to prove omp-agy never reads it.
	fs.writeFileSync(path.join(workDir, "antigravity-acp", "antigravity-oauth-token"), "NOT_JSON_DO_NOT_READ");
	fs.writeFileSync(
		path.join(workDir, "antigravity-acp", "cli.log"),
		"I1229 09:35:15.000 1 server_oauth.go:390] applyAuthResult: email=work@example.com, authMethod=consumer, quotaProject=\n",
	);

	const registered = new Map<string, Json>();
	const unregistered: string[] = [];
	const commands = new Map<string, (args: string, ctx: Json) => Promise<void>>();
	const notes: string[] = [];
	const fakePi: Json = {
		registerProvider(name: string, cfg: Json) {
			registered.set(name, cfg);
		},
		unregisterProvider(name: string) {
			unregistered.push(name);
			registered.delete(name);
		},
		on() {},
		registerCommand(name: string, def: Json) {
			commands.set(name, def.handler);
		},
	};
	agyMod.default(fakePi);
	expect(registered.has("agy")).toBe(true);
	expect(registered.has("agy-work")).toBe(true);

	const agyCmd = commands.get("agy")!;
	const ctx: Json = { cwd: ROOT, ui: { notify: (msg: string) => notes.push(msg), input: async () => "" } };

	await agyCmd("", ctx);
	expect(notes.at(-1)).toContain("agy-work: work@example.com");

	await agyCmd("refresh", ctx);
	const agyModels = registered.get("agy")?.models?.map((m: Json) => m.id) ?? [];
	expect(agyModels).toContain("gemini-helium");
	expect(agyModels).toContain("claude-opus-5-5");
	expect(agyMod.effortFor({ id: "claude-opus-5-5" }, "xhigh")).toBe("high");
	expect(fs.existsSync(path.join(inprocAccounts, ".models", "agy.json"))).toBe(true);

	await agyCmd("remove work", ctx);
	expect(unregistered).toContain("agy-work");
	expect(fs.existsSync(workDir)).toBe(false);
	expect(fs.existsSync(path.join(inprocAccounts, ".models", "agy-work.json"))).toBe(false);
	expect(notes.at(-1)).toBe("Removed agy-work.");
});
