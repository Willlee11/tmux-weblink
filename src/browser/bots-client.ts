/**
 * Bots channel UI: template editor, per-project bot list, chat transcript with
 * tool cards and approval prompts, and the cross-bot "needs you" inbox.
 */
// Types come from the hub, not from a copy: a field added on the server is a
// compile error here instead of a silent drift. `import type` is erased by the
// bundler, so this costs nothing at runtime.
type Catalog = ServerCatalog;
type Template = ServerTemplate;
/** The slice of a bot these screens actually show. */
type Bot = Pick<
	BotInstance,
	| 'id'
	| 'title'
	| 'task'
	| 'templateId'
	| 'projectPath'
	| 'model'
	| 'status'
	| 'parentBotId'
	| 'depth'
	| 'runtimeMode'
	| 'updatedAt'
	| 'lastText'
	| 'lastError'
>;

type Approval = {
	id: string;
	reason?: string;
	botId: string;
	botTitle: string;
	method: string;
	title: string;
	message?: string;
	options?: string[];
	state: string;
};

type ToolItem = {
	kind: 'tool';
	callId: string;
	name: string;
	args?: unknown;
	output?: string;
	isError?: boolean;
	durationMs?: number;
	/**
	 * `generating` while the model is still writing the call's arguments (announced by a
	 * `toolcall` frame, before the tool itself runs), then `start` / `update` / `end` from
	 * the tool events.
	 */
	phase: string;
	/** Characters of arguments streamed so far, shown while generating. */
	argsChars?: number;
	/** The argument stream closed (`toolcall` end) but the tool has not started yet. */
	argsDone?: boolean;
	/** Epoch ms of the first `start` event; drives the live timer. */
	startedAt?: number;
};
type Item =
	| { kind: 'user'; text: string; images?: { src: string; mimeType?: string }[]; pending?: boolean; queued?: boolean }
	| { kind: 'assistant'; text: string; thinking: string }
	| ToolItem
	| { kind: 'approval'; approval: Approval; decided?: 'allowed' | 'denied' }
	| { kind: 'notice'; level: string; text: string };

import { icon, type IconName } from '../lib/icons.js';
import { createMarkdownRenderer } from './markdown.js';
import { formatDuration, splitLines } from './format.js';
import { clearLastView, saveLastView } from './last-view.js';
import { botStatusColor } from './status-colors.js';
import { followAfterScroll } from './scroll-follow.js';
import { mergeSkillOptions, skillSuggestion } from './skill-options.js';
import {
	dataUrlBytes,
	fitWithin,
	IMAGE_STEPS,
	imageSizeLabel,
	needsAnotherStep,
	readableHttpError,
	shouldReencode,
} from './image-resize.js';
import { addToolArgsChars, applyToolCallFrame, applyToolEvent, dropGeneratingTools, shortArgsCount } from './tool-call-items.js';
import type {
	BotInstance,
	BotStatus,
	RuntimeMode,
	Catalog as ServerCatalog,
	Template as ServerTemplate,
	TemplateManifest,
} from '../lib/bots/types.js';
import { buildTemplateManifest } from './template-manifest.js';
import { escapeHtml } from '../lib/html.js';

/** Assistant and user messages are markdown; tool output stays preformatted. */
const renderMarkdown = createMarkdownRenderer(document);

const state = {
	catalog: null as Catalog | null,
	templates: [] as Template[],
	bots: [] as Bot[],
	approvals: [] as Approval[],
	activeId: null as string | null,
	items: new Map<string, Item[]>(),
	/** Pi's pending steering / follow-up queue, per bot. */
	queues: new Map<string, { steering: string[]; followUp: string[] }>(),
	/** The bot's own skills (project + instance), fetched once per bot for the "/" menu. */
	botSkills: new Map<string, { name: string; description?: string }[]>(),
	/** Events already folded into the transcript, oldest first, per bot. */
	eventsAll: new Map<string, Record<string, unknown>[]>(),
	/** True once the oldest stored event has been loaded: no more paging back. */
	eventsDone: new Map<string, boolean>(),
	/** Bots opened without a cached transcript: the socket's replay is on its way. */
	awaitingReplay: new Set<string>(),
	/** When that wait started, so a silent socket cannot leave a blank screen. */
	awaitingSince: new Map<string, number>(),
	/** Last streaming rate, last turn summary and context footprint, per bot. */
	telemetry: new Map<string, {
		live?: { tps: number | null; stale: boolean } | null;
		turn?: {
			tps: number | null;
			ttftMs: number | null;
			generationMs: number;
			totalMs: number;
			inputTokens: number;
			outputTokens: number;
			cacheReadTokens: number;
			totalTokens: number;
			costUsd: number;
		};
		contextUsed?: number;
		model?: { provider: string; id: string };
	}>(),
	ws: null as WebSocket | null,
	/** When the current socket was created: a CONNECTING socket younger than 3s is fine. */
	wsOpenedAt: 0,
	lastSocketAt: 0,
	/** ok: hub reachable; degraded: retrying; offline: the browser has no network. */
	connection: 'ok' as 'ok' | 'degraded' | 'offline',
	refreshFailures: 0,
	/** When set, the strip shows "Reconnected" until then. */
	reconnectedUntil: 0,
	/** Last time "Reconnected" was shown, so flapping cannot spam it. */
	reconnectedShownAt: 0,
	pollTimer: 0,
	renderQueued: false,
};

/** Reused and patched per streamed frame, so the list is never rebuilt wholesale. */
let renderedItems: { item: Item; snapshot: Snapshot; node: HTMLElement }[] = [];
/** Guards the cache heal in renderTranscript against folding itself again. */
let healingTranscript = false;
/** Cache length per bot whose fold produced nothing, so a repaint cannot refold it. */
const healAttempts = new Map<string, number>();
/** False once the reader scrolls up; streaming must not yank them back down. */
let stickToBottom = true;
/**
 * The scrollTop we last set ourselves (or -1 when we have not scrolled this view yet).
 * A scroll that ends up at or below it is our own follow, not the reader leaving the
 * tail - see followAfterScroll().
 */
let lastFollowTop = -1;
/** First paint requests only the newest few events; older pages load on demand. */
const INITIAL_PAGE = 20;
/** Size of one page when the reader drags back past the beginning. */
const PAGE = 20;
/** Pi's reasoning budget levels, as `set_thinking_level` spells them. */
const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
/** One upward gesture must not stack several page loads on top of each other. */
let loadingEarlier = false;
/**
 * Older messages load only because the reader asked for them: a short transcript
 * sits at scrollTop 0 without any gesture, and that must not pull in a page.
 */
let userScrolledUp = false;

/** One in-flight send at a time; the button is disabled meanwhile. */
let sending = false;
let lastRenderAt = 0;

function token(): string {
	try {
		return localStorage.getItem('tmux-web-token') || '';
	} catch {
		return '';
	}
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
	const res = await fetch(path, {
		...init,
		headers: {
			'content-type': 'application/json',
			Authorization: `Bearer ${token()}`,
			...(init?.headers || {}),
		},
	});
	const text = await res.text();
	// A hub that predates this bundle answers plain text ("404 Not Found"), and
	// JSON.parse used to surface that as "Unexpected non-whitespace character…",
	// which tells the user nothing. Parse defensively and describe what came back.
	let data: unknown = null;
	let parsed = false;
	if (text) {
		try {
			data = JSON.parse(text);
			parsed = true;
		} catch {
			data = null;
		}
	}
	const body = text.trim().slice(0, 120);
	if (!res.ok) {
		const reason = (data as { error?: unknown } | null)?.error;
		if (typeof reason === 'string' && reason) throw new Error(reason);
		// A proxy's 413 (and anything similar) is an HTML page, not our JSON error:
		// "HTTP 413 … <html>…" is not something a reader can act on.
		const readable = readableHttpError(res.status, text);
		if (readable) throw new Error(readable);
		// A proxy or an old hub often answers with the status line itself ("404 Not
		// Found"); repeating it after the status reads like a stutter, so drop it.
		const duplicate = !body || body.startsWith(String(res.status)) || body.toLowerCase() === res.statusText.toLowerCase();
		const detail = duplicate ? '' : ` — ${body}`;
		const status = `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`;
		if (res.status === 404) {
			// Almost always a version skew: the page is older (or newer) than the hub.
			throw new Error(
				`HTTP 404 — the endpoint is missing${detail} (the page may be older than the server; refresh the page or restart the service)`,
			);
		}
		throw new Error(`${status}${detail}`);
	}
	if (!text) return null as T;
	if (!parsed) throw new Error(`Unexpected non-JSON response from ${path}${body ? ` — ${body}` : ''}`);
	return data as T;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (cls) node.className = cls;
	if (text !== undefined) node.textContent = text;
	return node;
}

/** Where we remember "the user has looked at this bot" (see shell-client's sidebar). */
const BOT_SEEN_KEY = 'tmuxweb.botSeen.';

/**
 * Mark a bot as read up to its current version, so the sidebar stops flagging it
 * as an unread completion. Honours the bot's own `updatedAt`: a completion that
 * arrives after this call still counts as unread.
 */
function markBotSeen(id: string, updatedAt?: string): void {
	try {
		localStorage.setItem(`${BOT_SEEN_KEY}${id}`, updatedAt || new Date().toISOString());
	} catch {
		/* private mode / quota: the row just keeps its "unread" colour */
	}
}

/**
 * Pin the chat view to the visual viewport on phones.
 *
 * When the soft keyboard opens the layout viewport does not shrink (and iOS
 * zooms into small font inputs), which leaves the top of the view blank and makes
 * the pane taller than the screen after closing the keyboard. Sizing the view to
 * visualViewport keeps it exact in both directions.
 */
function syncBotsViewport(): void {
	// iOS fires visualViewport resize/scroll many times while the keyboard animates;
	// writing six style properties per event makes the page fight the animation and
	// the keyboard can give up. Coalesce to one write per frame, and skip the write
	// when nothing changed.
	if (viewportFrame) return;
	viewportFrame = requestAnimationFrame(() => {
		viewportFrame = 0;
		applyBotsViewport();
	});
}

let viewportFrame = 0;
let appliedViewport = '';

function applyBotsViewport(): void {
	const view = document.getElementById('bots-view');
	if (!view) return;
	const vv = window.visualViewport;
	const narrow = window.matchMedia('(max-width: 640px)').matches;
	// Always pinned on a phone: the sidebar is an overlay drawer (z-index above this
	// view), so nothing about the shell layout can leave the chat short.
	if (state.activeId && vv && narrow) {
		// Start below the fixed app header, otherwise it covers the bot toolbar.
		const header = document.querySelector('.fixed-header') as HTMLElement | null;
		const headerH = header ? Math.round(header.getBoundingClientRect().height) : 0;
		// iOS does not always report the keyboard closing, and a stale visualViewport
		// height left a band of empty space under the composer. Only trust the
		// viewport maths while a text field has focus (a keyboard is then really up);
		// otherwise anchor to the bottom edge so the view always fills the screen.
		const active = document.activeElement;
		const editing =
			active instanceof HTMLElement && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT');
		const keyboardOpen = editing && vv.height < window.innerHeight - 120;
		const top = Math.round(vv.offsetTop) + headerH;
		const left = Math.round(vv.offsetLeft);
		const width = Math.round(vv.width);
		const height = Math.max(120, Math.round(vv.height) - headerH);
		const next = keyboardOpen ? `fixed|${top}|${left}|${width}|${height}` : `anchor|${headerH}`;
		if (next === appliedViewport) return;
		appliedViewport = next;
		view.style.position = 'fixed';
		view.style.right = 'auto';
		view.style.bottom = 'auto';
		if (keyboardOpen) {
			view.style.top = `${top}px`;
			view.style.left = `${left}px`;
			view.style.width = `${width}px`;
			view.style.height = `${height}px`;
		} else {
			// Bottom-anchored: impossible to leave a gap when a measurement goes stale.
			view.style.top = `${headerH}px`;
			view.style.left = '0';
			view.style.width = '100%';
			view.style.height = 'auto';
			view.style.bottom = '0';
		}
	} else {
		if (appliedViewport === '') return;
		appliedViewport = '';
		view.style.position = '';
		view.style.top = '';
		view.style.left = '';
		view.style.width = '';
		view.style.height = '';
		view.style.right = '';
		view.style.bottom = '';
	}
}

window.visualViewport?.addEventListener('resize', syncBotsViewport);
window.visualViewport?.addEventListener('scroll', syncBotsViewport);
window.addEventListener('resize', syncBotsViewport);
// Expanding/collapsing the sidebar changes what the view may cover.
document.addEventListener('click', syncBotsViewport);
// The brand, a session row and the mode buttons all change the sidebar class;
// follow every path, not just clicks, so an expanded list is never painted
// underneath the pinned chat view.
const sidebarEl = document.querySelector('.sidebar');
if (sidebarEl) {
	new MutationObserver(syncBotsViewport).observe(sidebarEl, { attributes: true, attributeFilter: ['class'] });
}
// The brand handler in the shell page calls this synchronously, before paint.
(window as any).__syncBotsViewport = syncBotsViewport;

/** "2 requests waiting — Review" above the composer, for the bot on screen only. */
function renderApprovalsBar(): void {
	const bar = document.getElementById('bv-approvals-bar');
	const button = bar?.querySelector('.bv-approvals-open') as HTMLButtonElement | null;
	if (!bar || !button) return;
	const id = state.activeId;
	const pending = id ? state.approvals.filter((approval) => approval.botId === id).length : 0;
	bar.hidden = pending === 0;
	button.textContent = pending > 0 ? `${pending} request${pending === 1 ? '' : 's'} waiting — Review` : '';
	button.title = pending > 0 ? 'Open the requests waiting for you' : '';
}

/**
 * Highlight exactly one sidebar bot row (or none) by touching the DOM directly.
 * The declarative rule in shell-client (last-view + view visibility) still owns the
 * state after a repaint; this only makes the click feel instant and keeps a stale
 * highlight from surviving a rebuild that happens later.
 */
function markActiveBotRow(id: string | null): void {
	for (const row of document.querySelectorAll('.session-item.bot-item')) {
		row.classList.toggle('active', id !== null && row.getAttribute('data-bot-id') === id);
	}
}

// ── composer drafts ────────────────────────────────────────────────────────
// A half-written message belongs to the bot it was typed for: keep it per bot so
// switching away (or reloading) does not throw it away.

const DRAFT_PREFIX = 'tmuxweb.draft.';
let draftTimer = 0;

function saveDraft(botId: string, text: string): void {
	try {
		if (text.trim()) localStorage.setItem(`${DRAFT_PREFIX}${botId}`, text);
		else localStorage.removeItem(`${DRAFT_PREFIX}${botId}`);
	} catch {
		/* private mode / quota: drafts simply do not persist */
	}
}

function loadDraft(botId: string): string {
	try {
		return localStorage.getItem(`${DRAFT_PREFIX}${botId}`) ?? '';
	} catch {
		return '';
	}
}

function clearDraft(botId: string): void {
	try {
		localStorage.removeItem(`${DRAFT_PREFIX}${botId}`);
	} catch {
		/* ignore */
	}
}

/** Debounced: typing should not hit localStorage on every keystroke. */
function scheduleDraftSave(botId: string, text: string): void {
	if (draftTimer) window.clearTimeout(draftTimer);
	draftTimer = window.setTimeout(() => {
		draftTimer = 0;
		saveDraft(botId, text);
	}, 300);
}

/** Hand the field's current text to `botId` right now (used when leaving a bot). */
function stashComposerDraft(botId: string | null): void {
	if (!botId) return;
	const input = document.getElementById('bots-input') as HTMLTextAreaElement | null;
	if (!input) return;
	if (draftTimer) {
		window.clearTimeout(draftTimer);
		draftTimer = 0;
	}
	saveDraft(botId, input.value);
}

// ── state publishing ───────────────────────────────────────────────────────
function renderSidebar(): void {
	renderApprovalsBar();
	// Bot rows live inside the session folder groups; here we only publish state
	// for the sidebar renderer and update the badge in the settings popover.
	const pending = state.approvals.length;
	const badge = document.getElementById('bots-inbox-badge');
	if (badge) {
		(badge as HTMLElement).style.display = pending ? 'inline-block' : 'none';
		badge.textContent = String(pending);
	}
	syncNeedsYou(pending);
	renderChildren();
	(window as any).__botsSnapshot = state.bots;
	(window as any).__refreshSidebar?.();
}

/** 1234 -> 1.2k, 45200 -> 45.2k, 1200000 -> 1.2M */
function formatTokens(value: number): string {
	if (!Number.isFinite(value) || value <= 0) return '0';
	if (value < 1000) return String(Math.round(value));
	if (value < 10_000) return `${(value / 1000).toFixed(1)}k`;
	if (value < 1_000_000) return `${Math.round(value / 1000)}k`;
	return `${(value / 1_000_000).toFixed(1)}M`;
}

/** Model the active bot runs: the live runtime first, the stored instance after a restart. */
function activeModel(): { provider: string; id: string } | null {
	const running = state.activeId ? state.telemetry.get(state.activeId)?.model : undefined;
	const model = running ?? activeBot()?.model;
	if (!model?.provider || !model.id) return null;
	return { provider: model.provider, id: model.id };
}

/** Context window for the bot's model, as the catalog spells it (e.g. "1M"). */
/** "384K" / "1M" / "200000" -> tokens; anything unparseable yields 0. */
function parseWindowTokens(label: string): number {
	const match = /^\s*([\d.]+)\s*([kKmM]?)\s*$/.exec(label || '');
	if (!match) return 0;
	const value = Number.parseFloat(match[1]);
	if (!Number.isFinite(value) || value <= 0) return 0;
	const unit = match[2].toLowerCase();
	return Math.round(unit === 'm' ? value * 1_000_000 : unit === 'k' ? value * 1_000 : value);
}

/**
 * Compacting is opt-in and explained: the context figure opens a small popover with
 * the usage, a plain compaction, and the "compact and block images" variant for
 * models that reject images.
 */
// Per bot: each one has its own runtime, so two compactions can run side by side.
const compactingBots = new Set<string>();

async function compactContext(id: string): Promise<{ ok: boolean; after?: number; error?: string }> {
	if (compactingBots.has(id)) return { ok: false, error: 'a compaction is already running' };
	compactingBots.add(id);
	try {
		const res = await api<{ ok?: boolean; data?: { estimatedTokensAfter?: number; tokensBefore?: number } }>(
			`/api/bots/${id}/compact`,
			{ method: 'POST' },
		);
		const after = res.data?.estimatedTokensAfter;
		pushItem({
			kind: 'notice',
			level: 'info',
			text: after !== undefined ? `Context compacted (≈${formatTokens(after)} tokens left)` : 'Context compacted',
		});
		await refresh();
		return { ok: true, after };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		setComposerError(message);
		return { ok: false, error: message };
	} finally {
		compactingBots.delete(id);
		renderTelemetry();
	}
}

function closeCtxPopover(): void {
	const pop = document.getElementById('bv-ctx-pop');
	if (pop) pop.hidden = true;
	document.querySelector('.bv-tele-ctx')?.setAttribute('aria-expanded', 'false');
}

/** "459k of 1M used (46%)", or just the used figure when the window is unknown. */
function ctxUsageLine(): string {
	const used = state.activeId ? state.telemetry.get(state.activeId)?.contextUsed ?? 0 : 0;
	const windowLabel = contextWindowLabel();
	const window = parseWindowTokens(windowLabel);
	if (!window) return `${formatTokens(used)} used`;
	const percent = Math.round((used / window) * 100);
	return `${formatTokens(used)} of ${windowLabel} used (${percent}%)`;
}

/**
 * pi's /new: a fresh context.
 *
 * The server already pointed the instance at the new session file (otherwise a restart
 * would load the old conversation back); here the transcript and telemetry have to be
 * dropped as well, or the chat would keep showing the conversation that is no longer
 * part of the context.
 */
async function startNewSession(id: string): Promise<boolean> {
	const res = await api<{ ok?: boolean; sessionFile?: string; cancelled?: boolean }>(
		`/api/bots/${id}/new-session`,
		{ method: 'POST' },
	);
	if (!res?.ok) {
		setComposerError(
			res?.cancelled
				? 'The new session was cancelled by an extension.'
				: 'Could not start a new session.',
		);
		return false;
	}
	state.items.set(id, []);
	state.eventsAll.set(id, []);
	state.eventsDone.set(id, false);
	state.telemetry.delete(id);
	state.awaitingReplay.delete(id);
	state.awaitingSince.delete(id);
	renderedItems = [];
	if (state.activeId === id) {
		renderTranscript();
		renderTelemetry();
		refreshQueue();
	}
	pushItem({ kind: 'notice', level: 'info', text: 'Started a new session' }, id);
	return true;
}

function ctxPopoverAction(label: string, description: string, onRun: (button: HTMLButtonElement) => void): HTMLElement {
	const button = el('button', 'bv-ctx-pop-btn');
	button.type = 'button';
	button.append(el('span', 'bv-ctx-pop-label', label), el('span', 'bv-ctx-pop-desc', description));
	button.onclick = (event) => {
		event.stopPropagation();
		onRun(button);
	};
	return button;
}

