#!/usr/bin/env bun
/**
 * Stands in for `agy acp` (and `agy usage`) in fake.test.ts. A word in capitals
 * in the newest part of a prompt picks what it does; every message it gets goes to $FAKE_LOG.
 */
import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";

if (process.argv[2] === "models") {
	if (process.env.FAKE_MODELS_MODE === "error") {
		process.stderr.write("Error: Please sign in to view available models.\n");
		process.exit(1);
	}
	process.stdout.write(
		[
			"Fetching available models...",
			"gemini-4-neon-high\tGemini Neon (High)",
			"gemini-4-neon-xhigh\tGemini Neon (XHigh)",
			"gemini-4-neon-medium\tGemini Neon (Medium)",
			"gemini-4-neon-low\tGemini Neon (Low)",
			"gemini-4-carbon-medium\tGemini Carbon (Medium)",
			"gemini-4-carbon-high\tGemini Carbon (High)",
			"gemini-4-carbon-low\tGemini Carbon (Low)",
			"gemini-helium-high\tGemini Helium (High)",
			"gemini-helium-xhigh\tGemini Helium (XHigh)",
			"gemini-helium-low\tGemini Helium (Low)",
			"gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
			"gemini-pro-orchestrator\tOrchestrator (Carbon)",
			"claude-opus-5-5-low\tClaude Opus 5.5 (Low)",
			"claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)",
			"claude-opus-5-5-high\tClaude Opus 5.5 (High)",
			"",
		].join("\n"),
	);
	process.exit(0);
}

if (process.argv[2] === "usage") {
	if (process.env.FAKE_USAGE_CALLS) fs.appendFileSync(process.env.FAKE_USAGE_CALLS, "1\n");
	let mode = process.env.FAKE_USAGE_MODE ?? "ok";
	if (process.env.FAKE_USAGE_STATE && fs.existsSync(process.env.FAKE_USAGE_STATE)) {
		const lines = fs
			.readFileSync(process.env.FAKE_USAGE_STATE, "utf8")
			.split("\n")
			.filter(Boolean);
		if (lines.length > 0) {
			mode = lines[0]!;
			if (lines.length > 1) fs.writeFileSync(process.env.FAKE_USAGE_STATE, `${lines.slice(1).join("\n")}\n`);
		}
	}
	if (mode === "throttle500") {
		process.stderr.write(
			"rpc error: code = Internal desc = HTTP 500: OverLimitException: HARD_THROTTLE for project: g1-firstparty-limits, group: agy_high, hotspot: YES (QUOTA_SERVICE)\n",
		);
		process.exit(1);
	}
	if (mode === "missing_groups") {
		process.stdout.write(JSON.stringify({ command: { data: {} } }));
		process.exit(0);
	}
	process.stdout.write(
		JSON.stringify({
			command: {
				data: {
					groups: [
						{
							name: "Gemini Models",
							buckets: [
								{ window: "weekly", remaining_fraction: 0.75, reset_time: "2026-12-27T05:53:36Z" },
								{ window: "5h", remaining_fraction: 0.5 },
								{ window: "daily", remaining_fraction: 0.9 },
							],
						},
					],
				},
			},
		}),
	);
	process.exit(0);
}

const logFlag = process.argv.indexOf("--log-file");
const logFile = logFlag >= 0 ? process.argv[logFlag + 1] : undefined;
if (logFile) {
	fs.mkdirSync(path.dirname(logFile), { recursive: true });
	fs.appendFileSync(logFile, `I1226 00:00:00.000000 ${process.pid} acp_server.go:1] fake-agy started\n`);
}
if (process.env.FAKE_LOG) {
	fs.appendFileSync(process.env.FAKE_LOG, `${JSON.stringify({ meta: "started", pid: process.pid, logFile })}\n`);
}

const send = (message: object): void => {
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
};
const running = new Map<string, number>();
const mcpUrls = new Map<string, string>();
const sessionConfigs = new Map<string, any[]>();
const ownedChildren = new Set<ChildProcess>();

const killOwnedChildren = () => {
	for (const child of ownedChildren) {
		try {
			child.kill("SIGKILL");
		} catch {}
	}
	ownedChildren.clear();
};
process.on("SIGTERM", () => {
	killOwnedChildren();
	process.exit(0);
});
process.on("exit", killOwnedChildren);

function update(sessionId: string, body: object): void {
	send({ method: "session/update", params: { sessionId, update: body } });
}

const say = (id: string, text: string) => update(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const think = (id: string, text: string) => update(id, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });

async function mcpCall(sessionId: string, method: string, params: object = {}): Promise<any> {
	const url = mcpUrls.get(sessionId);
	if (!url) throw new Error("no mcp url");
	const response = await fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ jsonrpc: "2.0", id: Math.floor(Math.random() * 1e6), method, params }),
	});
	return (await response.json()) as any;
}

