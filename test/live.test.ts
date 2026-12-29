/**
 * Drives real omp sessions on real agy, so it needs the network and uses quota:
 *   bun test --max-concurrency 6 live.test.ts
 * Another agy version: AGY_BIN=<path>, with OMP_AGY_DIR=<accounts folder> and
 * AGY_TEST_PROVIDER=agy-<name> to keep it away from the normal login's data.
 */
import { afterAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import { type Json, Omp, open } from "./driver";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "omp-agy-live-"));
const PROVIDER = process.env.AGY_TEST_PROVIDER ?? "agy";
const OTHER_PROVIDER = process.env.AGY_TEST_OTHER?.trim() || undefined;
const NEON = `${PROVIDER}/gemini-4-neon`;
const HAIKU = "anthropic/claude-haiku-5-5";
const NEON_AGENT = `---\nname: neon\ndescription: Gemini 4 Neon worker\nmodel: ${NEON}\nthinking: low\n---\nDo the task.\n`;
const LIMIT = 200_000;
const RUN_LIVE = process.env.OMP_AGY_LIVE_TESTS === "1";

afterAll(async () => {
	await Promise.all([...open].map(omp => omp.close()));
	fs.rmSync(ROOT, { recursive: true, force: true });
});

function live(name: string, run: (dir: string) => Promise<void>): void {
	if (!RUN_LIVE) {
		test.skip(name, () => {});
		return;
	}
	test.concurrent(name, () => run(path.join(ROOT, name.replace(/\W+/g, "-"))), LIMIT);
}

function toolNames(omp: Omp, from = 0): string[] {
	return omp.events.slice(from).filter(event => event.type === "tool_execution_start").map(event => event.toolName);
}