/** Open the compaction popover under the context figure (building it fresh each time). */
function openCtxPopover(): void {
	const pop = document.getElementById('bv-ctx-pop');
	const id = state.activeId;
	if (!pop || !id) return;
	pop.textContent = '';
	pop.appendChild(el('div', 'bv-ctx-pop-title', 'Context'));
	pop.appendChild(el('div', 'bv-ctx-pop-usage', ctxUsageLine()));
	pop.appendChild(el('div', 'bv-menu-sep'));

	const busy = (button: HTMLButtonElement, text: string): void => {
		button.disabled = true;
		const label = button.querySelector('.bv-ctx-pop-label');
		if (label) label.textContent = text;
	};

	pop.appendChild(
		ctxPopoverAction('Compact context', 'Summarise older messages to free space.', (button) => {
			busy(button, 'Compacting…');
			void compactContext(id).then((result) => {
				if (result.ok) closeCtxPopover();
				else {
					button.disabled = false;
					const label = button.querySelector('.bv-ctx-pop-label');
					if (label) label.textContent = 'Compact context';
				}
			});
		}),
	);
	pop.appendChild(
		ctxPopoverAction(
			'Compact and block images',
			'For models that reject images, or when old images make every request fail.',
			(button) => {
				busy(button, 'Compacting…');
				void (async () => {
					try {
						// Persist the setting first, then compact the running process; the
						// restart (if the hub says so) is offered afterwards.
						const saved = await api<{ needsRestart?: boolean }>(`/api/bots/${id}/config`, {
							method: 'POST',
							body: JSON.stringify({ blockImages: true }),
						});
						const result = await compactContext(id);
						if (!result.ok) {
							button.disabled = false;
							const label = button.querySelector('.bv-ctx-pop-label');
							if (label) label.textContent = 'Compact and block images';
							return;
						}
						closeCtxPopover();
						if (saved.needsRestart) await maybeRestartBot(id);
					} catch (error) {
						setComposerError(error instanceof Error ? error.message : String(error));
						button.disabled = false;
					}
				})();
			},
		),
	);

	pop.appendChild(
		ctxPopoverAction(
			'New session',
			'Start a fresh conversation. The transcript stays on disk but leaves the context.',
			(button) => {
				if (
					!confirm(
						'Start a new session? The current conversation stops being the context (the transcript file is kept on disk).',
					)
				)
					return;
				busy(button, 'Starting…');
				void startNewSession(id)
					.then((ok) => {
						if (ok) closeCtxPopover();
						else {
							button.disabled = false;
							const label = button.querySelector('.bv-ctx-pop-label');
							if (label) label.textContent = 'New session';
						}
					})
					.catch((error) => {
						setComposerError(error instanceof Error ? error.message : String(error));
						button.disabled = false;
					});
			},
		),
	);

	pop.appendChild(el('div', 'bv-menu-sep'));
	const settings = el('button', 'bv-ctx-pop-link', 'Bot settings…');
	settings.type = 'button';
	settings.onclick = (event) => {
		event.stopPropagation();
		closeCtxPopover();
		void openBotSettings();
	};
	pop.appendChild(settings);

	pop.hidden = false;
	document.querySelector('.bv-tele-ctx')?.setAttribute('aria-expanded', 'true');
}

function toggleCtxPopover(): void {
	const pop = document.getElementById('bv-ctx-pop');
	if (!pop) return;
	if (pop.hidden) openCtxPopover();
	else closeCtxPopover();
}

function contextWindowLabel(): string {
	const model = activeModel();
	if (!model) return '';
	const match = state.catalog?.models.find((entry) => entry.provider === model.provider && entry.model === model.id);
	return match?.context ?? '';
}

/**
 * Open/close the model picker under the badge. The list comes from the catalog,
 * which already filters out the disabled pro model.
 */
function toggleModelMenu(open?: boolean): void {
	const menu = document.getElementById('bv-model-menu');
	if (!menu) return;
	const badge = document.querySelector('.bv-tele-model');
	const next = open ?? menu.hidden;
	if (!next) {
		menu.hidden = true;
		badge?.setAttribute('aria-expanded', 'false');
		return;
	}
	const models = state.catalog ? state.catalog.models.filter((entry) => !/pro/i.test(entry.model)) : null;
	if (!models) {
		// The catalog loads in the background; fetch it once, then open the picker.
		void ensureCatalog()
			.then(() => toggleModelMenu(true))
			.catch((error) => pushItem({ kind: 'notice', level: 'error', text: error instanceof Error ? error.message : String(error) }));
		return;
	}
	if (models.length === 0) {
		pushItem({ kind: 'notice', level: 'warn', text: 'No selectable models were reported by Pi.' });
		return;
	}
	const current = activeModel();
	const currentThinking = activeBot()?.model?.thinking ?? '';
	menu.textContent = '';
	const heading = (text: string): HTMLElement => el('div', 'bv-menu-label', text);
	menu.appendChild(heading('Model'));
	for (const entry of models) {
		const item = el('button', 'bv-menu-item');
		item.type = 'button';
		item.setAttribute('role', 'menuitemradio');
		const active = Boolean(current && current.provider === entry.provider && current.id === entry.model);
		item.classList.toggle('active', active);
		item.setAttribute('aria-checked', active ? 'true' : 'false');
		item.innerHTML =
			`<span class="bv-menu-text"><b>${escapeHtml(entry.provider)}/${escapeHtml(entry.model)}</b>${entry.context ? `<span>${escapeHtml(entry.context)} context</span>` : ''}</span>`;
		item.onclick = (event) => {
			event.stopPropagation();
			toggleModelMenu(false);
			if (!active) void switchModel(entry.provider, entry.model);
		};
		menu.appendChild(item);
	}
	// The model decides what runs; the thinking level decides how hard it thinks.
	menu.appendChild(heading('Thinking'));
	for (const level of THINKING_LEVELS) {
		const item = el('button', 'bv-menu-item');
		item.type = 'button';
		item.setAttribute('role', 'menuitemradio');
		const active = currentThinking === level;
		item.classList.toggle('active', active);
		item.setAttribute('aria-checked', active ? 'true' : 'false');
		item.innerHTML = `<span class="bv-menu-text"><b>${level}</b></span>`;
		item.onclick = (event) => {
			event.stopPropagation();
			toggleModelMenu(false);
			if (!active) void switchThinking(level);
		};
		menu.appendChild(item);
	}
	menu.hidden = false;
	badge?.setAttribute('aria-expanded', 'true');
}

/** Pi applies the level to the running process; the hub stores it for the next resume. */
async function switchThinking(level: string): Promise<void> {
	const id = state.activeId;
	if (!id) return;
	setComposerError(null);
	try {
		await api(`/api/bots/${id}/thinking`, { method: 'POST', body: JSON.stringify({ level }) });
		const bot = activeBot();
		if (bot) bot.model = { ...(bot.model || {}), thinking: level };
		renderTelemetry();
		pushItem({ kind: 'notice', level: 'info', text: `Thinking: ${level}` });
	} catch (error) {
		setComposerError(error instanceof Error ? error.message : String(error));
	}
}

/** Pi applies set_model to the running process; the hub also stores it for the next resume. */
async function switchModel(provider: string, modelId: string): Promise<void> {
	const id = state.activeId;
	if (!id) return;
	setComposerError(null);
	try {
		await api(`/api/bots/${id}/model`, { method: 'POST', body: JSON.stringify({ provider, modelId }) });
		const current = state.telemetry.get(id) ?? {};
		current.model = { provider, id: modelId };
		state.telemetry.set(id, current);
		const bot = activeBot();
		// Switching the model keeps the reasoning budget the user picked.
		if (bot) bot.model = { ...(bot.model || {}), provider, id: modelId };
		renderTelemetry();
		pushItem({ kind: 'notice', level: 'info', text: `Model: ${provider}/${modelId}` });
	} catch (error) {
		setComposerError(error instanceof Error ? error.message : String(error));
	}
}

function renderTelemetry(): void {
	const bar = document.getElementById('bv-telemetry');
	if (!bar) return;
	const entry = state.activeId ? state.telemetry.get(state.activeId) : undefined;
	const tps = bar.querySelector('.bv-tele-tps') as HTMLElement | null;
	const meta = bar.querySelector('.bv-tele-meta') as HTMLElement | null;
	const modelEl = bar.querySelector('.bv-tele-model') as HTMLElement | null;
	const ctx = bar.querySelector('.bv-tele-ctx') as HTMLElement | null;
	if (!tps || !meta || !modelEl || !ctx) return;

	const live = entry?.live;
	const turn = entry?.turn;
	let hasContent = false;
	tps.className = 'bv-tele-tps';
	meta.textContent = '';
	if (live && typeof live.tps === 'number') {
		hasContent = true;
		tps.classList.toggle('stale', live.stale);
		tps.innerHTML = `<span class="bv-tele-dot"></span>${live.tps.toFixed(1)} tok/s${live.stale ? ' · waiting' : ''}`;
	} else if (turn) {
		hasContent = true;
		tps.classList.add('done');
		tps.textContent = typeof turn.tps === 'number' ? `avg ${turn.tps.toFixed(1)} tok/s` : '';
	}

	const used = entry?.contextUsed ?? 0;
	const windowLabel = contextWindowLabel();
	if (used > 0) {
		hasContent = true;
		// Just the numbers: "705k / 1M" reads as context usage next to the rate.
		ctx.textContent = `${formatTokens(used)}${windowLabel ? ` / ${windowLabel}` : ''}`;
		const window = parseWindowTokens(windowLabel);
		const ratio = window > 0 ? used / window : 0;
		// A nearly full window is what turns into a silent hang; colour it, but never
		// block sending.
		ctx.classList.toggle('danger', ratio >= 0.95);
		ctx.classList.toggle('warn', ratio >= 0.85 && ratio < 0.95);
		ctx.title =
			ratio >= 0.85
				? `Context ${formatTokens(used)} of ${windowLabel} — consider compacting or starting a new bot (click to compact)`
				: `Context: ${used.toLocaleString()} tokens${windowLabel ? ` of ${windowLabel}` : ''} (click to compact)`;
		ctx.setAttribute('aria-label', ctx.title);
		ctx.hidden = false;
	} else {
		ctx.classList.remove('warn', 'danger');
		ctx.hidden = true;
	}
	const hint = bar.querySelector('.bv-tele-hint') as HTMLElement | null;
	if (hint) {
		const live = activeBot()?.status;
		const running = live === 'running' || live === 'starting';
		hint.hidden = !running;
		if (running) hasContent = true;
	}
	// The badge doubles as the picker, so it needs a model to show.
	const model = activeModel();
	if (model) {
		hasContent = true;
		modelEl.hidden = false;
		const thinking = activeBot()?.model?.thinking;
		// "deepseek-flash · high": what runs and how hard it thinks, in one glance.
		modelEl.textContent = thinking ? `${model.id} · ${thinking}` : model.id;
		const label = `${model.provider}/${model.id}${thinking ? ` · thinking ${thinking}` : ''} · click to switch model`;
		modelEl.title = label;
		modelEl.setAttribute('aria-label', label);
	} else {
		modelEl.hidden = true;
		modelEl.textContent = '';
	}
	bar.hidden = !hasContent;
}

/** Sub-bots this bot spawned: shown above the transcript, tap to open one. */
function renderChildren(): void {
	const strip = document.getElementById('bv-children');
	if (!strip) return;
	const parentId = state.activeId;
	const kids = parentId ? state.bots.filter((bot) => bot.parentBotId === parentId) : [];
	strip.textContent = '';
	strip.hidden = kids.length === 0;
	if (kids.length === 0) return;
	// The strip is a single line, so the bots that matter have to come first: the
	// ones still working, then the recently touched ones. Sorted on a copy - the
	// sidebar renders state.bots in its own order.
	const active = (status: string): boolean => ['running', 'waiting_approval', 'waiting_input', 'starting', 'queued'].includes(status);
	const touchedAt = (bot: Bot): number => {
		const parsed = bot.updatedAt ? Date.parse(bot.updatedAt) : NaN;
		return Number.isFinite(parsed) ? parsed : 0;
	};
	const ordered = [...kids].sort(
		(a, b) => Number(!active(a.status)) - Number(!active(b.status)) || touchedAt(b) - touchedAt(a),
	);
	const running = kids.filter((bot) => active(bot.status)).length;
	const needsByBot = new Map<string, number>();
	for (const approval of state.approvals) needsByBot.set(approval.botId, (needsByBot.get(approval.botId) ?? 0) + 1);
	const needs = kids.reduce((sum, kid) => sum + (needsByBot.get(kid.id) ?? 0), 0);
	const label = el('span', 'bv-children-label', running > 0 ? `Sub-bots · ${running} active / ${kids.length}` : `Sub-bots · ${kids.length}`);
	strip.appendChild(label);
	if (needs > 0) {
		// A child blocked on approval must be reachable without hunting the inbox.
		const needsButton = el('button', 'bv-children-needs', `${needs} needs you`);
		needsButton.type = 'button';
		needsButton.onclick = () => void openInbox();
		strip.appendChild(needsButton);
	}
	for (const kid of ordered) {
		const row = el('button', 'bv-child');
		row.type = 'button';
		row.title = `${kid.title} · ${kid.status} · depth ${kid.depth}`;
		const kidNeeds = needsByBot.get(kid.id) ?? 0;
		row.className = `bv-child${kidNeeds > 0 ? ' needs' : ''}`;
		// The CSS breathes the dot of a working sub-bot, so it needs the status here.
		row.dataset.status = kid.status;
		row.title = `${kid.title} · ${kid.status}${kidNeeds > 0 ? ` · ${kidNeeds} waiting for approval` : ''}`;
		row.innerHTML = `<span class="bv-child-dot" style="background:${botStatusColor(kid.status)}"></span><span class="bv-child-name">${escapeHtml(kid.title)}</span>`;
		row.onclick = () => void openBot(kid.id);
		strip.appendChild(row);
	}
}

/**
 * The inbox lives in the overflow menu now, so the count rides in its label:
 * "Needs you (3)". Zero keeps the plain label.
 */
function syncNeedsYou(pending: number): void {
	const item = document.getElementById('bv-needs-you');
	if (!item) return;
	const label = item.querySelector('.bv-menu-text b');
	if (label) label.textContent = pending > 0 ? `Needs you (${pending})` : 'Needs you';
	const hint = pending > 0 ? `${pending} request${pending === 1 ? '' : 's'} waiting for you` : 'Nothing waiting for you';
	item.title = hint;
	item.setAttribute('aria-label', pending > 0 ? `Needs you (${pending})` : 'Needs you');
}

function wireSettingsEntries(): void {
	const templates = document.getElementById('set-bot-templates');
	const create = document.getElementById('set-bot-new');
	const inbox = document.getElementById('set-bot-inbox');
	const closeSettings = () => {
		document.getElementById('settings-popover')?.classList.remove('open');
		document.getElementById('settings-backdrop')?.classList.remove('open');
	};
	templates?.addEventListener('click', () => {
		closeSettings();
		void openTemplates();
	});
	create?.addEventListener('click', () => {
		closeSettings();
		void openNewBot();
	});
	inbox?.addEventListener('click', () => {
		closeSettings();
		void openInbox();
	});
}

