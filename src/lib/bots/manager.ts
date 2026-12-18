import { execFileSync } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import type { WebSocket } from 'ws';
import { getBotStore } from './store.js';
import { ensureSeedTemplates } from './seed-templates.js';
import { uniqueList } from './lists.js';
import { materialize, scanSkillDirs, THINKING_LEVELS } from './materialize.js';
import { formatBytes, MARKDOWN_TAIL_BYTES, summarizeSessionJsonl } from './rescue-transcript.js';
import { PiRpc } from './rpc.js';
import { TelemetryTracker, type Usage } from './telemetry.js';
import { BUILTIN_EXTENSIONS, buildCatalog, describeSkill, ORCHESTRATION_TOOLS, READONLY_TOOLS, resolveResource } from './catalog.js';
import type {
	Approval,
	BotEvent,
	BotInstance,
	BotStatus,
	Template,
	TemplateManifest,
} from './types.js';
import { TERMINAL_STATUSES } from './types.js';

const MAX_DEPTH = 4;
/** First paint of a chat: the newest few events, older pages load on demand. */
const INITIAL_PAGE = 20;
/** How long to wait before the single retry when a parent cannot be woken. */
const WAKE_RETRY_MS = 2000;
/** Marks the lastError written by a failed wake, so it can be cleared again. */
const WAKE_FAILURE_PREFIX = 'Could not wake this bot for a sub-bot result:';
/** Handed to a bot whose turn a hub restart interrupted, so it resumes by itself. */
const RESTART_RESUME_PROMPT =
	'The hub restarted while you were mid-run; your previous turn was interrupted. Review what you had done so far (your session and any file changes are intact) and continue the task from where it stopped.';

/**
 * Tests build BotManagers with real instances; starting Pi there would spawn dozens of
 * processes and (as it did once) take the machine down. Under a test runner the
 * manager keeps its bookkeeping and never spawns: tests inject a fake runtime.
 */
const SPAWN_DISABLED = process.env.VITEST === 'true' || process.env.NODE_ENV === 'test';

/** How long a delivered prompt may take to turn into a run before we say something. */
const PROMPT_START_GRACE_MS = 25_000;
/**
 * A sub-bot that has been running this long without reporting back gets the parent
 * nudged to look at it - three times at most (10, 20 and 30 minutes), because after
 * that the reminder is noise rather than help.
 */
const CHILD_NUDGE_MS = 10 * 60_000;
const CHILD_NUDGE_MAX = 3;
/** Watchdog thresholds for a run that produces nothing (silent hang). */
const STALL_WATCH_INTERVAL_MS = 20_000;
const STALL_WARN_MS = 120_000;
const STALL_FAIL_MS = 300_000;
/** Ceiling for one replay read, so paging back cannot pull in an unbounded log. */
const MAX_REPLAY_READ = 400_000;

/** Statuses in which a new message must steer the run instead of starting one. */
const BUSY_STATUSES: BotInstance['status'][] = ['starting', 'running', 'waiting_input', 'waiting_approval'];

/**
 * Context footprint recorded in a Pi session file: the last assistant message's
 * prompt + output tokens. Reading it keeps "ctx 45.2k / 1M" visible after a hub
 * restart or when reopening a chat that predates the telemetry events.
 */
export type SessionFootprint = { used: number; provider?: string; model?: string };

/** What the session file remembers about the last assistant message. */
export function readSessionFootprint(sessionFile: string, tailBytes = 512 * 1024): SessionFootprint {
	let fd: number | null = null;
	try {
		fd = openSync(sessionFile, 'r');
		const size = fstatSync(fd).size;
		const start = Math.max(0, size - tailBytes);
		const length = size - start;
		if (length <= 0) return { used: 0 };
		const buffer = Buffer.alloc(length);
		readSync(fd, buffer, 0, length, start);
		const lines = buffer.toString('utf8').split('\n');
		for (let index = lines.length - 1; index >= 0; index--) {
			const line = lines[index]?.trim();
			if (!line) continue;
			let entry: Record<string, unknown>;
			try {
				entry = JSON.parse(line) as Record<string, unknown>;
			} catch {
				// The first line of a tail slice is usually cut in half.
				continue;
			}
			const message = entry.message as Record<string, unknown> | undefined;
			if (!message || message.role !== 'assistant') continue;
			const usage = message.usage as Usage | undefined;
			if (!usage) continue;
			const used = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0) + (usage.output ?? 0);
			if (used > 0) {
				return {
					used,
					provider: typeof message.provider === 'string' ? message.provider : undefined,
					model: typeof message.model === 'string' ? message.model : undefined,
				};
			}
		}
		return { used: 0 };
	} catch {
		return { used: 0 };
	} finally {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {
				/* ignore */
			}
		}
	}
}

/** A prompt image, as Pi's RPC expects it (base64 payload without a data: prefix). */
export type PromptImage = { data: string; mimeType: string };

type Listener = (event: BotEvent) => void;

/** Pi queues message objects; the client only needs a one-line preview. */
function queueTexts(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value
		.map((entry) => {
			if (typeof entry === 'string') return entry;
			if (!entry || typeof entry !== 'object') return '';
			const record = entry as Record<string, unknown>;
			if (typeof record.text === 'string') return record.text;
			const content = record.content;
			if (!Array.isArray(content)) return '';
			return content
				.map((part) =>
					part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
						? String((part as { text: string }).text)
						: '',
				)
				.join('');
		})
		.map((text) => text.replace(/\s+/g, ' ').trim())
		.filter(Boolean);
}

/**
 * Extension files in a directory, in the layout catalog.ts lists: `<name>.js|ts`
 * or `<name>/index.js|ts`. Absolute paths, sorted.
 */
function scanExtensionDirs(root: string): string[] {
	let entries: string[];
	try {
		entries = readdirSync(root);
	} catch {
		return [];
	}
	const out: string[] = [];
	for (const entry of entries.sort()) {
		const full = path.join(root, entry);
		try {
			const stat = statSync(full);
			if (stat.isFile() && /\.(js|ts)$/.test(entry)) {
				out.push(full);
			} else if (stat.isDirectory() && ['index.ts', 'index.js'].some((file) => existsSync(path.join(full, file)))) {
				out.push(full);
			}
		} catch {
			/* unreadable entry: skip it */
		}
	}
	return out;
}

/** Trim, drop blanks and duplicates, keep the first occurrence's order. */
/** Recent `pi --version` probes, so a dead PATH is reported once, not per bot. */
const binaryProbes = new Map<string, { at: number; error: string | null }>();
const BINARY_PROBE_TTL_MS = 60_000;

/**
 * Can this executable actually be started? Spawning pi with a PATH that lacks it
 * fails asynchronously (and used to fail silently), so the check is done up front
 * where the reason can be reported on the bot itself.
 */
function probeBinary(command: string, env: NodeJS.ProcessEnv): string | null {
	if (SPAWN_DISABLED) return null;
	const cached = binaryProbes.get(command);
	if (cached && Date.now() - cached.at < BINARY_PROBE_TTL_MS) return cached.error;
	let error: string | null = null;
	try {
		execFileSync(command, ['--version'], { timeout: 5000, env, stdio: 'ignore' });
	} catch (cause) {
		const message = cause instanceof Error ? cause.message.split('\n')[0] : String(cause);
		error = `cannot run ${command}: ${message}. Check that it is on the PATH of the service process (systemd Environment=PATH), or set binaryPath in the template.`;
	}
	binaryProbes.set(command, { at: Date.now(), error });
	return error;
}

export class BotManager {
	readonly store = getBotStore();
	readonly token: string;
	readonly apiBase: string;
	private runtimes = new Map<string, PiRpc>();
	private sockets = new Map<string, Set<WebSocket>>();
	private listeners = new Set<Listener>();
	private approvals = new Map<string, Map<string, Approval>>();
	private recent = new Map<string, BotEvent[]>();
	/** Bots whose agent run is in flight; a prompt then has to steer or follow up. */
	private streaming = new Set<string>();
	/** Pi's pending queues, so a client that reconnects gets the current state. */
	private queues = new Map<string, { steering: string[]; followUp: string[] }>();
	/** Bots whose stop is in flight: their children must not report back "stopped". */
	private stopping = new Set<string>();
	/** Per-bot throughput tracker (same maths as pi-open-tui's footer). */
	private telemetry = new Map<string, TelemetryTracker>();
	/** Last known context footprint per bot, seeded from the session file. */
	private contextUsage = new Map<string, number>();
	/** Provider/model that produced the last assistant message, for the window size. */
	private activeModel = new Map<string, { provider: string; id: string }>();
	/** Text of the message currently streaming, so a late client can catch up. */
	private partialText = new Map<string, string>();
	/** Last time anything at all arrived from this bot's process. */
	private lastActivity = new Map<string, number>();
	/** Tool calls are in flight: a long command is not a hang. */
	private runningTools = new Map<string, Set<string>>();
	/** Bots already warned during the current silent period. */
	private stallWarned = new Set<string>();
	/** Prompts accepted by pi but not followed by `agent_start` yet: at -> since when. */
	private awaitingStart = new Map<string, number>();
	/** Per running sub-bot: how often its parent has been nudged, and when it was last. */
	private childNudges = new Map<string, { count: number; lastAt: number }>();
	/**
	 * How the last assistant message ended, straight from pi: `stopReason` is one of
	 * stop / toolUse / length / error / aborted, and an error carries `errorMessage`.
	 * Without this a turn that died on an upstream error settled as "completed" and the
	 * parent was told the work was done.
	 */
	private lastStopReason = new Map<string, string>();
	private lastStopMessage = new Map<string, string>();
	/**
	 * Bots whose pending message was already re-sent once because pi never started on
	 * it. Strictly one resend: a second silence is reported instead of retried again.
	 */
	private startRetried = new Set<string>();
	private telemetrySentAt = new Map<string, number>();

	constructor(port: number) {
		this.token = this.store.token;
		this.apiBase = `http://127.0.0.1:${port}/api/bots`;
		// Bots interrupted by a hub restart are resumable from their session file.
		// Two passes on purpose: resuming a bot runs pump(), which starts *other*
		// queued bots - and marking those stale afterwards would be wrong.
		const toWake: { id: string; interrupted: boolean }[] = [];
		for (const inst of this.store.listInstances()) {
			let changed = false;
			let interrupted = false;
			if (!TERMINAL_STATUSES.includes(inst.status) && inst.status !== 'queued') {
				inst.status = 'stale';
				interrupted = true;
				changed = true;
				// The turn that was running is gone, but the session and the files are
				// intact: ask the bot to pick the task up again. A message that never made
				// it to pi wins (it is the real task); this note is only the fallback.
				if (!inst.pendingMessage) {
					inst.pendingMessage = {
						text: RESTART_RESUME_PROMPT,
						at: new Date().toISOString(),
					};
				}
			}
			const mode = normaliseMode(inst.runtimeMode);
			if (mode !== inst.runtimeMode) {
				inst.runtimeMode = mode;
				changed = true;
			}
			if (changed) this.store.saveInstance(inst);
			if (interrupted) toWake.push({ id: inst.id, interrupted: true });
			else if (inst.pendingMessage && inst.status !== 'queued') toWake.push({ id: inst.id, interrupted: false });
		}
		for (const { id, interrupted } of toWake) {
			if (interrupted) {
				// Silence is the worst part of a restart: say what happened and that
				// the bot is being brought back up automatically.
				const at = new Date().toISOString();
				this.emit(id, { type: 'status', status: 'stale', at });
				this.emit(id, {
					type: 'notice',
					level: 'warn',
					text: 'The hub restarted while this bot was running; it is resuming automatically.',
					at,
				});
			} else {
				// Terminal, yet holding a message that never reached pi: bring it back so
				// the ready timer can deliver it.
				this.emit(id, {
					type: 'notice',
					level: 'info',
					text: 'Delivering a message that arrived before the restart.',
					at: new Date().toISOString(),
				});
			}
			this.resume(id);
		}
		this.startStallWatch();
	}

	/**
	 * A run that produces no events for minutes is stuck (context over the window, a
	 * model that never answers) and looks exactly like a busy bot. Watch for silence,
	 * warn once, then abort and mark it failed so it is visibly stuck instead of
	 * hanging forever.
	 */
	private startStallWatch(): void {
		const timer = setInterval(() => this.checkStalls(), STALL_WATCH_INTERVAL_MS);
		timer.unref?.();
	}