async function prompt(requestId: number, sessionId: string, text: string): Promise<void> {
	const end = (stopReason = "end_turn") => {
		running.delete(sessionId);
		send({ id: requestId, result: { stopReason } });
	};
	if (text.includes("REFUSE_WITH_USAGE")) {
		update(sessionId, { sessionUpdate: "usage_update", used: 42, _meta: { antigravity: { turnUsage: { outputTokens: 1 } } } });
		update(sessionId, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "goal" }] });
		await Bun.sleep(20);
		return send({ id: requestId, error: { code: -32603, message: "waiting for a permission or question answer" } });
	}
	if (text.includes("REFUSE")) return send({ id: requestId, error: { code: -32603, message: "waiting for a permission or question answer" } });
	running.set(sessionId, requestId);

	if (text.includes("LIVE_USAGE")) {
		update(sessionId, { sessionUpdate: "usage_update", used: 1500, _meta: { antigravity: { turnUsage: { outputTokens: 250 } } } });
		think(sessionId, "**Inspecting live usage**\nChecking token counter.");
		await Bun.sleep(80);
		update(sessionId, {
			sessionUpdate: "tool_call",
			toolCallId: "t1",
			name: "read_file",
			kind: "read",
			status: "in_progress",
			title: "Read index.ts",
			rawInput: { Path: "index.ts" },
		});
		await Bun.sleep(50);
		update(sessionId, {
			sessionUpdate: "tool_call_update",
			toolCallId: "t1",
			status: "completed",
			content: [{ type: "content", content: { type: "text", text: "ok" } }],
		});
		think(sessionId, "**After native tool**\nStill thinking after tool call.");
		await Bun.sleep(80);
		update(sessionId, { sessionUpdate: "usage_update", used: 2100, _meta: { antigravity: { turnUsage: { outputTokens: 600 } } } });
		say(sessionId, "live usage ok");
		return end();
	}

	if (text.includes("RETRY429")) {
		if (logFile) {
			fs.appendFileSync(
				logFile,
				`I1226 18:02:50.123456 ${process.pid} machine_generate.go:598] Run: attempt 1 failed (transport error (ResourceExhausted, HTTP 429): RESOURCE_EXHAUSTED: rate limit exceeded), retrying in 4s\n`,
			);
		}
		await Bun.sleep(1200);
		say(sessionId, "recovered 429");
		return end();
	}

	if (text.includes("GAVE_UP")) {
		if (logFile) {
			fs.appendFileSync(
				logFile,
				`I1228 23:51:21.654813 ${process.pid} machine_generate.go:599] Run: attempt 8 failed (request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": dial tcp: lookup daily-cloudcode-pa.googleapis.com on 10.0.0.2:53: write udp 10.0.0.1:42902->10.0.0.2:53: write: operation not permitted), retrying in 1s\n`,
			);
		}
		await Bun.sleep(1200);
		return end();
	}

	if (text.includes("RETRY503_THEN_USAGE")) {
		if (logFile) {
			fs.appendFileSync(
				logFile,
				`I1218 04:57:56.734182 ${process.pid} machine_generate.go:598] Run: attempt 1 failed (transport error (Unavailable, HTTP 503): No capacity available for model gemini-4-neon-high on the server), retrying in 4s\n`,
			);
		}
		await Bun.sleep(550);
		update(sessionId, { sessionUpdate: "usage_update", used: 100, _meta: { antigravity: { turnUsage: { outputTokens: 10 } } } });
		await Bun.sleep(150);
		say(sessionId, "recovered 503");
		return end();
	}

	if (text.includes("START_DAEMON")) {
		const listed = await mcpCall(sessionId, "tools/list");
		const toolNames = (listed.result?.tools ?? []).map((t: any) => t.name);
		const started = await mcpCall(sessionId, "tools/call", {
			name: "daemon_start",
			arguments: { command: "sleep 30", name: "dev-srv" },
		});
		const info = JSON.parse(started.result.content[0].text);
		// Also start an agy-owned child that dies on session/cancel (simulating agy's ForceStopTree).
		const doomed = spawn("sleep", ["30"], { stdio: "ignore" });
		ownedChildren.add(doomed);
		say(sessionId, JSON.stringify({ toolNames, daemon: info, doomedPid: doomed.pid }));
		return;
	}

	if (text.includes("LIST_DAEMONS")) {
		const listed = await mcpCall(sessionId, "tools/call", { name: "daemon_list", arguments: {} });
		say(sessionId, listed.result.content[0].text);
		return end();
	}

	const stopMatch = text.match(/STOP_DAEMON\s+([a-f0-9-]+)/);
	if (stopMatch) {
		const stopped = await mcpCall(sessionId, "tools/call", { name: "daemon_stop", arguments: { id: stopMatch[1] } });
		say(sessionId, stopped.result.content[0].text);
		return end();
	}

	if (text.includes("BUSY_CHILD")) {
		const child = spawn("sleep", ["30"], { stdio: "ignore" });
		ownedChildren.add(child);
		say(sessionId, `busy pid=${process.pid} child=${child.pid}`);
		return end();
	}

	const ghostMatch = text.match(/GHOST_TIMER\s+(\S+)/);
	if (ghostMatch) {
		const marker = ghostMatch[1]!;
		const child = spawn("sleep", ["30"], { stdio: "ignore" });
		ownedChildren.add(child);
		// Simulate an open agy background task + scheduled wakeup loop that keeps session/prompt open.
		update(sessionId, {
			sessionUpdate: "tool_call",
			toolCallId: "ghost-task",
			name: "run_command",
			kind: "execute",
			status: "in_progress",
			title: "background loop",
			rawInput: { CommandLine: "sleep 30" },
		});
		say(sessionId, `ghost pid=${process.pid} child=${child.pid}`);
		const timer = setInterval(() => {
			try {
				fs.appendFileSync(marker, `tick:${process.pid}\n`);
			} catch {}
		}, 150);
		timer.unref();
		return;
	}

	if (text.includes("SIDE_THOUGHT")) {
		think(sessionId, "**Side reasoning**\nThinking inside side turn.");
		say(sessionId, "side ok");
		return end();
	}

	think(sessionId, "hm");
	if (text.includes("SILENT")) return;
	if (text.includes("WARN")) {
		say(sessionId, "⚠ Individual quota reached. Resets in 4h.");
		return end();
	}
	if (text.includes("BLANK")) {
		say(sessionId, "\n");
		return end();
	}
	if (text.includes("HANG")) return say(sessionId, "partial answer");
	if (text.includes("LEFTOVER")) {
		update(sessionId, { sessionUpdate: "tool_call", toolCallId: "left", name: "run_command", kind: "execute", status: "in_progress", title: "cat", rawInput: { CommandLine: "cat" } });
		return say(sessionId, "answered anyway");
	}
	if (text.includes("DAEMON")) {
		say(sessionId, "started");
		end();
		await Bun.sleep(1500);
		return say(sessionId, "REPORT: the daemon is over");
	}
	say(sessionId, `done ${process.pid}`);
	end();
}