// ── main view ──────────────────────────────────────────────────────────────
function buildView(): void {
	const view = el('div', 'bots-view');
	view.id = 'bots-view';
	view.hidden = true;
	const head = el('div', 'bots-view-head');
	const titleWrap = el('div', 'bv-title');
	const dot = el('span', 'bots-dot');
	dot.id = 'bv-dot';
	const title = el('span', 'bv-title-text');
	title.id = 'bv-title';
	// The current task rides next to the title (the title itself is the role name).
	const task = el('span', 'bv-task');
	task.id = 'bv-task';
	task.hidden = true;
	const status = el('span', 'bv-status');
	status.id = 'bv-status';
	// Bound once: a child bot's state pill is the way back to its parent.
	status.onclick = () => {
		const parentId = activeBot()?.parentBotId;
		if (parentId) void openBot(parentId);
	};
	status.onkeydown = (event) => {
		const parentId = activeBot()?.parentBotId;
		if (!parentId) return;
		if (event.key !== 'Enter' && event.key !== ' ') return;
		event.preventDefault();
		void openBot(parentId);
	};
	titleWrap.append(dot, title, task, status);
	const actions = el('div', 'bv-actions');
	const modeWrap = el('div', 'bv-mode');
	const modeBtn = el('button', 'bv-mode-btn');
	modeBtn.id = 'bv-mode-btn';
	modeBtn.type = 'button';
	modeBtn.setAttribute('aria-haspopup', 'menu');
	modeBtn.setAttribute('aria-expanded', 'false');
	setModeButton(modeBtn, 'supervised');
	const modeMenu = el('div', 'bv-menu bv-mode-menu');
	modeMenu.id = 'bv-mode-menu';
	modeMenu.setAttribute('role', 'menu');
	modeMenu.hidden = true;
	for (const [value, short, desc] of [
		['supervised', '默认', '只读工具（read/grep/find/ls）直接放行；bash、edit、write、扩展/MCP 工具会问你'],
		['parent-supervised', '监管', '其余工具交给上级 bot 决定（带理由）；你仍然能看到并回答，先答先得；没有上级时回落到默认'],
		['full-access', '全放行', '所有工具直接执行，不再询问。注意这不是沙箱'],
	] as const) {
		const item = el('button', 'bv-menu-item');
		item.dataset.mode = value;
		item.setAttribute('role', 'menuitemradio');
		item.innerHTML =
			`<span class="bv-menu-icon">${icon(MODE_ICON[value], 'width="15" height="15"')}</span>` +
			`<span class="bv-menu-text"><b>${short}</b><span>${desc}</span></span>` +
			`<span class="bv-menu-check">${icon('check', 'width="13" height="13"')}</span>`;
		item.onclick = () => {
			setModeMenuOpen(false);
			void setApprovalMode(value);
		};
		modeMenu.appendChild(item);
	}
	const setModeMenuOpen = (open: boolean): void => {
		if (open) setMoreMenuOpen(false);
		modeMenu.hidden = !open;
		modeBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
	};
	modeBtn.onclick = (event) => {
		event.stopPropagation();
		setModeMenuOpen(modeMenu.hidden);
	};
	// The menus are siblings of the transcript and the composer, not children of the
	// action row: on iOS a `-webkit-overflow-scrolling` ancestor makes a fixed child
	// paint under later siblings, which let the composer show through the sheet.
	modeWrap.append(modeBtn);

	const resumeBtn = el('button', 'btn bv-resume', 'Resume');
	resumeBtn.id = 'bv-resume';
	resumeBtn.type = 'button';
	resumeBtn.title = 'Continue this bot from its session';
	resumeBtn.onclick = () => {
		if (!state.activeId) return;
		resumeBtn.disabled = true;
		void api(`/api/bots/${state.activeId}/resume`, { method: 'POST' })
			.then(() => refresh(true))
			.finally(() => {
				resumeBtn.disabled = false;
			});
	};
	resumeBtn.hidden = true;

	// One overflow sheet holds everything occasional or destructive, so the bar stays
	// a single row on a phone and nothing hides behind a sideways scroll.
	const moreBtn = el('button', 'bv-icon-btn');
	moreBtn.id = 'bv-more-btn';
	moreBtn.type = 'button';
	moreBtn.title = 'More actions';
	moreBtn.setAttribute('aria-label', 'More actions');
	moreBtn.setAttribute('aria-haspopup', 'menu');
	moreBtn.setAttribute('aria-expanded', 'false');
	moreBtn.innerHTML = icon('dots', 'width="16" height="16"');
	const moreMenu = el('div', 'bv-menu');
	moreMenu.id = 'bv-more-menu';
	moreMenu.setAttribute('role', 'menu');
	moreMenu.hidden = true;

	const menuItem = (cls: string, iconName: IconName, label: string, onClick: () => void): HTMLButtonElement => {
		const item = el('button', `bv-menu-item${cls ? ` ${cls}` : ''}`);
		item.type = 'button';
		item.setAttribute('role', 'menuitem');
		item.innerHTML = `<span class="bv-menu-icon">${icon(iconName, 'width="15" height="15"')}</span><span class="bv-menu-text"><b>${label}</b></span>`;
		item.onclick = () => {
			setMoreMenuOpen(false);
			onClick();
		};
		return item;
	};

	const allowAll = menuItem('', 'check', 'Allow all', () => {
		if (!state.activeId) return;
		const pending = state.approvals.filter((a) => a.botId === state.activeId);
		void Promise.all(
			pending.map((a) =>
				api(`/api/bots/${a.botId}/approve`, {
					method: 'POST',
					body: JSON.stringify({ requestId: a.id, allow: true }),
				}),
			),
		).finally(() => void refresh(true));
	});
	allowAll.id = 'bv-allow-all';
	allowAll.title = 'Approve every pending request for this bot';
	const resume = menuItem('', 'refresh', 'Resume bot', () =>
		withActive((id) => api(`/api/bots/${id}/resume`, { method: 'POST' }).then(() => refresh(true))),
	);
	// Aborting is the only way to stop work (there is no "stop" any more): it interrupts
	// the current turn and leaves the bot alive, so this one asks first only because it
	// cascades to the sub-bots - their running turns are interrupted too.
	const stop = menuItem('', 'stop', 'Abort bot + sub-bots', () => {
		const id = state.activeId;
		if (!id) return;
		const kids = state.bots.filter((bot) => bot.parentBotId === id).length;
		const question =
			kids > 0
				? `Abort this bot and ${kids} sub-bot${kids === 1 ? '' : 's'}? Running turns in all of them are interrupted (sessions and history stay).`
				: 'Abort this bot? The running turn is interrupted (session and history stay).';
		if (!confirm(question)) return;
		void api(`/api/bots/${id}/abort`, { method: 'POST', body: JSON.stringify({ cascade: true }) })
			.then(() => {
				pushItem({
					kind: 'notice',
					level: 'warn',
					text: kids > 0 ? `Aborted bot and ${kids} sub-bot${kids === 1 ? '' : 's'}` : 'Bot aborted',
				});
				return refresh(true);
			})
			.catch((error) => setComposerError(error instanceof Error ? error.message : String(error)));
	});
	stop.title = 'Abort this bot and every bot it spawned (sessions are kept)';
	stop.setAttribute('aria-label', stop.title);
	// …and the gentler one sits above it: this turn only, in the chat header.
	const stopRun = menuItem('', 'stop', 'Abort run (this turn only)', () => void abortRun());
	stopRun.title = 'Abort the current run; the bot and its session stay alive';
	stopRun.setAttribute('aria-label', stopRun.title);
	// Rescue: the bot is dead or will not start, so build a replacement from its own
	// configuration and keep the old conversation as files it can read on demand.
	const rescue = menuItem('', 'refresh', 'Rescue this bot', () => {
		const id = state.activeId;
		if (!id) return;
		const kids = state.bots.filter((bot) => bot.parentBotId === id).length;
		const question = [
			'Rescue this bot?',
			'• A new bot is created with the same template, project, model and overrides.',
			'• The old transcript is saved as readable files it can read on demand.',
			...(kids > 0 ? [`• Its ${kids} sub-bot${kids === 1 ? '' : 's'} will be re-parented to the new bot.`] : []),
			'• This bot is then deleted (the transcript stays in the rescue folder).',
		].join('\n');
		if (!confirm(question)) return;
		void api<{ newBotId?: string; rescueDir?: string }>(`/api/bots/${id}/rescue`, { method: 'POST' })
			.then(async (res) => {
				const newBotId = res?.newBotId;
				await refresh(true);
				if (!newBotId) return;
				await openBot(newBotId);
				// The folder is the interesting part: it is what the new bot reads.
				pushItem({
					kind: 'notice',
					level: 'info',
					text: `Rescued as "${activeBot()?.title ?? newBotId}" — the old transcript is in ${res?.rescueDir ?? 'the rescue folder'}`,
				});
			})
			.catch((error) => setComposerError(error instanceof Error ? error.message : String(error)));
	});
	rescue.title = 'Clone this bot and let it read the old conversation from files';
	rescue.id = 'bv-bot-rescue';
	const del = menuItem('danger', 'delete', 'Delete bot', () => {
		if (!state.activeId) return;
		if (!confirm('Delete this bot and its session?')) return;
		void api(`/api/bots/${state.activeId}`, { method: 'DELETE' }).then(() => {
			closeBot();
			void refresh(true);
		});
	});
	const botSettings = menuItem('', 'settings', 'Bot settings', () => void openBotSettings());
	botSettings.id = 'bv-bot-settings';
	botSettings.title = 'Skills, extensions, packages, prompt and tools for this bot';
	const needsYou = menuItem('', 'inbox', 'Needs you', () => void openInbox());
	needsYou.id = 'bv-needs-you';
	needsYou.title = 'Requests from any bot that are waiting for you';
	// First entry: occasional but important, and it no longer earns header space.
	moreMenu.append(needsYou, botSettings, allowAll, resume, stopRun, stop, el('div', 'bv-menu-sep'), rescue, del);

	const setMoreMenuOpen = (open: boolean): void => {
		if (open) setModeMenuOpen(false);
		if (open) syncNeedsYou(state.approvals.length);
		moreMenu.hidden = !open;
		moreBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
	};
	moreBtn.onclick = (event) => {
		event.stopPropagation();
		setMoreMenuOpen(moreMenu.hidden);
	};
	document.addEventListener('click', (event) => {
		const target = event.target as Node | null;
		if (!target) return;
		if (!modeWrap.contains(target) && !modeMenu.contains(target)) setModeMenuOpen(false);
		if (!moreBtn.contains(target) && !moreMenu.contains(target)) setMoreMenuOpen(false);
	});

	// No close button: the brand in the app header already returns to the session
	// list (and picking a session, or opening a file, leaves the chat view).
	actions.append(modeWrap, resumeBtn, moreBtn);
	head.append(titleWrap, actions);

	const children = el('div', 'bv-children');
	children.id = 'bv-children';
	children.hidden = true;

	const messages = el('div', 'bots-messages');
	messages.id = 'bots-messages';
	const jump = el('button', 'bv-jump');
	jump.type = 'button';
	jump.id = 'bv-jump';
	jump.innerHTML = `${icon('chevron-down', 'width="14" height="14"')}<span>Latest</span>`;
	jump.title = 'Jump to the latest message';
	jump.hidden = true;
	jump.onclick = () => {
		stickToBottom = true;
		messages.scrollTop = messages.scrollHeight;
		lastFollowTop = messages.scrollTop;
		jump.hidden = true;
	};
	// Follow the tail unless the reader scrolled up: forcing the view back to the
	// bottom while a reply streams made the transcript impossible to read.
	const syncFollow = (): void => {
		stickToBottom = followAfterScroll({
			scrollTop: messages.scrollTop,
			lastFollowTop,
			scrollHeight: messages.scrollHeight,
			clientHeight: messages.clientHeight,
		});
		jump.hidden = stickToBottom;
		// Dragging back to the very beginning pulls in the next page of history, but
		// only after the reader actually scrolled up: a one-screen chat also sits at 0.
		if (userScrolledUp && messages.scrollTop < 40) loadEarlierPage();
	};
	messages.addEventListener('scroll', syncFollow, { passive: true });
	// A drag or a wheel is the reader taking over - but only an actual scroll away from
	// the tail says so. Turning follow off on the gesture itself (even a wheel down, or a
	// touch that never moved) is how a live transcript stopped updating: the new content
	// went below the fold and stayed there. The scroll event right behind the gesture
	// decides, using the anchor we set.
	messages.addEventListener(
		'touchmove',
		() => {
			userScrolledUp = true;
			jump.hidden = messages.scrollHeight - messages.clientHeight < 1;
		},
		{ passive: true },
	);
	messages.addEventListener(
		'wheel',
		(event) => {
			if (event.deltaY < 0) userScrolledUp = true;
		},
		{ passive: true },
	);
	// Keyboard readers count as scrolling up too (PageUp / ArrowUp / Home).
	messages.addEventListener('keydown', (event) => {
		if (event.key === 'PageUp' || event.key === 'ArrowUp' || event.key === 'Home') userScrolledUp = true;
	});

	const composerWrap = el('div', 'bots-composer-wrap');
	const connBar = el('div', 'bv-conn-bar');
	connBar.id = 'bv-conn-bar';
	connBar.hidden = true;
	const queueBar = el('div', 'bv-queue');
	queueBar.id = 'bv-queue';
	queueBar.hidden = true;
	const queueText = el('span', 'bv-queue-text');
	const queueClear = el('button', 'bv-queue-clear', 'Clear');
	queueClear.type = 'button';
	queueClear.title = 'Drop the queued messages';
	queueClear.onclick = () => {
		if (!state.activeId) return;
		void api(`/api/bots/${state.activeId}/queue/clear`, { method: 'POST' }).then(
			() => refreshQueue(),
			(error) => setComposerError(error instanceof Error ? error.message : String(error)),
		);
	};
	// "Now": stop the current turn and let the queued messages run right away.
	const queueNow = el('button', 'bv-queue-clear bv-queue-now', 'Now');
	queueNow.type = 'button';
	queueNow.title = 'Stop this turn and send the queued messages now';
	queueNow.onclick = () => void sendQueuedNow(queueNow);
	queueBar.append(queueText, queueNow, queueClear);

	// Approvals are the one thing that blocks a bot completely, so they get a strip
	// of their own instead of only living in the overflow menu.
	const approvalsBar = el('div', 'bv-approvals-bar');
	approvalsBar.id = 'bv-approvals-bar';
	approvalsBar.hidden = true;
	const approvalsButton = el('button', 'bv-approvals-open');
	approvalsButton.type = 'button';
	approvalsButton.onclick = () => void openInbox();
	approvalsBar.appendChild(approvalsButton);

	const attachStrip = el('div', 'bv-attach-strip');
	attachStrip.id = 'bv-attach-strip';
	attachStrip.hidden = true;

	const composerError = el('div', 'bv-composer-error');
	composerError.id = 'bv-composer-error';
	composerError.hidden = true;

	const suggestions = el('div', 'bv-suggest');
	suggestions.id = 'bv-suggest';
	suggestions.hidden = true;

	const composer = el('div', 'bots-composer');
	const attachBtn = el('button', 'bv-attach-btn');
	attachBtn.type = 'button';
	attachBtn.id = 'bv-attach';
	attachBtn.title = 'Attach an image';
	attachBtn.setAttribute('aria-label', 'Attach an image');
	attachBtn.innerHTML = icon('attach', 'width="18" height="18"');
	const filePicker = el('input');
	filePicker.type = 'file';
	filePicker.accept = 'image/*';
	filePicker.multiple = true;
	filePicker.hidden = true;
	attachBtn.onclick = () => filePicker.click();
	filePicker.onchange = () => {
		for (const file of Array.from(filePicker.files ?? [])) void addAttachment(file);
		filePicker.value = '';
	};

	const input = el('textarea');
	input.id = 'bots-input';
	input.rows = 1;
	// Short enough to fit a phone-width field: the long "Enter to send" hint was
	// clipped mid-word in the mobile layout.
	input.placeholder = 'Message the bot…';
	input.spellcheck = false;
	// A phone keyboard's return key inserts a newline here, so a half-written
	// message is never submitted by accident; the send button is the way out.
	const touchKeyboard = window.matchMedia('(pointer: coarse)').matches;
	if (!touchKeyboard) input.enterKeyHint = 'send';
	input.onkeydown = (event) => {
		if (suggestionKeydown(event)) return;
		if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
		if (touchKeyboard || event.keyCode === 229) return;
		event.preventDefault();
		void sendInput();
	};
	input.oninput = () => {
		setComposerError(null);
		autoGrow(input);
		refreshSuggestions();
		if (state.activeId) scheduleDraftSave(state.activeId, input.value);
	};
	input.onclick = () => refreshSuggestions();
	input.addEventListener('paste', (event) => {
		const files = Array.from(event.clipboardData?.files ?? []).filter((file) => file.type.startsWith('image/'));
		if (files.length === 0) return;
		event.preventDefault();
		for (const file of files) void addAttachment(file);
	});
	const send = el('button', 'btn primary');
	send.id = 'bv-send';
	send.title = 'Send';
	send.setAttribute('aria-label', 'Send');
	send.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg>';
	send.onclick = () => void sendInput();
	composer.append(attachBtn, input, send);

	// Fills the strip under the field: live throughput while streaming, the turn's
	// average once it settles, plus the context footprint.
	const telemetryBar = el('div', 'bots-telemetry');
	telemetryBar.id = 'bv-telemetry';
	telemetryBar.hidden = true;
	// The model badge sits first and opens the picker: one click from a reply to
	// another model, without a restart.
	const telemetryModel = el('span', 'bv-tele-model');
	telemetryModel.setAttribute('role', 'button');
	telemetryModel.tabIndex = 0;
	telemetryModel.setAttribute('aria-haspopup', 'menu');
	telemetryModel.setAttribute('aria-expanded', 'false');
	telemetryModel.hidden = true;
	telemetryModel.onclick = (event) => {
		event.stopPropagation();
		toggleModelMenu();
	};
	telemetryModel.onkeydown = (event) => {
		if (event.key !== 'Enter' && event.key !== ' ') return;
		event.preventDefault();
		toggleModelMenu();
	};
	const ctxPop = el('div', 'bv-menu bv-ctx-pop');
	ctxPop.id = 'bv-ctx-pop';
	ctxPop.setAttribute('role', 'menu');
	ctxPop.hidden = true;
	const modelMenu = el('div', 'bv-menu bv-model-menu');
	modelMenu.id = 'bv-model-menu';
	modelMenu.setAttribute('role', 'menu');
	modelMenu.hidden = true;
	const telemetryTps = el('span', 'bv-tele-tps');
	const telemetryMeta = el('span', 'bv-tele-meta');
	const telemetryCtx = el('span', 'bv-tele-ctx bv-tele-ctx-action');
	telemetryCtx.setAttribute('role', 'button');
	telemetryCtx.tabIndex = 0;
	telemetryCtx.setAttribute('aria-haspopup', 'menu');
	telemetryCtx.setAttribute('aria-expanded', 'false');
	telemetryCtx.onclick = (event) => {
		event.stopPropagation();
		toggleCtxPopover();
	};
	telemetryCtx.onkeydown = (event) => {
		if (event.key !== 'Enter' && event.key !== ' ') return;
		event.preventDefault();
		toggleCtxPopover();
	};
	// "Esc to stop" lives in the strip so a phone user learns the shortcut too.
	const telemetryHint = el('span', 'bv-tele-hint', 'Esc to stop');
	telemetryHint.hidden = true;
	telemetryBar.append(telemetryModel, telemetryTps, telemetryMeta, telemetryHint, telemetryCtx);
	// The field is the whole row: tapping the padding next to it focuses the
	// textarea too, instead of doing nothing.
	composer.addEventListener('click', (event) => {
		const target = event.target as HTMLElement | null;
		if (target?.closest('button')) closeSuggestions();
		if (target?.closest('button')) return;
		if (document.activeElement !== input) input.focus();
	});
	// Dropping an image anywhere on the composer attaches it.
	composerWrap.addEventListener('dragover', (event) => {
		if (!event.dataTransfer) return;
		event.preventDefault();
		composerWrap.classList.add('drop-target');
	});
	composerWrap.addEventListener('dragleave', () => composerWrap.classList.remove('drop-target'));
	composerWrap.addEventListener('drop', (event) => {
		event.preventDefault();
		composerWrap.classList.remove('drop-target');
		const files = Array.from(event.dataTransfer?.files ?? []).filter((file) => file.type.startsWith('image/'));
		for (const file of files) void addAttachment(file);
	});

	composerWrap.append(connBar, queueBar, approvalsBar, attachStrip, suggestions, composerError, filePicker, composer, telemetryBar, modelMenu, ctxPop);
	// Tapping anywhere else dismisses the model picker, like the header menus.
	document.addEventListener('click', (event) => {
		const target = event.target as Node | null;
		if (!target) return;
		if (!modelMenu.hidden && !modelMenu.contains(target) && !telemetryModel.contains(target)) toggleModelMenu(false);
		if (!ctxPop.hidden && !ctxPop.contains(target) && !telemetryCtx.contains(target)) closeCtxPopover();
	});
	// Leaving the chat should not leave the popover open behind it.
	document.addEventListener('keydown', (event) => {
		if (event.key === 'Escape' && !ctxPop.hidden) {
			event.stopPropagation();
			closeCtxPopover();
		}
	});

	view.append(head, children, messages, jump, composerWrap, modeMenu, moreMenu);
	document.querySelector('.main-area')?.appendChild(view);

	document.getElementById('bots-modal') || buildModal();
}

function setComposerError(message: string | null): void {
	const error = document.getElementById('bv-composer-error');
	if (!error) return;
	error.textContent = message ?? '';
	error.hidden = !message;
}

const SEND_ICON =
	'<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg>';
const STOP_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2" /></svg>';

/** A live run has no "send" to offer: the button stops it instead (phones have no Esc). */
function syncSendButton(): void {
	const button = document.getElementById('bv-send') as HTMLButtonElement | null;
	if (!button) return;
	const status = activeBot()?.status;
	const running = status === 'running' || status === 'starting';
	button.classList.toggle('bv-send-stop', running);
	button.innerHTML = running ? STOP_ICON : SEND_ICON;
	button.title = running ? 'Abort run (Esc)' : 'Send';
	button.setAttribute('aria-label', running ? 'Abort run (Esc)' : 'Send');
	button.onclick = () => {
		if (running) void abortRun();
		else void sendInput();
	};
	if (!running) button.removeAttribute('aria-busy');
}

function setSending(value: boolean): void {
	const button = document.getElementById('bv-send') as HTMLButtonElement | null;
	if (!button) return;
	button.disabled = value;
	if (value) {
		button.setAttribute('aria-busy', 'true');
		// Something has to move while the hub acknowledges: a spinner, not just opacity.
		button.classList.add('bv-sending');
		button.innerHTML = icon('spinner', 'width="16" height="16"');
		button.title = 'Sending…';
		button.setAttribute('aria-label', 'Sending…');
	} else {
		button.removeAttribute('aria-busy');
		button.classList.remove('bv-sending');
		syncSendButton();
	}
}

/** Images waiting to be sent with the next message. */
const attachments: {
	data: string;
	mimeType: string;
	name: string;
	preview: string;
	/** Set while the image is being resized; the chip shows a placeholder. */
	pending?: boolean;
	/** Tooltip: "1024×768 · 180KB" once the size is known. */
	label?: string;
}[] = [];
const MAX_ATTACHMENTS = 4;
const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024;

function autoGrow(input: HTMLTextAreaElement): void {
	input.style.height = 'auto';
	const max = window.matchMedia('(max-width: 640px)').matches ? 132 : 160;
	input.style.height = `${Math.min(max, input.scrollHeight)}px`;
}

function renderAttachments(): void {
	const strip = document.getElementById('bv-attach-strip');
	if (!strip) return;
	strip.textContent = '';
	strip.hidden = attachments.length === 0;
	attachments.forEach((attachment, index) => {
		const chip = el('span', 'bv-attach-chip');
		const image = el('img');
		if (attachment.pending) {
			// Resizing takes a moment on a big photo: hold the place (order in the strip
			// must not depend on which image finished first) and say what is happening.
			chip.classList.add('bv-attach-pending');
			const note = el('span', 'bv-attach-note', 'Compressing…');
			const remove = el('button', 'bv-attach-remove', '×');
			remove.type = 'button';
			remove.title = `Remove ${attachment.name}`;
			remove.setAttribute('aria-label', `Remove ${attachment.name}`);
			remove.onclick = () => {
				attachments.splice(index, 1);
				renderAttachments();
			};
			chip.append(note, remove);
			strip.appendChild(chip);
			return;
		}
		image.src = attachment.preview;
		image.alt = attachment.name;
		if (attachment.label) image.title = attachment.label;
		const remove = el('button', 'bv-attach-remove', '×');
		remove.type = 'button';
		remove.title = `Remove ${attachment.name}`;
		remove.setAttribute('aria-label', `Remove ${attachment.name}`);
		remove.onclick = () => {
			attachments.splice(index, 1);
			renderAttachments();
		};
		chip.append(image, remove);
		strip.appendChild(chip);
	});
}

function readAsDataUrl(blob: Blob): Promise<string> {
	return new Promise<string>((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result ?? ''));
		reader.onerror = () => reject(new Error('could not read the image'));
		reader.readAsDataURL(blob);
	});
}

/**
 * Resize + re-encode so the upload fits through the proxy.
 *
 * A phone photo goes up as several megabytes of base64 and comes back 413. The image is
 * drawn onto a canvas and encoded as JPEG, stepping down (1568px/0.82, then 1280/0.72,
 * 1024/0.6, 800/0.5) until the dataURL fits the budget. An image already small enough
 * is returned untouched - re-encoding a screenshot would only lose transparency and
 * sharpness. Returns the original on any failure: a too-big picture is better than a
 * dropped one, and the server's limit still refuses it with a readable message.
 */
async function compressImage(
	file: File,
	original: string,
): Promise<{ dataUrl: string; mimeType: string; width: number; height: number; label: string }> {
	const fallback = { dataUrl: original, mimeType: file.type, width: 0, height: 0, label: imageSizeLabel(0, 0, dataUrlBytes(original)) };
	try {
		const bitmap = await createImageBitmap(file);
		const width = bitmap.width;
		const height = bitmap.height;
		const keep = { dataUrl: original, mimeType: file.type, width, height, label: imageSizeLabel(width, height, dataUrlBytes(original)) };
		if (!shouldReencode({ width, height, dataUrlChars: original.length })) {
			bitmap.close?.();
			return keep;
		}
		let best: { dataUrl: string; mimeType: string; width: number; height: number; label: string } | null = null;
		for (let step = 0; step < IMAGE_STEPS.length; step++) {
			const { maxEdge, quality } = IMAGE_STEPS[step];
			const fit = fitWithin(width, height, maxEdge);
			const canvas = document.createElement('canvas');
			canvas.width = fit.width;
			canvas.height = fit.height;
			const ctx = canvas.getContext('2d');
			if (!ctx) break;
			// JPEG has no alpha: a transparent PNG would come out black. White is what a
			// reader expects behind a cut-out, and it matches the page background.
			ctx.fillStyle = '#ffffff';
			ctx.fillRect(0, 0, fit.width, fit.height);
			ctx.drawImage(bitmap, 0, 0, fit.width, fit.height);
			const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
			if (!blob) continue;
			const dataUrl = await readAsDataUrl(blob);
			best = {
				dataUrl,
				mimeType: 'image/jpeg',
				width: fit.width,
				height: fit.height,
				label: imageSizeLabel(fit.width, fit.height, blob.size),
			};
			if (!needsAnotherStep(dataUrl.length, step)) break;
		}
		bitmap.close?.();
		if (!best) return keep;
		// Re-encoding that made the file larger is not an improvement.
		if (best.dataUrl.length >= original.length && original.length <= 1_200_000) return keep;
		return best;
	} catch {
		return fallback;
	}
}

async function addAttachment(file: File): Promise<void> {
	if (!file.type.startsWith('image/')) {
		setComposerError('Only image attachments are supported.');
		return;
	}
	if (attachments.length >= MAX_ATTACHMENTS) {
		setComposerError(`At most ${MAX_ATTACHMENTS} images per message.`);
		return;
	}
	if (file.size > MAX_ATTACHMENT_BYTES) {
		setComposerError('Images must be smaller than 4 MB.');
		return;
	}
	// Hold the slot now: the images must keep the order they were picked in, whatever
	// order the resizing finishes in.
	const slot: (typeof attachments)[number] = {
		data: '',
		mimeType: file.type,
		name: file.name || 'image',
		preview: '',
		pending: true,
	};
	attachments.push(slot);
	setComposerError(null);
	renderAttachments();
	try {
		const original = await readAsDataUrl(file);
		const compressed = await compressImage(file, original);
		const comma = compressed.dataUrl.indexOf(',');
		Object.assign(slot, {
			data: compressed.dataUrl.slice(comma + 1),
			mimeType: compressed.mimeType,
			preview: compressed.dataUrl,
			label: compressed.label,
			pending: false,
		});
	} catch (error) {
		// Never drop the attachment because compressing failed: fall back to the original
		// (the send itself reports a readable error if the server still refuses it).
		try {
			const original = await readAsDataUrl(file);
			Object.assign(slot, {
				data: original.slice(original.indexOf(',') + 1),
				preview: original,
				label: imageSizeLabel(0, 0, dataUrlBytes(original)),
				pending: false,
			});
		} catch {
			// Unreadable file: drop the placeholder and say so.
			const at = attachments.indexOf(slot);
			if (at >= 0) attachments.splice(at, 1);
			setComposerError(error instanceof Error ? error.message : String(error));
		}
	}
	renderAttachments();
}

function refreshQueue(): void {
	const bar = document.getElementById('bv-queue');
	if (!bar) return;
	const queue = state.activeId ? state.queues.get(state.activeId) : undefined;
	const steering = queue?.steering.length ?? 0;
	const followUp = queue?.followUp.length ?? 0;
	if (steering + followUp === 0) {
		bar.hidden = true;
		return;
	}
	const parts: string[] = [];
	if (steering) parts.push(`${steering} steering`);
	if (followUp) parts.push(`${followUp} follow-up`);
	bar.hidden = false;
	const label = bar.querySelector('.bv-queue-text');
	if (label) label.textContent = `Queued · ${parts.join(' · ')}`;
}

// ── composer suggestions (/ commands and @ files) ──────────────────────────
type Suggestion = { kind: 'prompt' | 'skill' | 'file'; label: string; detail: string; value: string };
let suggestionItems: Suggestion[] = [];
let suggestionIndex = 0;
let suggestionRange: { start: number; end: number } | null = null;
let fileEntries: { dir: string; entries: { name: string; type: string }[] } | null = null;

function closeSuggestions(): void {
	const panel = document.getElementById('bv-suggest');
	if (panel) panel.hidden = true;
	suggestionItems = [];
	suggestionRange = null;
}