	/**
	 * A prompt pi accepted but never started running.
	 *
	 * "Accepted" means the request came back, not that a run began: a prompt that lands
	 * while pi is still initialising can be dropped, which is how a user's first message
	 * disappeared and the second one worked. The message stays pending for exactly this
	 * window, and after PROMPT_START_GRACE_MS without an agent_start it is handed over
	 * once more - after that the silence is reported instead of retried forever.
	 */
	private checkAwaitingStart(): void {
		if (this.awaitingStart.size === 0) return;
		const now = Date.now();
		for (const [id, at] of [...this.awaitingStart]) {
			const inst = this.store.getInstance(id);
			if (!inst || TERMINAL_STATUSES.includes(inst.status) || !this.runtimes.has(id)) {
				// Nothing left to wait for: it ended (or the process is gone).
				this.awaitingStart.delete(id);
				this.startRetried.delete(id);
				continue;
			}
			// Already running (agent_start seen, or the status says so) - or inside a tool
			// call, which is work in progress and not a missing start. Judging these would
			// re-send a prompt the bot is busy with and report a working bot as broken.
			// The stall watchdog handles the "running but silent" case separately.
			if (
				this.streaming.has(id) ||
				inst.status === 'running' ||
				inst.status === 'starting' ||
				(this.runningTools.get(id)?.size ?? 0) > 0
			) {
				this.awaitingStart.delete(id);
				this.startRetried.delete(id);
				continue;
			}
			if (now - at < PROMPT_START_GRACE_MS) continue;
			const pending = inst.pendingMessage;
			if (pending && !this.startRetried.has(id)) {
				// pi took the prompt and never started on it: hand the same text over once
				// more, now that the process has had time to finish coming up. Images are not
				// part of pendingMessage (they are not persisted), so a resend is text-only.
				this.startRetried.add(id);
				this.awaitingStart.set(id, now);
				this.emit(id, {
					type: 'notice',
					level: 'info',
					text: 'The bot accepted the message but did not start; sending it again.',
					at: new Date().toISOString(),
				});
				void this.deliver(id, pending.text, pending.mode).catch((error: unknown) => {
					const message = error instanceof Error ? error.message : String(error);
					this.reportStartFailure(id, `The bot accepted the message but never started (tried twice). Check the model / try again. (${message})`);
				});
				continue;
			}
			this.awaitingStart.delete(id);
			this.startRetried.delete(id);
			if (pending) {
				this.reportStartFailure(id, 'The bot accepted the message but never started (tried twice). Check the model / try again.');
				continue;
			}
			this.emit(id, {
				type: 'notice',
				level: 'warn',
				text: 'No run started after the prompt — the model may have rejected it (unsupported images, quota, or provider error). If this bot\'s history holds images, enable "Block images" in Bot settings.',
				at: new Date().toISOString(),
			});
		}
	}

	/**
	 * The prompt was accepted twice and pi still never ran: say so, on the bot too.
	 * The pending message is dropped at this point - it has had its second chance, and
	 * leaving it behind would replay it a third time on the next start.
	 */
	private reportStartFailure(id: string, text: string): void {
		this.clearPendingMessage(id);
		this.emit(id, { type: 'notice', level: 'warn', text, at: new Date().toISOString() });
		const inst = this.store.getInstance(id);
		if (!inst) return;
		inst.lastError = text;
		this.store.saveInstance(inst);
	}

	private checkStalls(): void {
		this.checkAwaitingStart();
		const now = Date.now();
		this.checkChildNudges(now);
		for (const inst of this.store.listInstances()) {
			if (inst.status !== 'running') {
				this.stallWarned.delete(inst.id);
				continue;
			}
			// A tool that is still running is allowed to be slow.
			if ((this.runningTools.get(inst.id)?.size ?? 0) > 0) continue;
			const last = this.lastActivity.get(inst.id) ?? Date.parse(inst.updatedAt) ?? now;
			const idleMs = now - last;
			if (idleMs >= STALL_FAIL_MS) {
				this.stallWarned.delete(inst.id);
				void this.abort(inst.id).catch(() => undefined);
				this.setStatus(inst.id, 'failed', 'stalled: no output for 5 minutes');
				this.emit(inst.id, {
					type: 'notice',
					level: 'error',
					text: 'The run stalled: no output for 5 minutes. Start a new bot or compact the context (click the context figure in the composer).',
					at: new Date().toISOString(),
				});
				continue;
			}
			if (idleMs >= STALL_WARN_MS && !this.stallWarned.has(inst.id)) {
				this.stallWarned.add(inst.id);
				this.emit(inst.id, {
					type: 'notice',
					level: 'warn',
					text: 'No output for 2 minutes — the request may be stuck (context too large, or the model is not responding).',
					at: new Date().toISOString(),
				});
			}
		}
	}

	/**
	 * A sub-bot that runs for a long time in silence: nudge its parent to check on it.
	 *
	 * Long runs are normal (a big refactor, a slow test suite), but a parent that handed
	 * over a task and heard nothing has no way to tell "working" from "wedged". Every
	 * CHILD_NUDGE_MS of running is one steer, three at most; the completion notice is
	 * unaffected, and the count resets only when the child leaves `running` - not when
	 * the parent looks at it, or the parent's own bot_status would restart the loop.
	 */
	checkChildNudges(now: number): void {
		for (const inst of this.store.listInstances()) {
			if (!inst.parentBotId || inst.status !== 'running') {
				// Not a running sub-bot any more: forget the count so its next run starts
				// from zero. (A finished child is reported by notifyParentOfChild as before;
				// nothing here changes that.)
				this.childNudges.delete(inst.id);
				continue;
			}
			const rec = this.childNudges.get(inst.id) ?? { count: 0, lastAt: now };
			if (now - rec.lastAt < CHILD_NUDGE_MS) {
				// First sighting starts the clock; keep the record so the next tick measures
				// from here.
				if (!this.childNudges.has(inst.id)) this.childNudges.set(inst.id, rec);
				continue;
			}
			if (rec.count >= CHILD_NUDGE_MAX) continue;
			// Same skip rules as a completion notice: a parent that is gone, finished or
			// being stopped has nobody to tell.
			const parent = this.store.getInstance(inst.parentBotId);
			if (
				!parent ||
				['failed', 'cancelled'].includes(parent.status) ||
				this.stopping.has(inst.parentBotId)
			)
				continue;
			const minutes = Math.round((now - rec.lastAt) / 60_000);
			const text = `Child "${inst.title}" has been running for ${minutes} minutes with no report. Check it (bot_status / bot_message) or stop it if it looks stuck.`;
			// Counted at the moment of sending: the cap is about how often the parent is
			// pestered, and a wake that fails is reported on the parent (see nudgeParent),
			// not retried on every tick.
			rec.count += 1;
			rec.lastAt = now;
			this.childNudges.set(inst.id, rec);
			this.nudgeParent(inst.parentBotId, text);
		}
	}

	/** Deliver a "go look at your sub-bot" steer, with the same failure reporting as a
	 * completion notice: a wake nobody sees is the bug that put this here. */
	private nudgeParent(parentId: string, text: string): void {
		void (async () => {
			try {
				await this.ensureRuntime(parentId);
				await this.deliver(parentId, text, 'steer');
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				this.reportWakeFailure(parentId, message);
			}
		})();
	}

	// ── templates ───────────────────────────────────────────────────────────
	listTemplates(): Template[] {
		return this.store.listTemplates();
	}

	getTemplate(id: string): Template | null {
		return this.store.getTemplate(id);
	}

	saveTemplate(input: { id?: string; manifest: TemplateManifest }): Template {
		return this.store.saveTemplate(input);
	}

	deleteTemplate(id: string): boolean {
		return this.store.deleteTemplate(id);
	}

	catalog() {
		return buildCatalog();
	}

	// ── instances ───────────────────────────────────────────────────────────
	listBots(filter: { project?: string; parentBotId?: string; parentOnly?: boolean; status?: string } = {}): BotInstance[] {
		const all = this.store.listInstances();
		return all.filter((inst) => {
			if (filter.project && inst.projectPath !== filter.project) return false;
			if (filter.parentBotId && inst.parentBotId !== filter.parentBotId) return false;
			if (filter.status && inst.status !== filter.status) return false;
			return true;
		});
	}

	getBot(id: string): BotInstance | null {
		return this.store.getInstance(id);
	}

	children(id: string): BotInstance[] {
		return this.store.listInstances().filter((inst) => inst.parentBotId === id);
	}

	createInstance(input: {
		templateId: string;
		title?: string;
		projectPath?: string;
		isolation?: 'shared' | 'worktree';
		parentBotId?: string;
		runtimeMode?: BotInstance['runtimeMode'];
		brief?: string;
		task?: string;
		/**
		 * Instance-level config applied before the instance is stored (and therefore
		 * before pump() can start it). A rescue sets these, and patching afterwards
		 * would let the bot start on the template defaults.
		 */
		projectResources?: BotInstance['projectResources'];
		overrides?: BotInstance['overrides'];
		model?: BotInstance['model'];
	}): BotInstance {
		const template = this.getTemplate(input.templateId);
		if (!template) throw new Error(`unknown template: ${input.templateId}`);
		let parent: BotInstance | null = null;
		if (input.parentBotId) {
			parent = this.getBot(input.parentBotId);
			if (!parent) throw new Error('parent bot not found');
			if (parent.depth + 1 > MAX_DEPTH) throw new Error(`nesting depth limit is ${MAX_DEPTH}`);
		}
		let rawProject = input.projectPath || parent?.projectPath || process.env.HOME || '/';
		if (rawProject === '~') rawProject = os.homedir();
		else if (rawProject.startsWith('~/')) rawProject = path.join(os.homedir(), rawProject.slice(2));
		const projectPath = path.resolve(rawProject);
		const id = this.store.newId();
		let isolation = input.isolation || 'shared';
		let workspacePath = projectPath;
		/** Set when the worktree could not be created; reported to the user below. */
		let worktreeFailure: string | null = null;
		if (isolation === 'worktree') {
			const worktreeRoot = path.join(this.store.root, 'worktrees', id);
			try {
				mkdirSync(path.dirname(worktreeRoot), { recursive: true, mode: 0o700 });
				execFileSync('git', ['-C', projectPath, 'worktree', 'add', '-b', `tw-bot/${id.slice(0, 8)}`, worktreeRoot], {
					timeout: 20000,
					stdio: 'ignore',
				});
				workspacePath = worktreeRoot;
			} catch (error) {
				// Falling back to the project directory is fine for running, but the
				// instance must stop claiming to be a worktree: deletion would otherwise
				// treat the project itself as removable.
				isolation = 'shared';
				workspacePath = projectPath;
				worktreeFailure = error instanceof Error ? error.message.split('\n')[0] : String(error);
			}
		}
		const now = new Date().toISOString();
		const inst: BotInstance = {
			id,
			templateId: template.id,
			title: input.title || template.manifest.name,
			projectPath,
			workspacePath,
			isolation,
			parentBotId: parent?.id,
			depth: parent ? parent.depth + 1 : 0,
			// Explicit request > the parent's rule for its children (`childRuntimeMode`,
			// e.g. full access so a super bot's workers never prompt) > the child
			// template's own mode. A worker template describes the role; the orchestrator
			// template decides how much freedom its workers get.
			runtimeMode: normaliseMode(
				input.runtimeMode ||
					(parent ? this.getTemplate(parent.templateId)?.manifest.childRuntimeMode : undefined) ||
					template.manifest.permissions?.runtimeMode,
			),
			projectResources: input.projectResources ?? template.manifest.projectResources ?? 'ignore',
			status: 'queued',
			sessionFile: path.join(this.store.sessionsDir(id), `${id}.jsonl`),
			createdAt: now,
			updatedAt: now,
			model: input.model ?? template.manifest.model,
			brief: input.brief,
			task: input.task,
			...(input.overrides ? { overrides: input.overrides } : {}),
		};
		mkdirSync(this.store.sessionsDir(id), { recursive: true, mode: 0o700 });
		this.store.saveInstance(inst);
		this.emit(inst.id, { type: 'status', status: 'queued', at: now });
		if (worktreeFailure) {
			this.emit(inst.id, {
				type: 'notice',
				level: 'warn',
				text: `Could not create a git worktree (${worktreeFailure}); running in the project directory instead (shared isolation).`,
				at: now,
			});
		}
		if (parent) {
			// The parent's transcript shows its own orchestration, otherwise sub-bots
			// appear out of nowhere (or look like they never happened).
			this.emit(parent.id, {
				type: 'notice',
				level: 'info',
				text: `Sub-bot started: ${inst.title} (depth ${inst.depth})`,
				at: now,
			});
		}
		this.pump();
		return inst;
	}

