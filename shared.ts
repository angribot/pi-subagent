import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import {
	accessSync,
	closeSync,
	constants,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** Set by the parent extension to its working directory while that directory is trusted; inherited by bash commands. */
export const TRUSTED_CWD_ENV = "PI_SUBAGENT_TRUSTED_CWD";

export type RunState = "starting" | "busy" | "idle" | "exited" | "error";

export interface RunMetadata {
	version: 1;
	handle: string;
	name?: string;
	parentSessionId?: string;
	parentSessionFile?: string;
	childSessionId?: string;
	rexSessionId?: string;
	rexWindowId?: string;
	rexBlockId?: string;
	runDir: string;
	sessionFile: string;
	cwd: string;
	provider: string;
	model: string;
	thinking: string;
	/** Extra pi CLI flags (tools, isolation) reused when the run is relaunched. */
	launchArgs?: string[];
	/** Set by the parent when it stops the child on quit or session switch; the child is relaunched on resume. */
	suspended?: boolean;
	state: RunState;
	hasStarted: boolean;
	createdAt: string;
	updatedAt: string;
	error?: string;
}

export interface InboxMessage {
	message: string;
	delivery: "auto" | "followUp";
}

interface SessionEntry {
	type: string;
	id: string;
	parentId: string | null;
	message?: unknown;
}

interface AssistantMessage {
	role: "assistant";
	content?: unknown;
	stopReason?: string;
	errorMessage?: string;
}

interface AssistantEntry extends SessionEntry {
	type: "message";
	message: AssistantMessage;
}

export function getAgentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

export function getRunsDir(): string {
	return join(getAgentDir(), "subagents");
}

export function metadataPath(runDir: string): string {
	return join(runDir, "metadata.json");
}

export function inboxDir(runDir: string): string {
	return join(runDir, "inbox");
}

export function isValidRunName(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= 64 &&
		value.trim() === value &&
		!/[\u0000-\u001f\u007f]/.test(value)
	);
}

export function runDisplayName(metadata: RunMetadata): string {
	return metadata.name ? `${metadata.name} (${metadata.handle})` : metadata.handle;
}

export function readMetadata(runDir: string): RunMetadata | undefined {
	try {
		const value: unknown = JSON.parse(readFileSync(metadataPath(runDir), "utf8"));
		if (typeof value !== "object" || value === null) return undefined;
		const metadata = value as Partial<RunMetadata>;
		if (
			metadata.version !== 1 ||
			typeof metadata.handle !== "string" ||
			(metadata.name !== undefined && !isValidRunName(metadata.name)) ||
			(metadata.rexSessionId !== undefined && typeof metadata.rexSessionId !== "string") ||
			(metadata.rexWindowId !== undefined && typeof metadata.rexWindowId !== "string") ||
			(metadata.rexBlockId !== undefined && typeof metadata.rexBlockId !== "string") ||
			typeof metadata.sessionFile !== "string" ||
			typeof metadata.runDir !== "string"
		) {
			return undefined;
		}
		return metadata as RunMetadata;
	} catch {
		return undefined;
	}
}

