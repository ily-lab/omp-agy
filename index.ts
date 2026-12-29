/**
 * Runs Google's stock Antigravity CLI (`agy acp`) as a chat model in omp.
 *
 * agy keeps its own prompt, agent loop and tools. omp is its UI, and adds its
 * own `task`, `wait`, `todo`, ... as one extra MCP server: when agy calls one,
 * the message it is streaming ends in an ordinary omp tool call, omp runs it
 * like any other model's, and the result answers agy's waiting MCP request.
 *
 * Accounts: `agy/*` uses the normal `agy` login, `agy-<name>/*` the login in
 * `~/.omp/agy/<name>` (add one with `/agy login <name>`). Switching is by hand,
 * with /model; nothing rotates or pools them.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai";
import { kCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { EFFORT_ORDER, type ModelSpec, readModels, readUsage, toLimits } from "./quota";

const HOME = os.homedir();
const ROOT = process.env.OMP_AGY_DIR ?? path.join(HOME, ".omp", "agy");
const GEMINI = path.join(HOME, ".gemini");

/** Resolves the stock `agy` binary: AGY_BIN -> PATH -> common install locations -> "agy". */
export function resolveAgyBinary(
	env: NodeJS.ProcessEnv = process.env,
	which: (cmd: string) => string | null = cmd => (typeof Bun !== "undefined" ? Bun.which(cmd) : null),
	exists: (p: string) => boolean = fs.existsSync,
	home = HOME,
	platform: NodeJS.Platform = process.platform,
): string {
	const explicit = env.AGY_BIN?.trim();
	if (explicit) return explicit;
	const onPath = which("agy");
	if (onPath) return onPath;
	const binName = platform === "win32" ? "agy.exe" : "agy";
	const candidates = [
		path.join(home, ".local", "bin", binName),
		...(platform === "darwin" ? ["/opt/homebrew/bin/agy", "/usr/local/bin/agy"] : []),
	];
	for (const candidate of candidates) {
		if (exists(candidate)) return candidate;
	}
	return "agy";
}

const AGY = resolveAgyBinary();
/** agy drops an MCP call after 180 s; answer before that and hand the result over later. */
const CALL_LIMIT_MS = 165_000;
/** agy silently drops the end of a prompt past about 190 KB, all blocks together. */
const PROMPT_LIMIT = 150_000;
const TRANSCRIPT_LIMIT = 100_000;
const SPILL_DAYS = 14;
const STEPS_KEEP = 200;
const DAEMON_LOG_DAYS = 7;
const DAEMON_STOP_GRACE_MS = 2000;
const LOGS_DIR = path.join(ROOT, ".logs");
const MODELS_DIR = path.join(ROOT, ".models");
const MODELS_CACHE_TTL_MS = 6 * 3_600_000;
const LOG_MAX_AGE_MS = 24 * 3_600_000;
const LOG_POLL_MS = 250;
const RETRY_RE = /Run: attempt (\d+) failed \((.+?)\), retrying in (\S+)/;
/** How long agy's own running commands may hold up an omp tool call, or a message from the user. */
const CALL_GRACE_MS = 1000;
const MESSAGE_GRACE_MS = 5000;
/** agy that has not stopped by then is killed; its conversation is on disk and resumes. */
const CANCEL_LIMIT_MS = 5000;
/** Grace period after SIGTERM before escalating to SIGKILL when terminating agy. */
const KILL_GRACE_MS = 2000;
const REQUEST_LIMIT_MS = 60_000;
/** Tests shorten it. */
const MINUTE = Number(process.env.OMP_AGY_MINUTE_MS ?? 60_000);
/** An unused agy process is closed after this; the next message resumes its conversation in a second or two. */
const IDLE_LIMIT_MS = 10 * MINUTE;
/** agy sometimes never ends a turn. Silence this long ends it: with nothing running, */
const SILENCE_LIMIT_MS = 10 * MINUTE;
/** with a command still running, */
const COMMAND_LIMIT_MS = 60 * MINUTE;
/** and with a command left running by a subagent that has already answered. */
const LEFTOVER_LIMIT_MS = 5 * MINUTE;
/** Work agy does after its turn, such as reporting on a finished daemon, has no end marker but silence. */
const WAKE_QUIET_MS = 4000;
const IMAGE_LIMIT = 20 * 1024 * 1024;
/** omp waits 30 s for an extension that compacts. */
const SUMMARY_LIMIT_MS = 27_000;
const SUMMARY_REQUEST = `Without tools, write a summary of this whole conversation that lets another agent carry on without having seen it. Keep, exactly as stated: what the user wants, every fact, name, number, constraint and preference they gave, decisions and why they were made, files and commands that matter with their paths, what is done and checked, and what is next or still open. Leave out filler and raw output. Reply with the summary only.`;
const MAX_PARTS = 8;
/** Starts an omp turn for work agy did by itself; never sent to agy. */
const WAKE = "[agy continued after its turn had ended]";
/** Commands agy acts on anywhere in a prompt, before it has listed its own. */
const COMMANDS = ["goal", "compact", "schedule", "browser", "plan", "grill-me", "teamwork", "learn", "boost", "swarm", "usage"];
/** omp tools agy has no equivalent of. Its own cover files, shell and search. */
const SHARED_TOOLS = ["task", "wait", "todo", "ask", "yield"];
const DEFAULT_MODELS: ModelSpec[] = [
	{ id: "gemini-4-neon", name: "Gemini Neon", efforts: ["low", "medium", "high", "xhigh"] },
	{ id: "gemini-4-carbon", name: "Gemini Carbon", efforts: ["low", "medium", "high"] },
	{ id: "gemini-4-hydrogen", name: "Gemini Hydrogen", efforts: ["low", "medium", "high", "xhigh"] },
	{ id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", efforts: [] },
];
const knownModelEfforts = new Map<string, string[]>(DEFAULT_MODELS.map(m => [m.id, m.efforts]));
const INSTRUCTIONS = `You are running inside omp, the user's coding agent UI. These tools are omp's own.
- task starts omp subagents (other models, such as Claude Opus or GPT). Prefer it over your native subagents. It returns at once with their IDs.
- Results are delivered to you as a message when each subagent finishes. When nothing else is left to do, end your turn; you are woken with the result. Never poll.
- wait blocks until the next subagent settles. Use it only when you cannot continue without the result.
- agent_message sends a follow-up or correction to a subagent, running or finished. Use it where omp's instructions say to write to agent://<id>. agent_read opens agent://<id> (its result) or history://<id> (its transcript).
- daemon_start, daemon_list and daemon_stop run detached background processes (dev servers, watchers) outside agy so pressing Esc or switching models does not kill them. Use daemon_start instead of run_command for anything that should outlive a turn.`;

type Json = Record<string, any>;
type Block = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
export interface RetryNotice {
	attempt: number;
	reason: string;
	delay: string;
	delaySec: number;
	label: string;
}

export function parseDelaySec(delay: string): number {
	let total = 0;
	for (const [, value, unit] of delay.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h)/g)) {
		const n = Number(value);
		if (unit === "ms") total += n / 1000;
		else if (unit === "s") total += n;
		else if (unit === "m") total += n * 60;
		else if (unit === "h") total += n * 3600;
	}
	return total;
}

export function summarizeRetry(raw: string): string {
	// Never got an answer from Google. Its ports and addresses can contain "429" too.
	const unsent = raw.match(/^request failed: \w+ "https?:\/\/([^/"]+)[^"]*": (.+)$/);
	if (unsent) {
		const [, host, error] = unsent;
		const cause = error.split(": ").at(-1);
		return /\blookup /.test(error) ? `DNS lookup of ${host} failed (${cause})` : `Can't reach ${host} (${cause})`;
	}
	if (/\b429\b|RESOURCE_EXHAUSTED|rate.?limit|quota/i.test(raw)) return "Google rate limit (429)";
	if (/\b503\b|CAPACITY|overloaded|UNAVAILABLE/i.test(raw)) return "Google model capacity (503)";
	return raw.replace(/\s+/g, " ").trim().slice(0, 80);
}

export function parseRetryLine(line: string): RetryNotice | undefined {
	const match = line.match(RETRY_RE);
	if (!match) return undefined;
	const attempt = Number(match[1]);
	const reason = summarizeRetry(match[2]);
	const delay = match[3].replace(/[.,;]+$/, "");
	const delaySec = parseDelaySec(delay);
	return {
		attempt,
		reason,
		delay,
		delaySec,
		label: `${reason} · attempt ${attempt} · retrying in ${delay}`,
	};
}

type Event =
	| { type: "text" | "thought"; text: string }
	| { type: "usage"; used: number; output: number }
	| { type: "retry"; notice: RetryNotice }
	| { type: "clearRetry" }
	| { type: "native"; id: string; name: string; args: Json }
	| { type: "nativeDone"; id: string; text: string; isError: boolean; details?: Json }
	| { type: "call"; id: string; name: string; args: Json }
	/** `unresolved`: the error agy was still retrying after when it ended the turn. */
	| { type: "done"; unresolved?: string }
	| { type: "error"; message: string };

interface SessionConfig {
	model?: string;
	effort?: string;
	offeredEfforts?: string[];
}

/** Picks the best supported thought_level for a model, clamping high values instead of falling back to low. */
export function effortFor(model: { id: string }, reasoning: string | undefined, offered?: readonly string[]): string | undefined {
	const efforts = offered !== undefined ? offered : (knownModelEfforts.get(model.id) ?? []);
	if (efforts.length === 0) return undefined;
	if (reasoning === "off") return efforts[0];
	const fallback = efforts.includes("high") ? "high" : efforts.at(-1);
	if (!reasoning || reasoning === "auto" || reasoning === "persistent") return fallback;
	if (efforts.includes(reasoning)) return reasoning;
	const idx = EFFORT_ORDER.indexOf(reasoning as (typeof EFFORT_ORDER)[number]);
	if (idx < 0) return fallback;
	for (let i = idx - 1; i >= 0; i--) {
		if (efforts.includes(EFFORT_ORDER[i])) return EFFORT_ORDER[i];
	}
	for (let i = idx + 1; i < EFFORT_ORDER.length; i++) {
		if (efforts.includes(EFFORT_ORDER[i])) return EFFORT_ORDER[i];
	}
	return efforts[0];
}

export function parseConfigOptions(configOptions: unknown): SessionConfig | undefined {
	if (!Array.isArray(configOptions)) return undefined;
	const modelOpt = configOptions.find((opt: Json) => opt?.id === "model");
	const effortOpt = configOptions.find((opt: Json) => opt?.id === "thought_level");
	if (!modelOpt && !effortOpt) return undefined;
	const values = (opt: Json): string[] => {
		if (!Array.isArray(opt?.options)) return [];
		const out: string[] = [];
		for (const item of opt.options) {
			if (typeof item?.value === "string") out.push(item.value);
			else if (Array.isArray(item?.options)) {
				for (const sub of item.options) if (typeof sub?.value === "string") out.push(sub.value);
			}
		}
		return out;
	};
	return {
		model: typeof modelOpt?.currentValue === "string" ? modelOpt.currentValue : undefined,
		effort: typeof effortOpt?.currentValue === "string" ? effortOpt.currentValue : undefined,
		offeredEfforts: effortOpt ? values(effortOpt) : [],
	};
}