	/**
	 * Start every queued bot.
	 *
	 * There is no per-project concurrency limit: a bot waiting for input, a stale one or
	 * one waiting for the user must never hold a slot, and a hard cap turned a busy
	 * project into a dead end - new bots stayed `queued` and their messages went nowhere.
	 * A bot now starts the moment it is created (or resumed); the reader decides how many
	 * of them actually run by creating that many.
	 */
	pump(): void {
		for (const inst of this.store.listInstances()) {
			if (inst.status !== 'queued') continue;
			this.start(inst);
		}
	}

	private start(inst: BotInstance): void {
		if (SPAWN_DISABLED) {
			// A test runner must never spawn Pi (35 stray processes once froze the
			// machine). Tests simulate a runtime by injecting one into `runtimes`.
			this.setStatus(inst.id, 'idle');
			return;
		}
		const template = this.getTemplate(inst.templateId);
		if (!template) {
			this.setStatus(inst.id, 'failed', 'template disappeared');
			return;
		}
		const materialized = materialize(template, inst, { apiBase: this.apiBase, token: this.token });
		const command = template.manifest.binaryPath || 'pi';
		// Fail loudly and immediately when the binary is not runnable, instead of
		// spawning something that will never answer.
		const binaryError = probeBinary(command, materialized.env);
		if (binaryError) {
			this.setStatus(inst.id, 'failed', binaryError);
			this.emit(inst.id, { type: 'notice', level: 'error', text: binaryError, at: new Date().toISOString() });
			return;
		}
		const rpc = new PiRpc({
			command,
			args: materialized.args,
			cwd: inst.workspacePath,
			env: materialized.env,
			onEvent: (event) => this.handleEvent(inst.id, event),
			onStderr: (line) => {
				if (/error|failed/i.test(line)) this.emit(inst.id, { type: 'notice', level: 'warn', text: line.slice(0, 500), at: new Date().toISOString() });
			},
			onExit: (_code, _signal) => {
				// Aborting a turn does not kill pi: it finishes the turn and exits by itself,
				// which can happen after a new instruction has already started a fresh
				// process. Only the runtime that is still current may clean up - otherwise a
				// departing process would tear down its successor and report it as crashed.
				if (this.runtimes.get(inst.id) !== rpc) return;
				this.runtimes.delete(inst.id);
				this.streaming.delete(inst.id);
				this.clearQueueState(inst.id);
				const current = this.store.getInstance(inst.id);
				if (current && !TERMINAL_STATUSES.includes(current.status)) {
					// Say why: a spawn failure (ENOENT, EACCES) must not read like a crash.
					const spawnError = rpc.getSpawnError();
					this.setStatus(inst.id, 'failed', spawnError ? `failed to spawn ${command}: ${spawnError}` : 'pi exited unexpectedly');
				}
				this.pump();
			},
		});
		this.runtimes.set(inst.id, rpc);
		// A fresh runtime cannot answer requests from the previous one.
		this.expireApprovals(inst.id, 'The bot restarted; this request belongs to the previous run.');
		this.queues.delete(inst.id);
		this.telemetry.delete(inst.id);
		this.tracker(inst.id).agentStart();
		this.contextUsage.delete(inst.id);
		this.contextUsedFor(inst.id);
		inst.status = 'starting';
		inst.pid = undefined;
		this.store.saveInstance(inst);
		this.emit(inst.id, { type: 'status', status: 'starting', at: new Date().toISOString() });
		rpc.start();
		// Pi only reports `agent_start` once a prompt arrives, so a resumed process
		// that nobody has messaged yet would sit at "starting" forever. Once it
		// survives the first seconds, call it ready for input.
		const readyTimer = setTimeout(() => {
			const current = this.store.getInstance(inst.id);
			if (!current || current.status !== 'starting' || this.streaming.has(inst.id)) return;
			// Only a live runtime may be called "ready": a dead one was already
			// reported as failed by onExit, and must not be overwritten with idle.
			const live = this.runtimes.get(inst.id);
			if (!live) return;
			if (typeof live.isAlive === 'function' && !live.isAlive()) return;
			// A message that was accepted but never handed to pi before the restart.
			const pending = current.pendingMessage;
			if (pending) {
				void this.deliverPending(inst.id, pending);
				return;
			}
			const brief = current.brief;
			if (brief) {
				const at = new Date().toISOString();
				this.emit(inst.id, { type: 'user', text: brief, at });
				void this.deliver(inst.id, brief)
					.then(() => {
						const latest = this.store.getInstance(inst.id);
						if (latest && latest.brief === brief) {
							latest.brief = undefined;
							this.store.saveInstance(latest);
						}
					})
					.catch((error) => {
						this.emit(inst.id, {
							type: 'notice',
							level: 'error',
							text: `Failed to deliver initial brief: ${error instanceof Error ? error.message : String(error)}`,
							at: new Date().toISOString(),
						});
					});
				return;
			}
			this.setStatus(inst.id, 'idle');
		}, 5000);
		readyTimer.unref?.();
	}

	// ── events ──────────────────────────────────────────────────────────────
	private handleEvent(botId: string, raw: Record<string, unknown>): void {
		const type = String(raw.type || '');
		const at = new Date().toISOString();
		// Any event counts as life, and ends the current silent period.
		this.lastActivity.set(botId, Date.now());
		this.stallWarned.delete(botId);
		switch (type) {
			case 'agent_start': {
				// The run really began: the pending message has been consumed and needs no
				// resend, and the "never started" clock stops.
				this.awaitingStart.delete(botId);
				this.startRetried.delete(botId);
				this.clearPendingMessage(botId);
				// A new run: the verdict of the previous one (an error, a truncated answer)
				// must not decide this one's outcome.
				this.lastStopReason.delete(botId);
				this.lastStopMessage.delete(botId);
				// A bot that is running is not broken: whatever the last attempt recorded
				// (a wake that failed, a "never started" warning) is stale now, and leaving
				// it there keeps the chat looking failed after it recovered.
				const started = this.store.getInstance(botId);
				if (started?.lastError) {
					started.lastError = undefined;
					this.store.saveInstance(started);
				}
				this.streaming.add(botId);
				this.tracker(botId).agentStart();
				this.sendLiveTelemetry(botId, at, true);
				this.setStatus(botId, 'running');
				break;
			}
			case 'agent_end':
				break;
			case 'turn_start':
				this.tracker(botId).turnStart();
				break;
			case 'turn_end': {
				const turn = this.tracker(botId).turnEnd();
				if (turn) {
					// Persisted: reopening the chat still shows how fast that turn was.
					this.emit(botId, {
						type: 'telemetry',
						turn,
						contextUsed: this.contextUsedFor(botId),
						model: this.activeModel.get(botId),
						at,
					});
				}
				break;
			}
			case 'agent_settled': {
				this.partialText.delete(botId);
				this.tracker(botId).agentSettled();
				this.broadcast(botId, { type: 'telemetry', live: null, at });
				this.streaming.delete(botId);
				// The run is over, so anything still listed as queued was dropped.
				this.clearQueueState(botId);
				const stopReason = this.lastStopReason.get(botId);
				const stopMessage = this.lastStopMessage.get(botId);
				this.lastStopReason.delete(botId);
				this.lastStopMessage.delete(botId);
				if (raw.aborted === true) {
					this.setStatus(botId, 'cancelled');
				} else if (stopReason === 'error' || stopMessage) {
					// The turn ended in an error (an upstream stream stall, a timeout): it
					// failed, and the parent must hear that instead of "completed".
					this.setStatus(botId, 'failed', stopMessage || 'the run ended with an error');
				} else {
					if (stopReason === 'length') {
						// Completed, but the answer was cut off mid-sentence: say so out loud
						// and keep it on the bot, or it reads as a finished reply.
						const text = 'The response hit the output limit and may be incomplete';
						this.emit(botId, { type: 'notice', level: 'warn', text, at });
						const cut = this.store.getInstance(botId);
						if (cut) {
							cut.lastError = text;
							this.store.saveInstance(cut);
						}
					}
					this.setStatus(botId, 'completed');
				}
				break;
			}
			case 'message_start':
				this.tracker(botId).messageStart();
				this.partialText.delete(botId);
				break;
			case 'message_end': {
				const message = raw.message as Record<string, unknown> | undefined;
				if (message?.role === 'assistant') {
					this.partialText.delete(botId);
					// Why this message ended. Kept until the run settles (or the next run
					// starts): agent_settled is a separate event with no verdict of its own.
					if (typeof message.stopReason === 'string') this.lastStopReason.set(botId, message.stopReason);
					if (typeof message.errorMessage === 'string' && message.errorMessage.trim()) {
						this.lastStopMessage.set(botId, message.errorMessage.trim());
					}
					if (typeof message.provider === 'string' && typeof message.model === 'string') {
						this.activeModel.set(botId, { provider: message.provider, id: message.model });
					}
					this.tracker(botId).messageEnd(message.usage as Usage | undefined);
					this.tracker(botId).noteUsage(message.usage as Usage | undefined);
					this.sendLiveTelemetry(botId, at, true);
				}
				if (message) {
					if (type === 'message_end' && message.role === 'assistant') {
						const inst = this.store.getInstance(botId);
						const text = extractText(message);
						if (inst && text) {
							inst.lastText = text;
							this.store.saveInstance(inst);
						}
					}
					this.emit(botId, { type: 'message', message, at });
				}
				break;
			}
			case 'message_update': {
				const update = raw.assistantMessageEvent as Record<string, unknown> | undefined;
				if (!update) break;
				// A tool call is written before it runs: pi announces it when its arguments
				// start streaming (`toolcall_start`), streams them (`toolcall_delta`) and
				// closes them (`toolcall_end`), all before `tool_execution_start`. Mapping
				// only the deltas meant the UI had nothing to show for seconds of argument
				// generation - the model looked stalled. These two frames let the card
				// appear when the call is first named.
				if (update.type === 'toolcall_start' || update.type === 'toolcall_end') {
					const started = update.type === 'toolcall_start';
					const complete = update.toolCall as Record<string, unknown> | undefined;
					const callId = String((started ? update.id : complete?.id ?? update.id) || '');
					this.broadcast(botId, {
						type: 'toolcall',
						phase: started ? 'start' : 'end',
						callId,
						...(started ? { name: String(update.toolName || 'tool') } : {}),
						contentIndex: typeof update.contentIndex === 'number' ? update.contentIndex : undefined,
						at,
					});
					break;
				}
				const kind =
					update.type === 'text_delta'
						? 'text'
						: update.type === 'thinking_delta'
							? 'thinking'
							: update.type === 'toolcall_delta'
								? 'tool-args'
								: null;
				if (!kind) break;
				const delta = String(update.delta || '');
				this.tracker(botId).observeDelta(delta);
				// Providers that stream usage let the context figure update mid-turn.
				this.tracker(botId).noteUsage(raw.usage as Usage | undefined);
				this.sendLiveTelemetry(botId, at);
				if (kind === 'text' && delta) {
					this.partialText.set(botId, (this.partialText.get(botId) ?? '') + delta);
				}
				const message = raw.message as Record<string, unknown> | undefined;
				// Deltas are live-only: persisting them made the event log ~99% deltas, so a
				// 300-event replay covered barely one message after reopening a chat.
				this.broadcast(botId, {
					type: 'delta',
					kind,
					delta: String(update.delta || ''),
					contentIndex: typeof update.contentIndex === 'number' ? update.contentIndex : undefined,
					messageId: typeof message?.id === 'string' ? message.id : undefined,
					at,
				});
				break;
			}
			case 'tool_execution_start': {
				const running = this.runningTools.get(botId) ?? new Set<string>();
				running.add(String(raw.toolCallId || ''));
				this.runningTools.set(botId, running);
				this.emit(botId, {
					type: 'tool',
					phase: 'start',
					callId: String(raw.toolCallId || ''),
					name: String(raw.toolName || 'tool'),
					args: raw.args,
					at,
				});
				break;
			}
			case 'tool_execution_update':
				this.emit(botId, {
					type: 'tool',
					phase: 'update',
					callId: String(raw.toolCallId || ''),
					name: String(raw.toolName || 'tool'),
					output: stringify(raw.partialResult),
					at,
				});
				break;
			case 'tool_execution_end': {
				const running = this.runningTools.get(botId);
				if (running) {
					running.delete(String(raw.toolCallId || ''));
					if (running.size === 0) this.runningTools.delete(botId);
				}
				this.emit(botId, {
					type: 'tool',
					phase: 'end',
					callId: String(raw.toolCallId || ''),
					name: String(raw.toolName || 'tool'),
					output: stringify(raw.result),
					isError: raw.isError === true,
					durationMs: typeof raw.durationMs === 'number' ? raw.durationMs : undefined,
					at,
				});
				break;
			}
			case 'queue_update':
				this.queues.set(botId, { steering: queueTexts(raw.steering), followUp: queueTexts(raw.followUp) });
				this.emit(botId, {
					type: 'queue',
					...this.queues.get(botId)!,
					at,
				});
				break;
			case 'compaction_start': {
				const reason = String(raw.reason || 'threshold');
				this.emit(botId, {
					type: 'notice',
					level: 'info',
					text: `Compacting the context (reason: ${reason})…`,
					at,
				});
				break;
			}
			case 'compaction_end': {
				const result = raw.result as Record<string, unknown> | undefined;
				const before = typeof result?.tokensBefore === 'number' ? result.tokensBefore : undefined;
				const after = typeof result?.estimatedTokensAfter === 'number' ? result.estimatedTokensAfter : undefined;
				if (result) {
					const size = before !== undefined && after !== undefined ? `: ${before} → ${after} tokens` : '';
					const retry = raw.willRetry === true ? ' (retrying now)' : '';
					this.emit(botId, { type: 'notice', level: 'info', text: `Context compacted${size}${retry}`, at });
					// The footer reads the measured footprint, which still describes the
					// pre-compaction conversation: drop it and publish the new figure.
					this.tracker(botId).resetContext();
					if (after !== undefined) {
						this.contextUsage.set(botId, after);
					} else {
						const inst = this.store.getInstance(botId);
						const footprint = inst ? readSessionFootprint(inst.sessionFile) : { used: 0 };
						if (footprint.used > 0) this.contextUsage.set(botId, footprint.used);
						else this.contextUsage.delete(botId);
						if (footprint.provider && footprint.model) {
							this.activeModel.set(botId, { provider: footprint.provider, id: footprint.model });
						}
					}
					this.telemetrySentAt.delete(botId);
					this.sendLiveTelemetry(botId, at, true);
					// The live rate may be gone by now (compaction ends a turn), so make
					// sure the fresh context figure still reaches the client.
					const used = this.contextUsedFor(botId);
					if (used > 0) {
						this.emit(botId, { type: 'telemetry', contextUsed: used, model: this.activeModel.get(botId), at });
					}
				} else if (raw.aborted === true) {
					this.emit(botId, { type: 'notice', level: 'warn', text: 'Context compaction was aborted', at });
				} else {
					const reason = typeof raw.errorMessage === 'string' && raw.errorMessage ? raw.errorMessage : 'unknown error';
					const retry = raw.willRetry === true ? ' (retrying now)' : '';
					this.emit(botId, { type: 'notice', level: 'error', text: `Context compaction failed: ${reason}${retry}`, at });
				}
				break;
			}
			case 'summarization_retry_scheduled': {
				const delay = typeof raw.delayMs === 'number' ? raw.delayMs : 0;
				const attempt = typeof raw.attempt === 'number' ? raw.attempt : 0;
				const maxAttempts = typeof raw.maxAttempts === 'number' ? raw.maxAttempts : 0;
				const reason = typeof raw.errorMessage === 'string' && raw.errorMessage ? `: ${raw.errorMessage}` : '';
				this.emit(botId, {
					type: 'notice',
					level: 'warn',
					text: `Summary retry in ${delay}ms (attempt ${attempt}/${maxAttempts})${reason}`,
					at,
				});
				break;
			}
			case 'summarization_retry_finished':
				this.emit(botId, { type: 'notice', level: 'info', text: 'Summary retry finished', at });
				break;
			// Assistant-turn retries (named auto_retry_* in Pi's JSON stream); the
			// generic names are accepted too, so an older/newer Pi still reports.
			case 'auto_retry_start':
			case 'retry_scheduled': {
				const delay = typeof raw.delayMs === 'number' ? raw.delayMs : 0;
				const attempt = typeof raw.attempt === 'number' ? raw.attempt : 0;
				const maxAttempts = typeof raw.maxAttempts === 'number' ? raw.maxAttempts : 0;
				const reason = typeof raw.errorMessage === 'string' && raw.errorMessage ? `: ${raw.errorMessage}` : '';
				this.emit(botId, {
					type: 'notice',
					level: 'warn',
					text: `Retrying in ${delay}ms (attempt ${attempt}/${maxAttempts})${reason}`,
					at,
				});
				break;
			}
			case 'auto_retry_end':
			case 'retry_finished':
				if (raw.success === false) {
					const reason = typeof raw.finalError === 'string' && raw.finalError ? `: ${raw.finalError}` : '';
					this.emit(botId, { type: 'notice', level: 'error', text: `Retries gave up${reason}`, at });
				} else {
					this.emit(botId, { type: 'notice', level: 'info', text: 'Retry succeeded', at });
				}
				break;
			case 'error': {
				// A provider stream that ended with an error: this is the only trace of it,
				// so it must reach the transcript.
				const error = raw.error as Record<string, unknown> | undefined;
				const message =
					(typeof error?.message === 'string' && error.message) ||
					(typeof raw.message === 'string' && raw.message) ||
					(typeof raw.errorMessage === 'string' && raw.errorMessage) ||
					'unknown error';
				this.emit(botId, { type: 'notice', level: 'error', text: `Error: ${message}`, at });
				break;
			}
			case 'extension_ui_request':
				this.handleUiRequest(botId, raw);
				break;
			default:
				break;
		}
	}