function renderSuggestions(): void {
	const panel = document.getElementById('bv-suggest');
	if (!panel) return;
	panel.textContent = '';
	if (suggestionItems.length === 0) {
		panel.hidden = true;
		return;
	}
	panel.hidden = false;
	suggestionItems.forEach((item, index) => {
		const row = el('button', `bv-suggest-item${index === suggestionIndex ? ' active' : ''}`);
		row.type = 'button';
		row.innerHTML =
			`<span class="bv-suggest-kind">${item.kind === 'file' ? '@' : '/'}</span>` +
			`<span class="bv-suggest-label">${escapeHtml(item.label)}</span>` +
			`<span class="bv-suggest-detail">${escapeHtml(item.detail)}</span>`;
		row.onmousedown = (event) => event.preventDefault();
		row.onclick = () => acceptSuggestion(index);
		panel.appendChild(row);
	});
}

/**
 * Fetch the skills this bot has (its own overrides and, when it inherits them, the
 * project's .pi/skills and .claude/skills) and remember them for this bot. The library
 * list from the catalog is only half of the menu.
 */
async function loadBotSkills(id: string): Promise<void> {
	// An empty list is cached too: a bot with no extra skills must not be re-fetched on
	// every keystroke.
	state.botSkills.set(id, []);
	try {
		const res = await api<{ skills?: { name?: string; description?: string }[] }>(`/api/bots/${id}/skills`);
		const skills = (res?.skills ?? [])
			.map((skill) => ({
				name: String(skill?.name || '').trim(),
				...(skill?.description ? { description: String(skill.description) } : {}),
			}))
			.filter((skill) => skill.name);
		state.botSkills.set(id, skills);
	} catch {
		/* the library list still works; the menu just has fewer skills this time */
	}
	// If the menu is still open for this bot, redraw it with the merged list.
	if (state.activeId === id && !document.getElementById('bv-suggest')?.hidden) void refreshSuggestions();
}

async function refreshSuggestions(): Promise<void> {
	const input = document.getElementById('bots-input') as HTMLTextAreaElement | null;
	if (!input) return;
	const caret = input.selectionStart ?? input.value.length;
	const before = input.value.slice(0, caret);
	const match = /(^|\s)([/@])([^\s]*)$/.exec(before);
	if (!match) {
		closeSuggestions();
		return;
	}
	const trigger = match[2] as '/' | '@';
	const query = match[3];
	const start = caret - query.length - 1;
	suggestionRange = { start, end: caret };
	if (trigger === '/') {
		const catalog = state.catalog;
		const botId = state.activeId;
		const botSkills = botId ? state.botSkills.get(botId) : undefined;
		// First "/" for this bot: ask for its own skills (project .pi/.claude + its
		// overrides). Until the answer lands the library list is shown, then the same
		// keystroke re-runs with both.
		if (botId && botSkills === undefined) void loadBotSkills(botId);
		const prompts: Suggestion[] = (catalog?.prompts ?? []).map((prompt) => ({
			kind: 'prompt' as const,
			label: `/${prompt.name}`,
			detail: 'prompt template',
			value: `/${prompt.name} `,
		}));
		const skills: Suggestion[] = mergeSkillOptions(catalog?.skills ?? [], botSkills ?? []).map((skill) => ({
			kind: 'skill' as const,
			...skillSuggestion(skill),
		}));
		suggestionItems = [...prompts, ...skills]
			.filter((item) => item.label.toLowerCase().includes(query.toLowerCase()) || item.detail.toLowerCase().includes(query.toLowerCase()))
			.slice(0, 8);
		suggestionIndex = 0;
		renderSuggestions();
		return;
	}
	// '@' completes paths inside the bot's project directory.
	const bot = activeBot();
	if (!bot) {
		closeSuggestions();
		return;
	}
	const slash = query.lastIndexOf('/');
	const dir = slash >= 0 ? `${bot.projectPath}/${query.slice(0, slash)}` : bot.projectPath;
	const prefix = slash >= 0 ? query.slice(slash + 1) : query;
	try {
		const listing = await api<{ entries: { name: string; type: string }[] }>(`/api/fs/list?path=${encodeURIComponent(dir)}`);
		const entries = (listing.entries ?? []).filter((entry) => entry.name.toLowerCase().startsWith(prefix.toLowerCase())).slice(0, 8);
		suggestionItems = entries.map((entry) => {
			const base = slash >= 0 ? query.slice(0, slash + 1) : '';
			return {
				kind: 'file' as const,
				label: `@${base}${entry.name}${entry.type === 'dir' ? '/' : ''}`,
				detail: entry.type === 'dir' ? 'directory' : 'file',
				value: `@${base}${entry.name}${entry.type === 'dir' ? '/' : ' '}`,
			};
		});
		suggestionIndex = 0;
		renderSuggestions();
	} catch {
		closeSuggestions();
	}
}

function acceptSuggestion(index: number): void {
	const input = document.getElementById('bots-input') as HTMLTextAreaElement | null;
	const item = suggestionItems[index];
	if (!input || !item || !suggestionRange) return;
	const { start, end } = suggestionRange;
	input.value = `${input.value.slice(0, start)}${item.value}${input.value.slice(end)}`;
	const caret = start + item.value.length;
	closeSuggestions();
	input.focus();
	input.setSelectionRange(caret, caret);
	autoGrow(input);
}

/** Returns true when the key was consumed by the suggestion panel. */
function suggestionKeydown(event: KeyboardEvent): boolean {
	const panel = document.getElementById('bv-suggest');
	if (!panel || panel.hidden || suggestionItems.length === 0) return false;
	if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
		event.preventDefault();
		const delta = event.key === 'ArrowDown' ? 1 : -1;
		suggestionIndex = (suggestionIndex + delta + suggestionItems.length) % suggestionItems.length;
		renderSuggestions();
		return true;
	}
	if (event.key === 'Enter' || event.key === 'Tab') {
		event.preventDefault();
		acceptSuggestion(suggestionIndex);
		return true;
	}
	if (event.key === 'Escape') {
		event.preventDefault();
		closeSuggestions();
		return true;
	}
	return false;
}

/** Esc: interrupt the run, leaving the Pi process (and its session) alive. */
async function abortRun(): Promise<void> {
	const id = state.activeId;
	if (!id) return;
	setComposerError(null);
	try {
		const res = await api<{ ok?: boolean }>(`/api/bots/${id}/abort`, { method: 'POST' });
		pushItem({
			kind: 'notice',
			level: 'warn',
			text: res.ok ? 'Run aborted' : 'Nothing to abort: the bot is not running',
		});
	} catch (error) {
		setComposerError(error instanceof Error ? error.message : String(error));
	}
}

/**
 * True when something modal owns Escape right now: a dialog is open, or the
 * composer's suggestion list is showing (suggestionKeydown closes it).
 */
function escapeIsTaken(): boolean {
	const modal = document.getElementById('bots-modal');
	if (modal && !modal.hidden) return true;
	const suggest = document.getElementById('bv-suggest');
	if (suggest && !suggest.hidden) return true;
	return false;
}

async function sendInput(): Promise<void> {
	const input = document.getElementById('bots-input') as HTMLTextAreaElement | null;
	if (!input || !state.activeId) return;
	const text = input.value;
	if (!text.trim() && attachments.length === 0) return;
	const botId = state.activeId;
	const outgoing = attachments.slice();
	const message = text.trim() ? text : 'See the attached image';

	// Clear at once and show the bubble optimistically: waiting for the hub's ack
	// (Pi's prompt preflight) made the field look stuck for a second or two.
	input.value = '';
	autoGrow(input);
	closeSuggestions();
	attachments.length = 0;
	renderAttachments();
	setComposerError(null);
	setSending(true);
	const optimistic: Item = {
		kind: 'user',
		text: message,
		...(outgoing.length ? { images: outgoing.map((file) => ({ src: file.preview, mimeType: file.mimeType })) } : {}),
		pending: true,
	};
	const items = state.items.get(botId) || [];
	items.push(optimistic);
	state.items.set(botId, items);
	stickToBottom = true;
	scheduleRender();

	try {
		// The server steers a running bot (Pi queues the message for after the
		// current turn's tool calls) instead of rejecting it. A bot that is still
		// queued answers 202: accepted, waiting for its turn - keep the bubble.
		const res = await api<{ ok?: boolean; queued?: boolean }>(`/api/bots/${botId}/input`, {
			method: 'POST',
			body: JSON.stringify({ text: message, images: outgoing.length ? outgoing.map(({ data, mimeType }) => ({ data, mimeType })) : undefined }),
		});
		clearDraft(botId);
		if (res?.queued) {
			optimistic.queued = true;
			state.items.set(botId, state.items.get(botId) || []);
			scheduleRender();
		}
	} catch (error) {
		// Roll the optimistic bubble back and hand the text (and images) back.
		const current = state.items.get(botId) || [];
		const index = current.indexOf(optimistic);
		if (index >= 0) current.splice(index, 1);
		state.items.set(botId, current);
		if (!input.value) {
			input.value = text;
			autoGrow(input);
			// The text is back in the field: keep it as the draft too.
			saveDraft(botId, text);
		}
		if (attachments.length === 0 && outgoing.length) {
			attachments.push(...outgoing);
			renderAttachments();
		}
		setComposerError(error instanceof Error ? error.message : String(error));
		scheduleRender();
	} finally {
		setSending(false);
	}
}

function withActive(fn: (id: string) => Promise<unknown>): void {
	if (!state.activeId) return;
	fn(state.activeId).catch((error) => pushItem({ kind: 'notice', level: 'error', text: error instanceof Error ? error.message : String(error) }));
}

function closeBot(): void {
	// The Files tab closes the chat view; remember where the bot lived so the file
	// browser can still start in that folder.
	const closing = activeBot();
	if (closing) (window as any).__lastBotPath = closing.projectPath;
	// Keep the half-written message: the reader is leaving, not discarding. (A sent
	// message clears its draft in sendInput.)
	if (state.activeId) stashComposerDraft(state.activeId);
	toggleModelMenu(false);
	// Leaving the chat clears the highlight immediately, before any repaint.
	markActiveBotRow(null);
	if (state.activeId) {
		// The cached events stay: reopening this bot paints from them immediately
		// instead of waiting for the socket (and never shows a blank "no messages").
		state.awaitingReplay.delete(state.activeId);
		state.awaitingSince.delete(state.activeId);
		state.botSkills.delete(state.activeId);
	}
	// A compaction started for this bot keeps running server-side; its marker is
	// dropped so a later visit is not blocked by a stale entry.
	if (state.activeId) compactingBots.delete(state.activeId);
	state.activeId = null;
	renderedItems = [];
	loadingEarlier = false;
	userScrolledUp = false;
	stickToBottom = true;
	lastFollowTop = -1;
	syncBotsViewport();
	const view = document.getElementById('bots-view');
	if (view) view.hidden = true;
	try {
		state.ws?.close();
	} catch {
		/* ignore */
	}
	state.ws = null;
	renderSidebar();
	// Restore whatever the main area showed before the bot. A live terminal keeps
	// its DOM while a bot is open, and openSession() early-returns when the same
	// session is already current - so re-show it here instead of the placeholder.
	const terminal = document.getElementById('terminal-container') as HTMLElement | null;
	const placeholder = document.getElementById('main-placeholder');
	const hasOpenSession = Boolean(document.querySelector('.session-item.active:not(.bot-item)'));
	if (terminal && hasOpenSession) {
		terminal.style.display = '';
		if (placeholder) placeholder.style.display = 'none';
	} else if (placeholder) {
		placeholder.style.display = '';
	}
}

async function openBot(id: string): Promise<void> {
	// Park whatever is half-typed for the bot we are leaving before switching.
	if (state.activeId && state.activeId !== id) stashComposerDraft(state.activeId);
	state.activeId = id;
	saveLastView({ kind: 'bot', id });
	// Opening a bot counts as reading it: the sidebar colour goes back to grey.
	markBotSeen(id, activeBot()?.updatedAt);
	(window as any).__refreshSidebar?.();
	// Paint the highlight right here as well: the sidebar is rebuilt on a timer and
	// by other paths, and waiting for that left the previous bot lit.
	markActiveBotRow(id);
	// The sidebar folds sub-bots by default and keeps a single group open. Opening a
	// bot decides which group that is: the one it belongs to (a sub-bot places you in
	// its parent's group) or its own (a parent), and nothing when it has neither.
	syncExpandedBotGroup(id);
	renderedItems = [];
	// Do NOT drop what we already loaded for this bot: switching back should show the
	// transcript immediately instead of a blank pane until the socket replays.
	loadingEarlier = false;
	earlierFailed = false;
	userScrolledUp = false;
	stickToBottom = true;
	// A queue cached from a previous runtime must not survive reopening the chat;
	// telemetry is rebuilt from the replayed events instead.
	state.queues.delete(id);
	// The project may have gained skills since the last visit: fetch them again.
	state.botSkills.delete(id);
	state.telemetry.delete(id);
	renderTelemetry();
	attachments.length = 0;
	renderAttachments();
	refreshQueue();
	closeSuggestions();
	const composerInput = document.getElementById('bots-input') as HTMLTextAreaElement | null;
	if (composerInput) {
		composerInput.value = loadDraft(id);
		autoGrow(composerInput);
	}
	setComposerError(null);
	const jumpButton = document.getElementById('bv-jump');
	if (jumpButton) jumpButton.hidden = true;
	// Same behaviour as opening a tmux session on a phone: get the sidebar out of
	// the way so the chat is visible straight away.
	(window as any).__collapseSidebar?.();
	syncBotsViewport();
	// A cached transcript paints straight away; otherwise we are waiting for the
	// socket's replay and must not claim "No messages yet" in the meantime.
	const cachedEvents = state.eventsAll.get(id);
	if (cachedEvents && cachedEvents.length > 0) {
		state.awaitingReplay.delete(id);
		state.awaitingSince.delete(id);
		foldCachedEvents(id);
		renderedItems = [];
	} else {
		state.items.set(id, []);
		state.awaitingReplay.add(id);
		state.awaitingSince.set(id, Date.now());
	}
	const view = document.getElementById('bots-view');
	if (view) view.hidden = false;
	const placeholder = document.getElementById('main-placeholder');
	if (placeholder) placeholder.style.display = 'none';
	const terminal = document.getElementById('terminal-container') as HTMLElement | null;
	if (terminal) terminal.style.display = 'none';
	const editor = document.getElementById('file-editor') as HTMLElement | null;
	if (editor) editor.style.display = 'none';
	renderSidebar();
	renderTranscript();
	// A bot paused by a hub restart resumes as soon as it is opened; the session
	// file holds the conversation, so nothing is lost.
	const opened = activeBot();
	if (opened && opened.status === 'stale') {
		void api(`/api/bots/${id}/resume`, { method: 'POST' }).then(() => refresh()).catch(() => {});
	}
	openBotsSocket(id);
	// The socket replays the transcript; a deep refresh here fetched and re-rendered
	// the same 900 events a second time on every open.
	await refresh();
	if (!activeBot()) {
		// The remembered bot was deleted while the app was closed.
		clearLastView();
		closeBot();
	}
}

/** Subscribe to a bot's event stream (also used to replace a dead socket). */
function openBotsSocket(id: string): void {
	try {
		state.ws?.close();
	} catch {
		/* ignore */
	}
	const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
	const ws = new WebSocket(`${proto}//${location.host}/ws/bots/${encodeURIComponent(id)}?token=${encodeURIComponent(token())}`);
	state.ws = ws;
	state.wsOpenedAt = Date.now();
	state.lastSocketAt = Date.now();
	ws.onmessage = (event) => {
		// Closing the old socket is asynchronous: a frame from the bot we just left
		// would otherwise be folded into the new bot's state.
		if (state.ws !== ws) return;
		state.lastSocketAt = Date.now();
		noteConnectionFromSocket();
		try {
			const parsed = JSON.parse(String(event.data)) as Record<string, unknown>;
			rememberLiveEvent(parsed);
			handleEvent(parsed);
		} catch {
			/* ignore */
		}
	};
	ws.onclose = () => {
		if (state.ws !== ws) return;
		// Only a socket we still own counts as lost; the reconnect below replaces it.
		setConnection(navigator.onLine === false ? 'offline' : 'degraded');
		if (state.activeId === id) {
			setTimeout(() => {
				if (state.activeId === id) recoverBotsSocket();
			}, 1500);
		}
	};
}

let socketHiddenAt = 0;

/**
 * Come back from the background with a live stream.
 *
 * A phone that is backgrounded suspends JS and, usually, the WebSocket — often in
 * a half-open state where `readyState` still says OPEN but nothing arrives. The
 * result was: messages sent after resuming never showed up until the app was
 * killed and reopened. On resume (or when the socket is not open) we open a fresh
 * socket, and the server replays the transcript, so nothing is lost.
 */
function recoverBotsSocket(): void {
	const id = state.activeId;
	if (!id) return;
	const hiddenFor = socketHiddenAt ? Date.now() - socketHiddenAt : 0;
	socketHiddenAt = 0;
	const ws = state.ws;
	const stale = !ws || ws.readyState !== WebSocket.OPEN || hiddenFor > 10_000 || Date.now() - state.lastSocketAt > 60_000;
	if (stale) {
		// The fresh socket replays the transcript itself: replaying over REST here too
		// rendered the same history twice.
		openBotsSocket(id);
		void refresh();
		return;
	}
	// The socket stayed up but may have missed events while hidden: refill from REST.
	void refresh(true);
}

document.addEventListener('visibilitychange', () => {
	if (document.hidden) {
		socketHiddenAt = Date.now();
		return;
	}
	recoverBotsSocket();
});
window.addEventListener('pageshow', (event) => {
	if ((event as PageTransitionEvent).persisted) recoverBotsSocket();
});
window.addEventListener('online', () => {
	setConnection('ok');
	recoverBotsSocket();
});
window.addEventListener('offline', () => setConnection('offline'));
// iOS can miss the visualViewport event that follows a keyboard dismissal; poll
// the geometry cheaply while the chat is open so the layout never stays stale.
window.setInterval(() => {
	if (!document.hidden && state.activeId) syncBotsViewport();
}, 800);
document.addEventListener('visibilitychange', () => {
	if (!document.hidden) syncBotsViewport();
});
window.addEventListener('pageshow', () => syncBotsViewport());
window.addEventListener('focusin', () => syncBotsViewport());

// Backstop for sockets that died without an onclose event.
window.setInterval(() => {
	if (document.hidden || !state.activeId) return;
	const ws = state.ws;
	if (navigator.onLine === false) setConnection('offline');
	// Silence is NOT a broken socket: an idle bot sends nothing for minutes, and it is
	// a closed socket that matters. A socket that never opened gets 3s of grace so the
	// first paint does not flash "connection lost".
	if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
		setConnection('degraded');
		recoverBotsSocket();
	} else if (ws.readyState === WebSocket.CONNECTING) {
		if (state.wsOpenedAt > 0 && Date.now() - state.wsOpenedAt > 3000) {
			setConnection('degraded');
			recoverBotsSocket();
		}
	}
}, 20_000);

function activeBot(): Bot | null {
	return state.bots.find((b) => b.id === state.activeId) || null;
}

function updateHeader(): void {
	const bot = activeBot();
	if (!bot) return;
	// Send ⇄ Stop follows the run state, so a phone gets a stop control too.
	syncSendButton();
	const title = document.getElementById('bv-title');
	const status = document.getElementById('bv-status');
	const dot = document.getElementById('bv-dot') as HTMLElement | null;
	if (title) title.textContent = bot.title;
	const taskEl = document.getElementById('bv-task');
	if (taskEl) {
		const task = (bot.task || '').trim();
		taskEl.hidden = task === '';
		taskEl.textContent = task === '' ? '' : `· ${task}`;
		if (task) {
			taskEl.title = `Current task: ${task}`;
			taskEl.setAttribute('aria-label', `Current task: ${task}`);
		} else {
			taskEl.removeAttribute('title');
			taskEl.removeAttribute('aria-label');
		}
	}
	if (status) {
		if (state.connection !== 'ok') {
			// The last known status is a guess while the hub is unreachable: say so
			// instead of leaving a stale "running" on screen.
			status.textContent = '?';
			status.dataset.status = 'unknown';
			status.style.color = 'var(--panel-muted)';
			status.title = state.connection === 'offline' ? 'Offline — status unknown' : 'Connection lost — status unknown';
			status.setAttribute('aria-label', status.title);
			status.classList.remove('bv-status-link');
			status.removeAttribute('role');
			status.removeAttribute('tabindex');
			const dotUnknown = document.getElementById('bv-dot');
			if (dotUnknown) dotUnknown.style.background = 'var(--panel-muted)';
			return;
		}
		// A pill carries the state itself; the template and path stay in the tooltip
		// so a phone header keeps one row. For a child bot it also leads back to the
		// parent: same pill, just clickable.
		const statusWord = `${bot.status.replace(/_/g, ' ')} · ${bot.templateId} · ${bot.projectPath}`;
		const parent = bot.parentBotId ? state.bots.find((b) => b.id === bot.parentBotId) : undefined;
		const label = STATUS_SHORT[bot.status] ?? bot.status.replace(/_/g, ' ');
		status.textContent = parent ? `↑ ${label}` : label;
		status.dataset.status = bot.status;
		status.style.color = botStatusColor(bot.status);
		status.classList.toggle('bv-status-link', Boolean(bot.parentBotId));
		if (bot.parentBotId) {
			const parentTitle = parent?.title ?? bot.parentBotId;
			status.title = `${statusWord} · click to go back to the parent bot: ${parentTitle}`;
			status.setAttribute('aria-label', `Go back to the parent bot: ${parentTitle}`);
			status.setAttribute('role', 'link');
			status.tabIndex = 0;
		} else {
			status.title = statusWord;
			status.removeAttribute('aria-label');
			status.removeAttribute('role');
			status.removeAttribute('tabindex');
		}
	}
	const modeButton = document.getElementById('bv-mode-btn') as HTMLButtonElement | null;
	if (modeButton) setModeButton(modeButton, bot.runtimeMode || 'supervised');
	for (const item of document.querySelectorAll('#bv-mode-menu button')) {
		const active = (item as HTMLElement).dataset.mode === bot.runtimeMode;
		item.classList.toggle('active', active);
		item.setAttribute('aria-checked', active ? 'true' : 'false');
	}
	const resumeButton = document.getElementById('bv-resume') as HTMLButtonElement | null;
	if (resumeButton) resumeButton.hidden = !['stale', 'failed', 'cancelled'].includes(bot.status);
	const allowAll = document.getElementById('bv-allow-all') as HTMLButtonElement | null;
	const pending = state.approvals.filter((a) => a.botId === bot.id).length;
	if (allowAll) {
		allowAll.hidden = pending === 0;
		const label = allowAll.querySelector('.bv-menu-text b');
		if (label) label.textContent = `Allow all (${pending})`;
	}
	if (dot) dot.style.background = botStatusColor(bot.status);
}