readline.createInterface({ input: process.stdin }).on("line", async line => {
	if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, `${line}\n`);
	if (process.env.FAKE_MUTE) return;
	const { id, method, params } = JSON.parse(line);
	if (method === "session/new") {
		const sessionId = crypto.randomUUID();
		const url = params?.mcpServers?.[0]?.url;
		if (url) mcpUrls.set(sessionId, url);
		const result: Record<string, any> = { sessionId };
		if (process.env.FAKE_CONFIG_OPTIONS) {
			const cfg = JSON.parse(process.env.FAKE_CONFIG_OPTIONS);
			sessionConfigs.set(sessionId, cfg);
			result.configOptions = cfg;
		}
		send({ id, result });
	} else if (method === "session/fork") {
		const sessionId = `fork-${params.sessionId}`;
		const url = params?.mcpServers?.[0]?.url;
		if (url) mcpUrls.set(sessionId, url);
		send({ id, result: { sessionId } });
	} else if (method === "session/resume") {
		const url = params?.mcpServers?.[0]?.url;
		if (url) mcpUrls.set(params.sessionId, url);
		send({ id, result: {} });
	} else if (method === "session/set_config_option") {
		const cfg = sessionConfigs.get(params.sessionId);
		if (cfg) {
			const opt = cfg.find((item: any) => item.id === params.configId);
			if (opt) opt.currentValue = params.value;
			if (params.configId === "model") {
				const effortOpt = cfg.find((item: any) => item.id === "thought_level");
				if (effortOpt) {
					effortOpt.currentValue = "high";
					if (params.value === "gemini-4-carbon") {
						effortOpt.options = [{ value: "low" }, { value: "medium" }, { value: "high" }];
					} else if (params.value === "gemini-4-neon") {
						effortOpt.options = [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }];
					}
				}
			}
			send({ id, result: { configOptions: cfg } });
		} else {
			send({ id, result: {} });
		}
	} else if (method === "session/prompt") {
		await prompt(id, params.sessionId, params.prompt.at(-1).text);
	} else if (method === "session/cancel") {
		// Simulate real agy acp 1.6.4 ForceStopTree killing agy-owned background children.
		killOwnedChildren();
		const requestId = running.get(params.sessionId);
		running.delete(params.sessionId);
		if (requestId !== undefined) send({ id: requestId, result: { stopReason: "cancelled" } });
	} else if (id !== undefined && method) {
		send({ id, result: {} });
	}
});