	private handleUiRequest(botId: string, raw: Record<string, unknown>): void {
		const method = String(raw.method || '');
		const at = new Date().toISOString();
		const inst = this.store.getInstance(botId);
		if (method === 'notify') {
			this.emit(botId, {
				type: 'notice',
				level: raw.notifyType === 'error' ? 'error' : raw.notifyType === 'warning' ? 'warn' : 'info',
				text: String(raw.message || ''),
				at,
			});
			return;
		}
		if (!['confirm', 'select', 'input', 'editor'].includes(method)) return;
		const requestId = String(raw.id || '');
		// Pi can surface the same request twice (retry/handshake); keep one entry.
		const existing = requestId ? this.approvals.get(botId)?.get(requestId) : undefined;
		if (existing && existing.state === 'pending') return;
		const title = String(raw.title || 'Approval required');
		const toolMatch = /^Allow (.+?)\?$/.exec(title);
		const approval: Approval = {
			id: String(raw.id || ''),
			botId,
			botTitle: inst?.title || botId,
			kind: method === 'confirm' ? 'tool' : 'question',
			method: method as Approval['method'],
			title,
			toolName: toolMatch ? toolMatch[1] : undefined,
			message: typeof raw.message === 'string' ? raw.message : undefined,
			options: Array.isArray(raw.options) ? raw.options.map(String) : undefined,
			state: 'pending',
			createdAt: at,
		};
		if (!this.approvals.has(botId)) this.approvals.set(botId, new Map());
		this.approvals.get(botId)!.set(approval.id, approval);
		// Parent supervision: hand the decision to the super bot as well. The human
		// inbox still shows it and the first answer wins, like Orca's coordinator
		// approvals setting.
		if (inst && inst.runtimeMode === 'parent-supervised' && inst.parentBotId) {
			const parent = this.store.getInstance(inst.parentBotId);
			if (parent) {
				approval.escalatedTo = parent.id;
				const detail = approval.message ? approval.message.slice(0, 500) : '';
				const note = [
					`Child bot "${inst.title}" (${inst.id}) needs approval: ${approval.title}`,
					detail ? `Arguments: ${detail}` : '',
					`Decide with bot_approve({ botId: "${inst.id}", requestId: "${approval.id}", allow: true|false, reason: "..." }).`,
					'If you do nothing the user will answer it.',
				]
					.filter(Boolean)
					.join('\n');
				void this.input(parent.id, note, 'steer').catch(() => {
					this.emit(botId, { type: 'notice', level: 'warn', text: 'Could not reach the supervising bot; waiting for the user.', at });
				});
			}
		}
		this.setStatus(botId, 'waiting_approval');
		this.emit(botId, { type: 'approval', approval, at });
	}

	/** Append a tool to the bot's "always allow" list (no restart needed). */
	allowTool(botId: string, toolName: string): string[] {
		const inst = this.store.getInstance(botId);
		if (!inst) throw new Error('bot not found');
		const file = path.join(this.store.agentDir(botId), '.allowed-tools');
		let list: string[] = [];
		try {
			list = JSON.parse(readFileSync(file, 'utf8'));
			if (!Array.isArray(list)) list = [];
		} catch {
			list = [];
		}
		if (!list.includes(toolName)) list.push(toolName);
		mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
		writeFileSync(file, `${JSON.stringify(list)}\n`, { mode: 0o600 });
		return list;
	}

	allowedTools(botId: string): string[] {
		try {
			const list = JSON.parse(readFileSync(path.join(this.store.agentDir(botId), '.allowed-tools'), 'utf8'));
			return Array.isArray(list) ? list.map(String) : [];
		} catch {
			return [];
		}
	}

	/** Switch the approval mode instantly (the extension reads the file per tool call). */
	setRuntimeMode(botId: string, mode: BotInstance['runtimeMode']): void {
		const inst = this.store.getInstance(botId);
		if (!inst) throw new Error('bot not found');
		inst.runtimeMode = normaliseMode(mode);
		this.store.saveInstance(inst);
		const file = path.join(this.store.agentDir(botId), '.runtime-mode');
		mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
		writeFileSync(file, `${inst.runtimeMode}\n`, { mode: 0o600 });
		this.emit(botId, { type: 'notice', level: 'info', text: `Approval mode: ${mode}`, at: new Date().toISOString() });
	}

	/**
	 * Switch the model at runtime (Pi applies `set_model` without a restart) and
	 * remember it on the instance so a future resume materializes the same one.
	 */
	async setModel(id: string, provider: string, modelId: string): Promise<{ provider: string; id: string; thinking?: string }> {
		const inst = this.store.getInstance(id);
		if (!inst) throw new Error('bot not found');
		if (!provider || !modelId) throw new Error('provider and modelId are required');
		if (/pro/i.test(modelId)) throw new Error('the pro model is disabled');
		const rpc = this.runtimes.get(id);
		if (rpc) await rpc.request({ type: 'set_model', provider, modelId }, 30_000);
		const model = { ...(inst.model || {}), provider, id: modelId };
		inst.model = model;
		inst.updatedAt = new Date().toISOString();
		this.store.saveInstance(inst);
		return { provider: model.provider, id: model.id, ...(model.thinking ? { thinking: model.thinking } : {}) };
	}

	/**
	 * Set how much the model is allowed to think (Pi's `set_thinking_level`). Applied
	 * to the running process and remembered on the instance for the next resume.
	 */
	async setThinking(id: string, level: string): Promise<{ provider?: string; id?: string; thinking?: string }> {
		const inst = this.store.getInstance(id);
		if (!inst) throw new Error('bot not found');
		const normalised = String(level || '').trim().toLowerCase();
		if (!(THINKING_LEVELS as readonly string[]).includes(normalised)) {
			throw new Error(`thinking level must be one of ${THINKING_LEVELS.join(', ')}`);
		}
		const rpc = this.runtimes.get(id);
		if (rpc) await rpc.request({ type: 'set_thinking_level', level: normalised }, 30_000);
		inst.model = { ...(inst.model || {}), thinking: normalised };
		inst.updatedAt = new Date().toISOString();
		this.store.saveInstance(inst);
		return inst.model;
	}

	/** Close pending requests when their run ends: nobody can answer them any more. */
	private expireApprovals(botId: string, note = 'The run ended before this was answered.'): void {
		const map = this.approvals.get(botId);
		if (!map) return;
		for (const approval of map.values()) {
			if (approval.state !== 'pending') continue;
			approval.state = 'cancelled';
			approval.reason = note;
			approval.decidedAt = new Date().toISOString();
			this.emit(botId, { type: 'approval', approval, at: approval.decidedAt });
		}
	}