/** Short enough to sit in a pill next to the title on a phone. */
/** Events arrive as free-form JSON; only a known status may overwrite the bot's. */
function toBotStatus(value: unknown): BotStatus | null {
	return typeof value === 'string' && value in STATUS_SHORT ? (value as BotStatus) : null;
}

const STATUS_SHORT: Record<BotStatus, string> = {
	queued: 'queued',
	starting: 'starting',
	idle: 'ready',
	running: 'running',
	waiting_input: 'waiting',
	waiting_approval: 'approval',
	completed: 'done',
	failed: 'failed',
	cancelled: 'stopped',
	stale: 'stale',
};

const MODE_SHORT: Record<string, string> = { supervised: '默认', 'parent-supervised': '监管', 'full-access': '全放行' };
const MODE_ICON: Record<string, IconName> = { supervised: 'shield', 'parent-supervised': 'shield-up', 'full-access': 'shield-alert' };

/** One icon carries the mode; the label lives in the tooltip and aria-label. */
function setModeButton(button: HTMLButtonElement, mode: string): void {
	const iconName = MODE_ICON[mode] ?? 'shield';
	button.dataset.mode = mode;
	button.innerHTML = icon(iconName, 'width="15" height="15"');
	const label = `审批模式：${MODE_SHORT[mode] ?? mode}`;
	button.title = `${label}（点开可切换）`;
	button.setAttribute('aria-label', label);
}

async function setApprovalMode(mode: RuntimeMode): Promise<void> {
	if (!state.activeId) return;
	try {
		await api(`/api/bots/${state.activeId}/mode`, { method: 'POST', body: JSON.stringify({ mode }) });
		const bot = activeBot();
		if (bot) bot.runtimeMode = mode;
		updateHeader();
		pushItem({ kind: 'notice', level: 'info', text: `审批模式：${MODE_SHORT[mode] || mode}` });
	} catch (error) {
		pushItem({ kind: 'notice', level: 'error', text: error instanceof Error ? error.message : String(error) });
	}
}

// ── transcript ─────────────────────────────────────────────────────────────
function pushItem(item: Item, botId = state.activeId, silent = false): void {
	if (!botId) return;
	const list = state.items.get(botId) || [];
	list.push(item);
	state.items.set(botId, list);
	if (!silent && botId === state.activeId) scheduleRender();
}

function scheduleRender(): void {
	if (state.renderQueued) return;
	state.renderQueued = true;
	// Deltas arrive faster than a phone can paint. Coalescing for ~60ms keeps the
	// main thread free enough for taps, focus and the soft keyboard to work while
	// a reply streams (a full rebuild per frame made the composer feel dead).
	const wait = Math.max(0, 60 - (performance.now() - lastRenderAt));
	window.setTimeout(() => {
		state.renderQueued = false;
		lastRenderAt = performance.now();
		renderTranscript();
	}, wait);
}

/** The mutable parts of an item; string fields compare by reference until they change. */
type Snapshot = {
	text?: string;
	thinking?: string;
	phase?: string;
	output?: string;
	error?: boolean;
	durationMs?: number;
	decided?: string;
	approvalState?: string;
	/** Argument count / completion for a tool call the model is still writing. */
	argsChars?: number;
	argsDone?: boolean;
};

function snapshotOf(item: Item): Snapshot {
	switch (item.kind) {
		case 'assistant':
			return { text: item.text, thinking: item.thinking };
		case 'tool':
			return {
				phase: item.phase,
				output: item.output,
				error: item.isError,
				durationMs: item.durationMs,
				argsChars: item.argsChars,
				argsDone: item.argsDone,
			};
		case 'approval':
			return { decided: item.decided, approvalState: item.approval.state };
		default:
			return {};
	}
}

function snapshotChanged(before: Snapshot, after: Snapshot): boolean {
	return (
		before.text !== after.text ||
		before.thinking !== after.thinking ||
		before.phase !== after.phase ||
		before.output !== after.output ||
		before.error !== after.error ||
		before.durationMs !== after.durationMs ||
		before.argsChars !== after.argsChars ||
		before.argsDone !== after.argsDone ||
		before.decided !== after.decided ||
		before.approvalState !== after.approvalState
	);
}

/**
 * Some models write their reasoning as literal `<think>…</think>` (or `<thinking>`)
 * inside the text block instead of using a thinking block, which left the tags and
 * the reasoning visible as answer text. Pull those out at render time - the text
 * keeps changing while it streams, so this cannot be done when the event arrives.
 *
 * Handles: several blocks (joined with a blank line), attributes on the tag
 * (`<think duration="3s">`), any casing, and the unclosed form a stream passes
 * through - everything after a bare opener counts as thinking.
 */
function extractInlineThinking(text: string): { text: string; thinking: string } {
	if (!/<think/i.test(text)) return { text, thinking: '' };
	const blocks: string[] = [];
	const stripped = text.replace(
		/<(think|thinking)(?:\s[^>]*)?>([\s\S]*?)(?:<\/\1\s*>|$)/gi,
		(_match: string, _tag: string, inner: string) => {
			blocks.push(inner);
			return '';
		},
	);
	if (blocks.length === 0) return { text, thinking: '' };
	const thinking = blocks
		.map((block) => block.trim())
		.filter(Boolean)
		.join('\n\n');
	return { text: stripped.trim(), thinking };
}

/** Reasoning from a thinking block comes first, inline reasoning is appended. */
function mergeThinking(existing: string, inline: string): string {
	if (!inline) return existing;
	if (!existing) return inline;
	return `${existing}\n\n${inline}`;
}

function renderItem(item: Item): HTMLElement {
	if (item.kind === 'user') {
		const bubble = el('div', `bv-msg bv-user${item.pending ? ' bv-pending' : ''}`);
		bubble.appendChild(renderMarkdown(item.text));
		if (item.images?.length) {
			// Thumbnails open the full image in a new tab; the file is served by the hub.
			const strip = el('div', 'bv-user-images');
			for (const image of item.images) {
				const link = el('a', 'bv-user-image');
				link.href = image.src;
				link.target = '_blank';
				link.rel = 'noreferrer noopener';
				const img = el('img');
				img.src = image.src;
				img.alt = 'attached image';
				img.loading = 'lazy';
				link.appendChild(img);
				strip.appendChild(link);
			}
			bubble.appendChild(strip);
		}
		if (item.queued) bubble.appendChild(el('span', 'bv-user-queued', 'Queued — it will run once the bot starts'));
		return bubble;
	}
	if (item.kind === 'assistant') {
		const inline = extractInlineThinking(item.text);
		const thinking = mergeThinking(item.thinking, inline.thinking);
		const wrap = el('div', 'bv-msg bv-assistant');
		if (thinking) {
			const details = el('details', 'bv-thinking');
			details.appendChild(el('summary', undefined, 'thinking'));
			details.appendChild(el('div', undefined, thinking));
			wrap.appendChild(details);
		}
		const body = el('div', 'bv-text');
		// Only the answer goes through markdown: the reasoning is already extracted.
		body.appendChild(renderMarkdown(inline.text));
		wrap.appendChild(body);
		return wrap;
	}
	if (item.kind === 'tool') return renderTool(item);
	if (item.kind === 'approval') return renderApproval(item);
	return el('div', `bv-notice bv-notice-${item.level}`, item.text);
}

/** Patch a streaming assistant message in place: re-parsing its markdown is the
 *  only work a new delta should cost, and the open/closed thinking block stays. */
function patchAssistant(node: HTMLElement, item: Extract<Item, { kind: 'assistant' }>): void {
	const inline = extractInlineThinking(item.text);
	const thinking = mergeThinking(item.thinking, inline.thinking);
	const details = node.querySelector('details.bv-thinking');
	if (thinking) {
		if (details) {
			const body = details.querySelector('div');
			if (body && body.textContent !== thinking) body.textContent = thinking;
		} else {
			const fresh = el('details', 'bv-thinking');
			fresh.appendChild(el('summary', undefined, 'thinking'));
			fresh.appendChild(el('div', undefined, thinking));
			node.prepend(fresh);
		}
	} else if (details) {
		details.remove();
	}
	const text = node.querySelector('.bv-text');
	if (text) text.replaceChildren(renderMarkdown(inline.text));
}

/**
 * Tool cards open while they run and fold when they end; thinking blocks follow
 * the same rule so the newest one is readable while it streams. Only blocks this
 * function opened are folded again, so a reader's manual expand survives.
 */
function syncThinkingOpen(box: HTMLElement, live: boolean): void {
	const messages = box.querySelectorAll('.bv-msg.bv-assistant');
	const last = messages[messages.length - 1];
	for (const message of messages) {
		const details = message.querySelector('details.bv-thinking') as HTMLDetailsElement | null;
		if (!details) continue;
		if (message === last && live) {
			if (!details.open) details.open = true;
			details.dataset.auto = '1';
		} else if (details.dataset.auto === '1') {
			details.open = false;
			delete details.dataset.auto;
		}
	}
}

/** Repaints the elapsed label of running tool cards without re-rendering them. */
let toolTimer = 0;

function updateToolTimers(): void {
	const now = Date.now();
	let any = false;
	for (const node of document.querySelectorAll<HTMLElement>('.bv-tool[data-running="1"]')) {
		any = true;
		const started = Number(node.dataset.startedAt || 0);
		const meta = node.querySelector('.bv-tool-meta');
		if (!meta || !started) continue;
		const text = formatDuration(now - started);
		if (meta.textContent !== text) meta.textContent = text;
	}
	if (!any && toolTimer) {
		window.clearInterval(toolTimer);
		toolTimer = 0;
	}
}

function ensureToolTimer(): void {
	if (toolTimer) return;
	if (document.querySelector('.bv-tool[data-running="1"]')) {
		toolTimer = window.setInterval(updateToolTimers, 250);
	}
}

/** What the reader had expanded, so a rebuild does not fold it away. */
type OpenDetails = { tools: Set<string>; thinking: Set<number> };

function collectOpenDetails(box: HTMLElement): OpenDetails {
	const tools = new Set<string>();
	for (const card of box.querySelectorAll<HTMLDetailsElement>('details.bv-tool[open]')) {
		if (card.dataset.callId) tools.add(card.dataset.callId);
	}
	const thinking = new Set<number>();
	box.querySelectorAll('.bv-msg.bv-assistant').forEach((message, index) => {
		const details = message.querySelector<HTMLDetailsElement>('details.bv-thinking');
		if (details?.open) thinking.add(index);
	});
	return { tools, thinking };
}

/**
 * Re-open the blocks the reader had opened. Only ever opens: a block the reader
 * folded stays folded, and the auto-managed live thinking block is left to
 * syncThinkingOpen(), which owns its dataset.auto lifecycle.
 */
function restoreOpenDetails(box: HTMLElement, open: OpenDetails): void {
	if (open.tools.size) {
		for (const card of box.querySelectorAll<HTMLDetailsElement>('details.bv-tool')) {
			const id = card.dataset.callId;
			if (id && open.tools.has(id)) card.open = true;
		}
	}
	if (open.thinking.size) {
		box.querySelectorAll('.bv-msg.bv-assistant').forEach((message, index) => {
			if (!open.thinking.has(index)) return;
			const details = message.querySelector<HTMLDetailsElement>('details.bv-thinking');
			if (details && details.dataset.auto !== '1') details.open = true;
		});
	}
}

function renderTranscript(): void {
	const box = document.getElementById('bots-messages');
	if (!box || !state.activeId) return;
	if (document.getElementById('bots-view')?.hidden) return;
	let items = state.items.get(state.activeId) || [];
	// Some path cleared the list (a snapshot, a rebuild) while the events are still
	// cached: reconstruct instead of announcing "no messages". This is the safety net
	// that makes a blank pane impossible, not merely unlikely.
	if (items.length === 0 && !state.awaitingReplay.has(state.activeId) && !healingTranscript) {
		const cachedLength = state.eventsAll.get(state.activeId)?.length ?? 0;
		// Fold once per cache length: a cache that yields no items (telemetry only)
		// must not be refolded on every repaint.
		if (cachedLength > 0 && healAttempts.get(state.activeId) !== cachedLength) {
			healingTranscript = true;
			try {
				items = foldCachedEvents(state.activeId);
			} finally {
				healingTranscript = false;
			}
			if (items.length === 0) healAttempts.set(state.activeId, cachedLength);
		}
	}
	const follow = stickToBottom;
	// An empty transcript (a fresh bot, or the state right after switching bots)
	// has nothing to diff against, so it must wipe whatever the previous bot left -
	// and say what this bot is waiting for.
	if (items.length === 0) {
		box.textContent = '';
		renderedItems = [];
		box.appendChild(renderEmptyState());
		ensureToolTimer();
		return;
	}
	const open = collectOpenDetails(box);
	// Structural only when the rendered list is no longer a prefix of the items: a
	// shorter list, or a different item at one of the rendered indexes. Appending is
	// NOT structural - it is patched in the branch below, so a busy bot no longer
	// rebuilds the whole transcript (and folds every expanded tool/thinking block).
	const structural =
		items.length < renderedItems.length || renderedItems.some((entry, index) => items[index] !== entry.item);
	if (structural) {
		box.textContent = '';
		renderedItems = items.map((item) => {
			const node = renderItem(item);
			box.appendChild(node);
			return { item, snapshot: snapshotOf(item), node };
		});
		restoreOpenDetails(box, open);
	} else {
		// Appending into a box that still holds the empty state (or the previous bot's
		// transcript, when openBot reset renderedItems) would leave that stale content
		// sitting above the real messages - and it is the visible part after a follow.
		if (renderedItems.length === 0) box.textContent = '';
		for (let index = renderedItems.length; index < items.length; index++) {
			const item = items[index];
			const node = renderItem(item);
			box.appendChild(node);
			renderedItems.push({ item, snapshot: snapshotOf(item), node });
		}
		for (let index = 0; index < items.length; index++) {
			const item = items[index];
			const entry = renderedItems[index];
			const snapshot = snapshotOf(item);
			if (!snapshotChanged(entry.snapshot, snapshot)) continue;
			if (item.kind === 'assistant') {
				patchAssistant(entry.node, item);
			} else {
				// A tool card that moves from `start` to `end` is re-rendered, and the
				// fresh node would otherwise re-apply its default expanded state.
				const wasOpen = entry.node instanceof HTMLDetailsElement ? entry.node.open : undefined;
				const node = renderItem(item);
				entry.node.replaceWith(node);
				entry.node = node;
				if (wasOpen !== undefined && node instanceof HTMLDetailsElement) node.open = wasOpen;
			}
			entry.snapshot = snapshot;
		}
	}
	renderLoadMoreRow(box);
	syncThinkingOpen(box, botIsLive());
	if (follow) {
		box.scrollTop = box.scrollHeight;
		// Our own anchor: the scroll event this triggers must not be read as the reader
		// scrolling away from the tail (see followAfterScroll).
		lastFollowTop = box.scrollTop;
	}
	ensureToolTimer();
}

/** Still waiting for the socket's first replay: say so instead of "no messages". */
function waitingForReplay(id: string): boolean {
	if (!state.awaitingReplay.has(id)) return false;
	const since = state.awaitingSince.get(id) ?? 0;
	if (Date.now() - since < 10_000) return true;
	// Ten silent seconds is a broken socket, not a slow one: stop pretending and let
	// the reader retry.
	state.awaitingReplay.delete(id);
	state.awaitingSince.delete(id);
	return false;
}

/** What an empty chat says: the role, the task, and why nothing has run yet. */
function renderEmptyState(): HTMLElement {
	const bot = activeBot();
	const wrap = el('div', 'bv-empty');
	if (!bot) return wrap;
	if (waitingForReplay(bot.id)) {
		wrap.appendChild(el('div', 'bv-empty-status', 'Loading messages…'));
		// A timer re-renders once the grace period is over, so the retry row appears
		// even if nothing else happens.
		const id = bot.id;
		window.setTimeout(() => {
			if (state.activeId === id) renderTranscript();
		}, 10_100);
		return wrap;
	}
	wrap.appendChild(el('div', 'bv-empty-title', bot.title));
	const task = (bot.task || '').trim().split('\n')[0];
	if (task) {
		const line = task.length > 120 ? `${task.slice(0, 120)}…` : task;
		const taskLine = el('div', 'bv-empty-task', line);
		taskLine.title = task;
		wrap.appendChild(taskLine);
	}
	const stale = state.awaitingSince.get(bot.id);
	if (stale === undefined && (state.items.get(bot.id)?.length ?? 0) === 0 && state.eventsAll.get(bot.id) === undefined) {
		// Never received a replay for this bot: not "empty", unreachable.
		wrap.appendChild(el('div', 'bv-empty-status error', "Couldn't load messages"));
		const retry = el('button', 'btn', 'Retry');
		retry.type = 'button';
		retry.onclick = () => {
			retry.disabled = true;
			state.awaitingReplay.add(bot.id);
			state.awaitingSince.set(bot.id, Date.now());
			recoverBotsSocket();
			void refresh(true).finally(() => {
				if (state.activeId === bot.id) renderTranscript();
				retry.disabled = false;
			});
		};
		wrap.appendChild(retry);
		return wrap;
	}
	let text = 'Send a message to start.';
	if (bot.status === 'queued') text = 'Waiting for a free slot in this project.';
	else if (bot.status === 'starting') text = 'Starting…';
	else if (bot.status === 'completed') text = 'No messages yet.';
	else if (bot.status === 'failed') text = '';
	wrap.appendChild(el('div', `bv-empty-status${bot.status === 'failed' ? ' error' : ''}`, text));
	if (bot.status === 'failed') {
		const detail = (bot.lastError || 'The bot failed before producing any output.').slice(0, 300);
		wrap.appendChild(el('div', 'bv-empty-status error', detail));
		const resume = el('button', 'btn', 'Resume');
		resume.type = 'button';
		resume.onclick = () => {
			const id = state.activeId;
			if (!id) return;
			resume.disabled = true;
			void api(`/api/bots/${id}/resume`, { method: 'POST' })
				.then(() => refresh(true))
				.catch((error) => setComposerError(error instanceof Error ? error.message : String(error)))
				.finally(() => {
					resume.disabled = false;
				});
		};
		wrap.appendChild(resume);
	}
	return wrap;
}

/** A stable identity for an event, so the same one is never folded in twice. */
function eventKey(event: Record<string, unknown>): string {
	return JSON.stringify(event);
}

/**
 * Fold a replay page into the events we already have.
 *
 * - nothing cached: the page is the cache
 * - the page covers everything we hold (or more): take the page
 * - we hold older pages: keep them, and only append page events that are newer than
 *   our newest one, skipping anything we have seen (a growing log shifts the paging
 *   offset, so a page can legitimately overlap what we hold)
 */
function mergeReplayEvents(
	existing: Record<string, unknown>[] | undefined,
	incoming: Record<string, unknown>[],
): Record<string, unknown>[] {
	if (!existing || existing.length === 0) return [...incoming];
	if (existing.length <= incoming.length) return [...incoming];
	const seen = new Set(existing.map(eventKey));
	const lastAt = String(existing[existing.length - 1]?.at ?? '');
	const merged = [...existing];
	for (const event of incoming) {
		if (seen.has(eventKey(event))) continue;
		const at = String(event.at ?? '');
		if (lastAt && at && at < lastAt) continue; // older than what we already have
		merged.push(event);
	}
	return merged;
}

/**
 * Fold the cached events back into the transcript list.
 *
 * `snapshot` frames are skipped: a snapshot exists to reset the list, so replaying one
 * while rebuilding would wipe the very items we are reconstructing (that reset is what
 * left the pane blank between the hub's snapshot and its replay).
 */
function foldCachedEvents(id: string): Item[] {
	state.items.set(id, []);
	// Iterate a copy: folding must not chase events appended while it runs.
	for (const event of [...(state.eventsAll.get(id) || [])]) {
		if (String(event.type || '') === 'snapshot') continue;
		handleEvent(event, true);
	}
	return state.items.get(id) || [];
}

/**
 * Rebuild one bot's transcript from the events cached so far. Silent on purpose:
 * the caller paints once with the viewport already compensated.
 */
function rebuildTranscript(id: string): void {
	foldCachedEvents(id);
	renderedItems = [];
	renderTranscript();
}

/**
 * Tell the sidebar which bot group should be open for this bot.
 *
 * A sub-bot has to sit inside its parent's group - a highlight on a row nobody can see
 * would make the sidebar look broken - and a parent opens its own group, which is what
 * makes the chevron count next to its name meaningful.
 */
function syncExpandedBotGroup(id: string): void {
	const bot = state.bots.find((entry) => entry.id === id);
	// A bot missing from the list means the snapshot has not landed yet; folding every
	// group on the way past would just make the sidebar flicker.
	if (!bot) return;
	const hasChildren = state.bots.some((entry) => entry.parentBotId === id);
	(window as any).__setExpandedBotGroup?.(bot.parentBotId ?? (hasChildren ? id : null));
}

/**
 * Ask the hub for the page of events just before the ones we hold. The offset is
 * the number of events already loaded, counted back from the end of the log.
 */
/**
 * Send the queued messages now: clear the queue to get its text, abort the run, then
 * post each message back. The order matters - clearing first means the queue is empty
 * by the time the prompt is accepted, so nothing can be delivered twice; and the
 * prompt is only posted once the bot is idle, where it starts a fresh turn instead of
 * being queued behind the run we just stopped.
 */
