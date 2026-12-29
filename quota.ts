import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

export interface Bucket {
	window: string;
	/** Left out when nothing is left, as protobuf does with zeros. */
	remaining_fraction?: number;
	reset_time?: string;
}

export interface UsageGroup {
	name: string;
	buckets?: Bucket[];
}

export interface Usage {
	command?: { data?: { groups?: UsageGroup[] } };
	/** Set when QUOTA_SERVICE returned HARD_THROTTLE and no cached snapshot was available. */
	throttled?: boolean;
}

export interface ModelSpec {
	id: string;
	name: string;
	efforts: string[];
}

export const EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
const EFFORT_SUFFIX = /-(minimal|low|medium|high|xhigh|max)$/i;
const EFFORT_LABEL = /\s*\((?:minimal|low|medium|high|xhigh|extra|max)\)\s*$/i;

export const USAGE_CACHE_TTL_MS = 60_000;

interface CacheEntry {
	usage: Usage;
	fetchedAt: number;
}

const usageCache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<Usage>>();

export function clearUsageCache(): void {
	usageCache.clear();
	inflight.clear();
}

export function isHardThrottle(detail: string): boolean {
	return /HARD_THROTTLE|OverLimitException|QUOTA_SERVICE|HTTP\s*500|\bcode\s*500\b/i.test(detail);
}

/** Ensures `<dir>/home/.gemini/antigravity-cli` points to `<dir>/antigravity-acp`, handling dangling symlinks and EEXIST races. */
export function ensureAccountLink(dir: string): string {
	const home = path.join(dir, "home");
	const link = path.join(home, ".gemini", "antigravity-cli");
	const target = path.join(dir, "antigravity-acp");
	fs.mkdirSync(path.dirname(link), { recursive: true });
	try {
		const stat = fs.lstatSync(link);
		if (stat.isSymbolicLink()) {
			if (fs.readlinkSync(link) === target) return home;
			fs.unlinkSync(link);
		} else {
			return home;
		}
	} catch (error: any) {
		if (error?.code !== "ENOENT") throw error;
	}
	try {
		fs.symlinkSync(target, link);
	} catch (error: any) {
		if (error?.code !== "EEXIST") throw error;
	}
	return home;
}

/** Clean env for running stock `agy` subcommands on either the default keyring login or an isolated account dir. */
export function accountEnv(dir?: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
	delete env.GEMINI_HOME;
	delete env.AGY_ACP_FORCE_FILE_STORAGE;
	delete env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
	delete env.ANTIGRAVITY_APP_DATA_DIR;
	if (dir) {
		// Unlike `agy acp`, `agy usage` and `agy models` look for a login below HOME.
		env.HOME = ensureAccountLink(dir);
		env.AGY_ACP_FORCE_FILE_STORAGE = "1";
		env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
	}
	return env;
}

/** Parses `agy models` tab-separated output (`<id>\t<Display Name>`), grouping effort suffixes into base models. */
export function parseModelsOutput(stdout: string): ModelSpec[] {
	const grouped = new Map<string, { name: string; efforts: Set<string> }>();
	for (const rawLine of stdout.split(/\r?\n/)) {
		const tab = rawLine.indexOf("\t");
		if (tab <= 0) continue;
		const rawId = rawLine.slice(0, tab).trim();
		const rawName = rawLine.slice(tab + 1).trim();
		if (!rawId || !rawName || /\s/.test(rawId)) continue;
		const match = rawId.match(EFFORT_SUFFIX);
		const id = match ? rawId.slice(0, -match[0].length) : rawId;
		const effort = match?.[1].toLowerCase();
		const name = (match ? rawName.replace(EFFORT_LABEL, "").trim() : rawName) || rawName;
		let entry = grouped.get(id);
		if (!entry) {
			entry = { name, efforts: new Set() };
			grouped.set(id, entry);
		}
		if (effort) entry.efforts.add(effort);
	}
	const rank = (e: string) => {
		const idx = EFFORT_ORDER.indexOf(e as (typeof EFFORT_ORDER)[number]);
		return idx >= 0 ? idx : EFFORT_ORDER.length;
	};
	return [...grouped.entries()].map(([id, { name, efforts }]) => ({
		id,
		name,
		efforts: [...efforts].sort((a, b) => rank(a) - rank(b)),
	}));
}

/** Discovers models offered by `agy` for an account using `agy models` (no model turn, no quota). */
export async function readModels(agy: string, dir?: string): Promise<ModelSpec[]> {
	const { stdout, stderr } = await promisify(execFile)(agy, ["models"], {
		cwd: os.tmpdir(),
		env: accountEnv(dir),
		timeout: 15_000,
	});
	const models = parseModelsOutput(stdout);
	if (models.length === 0) throw new Error(stderr.trim() || "agy models returned no models");
	return models;
}