	respondApproval(botId: string, requestId: string, allow: boolean, reason?: string, by: 'human' | 'parent-bot' = 'human', always = false): Approval {
		const approval = this.approvals.get(botId)?.get(requestId);
		if (!approval) throw new Error('approval not found');
		if (approval.state === 'cancelled') {
			throw new Error('this request expired when its run ended; the bot needs to restart');
		}
		if (approval.state !== 'pending') throw new Error(`already ${approval.state}`);
		const rpc = this.runtimes.get(botId);
		if (!rpc) throw new Error('bot is not running');
		const response: Record<string, unknown> = { type: 'extension_ui_response', id: requestId };
		if (approval.method === 'confirm') response.confirmed = allow;
		else if (approval.method === 'select') response.value = allow ? approval.options?.[0] : approval.options?.[1] || approval.options?.[0];
		else if (allow) response.value = reason || '';
		else response.cancelled = true;
		rpc.send(response);
		if (allow && always && approval.toolName) this.allowTool(botId, approval.toolName);
		approval.state = allow ? 'allowed' : 'denied';
		approval.decidedBy = by;
		approval.reason = reason;
		approval.decidedAt = new Date().toISOString();
		try {
			this.store.appendEvent(botId, { type: 'approval', approval, at: approval.decidedAt });
		} catch {
			/* ignore */
		}
		this.broadcast(botId, { type: 'approval', approval, at: approval.decidedAt });
		this.setStatus(botId, 'running');
		return approval;
	}

	listApprovals(): Approval[] {
		const out: Approval[] = [];
		for (const [, map] of this.approvals) for (const approval of map.values()) if (approval.state === 'pending') out.push(approval);
		return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
	}

	// ── user actions ────────────────────────────────────────────────────────
	/** Store an attached image on disk and return its URL, so the transcript can show it. */
	private storeImage(id: string, image: PromptImage): { src: string; mimeType: string } | null {
		const ext =
			image.mimeType === 'image/png'
				? 'png'
				: image.mimeType === 'image/jpeg'
					? 'jpg'
					: image.mimeType === 'image/webp'
						? 'webp'
						: image.mimeType === 'image/gif'
							? 'gif'
							: null;
		if (!ext) return null;
		try {
			const dir = path.join(this.store.root, 'instances', id, 'uploads');
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			const file = `${createHash('sha256').update(image.data).digest('hex').slice(0, 24)}.${ext}`;
			const full = path.join(dir, file);
			if (!existsSync(full)) writeFileSync(full, Buffer.from(image.data, 'base64'), { mode: 0o600 });
			return { src: `/api/bots/${id}/uploads/${file}`, mimeType: image.mimeType };
		} catch {
			return null;
		}
	}

	/**
	 * Accept a message for a bot. Returns `queued: true` when no runtime is available
	 * yet (the bot has not finished starting): the message is stored on the instance and
	 * delivered by the start timer, which is accepted, not a failure.
	 */
	async input(
		id: string,
		text: string,
		mode?: 'steer' | 'follow_up',
		images?: PromptImage[],
		task?: string,
	): Promise<{ queued: boolean }> {
		const inst = this.store.getInstance(id);
		if (!inst) throw new Error('bot not found');
		// A message that comes with a task replaces what the bot is working on, so the
		// title can stay the role name. Recorded before the user event, so the header
		// shows the new task together with that message.
		if (typeof task === 'string' && task.trim()) this.setTask(id, task.trim());
		let queued = false;
		try {
			await this.ensureRuntime(id);
		} catch (error) {
			// A bot that failed to start is a real error; one that is still on its way up
			// has not failed, and the message below is still delivered later.
			const state = this.store.getInstance(id);
			if (!state || TERMINAL_STATUSES.includes(state.status)) throw error;
			queued = true;
		}
		const at = new Date().toISOString();
		// Persist before announcing: if the hub is restarted between the event and the
		// hand-off, the next start replays the message instead of losing the task.
		inst.pendingMessage = {
			text,
			...(mode ? { mode } : {}),
			...(typeof task === 'string' && task.trim() ? { task: task.trim() } : {}),
			at,
		};
		this.store.saveInstance(inst);
		const stored = (images ?? []).map((image) => this.storeImage(id, image)).filter((image): image is { src: string; mimeType: string } => image !== null);
		this.emit(id, { type: 'user', text, at, ...(stored.length ? { images: stored } : {}) });
		if (queued) {
			// No runtime to hand it to yet: leaving pendingMessage in place is the point,
			// the ready timer replays it once the bot actually starts.
			return { queued: true };
		}
		// Accepted is not started: pi can drop a prompt that arrives while it is still
		// coming up, and nothing would pick it up again - which is why a user's first
		// message used to vanish and the second one worked. The clock has to start
		// *before* the prompt is handed over, not after: pi can emit agent_start while the
		// request is still in flight, and an agent_start that arrives first has nothing to
		// clear (the entry is written afterwards and then never cleared, so a run that is
		// working perfectly is announced as "never started" 25 seconds later).
		this.markAwaitingStart(id);
		try {
			await this.deliver(id, text, mode, images);
		} catch (error) {
			// The caller was told it failed and can retry; keeping it around would make
			// the next start deliver a message the user believes was rejected.
			this.awaitingStart.delete(id);
			this.clearPendingMessage(id);
			throw error;
		}
		return { queued: false };
	}

	/**
	 * Arm the "did pi actually run this?" clock.
	 *
	 * Guarded because the same path runs on both sides of the exchange: if the run has
	 * already begun (agent_start arrived while the prompt was in flight), arming it now
	 * would leave an entry no event can clear.
	 */
	private markAwaitingStart(id: string): void {
		if (this.streaming.has(id)) return;
		const inst = this.store.getInstance(id);
		if (inst && (inst.status === 'running' || inst.status === 'starting')) return;
		this.awaitingStart.set(id, Date.now());
	}

	/** Forget the message that was waiting to be handed to pi. */
	private clearPendingMessage(id: string): void {
		const inst = this.store.getInstance(id);
		if (!inst || !inst.pendingMessage) return;
		delete inst.pendingMessage;
		this.store.saveInstance(inst);
	}

	/**
	 * Hand a message that survived a restart to the fresh process. No user event: the
	 * previous process already emitted one, and replaying it would duplicate the bubble.
	 */
	private async deliverPending(id: string, pending: NonNullable<BotInstance['pendingMessage']>): Promise<void> {
		try {
			if (pending.task) this.setTask(id, pending.task);
			await this.deliver(id, pending.text, pending.mode);
			this.clearPendingMessage(id);
		} catch (error) {
			// Unlike input(), keep it here: another start may get through.
			this.emit(id, {
				type: 'notice',
				level: 'warn',
				text: `Failed to replay the pending message: ${error instanceof Error ? error.message : String(error)}`,
				at: new Date().toISOString(),
			});
		}
	}

	/** Revive a bot whose process exited (Pi exits after a turn settles). */
	private async ensureRuntime(id: string): Promise<void> {
		const existing = this.runtimes.get(id);
		if (existing) {
			// A runtime object can outlive its process (spawn failed, pi crashed before
			// the exit handler ran). Drop it, or the bot can never be revived.
			if (typeof existing.isAlive !== 'function' || existing.isAlive()) return;
			this.runtimes.delete(id);
		}
		this.resume(id);
		const deadline = Date.now() + 10_000;
		while (!this.runtimes.has(id) && Date.now() < deadline) {
			const state = this.store.getInstance(id);
			// The start failed outright (unrunnable binary, template gone): report that
			// instead of sitting out the whole deadline.
			if (state && TERMINAL_STATUSES.includes(state.status)) {
				throw new Error(state.lastError || 'bot failed to start');
			}
			await new Promise((resolve) => setTimeout(resolve, 150));
		}
		if (this.runtimes.has(id)) return;
		const status = this.store.getInstance(id)?.status;
		throw new Error(
			status === 'queued'
				? 'the bot is still queued; send again once it starts'
				: 'bot is still starting; send again in a moment',
		);
	}

	/**
	 * Send a prompt to a bot without recording a `user` event: used for messages the
	 * hub writes itself (a child reporting to its parent), where a human bubble would
	 * misrepresent who spoke.
	 */
	private async deliver(id: string, text: string, mode?: 'steer' | 'follow_up', images?: PromptImage[]): Promise<void> {
		const rpc = this.runtimes.get(id);
		if (!rpc) throw new Error('bot is not running');
		const inst = this.store.getInstance(id);
		const command: Record<string, unknown> = { type: 'prompt', message: text };
		if (images?.length) {
			command.images = images.map((image) => ({ type: 'image', data: image.data, mimeType: image.mimeType }));
		}
		// Only a busy bot gets a streaming behaviour. Idle, the prompt is handed over as
		// a fresh run - and a followUp queued while nothing is running would wait for an
		// agent turn that never comes, which is how a "dispatched" task silently never
		// started. Busy: steer by default (cuts into the current run), follow_up only
		// when the caller asked for it.
		const busy = this.streaming.has(id) || (inst ? BUSY_STATUSES.includes(inst.status) : false);
		if (busy) command.streamingBehavior = mode === 'follow_up' ? 'followUp' : 'steer';
		try {
			await rpc.request(command, 30_000);
			// Accepted, but pi may still refuse to run it (unsupported images, quota,
			// provider error). Watch for the run actually starting - guarded, because
			// agent_start may already have arrived and cleared it.
			this.markAwaitingStart(id);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			// Our status can lag behind the agent; treat the "already streaming"
			// rejection as a retryable steer instead of dropping the message.
			if (!command.streamingBehavior && /stream/i.test(message)) {
				await rpc.request({ ...command, streamingBehavior: 'steer' }, 30_000);
				this.markAwaitingStart(id);
				return;
			}
			throw error;
		}
	}

	/**
	 * A child finished: hand the result to the parent bot so it can integrate it
	 * without polling.
	 *
	 * The result is the input the parent is scheduling on, so it is steered in rather
	 * than queued: a busy parent gets it between the tool calls of its current turn
	 * (deliver adds the behaviour only when the bot is actually busy), and an idle
	 * parent simply starts a new turn. A follow-up here would wait for the end of a
	 * turn that may be long.
	 */
	private notifyParentOfChild(inst: BotInstance, status: BotStatus, error?: string): void {
		const parentId = inst.parentBotId;
		if (!parentId) return;
		const parent = this.store.getInstance(parentId);
		// Skip a parent that is being stopped or already failed/cancelled; a
		// completed parent is resumed below so it can integrate the result.
		if (!parent || ['failed', 'cancelled'].includes(parent.status) || this.stopping.has(parentId)) return;
		const label = status === 'completed' ? '完成' : status === 'failed' ? '失败' : '被停止';
		const summary = inst.lastText ? inst.lastText.trim().slice(0, 700) : '';
		const text = [
			`子 bot「${inst.title}」${label}${error ? `：${error}` : ''}。`,
			summary ? `结果摘要：\n${summary}` : '（没有文本结果）',
			`需要完整内容时用 bot_result({ botId: "${inst.id}" })；更多细节用 bot_status。`,
		].join('\n');
		// Waking a finished parent is the one delivery that nobody is watching: no answer
		// comes back to the child, and a failure used to vanish into a bare catch. The
		// parent then sits at "done" with only the UI notice above, which does not drive
		// the model - so the work simply stalls. Failures are recorded and the wake is
		// retried once before being reported.
		void (async () => {
			const wake = async (): Promise<void> => {
				await this.ensureRuntime(parentId);
				await this.deliver(parentId, text, 'steer');
			};
			let failure = '';
			try {
				await wake();
				this.clearWakeError(parentId);
				return;
			} catch (error) {
				failure = error instanceof Error ? error.message : String(error);
			}
			// One retry: the usual causes are transient (the process just exited, the
			// project slot was still occupied).
			await new Promise((resolve) => setTimeout(resolve, WAKE_RETRY_MS));
			// The parent may have been stopped, failed or deleted in the meantime; then
			// there is nothing to wake and nothing worth reporting.
			const again = this.store.getInstance(parentId);
			if (!again || ['failed', 'cancelled'].includes(again.status) || this.stopping.has(parentId)) return;
			try {
				await wake();
				this.clearWakeError(parentId);
				return;
			} catch (error) {
				failure = error instanceof Error ? error.message : String(error);
			}
			this.reportWakeFailure(parentId, failure);
		})();
	}