async function sendQueuedNow(button: HTMLButtonElement): Promise<void> {
	const id = state.activeId;
	if (!id) return;
	const cached = state.queues.get(id);
	const fallback = [...(cached?.steering ?? []), ...(cached?.followUp ?? [])];
	const label = button.textContent;
	button.disabled = true;
	button.textContent = 'Sending…';
	setComposerError(null);
	/** What we are about to send, so a failure can hand it back to the reader. */
	let outgoing = '';
	let count = 0;
	try {
		// 1. take the text out of Pi's queue (and out of its memory)
		const cleared = await api<string[]>(`/api/bots/${id}/queue/clear`, { method: 'POST' });
		const texts = (Array.isArray(cleared) ? cleared : []).filter((text) => typeof text === 'string' && text.trim());
		// Nothing came back means Pi already consumed them: fall back to what we saw.
		const queued = texts.length > 0 ? texts : fallback;
		if (queued.length === 0) {
			await refreshQueue();
			return;
		}
		// One message, not one per entry: each separate input starts its own turn, and
		// that is exactly what a reader who pressed "Now" is trying to avoid. The queued
		// order is kept (steering before follow-up, as clearQueue returns it) and the
		// entries stay separated by a blank line so they still read as paragraphs.
		outgoing = queued.length === 1 ? queued[0] : queued.join('\n\n');
		count = queued.length;
		state.queues.delete(id);
		refreshQueue();
		// 2. stop whatever is running now
		await api(`/api/bots/${id}/abort`, { method: 'POST' }).catch(() => undefined);
		// 3. one delivery; idle, it starts a single fresh turn
		await api(`/api/bots/${id}/input`, { method: 'POST', body: JSON.stringify({ text: outgoing }) });
		await refreshQueue();
		pushItem({
			kind: 'notice',
			level: 'info',
			text: count === 1 ? 'Sent the queued message' : `Sent ${count} queued messages as one`,
		});
	} catch (error) {
		setComposerError(error instanceof Error ? error.message : String(error));
		// The queue was already cleared, so without this the text would be gone for good.
		// Put it back where the reader can send it again (draft + field).
		if (outgoing) {
			state.queues.delete(id);
			refreshQueue();
			saveDraft(id, outgoing);
			const input = document.getElementById('bots-input') as HTMLTextAreaElement | null;
			if (input && !input.value.trim() && state.activeId === id) {
				input.value = outgoing;
				autoGrow(input);
			}
		}
	} finally {
		button.disabled = false;
		button.textContent = label;
	}
}

/** Set when the last page request failed; the row offers a retry instead of a toast. */
let earlierFailed = false;

function loadEarlierPage(): void {
	const id = state.activeId;
	if (!id || loadingEarlier || state.eventsDone.get(id)) return;
	const box = document.getElementById('bots-messages');
	if (!box) return;
	const offset = (state.eventsAll.get(id) || []).length;
	if (offset === 0) return;
	loadingEarlier = true;
	earlierFailed = false;
	renderLoadMoreRow(box);
	void api<Record<string, unknown>[]>(`/api/bots/${id}/events?limit=${PAGE}&offset=${offset}`)
		.then((older) => {
			if (state.activeId !== id) return;
			if (!Array.isArray(older) || older.length === 0) {
				state.eventsDone.set(id, true);
				return;
			}
			const cached = state.eventsAll.get(id) || [];
			// The log grows while we page (live bot), which shifts the server's offset:
			// drop anything we already hold rather than showing it a second time.
			const seen = new Set(cached.map(eventKey));
			const fresh = older.filter((event) => !seen.has(eventKey(event)));
			if (fresh.length === 0) {
				// Nothing new came back: this is the head, not a reason to ask again.
				state.eventsDone.set(id, true);
				renderedItems = [];
				renderTranscript();
				return;
			}
			state.eventsAll.set(id, [...fresh, ...cached]);
			if (older.length < PAGE) state.eventsDone.set(id, true);
			// Keep the reader's place: the transcript grows above the viewport.
			const previousHeight = box.scrollHeight;
			const previousTop = box.scrollTop;
			rebuildTranscript(id);
			box.scrollTop = previousTop + (box.scrollHeight - previousHeight);
		})
		.catch(() => {
			// The reader is at the top of the transcript, so a composer error at the
			// bottom is invisible: report it on the row they are looking at.
			earlierFailed = true;
		})
		.finally(() => {
			// Reset after the scroll our own resize caused has been dispatched, so one
			// gesture cannot queue a second page.
			requestAnimationFrame(() => {
				loadingEarlier = false;
				const current = document.getElementById('bots-messages');
				if (current) renderLoadMoreRow(current);
			});
		});
}

/**
 * The first row of the transcript: loading / start-of-conversation / retry. Hidden
 * when there is nothing to say (everything is loaded and the reader is not waiting).
 */
function renderLoadMoreRow(box: HTMLElement): void {
	const id = state.activeId;
	const existing = box.querySelector(':scope > .bv-load-more') as HTMLElement | null;
	if (!id) {
		existing?.remove();
		return;
	}
	const done = state.eventsDone.get(id) === true;
	let row: HTMLElement | null = existing;
	if (!loadingEarlier && !done && !earlierFailed) {
		existing?.remove();
		return;
	}
	if (!row) {
		row = el('div', 'bv-load-more');
		box.prepend(row);
	}
	row.textContent = '';
	if (loadingEarlier) {
		row.appendChild(el('span', 'bv-load-more-text', 'Loading earlier…'));
		return;
	}
	if (earlierFailed) {
		row.appendChild(el('span', 'bv-load-more-text', "Couldn't load earlier messages"));
		const retry = el('button', 'btn', 'Retry');
		retry.type = 'button';
		retry.onclick = () => loadEarlierPage();
		row.appendChild(retry);
		return;
	}
	row.appendChild(el('span', 'bv-load-more-text', 'Start of conversation'));
}

/** A run the hub is actually driving; a tool left open by a dead runtime is frozen. */
function botIsLive(): boolean {
	const bot = activeBot();
	return Boolean(bot && ['running', 'starting', 'waiting_input', 'waiting_approval'].includes(bot.status));
}

function renderTool(item: ToolItem): HTMLElement {
	const running = item.phase !== 'end';
	// The model is still writing this call's arguments: no args yet, no duration to show
	// (the clock that matters is the tool's own run, which has not begun).
	const generating = item.phase === 'generating';
	// Only a live run gets a ticking counter; a replayed transcript from a paused
	// bot shows the elapsed time frozen instead of counting up forever.
	const ticking = running && botIsLive();
	const card = el('details', 'bv-tool');
	// Stable key: a re-render (or a phase update) must find the same card again and
	// keep whatever the reader had expanded.
	card.dataset.callId = item.callId;
	card.open = running || Boolean(item.isError);
	const summary = el('summary');
	if (ticking) {
		// A live counter is repainted by the timer below, not by a re-render.
		const startedAt = item.startedAt ?? Date.now();
		card.dataset.running = '1';
		card.dataset.startedAt = String(startedAt);
		const spinner = el('span', 'bv-tool-spinner');
		spinner.innerHTML = icon('spinner', 'width="12" height="12"');
		summary.appendChild(spinner);
	}
	const name = el('span', 'bv-tool-name', item.name);
	summary.appendChild(name);
	if (generating) {
		// The card exists from the moment the model names the call, so a long argument
		// stream (a bot_message with thousands of characters) shows something moving
		// instead of a transcript that sits still until the tool runs.
		summary.appendChild(el('span', 'bv-tool-phase', item.argsDone ? 'arguments ready' : 'generating arguments…'));
		if (item.argsChars) summary.appendChild(el('span', 'bv-tool-meta', shortArgsCount(item.argsChars)));
		card.appendChild(summary);
		return card;
	}
	if (running) summary.appendChild(el('span', 'bv-tool-phase', item.phase));
	if (item.isError) summary.appendChild(el('span', 'bv-tool-error', 'error'));
	const elapsed =
		typeof item.durationMs === 'number'
			? item.durationMs
			: typeof item.startedAt === 'number'
				? Date.now() - item.startedAt
				: null;
	if (elapsed !== null) summary.appendChild(el('span', 'bv-tool-meta', formatDuration(elapsed)));
	card.appendChild(summary);
	if (item.args !== undefined) {
		const pre = el('pre', 'bv-pre');
		pre.textContent = typeof item.args === 'string' ? item.args : JSON.stringify(item.args, null, 2);
		card.appendChild(pre);
	}
	if (item.output) {
		const pre = el('pre', 'bv-pre bv-output');
		pre.textContent = item.output;
		card.appendChild(pre);
	}
	return card;
}

function renderApproval(item: Extract<Item, { kind: 'approval' }>): HTMLElement {
	const card = el('div', 'bv-approval');
	const approval = item.approval;
	card.appendChild(el('div', 'bv-approval-tag', 'Needs approval'));
	card.appendChild(el('div', 'bv-approval-title', approval.title));
	if (approval.message) {
		// Long tool input scrolls inside the card so the buttons stay reachable.
		const detail = el('pre', 'bv-pre bv-approval-detail');
		detail.textContent = approval.message;
		card.appendChild(detail);
	}
	if (item.approval.state !== 'pending' || item.decided) {
		const state = item.approval.state;
		const label =
			state === 'allowed'
				? 'Allowed'
				: state === 'denied'
					? 'Denied'
					: state === 'cancelled'
						? (item.approval.reason || 'Expired — the run ended before this was answered')
						: item.decided === 'allowed'
							? 'Allowed'
							: 'Denied';
		card.appendChild(el('div', 'bv-approval-decided', label));
		return card;
	}
	const reason = el('input', 'bv-reason');
	reason.placeholder = 'reason (optional)';
	reason.setAttribute('aria-label', 'Reason (optional)');
	const actions = el('div', 'bv-approval-actions');
	const allow = el('button', 'btn primary', 'Allow once');
	const alwaysName = /^Allow (.+?)\?$/.exec(approval.title)?.[1];
	const alwaysLabel = approval.method === 'confirm'
		? alwaysName && alwaysName.length <= 24
			? `Always allow ${alwaysName}`
			: 'Always allow this tool'
		: 'Allow for this session';
	const always = el('button', 'btn', alwaysLabel);
	always.hidden = approval.method !== 'confirm';
	const deny = el('button', 'btn danger', 'Deny');
	const buttons = [allow, always, deny];
	const decide = async (value: boolean, remember: boolean, pressed: HTMLButtonElement): Promise<void> => {
		const previous = pressed.textContent ?? '';
		for (const button of buttons) button.disabled = true;
		pressed.textContent = value ? 'Allowing…' : 'Denying…';
		try {
			await api(`/api/bots/${approval.botId}/approve`, {
				method: 'POST',
				body: JSON.stringify({ requestId: approval.id, allow: value, always: remember, reason: reason.value || undefined }),
			});
			item.decided = value ? 'allowed' : 'denied';
			scheduleRender();
			void refresh(true);
		} catch (error) {
			for (const button of buttons) button.disabled = false;
			pressed.textContent = previous;
			pushItem({ kind: 'notice', level: 'error', text: error instanceof Error ? error.message : String(error) });
		}
	};
	allow.onclick = () => void decide(true, false, allow);
	always.onclick = () => void decide(true, true, always);
	deny.onclick = () => void decide(false, false, deny);
	actions.append(reason, allow, always, deny);
	card.appendChild(actions);
	return card;
}

// ── websocket events ───────────────────────────────────────────────────────
/**
 * Fold one hub event into the local state. `silent` updates state only: a batched
 * replay of hundreds of events must not repaint after each one.
 */
function handleEvent(event: Record<string, unknown>, silent = false): void {
	const type = String(event.type || '');
	const botId = state.activeId;
	if (!botId) return;
	const items = state.items.get(botId) || [];
	if (type === 'snapshot') {
		// The hub sends a snapshot and then a replay. Clearing the list here painted an
		// empty transcript in the gap between the two (any repaint in between - a status
		// frame, the 6s poll - showed "No messages yet"), so only reset when there is
		// nothing to lose; otherwise keep what we have until the replay lands.
		if ((state.eventsAll.get(botId)?.length ?? 0) > 0) {
			state.awaitingReplay.delete(botId);
			state.awaitingSince.delete(botId);
		} else {
			state.items.set(botId, []);
			state.awaitingReplay.add(botId);
			state.awaitingSince.set(botId, Date.now());
		}
		// The hub sends the live instance with the snapshot, and the replay that
		// follows is history: adopt the instance now so the header and sidebar show
		// the bot as it is, not as it was when the oldest replayed event was written.
		const bot = event.bot as Partial<Bot> | undefined;
		if (bot && typeof bot.id === 'string' && typeof bot.status === 'string') {
			const current = state.bots.find((entry) => entry.id === bot.id);
			if (current) Object.assign(current, bot);
			else state.bots.push(bot as Bot);
			scheduleRender();
			updateHeader();
			renderSidebar();
		}
	} else if (type === 'replay') {
		// The hub sends the newest page as one frame. A replay can arrive long after
		// the reader paged back (reconnect, deep refresh), so it must not replace the
		// history we already hold - that reset made "load earlier" fetch the same page
		// again and again.
		const list = Array.isArray(event.events) ? (event.events as Record<string, unknown>[]) : [];
		state.awaitingReplay.delete(botId);
		state.awaitingSince.delete(botId);
		const existing = state.eventsAll.get(botId);
		const merged = mergeReplayEvents(existing, list);
		const wasDone = state.eventsDone.get(botId) === true;
		state.eventsAll.set(botId, merged);
		// Reaching the head once stays true: the list is only the newest page.
		state.eventsDone.set(botId, wasDone || (existing === undefined && list.length < INITIAL_PAGE));
		// A replay is also how the hub tells us it has fewer events than we cached
		// (a fresh session): rebuilding from the merge keeps the transcript honest.
		rebuildTranscript(botId);
		scheduleRender();
		renderTelemetry();
		refreshQueue();
		updateHeader();
	} else if (type === 'telemetry') {
		const current = state.telemetry.get(botId) ?? {};
		if ('live' in event) current.live = event.live as { tps: number | null; stale: boolean } | null;
		if (event.turn) {
			// A finished turn replaces the live rate with its average.
			current.live = null;
			current.turn = event.turn as NonNullable<typeof current.turn>;
		}
		if (typeof event.contextUsed === 'number' && event.contextUsed > 0) current.contextUsed = event.contextUsed;
		const model = event.model as { provider?: unknown; id?: unknown } | undefined;
		if (model && typeof model.provider === 'string' && typeof model.id === 'string') {
			current.model = { provider: model.provider, id: model.id };
		}
		state.telemetry.set(botId, current);
		if (!silent) renderTelemetry();
	} else if (type === 'queue') {
		state.queues.set(botId, {
			steering: Array.isArray(event.steering) ? (event.steering as string[]) : [],
			followUp: Array.isArray(event.followUp) ? (event.followUp as string[]) : [],
		});
		if (!silent) refreshQueue();
	} else if (type === 'user') {
		// A message we just sent: follow it to the bottom even if the reader had
		// scrolled up while the previous turn streamed. A silent fold (replay, or
		// paging history back in) must not yank the viewport around.
		if (!silent) stickToBottom = true;
		const images = Array.isArray(event.images)
			? (event.images as { src?: unknown; mimeType?: unknown }[])
					.filter((image) => typeof image?.src === 'string')
					.map((image) => ({ src: String(image.src), mimeType: typeof image.mimeType === 'string' ? image.mimeType : undefined }))
			: [];
		const echoText = String(event.text || '');
		// Our own optimistic bubble confirmed: swap in the stored image URLs. Search
		// backwards instead of peeking at the tail, because a queued message can end up
		// above an assistant bubble that started streaming in between - peeking only at
		// the last item missed it and pushed the same message a second time.
		let optimistic = -1;
		for (let index = items.length - 1; index >= 0; index--) {
			const item = items[index];
			if (item.kind === 'user' && item.pending === true && item.text === echoText) {
				optimistic = index;
				break;
			}
		}
		if (optimistic >= 0) {
			items[optimistic] = { kind: 'user', text: echoText, ...(images.length ? { images } : {}) };
			state.items.set(botId, items);
			if (!silent) scheduleRender();
		} else {
			pushItem({ kind: 'user', text: echoText, ...(images.length ? { images } : {}) }, botId, silent);
		}
	} else if (type === 'status') {
		// A replayed status is history: folding it in would leave the header showing
		// whatever state the bot had when that event was logged.
		if (!silent) {
			const bot = activeBot();
			const next = toBotStatus(event.status);
			if (bot && next) {
				bot.status = next;
				// The hub puts the failure reason on the event; without this the reason
				// never reached the screen.
				if (typeof event.error === 'string' && event.error) bot.lastError = event.error;
				else if (next === 'running' || next === 'starting') bot.lastError = undefined;
			}
			if (next && ['completed', 'failed', 'cancelled', 'stale'].includes(next)) {
				state.queues.delete(botId);
				refreshQueue();
				// The run is over: a card still "generating" will never become a tool.
				if (dropGeneratingTools(items)) state.items.set(botId, items);
			}
			// The run ending also folds the last thinking block.
			scheduleRender();
			updateHeader();
			void refreshBotsOnly();
		}
	} else if (type === 'message') {
		const message = event.message as Record<string, unknown> | undefined;
		if (!message) return;
		const role = String(message.role || '');
		if (role !== 'assistant') return;
		const text = contentText(message);
		const thinking = contentThinking(message);
		const last = items[items.length - 1];
		// The catch-up copy of a streaming message is its own bubble; only real
		// updates merge into the message they belong to.
		if (last && last.kind === 'assistant' && event.partial !== true) {
			last.text = text || last.text;
			last.thinking = thinking || last.thinking;
		} else {
			items.push({ kind: 'assistant', text, thinking });
		}
		// The message is finished. With no tool call in it, any card left in the
		// "generating" state is a leftover (the turn stopped before the tool ran).
		if (event.partial !== true && message.stopReason !== 'toolUse') {
			dropGeneratingTools(items);
		}
		state.items.set(botId, items);
		if (!silent) scheduleRender();
	} else if (type === 'delta') {
		const kind = String(event.kind || '');
		const delta = String(event.delta || '');
		let last = items[items.length - 1];
		if (!last || last.kind !== 'assistant') {
			items.push({ kind: 'assistant', text: '', thinking: '' });
			last = items[items.length - 1];
		}
		if (last.kind === 'assistant') {
			if (kind === 'text') last.text += delta;
			else if (kind === 'thinking') last.thinking += delta;
		}
		// Arguments of the call the model is writing: counted on the card the toolcall
		// frame already put there (the most recent one still generating).
		if (kind === 'tool-args') addToolArgsChars(items, delta.length);
		state.items.set(botId, items);
		if (!silent) scheduleRender();
	} else if (type === 'toolcall') {
		// The model has named a tool call and is writing its arguments. Put the card on
		// screen now: without it the transcript sits still for as long as the arguments
		// take (seconds, for a bot_message), and the tool only shows up once it is done.
		applyToolCallFrame(items, {
			phase: String(event.phase || 'start'),
			callId: String(event.callId || ''),
			name: typeof event.name === 'string' ? event.name : undefined,
			at: typeof event.at === 'string' ? Date.parse(event.at) : undefined,
		});
		state.items.set(botId, items);
		if (!silent) scheduleRender();
	} else if (type === 'tool') {
		const phase = String(event.phase || 'start');
		// A card created for the argument stream (same callId) is taken over here, never
		// duplicated, and the tool's own clock starts at the real start.
		const tool = applyToolEvent(items, {
			phase,
			callId: String(event.callId || ''),
			name: String(event.name || 'tool'),
			args: event.args,
			at: typeof event.at === 'string' ? Date.parse(event.at) : undefined,
		});
		if (phase === 'update' && event.output) tool.output = String(event.output);
		if (phase === 'end') {
			if (event.output) tool.output = String(event.output);
			tool.isError = event.isError === true;
			if (typeof event.durationMs === 'number') tool.durationMs = event.durationMs;
		}
		state.items.set(botId, items);
		if (!silent) scheduleRender();
	} else if (type === 'approval') {
		const approval = event.approval as Approval | undefined;
		if (!approval) return;
		const records = items as Item[];
		for (let i = records.length - 1; i >= 0; i--) {
			const item = records[i];
			if (item.kind === 'approval' && item.approval.id === approval.id) {
				item.approval = approval;
				if (approval.state !== 'pending') item.decided = approval.state === 'allowed' ? 'allowed' : 'denied';
				state.items.set(botId, records);
				if (!silent) scheduleRender();
				return;
			}
		}
		records.push({ kind: 'approval', approval });
		state.items.set(botId, records);
		if (!silent) scheduleRender();
	} else if (type === 'notice') {
		pushItem({ kind: 'notice', level: String(event.level || 'info'), text: String(event.text || '') }, botId, silent);
	}
}

function contentText(message: Record<string, unknown>): string {
	const content = message.content;
	if (!Array.isArray(content)) return String(message.text || '');
	return content
		.map((block) => (block && typeof block === 'object' && (block as { type?: string }).type === 'text' ? String((block as { text?: string }).text || '') : ''))
		.join('');
}

function contentThinking(message: Record<string, unknown>): string {
	const content = message.content;
	if (!Array.isArray(content)) return '';
	return content
		.map((block) => (block && typeof block === 'object' && (block as { type?: string }).type === 'thinking' ? String((block as { thinking?: string }).thinking || '') : ''))
		.join('');
}

// ── data refresh ───────────────────────────────────────────────────────────
async function refresh(deep = false): Promise<void> {
	try {
		const [bots, approvals] = await Promise.all([api<Bot[]>('/api/bots'), api<Approval[]>('/api/bots/approvals')]);
		state.refreshFailures = 0;
		setConnection(navigator.onLine === false ? 'offline' : 'ok');
		state.bots = bots;
		state.approvals = approvals;
		// The open bot is on screen, so it is read: without this a live `updatedAt`
		// bump would leave the row flagged "unread" while the user stares at it.
		const open = state.activeId ? bots.find((bot) => bot.id === state.activeId) : undefined;
		if (open) markBotSeen(open.id, open.updatedAt);
		renderSidebar();
		updateHeader();
		if (deep && state.activeId) {
			const list = await api<Record<string, unknown>[]>(`/api/bots/${state.activeId}/events?limit=${INITIAL_PAGE}`);
			replay(list);
		}
	} catch {
		// Two failures in a row is no longer "a blip": say so instead of showing the
		// last known state as if it were live.
		state.refreshFailures += 1;
		setConnection(navigator.onLine === false ? 'offline' : state.refreshFailures >= 2 ? 'degraded' : state.connection);
	}
}

/** Connection banner above the composer; the header pill follows it too. */
function setConnection(next: 'ok' | 'degraded' | 'offline'): void {
	const previous = state.connection;
	// "Reconnected" only when something was actually lost, and at most once per 10s:
	// a flapping link must not flash a banner on every poll.
	if (previous !== 'ok' && next === 'ok' && Date.now() - state.reconnectedShownAt > 10_000) {
		state.reconnectedUntil = Date.now() + 2000;
		state.reconnectedShownAt = Date.now();
	}
	state.connection = next;
	renderConnectionBar();
	updateHeader();
}