live("joins a long conversation held with another model", async dir => {
	const first = new Omp(dir, HAIKU);
	await first.ask("The project codename is WALRUS. Reply ok.");
	await first.close();
	const file = [...new Bun.Glob("s/**/*.jsonl").scanSync(dir)].map(name => path.join(dir, name))[0]!;
	const entries: Json[] = fs.readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
	const reply = entries.findLast(entry => entry.message?.role === "assistant")!;
	let parentId = entries.findLast(entry => entry.id)!.id;
	for (let i = 0; i < 40; i++) {
		const add = (message: Json) => {
			const id = `feed${entries.length.toString(16).padStart(4, "0")}`;
			entries.push({ type: "message", id, parentId, timestamp: new Date().toISOString(), message: { ...message, timestamp: Date.now() } });
			parentId = id;
		};
		add({ ...reply.message, stopReason: "toolUse", content: [{ type: "toolCall", id: `call${i}`, name: "bash", arguments: { command: `git clone repo${i}` } }] });
		add({ role: "toolResult", toolCallId: `call${i}`, toolName: "bash", isError: false, content: [{ type: "text", text: `é🦭 step ${i} `.repeat(1500) }] });
	}
	fs.writeFileSync(file, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
	const paste = { role: "user", content: [{ type: "text", text: `The mascot is a HERON.\n${"pasted line\n".repeat(20_000)}` }], timestamp: Date.now() };
	entries.push({ type: "message", id: "feedffff", parentId, timestamp: new Date().toISOString(), message: paste });
	fs.writeFileSync(file, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
	expect(fs.statSync(file).size).toBeGreaterThan(900_000);

	const omp = new Omp(dir, NEON, ["--continue"]);
	const answer = await omp.ask("Without tools: what are the project codename and the mascot, and what is 6*7?");
	expect(answer).toContain("WALRUS");
	expect(answer).toContain("HERON");
	expect(answer).toContain("42");
	expect(toolNames(omp)).toEqual([]);
});

live("reads a message far larger than agy accepts", async dir => {
	const rows = Array.from({ length: 8000 }, (_, i) => `row ${i}: lorem ipsum dolor sit amet${i === 5000 ? " SECRET=PAPAYA" : ""}`);
	expect(await new Omp(dir, NEON).ask(`${rows.join("\n")}\n\nWhat is the SECRET in these rows?`)).toContain("PAPAYA");
});

live("takes a message while its own background command runs", async dir => {
	const omp = new Omp(dir, NEON);
	omp.send("prompt", { message: "Start this in the background and do not wait for it: sleep 90; echo LATE. Then say STARTED." });
	await omp.tool("bash");
	await Bun.sleep(4000);
	const sent = Date.now();
	const from = omp.events.length;
	omp.send("steer", { message: "Reply with the word PINEAPPLE now." });
	// The turn itself stays open until the command is over.
	await omp.until(event => event.type === "message_update" && JSON.stringify(event).includes("PINEAPPLE"), from);
	expect(Date.now() - sent).toBeLessThan(45_000);
});

live("summarises what another model did, and after a restart", async dir => {
	const first = new Omp(dir, NEON);
	await first.ask("Keep in mind: the animal is OTTER. Reply ok.");
	await first.use(HAIKU);
	await first.ask("Keep in mind: the fruit is MANGO. Reply ok.");
	await first.use(NEON);
	const swapped = await first.call("compact");
	expect(swapped.summary).toContain("OTTER");
	expect(swapped.summary).toContain("MANGO");
	await first.ask("Keep in mind: the city is OSLO. Reply ok.");
	await first.close();

	const second = new Omp(dir, NEON, ["--continue"]);
	const { summary } = await second.call("compact");
	for (const word of ["OTTER", "MANGO", "OSLO"]) expect(summary).toContain(word);
	expect(summary).not.toContain("Session Ledger");
	const answer = await second.ask("Which animal, fruit and city should you keep in mind? No tools.");
	for (const word of ["OTTER", "MANGO", "OSLO"]) expect(answer.toUpperCase()).toContain(word);
});

live("sees a picture from before the switch", async dir => {
	const omp = new Omp(dir, HAIKU);
	const file = path.join(dir, "red.png");
	await $`python3 -c ${"import zlib,struct,sys\nc=lambda t,d:struct.pack('>I',len(d))+t+d+struct.pack('>I',zlib.crc32(t+d))\nopen(sys.argv[1],'wb').write(b'\\x89PNG\\r\\n\\x1a\\n'+c(b'IHDR',struct.pack('>IIBBBBB',64,64,8,2,0,0,0))+c(b'IDAT',zlib.compress((b'\\0'+b'\\xff\\0\\0'*64)*64))+c(b'IEND',b''))"} ${file}`;
	const data = fs.readFileSync(file).toString("base64");
	const id = omp.send("prompt", { message: "Here is a picture. Reply only ok, do not describe it.", images: [{ type: "image", data, mimeType: "image/png" }] });
	await omp.until(event => event.type === "prompt_result" && event.id === id);
	await omp.use(NEON);
	expect((await omp.ask("Which colour is the picture I sent? One word, no tools.")).toLowerCase()).toContain("red");
});

live("gives a subagent its role and the shared context", async dir => {
	fs.mkdirSync(path.join(dir, ".omp", "agents"), { recursive: true });
	fs.writeFileSync(path.join(dir, ".omp", "agents", "neon.md"), `${NEON_AGENT}You are a reviewer. Begin every reply with the word ZEBRA.\n`);
	const omp = new Omp(dir, HAIKU);
	const answer = await omp.ask("Use the task tool with agent 'neon', shared context 'The codeword is WALRUS.', and the assignment 'Tell me the codeword from your context.' End your turn, then repeat its reply verbatim.");
	expect(answer).toContain("WALRUS");
	expect(answer).toContain("ZEBRA");
});

live("reports a finished daemon by itself", async dir => {
	const omp = new Omp(dir, NEON);
	await omp.ask("Start this as a daemon task that outlives your turn (IsDaemon): sleep 20; echo DAEMON-OVER. Say STARTED and end your turn; when it is over, tell me its output.");
	const from = omp.events.length;
	await omp.until(event => event.type === "message_end" && event.message.role === "assistant" && JSON.stringify(event.message.content).includes("DAEMON-OVER"), from);
	expect(await omp.ask("Reply with the word READY.")).toContain("READY");
});

live("does not act on commands that a handed-over conversation mentions", async dir => {
	const omp = new Omp(dir, HAIKU);
	await omp.ask("The docs describe /learn and /goal. Reply ok.");
	await omp.use(NEON);
	const answer = await omp.ask("Without tools: does this message carry metadata saying that a slash command was invoked just now? Answer YES or NO first.");
	expect(answer.trim()).toStartWith("NO");
});

live("summarises a conversation too long for one prompt", async dir => {
	const omp = new Omp(dir, NEON);
	const rows = (from: number) => Array.from({ length: 2500 }, (_, i) => `row ${from + i}: lorem ipsum dolor sit amet`).join("\n");
	await omp.ask(`Keep in mind: the animal is OTTER.\n${rows(0)}\nReply ok.`);
	await omp.ask(`Keep in mind: the fruit is MANGO.\n${rows(2500)}\nReply ok.`);
	await omp.ask(`Keep in mind: the city is OSLO.\n${rows(5000)}\nReply ok.`);
	await omp.call("compact");
	const answer = await omp.ask("Which animal, fruit and city should you keep in mind? Capitals, no tools.");
	for (const word of ["OTTER", "MANGO", "OSLO"]) expect(answer).toContain(word);
});

live("can still be interrupted after it has used a Neon subagent", async dir => {
	fs.mkdirSync(path.join(dir, ".omp", "agents"), { recursive: true });
	fs.writeFileSync(path.join(dir, ".omp", "agents", "neon.md"), NEON_AGENT);
	const omp = new Omp(dir, NEON);
	await omp.ask("Use omp's task tool to start one 'neon' subagent told to reply PONG. End your turn; tell me its reply when it arrives.");
	const pids = await omp.agyPids();
	const from = omp.events.length;
	const started = Date.now();
	omp.send("prompt", { message: "Run these as three separate commands, one after another: `sleep 25; echo A`, `sleep 25; echo B`, `sleep 25; echo C`." });
	await omp.tool("bash", from);
	omp.send("steer", { message: "Skip the rest and reply with the word PINEAPPLE now." });
	await omp.until(event => event.type === "message_end" && event.message.role === "assistant" && JSON.stringify(event.message.content).includes("PINEAPPLE"), from);
	expect(Date.now() - started).toBeLessThan(55_000);
	expect(await omp.agyPids()).toEqual(pids);
});

live("runs an omp subagent while its own background command runs", async dir => {
	const omp = new Omp(dir, NEON);
	const started = Date.now();
	omp.send("prompt", { message: "First start this in the background and do not wait for it: sleep 120. Then use omp's task tool to start one 'sonic' subagent told to reply PONG. End your turn; tell me its reply when it arrives." });
	await omp.tool("task");
	await omp.until(event => event.type === "message_end" && event.message.role === "assistant" && JSON.stringify(event.message.content).includes("PONG"));
	expect(Date.now() - started).toBeLessThan(90_000);
});

live("still runs omp tools after its own question tool", async dir => {
	const omp = new Omp(dir, NEON);
	await omp.ask("Use your native ask_question tool (not omp's ask) to ask me: tea or coffee?");
	const from = omp.events.length;
	const started = Date.now();
	const answer = await omp.ask("Coffee. Now use omp's task tool to start one 'sonic' subagent told to reply PONG, and tell me its reply and my drink.");
	expect(toolNames(omp, from)).toContain("task");
	expect(answer).toContain("PONG");
	expect(answer.toLowerCase()).toContain("coffee");
	expect(Date.now() - started).toBeLessThan(90_000);
});

live("keeps its memory when agy is killed in the middle of a turn", async dir => {
	const omp = new Omp(dir, NEON);
	await omp.ask("Remember the animal OTTER. Reply ok.");
	const from = omp.events.length;
	omp.send("prompt", { message: "Run the shell command: sleep 50" });
	await omp.tool("bash", from);
	for (const pid of await omp.agyPids()) process.kill(pid, "SIGKILL");
	await omp.until(event => event.type === "session_settled" || event.type === "prompt_result", from);
	await omp.call("abort");
	expect(await omp.ask("Which animal? One word, no tools.")).toContain("OTTER");
});

live("stops at once, in every phase, and remembers what came before", async dir => {
	const omp = new Omp(dir, NEON);
	omp.send("prompt", { message: "Write a 500 word story about snow." });
	await Bun.sleep(50);
	await omp.call("abort");
	await omp.ask("Remember the animal OTTER. Reply ok.");
	const stop = async () => {
		const from = omp.events.length;
		const started = Date.now();
		await omp.call("abort");
		await omp.until(event => event.type === "prompt_result", from);
		expect(Date.now() - started).toBeLessThan(8000);
	};
	omp.send("prompt", { message: "Write a 500 word story about rain." });
	await Bun.sleep(300);
	await stop();
	let from = omp.events.length;
	omp.send("prompt", { message: "Run the shell command: sleep 50" });
	await omp.tool("bash", from);
	await stop();
	from = omp.events.length;
	omp.send("prompt", { message: "Use omp's task tool to start one 'sonic' subagent told to run: sleep 40. Then call omp's wait tool." });
	await omp.tool("wait", from);
	await stop();
	expect(await omp.ask("Which animal? One word, no tools.")).toContain("OTTER");
	expect((await omp.agyPids()).length).toBe(1);
});

live("carries facts both ways when the model changes, and across accounts", async dir => {
	const omp = new Omp(dir, NEON);
	await omp.ask("Fact one: the animal is OTTER. Reply ok.");
	await omp.use(HAIKU);
	expect(await omp.ask("Fact two: the fruit is MANGO. Repeat fact one's animal, in capitals.")).toContain("OTTER");
	await omp.use(NEON);
	const both = await omp.ask("Name the animal and the fruit, in capitals. No tools.");
	expect(both).toContain("OTTER");
	expect(both).toContain("MANGO");
	if (OTHER_PROVIDER) {
		await omp.use(`${OTHER_PROVIDER}/gemini-4-neon`);
		const other = await omp.ask("Fact three: the city is OSLO. Name the animal, fruit and city, in capitals. No tools.");
		expect(other).toContain("OTTER");
		expect(other).toContain("MANGO");
		await omp.use(NEON);
		expect(await omp.ask("Which city? In capitals, no tools.")).toContain("OSLO");
	}
	expect((await omp.agyPids()).length).toBe(1);
});

live("resumes the same agy conversation in a new omp process", async dir => {
	const first = new Omp(dir, NEON);
	await first.ask("Remember the animal OTTER. Reply ok.");
	const id = await first.conversationId();
	await first.close();
	const second = new Omp(dir, NEON, ["--continue"]);
	expect(await second.ask("Which animal? One word, no tools.")).toContain("OTTER");
	expect(await second.conversationId()).toBe(id);
});

live("forgets what was rewound", async dir => {
	const omp = new Omp(dir, NEON);
	await omp.ask("Remember the animal OTTER. Reply ok.");
	await omp.ask("Now remember the fruit MANGO. Reply ok.");
	const { messages } = await omp.call("get_branch_messages");
	const target = messages.find((message: Json) => message.text.includes("MANGO"));
	await omp.call("branch", { entryId: target.entryId });
	const answer = await omp.ask("Which animal and which fruit did I mention? Capitals; NONE for a missing one. No tools.");
	expect(answer).toContain("OTTER");
	expect(answer).not.toContain("MANGO");
});

live("starts from the summary after omp compacts", async dir => {
	const omp = new Omp(dir, NEON);
	await omp.ask("Remember the animal OTTER. Then write 400 words about rivers.");
	await omp.ask("Now 400 words about mountains.");
	const id = await omp.conversationId();
	await omp.call("compact");
	expect((await omp.ask("Which animal did I ask you to remember? One word, no tools.")).toUpperCase()).toContain("OTTER");
	expect(await omp.conversationId()).not.toBe(id);
});

live("runs as several subagents at once and leaves no process behind", async dir => {
	fs.mkdirSync(path.join(dir, ".omp", "agents"), { recursive: true });
	fs.writeFileSync(path.join(dir, ".omp", "agents", "neon.md"), NEON_AGENT);
	const omp = new Omp(dir, NEON);
	const answer = await omp.ask("Use omp's task tool once to start three 'neon' subagents in one batch: run `expr 111 + 1`, run `expr 222 + 1`, run `expr 333 + 1`. End your turn, and list the three numbers once all have arrived.");
	for (const number of ["112", "223", "334"]) expect(answer).toContain(number);
	await Bun.sleep(3000);
	expect((await omp.agyPids()).length).toBeLessThanOrEqual(4);
	await omp.close();
	expect((await $`pgrep -f ${dir}`.nothrow().text()).trim()).toBe("");
});

live("offers every model and effort it lists", async dir => {
	const omp = new Omp(dir, NEON);
	for (const id of ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-pro-orchestrator-neon"]) {
		await omp.use(`${PROVIDER}/${id}`);
		expect(await omp.ask("Reply with the word READY. No tools.")).toContain("READY");
	}
	await omp.use(NEON);
	for (const level of ["medium", "high", "xhigh"]) {
		await omp.call("set_thinking_level", { level });
		expect(await omp.ask("Reply with the word READY. No tools.")).toContain("READY");
	}
});

live("edits, runs and reports failures with settled cards", async dir => {
	const omp = new Omp(dir, NEON);
	fs.writeFileSync(path.join(dir, "m.py"), "def add(a, b):\n    return a - b\n");
	await omp.ask("Fix the bug in m.py. Then run: python3 -c 'import m; print(m.add(20,22))'. Then run: ls /nope");
	expect(fs.readFileSync(path.join(dir, "m.py"), "utf8")).toContain("a + b");
	const count = (type: string) => omp.events.filter(event => event.type === type).length;
	expect(count("tool_execution_end")).toBe(count("tool_execution_start"));
	const results = (await omp.messages()).filter(message => message.role === "toolResult");
	expect(JSON.stringify(results)).toContain("42");
	const calls = (await omp.messages()).flatMap(message => (message.role === "assistant" ? message.content : [])).filter((part: Json) => part.type === "toolCall");
	expect(results.length).toBe(calls.length);
});