	/**
	 * Tell the user the parent could not be woken. The warn notice lands in the bot's
	 * event log as well as its socket, so it is still there when the chat is reopened -
	 * that log is the only evidence that a sub-bot result went nowhere.
	 */
	private reportWakeFailure(parentId: string, message: string): void {
		const text = `${WAKE_FAILURE_PREFIX} ${message}`;
		this.emit(parentId, { type: 'notice', level: 'warn', text, at: new Date().toISOString() });
		const inst = this.store.getInstance(parentId);
		if (!inst) return;
		inst.lastError = text;
		this.store.saveInstance(inst);
	}

	/**
	 * A wake that eventually worked must not leave the earlier failure on the bot: the
	 * client keeps showing `lastError` until the bot runs again, and a stale "could not
	 * wake" reads like the bot is broken. Only our own message is cleared.
	 */
	private clearWakeError(parentId: string): void {
		const inst = this.store.getInstance(parentId);
		if (!inst || !inst.lastError?.startsWith(WAKE_FAILURE_PREFIX)) return;
		inst.lastError = undefined;
		this.store.saveInstance(inst);
	}


	/** Drop Pi's queued steering / follow-up messages and return their text. */
	async clearQueue(id: string): Promise<string[]> {
		const rpc = this.runtimes.get(id);
		if (!rpc) throw new Error('bot is not running');
		const response = await rpc.request({ type: 'clear_queue' }, 10_000);
		const data = (response.data ?? {}) as Record<string, unknown>;
		return [...queueTexts(data.steering), ...queueTexts(data.followUp)];
	}

	/**
	 * Kill every bot runtime (called when the hub shuts down). Pi runs in its own
	 * process group, so this is exact — it never touches the tmux server, whose
	 * sessions must outlive the web layer.
	 */
	shutdown(): void {
		for (const [id, rpc] of this.runtimes) {
			try {
				rpc.kill();
			} catch {
				/* already gone */
			}
			this.streaming.delete(id);
		}
		this.runtimes.clear();
		this.queues.clear();
		this.awaitingStart.clear();
		this.startRetried.clear();
		this.lastStopReason.clear();
		this.lastStopMessage.clear();
	}

	/** Replace what the bot is currently working on (an empty string clears it). */
	setTask(id: string, task: string): void {
		const inst = this.store.getInstance(id);
		if (!inst) throw new Error('bot not found');
		inst.task = task;
		inst.updatedAt = new Date().toISOString();
		this.store.saveInstance(inst);
	}

	/**
	 * Merge a partial instance-level override into the bot. Top-level keys are merged
	 * shallowly (a key that is present replaces the template value, `[]` included);
	 * `tools` is merged per key so setting `allow` keeps the template's `deny`.
	 * Nothing is restarted here - the caller decides (see the routes' needsRestart).
	 */
	setConfig(id: string, patch: BotInstance['overrides']): BotInstance {
		const inst = this.store.getInstance(id);
		if (!inst) throw new Error('bot not found');
		if (!patch) return inst;
		const next: NonNullable<BotInstance['overrides']> = { ...(inst.overrides || {}) };
		if (patch.inheritGlobal !== undefined) next.inheritGlobal = patch.inheritGlobal;
		if (patch.blockImages !== undefined) next.blockImages = patch.blockImages;
		if (patch.system !== undefined) next.system = patch.system;
		if (patch.skills !== undefined) next.skills = uniqueList(patch.skills);
		if (patch.extensions !== undefined) next.extensions = uniqueList(patch.extensions);
		if (patch.packages !== undefined) next.packages = uniqueList(patch.packages);
		if (patch.tools !== undefined) {
			const tools = { ...(next.tools || {}) };
			if (patch.tools.allow !== undefined) tools.allow = uniqueList(patch.tools.allow);
			if (patch.tools.deny !== undefined) tools.deny = uniqueList(patch.tools.deny);
			next.tools = tools;
		}
		inst.overrides = next;
		inst.updatedAt = new Date().toISOString();
		this.store.saveInstance(inst);
		return inst;
	}

	/** Drop every override: the bot goes back to whatever its template says. */
	resetConfig(id: string): BotInstance {
		const inst = this.store.getInstance(id);
		if (!inst) throw new Error('bot not found');
		delete inst.overrides;
		inst.updatedAt = new Date().toISOString();
		this.store.saveInstance(inst);
		return inst;
	}

	/**
	 * Template -> instance: discard every override so the bot follows the template
	 * again (including prompt edits made in the template since it was created).
	 * The change only reaches Pi on the next materialize, hence `needsRestart`.
	 */
	syncFromTemplate(id: string): { needsRestart: boolean } {
		const inst = this.store.getInstance(id);
		if (!inst) throw new Error('bot not found');
		const hadOverrides = Boolean(inst.overrides && Object.keys(inst.overrides).length);
		if (!hadOverrides) return { needsRestart: false };
		delete inst.overrides;
		inst.updatedAt = new Date().toISOString();
		this.store.saveInstance(inst);
		return { needsRestart: this.runtimes.has(id) };
	}

	/**
	 * Instance -> template: fold this bot's editable settings into the template it
	 * came from, then drop the overrides (they are the template default now). The
	 * store snapshots the previous revision into `.history`, so the template can be
	 * rolled back by hand. `inheritGlobal` stays out: that is a per-bot decision.
	 */
	overwriteTemplateFromInstance(id: string): { templateId: string; templateName: string } {
		const inst = this.store.getInstance(id);
		if (!inst) throw new Error('bot not found');
		const template = this.getTemplate(inst.templateId);
		if (!template) throw new Error('template not found');
		const overrides = inst.overrides || {};
		const manifest: TemplateManifest = { ...template.manifest };
		if (overrides.system !== undefined) manifest.system = overrides.system;
		if (overrides.skills !== undefined) manifest.skills = uniqueList(overrides.skills);
		if (overrides.extensions !== undefined) manifest.extensions = uniqueList(overrides.extensions);
		if (overrides.packages !== undefined) manifest.packages = uniqueList(overrides.packages);
		if (overrides.tools) {
			// Same merge rule as materialize: a key present on the instance replaces the
			// template array, a missing one keeps what the template had.
			manifest.tools = { ...(template.manifest.tools || {}), ...overrides.tools };
		}
		const saved = this.store.saveTemplate({ id: template.id, manifest });
		delete inst.overrides;
		inst.updatedAt = new Date().toISOString();
		this.store.saveInstance(inst);
		return { templateId: saved.id, templateName: saved.manifest.name };
	}

	/** Switch whether the bot also sees the project's `.pi` resources. */
	setProjectResources(id: string, resources: BotInstance['projectResources']): BotInstance {
		const inst = this.store.getInstance(id);
		if (!inst) throw new Error('bot not found');
		inst.projectResources = resources === 'inherit' ? 'inherit' : 'ignore';
		inst.updatedAt = new Date().toISOString();
		this.store.saveInstance(inst);
		return inst;
	}

	/**
	 * The configuration as four provenance layers plus what actually landed on disk.
	 *
	 * - `global`: the host agent's own settings (~/.pi/agent), inherited only when the
	 *   instance opts in with `overrides.inheritGlobal`.
	 * - `project`: the bot's project `.pi` folder, used only when the instance says
	 *   `projectResources === 'inherit'`.
	 * - `template`: the template manifest the bot was created from.
	 * - `instance`: the overrides stored on the instance (differences only).
	 * - `effective`: what the last materialize wrote into the bot's agent dir.
	 */
	/**
	 * The skills this bot has, not just the library's.
	 *
	 * Three sources, all of them the bot's own: what materialize wrote into its
	 * agent/settings.json (template + instance overrides, plus the global layer when the
	 * instance opts in), the project's `.pi/skills` and `.claude/skills` when it inherits
	 * project resources, and the declared lists themselves (a bot that has not started
	 * yet has no settings.json to read). Deduplicated by name, library order irrelevant.
	 */
	botSkills(id: string): { name: string; description?: string; path: string }[] {
		const inst = this.store.getInstance(id);
		if (!inst) throw new Error('bot not found');
		const config = this.effectiveConfig(id);
		const manifest = this.getTemplate(inst.templateId)?.manifest;
		// An instance's own list replaces the template's, it is never concatenated.
		const declared = inst.overrides?.skills ?? manifest?.skills ?? [];
		const refs = uniqueList([
			...config.effective.skills,
			...declared,
			...(config.project.inherited ? config.project.skills : []),
			...(inst.overrides?.inheritGlobal === true ? config.global.skills : []),
		]);
		const seen = new Set<string>();
		const out: { name: string; description?: string; path: string }[] = [];
		for (const ref of refs) {
			const skill = describeSkill(resolveResource('skills', ref));
			if (seen.has(skill.name)) continue;
			seen.add(skill.name);
			out.push(skill);
		}
		return out.sort((a, b) => a.name.localeCompare(b.name));
	}

	effectiveConfig(id: string): {
		global: { skills: string[]; extensions: string[]; packages: string[]; inherited: boolean };
		project: {
			skills: string[];
			extensions: string[];
			packages: string[];
			inherited: boolean;
			path?: string;
			/** Which skill directories actually exist (`.pi`, `.claude`). */
			sources?: string[];
		};
		template: { skills: string[]; extensions: string[]; packages: string[] };
		instance: NonNullable<BotInstance['overrides']> | null;
		effective: { skills: string[]; extensions: string[]; packages: string[]; tools?: { allow?: string[]; deny?: string[] }; systemLength?: number };
		/** Everything a picker could offer, aggregated from the library and the layers. */
		candidates: { skills: string[]; extensions: string[]; packages: string[] };
	} {
		const inst = this.store.getInstance(id);
		if (!inst) throw new Error('bot not found');
		const readLists = (file: string): { skills: string[]; extensions: string[]; packages: string[] } => {
			const empty = { skills: [], extensions: [], packages: [] };
			let parsed: Record<string, unknown>;
			try {
				parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
			} catch {
				return empty;
			}
			const list = (value: unknown): string[] =>
				Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
			return { skills: list(parsed.skills), extensions: list(parsed.extensions), packages: list(parsed.packages) };
		};

		const hostAgent = process.env.TMUX_WEB_BOTS_PI_HOME || path.join(os.homedir(), '.pi', 'agent');
		const declaredGlobal = readLists(path.join(hostAgent, 'settings.json'));
		// Skills live on disk far more often than in a settings file.
		const globalSkills = uniqueList([...declaredGlobal.skills, ...scanSkillDirs(path.join(hostAgent, 'skills'))]);
		const globalLists = { ...declaredGlobal, skills: globalSkills };
		const projectDir = path.join(inst.projectPath, '.pi');
		const declaredProject = readLists(path.join(projectDir, 'settings.json'));
		// A project keeps skills in `.pi/skills` and, just as often, `.claude/skills`.
		const projectSkillSources: { label: string; dir: string }[] = [
			{ label: '.pi', dir: path.join(projectDir, 'skills') },
			{ label: '.claude', dir: path.join(inst.projectPath, '.claude', 'skills') },
		];
		const scannedProjectSkills = projectSkillSources.flatMap((source) => scanSkillDirs(source.dir));
		const projectLists = { ...declaredProject, skills: uniqueList([...declaredProject.skills, ...scannedProjectSkills]) };
		const projectSources = projectSkillSources.filter((source) => existsSync(source.dir)).map((source) => source.label);
		const manifest = this.getTemplate(inst.templateId)?.manifest;
		const agentSettings = readLists(path.join(this.store.agentDir(id), 'settings.json'));
		const librarySkills = scanSkillDirs(path.join(this.store.root, 'library', 'skills'));
		const libraryExtensions = [
			...BUILTIN_EXTENSIONS,
			...scanExtensionDirs(path.join(this.store.root, 'library', 'extensions')),
		];
		const overrides = inst.overrides ?? null;

		let tools: { allow?: string[]; deny?: string[] } | undefined;
		let systemLength: number | undefined;
		try {
			const raw = JSON.parse(readFileSync(path.join(this.store.agentDir(id), 'settings.json'), 'utf8')) as Record<string, unknown>;
			const allow = Array.isArray(raw.defaultTools)
				? raw.defaultTools.filter((entry): entry is string => typeof entry === 'string')
				: [];
			if (allow.length) tools = { allow };
		} catch {
			/* never materialized */
		}
		try {
			systemLength = readFileSync(path.join(this.store.agentDir(id), 'SYSTEM.md'), 'utf8').length;
		} catch {
			/* no system prompt written yet */
		}

		return {
			global: { ...globalLists, inherited: inst.overrides?.inheritGlobal === true },
			project: {
				...projectLists,
				inherited: inst.projectResources === 'inherit',
				path: projectDir,
				...(projectSources.length ? { sources: projectSources } : {}),
			},
			template: {
				skills: manifest?.skills ?? [],
				extensions: manifest?.extensions ?? [],
				packages: manifest?.packages ?? [],
			},
			instance: overrides,
			effective: {
				...agentSettings,
				...(tools ? { tools } : {}),
				...(systemLength !== undefined ? { systemLength } : {}),
			},
			// Everything the pickers can offer, in one place: library + every layer.
			candidates: {
				skills: uniqueList([
					...librarySkills,
					...globalLists.skills,
					...projectLists.skills,
					...(manifest?.skills ?? []),
					...(overrides?.skills ?? []),
				]).sort(),
				extensions: uniqueList([
					...libraryExtensions,
					...globalLists.extensions,
					...projectLists.extensions,
					...(manifest?.extensions ?? []),
					...(overrides?.extensions ?? []),
				]).sort(),
				packages: uniqueList([
					...globalLists.packages,
					...(manifest?.packages ?? []),
					...(overrides?.packages ?? []),
				]),
			},
		};
	}