function renderConnectionBar(): void {
	const bar = document.getElementById('bv-conn-bar');
	if (!bar) return;
	const reconnected = Date.now() < state.reconnectedUntil;
	if (state.connection === 'offline') {
		bar.textContent = 'Offline — check your network';
		bar.hidden = false;
		bar.className = 'bv-conn-bar offline';
	} else if (state.connection === 'degraded') {
		const attempts = state.refreshFailures;
		bar.textContent = attempts > 0 ? `Connection lost — retrying… (${attempts})` : 'Connection lost — retrying…';
		bar.hidden = false;
		bar.className = 'bv-conn-bar degraded';
	} else if (reconnected) {
		bar.textContent = 'Reconnected';
		bar.hidden = false;
		bar.className = 'bv-conn-bar ok';
		window.setTimeout(() => {
			if (Date.now() >= state.reconnectedUntil) renderConnectionBar();
		}, 2100);
	} else {
		bar.hidden = true;
		bar.textContent = '';
	}
}

/** A silent socket is a broken socket: the hub pings, so 60s of silence is stale. */
function noteConnectionFromSocket(): void {
	if (navigator.onLine === false) {
		if (state.connection !== 'offline') setConnection('offline');
		return;
	}
	if (state.connection === 'ok') return;
	state.refreshFailures = 0;
	setConnection('ok');
}

async function refreshBotsOnly(): Promise<void> {
	try {
		state.bots = await api<Bot[]>('/api/bots');
		renderSidebar();
	} catch {
		/* ignore */
	}
}

/**
 * Live frames are also logged by the hub, so keeping them makes the cached list
 * stay a contiguous window ending at the newest event - which is what the paging
 * offset is measured against. Synthetic frames (telemetry, catch-up partials) are
 * never in the log and deltas are filtered out of every replay, so they are skipped.
 */
function rememberLiveEvent(event: Record<string, unknown>): void {
	const id = state.activeId;
	if (!id) return;
	const list = state.eventsAll.get(id);
	if (!list) return;
	const type = String(event.type || '');
	if (type === 'replay' || type === 'delta') return;
	// Live rate frames (with `live`) are broadcast only and never written to the log;
	// the telemetry records that carry a turn or a context figure are logged, and the
	// server counts them when paging. Keeping the logged ones keeps our offset honest.
	if (type === 'telemetry' && 'live' in event) return;
	if (type === 'message' && event.partial === true) return;
	list.push(event);
}

function replay(events: Record<string, unknown>[]): void {
	const id = state.activeId;
	if (!id) return;
	state.eventsAll.set(id, events);
	state.eventsDone.set(id, events.length < INITIAL_PAGE);
	// Same quiet fold as the batched WS replay: one paint at the end.
	rebuildTranscript(id);
}

// ── modals ─────────────────────────────────────────────────────────────────
function buildModal(): void {
	const modal = el('div', 'bots-modal');
	modal.id = 'bots-modal';
	modal.hidden = true;
	const card = el('div', 'bots-modal-card');
	const head = el('div', 'bots-modal-head');
	const title = el('span');
	title.id = 'bots-modal-title';
	const close = el('button', 'btn');
	close.innerHTML = icon('close', 'width="14" height="14"');
	close.title = 'Close';
	close.onclick = () => closeModal();
	head.append(title, close);
	const body = el('div', 'bots-modal-body');
	body.id = 'bots-modal-body';
	card.append(head, body);
	modal.appendChild(card);
	modal.onclick = (event) => {
		if (event.target === modal) closeModal();
	};
	document.body.appendChild(modal);
}

function openModal(title: string): HTMLElement {
	const modal = document.getElementById('bots-modal') as HTMLElement | null;
	const heading = document.getElementById('bots-modal-title');
	const body = document.getElementById('bots-modal-body');
	if (!modal || !body) throw new Error('modal missing');
	if (heading) heading.textContent = title;
	body.textContent = '';
	modal.hidden = false;
	return body;
}

function closeModal(): void {
	const modal = document.getElementById('bots-modal') as HTMLElement | null;
	if (modal) modal.hidden = true;
}

// ── per-bot configuration dialog ───────────────────────────────────────────

type ConfigLists = { skills: string[]; extensions: string[]; packages: string[] };

type BotOverrides = {
	inheritGlobal?: boolean;
	/** Never send image content to the model (images.blockImages in its settings). */
	blockImages?: boolean;
	system?: string;
	skills?: string[];
	extensions?: string[];
	packages?: string[];
	tools?: { allow?: string[]; deny?: string[] };
};

type BotConfigResponse = {
	instance: {
		id: string;
		title: string;
		task?: string;
		model?: { provider?: string; id?: string; thinking?: string };
		runtimeMode?: string;
		overrides: BotOverrides | null;
	};
	template: {
		id: string;
		name: string;
		manifest: ConfigLists & { tools: { allow?: string[]; deny?: string[] } | null; hasSystem: boolean; systemLength: number };
	} | null;
	config: {
		global: ConfigLists & { inherited: boolean };
		project: ConfigLists & { inherited: boolean; path?: string; sources?: string[] };
		template: ConfigLists;
		instance: BotOverrides | null;
		effective: ConfigLists & { tools?: { allow?: string[] }; systemLength?: number };
		/** Everything a picker can offer: library + universal/project/template/instance. */
		candidates?: ConfigLists;
	};
};

/** One titled box in the dialog. */
function configSection(title: string, note?: string): HTMLElement {
	const wrap = el('section', 'bv-config-section');
	const head = el('div', 'bv-config-head');
	head.appendChild(el('span', 'bv-config-title', title));
	if (note) head.appendChild(el('span', 'bv-config-note', note));
	wrap.appendChild(head);
	return wrap;
}