/** Asks agy's own `usage` command: no model turn, no conversation. `dir` holds an added account's login. */
export async function readUsage(
	agy: string,
	dir?: string,
	options: { cacheTtlMs?: number; now?: () => number } = {},
): Promise<Usage> {
	const ttlMs = options.cacheTtlMs ?? USAGE_CACHE_TTL_MS;
	const now = options.now ?? Date.now;
	const key = `${agy}\0${dir ?? ""}`;
	const cached = usageCache.get(key);
	if (cached && now() - cached.fetchedAt < ttlMs) return cached.usage;
	const existing = inflight.get(key);
	if (existing) return existing;

	const run = (async (): Promise<Usage> => {
		const env = accountEnv(dir);
		try {
			const { stdout, stderr } = await promisify(execFile)(agy, ["usage", "--output-format", "json"], {
				cwd: os.tmpdir(),
				env,
				timeout: 20_000,
			});
			const trimmed = stdout.trim();
			if (!trimmed) {
				if (isHardThrottle(stderr)) return cached?.usage ?? { command: { data: { groups: [] } }, throttled: true };
				throw new Error(stderr.trim() || "agy usage returned empty output");
			}
			let parsed: Usage;
			try {
				parsed = JSON.parse(trimmed);
			} catch {
				const detail = `${stderr}\n${trimmed}`;
				if (isHardThrottle(detail)) return cached?.usage ?? { command: { data: { groups: [] } }, throttled: true };
				throw new Error(`agy usage returned invalid JSON: ${trimmed.slice(0, 120)}`);
			}
			const serialized = JSON.stringify(parsed);
			if (isHardThrottle(serialized) && !(parsed.command?.data?.groups?.length)) {
				return cached?.usage ?? { command: { data: { groups: [] } }, throttled: true };
			}
			usageCache.set(key, { usage: parsed, fetchedAt: now() });
			return parsed;
		} catch (error: any) {
			const detail = [error?.message, error?.stderr, error?.stdout].filter(Boolean).join("\n");
			if (isHardThrottle(detail)) return cached?.usage ?? { command: { data: { groups: [] } }, throttled: true };
			throw error;
		}
	})().finally(() => {
		inflight.delete(key);
	});
	inflight.set(key, run);
	return run;
}

function describeWindow(window: string): { id: string; short: string; label: string; durationMs?: number } {
	const raw = (window ?? "").trim();
	const lower = raw.toLowerCase();
	if (lower === "weekly" || lower === "7d") return { id: "7d", short: "weekly", label: "Weekly", durationMs: 7 * 24 * 3_600_000 };
	if (lower === "5h" || lower === "5_hours" || lower === "5 hours") return { id: "5h", short: "5 hours", label: "5 Hour", durationMs: 5 * 3_600_000 };
	if (lower === "daily" || lower === "24h" || lower === "1d") return { id: "1d", short: "daily", label: "Daily", durationMs: 24 * 3_600_000 };
	if (lower === "monthly" || lower === "30d") return { id: "30d", short: "monthly", label: "Monthly", durationMs: 30 * 24 * 3_600_000 };
	const match = lower.match(/^(\d+)\s*(m|h|d)$/);
	if (match) {
		const n = Number(match[1]);
		const unit = match[2];
		const ms = unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
		const word = unit === "m" ? (n === 1 ? "minute" : "minutes") : unit === "h" ? (n === 1 ? "hour" : "hours") : n === 1 ? "day" : "days";
		const cap = unit === "m" ? "Minute" : unit === "h" ? "Hour" : "Day";
		return { id: `${n}${unit}`, short: `${n} ${word}`, label: `${n} ${cap}`, durationMs: n * ms };
	}
	const fallback = raw || "unknown";
	return { id: fallback, short: fallback, label: fallback };
}

/** Turns that answer into omp's usage limits. */
export function toLimits(provider: string, answer: Usage | null | undefined) {
	const groups = Array.isArray(answer?.command?.data?.groups) ? answer.command.data.groups : [];
	return groups.flatMap(group => {
		const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
		return buckets.map(({ window, remaining_fraction: left = 0, reset_time: reset }) => {
			const win = describeWindow(window);
			const resetsAt = reset ? Date.parse(reset) : Number.NaN;
			return {
				id: `${provider}:${group.name}:${win.id}`,
				label: `${group.name} (${win.short})`,
				scope: { provider, windowId: win.id, tier: group.name },
				window: {
					id: win.id,
					label: win.label,
					...(win.durationMs !== undefined ? { durationMs: win.durationMs } : {}),
					...(Number.isFinite(resetsAt) ? { resetsAt } : {}),
				},
				amount: { used: 100 * (1 - left), limit: 100, remaining: 100 * left, usedFraction: 1 - left, remainingFraction: left, unit: "percent" },
				status: left <= 0 ? "exhausted" : left <= 0.1 ? "warning" : "ok",
			};
		});
	});
}