	/** Ask Pi to compact the conversation now (the composer's context figure). */
	async compact(id: string): Promise<Record<string, unknown>> {
		const inst = this.store.getInstance(id);
		if (!inst) throw new Error('bot not found');
		const rpc = this.runtimes.get(id);
		if (!rpc) throw new Error('bot is not running');
		const response = await rpc.request({ type: 'compact' }, 180_000);
		return (response.data as Record<string, unknown> | undefined) ?? {};
	}

	/**
	 * Start a fresh conversation (pi's `/new`): the transcript file stays on disk, but
	 * the context starts empty.
	 *
	 * The important part is not the RPC call but what happens after it: pi writes the
	 * new session to a new file, and the instance has to learn that path. Otherwise the
	 * next restart of this bot passes `--session <old file>` and the "fresh" session
	 * comes back with the whole old conversation in it.
	 */
	async newSession(id: string): Promise<{ ok: boolean; sessionFile?: string; cancelled?: boolean }> {
		const inst = this.store.getInstance(id);
		if (!inst) throw new Error('bot not found');
		const rpc = this.runtimes.get(id);
		if (!rpc) throw new Error('bot is not running');
		const created = await rpc.request({ type: 'new_session' }, 30_000);
		const createdData = (created.data ?? {}) as Record<string, unknown>;
		if (createdData.cancelled === true) {
			// An extension vetoed it; the old session is still the live one.
			return { ok: false, cancelled: true };
		}
		// Where the new session landed. A missing or unreadable path is not fatal for the
		// in-memory session, but it must not be guessed at either: keep the old file then.
		let sessionFile: string | undefined;
		try {
			const state = await rpc.request({ type: 'get_state' }, 10_000);
			const file = (state.data as Record<string, unknown> | undefined)?.sessionFile;
			if (typeof file === 'string' && file.trim()) sessionFile = file;
		} catch {
			/* reported below as "no path known", not as a failed new session */
		}
		if (sessionFile && sessionFile !== inst.sessionFile) {
			inst.sessionFile = sessionFile;
			inst.updatedAt = new Date().toISOString();
			this.store.saveInstance(inst);
		}
		// The footer and the context popover still describe the old conversation.
		this.contextUsage.delete(id);
		this.tracker(id).resetContext();
		this.telemetrySentAt.delete(id);
		const at = new Date().toISOString();
		this.emit(id, { type: 'telemetry', contextUsed: 0, model: this.activeModel.get(id), at });
		this.sendLiveTelemetry(id, at, true);
		return { ok: true, ...(sessionFile ? { sessionFile } : {}) };
	}

	/** Is a Pi process up for this bot right now? */
	isRunning(id: string): boolean {
		return this.runtimes.has(id);
	}

	renameBot(id: string, title: string): BotInstance {
		const inst = this.store.getInstance(id);
		if (!inst) throw new Error('bot not found');
		if (!title) throw new Error('title is required');
		inst.title = title;
		inst.updatedAt = new Date().toISOString();
		this.store.saveInstance(inst);
		return inst;
	}

	/**
	 * Interrupt a bot. This is the one way to stop work: there is no separate "stop".
	 *
	 * It aborts the current turn (pi drops out of the run and, as it does after any
	 * settled turn, exits on its own - nothing is killed), clears the runtime state a
	 * stop used to clear (queue, pending approvals, the watch clocks) and leaves the bot
	 * at `cancelled`: interrupted, not deleted, so its session and history stay and a
	 * later message resumes it.
	 *
	 * `cascade` interrupts the descendants too and defaults to false: the UI's Esc and
	 * the "stop this turn" action must only touch the bot in front of the reader, and
	 * the callers that want the tree (the menu's "Abort bot + sub-bots", the bot_abort
	 * tool with cascade:true) say so explicitly.
	 *
	 * `text` is delivered as a new instruction once the abort has settled - abort-and-
	 * redirect in one call.
	 */
	async abort(id: string, opts: { cascade?: boolean; text?: string } = {}): Promise<{ ok: boolean }> {
		const inst = this.store.getInstance(id);
		if (!inst) throw new Error('bot not found');
		// While this runs, nothing may wake the bot we are cancelling (a completion notice
		// or a long-run nudge would start a new turn on top of the abort).
		this.stopping.add(id);
		try {
			if (opts.cascade === true) {
				for (const child of this.children(id)) {
					// A child that is already gone must not stop the rest of the cascade.
					await this.abort(child.id, { cascade: true }).catch(() => undefined);
				}
			}
			let ok = false;
			const rpc = this.runtimes.get(id);
			if (rpc) {
				try {
					await rpc.request({ type: 'abort' }, 30_000);
					ok = true;
				} catch {
					// The process may already be gone; the cleanup below still applies.
				}
			}
			// What the old stop() did, minus the kill: pi ends the turn and exits by itself.
			this.clearQueueState(id);
			this.expireApprovals(id, 'The bot was aborted before this was answered.');
			this.awaitingStart.delete(id);
			this.startRetried.delete(id);
			this.childNudges.delete(id);
			this.lastStopReason.delete(id);
			this.lastStopMessage.delete(id);
			this.runtimes.delete(id);
			this.streaming.delete(id);
			if (!TERMINAL_STATUSES.includes(inst.status)) this.setStatus(id, 'cancelled');
			if (typeof opts.text === 'string' && opts.text.trim()) {
				// A fresh instruction straight after an abort: the bot is cancelled (no run
				// in flight), so this starts the next turn instead of steering the old one.
				await this.input(id, opts.text);
			}
			this.pump();
			return { ok };
		} finally {
			this.stopping.delete(id);
		}
	}

	resume(id: string): void {
		const inst = this.store.getInstance(id);
		if (!inst) throw new Error('bot not found');
		if (this.runtimes.has(id)) return;
		inst.status = 'queued';
		this.store.saveInstance(inst);
		this.emit(id, { type: 'status', status: 'queued', at: new Date().toISOString() });
		this.pump();
	}

	/**
	 * Rescue a bot that died: clone its configuration into a new bot, keep the old
	 * conversation as files the new bot can read on demand, hand its sub-bots over and
	 * then delete it.
	 *
	 * The conversation is deliberately *not* forked or replayed into the new session: a
	 * dead bot's log can be tens of megabytes, and most of it is irrelevant to finishing
	 * the job. Files plus a README let the new bot grep its way to the part it needs,
	 * and keep the rescue cheap no matter how long the original ran.
	 */
	async rescueBot(oldId: string): Promise<{ newBotId: string; rescueDir: string }> {
		const old = this.store.getInstance(oldId);
		if (!old) throw new Error('bot not found');
		const dir = this.store.rescueDir(oldId);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		// 1. the raw session, copied before anything can delete the instance directory.
		// copyFileSync, not readFileSync: a long run leaves a file of many megabytes and
		// there is no reason to hold it in memory just to move it.
		let sessionBytes = 0;
		let sessionFound = false;
		let raw = '';
		try {
			sessionBytes = statSync(old.sessionFile).size;
			copyFileSync(old.sessionFile, path.join(dir, 'transcript.jsonl'));
			sessionFound = true;
		} catch {
			// No session file (the bot died before pi wrote one): the README says so.
		}
		// The readable rendering covers a bounded tail: past a few megabytes nobody reads
		// a transcript top to bottom, and the full file is right next to it.
		let truncated = false;
		if (sessionFound) {
			try {
				if (sessionBytes <= MARKDOWN_TAIL_BYTES) raw = readFileSync(old.sessionFile, 'utf8');
				else {
					const fd = openSync(old.sessionFile, 'r');
					try {
						const buffer = Buffer.alloc(MARKDOWN_TAIL_BYTES);
						const read = readSync(fd, buffer, 0, MARKDOWN_TAIL_BYTES, sessionBytes - MARKDOWN_TAIL_BYTES);
						const text = buffer.subarray(0, read).toString('utf8');
						// The window starts mid-line; drop that partial one.
						raw = text.slice(text.indexOf('\n') + 1);
						truncated = true;
					} finally {
						closeSync(fd);
					}
				}
			} catch {
				raw = '';
			}
		}
		const summary = summarizeSessionJsonl(raw, { truncated });
		writeFileSync(path.join(dir, 'transcript.md'), summary.markdown, { mode: 0o600 });
		const readme = [
			`# Rescue of "${old.title}"`,
			'',
			`- original bot: **${old.title}** (\`${old.id}\`)`,
			`- rescued: ${new Date().toISOString()}`,
			`- template: \`${old.templateId}\``,
			`- project: \`${old.projectPath}\``,
			`- messages: ${summary.messageCount}`,
			`- raw session: transcript.jsonl (${formatBytes(sessionBytes)})`,
			`- time span: ${summary.firstAt ?? 'unknown'} → ${summary.lastAt ?? 'unknown'}`,
			'',
			'## How to read this',
			'',
			'These files can be very large — a long run produces a transcript of many',
			'megabytes. Do not load them whole:',
			'',
			'- `grep` for the topic, file name, command or error you are looking for,',
			'- then `read` around the hit with `offset` and `limit`,',
			'- `transcript.md` is the readable rendering; `transcript.jsonl` is the same',
			'  content as the raw Pi session (one JSON object per line) if you need detail.',
			'',
			'Images are not inline in the markdown: they appear as',
			'`[image omitted: <mime>, <bytes> bytes]` so the file stays searchable.',
			'',
			...(sessionFound
				? []
				: ['_No session file was found for this bot: the original conversation is not available._', '']),
		].join('\n');
		writeFileSync(path.join(dir, 'README.md'), readme, { mode: 0o600 });

		// 2. the replacement bot, configured exactly like the one that died. The
		// configuration goes in at creation time: pump() may start it straight away, and
		// patching afterwards would let it boot on the template defaults.
		const parent = old.parentBotId ? this.store.getInstance(old.parentBotId) : null;
		const brief = [
			`You are a rescue of an earlier bot ("${old.title}") that died. Its conversation is kept at:`,
			`  ${path.join(dir, 'README.md')}   (start here: what it was doing, how big the log is)`,
			`  ${path.join(dir, 'transcript.md')} (the readable transcript)`,
			`  ${path.join(dir, 'transcript.jsonl')} (raw session, same content)`,
			'Read what you need (grep / read with offset+limit) rather than loading everything, then continue the work.',
		].join('\n');
		const created = this.createInstance({
			templateId: old.templateId,
			title: `${old.title} (rescued)`,
			projectPath: old.projectPath,
			parentBotId: parent ? parent.id : undefined,
			runtimeMode: old.runtimeMode,
			brief,
			projectResources: old.projectResources,
			overrides: old.overrides ? structuredClone(old.overrides) : undefined,
			model: old.model ? { ...old.model } : undefined,
		});
		// The template may be gone from disk while the instance still runs from a copy
		// this hub has in memory; keep the new bot's own view of it.
		this.emit(created.id, {
			type: 'notice',
			level: 'info',
			text: `Rescued from "${old.title}"; its transcript is in ${dir}`,
			at: new Date().toISOString(),
		});

		// 3. the old bot's sub-bots belong to the replacement now (not cascade-deleted)
		for (const child of this.children(oldId)) {
			child.parentBotId = created.id;
			this.store.saveInstance(child);
		}

		// 4. the original goes away; deleteBot kills its runtime and cleans its worktree
		// under the existing guards. Cascade stays off: the children moved already.
		this.deleteBot(oldId, false);
		// The directory is returned so the UI can point at it instead of guessing.
		return { newBotId: created.id, rescueDir: dir };
	}

