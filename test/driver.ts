/** Drives a real omp process over its RPC mode, for the tests. */
import * as fs from "node:fs";
import * as path from "node:path";
import { $ } from "bun";

export type Json = Record<string, any>;
export const open = new Set<Omp>();

export class Omp {
	readonly #process;
	readonly events: Json[] = [];
	#nextId = 1;
	#wake = Promise.withResolvers<void>();

	constructor(
		readonly dir: string,
		model: string,
		extra: string[] = [],
		env: Record<string, string> = {},
	) {
		fs.mkdirSync(dir, { recursive: true });
		const extension = path.join(import.meta.dir, "..", "index.ts");
		const args = ["--mode", "rpc", "--no-extensions", "-e", extension, "--session-dir", path.join(dir, "s"), "--model", model, "--thinking", "low", ...extra];
		this.#process = Bun.spawn(["omp", ...args], { cwd: dir, env: { ...process.env, ...env }, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
		open.add(this);
		void this.#read();
	}

	get pid(): number {
		return this.#process.pid;
	}

	async #read(): Promise<void> {
		let rest = "";
		const decoder = new TextDecoder();
		for await (const chunk of this.#process.stdout) {
			const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
			rest = lines.pop()!;
			for (const line of lines) if (line.startsWith("{")) this.events.push(JSON.parse(line));
			this.#wake.resolve();
			this.#wake = Promise.withResolvers<void>();
		}
	}

	async until(match: (event: Json) => boolean, from = 0): Promise<Json> {
		while (true) {
			const found = this.events.slice(from).find(match);
			if (found) return found;
			await Promise.race([this.#wake.promise, Bun.sleep(500)]);
		}
	}

	send(type: string, params: Json = {}): string {
		const id = `t${this.#nextId++}`;
		this.#process.stdin.write(`${JSON.stringify({ id, type, ...params })}\n`);
		this.#process.stdin.flush();
		return id;
	}

	async call(type: string, params: Json = {}): Promise<Json> {
		const id = this.send(type, params);
		const response = await this.until(event => event.type === "response" && event.id === id);
		if (!response.success) throw new Error(`${type}: ${JSON.stringify(response.error)}`);
		return response.data;
	}

	/** Sends a message, waits until nothing can wake the agent any more, and returns all it said since. */
	async ask(message: string): Promise<string> {
		const from = this.events.length;
		const id = this.send("prompt", { message });
		const result = await this.until(event => event.type === "prompt_result" && event.id === id, from);
		if (result.status === "error") throw new Error(result.error.message);
		if (!result.sessionSettled) await this.until(event => event.type === "session_settled", from);
		return this.said(from);
	}

	said(from = 0): string {
		return this.events
			.slice(from)
			.filter(event => event.type === "message_end" && event.message.role === "assistant")
			.flatMap(event => event.message.content)
			.map((part: Json) => part.text ?? "")
			.join("\n");
	}

	/** Waits for agy to start running a tool. */
	async tool(name: string, from = 0): Promise<void> {
		await this.until(event => event.type === "tool_execution_start" && event.toolName === name, from);
	}

	async use(model: string): Promise<void> {
		const [provider, modelId] = model.split("/");
		await this.call("set_model", { provider, modelId });
	}

	async messages(): Promise<Json[]> {
		return (await this.call("get_messages")).messages;
	}

	async conversationId(): Promise<string> {
		const last = (await this.messages()).findLast(message => message.responseId?.startsWith("agy:"));
		return last!.responseId.split(":")[1];
	}

	async agyPids(): Promise<number[]> {
		const tree = async (pid: number): Promise<number[]> => {
			const children = (await $`pgrep -P ${pid}`.nothrow().text()).split("\n").filter(Boolean).map(Number);
			return [...children, ...(await Promise.all(children.map(tree))).flat()];
		};
		const found: number[] = [];
		for (const pid of await tree(this.pid)) {
			if (/agy(\.ts)? acp/.test(await $`ps -o args= -p ${pid}`.nothrow().text())) found.push(pid);
		}
		return found;
	}

	async close(): Promise<void> {
		this.#process.stdin.end();
		await Promise.race([this.#process.exited, Bun.sleep(5000)]);
		this.#process.kill(9);
		open.delete(this);
	}
}