export function thinkingHeadline(thinking: string): string {
	const headings = [...thinking.matchAll(/\*\*([^*\n]{2,160})\*\*/g)];
	const raw =
		headings.at(-1)?.[1] ??
		thinking
			.split("\n")
			.map(line => line.trim())
			.find(Boolean) ??
		"";
	const clean = raw
		.replace(/^[*#>\s-]+/, "")
		.replace(/\*+$/, "")
		.replace(/\s+/g, " ")
		.trim();
	if (!clean) return "Thinking…";
	const clipped = clean.length > 80 ? `${clean.slice(0, 77).trimEnd()}…` : clean;
	return `Thinking: ${clipped}`;
}

function applyUsage(usage: Json, used: number, output: number): void {
	usage.totalTokens = used;
	usage.output = Math.min(output, used);
	usage.input = Math.max(0, used - usage.output);
}

interface Account {
	provider: string;
	/** Set for an added account, unset for the normal `agy` login. */
	dir?: string;
}

function accounts(): Account[] {
	const added = fs.existsSync(ROOT)
		? fs.readdirSync(ROOT).filter(name => fs.existsSync(tokenFile(path.join(ROOT, name))))
		: [];
	return [{ provider: "agy" }, ...added.map(name => ({ provider: `agy-${name}`, dir: path.join(ROOT, name) }))];
}

function tokenFile(dir: string): string {
	return path.join(dir, "antigravity-acp", "antigravity-oauth-token");
}

const SHARED_SETTINGS = [
	"permissions",
	"toolPermission",
	"allowNonWorkspaceAccess",
	"artifactReviewPolicy",
	"trustedWorkspaces",
] as const;

const emailCache = new Map<string, string>();

function extractEmail(log: string): string | undefined {
	return [...log.matchAll(/applyAuthResult: email=([^\s,]+@[^\s,]+)/g)].at(-1)?.[1];
}

/** The normal login's email is only in agy's log; fall back to recent logs if cli.log lacked an auth line. */
function emailOf({ provider, dir }: Account): string {
	try {
		if (dir) return JSON.parse(fs.readFileSync(tokenFile(dir), "utf8")).id_token_email ?? provider;
		const cliDir = path.join(GEMINI, "antigravity-cli");
		const candidates: string[] = [path.join(cliDir, "cli.log")];
		const logDir = path.join(cliDir, "log");
		if (fs.existsSync(logDir)) {
			const recent = fs
				.readdirSync(logDir)
				.filter(name => /^(?:cli|acp-server)-.*\.log$/.test(name))
				.map(name => {
					const file = path.join(logDir, name);
					try {
						return { file, mtime: fs.statSync(file).mtimeMs };
					} catch {
						return undefined;
					}
				})
				.filter((item): item is { file: string; mtime: number } => item !== undefined)
				.sort((a, b) => b.mtime - a.mtime)
				.slice(0, 5)
				.map(item => item.file);
			candidates.push(...recent);
		}
		for (const file of candidates) {
			try {
				const found = extractEmail(fs.readFileSync(file, "utf8"));
				if (found) {
					emailCache.set(provider, found);
					return found;
				}
			} catch {}
		}
		return emailCache.get(provider) ?? provider;
	} catch {
		return emailCache.get(provider) ?? provider;
	}
}

function writeFileAtomic(file: string, content: string, mode?: number): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
	try {
		fs.writeFileSync(tmp, content, mode !== undefined ? { mode } : undefined);
		fs.renameSync(tmp, file);
	} catch (error) {
		fs.rmSync(tmp, { force: true });
		throw error;
	}
}

export function pruneSteps(dir: string, keep = STEPS_KEEP): void {
	let names: string[];
	try {
		names = fs.readdirSync(dir).filter(name => !name.endsWith(".tmp"));
	} catch {
		return;
	}
	if (names.length <= keep) return;
	const entries = names
		.map(name => {
			const file = path.join(dir, name);
			try {
				return { file, mtime: fs.statSync(file).mtimeMs };
			} catch {
				return undefined;
			}
		})
		.filter((item): item is { file: string; mtime: number } => item !== undefined)
		.sort((a, b) => b.mtime - a.mtime);
	for (const { file } of entries.slice(keep)) fs.rmSync(file, { force: true });
}

function allocateLogFile(): string {
	fs.mkdirSync(LOGS_DIR, { recursive: true, mode: 0o700 });
	try {
		const now = Date.now();
		for (const name of fs.readdirSync(LOGS_DIR)) {
			const old = path.join(LOGS_DIR, name);
			try {
				if (now - fs.statSync(old).mtimeMs > LOG_MAX_AGE_MS) fs.rmSync(old, { force: true });
			} catch {}
		}
	} catch {}
	return path.join(LOGS_DIR, `${process.pid}-${crypto.randomUUID()}.log`);
}

function spawnAgy(account: Account, cwd: string, extra: string[] = [], logFile?: string): ChildProcess {
	const env: NodeJS.ProcessEnv = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
	// Clear added-account overrides inherited when a child omp is spawned from another agy account.
	delete env.GEMINI_HOME;
	delete env.AGY_ACP_FORCE_FILE_STORAGE;
	delete env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
	delete env.ANTIGRAVITY_APP_DATA_DIR;
	const args = ["acp"];
	if (logFile) args.push("--log-file", logFile);
	if (account.dir) {
		args.push("--gemini-dir", account.dir, "--app-data-dir", "antigravity-acp");
		// All three are needed: without them agy silently falls back to the login in the OS keyring.
		env.GEMINI_HOME = account.dir;
		env.AGY_ACP_FORCE_FILE_STORAGE = "1";
		env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
		sharePermissions(account.dir);
	}
	return spawn(AGY, [...args, ...extra], { cwd, env, stdio: ["pipe", "pipe", "ignore"] });
}

/** Gives an added account the normal one's permission & trust rules; agy keeps them next to each login. */
function sharePermissions(dir: string): void {
	const read = (file: string): Json => {
		try {
			return JSON.parse(fs.readFileSync(file, "utf8"));
		} catch {
			return {};
		}
	};
	const file = path.join(dir, "antigravity-acp", "settings.json");
	const source = read(path.join(GEMINI, "antigravity-cli", "settings.json"));
	const settings = read(file);
	const next: Json = { ...settings };
	for (const key of SHARED_SETTINGS) {
		if (source[key] !== undefined) next[key] = source[key];
		else delete next[key];
	}
	if (Bun.deepEquals(settings, next)) return;
	writeFileAtomic(file, JSON.stringify(next, null, 2));
}

class AgyError extends Error {
	constructor(
		message: string,
		readonly code?: number,
	) {
		super(message);
	}
}

/** One `agy acp` process, speaking JSON-RPC over stdio. */
class Agy {
	readonly #child: ChildProcess;
	readonly #pending = new Map<number, { resolve: (value: Json) => void; reject: (error: Error) => void }>();
	readonly #ready: Promise<unknown>;
	readonly #exit = Promise.withResolvers<void>();
	readonly logFile: string;
	#nextId = 1;
	#logOffset = 0;
	#logRest = "";
	#logDecoder = new TextDecoder();
	#logTimer?: Timer;
	#killTimer?: Timer;
	exited = false;
	onUpdate: (sessionId: string, update: Json) => void = () => {};
	onPermission: (params: Json) => Promise<Json> = async () => ({ outcome: { outcome: "cancelled" } });
	onRetry: (notice: RetryNotice) => void = () => {};

	constructor(account: Account, cwd: string) {
		this.logFile = allocateLogFile();
		this.#child = spawnAgy(account, cwd, [], this.logFile);
		const fail = (error: Error) => {
			if (this.exited) return;
			this.exited = true;
			if (this.#killTimer) {
				clearTimeout(this.#killTimer);
				this.#killTimer = undefined;
			}
			this.stopLogTail();
			this.cleanupLog();
			this.#exit.resolve();
			for (const { reject } of this.#pending.values()) reject(error);
			this.#pending.clear();
		};
		this.#child.on("error", (error: NodeJS.ErrnoException) => {
			if (error?.code === "ENOENT") {
				fail(new Error(`Could not find "${AGY}". Install Google Antigravity CLI (agy) on PATH or set AGY_BIN.`));
				return;
			}
			fail(error);
		});
		this.#child.on("exit", code => fail(new Error(`agy exited (code ${code})`)));
		this.#child.stdin!.on("error", () => {});
		readline.createInterface({ input: this.#child.stdout! }).on("line", line => this.#receive(line));
		this.#ready = this.#send("initialize", {
			protocolVersion: 1,
			clientCapabilities: {},
			clientInfo: { name: "omp", version: "1" },
		});
		this.#ready.catch(() => {});
	}

	/** Starts tailing agy's --log-file for model retry backoff lines during an active turn. */
	startLogTail(): void {
		if (this.exited || this.#logTimer) return;
		try {
			this.#logOffset = fs.statSync(this.logFile).size;
		} catch {
			this.#logOffset = 0;
		}
		this.#logRest = "";
		this.#logDecoder = new TextDecoder();
		this.#logTimer = setInterval(() => this.#pollLog(), LOG_POLL_MS);
		this.#logTimer.unref();
	}

	stopLogTail(): void {
		if (!this.#logTimer) return;
		clearInterval(this.#logTimer);
		this.#logTimer = undefined;
	}

	cleanupLog(): void {
		try {
			fs.rmSync(this.logFile, { force: true });
		} catch {}
	}

	#pollLog(): void {
		let size: number;
		try {
			size = fs.statSync(this.logFile).size;
		} catch {
			return;
		}
		if (size < this.#logOffset) {
			this.#logOffset = 0;
			this.#logRest = "";
			this.#logDecoder = new TextDecoder();
		}
		if (size === this.#logOffset) return;
		let fd: number | undefined;
		try {
			fd = fs.openSync(this.logFile, "r");
			const buf = Buffer.allocUnsafe(Math.min(65_536, size - this.#logOffset));
			let text = "";
			while (this.#logOffset < size) {
				const n = fs.readSync(fd, buf, 0, Math.min(buf.length, size - this.#logOffset), this.#logOffset);
				if (n <= 0) break;
				this.#logOffset += n;
				text += this.#logDecoder.decode(buf.subarray(0, n), { stream: true });
			}
			const lines = (this.#logRest + text).split("\n");
			this.#logRest = lines.pop() ?? "";
			for (const line of lines) {
				const notice = parseRetryLine(line);
				if (notice) this.onRetry(notice);
			}
		} catch {
			return;
		} finally {
			if (fd !== undefined) {
				try {
					fs.closeSync(fd);
				} catch {}
			}
		}
	}

	/** Prompts run as long as they need; anything else that gets no answer means a broken process. */
	async request(method: string, params: Json): Promise<Json> {
		const answer = this.#ready.then(() => this.#send(method, params));
		if (method === "session/prompt") return answer;
		const { promise: tooLate, reject } = Promise.withResolvers<never>();
		const timer = setTimeout(() => {
			reject(new AgyError(`agy did not answer ${method}`));
			this.kill();
		}, REQUEST_LIMIT_MS);
		try {
			return await Promise.race([answer, tooLate]);
		} finally {
			clearTimeout(timer);
		}
	}

	/** Whether agy has started processes that would die with it, such as a dev server. */
	get busy(): boolean {
		return Bun.spawnSync(["pgrep", "-P", String(this.#child.pid)]).exitCode === 0;
	}

	notify(method: string, params: Json): void {
		this.#write({ method, params });
	}

	kill(): void {
		this.stopLogTail();
		this.cleanupLog();
		if (this.exited) return;
		try {
			this.#child.kill();
		} catch {}
		if (!this.#killTimer) {
			this.#killTimer = setTimeout(() => {
				this.#killTimer = undefined;
				if (!this.exited) {
					try {
						this.#child.kill("SIGKILL");
					} catch {}
				}
			}, KILL_GRACE_MS);
			this.#killTimer.unref();
		}
	}

	async waitExit(timeoutMs = KILL_GRACE_MS + 500): Promise<void> {
		if (this.exited) return;
		await Promise.race([this.#exit.promise, Bun.sleep(timeoutMs)]);
	}

	#send(method: string, params: Json): Promise<Json> {
		if (this.exited) return Promise.reject(new Error("agy is not running"));
		const id = this.#nextId++;
		const { promise, resolve, reject } = Promise.withResolvers<Json>();
		this.#pending.set(id, { resolve, reject });
		this.#write({ id, method, params });
		return promise;
	}

	#write(message: Json): void {
		if (!this.exited) this.#child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
	}

	#receive(line: string): void {
		let message: Json;
		try {
			message = JSON.parse(line);
		} catch {
			return;
		}
		if (message.method === "session/update") {
			this.onUpdate(message.params.sessionId, message.params.update);
		} else if (message.method === "session/request_permission") {
			this.onPermission(message.params).then(result => this.#write({ id: message.id, result }));
		} else if (message.method) {
			if (message.id !== undefined) {
				this.#write({ id: message.id, error: { code: -32601, message: "Method not found" } });
			}
		} else {
			const waiting = this.#pending.get(message.id);
			this.#pending.delete(message.id);
			if (message.error) {
				const signIn = message.error.code === -32000 ? " Sign in with `agy`, or `/agy login <name>` for an added account." : "";
				waiting?.reject(new AgyError(`agy: ${message.error.message}.${signIn}`, message.error.code));
			} else waiting?.resolve(message.result ?? {});
		}
	}
}

/** What another omp process needs to carry on with an agy conversation. */
interface Saved {
	step: number;
	origin: number;
	seen: string[];
	pid: number;
}

const savedFile = (id: string) => path.join(ROOT, ".steps", id);

function loadSaved(id: string): Saved | undefined {
	try {
		return JSON.parse(fs.readFileSync(savedFile(id), "utf8"));
	} catch {
		return undefined;
	}
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function isGroupAlive(pid: number): boolean {
	try {
		process.kill(-pid, 0);
		return true;
	} catch (error: any) {
		return error?.code === "EPERM";
	}
}

export interface DaemonRecord {
	id: string;
	name: string;
	pid: number;
	command: string;
	cwd: string;
	logFile: string;
	startedAt: number;
	exitedAt?: number;
	exitCode?: number | null;
	signal?: NodeJS.Signals | null;
}

/** Detached background processes managed by omp outside agy's TaskRunner and process group. */
export class DaemonManager {
	readonly records = new Map<string, DaemonRecord>();

	constructor(private readonly logDir = path.join(ROOT, ".daemons")) {}

	start(command: string, cwd: string, name?: string): DaemonRecord {
		const trimmed = command.trim();
		if (!trimmed) throw new Error("daemon_start requires a non-empty command.");
		fs.mkdirSync(this.logDir, { recursive: true, mode: 0o700 });
		this.#pruneLogs();
		const id = crypto.randomUUID().slice(0, 8);
		const logFile = path.join(this.logDir, `${id}.log`);
		const fd = fs.openSync(logFile, "a", 0o600);
		let child: ChildProcess;
		try {
			const [shell, shellArgs] =
				process.platform === "win32"
					? [process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", trimmed]]
					: ["bash", ["-lc", trimmed]];
			child = spawn(shell, shellArgs, {
				cwd,
				detached: true,
				stdio: ["ignore", fd, fd],
			});
		} finally {
			fs.closeSync(fd);
		}
		child.unref();
		if (!child.pid) throw new Error("Failed to start daemon process.");
		const record: DaemonRecord = {
			id,
			name: name?.trim() || trimmed.slice(0, 60),
			pid: child.pid,
			command: trimmed,
			cwd,
			logFile,
			startedAt: Date.now(),
		};
		child.once("exit", (code, signal) => {
			record.exitCode = code;
			record.signal = signal;
			record.exitedAt ??= Date.now();
		});
		child.once("error", () => {
			record.exitedAt ??= Date.now();
		});
		this.records.set(id, record);
		return record;
	}

	list(): (DaemonRecord & { running: boolean })[] {
		const out: (DaemonRecord & { running: boolean })[] = [];
		for (const record of this.records.values()) {
			const running = (record.exitedAt === undefined && isAlive(record.pid)) || isGroupAlive(record.pid);
			if (!running && record.exitedAt === undefined) record.exitedAt = Date.now();
			out.push({ ...record, running });
		}
		return out;
	}

	async stop(id: string): Promise<{ record: DaemonRecord; alreadyStopped: boolean }> {
		const record = this.records.get(id);
		if (!record) throw new Error(`Unknown daemon: ${id}`);
		const alive = () => (record.exitedAt === undefined && isAlive(record.pid)) || isGroupAlive(record.pid);
		if (!alive()) {
			record.exitedAt ??= Date.now();
			return { record, alreadyStopped: true };
		}
		const signalGroup = (sig: NodeJS.Signals) => {
			try {
				process.kill(-record.pid, sig);
			} catch {
				try {
					process.kill(record.pid, sig);
				} catch {}
			}
		};
		signalGroup("SIGTERM");
		const deadline = Date.now() + DAEMON_STOP_GRACE_MS;
		while (alive() && Date.now() < deadline) await Bun.sleep(50);
		if (alive()) {
			signalGroup("SIGKILL");
			const killDeadline = Date.now() + 500;
			while (alive() && Date.now() < killDeadline) await Bun.sleep(25);
		}
		record.exitedAt ??= Date.now();
		return { record, alreadyStopped: false };
	}

	#pruneLogs(): void {
		const active = new Set([...this.records.values()].map(record => record.logFile));
		try {
			const cutoff = Date.now() - DAEMON_LOG_DAYS * 86_400_000;
			for (const name of fs.readdirSync(this.logDir)) {
				const file = path.join(this.logDir, name);
				if (active.has(file)) continue;
				try {
					if (fs.statSync(file).mtimeMs < cutoff) fs.rmSync(file, { force: true });
				} catch {}
			}
		} catch {}
	}
}

/** An omp session's conversation in agy. */
class Conversation {
	readonly agy: Agy;
	readonly secret = crypto.randomUUID();
	readonly queue: Event[] = [];
	/** agy's MCP requests waiting for an omp tool result, by omp tool call ID. */
	readonly calls = new Map<string, (text: string, isError: boolean) => void>();
	readonly #open = new Set<string>();
	/** Requests that agy has not answered: a steer runs beside the prompt it steers. */
	#running = 0;
	#idle = Promise.withResolvers<void>();
	#wake = Promise.withResolvers<void>();
	readonly #configs = new Map<string, SessionConfig>();
	id = "";
	/** Number of omp messages this conversation holds; a mismatch means the user rewound. */
	step = 0;
	/** Timestamp of omp's first message; it changes when omp compacts. */
	origin = 0;
	used = 0;
	output = 0;
	attached = false;
	/** omp messages sent since agy's last complete answer. agy keeps those of a stopped or failed turn. */
	seen = new Set<string>();
	/** Open approval dialogs, by agy tool call. agy refuses prompts while one is open. */
	readonly dialogs = new Map<string, AbortController>();
	readonly commands = new Set(COMMANDS);
	/** Ended for omp although agy never said so; anything more it sends starts a new turn. */
	parked = false;
	/** Consecutive errors that come from the conversation itself. */
	failures = 0;
	lastUpdate = Date.now();
	/** Asks omp for a turn, for work agy did by itself. */
	onWake: () => void = () => {};
	#woken = false;
	/** The error agy is retrying after; cleared by the next sign of life. */
	#retrying?: RetryNotice;
	/** Monotonic count of turn content/tool updates (excludes usage/command metadata). */
	#contentSeq = 0;
	/** Set while a stop is under way; nothing new may be sent until it is over. */
	stopping?: Promise<void>;
	#closing?: Promise<void>;
	#idleTimer?: Timer;
	tools: Json[] = [];

	constructor(
		readonly account: Account,
		readonly cwd: string,
	) {
		this.agy = new Agy(account, cwd);
		this.agy.onUpdate = (id, update) => {
			if (id === this.id) {
				this.lastUpdate = Date.now();
				if (this.#retrying) {
					this.#retrying = undefined;
					this.push({ type: "clearRetry" });
				}
				this.#update(update);
			} else this.side.get(id)?.(update);
		};
		this.agy.onRetry = notice => {
			if (!this.running) return;
			this.#retrying = notice;
			this.push({ type: "retry", notice });
		};
	}

	readonly side = new Map<string, (update: Json) => void>();

	get running(): boolean {
		return this.#running > 0;
	}

	get nativeOpen(): boolean {
		return this.#open.size > 0;
	}

	/** Stops waiting for agy's unfinished tools: background commands, and questions, which never report an end. */
	releaseNative(): string[] {
		const ids = [...this.#open];
		this.#open.clear();
		return ids;
	}

	/** Returns whether agy still remembers `last`, or starts from nothing. */
	async open(url: string, origin: number, last?: { id: string; step: number }): Promise<boolean> {
		const params = {
			cwd: this.cwd,
			mcpServers: [{ type: "http", name: "omp", url: `${url}/${this.secret}`, headers: [] }],
			_meta: { antigravity: { eagerMcpServers: ["omp"] } },
		};
		this.origin = origin;
		const saved = last && loadSaved(last.id);
		// A later step means the user rewound, another origin that omp compacted: agy remembers too much.
		if (last && saved?.step === last.step && saved.origin === origin) {
			// Two processes writing to one conversation would mix their turns.
			const taken = saved.pid !== process.pid && isAlive(saved.pid);
			for (let attempt = 0; attempt < 2; attempt++) {
				try {
					const answer = await this.agy.request(taken ? "session/fork" : "session/resume", { ...params, sessionId: last.id });
					this.id = taken ? answer.sessionId : last.id;
					this.recordConfig(this.id, answer.configOptions);
					this.step = last.step;
					this.seen = new Set(saved.seen);
					// agy picks up a turn that its last process left unfinished.
					if (!taken) this.agy.notify("session/cancel", { sessionId: this.id });
					this.save();
					return true;
				} catch (error) {
					if (this.agy.exited) throw error;
					// Not found. Other failures may pass.
					if (error instanceof AgyError && error.code === -32002) break;
				}
			}
		}
		const created = await this.agy.request("session/new", params);
		this.id = created.sessionId;
		this.recordConfig(this.id, created.configOptions);
		return false;
	}

	recordConfig(sessionId: string, configOptions: unknown): void {
		const parsed = parseConfigOptions(configOptions);
		if (parsed) this.#configs.set(sessionId, parsed);
	}

	clearConfig(sessionId: string): void {
		this.#configs.delete(sessionId);
	}

	save(): void {
		const file = savedFile(this.id);
		const saved: Saved = { step: this.step, origin: this.origin, seen: [...this.seen], pid: process.pid };
		writeFileAtomic(file, JSON.stringify(saved));
		pruneSteps(path.dirname(file));
	}

	/** After an error agy may have lost the model it was set to. */
	failed(message: string): void {
		this.#configs.delete(this.id);
		this.failures = /checkpoint|INVALID_ARGUMENT|\b400\b/.test(message) ? this.failures + 1 : 0;
	}

	async configure(model: string, reasoning: string | undefined, sessionId = this.id): Promise<void> {
		let state = this.#configs.get(sessionId);
		if (state?.model !== model) {
			const answer = await this.agy.request("session/set_config_option", { sessionId, configId: "model", value: model });
			const parsed = parseConfigOptions(answer.configOptions);
			state = parsed ? { ...parsed, model: parsed.model ?? model } : { model, effort: undefined, offeredEfforts: undefined };
			this.#configs.set(sessionId, state);
		}
		const effort = effortFor({ id: model }, reasoning, state.offeredEfforts);
		if (!effort || state.effort === effort) return;
		try {
			const answer = await this.agy.request("session/set_config_option", { sessionId, configId: "thought_level", value: effort });
			const parsed = parseConfigOptions(answer.configOptions);
			this.#configs.set(sessionId, parsed ? { ...parsed, model: parsed.model ?? model, effort: parsed.effort ?? effort } : { ...state, model, effort });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (effort !== "high" && /not offered|unsupported|invalid.*thought/i.test(message)) {
				const fallback = effortFor({ id: model }, "high");
				if (fallback && fallback !== effort && state.effort !== fallback) {
					const answer = await this.agy.request("session/set_config_option", { sessionId, configId: "thought_level", value: fallback });
					const parsed = parseConfigOptions(answer.configOptions);
					this.#configs.set(sessionId, parsed ? { ...parsed, model: parsed.model ?? model, effort: parsed.effort ?? fallback } : { ...state, model, effort: fallback });
					return;
				}
			}
			throw error;
		}
	}

	/** Starts a turn, or steers the running one. `keys` are the omp messages in it. */
	prompt(blocks: Block[], keys: string[]): void {
		clearTimeout(this.#idleTimer);
		this.parked = false;
		for (const key of keys) this.seen.add(key);
		this.save();
		const seq = this.#contentSeq;
		this.lastUpdate = Date.now();
		if (this.#running++ === 0) {
			this.#idle = Promise.withResolvers<void>();
			this.#retrying = undefined;
			this.agy.startLogTail();
		}
		const stale = this.queue.findIndex(event => event.type === "done");
		if (stale >= 0) this.queue.splice(stale, 1);
		this.agy.request("session/prompt", { sessionId: this.id, prompt: blocks }).then(
			({ stopReason }) => {
				const ok = stopReason === "end_turn" || stopReason === "cancelled";
				this.#settled(ok ? { type: "done" } : { type: "error", message: `agy stopped early: ${stopReason}` });
			},
			error => {
				// Refused before any content/tool output arrived, so agy has not kept it.
				if (this.#contentSeq === seq) {
					for (const key of keys) this.seen.delete(key);
					this.save();
				}
				this.#settled({ type: "error", message: String(error.message) });
			},
		);
	}

	#settled(event: Event): void {
		if (--this.#running > 0 && event.type === "done") return;
		this.push(event.type === "done" ? { ...event, unresolved: this.#retrying?.reason } : event);
		if (this.#running > 0) return;
		this.#retrying = undefined;
		this.agy.stopLogTail();
		this.#idle.resolve();
		this.#closeWhenIdle();
	}

	#closeWhenIdle(): void {
		clearTimeout(this.#idleTimer);
		if (this.agy.exited) return;
		this.#idleTimer = setTimeout(() => {
			if (this.running || this.agy.exited) return;
			if (this.side.size > 0 || this.attached || this.agy.busy) this.#closeWhenIdle();
			else this.agy.kill();
		}, IDLE_LIMIT_MS);
		this.#idleTimer.unref();
	}

	/** Stops this conversation and terminates its agy process immediately so it cannot keep running in the background. */
	dispose(): void {
		clearTimeout(this.#idleTimer);
		this.#idleTimer = undefined;
		this.onWake = () => {};
		for (const dialog of this.dialogs.values()) dialog.abort();
		for (const answer of this.calls.values()) answer("Conversation closed.", true);
		if (!this.agy.exited) {
			if (this.id) {
				this.agy.notify("session/cancel", { sessionId: this.id });
				this.agy.notify("session/close", { sessionId: this.id });
			}
			this.agy.kill();
		}
	}

	/** Closes the conversation and waits for its agy process (and any child tasks) to exit. */
	close(): Promise<void> {
		return (this.#closing ??= (async () => {
			this.dispose();
			if (!this.agy.exited) await this.agy.waitExit();
		})());
	}

	/** Stops the turn and drops what it still sends. */
	cancel(): Promise<void> {
		this.stopping ??= this.#cancel().finally(() => {
			this.stopping = undefined;
		});
		return this.stopping;
	}

	async #cancel(): Promise<void> {
		if (!this.running) return;
		this.agy.notify("session/cancel", { sessionId: this.id });
		for (const dialog of this.dialogs.values()) dialog.abort();
		for (const answer of this.calls.values()) answer("Cancelled by the user.", true);
		const stopped = await Promise.race([this.#idle.promise.then(() => true), Bun.sleep(CANCEL_LIMIT_MS)]);
		if (!stopped) this.agy.kill();
		this.queue.length = 0;
	}

	push(event: Event): void {
		this.queue.push(event);
		this.#wake.resolve();
		const shows = event.type === "text" || event.type === "native" || event.type === "call";
		if (!shows || this.attached || this.#woken || (this.running && !this.parked)) return;
		this.#woken = true;
		this.onWake();
	}

	attach(): void {
		this.attached = true;
		this.#woken = false;
	}

	/** Resolves once the queue holds an event. */
	async ready(): Promise<void> {
		if (this.queue.length > 0) return;
		this.#wake = Promise.withResolvers<void>();
		await this.#wake.promise;
	}

	#update(update: Json): void {
		switch (update.sessionUpdate) {
			case "agent_message_chunk":
				if (update.content?.text) {
					this.#contentSeq++;
					this.push({ type: "text", text: update.content.text });
				}
				break;
			case "agent_thought_chunk":
				if (update.content?.text) {
					this.#contentSeq++;
					this.push({ type: "thought", text: update.content.text });
				}
				break;
			case "available_commands_update":
				for (const command of update.availableCommands ?? []) this.commands.add(command.name);
				break;
			case "config_option_update":
				this.recordConfig(this.id, update.configOptions);
				break;
			case "usage_update":
				this.used = update.used ?? this.used;
				this.output = update._meta?.antigravity?.turnUsage?.outputTokens ?? this.output;
				this.push({ type: "usage", used: this.used, output: this.output });
				break;
			case "tool_call": {
				const input: Json = update.rawInput ?? {};
				this.#contentSeq++;
				// omp shows its own tools' calls itself.
				if (isOwnCall(update, input)) break;
				this.#open.add(update.toolCallId);
				this.push({ type: "native", id: update.toolCallId, ...card(update, input) });
				break;
			}
			case "tool_call_update": {
				this.#contentSeq++;
				const ended = update.status === "completed" || update.status === "failed";
				if (ended) this.dialogs.get(update.toolCallId)?.abort();
				if (!ended || !this.#open.delete(update.toolCallId)) break;
				this.push({ type: "nativeDone", id: update.toolCallId, isError: update.status === "failed", ...output(update) });
				break;
			}
		}
	}
}

function isOwnCall(update: Json, input: Json): boolean {
	const toolName = String(update.name ?? input.ToolName ?? input.toolName ?? "");
	if (/(?:^|_)daemon_(?:start|list|stop)$/.test(toolName)) return false;
	return (input.ServerName ?? input.serverName ?? input.server_name) === "omp" || /^mcp_+omp_/.test(toolName);
}

/** The omp tool card an agy tool call is shown as. */
function card(update: Json, input: Json): { name: string; args: Json } {
	const i = input.toolSummary ?? update.title ?? update.name;
	const file = input.Path ?? update.locations?.[0]?.path;
	if (update.kind === "execute" && input.CommandLine) return { name: "bash", args: { command: input.CommandLine, i } };
	if (update.kind === "read" && file) return { name: "read", args: { path: file, i } };
	if (update.kind === "edit" && file) return { name: "edit", args: { path: file, i } };
	return { name: update.name ?? "agy", args: { ...input, i } };
}

function output(update: Json): { text: string; details?: Json } {
	const parts: Json[] = update.content ?? [];
	const diffs = parts.filter(part => part.type === "diff");
	if (diffs.length > 0) {
		const diff = diffs.map(part => lineDiff(part.oldText ?? "", part.newText ?? "")).join("\n");
		return { text: `Edited ${diffs.map(part => part.path).join(", ")}`, details: { path: diffs[0].path, diff } };
	}
	const text = parts.map(part => part.content?.text ?? "").join("\n");
	return { text: text.replace(/^Command exited with code 0\.\n\nCommand output:\n/, "").replaceAll("\r\n", "\n") };
}

/** One hunk in omp's `<sign><line>|<text>` form, from the first changed line to the last. */
function lineDiff(before: string, after: string): string {
	const a = before.split("\n");
	const b = after.split("\n");
	let start = 0;
	while (start < a.length && start < b.length && a[start] === b[start]) start++;
	let end = 0;
	while (end < a.length - start && end < b.length - start && a.at(-1 - end) === b.at(-1 - end)) end++;
	const rows: string[] = [];
	for (let i = Math.max(0, start - 2); i < start; i++) rows.push(` ${i + 1}|${a[i]}`);
	for (let i = start; i < a.length - end; i++) rows.push(`-${i + 1}|${a[i]}`);
	for (let i = start; i < b.length - end; i++) rows.push(`+${i + 1}|${b[i]}`);
	for (let i = b.length - end; i < Math.min(b.length, b.length - end + 2); i++) rows.push(` ${i + 1}|${b[i]}`);
	return rows.join("\n");
}

function toBlocks(content: string | Json[]): Block[] {
	if (typeof content === "string") return [{ type: "text", text: content }];
	return content.flatMap((part): Block[] => {
		if (part.type === "text") return [{ type: "text", text: part.text }];
		if (part.type === "image") return [{ type: "image", data: part.data, mimeType: part.mimeType }];
		return [];
	});
}

function plainText(content: string | Json[]): string {
	return toBlocks(content)
		.map(block => (block.type === "text" ? block.text : "[image]"))
		.join("\n");
}

/** Saves text too long for a prompt where agy can read it. */
function spill(text: string): string {
	const dir = path.join(ROOT, ".spill");
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	for (const name of fs.readdirSync(dir)) {
		const old = path.join(dir, name);
		if (Date.now() - fs.statSync(old).mtimeMs > SPILL_DAYS * 86_400_000) fs.rmSync(old);
	}
	const file = path.join(dir, `${crypto.randomUUID()}.md`);
	fs.writeFileSync(file, text, { mode: 0o600 });
	return file;
}

/** The part of omp's system prompt that is about this subagent: its role, shared context and rules. agy has its own for the rest. */
function subagentBrief(systemPrompt: string | string[] | undefined): string | undefined {
	const text = [systemPrompt ?? ""].flat().join("\n");
	if (!/^\S+ Coop$/m.test(text)) return undefined;
	const project = text.lastIndexOf("</project-context>");
	const start = text.indexOf("</critical>", project);
	return text.slice(start < 0 ? project : start + "</critical>".length).trim();
}

/** Keeps agy from acting on commands that are only mentioned, as in "the docs describe /goal". */
function disarm(text: string, commands: Iterable<string>): string {
	const names = [...commands].map(name => name.replace(/[^\w-]/g, "\\$&")).join("|");
	return text.replace(new RegExp(`(^|[^\\w/.~-])/(?=(?:${names})(?![\\w/.-]))`, "g"), "$1/\u200B");
}

const messageKey = (message: Json): string => message.toolCallId ?? `${message.role}:${message.timestamp}`;

/** Splits text into parts of at most `limit` bytes. */
function split(text: string, limit: number): string[] {
	const parts: string[] = [];
	let part = "";
	let size = 0;
	for (const line of text.match(/[^\n]{0,20000}\n?/g) ?? []) {
		const bytes = Buffer.byteLength(line);
		if (size + bytes > limit && part) {
			parts.push(part);
			part = "";
			size = 0;
		}
		part += line;
		size += bytes;
	}
	return part ? [...parts, part] : parts;
}

/** Drops the oldest images past what agy takes in one prompt. */
function fitImages(blocks: Block[]): Block[] {
	let room = IMAGE_LIMIT;
	return blocks
		.toReversed()
		.map((block): Block => {
			if (block.type === "text") return block;
			room -= block.data.length;
			return room >= 0 ? block : { type: "text", text: "[image left out: too large for one message]" };
		})
		.toReversed();
}

/** Moves the longest texts to files until the prompt is under agy's limit; the conversation so far goes last. */
function fit(all: Block[]): Block[] {
	const blocks = fitImages(all);
	const texts = blocks.flatMap((block, index) => (block.type === "text" ? [{ index, text: block.text, bytes: Buffer.byteLength(block.text) }] : []));
	let size = texts.reduce((sum, item) => sum + item.bytes, 0);
	const isHistory = (text: string) => text.startsWith("<conversation-so-far>");
	texts.sort((a, b) => Number(isHistory(a.text)) - Number(isHistory(b.text)) || b.bytes - a.bytes);
	const fitted = [...blocks];
	for (const { index, text, bytes } of texts) {
		if (size <= PROMPT_LIMIT) break;
		const short = `${text.slice(0, 1000)}\n[... shortened: the full text is in ${spill(text)}. Read it before answering.]\n${text.slice(-1000)}`;
		fitted[index] = { type: "text", text: short };
		size -= bytes - Buffer.byteLength(short);
	}
	return fitted;
}

/** One message as text, with up to `detail` characters of each tool call and result. */
function render(message: Json, detail: number): string {
	if (message.role === "toolResult") {
		return detail ? `## Result of ${message.toolName}\n${plainText(message.content).slice(0, detail)}` : "";
	}
	if (message.role !== "assistant") return `## ${message.role === "user" ? "User" : "System"}\n${plainText(message.content)}`;
	const parts = message.content.map((part: Json) => {
		if (part.type === "text") return part.text;
		if (part.type === "toolCall" && detail) return `[called ${part.name} ${JSON.stringify(part.arguments).slice(0, detail)}]`;
		return "";
	});
	const text = parts.filter(Boolean).join("\n");
	return text && `## Assistant\n${text}`;
}

/** Leaves out the middle of a text longer than `limit` bytes. */
function shorten(text: string, limit: number): string {
	const bytes = Buffer.byteLength(text);
	if (bytes <= limit) return text;
	const half = Math.max(0, Math.floor(((limit - 60) * text.length) / bytes / 2));
	return `${text.slice(0, half)}\n[... ${text.length - 2 * half} characters left out ...]\n${half > 0 ? text.slice(-half) : ""}`;
}

/** Messages agy has not seen: all that was said, shortened as needed, then tool use from the newest back as far as it fits. */
function transcript(original: Json[], commands: Iterable<string>, newest = ""): Block[] {
	const { messages, images } = numberImages(original);
	const said = messages.map(message => render(message, 0));
	const total = (texts: string[]) => texts.reduce((sum, text) => sum + Buffer.byteLength(text), 0);
	let lines = said;
	for (const limit of [8000, 4000, 2000, 1000, 500]) {
		if (total(lines) <= TRANSCRIPT_LIMIT) break;
		lines = said.map(text => shorten(text, limit));
	}
	lines = [...lines];
	let room = TRANSCRIPT_LIMIT - total(lines);
	let first = 0;
	while (room < 0) {
		room += Buffer.byteLength(lines[first]);
		lines[first++] = "";
	}
	for (let i = lines.length - 1; i >= first; i--) {
		const longer = shorten(said[i], Buffer.byteLength(lines[i]) + room);
		room -= Buffer.byteLength(longer) - Buffer.byteLength(lines[i]);
		lines[i] = longer;
	}
	for (let i = lines.length - 1; i >= first; i--) {
		if (lines[i] !== said[i]) continue;
		const detailed = render(messages[i], 1000);
		const extra = Buffer.byteLength(detailed) - Buffer.byteLength(lines[i]);
		if (extra > room) break;
		room -= extra;
		lines[i] = detailed;
	}
	const record = spill(messages.map(message => render(message, Number.POSITIVE_INFINITY)).filter(Boolean).join("\n\n"));
	const hint = newest && `The newest message follows this record. It begins: ${JSON.stringify(newest.slice(0, 500))}\n`;
	const text = `<conversation-so-far>
${hint}You are joining this conversation now. All of this already happened: use it as background, and do not continue or redo old work unless asked. Tool use and long messages are shortened here${first > 0 ? " and the oldest messages are left out" : ""}; the complete record is in ${record}.

${disarm(lines.slice(first).filter(Boolean).join("\n\n"), commands)}
</conversation-so-far>`;
	return [{ type: "text", text }, ...images];
}

/** Takes the images out of messages, leaving a number in their place; the oldest are dropped past the limit. */
function numberImages(messages: Json[]): { messages: Json[]; images: Block[] } {
	const parts = (message: Json): Json[] => (Array.isArray(message.content) ? message.content : []);
	const all = messages.flatMap(parts).filter(part => part.type === "image");
	let room = IMAGE_LIMIT / 2;
	const kept = all.slice(all.findLastIndex(part => (room -= part.data.length) < 0) + 1);
	const numbered = messages.map(message => {
		if (!parts(message).some(part => part.type === "image")) return message;
		const content = parts(message).map(part => {
			if (part.type !== "image") return part;
			const index = kept.indexOf(part);
			return { type: "text", text: index < 0 ? "[image, left out]" : `[image ${index + 1}, attached below]` };
		});
		return { ...message, content };
	});
	const images = kept.flatMap((part, index): Block[] => [
		{ type: "text", text: `Image ${index + 1} of the conversation so far:` },
		{ type: "image", data: part.data, mimeType: part.mimeType },
	]);
	return { messages: numbered, images };
}

/** agy, or Google behind it, answers 400 to these parts of a tool schema on every turn. */
function plainSchema(schema: unknown): unknown {
	if (Array.isArray(schema)) return schema.map(plainSchema);
	if (!schema || typeof schema !== "object") return schema;
	const plain: Json = Object.fromEntries(Object.entries(schema).map(([key, value]) => [key, key === "enum" ? value : plainSchema(value)]));
	if (Array.isArray(plain.enum)) {
		plain.enum = plain.enum.filter((value: unknown) => typeof value === "string" && value !== "");
		if (plain.enum.length === 0) delete plain.enum;
	}
	if (plain.type === "array" && !plain.items) plain.items = { type: "string" };
	return plain;
}

/**
 * State of all sessions in this omp process, by omp session ID. omp loads a copy of
 * this extension for each subagent, and the newest copy's provider serves every session.
 */
interface Shared {
	conversations: Map<string, Conversation>;
	/** In-flight teardowns by session key so a replacement agy waits for the old process to exit. */
	closing: Map<string, Promise<void>>;
	daemons: DaemonManager;
	contexts: Map<string, ExtensionContext>;
	/** The last turn of each session. omp starts the next one before an interrupted one has wound down. */
	turns: Map<string, Promise<void>>;
	/** Starts an omp turn in a session. */
	wakers: Map<string, () => void>;
	server?: Bun.Server<undefined>;
}

function sharedState(): Shared {
	const key = Symbol.for("omp-agy");
	const holder = globalThis as { [key: symbol]: Shared | undefined };
	if (!holder[key]) {
		const state: Shared = {
			conversations: new Map(),
			closing: new Map(),
			daemons: new DaemonManager(),
			contexts: new Map(),
			turns: new Map(),
			wakers: new Map(),
		};
		holder[key] = state;
		process.once("exit", () => {
			for (const conversation of state.conversations.values()) {
				conversation.dispose();
			}
		});
	}
	return holder[key]!;
}

export default function agyExtension(pi: ExtensionAPI) {
	const shared = sharedState();
	const { conversations, contexts, turns } = shared;

	async function closeConversation(key: string, target?: Conversation): Promise<void> {
		const conv = target ?? conversations.get(key);
		if (!conv) return;
		if (conversations.get(key) === conv) conversations.delete(key);
		const closing = conv.close();
		const prev = shared.closing.get(key);
		const done = (prev ? Promise.all([prev, closing]).then(() => undefined) : closing).finally(() => {
			if (shared.closing.get(key) === done) shared.closing.delete(key);
		});
		shared.closing.set(key, done);
		await done;
	}

	/** MCP server with omp's tools, one path per conversation. */
	function serverUrl(): string {
		shared.server ??= Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			idleTimeout: 255,
			async fetch(request) {
				const secret = new URL(request.url).pathname.slice(1);
				const conversation = [...conversations.values()].find(item => item.secret === secret);
				if (!conversation) return new Response(null, { status: 404 });
				if (request.method !== "POST") return new Response(null, { status: 405 });
				const message: Json = await request.json();
				if (message.id === undefined) return new Response(null, { status: 202 });
				const result = await answer(conversation, message.method, message.params ?? {});
				return Response.json(
					result
						? { jsonrpc: "2.0", id: message.id, result }
						: { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } },
				);
			},
		});
		shared.server.unref();
		return `http://127.0.0.1:${shared.server.port}`;
	}

	async function answer(conversation: Conversation, method: string, params: Json): Promise<Json | undefined> {
		if (method === "initialize") {
			return {
				protocolVersion: params.protocolVersion,
				capabilities: { tools: {} },
				serverInfo: { name: "omp", version: "1" },
				instructions: INSTRUCTIONS,
			};
		}
		if (method === "ping") return {};
		if (method === "tools/list") return { tools: mcpTools(conversation.tools) };
		if (method !== "tools/call") return undefined;

		const args: Json = params.arguments ?? {};
		let name: string = params.name;
		let input = args;
		if (name === "daemon_start") {
			const command = typeof args.command === "string" ? args.command.trim() : "";
			if (!command) return failed("daemon_start requires a non-empty command.");
			const cwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd : conversation.cwd;
			try {
				const record = shared.daemons.start(command, cwd, typeof args.name === "string" ? args.name : undefined);
				return {
					content: [
						{
							type: "text",
							text: JSON.stringify(
								{ id: record.id, name: record.name, pid: record.pid, cwd: record.cwd, logFile: record.logFile, status: "running" },
								null,
								2,
							),
						},
					],
					isError: false,
				};
			} catch (error) {
				return failed(error instanceof Error ? error.message : String(error));
			}
		}
		if (name === "daemon_list") {
			const items = shared.daemons.list();
			if (items.length === 0) return { content: [{ type: "text", text: "No daemons started." }], isError: false };
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify(
							items.map(item => ({
								id: item.id,
								name: item.name,
								pid: item.pid,
								status: item.running ? "running" : `exited(${item.exitCode ?? item.signal ?? "unknown"})`,
								cwd: item.cwd,
								logFile: item.logFile,
								startedAt: new Date(item.startedAt).toISOString(),
							})),
							null,
							2,
						),
					},
				],
				isError: false,
			};
		}
		if (name === "daemon_stop") {
			const id = typeof args.id === "string" ? args.id.trim() : "";
			if (!id) return failed("daemon_stop requires an id.");
			try {
				const { record, alreadyStopped } = await shared.daemons.stop(id);
				return {
					content: [
						{
							type: "text",
							text: alreadyStopped
								? `Daemon ${record.id} (${record.name}) was already stopped.`
								: `Stopped daemon ${record.id} (${record.name}, pid ${record.pid}).`,
						},
					],
					isError: false,
				};
			} catch (error) {
				return failed(error instanceof Error ? error.message : String(error));
			}
		}
		if (name === "agent_message") {
			name = "write";
			input = { path: `agent://${args.to}`, content: args.text, i: `Messaging ${args.to}` };
		} else if (name === "agent_read") {
			if (!/^(agent|history|proc|local):\/\//.test(args.uri)) return failed("Unsupported URI scheme. Allowed schemes: agent, history, proc, local.");
			name = "read";
			input = { path: args.uri, i: "Reading agent output" };
		} else if (!SHARED_TOOLS.includes(name)) return failed(`Unknown tool: ${name}`);

		const id = `omp-${crypto.randomUUID()}`;
		const { promise, resolve } = Promise.withResolvers<Json>();
		const settle = (text: string, isError: boolean) => {
			clearTimeout(timer);
			conversation.calls.delete(id);
			resolve({ content: [{ type: "text", text }], isError });
		};
		const timer = setTimeout(
			() => settle("Still running. End your turn now if nothing else is left to do: the result is delivered to you as a message.", false),
			CALL_LIMIT_MS,
		);
		conversation.calls.set(id, settle);
		conversation.push({ type: "call", id, name, args: input });
		return promise;
	}

	const failed = (text: string): Json => ({ content: [{ type: "text", text }], isError: true });

	function mcpTools(tools: Json[]): Json[] {
		const sharedTools = tools
			.filter(tool => SHARED_TOOLS.includes(tool.name))
			.map(tool => ({ name: tool.name, description: tool.description, inputSchema: plainSchema(tool.parameters) }));
		const text = (description: string) => ({ type: "string", description });
		const daemons = [
			{
				name: "daemon_start",
				description: "Start a detached background process (e.g. dev server, watcher) managed by omp outside agy so Esc/interrupts and model switches will not kill it. Output is written to a log file.",
				inputSchema: {
					type: "object",
					properties: {
						command: text("Shell command to run via bash -lc"),
						name: text("Optional short label for this daemon"),
						cwd: text("Optional working directory (defaults to the session cwd)"),
					},
					required: ["command"],
				},
			},
			{
				name: "daemon_list",
				description: "List background daemons started via daemon_start in this omp process, with their status, PID and log path.",
				inputSchema: { type: "object", properties: {} },
			},
			{
				name: "daemon_stop",
				description: "Stop a background daemon started via daemon_start (SIGTERM then SIGKILL to its process group).",
				inputSchema: {
					type: "object",
					properties: { id: text("Daemon ID returned by daemon_start or daemon_list") },
					required: ["id"],
				},
			},
		];
		if (!tools.some(tool => tool.name === "write")) return [...sharedTools, ...daemons];
		return [
			...sharedTools,
			...daemons,
			{
				name: "agent_message",
				description: "Send a message to an omp subagent, running or finished. A finished one resumes with it.",
				inputSchema: { type: "object", properties: { to: text("Agent ID"), text: text("Message") }, required: ["to", "text"] },
			},
			{
				name: "agent_read",
				description: "Read an omp subagent's result or transcript.",
				inputSchema: { type: "object", properties: { uri: text("agent://<id> or history://<id>") }, required: ["uri"] },
			},
		];
	}

	async function askPermission(sessionKey: string, conversation: Conversation, params: Json): Promise<Json> {
		const options: Json[] = params.options ?? [];
		const cancelled = { outcome: { outcome: "cancelled" } };
		// Prefer this session's UI context; a subagent has no UI of its own so fall back to any UI context.
		const ownContext = contexts.get(sessionKey);
		const context = ownContext?.hasUI ? ownContext : [...contexts.values()].find(item => item.hasUI);
		if (!context) return cancelled;
		const call: Json = params.toolCall ?? {};
		const input: Json = call.rawInput ?? call.args ?? {};
		const subject = input.CommandLine ?? input.Path ?? "";
		const title = `agy: ${call.title ?? "run a tool"}${subject && subject !== call.title ? `\n${subject}` : ""}`;
		const labels = options.map((option, index) => (options.findIndex(item => item.name === option.name) === index ? option.name : `${option.name} (${index + 1})`));
		const dialog = new AbortController();
		conversation.dialogs.set(call.toolCallId, dialog);
		try {
			const picked = await context.ui.select(title, labels, { signal: dialog.signal });
			const option = options[labels.indexOf(picked ?? "")];
			return option ? { outcome: { outcome: "selected", optionId: option.optionId } } : cancelled;
		} catch {
			return cancelled;
		} finally {
			conversation.dialogs.delete(call.toolCallId);
			conversation.lastUpdate = Date.now();
		}
	}

	/** The conversation for a request, on a running agy. */
	async function connect(account: Account, request: Json, options: Json, messages: Json[]): Promise<{ conversation: Conversation; after: number; fresh: boolean }> {
		const key: string = options.sessionId ?? "default";
		const cwd: string = options.cwd ?? process.cwd();
		const mine = messages.findLastIndex(
			message => message.role === "assistant" && message.provider === account.provider && message.responseId?.startsWith("agy:"),
		);
		const [, lastId, lastStep] = mine >= 0 ? messages[mine].responseId.split(":") : [];
		const last = lastId ? { id: lastId, step: Number(lastStep) } : undefined;
		const origin: number = messages[0]?.timestamp ?? 0;

		await shared.closing.get(key);
		const existing = conversations.get(key);
		await existing?.stopping;
		const broken = existing !== undefined && existing.failures >= 3;
		if (
			existing &&
			!existing.agy.exited &&
			!broken &&
			existing.account.provider === account.provider &&
			existing.cwd === cwd &&
			(existing.step === 0 || existing.origin === origin) &&
			(last ? existing.id === last.id && existing.step === last.step : existing.step === 0)
		) {
			existing.tools = request.tools;
			existing.origin = origin;
			return { conversation: existing, after: mine + 1, fresh: false };
		}
		if (existing) await closeConversation(key, existing);
		const conversation = new Conversation(account, cwd);
		conversation.tools = request.tools;
		conversation.agy.onPermission = params => askPermission(key, conversation, params);
		conversation.onWake = () => shared.wakers.get(key)?.();
		// agy connects to the MCP server while it opens, which looks the conversation up here.
		conversations.set(key, conversation);
		const remembers = await conversation.open(serverUrl(), origin, broken ? undefined : last);
		return { conversation, after: remembers ? mine + 1 : 0, fresh: !remembers };
	}

	/** Brings agy up to date with omp's messages and returns the conversation to read from. */
	async function attach(account: Account, model: Json, request: Json, options: Json): Promise<Conversation> {
		const messages: Json[] = request.messages.filter((message: Json) => message.role === "assistant" || plainText(message.content) !== WAKE);
		const { conversation, after, fresh } = await connect(account, request, options, messages);
		await conversation.configure(model.id, options.reasoning);

		const blocks: Block[] = [];
		const brief = fresh ? subagentBrief(request.systemPrompt) : undefined;
		if (brief) blocks.push({ type: "text", text: `<your-role-and-context>\n${disarm(brief, conversation.commands)}\n</your-role-and-context>` });
		const unseen = messages.slice(after).filter(message => {
			if (fresh) return true;
			// A stopped or failed answer has no ID; agy knows what it said there.
			if (message.role === "assistant") return message.provider !== account.provider || message.responseId;
			return !conversation.seen.has(messageKey(message));
		});
		// The newest user messages go in as they are; anything older only as a transcript.
		const from = unseen.findLastIndex(message => message.role === "assistant" || message.role === "toolResult") + 1;
		const older = unseen.slice(0, from);
		const newest = unseen.slice(from).flatMap(message => toBlocks(message.content));
		const foreign = older.some(message => message.role === "assistant") || (fresh && older.length > 0);
		if (foreign) {
			const text = newest.map(block => (block.type === "text" ? block.text : "")).join("\n");
			blocks.push(...transcript(older, conversation.commands, text), { type: "text", text: "The newest message, which is the one to answer:" });
		}
		for (const message of foreign ? [] : older) {
			if (message.role !== "toolResult") {
				blocks.push(...toBlocks(message.content));
				continue;
			}
			// Results of agy's own tools carry agy's IDs; it has seen those.
			if (!message.toolCallId.startsWith("omp-")) continue;
			const text = plainText(message.content);
			const settle = conversation.calls.get(message.toolCallId);
			if (settle) {
				settle(text, message.isError === true);
				conversation.seen.add(message.toolCallId);
				conversation.lastUpdate = Date.now();
			} else blocks.push({ type: "text", text: `Result of your earlier ${message.toolName} call:\n${disarm(text, conversation.commands)}` });
		}
		blocks.push(...newest);
		if (blocks.length === 0 && !conversation.running && conversation.queue.length === 0) blocks.push({ type: "text", text: "Continue." });
		const keys = unseen.filter(message => message.role !== "assistant").map(messageKey);
		if (blocks.length > 0) conversation.prompt(fit(blocks), keys);
		return conversation;
	}

	/** One message being built and streamed to omp. */
	function writer(stream: AssistantMessageEventStream, model: Json) {
		const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
		const message: Json = { role: "assistant", api: model.api, provider: model.provider, model: model.id, content: [], stopReason: "stop", usage, timestamp: Date.now() };
		const emit = (event: Json) => stream.push({ ...event, partial: message } as never);
		emit({ type: "start" });
		const closeText = () => {
			const block = message.content.at(-1);
			const contentIndex = message.content.length - 1;
			if (block?.type === "text") emit({ type: "text_end", contentIndex, content: block.text });
			if (block?.type === "thinking") emit({ type: "thinking_end", contentIndex, content: block.thinking });
		};
		return {
			message,
			text(kind: "text" | "thinking", delta: string) {
				let block = message.content.at(-1);
				if (block?.type !== kind) {
					closeText();
					block = { type: kind, [kind]: "" };
					message.content.push(block);
					emit({ type: `${kind}_start`, contentIndex: message.content.length - 1 });
				}
				block[kind] += delta;
				emit({ type: `${kind}_delta`, contentIndex: message.content.length - 1, delta });
			},
			/** Why a message that agy ended normally is no answer. agy reports quota and server errors as text. */
			problem(unresolved?: string): string | undefined {
				const texts: string[] = message.content.filter((block: Json) => block.type === "text").map((block: Json) => block.text.trim());
				const last = texts.at(-1) ?? "";
				if (last.startsWith("⚠") && last.length < 1500) return last;
				if (last || message.content.some((block: Json) => block.type === "toolCall")) return undefined;
				return unresolved
					? `agy ended its turn without an answer. Last error: ${unresolved}`
					: "agy ended its turn without an answer and gave no reason.";
			},
			toolName: (id: string): string | undefined => message.content.find((block: Json) => block.id === id)?.name,
			tool(id: string, name: string, args: Json, ran: boolean) {
				closeText();
				const block: Json = { type: "toolCall", id, name, arguments: args };
				if (ran) Object.assign(block, { [kCursorExecResolved]: true });
				message.content.push(block);
				const contentIndex = message.content.length - 1;
				emit({ type: "toolcall_start", contentIndex });
				emit({ type: "toolcall_end", contentIndex, toolCall: block });
			},
			end(reason: "stop" | "toolUse" | "aborted" | "error", errorMessage?: string) {
				if (message.content.at(-1)?.type !== "toolCall") closeText();
				message.stopReason = reason;
				if (reason === "aborted" || reason === "error") {
					message.errorMessage = errorMessage;
					stream.push({ type: "error", reason, error: message } as never);
				} else stream.push({ type: "done", reason, message } as never);
			},
		};
	}

	async function run(account: Account, model: Json, request: Json, options: Json, stream: AssistantMessageEventStream): Promise<void> {
		const out = writer(stream, model);
		const signal: AbortSignal | undefined = options.signal;
		const sessionKey: string = options.sessionId ?? "default";
		let workingMessage: string | undefined;
		let workingKind: "thinking" | "retry" | undefined;
		const setWorking = (message?: string, kind?: "thinking" | "retry") => {
			workingKind = message === undefined ? undefined : kind;
			if (message === workingMessage) return;
			workingMessage = message;
			contexts.get(sessionKey)?.ui.setWorkingMessage(message);
		};
		let conversation: Conversation | undefined;
		let emit: ((event: Json) => void) | undefined;
		/** Fills in the card of a tool agy ran. One from an earlier message has been filled in already. */
		const settle = async (toolCallId: string, text: string, isError: boolean, details?: Json) => {
			const toolName = out.toolName(toolCallId);
			if (!toolName) return;
			const result = { content: [{ type: "text", text }], details };
			emit?.({ type: "tool_execution_end", toolCallId, toolName, result, isError });
			await options.cursorOnToolResult?.({ role: "toolResult", toolCallId, toolName, ...result, isError, timestamp: Date.now() });
		};
		const finish = async (reason: "stop" | "toolUse") => {
			setWorking(undefined);
			for (const id of conversation!.releaseNative()) await settle(id, "Not finished yet; agy follows it.", false);
			const { message } = out;
			applyUsage(message.usage, conversation!.used, conversation!.output);
			conversation!.step++;
			conversation!.failures = 0;
			// The next request starts after this message, except for what omp answers to it.
			conversation!.seen.clear();
			conversation!.save();
			message.responseId = `agy:${conversation!.id}:${conversation!.step}`;
			out.end(reason);
		};
		const fail = async (text: string) => {
			setWorking(undefined);
			for (const id of conversation!.releaseNative()) await settle(id, text, true);
			conversation!.failed(text);
			conversation!.save();
			out.end("error", text);
		};
		const aborted = Promise.withResolvers<void>();
		const onAbort = () => aborted.resolve();
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			const attaching = attach(account, model, request, options);
			if (signal?.aborted) onAbort();
			const opened = await Promise.race([attaching, aborted.promise]);
			if (!opened) {
				// agy may take long to start. The process is of no use half open.
				conversations.get(options.sessionId ?? "default")?.agy.kill();
				await attaching.catch(() => {});
				return out.end("aborted", "Request was aborted");
			}
			conversation = opened;
			conversation.attach();
			const hasUI = contexts.get(options.sessionId)?.hasUI === true;
			/** How long agy may stay silent before the turn is taken to be over. */
			const patience = (): number => {
				if (conversation!.dialogs.size > 0 || conversation!.calls.size > 0) return Number.POSITIVE_INFINITY;
				if (!conversation!.running) return conversation!.nativeOpen ? SILENCE_LIMIT_MS : WAKE_QUIET_MS;
				if (!conversation!.nativeOpen) return SILENCE_LIMIT_MS;
				return !hasUI && out.message.content.at(-1)?.type === "text" ? LEFTOVER_LIMIT_MS : COMMAND_LIMIT_MS;
			};
			// How omp's Cursor provider settles cards of tools it ran itself. Not a public API: without it they only show no result until reload.
			emit = (await options.loadCursorExecHandlers?.())?.options?.emitEvent;
			let calling = false;
			let heldSince: number | undefined;
			while (true) {
				const waiting = conversation.queue.length > 0;
				// The user or a finished subagent has something to say: let omp deliver it, then carry on.
				const interrupted =
					conversation.running &&
					conversation.dialogs.size === 0 &&
					out.message.content.length > 0 &&
					(contexts.get(options.sessionId)?.hasPendingMessages() || options.hasQueuedAsides?.());
				if (calling || interrupted) heldSince ??= Date.now();
				else heldSince = undefined;
				if (heldSince !== undefined && !waiting) {
					const held = Date.now() - heldSince;
					if (!conversation.nativeOpen || held > (calling ? CALL_GRACE_MS : MESSAGE_GRACE_MS)) {
						return await finish(calling ? "toolUse" : "stop");
					}
				}
				if (!waiting && !calling && Date.now() - conversation.lastUpdate > patience()) {
					if (!conversation.running && out.message.content.length === 0) return out.end("stop");
					if (!out.problem()) {
						conversation.parked = conversation.running;
						return await finish("stop");
					}
					conversation.agy.kill();
					return await fail("agy stopped responding.");
				}
				// The sleep is for the checks above, which nothing announces.
				await Promise.race([aborted.promise, conversation.ready(), Bun.sleep(250)]);
				if (signal?.aborted) {
					await conversation.cancel();
					for (const id of conversation.releaseNative()) await settle(id, "Cancelled by the user.", true);
					return out.end("aborted", "Request was aborted");
				}
				const event = conversation.queue.shift();
				if (!event) continue;
				switch (event.type) {
					case "text":
						setWorking(undefined);
						out.text("text", event.text);
						break;
					case "thought":
						out.text("thinking", event.text);
						setWorking(thinkingHeadline(out.message.content.at(-1)?.thinking ?? event.text), "thinking");
						break;
					case "usage":
						applyUsage(out.message.usage, event.used, event.output);
						break;
					case "retry":
						setWorking(event.notice.label, "retry");
						if (event.notice.attempt === 1 || event.notice.delaySec >= 16) {
							contexts.get(sessionKey)?.ui.notify(event.notice.label, "warning");
						}
						break;
					case "clearRetry":
						if (workingKind === "retry") setWorking(undefined);
						break;
					case "native":
						setWorking(undefined);
						out.tool(event.id, event.name, event.args, true);
						emit?.({ type: "tool_execution_start", toolCallId: event.id, toolName: event.name, args: event.args });
						break;
					case "nativeDone":
						await settle(event.id, event.text, event.isError, event.details);
						break;
					case "call":
						setWorking(undefined);
						out.tool(event.id, event.name, event.args, false);
						calling = true;
						break;
					case "done": {
						setWorking(undefined);
						const problem = out.problem(event.unresolved);
						if (problem) return await fail(problem);
						return await finish(calling ? "toolUse" : "stop");
					}
					case "error":
						setWorking(undefined);
						return await fail(event.message);
				}
			}
		} catch (error) {
			// Whatever went wrong while connecting, a new process resumes the conversation cleanly.
			if (!conversation) conversations.get(sessionKey)?.agy.kill();
			out.end(signal?.aborted ? "aborted" : "error", error instanceof Error ? error.message : String(error));
		} finally {
			setWorking(undefined);
			signal?.removeEventListener("abort", onAbort);
			if (conversation) conversation.attached = false;
		}
	}

	/** Titles, recaps, /btw: a throwaway agy session that sees the transcript and may not act. */
	async function runSide(account: Account, model: Json, request: Json, options: Json, stream: AssistantMessageEventStream): Promise<void> {
		const out = writer(stream, model);
		const cwd = options.cwd ?? process.cwd();
		const existing = conversations.get(options.parentSessionId ?? options.sessionId);
		const reuse = existing && !existing.agy.exited && existing.account.provider === account.provider;
		const host = reuse ? existing : new Conversation(account, cwd);
		let sessionId = "";
		let answering = false;
		const cancel = () => host.agy.notify("session/cancel", { sessionId });
		options.signal?.addEventListener("abort", cancel, { once: true });
		try {
			const created = await host.agy.request("session/new", { cwd, mcpServers: [] });
			sessionId = created.sessionId;
			host.recordConfig(sessionId, created.configOptions);
			host.side.set(sessionId, update => {
				if (!answering) return;
				if (update.sessionUpdate === "agent_message_chunk" && update.content?.text) out.text("text", update.content.text);
				else if (update.sessionUpdate === "agent_thought_chunk" && update.content?.text) out.text("thinking", update.content.text);
				else if (update.sessionUpdate === "usage_update") {
					const used = update.used ?? out.message.usage.totalTokens;
					const output = update._meta?.antigravity?.turnUsage?.outputTokens ?? out.message.usage.output;
					applyUsage(out.message.usage, used, output);
				}
			});
			await host.configure(model.id, options.reasoning, sessionId);
			await host.agy.request("session/set_mode", { sessionId, modeId: "plan" });
			const last = request.messages.at(-1);
			const older = request.messages.slice(0, -1);
			const system = [request.systemPrompt ?? ""].flat().join("\n");
			const parts = split(plainText(last.content), PROMPT_LIMIT);
			// A summary of a very long chat: keep how it began and the newest parts, with the instructions at the end.
			if (parts.length > MAX_PARTS) parts.splice(1, parts.length - MAX_PARTS, "[... some of the middle is left out here ...]");
			const ending = parts.pop() ?? "";
			for (const [index, part] of parts.entries()) {
				const text = `Part ${index + 1} of ${parts.length + 1} of one long input. Do not act on it yet, and reply only OK.\n\n${disarm(part, host.commands)}`;
				await host.agy.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
			}
			answering = true;
			const blocks: Block[] = [];
			// omp's own long prompt is for the main agent; short ones say what this request is.
			if (system && system.length < 20_000) blocks.push({ type: "text", text: `<instructions>\n${system}\n</instructions>` });
			if (older.length > 0) blocks.push(...transcript(older, host.commands));
			blocks.push({ type: "text", text: "Answer from what is written here. Do not use tools." });
			blocks.push({ type: "text", text: disarm(ending, host.commands) }, ...toBlocks(last.content).filter(block => block.type === "image"));
			await host.agy.request("session/prompt", { sessionId, prompt: fit(blocks) });
			const problem = out.problem();
			if (options.signal?.aborted) out.end("aborted", "Request was aborted");
			else if (problem) out.end("error", problem);
			else out.end("stop");
		} catch (error) {
			out.end("error", error instanceof Error ? error.message : String(error));
		} finally {
			options.signal?.removeEventListener("abort", cancel);
			host.side.delete(sessionId);
			if (sessionId) host.clearConfig(sessionId);
			if (reuse) host.agy.notify("session/close", { sessionId });
			else host.agy.kill();
		}
	}

	/** The conversation in agy's words: from a copy of its own memory when that holds everything, else from omp's record. */
	async function summarise(
		account: Account,
		model: string,
		messages: Json[],
		live: Conversation | undefined,
		cwd: string,
		wishes: string | undefined,
		signal: AbortSignal | undefined,
	): Promise<string> {
		const host = live ?? new Conversation(account, cwd);
		const { agy } = host;
		let sessionId = "";
		let summary = "";
		const cancel = () => (sessionId ? agy.notify("session/cancel", { sessionId }) : host !== live && agy.kill());
		const stop = AbortSignal.any([AbortSignal.timeout(SUMMARY_LIMIT_MS), ...(signal ? [signal] : [])]);
		stop.addEventListener("abort", cancel, { once: true });
		try {
			const fork = live && (await agy.request("session/fork", { sessionId: live.id, cwd: live.cwd, mcpServers: [] }).catch(() => undefined));
			const created = fork ?? (await agy.request("session/new", { cwd, mcpServers: [] }));
			sessionId = created.sessionId;
			host.recordConfig(sessionId, created.configOptions);
			host.side.set(sessionId, update => {
				if (update.sessionUpdate === "agent_message_chunk") summary += update.content?.text ?? "";
			});
			await host.configure(model, "low", sessionId);
			await agy.request("session/set_mode", { sessionId, modeId: "plan" });
			const text = SUMMARY_REQUEST + (wishes ? `\n\nThe user asks for this in particular: ${wishes}` : "");
			const prompt = fit([...(fork ? [] : transcript(messages, host.commands)), { type: "text", text }]);
			const { stopReason } = await agy.request("session/prompt", { sessionId, prompt });
			return stopReason === "end_turn" && !stop.aborted && !summary.trim().startsWith("⚠") ? summary.trim() : "";
		} finally {
			stop.removeEventListener("abort", cancel);
			host.side.delete(sessionId);
			if (sessionId) host.clearConfig(sessionId);
			if (host !== live) agy.kill();
			else if (sessionId) agy.notify("session/close", { sessionId });
		}
	}

	/** What /usage shows. */
	async function fetchUsage({ provider, dir }: Account): Promise<Json | null> {
		const usage = await readUsage(AGY, dir);
		const limits = toLimits(provider, usage);
		if (usage.throttled && limits.length === 0) return null;
		return { provider, fetchedAt: Date.now(), limits, metadata: { email: emailOf({ provider, dir }) } };
	}

	const registeredModels = new Map<string, ModelSpec[]>();
	const inflightModels = new Map<string, Promise<ModelSpec[] | null>>();

	const modelsCachePath = (provider: string) => path.join(MODELS_DIR, `${provider}.json`);

	function readCachedModels(provider: string): { fetchedAt: number; models: ModelSpec[] } | null {
		try {
			const data = JSON.parse(fs.readFileSync(modelsCachePath(provider), "utf8"));
			if (!Array.isArray(data?.models) || data.models.length === 0) return null;
			const models: ModelSpec[] = data.models
				.filter((m: any) => typeof m?.id === "string" && typeof m?.name === "string" && Array.isArray(m?.efforts))
				.map((m: any) => ({ id: m.id, name: m.name, efforts: m.efforts.filter((e: any) => typeof e === "string") }));
			if (models.length === 0) return null;
			return { fetchedAt: typeof data.fetchedAt === "number" ? data.fetchedAt : 0, models };
		} catch {
			return null;
		}
	}

	function writeCachedModels(provider: string, models: ModelSpec[]): void {
		try {
			fs.mkdirSync(MODELS_DIR, { recursive: true, mode: 0o700 });
			const file = modelsCachePath(provider);
			const tmp = `${file}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
			fs.writeFileSync(tmp, `${JSON.stringify({ fetchedAt: Date.now(), models }, null, 2)}\n`, { mode: 0o600 });
			fs.renameSync(tmp, file);
		} catch {}
	}

	function modelsEqual(a: ModelSpec[] | undefined, b: ModelSpec[]): boolean {
		if (!a || a.length !== b.length) return false;
		return a.every((m, i) => m.id === b[i]!.id && m.name === b[i]!.name && m.efforts.join(",") === b[i]!.efforts.join(","));
	}

	function register(account: Account, explicitModels?: ModelSpec[]): void {
		const list = explicitModels ?? readCachedModels(account.provider)?.models ?? DEFAULT_MODELS;
		for (const m of list) knownModelEfforts.set(m.id, m.efforts);
		registeredModels.set(account.provider, list);
		pi.registerProvider(account.provider, {
			usage: { id: account.provider, retainLastGoodOnFailure: true, fetchUsage: () => fetchUsage(account) },
			baseUrl: "https://agy.invalid/",
			apiKey: "agy-owns-its-login",
			api: `${account.provider}-acp`,
			// A side turn would replay the whole transcript into a new agy session; omp skips the automatic ones.
			rules: { "side-turn-cache": "never" },
			streamSimple(model: Json, request: Json, options: Json = {}) {
				const stream = new AssistantMessageEventStream();
				const side = !request.tools?.length || options.toolChoice === "none" || options.cursorRole === "fork";
				if (side) void runSide(account, model, request, options, stream);
				else {
					const key: string = options.sessionId ?? "default";
					const before = turns.get(key) ?? Promise.resolve();
					turns.set(key, before.then(() => run(account, model, request, options, stream)));
				}
				return stream;
			},
			models: list.map(({ id, name, efforts }) => ({
				id,
				name,
				reasoning: efforts.length > 0,
				...(efforts.length > 0 ? { thinking: { mode: "effort", efforts, defaultLevel: efforts.includes("high") ? "high" : efforts.at(-1) } } : {}),
				input: ["text", "image"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 1_048_576,
				maxTokens: 65_536,
			})),
		} as never);
	}

	async function refreshModels(account: Account, force = false): Promise<ModelSpec[] | null> {
		if (!force) {
			const cached = readCachedModels(account.provider);
			if (cached && Date.now() - cached.fetchedAt < MODELS_CACHE_TTL_MS) return cached.models;
		}
		const existing = inflightModels.get(account.provider);
		if (existing) return existing;
		const job = readModels(AGY, account.dir)
			.then(discovered => {
				writeCachedModels(account.provider, discovered);
				if (!modelsEqual(registeredModels.get(account.provider), discovered)) register(account, discovered);
				return discovered;
			})
			.catch(() => null)
			.finally(() => {
				inflightModels.delete(account.provider);
			});
		inflightModels.set(account.provider, job);
		return job;
	}

	for (const account of accounts()) register(account);

	/** The session this copy of the extension belongs to. */
	let own = "";
	const dropOwn = () => {
		if (own) return closeConversation(own);
	};
	const leave = () => {
		if (own) void closeConversation(own);
		contexts.delete(own);
		turns.delete(own);
		shared.wakers.delete(own);
	};
	const enter = (_event: unknown, ctx: ExtensionContext) => {
		const id = ctx.sessionManager.getSessionId();
		if (own && own !== id) leave();
		own = id;
		contexts.set(own, ctx);
		// A finished subagent is not started again: its result has been delivered.
		if (ctx.hasUI) shared.wakers.set(own, () => pi.sendMessage({ customType: "agy-wake", content: WAKE, display: false }, { triggerTurn: true }));
		for (const account of accounts()) void refreshModels(account);
	};
	pi.on("session_start", enter);
	pi.on("session_switch", enter);
	pi.on("session_shutdown", leave);
	// Terminate the previous agy process immediately on compaction, rewind, branch, clear, or switching to another provider
	// so its internal timers/tasks cannot keep running invisibly in the background.
	pi.on("session_compact", dropOwn);
	pi.on("session_tree", dropOwn);
	pi.on("session_branch", dropOwn);
	pi.on("session_clear", dropOwn);
	pi.on("agent_start", (_event, ctx) => {
		const conv = own ? conversations.get(own) : undefined;
		if (conv && ctx.model && conv.account.provider !== ctx.model.provider) return closeConversation(own, conv);
	});
	// Left alone, omp packs an agy conversation into images and drops what does not fit.
	pi.on("session_before_compact", async (event, ctx) => {
		const { model } = ctx;
		const account = accounts().find(candidate => candidate.provider === model?.provider);
		if (!model || !account) return undefined;
		const messages = ctx.sessionManager.buildSessionContext().messages.map((message: Json) => {
			if (message.content !== undefined) return message;
			// Earlier summaries, and commands the user ran with "!".
			const text = [message.summary, message.command, message.output].filter(Boolean).join("\n");
			return { ...message, content: [{ type: "text", text }, ...(message.blocks ?? [])] };
		});
		const conversation = conversations.get(own);
		const newest = messages.findLast(message => message.role === "assistant");
		const current =
			conversation?.account.provider === account.provider &&
			!conversation.agy.exited &&
			!conversation.running &&
			newest?.responseId === `agy:${conversation.id}:${conversation.step}`;
		const live = current ? conversation : undefined;
		const summary = await summarise(account, model.id, messages, live, ctx.cwd, event.customInstructions, event.signal).catch(() => "");
		if (!summary) return undefined;
		const { firstKeptEntryId, tokensBefore } = event.preparation;
		return { compaction: { summary, firstKeptEntryId, tokensBefore } };
	});
	// Stopped while omp ran a tool: no stream was open to see the abort.
	pi.on("agent_end", (_event, ctx) => {
		ctx.setTimeout(() => {
			const conversation = conversations.get(own);
			if (conversation && !conversation.attached && conversation.calls.size > 0) void conversation.cancel();
		}, 1000);
	});

	pi.registerCommand("agy", {
		description: "Antigravity accounts: /agy lists them, /agy login <name>, /agy remove <name>, /agy refresh",
		handler: async (args, ctx) => {
			const [action, name] = args.trim().split(/\s+/);
			if (action === "refresh") {
				const list = accounts();
				const results = await Promise.all(
					list.map(async account => {
						const models = await refreshModels(account, true);
						return `${account.provider}: ${models ? `${models.length} models` : "refresh failed (kept cached)"}`;
					}),
				);
				ctx.ui.notify(`Refreshed Antigravity models:\n${results.join("\n")}`, "info");
				return;
			}
			if (action === "remove" || action === "logout") {
				if (!name || !/^[a-z0-9][a-z0-9-]*$/.test(name)) {
					ctx.ui.notify("Usage: /agy remove <name> (removes an added account; the default 'agy' login is managed by `agy`)", "warning");
					return;
				}
				const dir = path.join(ROOT, name);
				const provider = `agy-${name}`;
				if (!fs.existsSync(dir)) {
					ctx.ui.notify(`No added account named "${name}".`, "warning");
					return;
				}
				for (const [sid, conv] of [...conversations.entries()]) {
					if (conv.account.provider === provider) await closeConversation(sid, conv);
				}
				fs.rmSync(dir, { recursive: true, force: true });
				fs.rmSync(modelsCachePath(provider), { force: true });
				emailCache.delete(provider);
				registeredModels.delete(provider);
				(pi as any).unregisterProvider?.(provider);
				ctx.ui.notify(`Removed ${provider}.`, "info");
				return;
			}
			if (action !== "login") {
				const rows = accounts().map(account => {
					const count = registeredModels.get(account.provider)?.length ?? DEFAULT_MODELS.length;
					return `${account.provider}: ${emailOf(account)} (${count} models)`;
				});
				ctx.ui.notify(
					`${rows.join("\n")}\n\nSwitch with /model. Commands: /agy login <name>, /agy remove <name>, /agy refresh.`,
					"info",
				);
				return;
			}
			if (!name || !/^[a-z0-9][a-z0-9-]*$/.test(name)) {
				ctx.ui.notify("Usage: /agy login <name> (lowercase letters, digits, dashes)", "warning");
				return;
			}
			const account: Account = { provider: `agy-${name}`, dir: path.join(ROOT, name) };
			prepareAccount(account.dir!);
			const child = spawnAgy(account, ctx.cwd, ["--login"]);
			const exit = once(child, "exit");
			readline.createInterface({ input: child.stdout! }).on("line", async line => {
				const url = line.trim();
				if (!url.startsWith("https://accounts.google.com/")) return;
				ctx.ui.notify(`Open this link and sign in:\n${url}`, "info");
				const code = await ctx.ui.input("Paste the code, or the address of the page you land on");
				if (code) child.stdin!.write(`${code.trim()}\n`);
				else child.kill();
			});
			const [code] = await exit;
			if (code === 0 && fs.existsSync(tokenFile(account.dir!))) {
				const discovered = await refreshModels(account, true).catch(() => null);
				register(account, discovered ?? undefined);
				ctx.ui.notify(`Signed in. Pick ${account.provider} in /model.`, "info");
			} else ctx.ui.notify("Sign-in did not finish.", "warning");
		},
	});
}

/** An added account shares rules, hooks, MCP servers and skills with the normal one. */
function prepareAccount(dir: string): void {
	fs.mkdirSync(path.join(dir, "config"), { recursive: true, mode: 0o700 });
	for (const file of ["AGENTS.md", "config/rules", "config/hooks.json", "config/mcp_config.json", "config/skills.json", "config/plugins"]) {
		const source = path.join(GEMINI, file);
		if (!fs.existsSync(source)) continue;
		const target = path.join(dir, file);
		try {
			const stat = fs.lstatSync(target);
			if (stat.isSymbolicLink()) {
				if (fs.readlinkSync(target) === source) continue;
				fs.unlinkSync(target);
			} else {
				continue;
			}
		} catch (error: any) {
			if (error?.code !== "ENOENT") throw error;
		}
		try {
			fs.symlinkSync(source, target);
		} catch (error: any) {
			if (error?.code !== "EEXIST") throw error;
		}
	}
}