	/**
	 * Which directory may be deleted with a worktree bot, or why nothing may be.
	 *
	 * Three independent conditions, all required:
	 *  1. the instance really is a worktree bot,
	 *  2. its workspace is not the project directory (a failed `git worktree add`
	 *     leaves exactly that, and deleting it would wipe the user's sources),
	 *  3. the workspace lives under `<store>/worktrees`, compared with a trailing
	 *     separator so a sibling like `<store>/worktrees-evil` cannot slip through.
	 */
	private worktreeRemoval(inst: BotInstance): { path: string } | { skip: string } {
		if (inst.isolation !== 'worktree') return { skip: 'the bot is not a worktree bot' };
		const workspace = path.resolve(inst.workspacePath || '');
		const project = path.resolve(inst.projectPath || '');
		if (!workspace || workspace === project) return { skip: `its workspace is the project directory (${project})` };
		const root = path.resolve(this.store.root, 'worktrees');
		if (!workspace.startsWith(root + path.sep)) return { skip: `its workspace is outside ${root} (${workspace})` };
		return { path: workspace };
	}

	deleteBot(id: string, cascade = true): void {
		const inst = this.store.getInstance(id);
		if (!inst) throw new Error('bot not found');
		if (cascade) for (const child of this.children(id)) this.deleteBot(child.id, true);
		// Decide before the instance (and its event log) goes away, so a refusal can
		// still be recorded on the bot.
		const worktree = this.worktreeRemoval(inst);
		if ('skip' in worktree) {
			this.emit(id, {
				type: 'notice',
				level: 'warn',
				text: `Not deleting any workspace: ${worktree.skip}. Nothing was removed from disk.`,
				at: new Date().toISOString(),
			});
		}
		try {
			this.runtimes.get(id)?.kill();
		} catch {
			/* ignore */
		}
		this.runtimes.delete(id);
		this.streaming.delete(id);
		this.awaitingStart.delete(id);
		this.startRetried.delete(id);
		this.childNudges.delete(id);
		this.lastStopReason.delete(id);
		this.lastStopMessage.delete(id);
		this.expireApprovals(id, 'The bot was deleted before this was answered.');
		this.store.deleteInstance(id);
		this.approvals.delete(id);
		this.recent.delete(id);
		if ('path' in worktree) {
			try {
				execFileSync('git', ['-C', inst.projectPath, 'worktree', 'remove', '--force', worktree.path], { timeout: 20000, stdio: 'ignore' });
			} catch {
				/* ignore: rm below is the fallback */
			}
			rmSync(worktree.path, { recursive: true, force: true });
		}
		this.pump();
	}

	// ── queries for orchestration ───────────────────────────────────────────
	status(id: string) {
		const inst = this.store.getInstance(id);
		if (!inst) throw new Error('bot not found');
		const pending = [...(this.approvals.get(id)?.values() || [])].filter((a) => a.state === 'pending');
		return {
			...inst,
			pendingApprovals: pending.length,
			lastText: inst.lastText?.slice(0, 4000),
		};
	}

	result(id: string) {
		const inst = this.store.getInstance(id);
		if (!inst) throw new Error('bot not found');
		return { botId: id, status: inst.status, text: inst.lastText || '', title: inst.title };
	}

	// ── sockets & events plumbing ───────────────────────────────────────────
	attachSocket(id: string, ws: WebSocket): void {
		if (!this.sockets.has(id)) this.sockets.set(id, new Set());
		this.sockets.get(id)!.add(ws);
		const inst = this.store.getInstance(id);
		ws.send(JSON.stringify({ type: 'snapshot', bot: inst, approvals: this.listApprovals().filter((a) => a.botId === id) }));
		// One batched frame instead of hundreds of sends: the client folds the replay
		// into its state and paints once, so a refresh does not look like the whole
		// conversation being retyped.
		ws.send(JSON.stringify({ type: 'replay', events: this.replayEvents(id, INITIAL_PAGE), at: new Date().toISOString() }));
		// Sent last: the stored log may end with a queue that the runtime already
		// drained (or that died with a previous hub), and replaying it would leave a
		// permanent "queued" banner.
		const queue = this.queues.get(id) ?? { steering: [], followUp: [] };
		ws.send(JSON.stringify({ type: 'queue', steering: queue.steering, followUp: queue.followUp, at: new Date().toISOString() }));
		// A client that attaches mid-stream gets the text typed so far.
		const partial = this.partialText.get(id);
		if (partial) {
			ws.send(
				JSON.stringify({
					type: 'message',
					partial: true,
					message: { role: 'assistant', content: [{ type: 'text', text: partial }] },
					at: new Date().toISOString(),
				}),
			);
		}
		const live = this.telemetry.get(id)?.live() ?? null;
		// contextUsedFor() falls back to the session file, so reopening a chat (or
		// reconnecting after a restart) still shows the context footprint.
		ws.send(JSON.stringify({ type: 'telemetry', live, contextUsed: this.contextUsedFor(id), model: this.activeModel.get(id), at: new Date().toISOString() }));
		ws.on('close', () => this.sockets.get(id)?.delete(ws));
		// Phones drop off the network without a close frame; ping and reap, so the
		// client's reconnect always gets a clean stream instead of a half-open one.
		const alive = { value: true };
		ws.on('pong', () => {
			alive.value = true;
		});
		const heartbeat = setInterval(() => {
			if (ws.readyState !== 1) return;
			if (!alive.value) {
				try {
					ws.terminate();
				} catch {
					/* already gone */
				}
				clearInterval(heartbeat);
				return;
			}
			alive.value = false;
			try {
				ws.ping();
			} catch {
				/* ignore */
			}
		}, 30_000);
		heartbeat.unref?.();
		ws.on('close', () => clearInterval(heartbeat));
	}

	/** Emit an empty queue unless it already is empty, so the banner disappears. */
	private clearQueueState(id: string): void {
		const current = this.queues.get(id);
		if (!current || (current.steering.length === 0 && current.followUp.length === 0)) {
			this.queues.delete(id);
			return;
		}
		this.queues.set(id, { steering: [], followUp: [] });
		this.emit(id, { type: 'queue', steering: [], followUp: [], at: new Date().toISOString() });
	}

	contextUsedFor(id: string): number {
		const live = this.tracker(id).contextUsed();
		if (live > 0) {
			this.contextUsage.set(id, live);
			return live;
		}
		const cached = this.contextUsage.get(id);
		if (cached && cached > 0) return cached;
		const inst = this.store.getInstance(id);
		if (!inst) return 0;
		const footprint = readSessionFootprint(inst.sessionFile);
		if (footprint.used > 0) this.contextUsage.set(id, footprint.used);
		if (footprint.provider && footprint.model) this.activeModel.set(id, { provider: footprint.provider, id: footprint.model });
		return footprint.used;
	}

	private tracker(id: string): TelemetryTracker {
		let tracker = this.telemetry.get(id);
		if (!tracker) {
			tracker = new TelemetryTracker();
			this.telemetry.set(id, tracker);
		}
		return tracker;
	}

	/** Streaming rates are ephemeral: broadcast them, never append to the event log. */
	private sendLiveTelemetry(id: string, at: string, force = false): void {
		const live = this.tracker(id).live();
		if (!live) return;
		const now = Date.now();
		const last = this.telemetrySentAt.get(id) ?? 0;
		if (!force && now - last < 400) return;
		this.telemetrySentAt.set(id, now);
		this.broadcast(id, { type: 'telemetry', live, contextUsed: this.contextUsedFor(id), model: this.activeModel.get(id), at });
	}

	/**
	 * Events for a (re)connecting client, without the streaming deltas: they are
	 * live-only and, in older logs, outnumbered real events ~99:1.
	 */
	/**
	 * A page of stored events, newest-last, `offset` events back from the end.
	 * Deltas are live-only, and they outnumber real events by orders of magnitude,
	 * so the window is cut AFTER filtering: read a tail, filter it, and widen the
	 * tail until the window fits or the whole log has been read.
	 */
	replayEvents(id: string, limit: number, offset = 0): BotEvent[] {
		const take = Math.max(0, Math.floor(limit));
		const back = Math.max(0, Math.floor(offset));
		if (take === 0) return [];
		const want = take + back;
		let raw = Math.max(want * 8, 400);
		for (;;) {
			const cap = Math.min(raw, MAX_REPLAY_READ);
			const events = this.store.readEvents(id, cap);
			const filtered = events.filter((event) => event.type !== 'delta');
			if (filtered.length >= want) return filtered.slice(filtered.length - want, filtered.length - back);
			if (events.length < cap || cap === MAX_REPLAY_READ) {
				// The log has been read through: hand back whatever still precedes the
				// client's window (empty means "this was the beginning").
				const end = Math.max(0, filtered.length - back);
				return filtered.slice(Math.max(0, end - take), end);
			}
			raw *= 2;
		}
	}

	private broadcast(id: string, event: BotEvent): void {
		const payload = JSON.stringify(event);
		for (const ws of this.sockets.get(id) || []) {
			if (ws.readyState === 1) {
				try {
					ws.send(payload);
				} catch {
					/* ignore */
				}
			}
		}
	}

	private emit(id: string, event: BotEvent): void {
		this.store.appendEvent(id, event);
		const list = this.recent.get(id) || [];
		list.push(event);
		if (list.length > 800) list.splice(0, list.length - 800);
		this.recent.set(id, list);
		this.broadcast(id, event);
		for (const listener of this.listeners) {
			try {
				listener(event);
			} catch {
				/* ignore */
			}
		}
	}

	onEvent(listener: Listener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private setStatus(id: string, status: BotStatus, error?: string): void {
		const inst = this.store.getInstance(id);
		if (!inst) return;
		const finished = TERMINAL_STATUSES.includes(status) && !TERMINAL_STATUSES.includes(inst.status);
		// The nudge count belongs to one run: leaving `running` (done, failed, stopped,
		// idle, stale, waiting for the user) resets it, so a later task gets its own three.
		if (status !== 'running') this.childNudges.delete(id);
		inst.status = status;
		if (error) inst.lastError = error;
		this.store.saveInstance(inst);
		this.emit(id, { type: 'status', status, at: new Date().toISOString(), error });
		if (finished && inst.parentBotId) {
			this.emit(inst.parentBotId, {
				type: 'notice',
				level: status === 'failed' ? 'warn' : 'info',
				text: `Sub-bot ${status}: ${inst.title}${error ? ` — ${error}` : ''}`,
				at: new Date().toISOString(),
			});
			this.notifyParentOfChild(inst, status, error);
		}
		if (TERMINAL_STATUSES.includes(status)) this.pump();
	}
}

/** Legacy values (auto-accept-edits) fold into the default tier. */
function normaliseMode(mode: string | undefined): BotInstance['runtimeMode'] {
	if (mode === 'full-access') return 'full-access';
	if (mode === 'parent-supervised') return 'parent-supervised';
	return 'supervised';
}

function extractText(message: Record<string, unknown>): string {
	const content = message.content;
	if (!Array.isArray(content)) return '';
	return content
		.map((block) => {
			if (block && typeof block === 'object' && (block as { type?: string }).type === 'text') {
				return String((block as { text?: string }).text || '');
			}
			return '';
		})
		.join('')
		.trim();
}

function stringify(value: unknown): string {
	if (value === undefined || value === null) return '';
	if (typeof value === 'string') return value;
	try {
		return JSON.stringify(value).slice(0, 4000);
	} catch {
		return String(value);
	}
}

let manager: BotManager | null = null;
export function getBotManager(): BotManager {
	if (!manager) {
		// First start of a fresh install: give the user the templates we ship with.
		// Idempotent, and it never overwrites a template that already exists.
		ensureSeedTemplates(getBotStore());
		const port = Number(process.env.PORT) || 21000;
		manager = new BotManager(port);
	}
	return manager;
}

/** Hub shutdown: stop bot children without touching tmux. */
export function shutdownBots(): void {
	manager?.shutdown();
}

export { MAX_DEPTH, READONLY_TOOLS, ORCHESTRATION_TOOLS, THINKING_LEVELS };