/** Read-only list of resolved entries, each chip keeping the full value in its tooltip. */
function configChips(values: string[], emptyText = 'none'): HTMLElement {
	const wrap = el('div', 'bv-config-chips');
	if (values.length === 0) {
		wrap.appendChild(el('span', 'bv-config-empty', emptyText));
		return wrap;
	}
	for (const value of values) {
		const label = value.replace(/^.*\/library\//, '').replace(/^.*\/(skills|extensions|prompts)\//, '');
		const chip = el('span', 'bv-config-chip', label);
		chip.title = value;
		wrap.appendChild(chip);
	}
	return wrap;
}

function configToggle(label: string, checked: boolean, hint: string): { row: HTMLElement; input: HTMLInputElement } {
	const row = el('label', 'bv-check bv-config-row');
	const input = document.createElement('input');
	input.type = 'checkbox';
	input.checked = checked;
	const text = el('span', undefined, label);
	text.title = hint;
	row.append(input, text);
	return { row, input };
}

/** One-entry-per-line editor; the getter trims, drops blanks and de-duplicates. */
function configListField(label: string, values: string[], placeholder: string): { wrap: HTMLElement; value: () => string[] } {
	const wrap = el('div', 'bv-field');
	wrap.appendChild(el('label', 'bv-label', label));
	const area = el('textarea', 'bv-textarea');
	area.rows = Math.min(8, Math.max(2, values.length + 1));
	area.value = values.join('\n');
	area.placeholder = placeholder;
	wrap.appendChild(area);
	return {
		wrap,
		value: () => splitLines(area.value),
	};
}

/** Absolute paths read better as their last two segments ("foo", "skills/foo"). */
function chipLabel(value: string): string {
	if (!value.includes('/')) return value;
	const parts = value.split('/').filter(Boolean);
	return parts.slice(-1)[0] || value;
}

/**
 * A row of toggleable chips: one button per candidate, the checked ones carry an
 * accent ring and a tick. `get()` keeps the candidates' own order so the payload is
 * stable; `add()` appends a value that is not a candidate (a hand-typed path).
 */
function configCheckChips(
	items: string[],
	selected: Set<string>,
	onChange: () => void,
	badges?: Map<string, string>,
): { element: HTMLElement; get: () => string[]; add: (value: string) => void } {
	const wrap = el('div', 'bv-config-chips');
	const order = [...items];
	const set = new Set(selected);
	const chipFor = (value: string, forcedBadge?: string): HTMLElement => {
		const chip = el('button', 'bv-config-chip');
		chip.type = 'button';
		chip.title = value;
		chip.appendChild(el('span', 'bv-chip-label', chipLabel(value)));
		const badge = forcedBadge ?? badges?.get(value);
		if (badge) chip.appendChild(el('span', 'bv-chip-badge', badge));
		chip.classList.toggle('on', set.has(value));
		chip.onclick = (event) => {
			event.preventDefault();
			if (set.has(value)) set.delete(value);
			else set.add(value);
			chip.classList.toggle('on', set.has(value));
			onChange();
		};
		return chip;
	};
	for (const item of order) wrap.appendChild(chipFor(item));
	return {
		element: wrap,
		get: () => order.filter((value) => set.has(value)),
		add: (value: string) => {
			const entry = value.trim();
			if (!entry) return;
			if (!order.includes(entry)) {
				order.push(entry);
				// A hand-typed value is not in any layer, so it is labelled as such.
				wrap.appendChild(chipFor(entry, 'custom'));
			}
			set.add(entry);
			const chips = wrap.querySelectorAll('button.bv-config-chip');
			const index = order.indexOf(entry);
			chips[index]?.classList.add('on');
			onChange();
		},
	};
}

/** Textbox + Add: for paths and package specs that are not in the candidate list. */
function configAddRow(placeholder: string, onAdd: (value: string) => void): HTMLElement {
	const row = el('div', 'bv-chip-add');
	const input = el('input', 'bv-input');
	input.placeholder = placeholder;
	const add = el('button', 'btn', 'Add');
	const submit = (): void => {
		const value = input.value.trim();
		if (!value) return;
		onAdd(value);
		input.value = '';
	};
	add.onclick = submit;
	input.onkeydown = (event) => {
		if (event.key !== 'Enter') return;
		event.preventDefault();
		submit();
	};
	row.append(input, add);
	return row;
}

/** Where a candidate comes from; the first matching layer wins. */
function configBadges(
	kind: 'skills' | 'extensions' | 'packages',
	data: BotConfigResponse,
): Map<string, string> {
	const layers = data.config;
	const template = new Set(layers.template[kind] || []);
	const project = new Set(layers.project[kind] || []);
	const global = new Set(layers.global[kind] || []);
	const library = new Set<string>();
	if (kind === 'skills') for (const skill of state.catalog?.skills ?? []) library.add(skill.path);
	if (kind === 'extensions') for (const extension of state.catalog?.extensions ?? []) library.add(extension.path ?? extension.id);
	const badges = new Map<string, string>();
	for (const value of layers.candidates?.[kind] ?? []) {
		if (template.has(value)) badges.set(value, 'template');
		else if (project.has(value)) badges.set(value, value.includes('/.claude/') ? '.claude' : 'project');
		else if (global.has(value)) badges.set(value, 'global');
		else if (library.has(value)) badges.set(value, 'library');
		else badges.set(value, 'custom');
	}
	return badges;
}

/** Only the fields the user actually touched are sent. */
function sameList(a: string[], b: string[]): boolean {
	return a.length === b.length && a.every((entry, index) => entry === b[index]);
}

/** A library ref resolves to `<root>/library/<kind>/<ref>`, so compare the tail. */
function unlibrary(value: string, kind: 'skills' | 'extensions'): string {
	return value.replace(new RegExp(`^.*/library/${kind}/`), '');
}

/** Every configured entry present on disk? Extra (inherited) ones are fine. */
function covers(configured: string[], actual: string[], kind: 'skills' | 'extensions'): boolean {
	const present = new Set(actual.map((entry) => unlibrary(entry, kind)));
	return configured.every((entry) => present.has(unlibrary(entry, kind)));
}

async function maybeRestartBot(id: string): Promise<void> {
	if (!confirm('需要重启该 bot 才会生效，是否现在重启？')) return;
	try {
		await api(`/api/bots/${id}/abort`, { method: 'POST', body: JSON.stringify({ cascade: false }) });
		await api(`/api/bots/${id}/resume`, { method: 'POST' });
		pushItem({ kind: 'notice', level: 'info', text: 'Bot restarted to pick up the new configuration.' });
	} catch (error) {
		setComposerError(error instanceof Error ? error.message : String(error));
	}
	await refresh();
}

async function openBotSettings(): Promise<void> {
	const id = state.activeId;
	if (!id) return;
	const body = openModal('Bot settings');
	body.appendChild(el('div', 'bv-config-empty', 'Loading…'));
	let data: BotConfigResponse;
	try {
		// The model / thinking pickers come from the catalog.
		await ensureCatalog().catch(() => null);
		data = await api<BotConfigResponse>(`/api/bots/${id}/config`);
	} catch (error) {
		body.textContent = '';
		body.appendChild(el('div', 'bv-notice bv-notice-error', error instanceof Error ? error.message : String(error)));
		return;
	}
	renderBotSettings(body, id, data);
}

function renderBotSettings(body: HTMLElement, id: string, data: BotConfigResponse): void {
	body.textContent = '';
	const template = data.template?.manifest;
	const overrides = data.instance.overrides || {};
	const layers = data.config;
	// What the editors start from: the instance's own value when it has one, else the
	// template's. Saving only sends the fields whose text no longer matches.
	const baseSkills = overrides.skills ?? template?.skills ?? [];
	const baseExtensions = overrides.extensions ?? template?.extensions ?? [];
	const basePackages = overrides.packages ?? template?.packages ?? [];
	const baseAllow = overrides.tools?.allow ?? template?.tools?.allow ?? [];
	const baseDeny = overrides.tools?.deny ?? template?.tools?.deny ?? [];
	const baseSystem = overrides.system ?? '';
	const baseInheritGlobal = overrides.inheritGlobal === true;
	const baseBlockImages = overrides.blockImages === true;
	const baseProject = layers.project.inherited;

	// ── basics ──
	const basics = configSection('Basics', data.template ? `template: ${data.template.name}` : 'template missing');
	const nameField = el('div', 'bv-field');
	nameField.appendChild(el('label', 'bv-label', 'Name (role)'));
	const nameInput = el('input', 'bv-input');
	nameInput.value = data.instance.title;
	nameField.appendChild(nameInput);
	basics.appendChild(nameField);
	const taskField = el('div', 'bv-field');
	taskField.appendChild(el('label', 'bv-label', 'Current task'));
	const taskText = el('div', 'bv-config-note', data.instance.task?.trim() || 'none');
	taskText.title = 'Set by bot_create / bot_message with a task; not editable here';
	taskField.appendChild(taskText);
	basics.appendChild(taskField);
	body.appendChild(basics);

	// ── global layer ──
	const globalSection = configSection('Global (host ~/.pi/agent)', layers.global.inherited ? 'inherited' : 'not inherited');
	globalSection.appendChild(configChips(layers.global.skills, 'no global skills'));
	globalSection.appendChild(configChips(layers.global.extensions, 'no global extensions'));
	globalSection.appendChild(configChips(layers.global.packages, 'no global packages'));
	const inheritGlobal = configToggle('Inherit global skills / extensions / packages', layers.global.inherited, 'Appended after this bot\'s own lists');
	globalSection.appendChild(inheritGlobal.row);
	body.appendChild(globalSection);

	// ── project layer ──
	const projectSection = configSection('Project .pi', layers.project.path || '');
	projectSection.appendChild(configChips([...layers.project.skills, ...layers.project.extensions, ...layers.project.packages], 'nothing in the project .pi'));
	const inheritProject = configToggle('Inherit project .pi resources', layers.project.inherited, 'Lets the bot read the project\'s own .pi context');
	projectSection.appendChild(inheritProject.row);
	body.appendChild(projectSection);

	// ── template layer (read only) ──
	const templateSection = configSection('Template', data.template ? data.template.name : 'none');
	templateSection.appendChild(configChips(layers.template.skills, 'no skills'));
	templateSection.appendChild(configChips(layers.template.extensions, 'no extensions'));
	templateSection.appendChild(configChips(layers.template.packages, 'no packages'));
	body.appendChild(templateSection);

	// ── instance layer (editable) ──
	// The pickers start from what the bot actually gets: its own overrides, else the
	// template, plus the layers it inherits - so nothing that is in effect looks
	// unchecked.
	const candidates = layers.candidates ?? { skills: [], extensions: [], packages: [] };
	const initialSelection = (kind: 'skills' | 'extensions' | 'packages'): string[] => {
		const own = overrides[kind];
		const base = own ?? (kind === 'skills' ? baseSkills : kind === 'extensions' ? baseExtensions : basePackages);
		const extra = [
			...(baseInheritGlobal ? layers.global[kind] : []),
			...(baseProject ? layers.project[kind] : []),
		];
		return [...new Set([...(base || []), ...extra])];
	};
	const instanceSection = configSection('This bot', 'tick what this bot should have; badges show where it comes from');
	const makePicker = (kind: 'skills' | 'extensions' | 'packages', label: string, placeholder: string) => {
		const selected = new Set(initialSelection(kind));
		const field = el('div', 'bv-field');
		field.appendChild(el('label', 'bv-label', label));
		const chips = configCheckChips(candidates[kind] ?? [], selected, () => {}, configBadges(kind, data));
		field.appendChild(chips.element);
		field.appendChild(configAddRow(placeholder, (value) => chips.add(value)));
		return { field, chips, initial: [...selected].sort() };
	};
	const skillsPicker = makePicker('skills', 'Skills', 'path or library id, e.g. /repo/.claude/skills/foo');
	const extensionsPicker = makePicker('extensions', 'Extensions', 'builtin:todo or /path/to/ext.js');
	const packagesPicker = makePicker('packages', 'Packages', 'npm:pi-something');
	instanceSection.append(skillsPicker.field, extensionsPicker.field, packagesPicker.field);
	body.appendChild(instanceSection);

	// ── effective (read only) ──
	const effectiveSection = configSection('In effect now', 'read from the bot\'s agent dir');
	effectiveSection.appendChild(configChips(layers.effective.skills, 'no skills'));
	effectiveSection.appendChild(configChips(layers.effective.extensions, 'no extensions'));
	effectiveSection.appendChild(configChips(layers.effective.packages, 'no packages'));
	// "Applied" means every configured entry is on disk; inherited extras are fine.
	const expectedSkills = [...baseSkills, ...(baseInheritGlobal ? layers.global.skills : [])];
	const expectedExtensions = [...baseExtensions, ...(baseInheritGlobal ? layers.global.extensions : [])];
	const inSync = covers(expectedSkills, layers.effective.skills, 'skills') && covers(expectedExtensions, layers.effective.extensions, 'extensions');
	const syncNote = el('div', `bv-config-status ${inSync ? 'ok' : 'warn'}`);
	syncNote.textContent = inSync ? '✓ matches the configuration above' : '⚠ differs from the configuration (restart the bot to apply)';
	effectiveSection.appendChild(syncNote);
	body.appendChild(effectiveSection);

	// ── behaviour ──
	const behaviour = configSection('Behaviour');
	const systemField = el('div', 'bv-field');
	systemField.appendChild(
		el('label', 'bv-label', template?.hasSystem ? `System prompt (template has one, ${template.systemLength} chars)` : 'System prompt'),
	);
	const systemArea = el('textarea', 'bv-textarea');
	systemArea.rows = 5;
	systemArea.value = baseSystem;
	systemArea.placeholder = template?.hasSystem ? 'Leave empty to keep the template system prompt' : 'Optional system prompt for this bot';
	systemField.appendChild(systemArea);
	behaviour.appendChild(systemField);
	const allowField = configListField('Tools allow (one per line)', baseAllow, 'read\ngrep');
	const denyField = configListField('Tools deny (one per line)', baseDeny, 'write');
	behaviour.append(allowField.wrap, denyField.wrap);
	const modeField = el('div', 'bv-field');
	modeField.appendChild(el('label', 'bv-label', 'Approval mode'));
	const modeSelect = el('select', 'bv-input');
	for (const [value, label] of [
		['supervised', 'supervised — ask for risky tools'],
		['parent-supervised', 'parent-supervised — the parent bot decides'],
		['full-access', 'full-access — never ask'],
	] as const) {
		modeSelect.appendChild(new Option(label, value));
	}
	modeSelect.value = data.instance.runtimeMode || 'supervised';
	modeSelect.onchange = () => void setApprovalMode(modeSelect.value as RuntimeMode);
	modeField.appendChild(modeSelect);
	behaviour.appendChild(modeField);
	const blockImages = configToggle(
		'Block images (never send image content to the model)',
		baseBlockImages,
		'Turn this on when the model does not accept images, or when the history already contains images that make every request fail.',
	);
	behaviour.appendChild(blockImages.row);
	body.appendChild(behaviour);

	// ── model / thinking ──
	const modelSection = configSection('Model');
	const currentModel = activeModel();
	const modelSelect = el('select', 'bv-input');
	for (const entry of (state.catalog?.models ?? []).filter((entry) => !/pro/i.test(entry.model))) {
		modelSelect.appendChild(new Option(`${entry.provider}/${entry.model}`, `${entry.provider}\u0000${entry.model}`));
	}
	if (currentModel) modelSelect.value = `${currentModel.provider}\u0000${currentModel.id}`;
	modelSelect.onchange = () => {
		const [provider, model] = modelSelect.value.split('\u0000');
		if (provider && model) void switchModel(provider, model).then(() => openBotSettings());
	};
	const thinkingSelect = el('select', 'bv-input');
	for (const level of THINKING_LEVELS) thinkingSelect.appendChild(new Option(level, level));
	thinkingSelect.value = data.instance.model?.thinking || 'off';
	thinkingSelect.onchange = () => void switchThinking(thinkingSelect.value).then(() => openBotSettings());
	const modelRow = el('div', 'bv-config-row');
	modelRow.append(modelSelect, thinkingSelect);
	modelSection.appendChild(modelRow);
	if ((state.catalog?.models ?? []).length === 0) modelSection.appendChild(el('div', 'bv-config-empty', 'Catalog not loaded yet'));
	body.appendChild(modelSection);

	// ── footer ──
	const footer = el('div', 'bv-config-actions');
	const syncBtn = el('button', 'btn', 'Sync from template');
	syncBtn.title = 'Discard this bot\'s overrides and follow its template';
	const overwriteBtn = el('button', 'btn', 'Overwrite template');
	overwriteBtn.title = 'Write this bot\'s settings into its template';
	const saveBtn = el('button', 'btn primary', 'Save');
	const closeBtn = el('button', 'btn', 'Close');
	closeBtn.onclick = () => closeModal();

	// Template -> instance: the bot forgets its overrides and follows the template
	// (including prompt edits made there since the bot was created).
	syncBtn.onclick = () => {
		if (!confirm('Discard every override on this bot and follow the template? Only this bot changes - the template and other bots are untouched.')) return;
		syncBtn.disabled = true;
		void api<{ needsRestart?: boolean }>(`/api/bots/${id}/template/sync`, { method: 'POST' })
			.then(async (res) => {
				await refresh();
				await openBotSettings();
				if (res.needsRestart) await maybeRestartBot(id);
			})
			.catch((error) => setComposerError(error instanceof Error ? error.message : String(error)))
			.finally(() => {
				syncBtn.disabled = false;
			});
	};

	// Instance -> template: the settings become the template default. Say exactly which
	// bots that reaches - "other bots" alone left people guessing.
	overwriteBtn.onclick = () => {
		const name = data.template?.name ?? 'this template';
		const templateId = activeBot()?.templateId ?? data.template?.id;
		const siblings = state.bots.filter((bot) => bot.id !== id && bot.templateId === templateId);
		const names = siblings.slice(0, 5).map((bot) => bot.title);
		const more = siblings.length - names.length;
		const impact =
			siblings.length === 0
				? 'No other bot uses it.'
				: `These ${siblings.length} bot${siblings.length === 1 ? '' : 's'} use it and will pick the change up when they restart: ${names.join(', ')}${more > 0 ? ` and ${more} more` : ''}. Bots on other templates are not affected.`;
		if (!confirm(`Write this bot's settings into template 「${name}」? ${impact}`)) return;
		overwriteBtn.disabled = true;
		void api<{ templateName?: string }>(`/api/bots/${id}/template/overwrite`, { method: 'POST' })
			.then(async (res) => {
				const label = res.templateName ?? name;
				pushItem({
					kind: 'notice',
					level: 'info',
					text:
						siblings.length === 0
							? `Template updated: ${label} (no other bot uses it)`
							: `Template updated: ${label} — ${siblings.length} other bot${siblings.length === 1 ? '' : 's'} will pick it up on restart`,
				});
				await refresh();
				await openBotSettings();
			})
			.catch((error) => setComposerError(error instanceof Error ? error.message : String(error)))
			.finally(() => {
				overwriteBtn.disabled = false;
			});
	};
	saveBtn.onclick = () => {
		const patch: Record<string, unknown> = {};
		if (inheritGlobal.input.checked !== baseInheritGlobal) patch.inheritGlobal = inheritGlobal.input.checked;
		if (inheritProject.input.checked !== baseProject) patch.projectResources = inheritProject.input.checked ? 'inherit' : 'ignore';
		if (blockImages.input.checked !== baseBlockImages) patch.blockImages = blockImages.input.checked;
		// Only a selection that differs from what the bot already had becomes an
		// override; comparison is order-insensitive, the payload keeps chip order.
		const pickChanged = (picker: { chips: { get: () => string[] }; initial: string[] }): string[] | null => {
			const picked = picker.chips.get();
			return sameList([...picked].sort(), picker.initial) ? null : picked;
		};
		const skills = pickChanged(skillsPicker);
		if (skills) patch.skills = skills;
		const extensions = pickChanged(extensionsPicker);
		if (extensions) patch.extensions = extensions;
		const packages = pickChanged(packagesPicker);
		if (packages) patch.packages = packages;
		// An empty box means "leave the template prompt alone" unless there already is
		// an override, in which case clearing it removes that override.
		if (systemArea.value !== baseSystem) patch.system = systemArea.value;
		const allow = allowField.value();
		const deny = denyField.value();
		const tools: { allow?: string[]; deny?: string[] } = {};
		if (!sameList(allow, baseAllow)) tools.allow = allow;
		if (!sameList(deny, baseDeny)) tools.deny = deny;
		if (Object.keys(tools).length) patch.tools = tools;
		const newTitle = nameInput.value.trim();
		const rename = newTitle && newTitle !== data.instance.title ? newTitle : null;
		if (Object.keys(patch).length === 0 && !rename) {
			closeModal();
			return;
		}
		saveBtn.disabled = true;
		void (async () => {
			try {
				if (rename) await api('/api/bots/rename', { method: 'POST', body: JSON.stringify({ botId: id, title: rename }) });
				let needsRestart = false;
				if (Object.keys(patch).length) {
					const res = await api<{ needsRestart?: boolean }>(`/api/bots/${id}/config`, {
						method: 'POST',
						body: JSON.stringify(patch),
					});
					needsRestart = Boolean(res.needsRestart);
				}
				await refresh();
				await openBotSettings();
				if (needsRestart) await maybeRestartBot(id);
			} catch (error) {
				setComposerError(error instanceof Error ? error.message : String(error));
			} finally {
				saveBtn.disabled = false;
			}
		})();
	};
	footer.append(syncBtn, overwriteBtn, closeBtn, saveBtn);
	body.appendChild(footer);
}

async function ensureCatalog(): Promise<Catalog> {
	if (!state.catalog) state.catalog = await api<Catalog>('/api/bots/catalog');
	return state.catalog;
}

async function ensureTemplates(): Promise<Template[]> {
	state.templates = await api<Template[]>('/api/bots/templates');
	return state.templates;
}

// ── template editor ────────────────────────────────────────────────────────
async function openTemplates(): Promise<void> {
	const body = openModal('Bot templates');
	const [catalog, templates] = await Promise.all([ensureCatalog(), ensureTemplates()]);
	const list = el('div', 'bv-template-list');
	for (const template of templates) {
		const row = el('div', 'bv-template-row');
		row.appendChild(el('span', 'bv-template-name', template.manifest.name));
		row.appendChild(el('span', 'bv-template-desc', template.manifest.description || ''));
		const edit = el('button', 'btn', 'Edit');
		edit.onclick = () => renderTemplateForm(body, catalog, template);
		const copy = el('button', 'btn', 'Copy');
		copy.title = 'Duplicate this template';
		copy.onclick = () => {
			const clone = JSON.parse(JSON.stringify(template.manifest));
			clone.name = `${template.manifest.name} copy`;
			void api('/api/bots/templates', { method: 'POST', body: JSON.stringify({ manifest: clone }) })
				.then(() => openTemplates())
				.catch((error) => alert(error instanceof Error ? error.message : String(error)));
		};
		const del = el('button', 'btn danger', 'Delete');
		del.onclick = () => {
			if (!confirm(`Delete template ${template.manifest.name}?`)) return;
			void api(`/api/bots/templates/${template.id}`, { method: 'DELETE' }).then(() => openTemplates());
		};
		const actions = el('span', 'bv-template-actions');
		actions.append(edit, copy, del);
		row.appendChild(actions);
		list.appendChild(row);
	}
	if (templates.length === 0) list.appendChild(el('div', 'bots-empty', 'No templates yet'));
	body.appendChild(list);
	const actions = el('div', 'bv-template-actions');
	const create = el('button', 'btn primary', 'New template');
	create.onclick = () => renderTemplateForm(body, catalog, null);
	const exportBtn = el('button', 'btn', 'Export');
	exportBtn.title = 'Download templates + library as JSON';
	exportBtn.onclick = () => {
		void (async () => {
			try {
				const res = await fetch('/api/bots/export', { headers: { Authorization: `Bearer ${token()}` } });
				if (!res.ok) throw new Error(`HTTP ${res.status}`);
				const blob = await res.blob();
				const link = document.createElement('a');
				link.href = URL.createObjectURL(blob);
				link.download = `tmux-weblink-bots-${new Date().toISOString().slice(0, 10)}.json`;
				link.click();
				setTimeout(() => URL.revokeObjectURL(link.href), 2000);
			} catch (error) {
				alert(error instanceof Error ? error.message : String(error));
			}
		})();
	};
	const importBtn = el('button', 'btn', 'Import');
	importBtn.title = 'Restore templates from a JSON bundle';
	importBtn.onclick = () => {
		const file = document.createElement('input');
		file.type = 'file';
		file.accept = 'application/json,.json';
		file.onchange = () => {
			const picked = file.files?.[0];
			if (!picked) return;
			void (async () => {
				try {
					const bundle = JSON.parse(await picked.text());
					const result = await api<{ templates: number; files: number; skipped: number }>('/api/bots/import', {
						method: 'POST',
						body: JSON.stringify(bundle),
					});
					alert(`Imported ${result.templates} templates, ${result.files} library files (${result.skipped} kept)`);
					await openTemplates();
				} catch (error) {
					alert(error instanceof Error ? error.message : String(error));
				}
			})();
		};
		file.click();
	};
	actions.append(create, exportBtn, importBtn);
	body.appendChild(actions);
}

function checkboxList(
	title: string,
	entries: { id: string; label: string; hint?: string }[],
	selected: string[],
): { element: HTMLElement; get: () => string[] } {
	const wrap = el('div', 'bv-field');
	wrap.appendChild(el('label', 'bv-label', title));
	const grid = el('div', 'bv-check-grid');
	const boxes: { id: string; input: HTMLInputElement }[] = [];
	for (const entry of entries) {
		const label = el('label', 'bv-check');
		const input = document.createElement('input');
		input.type = 'checkbox';
		input.checked = selected.includes(entry.id);
		label.append(input, el('span', undefined, entry.label));
		if (entry.hint) label.title = entry.hint;
		grid.appendChild(label);
		boxes.push({ id: entry.id, input });
	}
	wrap.appendChild(grid);
	return { element: wrap, get: () => boxes.filter((b) => b.input.checked).map((b) => b.id) };
}

function renderTemplateForm(body: HTMLElement, catalog: Catalog, template: Template | null): void {
	body.textContent = '';
	const m: TemplateManifest = template ? JSON.parse(JSON.stringify(template.manifest)) : { name: 'new-bot', description: '' };

	const nameInput = el('input', 'bv-input');
	nameInput.value = m.name;
	nameInput.placeholder = 'Template name';
	const descInput = el('input', 'bv-input');
	descInput.value = m.description || '';
	descInput.placeholder = 'One line description';
	const systemArea = el('textarea', 'bv-textarea');
	systemArea.rows = 6;
	systemArea.value = m.system || '';
	systemArea.placeholder = 'System prompt for this bot (written to SYSTEM.md)';

	const skills = checkboxList(
		'Skills',
		catalog.skills.map((s) => ({ id: s.id, label: s.name, hint: s.description })),
		m.skills || [],
	);
	const extensions = checkboxList(
		'Extensions (Pi builtins + library)',
		catalog.extensions.map((e) => ({ id: e.id, label: `${e.name}${e.kind === 'builtin' ? ' (builtin)' : ''}`, hint: e.description })),
		(m.extensions || []).map((e) => e.replace(/^.*\//, '').replace(/\.(js|ts)$/, '')),
	);
	const prompts = checkboxList('Prompt templates', catalog.prompts.map((p) => ({ id: p.id, label: p.name })), m.prompts || []);
	const mcpSelect = el('select', 'bv-input');
	mcpSelect.appendChild(new Option('none', ''));
	for (const preset of catalog.mcp) mcpSelect.appendChild(new Option(preset.name, preset.id));
	if (m.mcp) mcpSelect.value = catalog.mcp.find((p) => JSON.stringify(p.servers) === JSON.stringify(m.mcp?.mcpServers))?.id || '';

	const toolsWrap = el('div', 'bv-field');
	toolsWrap.appendChild(el('label', 'bv-label', 'Tools (allow list; deny always blocks)'));
	const toolsGrid = el('div', 'bv-check-grid');
	const toolBoxes: { name: string; input: HTMLInputElement }[] = [];
	for (const tool of catalog.tools) {
		const label = el('label', 'bv-check');
		const input = document.createElement('input');
		input.type = 'checkbox';
		input.checked = (m.tools?.allow || []).includes(tool.name) || (!m.tools?.allow?.length && ['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash'].includes(tool.name));
		label.append(input, el('span', undefined, tool.name));
		toolsGrid.appendChild(label);
		toolBoxes.push({ name: tool.name, input });
	}
	toolsWrap.appendChild(toolsGrid);
	const denyInput = el('input', 'bv-input');
	denyInput.value = (m.tools?.deny || []).join(', ');
	denyInput.placeholder = 'Always deny (comma separated), e.g. bash, write';

	const packagesArea = el('textarea', 'bv-textarea');
	packagesArea.rows = 2;
	packagesArea.value = (m.packages || []).join('\n');
	packagesArea.placeholder = 'Pi packages, one per line (npm:@scope/pkg@1.2.3, git:..., ./path)';

	const modelSelect = el('select', 'bv-input');
	modelSelect.appendChild(new Option('default (Pi settings)', ''));
	for (const model of catalog.models) modelSelect.appendChild(new Option(`${model.provider}/${model.model}`, `${model.provider}\n${model.model}`));
	if (m.model?.provider && m.model?.id) modelSelect.value = `${m.model.provider}\n${m.model.id}`;

	const thinkingSelect = el('select', 'bv-input');
	for (const level of ['', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) thinkingSelect.appendChild(new Option(level || 'default', level));
	if (m.model?.thinking) thinkingSelect.value = m.model.thinking;

	const modeSelect = el('select', 'bv-input');
	// parent-supervised is a real mode the hub supports; auto-accept-edits was a dead
	// option (normaliseMode folded it back to supervised, so picking it did nothing).
	for (const mode of ['supervised', 'parent-supervised', 'full-access']) modeSelect.appendChild(new Option(mode, mode));
	modeSelect.value = m.permissions?.runtimeMode || 'supervised';

	const projectSelect = el('select', 'bv-input');
	projectSelect.appendChild(new Option('ignore project .pi (recommended)', 'ignore'));
	projectSelect.appendChild(new Option('inherit project .pi (needs trust)', 'inherit'));
	projectSelect.value = m.projectResources || 'ignore';

	const orchLabel = el('label', 'bv-check');
	const orchInput = document.createElement('input');
	orchInput.type = 'checkbox';
	orchInput.checked = Boolean(m.orchestrator);
	orchLabel.append(orchInput, el('span', undefined, 'Super bot: gets orchestration tools (create/abort/status child bots)'));

	const field = (label: string, node: HTMLElement): HTMLElement => {
		const wrap = el('div', 'bv-field');
		wrap.appendChild(el('label', 'bv-label', label));
		wrap.appendChild(node);
		return wrap;
	};

	body.append(
		field('Name', nameInput),
		field('Description', descInput),
		field('System prompt', systemArea),
		skills.element,
		extensions.element,
		prompts.element,
		field('MCP preset', mcpSelect),
		toolsWrap,
		field('Always deny tools', denyInput),
		field('Packages', packagesArea),
		field('Model', modelSelect),
		field('Thinking level', thinkingSelect),
		field('Approval mode', modeSelect),
		field('Project resources', projectSelect),
		orchLabel,
	);

	const save = el('button', 'btn primary', template ? 'Save template' : 'Create template');
	save.onclick = async () => {
		const [provider, modelId] = modelSelect.value.split('\n');
		const mcp = catalog.mcp.find((p) => p.id === mcpSelect.value);
		// Merge onto the existing manifest: fields the form does not edit survive.
		const manifest = buildTemplateManifest(template?.manifest ?? null, {
			name: nameInput.value,
			description: descInput.value,
			system: systemArea.value,
			skills: skills.get(),
			extensions: extensions.get(),
			prompts: prompts.get(),
			packagesText: packagesArea.value,
			mcpServers: mcp?.servers,
			allow: toolBoxes.filter((t) => t.input.checked).map((t) => t.name),
			denyText: denyInput.value,
			model: provider ? { provider, id: modelId, ...(thinkingSelect.value ? { thinking: thinkingSelect.value } : {}) } : undefined,
			runtimeMode: modeSelect.value,
			projectResources: projectSelect.value === 'inherit' ? 'inherit' : 'ignore',
			orchestrator: orchInput.checked,
		});
		try {
			await api('/api/bots/templates', {
				method: 'POST',
				body: JSON.stringify({ id: template?.id, manifest }),
			});
			closeModal();
			await openTemplates();
		} catch (error) {
			alert(error instanceof Error ? error.message : String(error));
		}
	};
	body.appendChild(save);
}

// ── new bot ────────────────────────────────────────────────────────────────
async function openNewBot(): Promise<void> {
	return openNewBotForPath('');
}

/** Open the new-bot dialog with the project path prefilled (folder "+" button). */
export async function openNewBotForPath(initialPath: string): Promise<void> {
	const body = openModal('New bot');
	const templates = await ensureTemplates();
	if (templates.length === 0) {
		body.appendChild(el('div', 'bots-empty', 'No templates yet — create one with “New template”.'));
		return;
	}
	const templateSelect = el('select', 'bv-input');
	for (const template of templates) templateSelect.appendChild(new Option(template.manifest.name, template.id));
	const titleInput = el('input', 'bv-input');
	titleInput.placeholder = 'Title (defaults to template name)';
	const pathInput = el('input', 'bv-input');
	pathInput.placeholder = '/path/to/project';
	const lastProject = initialPath || state.bots[0]?.projectPath || '';
	pathInput.value = lastProject;
	const isolation = el('select', 'bv-input');
	isolation.appendChild(new Option('shared — run in the project folder', 'shared'));
	isolation.appendChild(new Option('worktree — isolated git worktree', 'worktree'));

	body.append(
		fieldWrap('Template', templateSelect),
		fieldWrap('Title', titleInput),
		fieldWrap('Project path', pathInput),
		fieldWrap('Workspace', isolation),
	);
	const create = el('button', 'btn primary', 'Create bot');
	create.onclick = async () => {
		try {
			const created = await api<Bot>('/api/bots', {
				method: 'POST',
				body: JSON.stringify({
					templateId: templateSelect.value,
					title: titleInput.value.trim() || undefined,
					projectPath: pathInput.value.trim() || undefined,
					isolation: isolation.value,
				}),
			});
			closeModal();
			await refresh(true);
			await openBot(created.id);
		} catch (error) {
			alert(error instanceof Error ? error.message : String(error));
		}
	};
	body.appendChild(create);
}

function fieldWrap(label: string, node: HTMLElement): HTMLElement {
	const wrap = el('div', 'bv-field');
	wrap.appendChild(el('label', 'bv-label', label));
	wrap.appendChild(node);
	return wrap;
}

// ── inbox ──────────────────────────────────────────────────────────────────
async function openInbox(): Promise<void> {
	const body = openModal('Needs you');
	state.approvals = await api<Approval[]>('/api/bots/approvals');
	if (state.approvals.length === 0) {
		body.appendChild(el('div', 'bots-empty', 'Nothing waiting.'));
		return;
	}
	for (const approval of state.approvals) {
		const card = el('div', 'bv-approval');
		card.appendChild(el('div', 'bv-approval-tag', approval.botTitle));
		card.appendChild(el('div', 'bv-approval-title', approval.title));
		if (approval.message) {
			const detail = el('pre', 'bv-pre bv-approval-detail');
			detail.textContent = approval.message;
			card.appendChild(detail);
		}
		const reason = el('input', 'bv-reason');
		reason.placeholder = 'reason (optional)';
		reason.setAttribute('aria-label', 'Reason (optional)');
		const actions = el('div', 'bv-approval-actions');
		const allow = el('button', 'btn primary', 'Allow once');
		const deny = el('button', 'btn danger', 'Deny');
		const buttons = [allow, deny];
		const decide = async (value: boolean, pressed: HTMLButtonElement): Promise<void> => {
			const previous = pressed.textContent ?? '';
			for (const button of buttons) button.disabled = true;
			pressed.textContent = value ? 'Allowing…' : 'Denying…';
			try {
				await api(`/api/bots/${approval.botId}/approve`, {
					method: 'POST',
					body: JSON.stringify({ requestId: approval.id, allow: value, reason: reason.value || undefined }),
				});
				await refresh(true);
				await openInbox();
			} catch (error) {
				for (const button of buttons) button.disabled = false;
				pressed.textContent = previous;
				pushItem({ kind: 'notice', level: 'error', text: error instanceof Error ? error.message : String(error) });
			}
		};
		allow.onclick = () => void decide(true, allow);
		deny.onclick = () => void decide(false, deny);
		actions.append(reason, allow, deny);
		card.appendChild(actions);
		body.appendChild(card);
	}
}

// ── init ───────────────────────────────────────────────────────────────────
export function initBots(): void {
	if ((window as any).__botsInited) return;
	(window as any).__botsInited = true;
	buildView();
	wireSettingsEntries();
	(window as any).__openBot = openBot;
	// The Files tab starts in the folder of whatever the user is looking at.
	(window as any).__activeBotPath = (): string | null => activeBot()?.projectPath ?? null;
	// Clicking a terminal session leaves the bots view.
	document.addEventListener(
		'click',
		(event) => {
			const target = event.target as HTMLElement | null;
			if (!target) return;
			// Bot rows open their own view; only a real tmux session row returns to
			// the terminal. Defer so the row's own click handler runs first.
			if (target.closest('.session-item.bot-item')) return;
			if (target.closest('.session-item') && state.activeId) setTimeout(() => closeBot(), 0);
		},
		true,
	);
	// Esc interrupts the current run. Deliberately last in line: a dialog or the
	// suggestion list owns Escape while it is open, and anything outside the bots
	// view is not ours to handle.
	document.addEventListener('keydown', (event) => {
		if (event.key !== 'Escape' || event.defaultPrevented) return;
		if (document.getElementById('bots-view')?.hidden) return;
		if (escapeIsTaken()) return;
		const bot = activeBot();
		if (!bot || !['running', 'starting'].includes(bot.status)) return;
		event.preventDefault();
		void abortRun();
	});

	// The header has no close button: switching to Files (or opening a file) is
	// the other way out of the chat view, next to picking a session.
	document.addEventListener('click', (event) => {
		const target = event.target as HTMLElement | null;
		if (!target || !state.activeId) return;
		if (target.closest('#mode-files') || target.closest('.file-tree-item') || target.closest('.file-roots-list li')) {
			closeBot();
		}
	});
	(window as any).__botsReady = refresh(true);
	void (window as any).__botsReady;
	// The model list carries each model's context window; load it in the background
	// so the telemetry strip can size "ctx 655k / 1M" on first paint.
	void ensureCatalog()
		.then(() => {
			updateHeader();
			renderTelemetry();
		})
		.catch(() => {});
	state.pollTimer = window.setInterval(() => {
		if (!document.hidden) void refresh();
	}, 6000);
	window.addEventListener('beforeunload', () => window.clearInterval(state.pollTimer));
}