export function writeMetadata(metadata: RunMetadata): void {
	mkdirSync(dirname(metadataPath(metadata.runDir)), { recursive: true, mode: 0o700 });
	const target = metadataPath(metadata.runDir);
	const temporary = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
	writeFileSync(temporary, `${JSON.stringify(metadata, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
	renameSync(temporary, target);
}

export function updateMetadata(runDir: string, patch: Partial<RunMetadata>): RunMetadata | undefined {
	const current = readMetadata(runDir);
	if (!current) return undefined;
	const next: RunMetadata = {
		...current,
		...patch,
		version: 1,
		handle: current.handle,
		runDir: current.runDir,
		updatedAt: new Date().toISOString(),
	};
	writeMetadata(next);
	return next;
}

export async function waitForRunShutdown(runDir: string, timeoutMs = 2000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const metadata = readMetadata(runDir);
		if (!metadata || metadata.state === "exited") return;
		await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 50));
	}
}

export function removeRunDir(runDir: string): void {
	rmSync(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

function rex(args: string[]): SpawnSyncReturns<string> {
	return spawnSync("rex", args, { encoding: "utf8" });
}

function rexOutput(args: string[]): string {
	const result = rex(args);
	if (result.error) throw new Error(`Could not run the rex CLI: ${result.error.message}. Install Rex and put rex on PATH.`);
	if (result.status !== 0) throw new Error(result.stderr.trim() || `rex ${args[0]} failed`);
	return result.stdout;
}

function runTabLabel(metadata: RunMetadata): string {
	return metadata.name ?? metadata.handle;
}

function groupKey(metadata: RunMetadata): string {
	return metadata.parentSessionId ?? metadata.handle;
}

function groupSessionLabel(metadata: RunMetadata): string {
	return `subagents ${groupKey(metadata).slice(-8)}`;
}

export function runLocation(metadata: RunMetadata): string {
	return `tab "${runTabLabel(metadata)}" in session "${groupSessionLabel(metadata)}" (${metadata.rexSessionId ?? "no session"})`;
}

const GROUP_LOCK_STALE_MS = 30_000;
const lockRetryCell = new Int32Array(new SharedArrayBuffer(4));

function withGroupLock<T>(metadata: RunMetadata, action: () => T): T {
	mkdirSync(getRunsDir(), { recursive: true, mode: 0o700 });
	const lock = join(getRunsDir(), `.group-${groupKey(metadata).replace(/[^A-Za-z0-9-]/g, "_")}.lock`);
	for (;;) {
		try {
			closeSync(openSync(lock, "wx", 0o600));
			break;
		} catch (error) {
			if ((error as { code?: string }).code !== "EEXIST") throw error;
		}
		const held = statSync(lock, { throwIfNoEntry: false });
		if (held && Date.now() - held.mtimeMs > GROUP_LOCK_STALE_MS) rmSync(lock, { force: true });
		Atomics.wait(lockRetryCell, 0, 0, 50);
	}
	try {
		return action();
	} finally {
		rmSync(lock, { force: true });
	}
}

function liveGroupSession(metadata: RunMetadata): string | undefined {
	if (!metadata.parentSessionId) return undefined;
	const candidates = new Set<string>();
	for (const run of listRuns(metadata.parentSessionId)) {
		if (run.rexSessionId && run.rexWindowId) candidates.add(run.rexSessionId);
	}
	for (const id of candidates) {
		if (rex(["session", "inspect", id, "--json"]).status === 0) return id;
	}
	return undefined;
}

function closeTab(rexSessionId: string, rexWindowId: string | undefined): void {
	if (rexWindowId) rex(["window", "close", "-s", rexSessionId, rexWindowId]);
	else rex(["kill", rexSessionId]);
	const inspected = rex(["session", "inspect", rexSessionId, "--json"]);
	if (inspected.status !== 0) return;
	// `rex session inspect --json` omits `windows` from a session that has none.
	const { windows = [] } = JSON.parse(inspected.stdout) as { windows?: unknown[] };
	if (windows.length === 0) rex(["kill", rexSessionId]);
}

export function closeRunTab(metadata: RunMetadata): void {
	const { rexSessionId } = metadata;
	if (rexSessionId) withGroupLock(metadata, () => closeTab(rexSessionId, metadata.rexWindowId));
}

export function isRunAlive(metadata: RunMetadata): boolean {
	if (!metadata.rexSessionId || !metadata.rexBlockId) return false;
	return rex(["block", "inspect", "-s", metadata.rexSessionId, metadata.rexBlockId, "--json"]).status === 0;
}

export function renameRunTab(metadata: RunMetadata): void {
	const { rexSessionId, rexWindowId } = metadata;
	if (rexSessionId && rexWindowId && isRunAlive(metadata)) {
		rex(["window", "rename", "-s", rexSessionId, rexWindowId, runTabLabel(metadata)]);
	}
}

interface RexCreatedWindow {
	window_id: string;
	block_ids: string[];
}

interface RexCreatedSession {
	session_id: string;
	initial_windows: RexCreatedWindow[];
}

type RunTab = Required<Pick<RunMetadata, "rexSessionId" | "rexWindowId" | "rexBlockId">>;

function openRunTab(metadata: RunMetadata, command: string[]): RunTab {
	const label = runTabLabel(metadata);
	const groupSessionId = liveGroupSession(metadata);
	if (groupSessionId) {
		const created = JSON.parse(
			rexOutput(["window", "new", "-s", groupSessionId, label, "-c", metadata.cwd, "--focus=false", "--json", "--", ...command]),
		) as RexCreatedWindow;
		return { rexSessionId: groupSessionId, rexWindowId: created.window_id, rexBlockId: created.block_ids[0] };
	}
	const created = JSON.parse(
		rexOutput(["new", groupSessionLabel(metadata), "--window", label, "-c", metadata.cwd, "--json", "--", ...command]),
	) as RexCreatedSession;
	const [window] = created.initial_windows;
	return { rexSessionId: created.session_id, rexWindowId: window.window_id, rexBlockId: window.block_ids[0] };
}

/**
 * Start the child pi process for a run in a new tab of its parent session's Rex session.
 * `initialArgs` are only passed on first spawn.
 */
export function launchRun(metadata: RunMetadata, initialArgs: string[] = []): RunMetadata {
	let launcher = "pi";
	const testLauncher = join(metadata.cwd, "pi-test.sh");
	try {
		accessSync(testLauncher, constants.X_OK);
		launcher = testLauncher;
	} catch {
		// Use the installed pi executable.
	}

	const command = [
		"sh",
		"-c",
		// Rex keeps a pane open after its program fails quickly, so the tab would outlive a child that
		// could not start. REX_BLOCK is the pane Rex created for this command.
		'"$@"; rex block close "$REX_BLOCK"',
		"sh",
		"env",
		`PI_SUBAGENT_RUN_DIR=${metadata.runDir}`,
		launcher,
		"--session",
		metadata.sessionFile,
		"--provider",
		metadata.provider,
		"--model",
		metadata.model,
		"--thinking",
		metadata.thinking,
		...(metadata.launchArgs ?? []),
		...initialArgs,
	];
	return withGroupLock(metadata, () => {
		const tab = openRunTab(metadata, command);
		const updated = updateMetadata(metadata.runDir, tab);
		if (!updated) {
			closeTab(tab.rexSessionId, tab.rexWindowId);
			throw new Error(`Could not record the Rex tab for ${runDisplayName(metadata)}`);
		}
		return updated;
	});
}

export function effectiveRunState(metadata: RunMetadata): RunState {
	if (
		(metadata.state === "starting" || metadata.state === "busy" || metadata.state === "idle") &&
		!isRunAlive(metadata)
	) {
		return "exited";
	}
	return metadata.state;
}

export function listRuns(parentSessionId?: string): RunMetadata[] {
	const root = getRunsDir();
	if (!existsSync(root)) return [];
	const runs: RunMetadata[] = [];
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const metadata = readMetadata(join(root, entry.name));
		if (!metadata) continue;
		if (parentSessionId && metadata.parentSessionId !== parentSessionId) continue;
		runs.push(metadata);
	}
	return runs.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

function isSessionEntry(value: unknown): value is SessionEntry {
	if (typeof value !== "object" || value === null) return false;
	const entry = value as Record<string, unknown>;
	return (
		typeof entry.type === "string" &&
		typeof entry.id === "string" &&
		(entry.parentId === null || typeof entry.parentId === "string")
	);
}

function activeBranch(entries: SessionEntry[]): SessionEntry[] {
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	const branch: SessionEntry[] = [];
	const seen = new Set<string>();
	let current = entries.at(-1);
	while (current && !seen.has(current.id)) {
		branch.push(current);
		seen.add(current.id);
		current = current.parentId === null ? undefined : byId.get(current.parentId);
	}
	return branch.reverse();
}

function isAssistantEntry(entry: SessionEntry): entry is AssistantEntry {
	if (entry.type !== "message" || typeof entry.message !== "object" || entry.message === null) return false;
	return (entry.message as Record<string, unknown>).role === "assistant";
}

export function readLatestAssistant(sessionFile: string): AssistantMessage | undefined {
	let content: string;
	try {
		content = readFileSync(sessionFile, "utf8");
	} catch {
		return undefined;
	}
	const entries: SessionEntry[] = [];
	for (const line of content.split("\n")) {
		if (!line.trim()) continue;
		try {
			const value: unknown = JSON.parse(line);
			if (isSessionEntry(value)) entries.push(value);
		} catch {
			// The final JSONL record may still be in the process of being appended.
		}
	}
	return activeBranch(entries).findLast(isAssistantEntry)?.message;
}

export function assistantText(message: AssistantMessage): string {
	if (!Array.isArray(message.content)) return message.errorMessage ?? "(no response text)";
	const parts: string[] = [];
	for (const item of message.content) {
		if (typeof item !== "object" || item === null) continue;
		const block = item as Record<string, unknown>;
		if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
	}
	return parts.join("\n").trim() || message.errorMessage || "(no response text)";
}
