import { initTerminal, type TerminalInitConfig, type TerminalInstance } from './terminal-core.js';
import { initBots, openNewBotForPath } from './bots-client.js';
import { icon } from '../lib/icons.js';
import { toggleOverlayMenu } from './menu.js';
import { clearLastView, readLastView, saveLastView } from './last-view.js';
import { botStatusColor as botStatusColorFromStatus } from './status-colors.js';
import type { BotInstance } from '../lib/bots/types.js';

declare global {
	interface Window {
		__TMUX_WEB_SHELL__?: TerminalInitConfig & { fsRoots: string[] };
	}
}

// ── Config ──

const shellCfg = window.__TMUX_WEB_SHELL__!;

// ── State ──

let currentTerminal: TerminalInstance | null = null;
let currentSession: string | null = null;
// Initialize from the injected scope: inside an agent page space
// (/a/:agentId/...) this is that agent's id, so machine-relative URLs,
// session-scoped APIs and the sidebar's "back to hub" entry work.
const scopeAgentId =
	typeof (window as any).__TMUX_WEB_SCOPE__?.agentId === 'string' ? (window as any).__TMUX_WEB_SCOPE__.agentId : null;
let currentAgentId: string | null = scopeAgentId;
(window as any).__tmuxWebScopeAgent = scopeAgentId;
let currentMode: 'sessions' | 'files' = 'sessions';
let currentFileDir = '';
let currentFilePath = '';
let currentFileContent = '';
let currentFileOriginal = '';

// Scope: when a remote (agent) session is open, session-scoped APIs (fs, git,
// processes) must target the agent's machine through the tunnel.
function apiPath(p: string): string {
	return currentAgentId ? '/a/' + encodeURIComponent(currentAgentId) + p : p;
}

// ── DOM refs ──

const sidebarContent = document.getElementById('sidebar-content')!;
const mainPlaceholder = document.getElementById('main-placeholder')!;
const terminalContainer = document.getElementById('terminal-container')!;
const fileEditor = document.getElementById('file-editor')!;
const fePath = document.getElementById('fe-path')!;
const feStatus = document.getElementById('fe-status')!;
const feContent = document.getElementById('fe-content') as HTMLTextAreaElement;
const feSave = document.getElementById('fe-save')!;
const feDelete = document.getElementById('fe-delete')!;
const feBack = document.getElementById('fe-back')!;
const feNewName = document.getElementById('fe-new-name') as HTMLInputElement;
const feNewBtn = document.getElementById('fe-new-btn')!;
const settingsBackdrop = document.getElementById('settings-backdrop')!;
const settingsPopover = document.getElementById('settings-popover')!;

// ── Mode switching ──

const sidebar = document.querySelector('.sidebar')!;

// ── Force-narrow layout toggle (settings popover) ──
const FORCE_NARROW_KEY = 'tmux-web-force-narrow';

function forceNarrowEnabled(): boolean {
	try { return localStorage.getItem(FORCE_NARROW_KEY) === '1'; } catch { return false; }
}

function applyForceNarrow(): void {
	document.documentElement.classList.toggle('force-narrow', forceNarrowEnabled());
	// If forced narrow, collapse the sidebar so the terminal gets full width,
	// like attach does on real narrow screens.
	if (forceNarrowEnabled() && isNarrow()) collapseSidebar();
}

function isNarrow(): boolean {
	if (forceNarrowEnabled()) return true;
	return window.matchMedia('(max-width: 640px)').matches;
}

// On phones the sidebar is an overlay drawer (CSS at <=767px); on wider screens
// the class is inert and the column stays put.
function setSidebarOpen(open: boolean): void {
	sidebar.classList.toggle('open', open);
	document.getElementById('sidebar-backdrop')?.classList.toggle('open', open);
}
function collapseSidebar() {
	if (isNarrow()) setSidebarOpen(false);
}
function expandSidebar() {
	setSidebarOpen(true);
}

document.getElementById('sidebar-backdrop')?.addEventListener('click', () => collapseSidebar());
window.addEventListener('keydown', (event) => {
	if (event.key === 'Escape' && isNarrow() && sidebar.classList.contains('open')) {
		event.stopPropagation();
		collapseSidebar();
	}
});
// The bots view lives in the browsers module; opening a bot should behave like
// opening a session and collapse the sidebar on narrow screens.
(window as any).__collapseSidebar = collapseSidebar;

document.getElementById('mode-sessions')!.addEventListener('click', () => { expandSidebar(); setMode('sessions'); });
document.getElementById('mode-files')!.addEventListener('click', () => { expandSidebar(); setMode('files'); });

function setMode(mode: 'sessions' | 'files') {
	currentMode = mode;
	document.querySelectorAll('.mode-btn').forEach((btn) => btn.classList.remove('active'));
	const btn = document.getElementById(mode === 'sessions' ? 'mode-sessions' : 'mode-files');
	if (btn) btn.classList.add('active');

	if (mode === 'sessions') {
		// Switching back from the files tab: the session payload may be
		// unchanged, but the sidebar currently shows the file tree — reset the
		// de-dupe fingerprint so the session list is forced to re-render.
		lastSidebarPayload = '';
		renderSessionList();
	} else {
		// The files tab replaces the list; coming back must not restore a bot group.
		expandedParentId = null;
		writeExpandedParent(null);
		lastSidebarPayload = '';
		renderFileRoots();
	}
}

// ── Sessions mode ──

let lastSidebarPayload = '';
let lastSidebarData: {
	recent?: { name: string }[];
	agents?: { agentId: string; sessions?: { name: string }[] }[];
} | null = null;

async function renderSessionList() {
	// While the Files tab is active the sidebar shows the file tree; the 10s
	// poll must not clobber it with the session list (which also made the
	// view look like it 'exited' the file editor).
	if (currentMode !== 'sessions') return;
	try {
		const res = await fetch('/api/sidebar/sessions');
		const data = await res.json();
		// The sidebar is polled every 10s; rebuilding the whole list on every
		// poll causes a visible flicker, so skip re-rendering when nothing changed.
		// Bots share the folder groups, so their state is part of the signature.
		const bots = (((window as any).__botsSnapshot || []) as { id: string; title: string; status: string; projectPath: string }[]).map(
			(bot) => [bot.id, bot.title, bot.status, bot.projectPath],
		);
		const payload = JSON.stringify({
			recent: data.recent,
			agents: data.agents,
			tombstones: data.tombstones,
			bots,
			// Which group is open decides which rows exist: without it, opening a group
			// would not repaint until some bot happened to change status.
			expanded: expandedParentId,
		});
		if (payload === lastSidebarPayload) return;
		lastSidebarPayload = payload;
		renderSidebarPayload(data);
	} catch {
		sidebarContent.innerHTML += '<div class="file-tree-empty">Failed to load sessions</div>';
	}

	// Wire up new session button (prefer the shared modal's openModal, which
	// expands the directory tree to the current session's path).
	const nsBtn = document.getElementById('ns-btn');
	if (nsBtn) nsBtn.addEventListener('click', () => {
		const open = (window as any).__openNewSessionModal;
		if (typeof open === 'function') open();
		else document.getElementById('new-session-modal')?.classList.add('open');
	});
	restoreActivityClasses();
}

/**
 * The one bot group (a parent and its sub-bots) that is open in the sidebar.
 *
 * Sub-bots are hidden by default: a folder with an orchestrator and a dozen workers is
 * unreadable otherwise. Opening one group closes the others - the accordion keeps the
 * list short - and the choice is remembered so a reload does not reshuffle the tree.
 */
const BOT_GROUP_EXPANDED_KEY = 'tmuxweb.bots.expandedParent';
let expandedParentId: string | null = readExpandedParent();

function readExpandedParent(): string | null {
	try {
		return localStorage.getItem(BOT_GROUP_EXPANDED_KEY) || null;
	} catch {
		return null;
	}
}

function writeExpandedParent(id: string | null): void {
	try {
		if (id) localStorage.setItem(BOT_GROUP_EXPANDED_KEY, id);
		else localStorage.removeItem(BOT_GROUP_EXPANDED_KEY);
	} catch {
		/* private mode: the group simply does not persist */
	}
}

/**
 * Open the group that contains `parentId` (or close every group with null).
 *
 * Called by the bots view when a bot is opened, so the sidebar always agrees with the
 * chat on screen. The payload fingerprint is reset as well: the group state is part of
 * it, and without that the poll would see "nothing changed" and skip the repaint.
 */
function setExpandedBotGroup(parentId: string | null): void {
	// Nothing changed: no fetch. A group that gains its first sub-bot still repaints
	// through the normal poll, because the bot snapshot is part of the fingerprint.
	if (parentId === expandedParentId) return;
	expandedParentId = parentId;
	writeExpandedParent(parentId);
	lastSidebarPayload = '';
	void renderSessionList();
}

(window as any).__setExpandedBotGroup = setExpandedBotGroup;

const SIDEBAR_GROUP_COLLAPSE_KEY = 'tmux-web-sidebar-group-collapsed';

function loadCollapsedGroups(): Set<string> {
	try {
		return new Set(JSON.parse(localStorage.getItem(SIDEBAR_GROUP_COLLAPSE_KEY) || '[]'));
	} catch {
		return new Set();
	}
}

function saveCollapsedGroups(set: Set<string>) {
	try {
		localStorage.setItem(SIDEBAR_GROUP_COLLAPSE_KEY, JSON.stringify([...set]));
	} catch {}
}

// Group label: the last path segment (current folder name); grow the tail
// until it is unique among all session paths so two same-named projects in
// different parents never share a header.
function sessionGroupLabel(path: string, allPaths: string[], home?: string): string {
	if (!path) return '…';
	const rel = home && (path === home || path.startsWith(home + '/')) ? '~' + path.slice(home.length) : path;
	const segs = rel.split('/').filter(Boolean);
	if (segs.length === 0) return path;
	for (let n = 1; n <= segs.length; n++) {
		const tail = segs.slice(-n).join('/');
		const clash = allPaths.some((p) => {
			if (!p || p === path) return false;
			const r2 = home && (p === home || p.startsWith(home + '/')) ? '~' + p.slice(home.length) : p;
			return r2.split('/').filter(Boolean).slice(-n).join('/') === tail;
		});
		if (!clash) return tail;
	}
	return rel;
}

// Local sessions clustered by working directory: one header per path (showing
// only the short tail, full path in the title) with plain session-name rows.
/** Only the fields a sidebar row renders, derived from the hub's own type. */
type SidebarBot = Pick<BotInstance, 'id' | 'title' | 'projectPath' | 'status' | 'parentBotId' | 'updatedAt'>;

/** Where bots-client.ts records "the user has opened this bot". */
const BOT_SEEN_KEY = 'tmuxweb.botSeen.';

/** Epoch ms of the last time this bot was opened, or 0 when never. */
function botSeenAt(id: string): number {
	try {
		const raw = localStorage.getItem(`${BOT_SEEN_KEY}${id}`);
		const at = raw ? Date.parse(raw) : NaN;
		return Number.isFinite(at) ? at : 0;
	} catch {
		return 0;
	}
}

/**
 * A finished bot is worth a glance: its warm "done" colour until the user opens it,
 * grey afterwards. Every other status comes from the shared mapping, so the row and
 * the chat header never disagree.
 */
function botStatusColor(bot: SidebarBot): string {
	if (bot.status === 'completed') {
		const updated = bot.updatedAt ? Date.parse(bot.updatedAt) : NaN;
		return Number.isFinite(updated) && updated <= botSeenAt(bot.id) ? 'var(--panel-muted)' : 'var(--panel-done)';
	}
	return botStatusColorFromStatus(bot.status);
}

function sidebarBotRow(bot: SidebarBot): HTMLElement {
	const row = document.createElement('div');
	// `active` marks the bot whose chat is on screen - same channel as a session row.
	// The current view is the only source of truth: the record says which bot, the
	// bots view's visibility says whether that chat is still the one being shown
	// (switching to Files or to a session hides it). Reading window state here used
	// to go stale and kept a bot lit after the reader had left it.
	const botsView = document.getElementById('bots-view');
	const view = readLastView();
	const activeBotId = botsView && !botsView.hidden && view?.kind === 'bot' ? view.id : null;
	// A parent whose sub-bot is running gets the pulsing glyph as well, so a folded
	// group does not look idle while its worker works. The class carries the animation
	// only: data-status and --bot-status still describe this bot's own state.
	const groupRunning = !bot.parentBotId && hasRunningChild(bot.id);
	row.className = `session-item bot-item${bot.parentBotId ? ' bot-child' : ''}${groupRunning ? ' bot-group-running' : ''}${bot.id === activeBotId ? ' active' : ''}`;
	row.setAttribute('data-bot-id', bot.id);
	row.dataset.status = bot.status;
	row.title = `Bot · ${bot.status.replace(/_/g, ' ')}${bot.parentBotId ? ' · sub-bot' : ''} · ${bot.projectPath}`;
	// The state colours the bot glyph itself: a 6px dot on the far right was easy
	// to miss, while the icon is already the row's anchor.
	row.style.setProperty('--bot-status', botStatusColor(bot));
	// A parent bot is the robot the reader created; a sub-bot is the vessel it spawned.
	// Two shapes make the nesting obvious before the indent is read, and neither is the
	// generic `bot` glyph, which every other screen still uses. Colour still comes from
	// --bot-status for both.
	row.innerHTML = `${
		bot.parentBotId ? icon('bot-child', 'class="bot-icon bot-icon-child"') : icon('bot-parent', 'class="bot-icon"')
	}<span>${escHtml(bot.title)}</span>`;
	const kids = childrenOf(bot.id);
	// expandedParentId holds the *parent's* id, so a sub-bot is visible exactly when its
	// own parent is the open group. Comparing bot.id here hid every sub-bot forever.
	const isOpen = !bot.parentBotId || bot.parentBotId === expandedParentId;
	// Folded sub-bots stay in the DOM (their status still updates) but take no space;
	// `hidden` keeps this independent of the row's flex styling.
	if (!isOpen) row.hidden = true;
	if (!bot.parentBotId && kids > 0) {
		// A count, not just a chevron: "3 sub-bots" is the reason to open the group.
		const chip = document.createElement('button');
		chip.type = 'button';
		chip.className = 'bot-child-count';
		const open = bot.id === expandedParentId;
		chip.textContent = `${open ? '▾' : '▸'} ${kids}`;
		chip.title = open ? 'Hide sub-bots' : 'Show sub-bots';
		chip.setAttribute('aria-expanded', open ? 'true' : 'false');
		chip.setAttribute('aria-label', `${open ? 'Hide' : 'Show'} ${kids} sub-bot${kids === 1 ? '' : 's'}`);
		// The chip collapses from inside an open group without leaving the chat; the row
		// itself opens the parent (and, with it, the group).
		chip.addEventListener('click', (event) => {
			event.stopPropagation();
			setExpandedBotGroup(open ? null : bot.id);
		});
		row.appendChild(chip);
	}
	row.addEventListener('click', (event) => {
		event.stopPropagation();
		// Clicking the parent opens the chat *and* its group; clicking a sub-bot keeps
		// the group it is in open. Rows without sub-bots behave exactly as before.
		if (bot.parentBotId) {
			if (expandedParentId !== bot.parentBotId) setExpandedBotGroup(bot.parentBotId);
		} else if (kids > 0) {
			setExpandedBotGroup(bot.id);
		}
		(window as any).__openBot?.(bot.id);
	});
	return row;
}

/** How many sub-bots a parent has, straight from the published snapshot. */
function childrenOf(parentId: string): number {
	const bots = ((window as any).__botsSnapshot || []) as { parentBotId?: string }[];
	return bots.filter((bot) => bot.parentBotId === parentId).length;
}

/** Is any sub-bot of this parent running right now? */
function hasRunningChild(parentId: string): boolean {
	const bots = ((window as any).__botsSnapshot || []) as { parentBotId?: string; status?: string }[];
	return bots.some((bot) => bot.parentBotId === parentId && bot.status === 'running');
}

function renderLocalSessionGroups(sessions: { name: string; attached?: boolean; path?: string }[], home?: string, agentId?: string, online = true) {
	const groups = new Map<string, { name: string; attached?: boolean }[]>();
	for (const s of sessions) {
		const p = s.path || '';
		if (!groups.has(p)) groups.set(p, []);
		groups.get(p)!.push(s);
	}
	// Bots live in the same folders as sessions; a folder with only bots still
	// needs a group, so merge their paths in before rendering.
	const bots: SidebarBot[] = agentId ? [] : (((window as any).__botsSnapshot || []) as SidebarBot[]);
	const botsByPath = new Map<string, SidebarBot[]>();
	for (const bot of bots) {
		if (!groups.has(bot.projectPath)) groups.set(bot.projectPath, []);
		if (!botsByPath.has(bot.projectPath)) botsByPath.set(bot.projectPath, []);
		botsByPath.get(bot.projectPath)!.push(bot);
	}
	const allPaths = [...groups.keys()];
	const collapsed = loadCollapsedGroups();
	for (const [path, list] of groups) {
		const label = sessionGroupLabel(path, allPaths, home);
		const isCollapsed = collapsed.has(path);
		const header = document.createElement('div');
		header.className = 'session-group-header' + (isCollapsed ? ' collapsed' : '');
		header.title = path || 'No working directory';
		header.innerHTML = `<span class="sg-folder">&#128193;</span><span class="sg-label">${escHtml(label)}</span>`;
		if (path) {
			// One entry point for "create something in this folder": a session or a bot.
			const addBtn = document.createElement('button');
			addBtn.className = 'sg-add-btn';
			addBtn.innerHTML = icon('add', 'width="14" height="14"');
			const shortPath = home && path.startsWith(home) ? `~${path.slice(home.length)}` : path;
			addBtn.title = `New session or bot in ${shortPath}`;
			addBtn.setAttribute('aria-label', `New session or bot in ${shortPath}`);
			addBtn.setAttribute('aria-haspopup', 'menu');
			addBtn.setAttribute('aria-expanded', 'false');
			addBtn.addEventListener('click', (event) => {
				event.stopPropagation();
				toggleOverlayMenu({
					anchor: addBtn,
					label: `Add to ${shortPath}`,
					items: [
						{
							icon: 'terminal',
							label: 'New tmux session',
							detail: `in ${shortPath}`,
							onSelect: () => (window as any).__openNewSessionModal?.(path),
						},
						{
							icon: 'agents',
							label: 'New bot',
							detail: agentId ? 'only for folders on this host' : `in ${shortPath}`,
							disabled: Boolean(agentId),
							onSelect: () => void openBotCreator(path),
						},
					],
				});
			});
			header.appendChild(addBtn);
		}
		header.addEventListener('click', () => {
			const set = loadCollapsedGroups();
			const body = header.nextElementSibling as HTMLElement | null;
			if (set.has(path)) {
				set.delete(path);
				header.classList.remove('collapsed');
				body?.classList.remove('collapsed');
			} else {
				set.add(path);
				header.classList.add('collapsed');
				body?.classList.add('collapsed');
			}
			saveCollapsedGroups(set);
		});
		const body = document.createElement('div');
		body.className = 'session-group-body' + (isCollapsed ? ' collapsed' : '');
		for (const s of list) {
			body.appendChild(agentId ? makeAgentSessionItem(s, agentId, online) : makeLocalSessionItem(s));
		}
		// Parents first, their sub-bots directly underneath, so a spawn is visible.
		const folderBots = botsByPath.get(path) || [];
		const ordered: SidebarBot[] = [];
		for (const bot of folderBots.filter((entry) => !entry.parentBotId)) {
			ordered.push(bot, ...folderBots.filter((entry) => entry.parentBotId === bot.id));
		}
		for (const bot of folderBots) if (!ordered.includes(bot)) ordered.push(bot);
		for (const bot of ordered) body.appendChild(sidebarBotRow(bot));
		sidebarContent.appendChild(header);
		sidebarContent.appendChild(body);
	}
}

function makeAgentSessionItem(s: { name: string; attached?: boolean }, agentId: string, online: boolean) {
	const el = document.createElement('div');
	el.className = 'session-item' + (s.name === currentSession && currentAgentId === agentId ? ' active' : '') + (online ? '' : ' session-offline');
	el.setAttribute('data-session', s.name);
	el.setAttribute('data-agent', agentId);
	el.innerHTML = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="${s.attached ? 'M19 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2zm0 14H5V6h14v12z' : 'M4 6h16v2H4V6zm0 5h16v2H4v-2zm0 5h16v2H4v-2z'}"></svg>
			<span>${escHtml(s.name)}</span>${online ? '' : '<span class="meta">offline</span>'}
			<button class="session-edit-btn" data-session="${escHtml(s.name)}" title="Edit session"><svg viewBox="0 0 24 24" fill="currentColor" width="14" height="14"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 000-1.41l-2.34-2.34a1 1 0 00-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg></button>`;
	if (online) {
		el.addEventListener('click', (e) => {
			if ((e.target as HTMLElement).closest('.session-edit-btn')) return;
			openSession(s.name, agentId);
		});
	}
	const editBtn = el.querySelector('.session-edit-btn');
	if (editBtn) editBtn.addEventListener('click', (e) => {
		e.stopPropagation();
		showSessionPopover(s.name, editBtn as HTMLElement, { agentId });
	});
	return el;
}

function makeLocalSessionItem(s: { name: string; attached?: boolean }) {
	const el = document.createElement('div');
	el.className = 'session-item' + (s.name === currentSession && !currentAgentId ? ' active' : '');
	el.setAttribute('data-session', s.name);
	el.innerHTML = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="${s.attached ? 'M19 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2zm0 14H5V6h14v12z' : 'M4 6h16v2H4V6zm0 5h16v2H4v-2zm0 5h16v2H4v-2z'}"></svg>
			<span>${escHtml(s.name)}</span>
			<button class="session-edit-btn" data-session="${escHtml(s.name)}" title="Edit session"><svg viewBox="0 0 24 24" fill="currentColor" width="14" height="14"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 000-1.41l-2.34-2.34a1 1 0 00-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg></button>
`;
	el.addEventListener('click', (e) => {
		if ((e.target as HTMLElement).closest('.session-edit-btn')) return;
		openSession(s.name);
	});
	const editBtn = el.querySelector('.session-edit-btn');
	if (editBtn) editBtn.addEventListener('click', (e) => {
		e.stopPropagation();
		showSessionPopover(s.name, editBtn as HTMLElement);
	});
	return el;
}

function renderSidebarPayload(data: { recent?: { name: string; attached?: boolean }[]; agents?: { agentId: string; agentName: string; online: boolean; sessions: { name: string; attached?: boolean; path?: string }[] }[]; home?: string; tombstones?: { name: string; path?: string; agentId?: string; agentOnline?: boolean }[] }) {
	sidebarContent.innerHTML = '<button class="new-session-sidebar-btn" id="ns-btn">+ New Session</button>';

	lastSidebarData = data;
	const sessions = data.recent || [];
	for (const session of sessions as { name?: string; path?: string }[]) {
		if (session?.name && session?.path) sessionPaths.set(session.name, session.path);
	}
	if (data.home) fileHome = data.home;

		// Local machine group header. On a hub page it is the current machine;
		// inside an agent page space it links back to the hub root.
		const localGroup = document.createElement('div');
		// Only show 'back to hub' when actually inside an agent page space
		// (/a/:agentId/…). currentAgentId also flips when an agent session is
		// opened from the hub page — that is an attach state, not a space.
		localGroup.className = 'sidebar-section-label' + (scopeAgentId ? ' clickable' : '');
		localGroup.textContent = scopeAgentId ? '← 返回本机' : '本机';
		if (scopeAgentId) {
			localGroup.title = 'Back to hub';
			localGroup.addEventListener('click', () => {
				window.location.href = '/';
			});
		}
		sidebarContent.appendChild(localGroup);

		// Local sessions (hub), clustered by working directory.
		renderLocalSessionGroups(sessions, data.home);

		// Remote (agent) sessions, grouped by machine.
		const agents = data.agents || [];
		for (const a of agents) {
			if (!a.sessions || a.sessions.length === 0) continue;
			const isCurrent = a.agentId === currentAgentId;
			const group = document.createElement('div');
			group.className = 'sidebar-section-label machine-label' + (a.online ? '' : ' agent-offline-label') + (!isCurrent && a.online ? ' clickable' : '');
			group.textContent = a.agentName + (a.online ? '' : ' (offline)');
			if (!isCurrent && a.online) {
				group.title = '打开 ' + a.agentName;
				group.addEventListener('click', () => {
					window.location.href = '/a/' + encodeURIComponent(a.agentId) + '/';
				});
			}
			sidebarContent.appendChild(group);
			// Sessions clustered by working directory, same hierarchy as local.
			renderLocalSessionGroups(a.sessions as { name: string; attached?: boolean; path?: string }[], data.home, a.agentId, a.online);
		}

		// Tombstones: sessions the user once opened/created that have vanished
		// externally (crash, manual kill). Grey strikethrough rows with rebuild /
		// rename / dismiss actions via the session popover.
		const tombstones = data.tombstones || [];
		if (tombstones.length > 0) {
			const label = document.createElement('div');
			label.className = 'sidebar-section-label tombstone-label';
			label.textContent = '失效会话';
			sidebarContent.appendChild(label);
			for (const t of tombstones) {
				const el = document.createElement('div');
				el.className = 'session-item session-tombstone';
				el.setAttribute('data-session', t.name);
				if (t.agentId) el.setAttribute('data-agent', t.agentId);
				const where = t.agentId ? (t.agentOnline ? ' (agent)' : ' (agent 离线)') : '';
				el.innerHTML = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 6h16v2H4V6zm0 5h16v2H4v-2zm0 5h16v2H4v-2z"></svg>
				<span>${escHtml(t.name)}</span><span class="meta">失效${where}</span>
				<button class="session-edit-btn" data-session="${escHtml(t.name)}" title="恢复会话"><svg viewBox="0 0 24 24" fill="currentColor" width="14" height="14"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 000-1.41l-2.34-2.34a1 1 0 00-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg></button>`;
				// Clicking the row itself opens the action panel too (rebuild /
				// rename / delete) — a dead session row does nothing else, so an
				// invisible pencil-only affordance made tombstones seem undeletable.
				el.title = '失效会话：点击管理（重建/重命名/删除）';
				el.addEventListener('click', () => {
					showSessionPopover(t.name, el, { tombstone: true, agentId: t.agentId });
				});
				const editBtn = el.querySelector('.session-edit-btn');
				if (editBtn) editBtn.addEventListener('click', (e) => {
					e.stopPropagation();
					showSessionPopover(t.name, editBtn as HTMLElement, { tombstone: true, agentId: t.agentId });
				});
				sidebarContent.appendChild(el);
			}
		}
}

/** Longest path shown in the git popover before it is shortened in the middle. */
const MIDDLE_ELLIPSIS_MAX = 44;

/**
 * Shorten a path in the middle, keeping the part that identifies it.
 *
 * The tail ellipsis CSS applies to the whole line, which cut off exactly what a reader
 * wants - the file name. Cutting in the middle keeps the leading directories (enough to
 * recognise the area) and the name (enough to know which file), with the parent folder
 * kept next to it when it fits.
 */
function middleEllipsis(value: string, maxChars = MIDDLE_ELLIPSIS_MAX): string {
	if (value.length <= maxChars) return value;
	const cut = value.lastIndexOf('/');
	const base = cut >= 0 ? value.slice(cut + 1) : value;
	if (!base) return `${value.slice(0, Math.max(1, maxChars - 1))}…`;
	// A file name that alone exceeds the budget keeps its own tail: the end of a long
	// name (and its extension) identifies it, the beginning usually does not.
	if (base.length + 2 >= maxChars) {
		// Drop a separator that the cut landed in the middle of, so the name does not
		// start with a stray "-"/"_"/"." ("…/-single-file…" reads like a typo).
		return `…/${base.slice(-(maxChars - 2)).replace(/^[-._]+/, '')}`;
	}
	const dirs = cut > 0 ? value.slice(0, cut).split('/').filter(Boolean) : [];
	const parent = dirs.length > 0 ? dirs[dirs.length - 1] : '';
	const withParent = parent ? `${parent}/${base}` : base;
	const tail = withParent.length + 3 <= maxChars ? withParent : base;
	const budget = maxChars - tail.length - 2; // the "…/" costs two characters
	const head: string[] = [];
	let used = 0;
	const leading = dirs.slice(0, Math.max(0, dirs.length - (tail === base ? 0 : 1)));
	for (const segment of leading) {
		if (used + segment.length + 1 > budget) break;
		head.push(segment);
		used += segment.length + 1;
	}
	return `${head.length > 0 ? `${head.join('/')}/` : ''}…/${tail}`;
}

function escHtml(s: string): string {
	return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

	async function openSession(name: string, agentId?: string) {
		if (currentSession === name && currentTerminal && currentAgentId === (agentId || null)) return; // already open

		// Hide file editor, show terminal
		fileEditor.style.display = 'none';
		mainPlaceholder.style.display = 'none';
		terminalContainer.style.display = '';
		terminalContainer.classList.add('terminal-pending');
		collapseSidebar();

		// Destroy old terminal
		if (currentTerminal) {
			stopHeaderGitPolling();
			currentTerminal.destroy();
			currentTerminal = null;
		}
		currentSession = name;
		currentAgentId = agentId || null;
		saveLastView({ kind: 'session', name, ...(agentId ? { agentId } : {}) });
		(window as any).__tmuxWebScopeAgent = currentAgentId;
		// Expose the current session to the shared new-session modal so the
		// directory tree can expand straight to this session's working dir.
		(window as any).__tmuxWebCurrentSession = currentSession;

		// Opening a session clears its persistent green unread marker
		// (unless it is still working).
		clearUnreadActivity(name, agentId);

		// Opening also resets activity to idle and starts the attach grace
		// window: the resize redraw the attach triggers must not show up as a
		// fake "working" state on this or other sessions.
		const akey = activityKey(name, agentId);
		attachGraceUntil.set(akey, Date.now() + ACTIVITY_ATTACH_GRACE_MS);
		const arec = activityStates.get(akey);
		if (arec && arec.state === 'working') {
			arec.state = 'idle';
			arec.doneUntil = undefined;
			arec.unread = false;
			const ael = sidebarContent.querySelector(agentId
				? '.session-item[data-agent="' + CSS.escape(agentId) + '"][data-session="' + CSS.escape(name) + '"]'
				: '.session-item[data-session="' + CSS.escape(name) + '"]:not([data-agent])') as HTMLElement | null;
			if (ael) applyActivityClass(ael, akey, arec);
		}

		// Update sidebar active indicator
		for (const el of sidebarContent.querySelectorAll('.session-item')) {
			el.classList.toggle('active', el.getAttribute('data-session') === name && (el.getAttribute('data-agent') || null) === currentAgentId);
		}
		// Bot rows have no data-session, so the loop above already drops them; clear
		// them explicitly too, since a deferred closeBot()/repaint may add one back.
		for (const row of sidebarContent.querySelectorAll('.session-item.bot-item.active')) row.classList.remove('active');
		// Opening a session leaves the bot view, so no group stays open: a sub-bot list
		// under a session you just switched to is noise.
		setExpandedBotGroup(null);

		try {
			currentTerminal = await initTerminal(terminalContainer, name, {
				terminal: shellCfg.terminal,
				scrollback: shellCfg.scrollback,
				theme: shellCfg.theme,
				wsBase: currentAgentId ? '/ws/a/' + encodeURIComponent(currentAgentId) : (shellCfg.wsBase || '/ws'),
			});
			startHeaderGitPolling();
		} catch (err) {
			console.error('[shell] terminal init failed:', err);
			const msg = (err && typeof err === 'object' && 'message' in err) ? (err as any).message : String(err);
			terminalContainer.textContent = 'Failed to open terminal for ' + name + ': ' + msg;
			terminalContainer.classList.remove('terminal-pending');
		}
	}

// ── Files mode ──

let fsRoots: string[] = [];
/** Home directory as reported by /api/fs/list, used to render ~ in crumbs. */
let fileHome = '';
/** Session name -> working directory, remembered from the sidebar payload. */
const sessionPaths = new Map<string, string>();
const FILES_LAST_KEY = 'tmux-web-files-dir';
const FILES_HISTORY_KEY = 'tmux-web-files-history';

function rememberFilesDir(dir: string): void {
	if (!dir) return;
	try {
		localStorage.setItem(FILES_LAST_KEY, dir);
		const previous: string[] = JSON.parse(localStorage.getItem(FILES_HISTORY_KEY) || '[]');
		const next = [dir, ...previous.filter((entry) => entry !== dir)].slice(0, 8);
		localStorage.setItem(FILES_HISTORY_KEY, JSON.stringify(next));
	} catch {
		/* private mode */
	}
}

function readStoredFilesDir(): string {
	try {
		return localStorage.getItem(FILES_LAST_KEY) || '';
	} catch {
		return '';
	}
}

function readFilesHistory(): string[] {
	try {
		const raw = JSON.parse(localStorage.getItem(FILES_HISTORY_KEY) || '[]') as unknown;
		return Array.isArray(raw) ? raw.filter((entry): entry is string => typeof entry === 'string') : [];
	} catch {
		return [];
	}
}

/** The bot the user is chatting with, else the selected session's directory. */
function contextDirPath(): string {
	const botPath = (window as any).__activeBotPath?.();
	if (typeof botPath === 'string' && botPath) return botPath;
	const lastBotPath = (window as any).__lastBotPath;
	if (typeof lastBotPath === 'string' && lastBotPath) return lastBotPath;
	if (currentSession) {
		const known = sessionPaths.get(currentSession);
		if (known) return known;
	}
	return '';
}

function contextLabel(): string {
	if ((window as any).__activeBotPath?.()) return 'This bot';
	if ((window as any).__lastBotPath) return 'Last bot';
	return 'This session';
}

/** Directories worth offering below the current one, most recent first. */
function recentDirs(current: string): string[] {
	const out: string[] = [];
	const push = (dir: string | undefined): void => {
		if (!dir || dir === current || out.includes(dir)) return;
		out.push(dir);
	};
	for (const bot of ((window as any).__botsSnapshot || []) as { projectPath?: string }[]) push(bot.projectPath);
	for (const dir of readFilesHistory()) push(dir);
	for (const dir of sessionPaths.values()) push(dir);
	return out.slice(0, 6);
}

function displayDir(dir: string): string {
	if (fileHome && (dir === fileHome || dir.startsWith(fileHome + '/'))) return `~${dir.slice(fileHome.length)}`;
	return dir;
}

/** Clickable path segments, each pointing at an absolute directory. */
function crumbsFor(dir: string): { label: string; path: string }[] {
	if (!dir) return [];
	const home = fileHome;
	const underHome = Boolean(home) && (dir === home || dir.startsWith(home + '/'));
	const rest = underHome ? dir.slice(home.length) : dir;
	const parts = rest.split('/').filter(Boolean);
	if (underHome) {
		return [
			{ label: '~', path: home },
			...parts.map((part, index) => ({ label: part, path: `${home}/${parts.slice(0, index + 1).join('/')}` })),
		];
	}
	return [{ label: '/', path: '/' }, ...parts.map((part, index) => ({ label: part, path: `/${parts.slice(0, index + 1).join('/')}` }))];
}
let gitStatusCache: {
	repoRoot: string | null;
	branch: string | null;
	files: { path: string; status: string; staged: string; unstaged: string; additions: number; deletions: number }[];
	linesAdded: number;
	linesRemoved: number;
} | null = null;
let gitLoading = false;

function getGitFileStatus(filePath: string): string | null {
	if (!gitStatusCache || !gitStatusCache.files.length) return null;
	// git status paths are relative to repo root; our filePath is absolute.
	// Try matching by relative path from repo root.
	const repoRoot = gitStatusCache.repoRoot;
	if (!repoRoot) return null;
	if (!filePath.startsWith(repoRoot)) return null;
	const relative = filePath.slice(repoRoot.length + 1); // +1 for trailing /
	for (const f of gitStatusCache.files) {
		if (f.path === relative) return f.status;
	}
	return null;
}

async function loadGitStatus(dirPath: string) {
	gitLoading = true;
	try {
		const res = await fetch(apiPath('/api/git/status?path=' + encodeURIComponent(dirPath)));
		if (res.ok) {
			gitStatusCache = await res.json();
		} else {
			gitStatusCache = null;
		}
	} catch {
		gitStatusCache = null;
	} finally {
		gitLoading = false;
	}
}

function renderGitBranch() {
	if (!gitStatusCache || !gitStatusCache.branch) return '';
	const { branch, linesAdded, linesRemoved } = gitStatusCache;
	let html = `<div class="sidebar-git"><div class="git-branch-badge">
		<svg viewBox="0 0 16 16" fill="currentColor"><path d="M11.63 1.22a.75.75 0 00-1.06 0L5.99 5.8 4.12 3.93a.75.75 0 10-1.06 1.06L4.93 6.87A3.5 3.5 0 003 10.09v3.16a.75.75 0 001 0v-3.16a2.5 2.5 0 012.5-2.5h.27l-1.06 1.06a.75.75 0 001.06 1.06l2.37-2.38a.75.75 0 000-1.06L7.59 5.27l4.04-4.05a.75.75 0 000-1.06L11.63 1.22zM3.25 13.94a.75.75 0 01-.75-.75v-.69a.75.75 0 011.5 0v.69c0 .414-.336.75-.75.75z"/></svg>
		${escHtml(branch)}</div>`;
	if (linesAdded > 0 || linesRemoved > 0) {
		html += `<div class="git-diff-stats">+<span class="add">${linesAdded}</span> <span class="del">-${linesRemoved}</span></div>`;
	}
	return html + '</div>';
}

// Click sidebar git → open git popover
sidebarContent.addEventListener('click', (e) => {
	const el = (e.target as HTMLElement).closest('.sidebar-git');
	if (el && headerGitRepoRoot && gitStatusCache) {
		e.stopPropagation();
		showGitPopover();
	}
});

// ── Header git status ──

const headerGitEl = document.getElementById('header-git')!;
const gitDiffView = document.getElementById('git-diff-view')!;
const gdPath = document.getElementById('gd-path')!;
const gdStatus = document.getElementById('gd-status')!;
const gdContent = document.getElementById('gd-content')!;
const gdBack = document.getElementById('gd-back')!;
let headerGitRepoRoot: string | null = null;

function updateHeaderGit(status: typeof gitStatusCache) {
	if (!status || !status.branch) {
		headerGitEl.style.display = 'none';
		headerGitRepoRoot = null;
		return;
	}
	headerGitRepoRoot = status.repoRoot;
	const { branch, linesAdded, linesRemoved } = status;
	let html = `<span class="branch">${escHtml(branch)}</span>`;
	if (linesAdded > 0 || linesRemoved > 0) {
		html += `<span class="sep">·</span>+<span class="diff-add">${linesAdded}</span> <span class="diff-del">-${linesRemoved}</span>`;
	}
	headerGitEl.innerHTML = html;
	headerGitEl.style.display = 'block';
}

headerGitEl.addEventListener('click', (e) => {
	if (headerGitRepoRoot && gitStatusCache) {
		e.stopPropagation();
		showGitPopover();
	}
});

// ── Git diff popover ──

const gitPopover = document.getElementById('git-popover')!;
const gitBackdrop = document.getElementById('git-popover-backdrop')!;

function positionGitPopover() {
	const headerRect = headerGitEl.getBoundingClientRect();
	gitPopover.style.top = (headerRect.bottom + 4) + 'px';
	// Clamp against the popover's own width, not a guessed 400: a 480px panel anchored
	// at a 900px header still ran off the right edge and its last column was cut.
	const width = gitPopover.offsetWidth || Math.min(480, window.innerWidth - 24);
	gitPopover.style.left = Math.max(8, Math.min(headerRect.left, window.innerWidth - width - 8)) + 'px';
}

function addBrowseListener() {
	const browseRepoRoot = headerGitRepoRoot;
	const btn = document.getElementById('git-popover-browse');
	if (!btn) return;
	btn.addEventListener('click', () => {
		closeGitPopover();
		if (browseRepoRoot) {
			currentMode = 'files';
			document.querySelectorAll('.mode-btn').forEach((b) => b.classList.remove('active'));
			const fb = document.getElementById('mode-files');
			if (fb) fb.classList.add('active');
			loadFileDir(browseRepoRoot);
		}
	});
}

let gitFileListHtml = '';

function showGitPopover() {
	if (!gitStatusCache) return;
	const files = gitStatusCache.files || [];
	if (!files.length) {
		gitPopover.innerHTML = `<div class="git-popover-header">No changes — clean working tree</div>
		<div class="git-popover-footer"><button id="git-popover-browse">Browse repository →</button></div>`;
	} else {
		let html = `<div class="git-popover-header">${files.length} file${files.length > 1 ? 's' : ''} changed</div>`;
		for (let i = 0; i < files.length; i++) {
			const f = files[i];
			const add = f.additions || 0;
			const del = f.deletions || 0;
			let statusBadge = '';
			switch (f.status) {
				case 'M': statusBadge = '<span class="git-file-status M">M</span>'; break;
				case 'A': statusBadge = '<span class="git-file-status A">A</span>'; break;
				case 'D': statusBadge = '<span class="git-file-status D">D</span>'; break;
				case '?': statusBadge = '<span class="git-file-status ?">?</span>'; break;
				case 'R': statusBadge = '<span class="git-file-status R">R</span>'; break;
			}
			html += `<div class="git-popover-item" data-idx="${i}">
			${statusBadge}<span class="file-path" title="${escHtml(f.path)}">${escHtml(middleEllipsis(f.path))}</span>
			<span class="file-add">${add > 0 ? '+' + add : ''}</span>
			<span class="file-del">${del > 0 ? '-' + del : ''}</span>
		</div>`;
		}
		html += `<div class="git-popover-footer"><button id="git-popover-browse">Browse repository →</button></div>`;
		gitFileListHtml = html;
		gitPopover.innerHTML = html;

		// Attach click handlers to each file row
		gitPopover.querySelectorAll('.git-popover-item').forEach((el) => {
			const idx = parseInt((el as HTMLElement).dataset.idx || '0', 10);
			const file = files[idx];
			if (!file || file.status === 'D') return; // deleted files can't show diff
			el.classList.add('clickable');
			(el as HTMLElement).style.cursor = 'pointer';
			el.addEventListener('click', () => showGitDiff(file.path));
		});
	}
	positionGitPopover();
	gitPopover.classList.add('open');
	gitBackdrop.classList.add('open');
	addBrowseListener();
}

function isWideScreen(): boolean {
	return window.innerWidth >= 1024;
}

function buildDiffHtml(diff: string, stagedDiff: string): { html: string; lineCount: number } {
	const combined = diff + (stagedDiff && diff ? '\n' : '') + stagedDiff;
	const lines = combined.split('\n');
	let html = '';
	let oldLine = 0, newLine = 0;
	for (const rawLine of lines) {
		const line = rawLine;
		if (line.startsWith('@@')) {
			const m = line.match(/@@\s+-(\d+)[^+]*\+(\d+)/);
			if (m) { oldLine = parseInt(m[1], 10) - 1; newLine = parseInt(m[2], 10) - 1; }
			html += `<div class="diff-line hunk"><span class="ln-body">${escHtml(line)}</span></div>`;
			continue;
		}
		if (line.startsWith('diff --git') || line.startsWith('index ') || line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('new file') || line.startsWith('deleted file')) {
			if (line.startsWith('diff --git')) {
				html += `<div class="diff-line header"><span class="ln-body">${escHtml(line)}</span></div>`;
			}
			continue;
		}
		if (line.startsWith('+')) {
			newLine++;
			html += `<div class="diff-line add"><span class="ln-no">${newLine}</span><span class="ln-body">${escHtml(line)}</span></div>`;
		} else if (line.startsWith('-')) {
			oldLine++;
			html += `<div class="diff-line del"><span class="ln-no">${oldLine}</span><span class="ln-body">${escHtml(line)}</span></div>`;
		} else if (line.startsWith('\\')) {
			html += `<div class="diff-line"><span class="ln-body">${escHtml(line)}</span></div>`;
		} else {
			if (!line && !oldLine && !newLine) continue;
			oldLine++;
			newLine++;
			html += `<div class="diff-line"><span class="ln-no">${oldLine}</span><span class="ln-no" style="margin-right:12px">${newLine}</span><span class="ln-body">${escHtml(line)}</span></div>`;
		}
	}
	return { html, lineCount: lines.length };
}

let prevSessionForDiff: string | null = null;

async function showGitDiff(filePath: string) {
	const repoRoot = headerGitRepoRoot;
	if (!repoRoot) return;
	closeGitPopover();

	if (isWideScreen()) {
		// Show in main area
		terminalContainer.style.display = 'none';
		if (currentTerminal) {
			stopHeaderGitPolling();
			currentTerminal.destroy();
			currentTerminal = null;
			prevSessionForDiff = currentSession;
			currentSession = null;
		}
		updateHeaderGit(null);
		fileEditor.style.display = 'none';
		mainPlaceholder.style.display = 'none';
		gitDiffView.style.display = 'flex';
		gdPath.textContent = filePath;
		gdPath.title = filePath;
		gdStatus.textContent = 'Loading…';
		gdContent.innerHTML = '';
		try {
			const res = await fetch(apiPath('/api/git/diff?path=' + encodeURIComponent(repoRoot) + '&file=' + encodeURIComponent(filePath)));
			if (!res.ok) throw new Error(await res.text());
			const data = await res.json();
			renderDiffInMain(filePath, data.diff, data.stagedDiff);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			gdStatus.textContent = 'Error';
			gdContent.innerHTML = `<div class="diff-empty" style="padding:24px;text-align:center;color:var(--panel-muted)">Error: ${escHtml(msg)}</div>`;
		}
	} else {
		// Narrow screen: show in popover
		gitPopover.innerHTML = `<div class="git-diff-view"><div class="diff-header">
			<button class="diff-back">← Back</button>
			<span class="diff-filename">${escHtml(filePath)}</span>
			<span class="diff-loading">Loading…</span>
		</div></div>`;
		positionGitPopover();
		gitPopover.classList.add('open');
		gitBackdrop.classList.add('open');
		try {
			const res = await fetch(apiPath('/api/git/diff?path=' + encodeURIComponent(repoRoot) + '&file=' + encodeURIComponent(filePath)));
			if (!res.ok) throw new Error(await res.text());
			const data = await res.json();
			renderDiffInPopover(filePath, data.diff, data.stagedDiff);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			gitPopover.innerHTML = `<div class="git-diff-view"><div class="diff-header">
				<button class="diff-back">← Back</button>
				<span class="diff-filename">${escHtml(filePath)}</span>
			</div><div class="diff-empty">Error loading diff: ${escHtml(msg)}</div></div>`;
		}
	}
}

function renderDiffInPopover(filePath: string, diff: string, stagedDiff: string) {
	if (!diff && !stagedDiff) {
		gitPopover.innerHTML = `<div class="git-diff-view"><div class="diff-header">
			<button class="diff-back">← Back</button>
			<span class="diff-filename">${escHtml(filePath)}</span>
		</div><div class="diff-empty">No diff content available</div></div>`;
		return;
	}
	const { html: diffLines, lineCount } = buildDiffHtml(diff, stagedDiff);
	gitPopover.innerHTML = `<div class="git-diff-view"><div class="diff-header">
		<button class="diff-back">← Back</button>
		<span class="diff-filename">${escHtml(filePath)}</span>
		<span class="diff-filesize">${lineCount} lines</span>
	</div><div class="diff-content">${diffLines}</div></div>`;

	gitPopover.querySelector('.diff-back')?.addEventListener('click', () => {
		gitPopover.innerHTML = gitFileListHtml;
		positionGitPopover();
		if (gitStatusCache) {
			gitPopover.querySelectorAll('.git-popover-item').forEach((el) => {
				const idx = parseInt((el as HTMLElement).dataset.idx || '0', 10);
				const file = gitStatusCache!.files[idx];
				if (!file || file.status === 'D') return;
				(el as HTMLElement).style.cursor = 'pointer';
				el.addEventListener('click', () => showGitDiff(file.path));
			});
		}
		addBrowseListener();
	});
}

function renderDiffInMain(filePath: string, diff: string, stagedDiff: string) {
	if (!diff && !stagedDiff) {
		gdStatus.textContent = 'No diff';
		gdContent.innerHTML = '<div class="diff-empty" style="padding:24px;text-align:center;color:var(--panel-muted)">No diff content available</div>';
		return;
	}
	const { html: diffLines, lineCount } = buildDiffHtml(diff, stagedDiff);
	gdPath.textContent = filePath;
	gdPath.title = filePath;
	gdStatus.textContent = lineCount + ' lines';
	gdContent.innerHTML = diffLines;
}

function closeGitDiffView() {
	gitDiffView.style.display = 'none';
	if (prevSessionForDiff) {
		terminalContainer.style.display = '';
		terminalContainer.classList.add('terminal-pending');
		openSession(prevSessionForDiff);
		prevSessionForDiff = null;
	} else if (currentSession) {
		terminalContainer.style.display = '';
		terminalContainer.classList.add('terminal-pending');
		startHeaderGitPolling();
	} else {
		mainPlaceholder.style.display = 'flex';
	}
}

gdBack.addEventListener('click', closeGitDiffView);

function closeGitPopover() {
	gitPopover.classList.remove('open');
	gitBackdrop.classList.remove('open');
}

gitBackdrop.addEventListener('click', closeGitPopover);

document.addEventListener('keydown', (e) => {
	if (e.key === 'Escape') {
		closeGitPopover();
		closeProcessPanel();
	}
});

async function refreshHeaderGitForSession(session: string) {
	try {
		const res = await fetch('/api/fs/session-path?session=' + encodeURIComponent(session));
		const data = await res.json();
		if (data.path) {
			const gitRes = await fetch('/api/git/status?path=' + encodeURIComponent(data.path));
			if (gitRes.ok) {
				const status = await gitRes.json();
				gitStatusCache = status;
				updateHeaderGit(status);
				return;
			}
		}
	} catch {}
	gitStatusCache = null;
	updateHeaderGit(null);
}

let headerGitTimer: ReturnType<typeof setInterval> | null = null;
function startHeaderGitPolling() {
	stopHeaderGitPolling();
	if (currentSession) {
		refreshHeaderGitForSession(currentSession);
		headerGitTimer = setInterval(() => {
			if (currentSession) refreshHeaderGitForSession(currentSession);
		}, 30000);
	}
}
function stopHeaderGitPolling() {
	if (headerGitTimer) {
		clearInterval(headerGitTimer);
		headerGitTimer = null;
	}
}


/** Resolve "~" style roots through the server, then open the bot creator. */
async function openBotCreator(dirPath: string): Promise<void> {
	let target = dirPath;
	if (target.startsWith('~')) {
		try {
			const res = await fetch(apiPath('/api/fs/list?path=' + encodeURIComponent(target)));
			const data = await res.json();
			if (typeof data.path === 'string' && data.path) target = data.path;
		} catch {
			/* fall back to the literal path */
		}
	}
	target = target.replace(/\/+$/, '') || '/';
	openNewBotForPath(target);
}

/** "+" affordance on a folder row: create a bot with this directory as its project. */
/** "New session or bot in this folder" menu, anchored to anything. */
function openFolderMenu(anchor: HTMLElement, dirPath: string): void {
	toggleOverlayMenu({
		anchor,
		label: `Add to ${displayDir(dirPath)}`,
		items: [
			{
				icon: 'terminal',
				label: 'New tmux session',
				detail: `in ${displayDir(dirPath)}`,
				onSelect: () => (window as any).__openNewSessionModal?.(dirPath),
			},
			{
				icon: 'agents',
				label: 'New bot',
				detail: `in ${displayDir(dirPath)}`,
				onSelect: () => void openBotCreator(dirPath),
			},
		],
	});
}

/** Row action button that opens the folder menu. */
function addFolderMenuButton(row: HTMLElement, dirPath: string): void {
	const btn = document.createElement('button');
	btn.className = 'file-tree-bot-btn';
	btn.type = 'button';
	btn.innerHTML = icon('add', 'width="12" height="12"');
	btn.title = `New session or bot in ${displayDir(dirPath)}`;
	btn.setAttribute('aria-label', `New session or bot in ${dirPath}`);
	btn.setAttribute('aria-haspopup', 'menu');
	btn.setAttribute('aria-expanded', 'false');
	btn.addEventListener('click', (event) => {
		event.preventDefault();
		event.stopPropagation();
		openFolderMenu(btn, dirPath);
	});
	row.appendChild(btn);
}

function renderFileRoots() {
	fsRoots = shellCfg.fsRoots || [];
	// Context first: the folder of the bot you are chatting with, then the
	// selected session, then wherever you were last. The landing list (context,
	// recent, roots) is one tap away via the folder button in the header.
	const context = contextDirPath();
	if (context) {
		void loadFileDir(context);
		return;
	}
	if (currentSession) {
		void loadFileDirForSession(currentSession);
		return;
	}
	const remembered = readStoredFilesDir();
	if (remembered) {
		void loadFileDir(remembered);
		return;
	}
	renderFilesLanding();
}

/** Sticky path bar: browse-all, breadcrumbs and "jump to the current folder". */
function filesHeader(dir: string): HTMLElement {
	const head = document.createElement('div');
	head.className = 'files-head';

	const browse = document.createElement('button');
	browse.className = 'files-icon-btn';
	browse.type = 'button';
	browse.title = 'Browse folders (current, recent, roots)';
	browse.setAttribute('aria-label', 'Browse folders');
	browse.innerHTML = icon('folder', 'width="15" height="15"');
	browse.addEventListener('click', () => renderFilesLanding());
	head.appendChild(browse);

	const crumbs = document.createElement('div');
	crumbs.className = 'files-crumbs';
	if (!dir) {
		const label = document.createElement('span');
		label.className = 'files-crumb';
		label.textContent = 'Folders';
		crumbs.appendChild(label);
	} else {
		const trail = crumbsFor(dir);
		trail.forEach((crumb, index) => {
			if (index > 0) {
				const sep = document.createElement('span');
				sep.className = 'files-sep';
				sep.textContent = '/';
				crumbs.appendChild(sep);
			}
			const button = document.createElement('button');
			button.type = 'button';
			button.className = 'files-crumb';
			button.textContent = crumb.label;
			button.title = crumb.path;
			button.addEventListener('click', () => void loadFileDir(crumb.path));
			crumbs.appendChild(button);
		});
	}
	head.appendChild(crumbs);

	const actions = document.createElement('div');
	actions.className = 'files-actions';
	const locate = document.createElement('button');
	locate.className = 'files-icon-btn files-locate';
	locate.type = 'button';
	const target = contextDirPath();
	locate.disabled = !target;
	locate.title = target ? `Go to the ${contextLabel().replace('This ', '')} folder (${displayDir(target)})` : 'No bot or session selected';
	locate.setAttribute('aria-label', 'Go to the current bot or session folder');
	locate.innerHTML = icon('pin-outline', 'width="15" height="15"');
	locate.addEventListener('click', () => {
		const next = contextDirPath();
		if (next) void loadFileDir(next);
	});
	actions.appendChild(locate);
	head.appendChild(actions);
	return head;
}

/** Landing page: the current folder, recent folders and the configured roots. */
function renderFilesLanding(): void {
	currentFileDir = '';
	sidebarContent.innerHTML = '';
	sidebarContent.appendChild(filesHeader(''));

	const context = contextDirPath();
	if (context) {
		sidebarContent.appendChild(filesGroupLabel(contextLabel()));
		sidebarContent.appendChild(filesDirRow(context, 'current'));
	}
	const recent = recentDirs(context);
	if (recent.length > 0) {
		sidebarContent.appendChild(filesGroupLabel('Recent'));
		for (const dir of recent) sidebarContent.appendChild(filesDirRow(dir));
	}
	sidebarContent.appendChild(filesGroupLabel('Roots'));
	const roots = fsRoots.length > 0 ? fsRoots : [fileHome || '~', '/'];
	for (const root of roots) sidebarContent.appendChild(filesDirRow(root));
}

function filesGroupLabel(text: string): HTMLElement {
	const label = document.createElement('div');
	label.className = 'files-group-label';
	label.textContent = text;
	return label;
}

function filesDirRow(dir: string, hint?: string): HTMLElement {
	const row = document.createElement('div');
	row.className = 'file-tree-item';
	row.title = dir;
	const name = document.createElement('span');
	name.textContent = displayDir(dir).split('/').filter(Boolean).pop() || dir;
	row.innerHTML = `<svg viewBox="0 0 24 24" fill="currentColor" class="file-icon"><path d="M10 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/></svg>`;
	row.appendChild(name);
	if (hint) {
		const badge = document.createElement('span');
		badge.className = 'file-tree-path';
		badge.textContent = hint;
		row.appendChild(badge);
	}
	row.addEventListener('click', () => void loadFileDir(dir));
	addFolderMenuButton(row, dir);
	return row;
}

async function loadFileDirForSession(session: string) {
	sidebarContent.innerHTML = '<div class="file-tree-empty">Loading...</div>';
	try {
		const res = await fetch(apiPath('/api/fs/session-path?session=' + encodeURIComponent(session)));
		const data = await res.json();
		if (data.path) {
			loadFileDir(data.path);
		} else {
			sidebarContent.innerHTML = '<div class="file-tree-info">Could not determine session directory.</div>';
		}
	} catch {
		sidebarContent.innerHTML = '<div class="file-tree-error">Failed to get session directory</div>';
	}
}

async function loadFileDir(dirPath: string) {
	currentFileDir = dirPath;
	sidebarContent.innerHTML = '<div class="file-tree-empty">Loading...</div>';

	// Load git status in parallel
	const gitPromise = loadGitStatus(dirPath);

	try {
		const res = await fetch(apiPath('/api/fs/list?path=' + encodeURIComponent(dirPath)));
		if (!res.ok) {
			// A remembered or stale path (deleted, or no longer readable) should not
			// strand the view: offer the landing list instead.
			renderFilesLanding();
			return;
		}
		const data = await res.json();
		if (typeof data.home === 'string' && data.home) fileHome = data.home;
		const here = typeof data.path === 'string' && data.path ? data.path : dirPath;
		if (here) {
			currentFileDir = here;
			rememberFilesDir(here);
		}
		await gitPromise; // ensure git status is loaded
		sidebarContent.innerHTML = '';
		sidebarContent.appendChild(filesHeader(here));

		if (here) {
			const createRow = document.createElement('div');
			createRow.className = 'file-tree-item file-tree-create-bot';
			createRow.innerHTML = `<span class="file-tree-bot-plus">${icon('add', 'width="11" height="11"')}</span> New session or bot here`;
			createRow.title = `New session or bot in ${here}`;
			createRow.setAttribute('role', 'button');
			createRow.setAttribute('aria-haspopup', 'menu');
			createRow.addEventListener('click', () => openFolderMenu(createRow, here));
			sidebarContent.appendChild(createRow);
		}

		// Update header git and sidebar git
		updateHeaderGit(gitStatusCache);
		const branchHtml = renderGitBranch();
		if (branchHtml) {
			const holder = document.createElement('div');
			holder.innerHTML = branchHtml;
			while (holder.firstChild) sidebarContent.appendChild(holder.firstChild);
		}

		// Parent dir link
		const parent = getParentDir(here || dirPath);
		if (parent) {
			const isRoot = fsRoots.some((r) => here === r);
			if (!isRoot) {
				const el = document.createElement('div');
				el.className = 'file-tree-item';
				el.innerHTML = '..';
				el.addEventListener('click', () => loadFileDir(parent));
				sidebarContent.appendChild(el);
			}
		}

		// Dirs
		if (data.dirs) {
			for (const d of data.dirs) {
				const name = d.split('/').pop() || d.split('\\').pop();
				const el = document.createElement('div');
				el.className = 'file-tree-item';
				el.innerHTML = `<svg viewBox="0 0 24 24" fill="currentColor" class="file-icon"><path d="M10 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/></svg> ${escHtml(name)}`;
				el.addEventListener('click', () => loadFileDir(d));
				addFolderMenuButton(el, d);
				sidebarContent.appendChild(el);
			}
		} else {
			sidebarContent.innerHTML = '';
		}

		// Files
		const files = data.files || [];
		for (const f of files) {
			const name = f.split('/').pop() || f.split('\\').pop();
			const gitStatus = getGitFileStatus(f);
			let gitClass = '';
			let gitBadge = '';
			if (gitStatus) {
				switch (gitStatus) {
					case 'M': gitClass = 'git-mod'; gitBadge = '<span class="git-file-status M">M</span>'; break;
					case 'A': gitClass = 'git-add'; gitBadge = '<span class="git-file-status A">A</span>'; break;
					case 'D': gitClass = 'git-del'; gitBadge = '<span class="git-file-status D">D</span>'; break;
					case '?': gitClass = 'git-untracked'; gitBadge = '<span class="git-file-status ?">?</span>'; break;
					case 'R': gitClass = 'git-mod'; gitBadge = '<span class="git-file-status R">R</span>'; break;
				}
			}
			const el = document.createElement('div');
			el.className = 'file-tree-item file' + (gitClass ? ' ' + gitClass : '');
			el.innerHTML = `<span class="file-icon">📄</span> ${gitBadge}${escHtml(name)}`;
			el.addEventListener('click', () => openFileEditor(f));
			sidebarContent.appendChild(el);
		}
	} catch {
		sidebarContent.innerHTML = '<div class="file-tree-error">Failed to load directory</div>';
	}
}

function getParentDir(p: string): string | null {
	const idx = p.lastIndexOf('/');
	if (idx <= 0) return null;
	return p.substring(0, idx);
}

async function openFileEditor(filePath: string) {
	currentFilePath = filePath;

	// Hide terminal, show file editor
	terminalContainer.style.display = 'none';
	if (currentTerminal) {
		stopHeaderGitPolling();
		currentTerminal.destroy();
		currentTerminal = null;
		currentSession = null;
	}
	updateHeaderGit(null);
	collapseSidebar();
	mainPlaceholder.style.display = 'none';
	fileEditor.style.display = 'flex';

	fePath.textContent = filePath;
	feStatus.textContent = 'Loading...';
	feSave.style.display = 'none';

	try {
		const res = await fetch(apiPath('/api/file?path=' + encodeURIComponent(filePath)));
		if (!res.ok) {
			const err = await res.json();
			feStatus.textContent = err.error || 'Failed to load';
			feContent.value = '';
			return;
		}
		const data = await res.json();
		feContent.value = data.content;
		currentFileContent = data.content;
		currentFileOriginal = data.content;
		feStatus.textContent = data.size + ' bytes';
		feSave.style.display = '';
	} catch {
		feStatus.textContent = 'Failed to load';
		feContent.value = '';
	}
}

// ── File editor events ──

feContent.addEventListener('input', () => {
	currentFileContent = feContent.value;
});

feSave.addEventListener('click', async () => {
	feSave.textContent = 'Saving...';
	(feSave as HTMLButtonElement).disabled = true;
	try {
		const res = await fetch(apiPath('/api/file'), {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ path: currentFilePath, content: currentFileContent }),
		});
		if (!res.ok) {
			const err = await res.json();
			feStatus.textContent = err.error || 'Save failed';
			return;
		}
		currentFileOriginal = currentFileContent;
		feStatus.textContent = 'Saved';
	} catch {
		feStatus.textContent = 'Save failed';
	} finally {
		(feSave as HTMLButtonElement).disabled = false;
		feSave.textContent = 'Save';
	}
});

feDelete.addEventListener('click', async () => {
	if (!confirm('Delete ' + currentFilePath + '?')) return;
	try {
		const res = await fetch(apiPath('/api/file/delete'), {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ path: currentFilePath }),
		});
		if (!res.ok) {
			const err = await res.json();
			feStatus.textContent = err.error || 'Delete failed';
			return;
		}
		fileEditor.style.display = 'none';
		mainPlaceholder.style.display = 'flex';
		if (currentFileDir) loadFileDir(currentFileDir);
	} catch {
		feStatus.textContent = 'Delete failed';
	}
});

feBack.addEventListener('click', () => {
	fileEditor.style.display = 'none';
	mainPlaceholder.style.display = 'flex';
	if (currentFileDir) loadFileDir(currentFileDir);
});

feNewBtn.addEventListener('click', async () => {
	const name = feNewName.value.trim();
	if (!name) return;
	const fullPath = currentFileDir + '/' + name;
	try {
		const res = await fetch(apiPath('/api/file/touch'), {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ path: fullPath }),
		});
		if (!res.ok) {
			const err = await res.json();
			feStatus.textContent = err.error || 'Create failed';
			return;
		}
		feNewName.value = '';
		if (currentFileDir) loadFileDir(currentFileDir);
	} catch {
		feStatus.textContent = 'Create failed';
	}
});

// ── Settings popover ──

const forceNarrowToggle = document.getElementById('force-narrow-toggle') as HTMLInputElement | null;

// Layout diagnostics in the settings popover: the numbers needed to tell a stale
// viewport reading from real browser chrome (Safari's toolbar) eating the bottom.
function refreshViewportInfo(): void {
	const el = document.getElementById('set-viewport-info');
	if (!el) return;
	const vv = window.visualViewport;
	const standalone = window.matchMedia('(display-mode: standalone)').matches;
	el.textContent = [
		`inner ${Math.round(window.innerHeight)}`,
		`vv ${vv ? Math.round(vv.height) : '—'}`,
		`scroll ${Math.round(window.scrollY)}`,
		standalone ? 'standalone' : 'browser',
	].join(' · ');
}
// ── Updates (settings popover) ──
// The registry check is on demand (it hits the network) and the upgrade is only
// offered when the global install is a real npm directory: `npm install -g .` makes
// it a symlink into a checkout, and reinstalling from npm would discard those
// local changes.

const updateVersion = document.getElementById('set-update-version');
const updateNote = document.getElementById('set-update-note');
const updateCheck = document.getElementById('set-update-check') as HTMLButtonElement | null;
const updateApply = document.getElementById('set-update-apply') as HTMLButtonElement | null;

type UpdateStatus = {
	current?: string;
	latest?: string | null;
	hasUpdate?: boolean;
	canSelfUpdate?: boolean;
	mode?: string;
	source?: string;
	/** host:port of the proxy the hub sees in its environment, if any. */
	proxy?: string;
	/** Where the upgrade would install from (registry or github spec). */
	installFrom?: string;
	error?: string;
};

/** Where the last check said the upgrade would install from (registry or github spec). */
let lastCheckedInstallFrom = '';

/** How the source that answered should read in the popover. */
const UPDATE_SOURCE_LABEL: Record<string, string> = {
	custom: 'custom URL',
	npm: 'npm',
	mirror: 'npmmirror',
	'github-raw': 'GitHub',
	'github-api': 'GitHub API',
	'npm-cli': 'npm CLI',
	'npm-cli-mirror': 'npm CLI (npmmirror)',
};

/**
 * " via npm CLI through 10.0.0.1:8080" - the proxy matters when the sources time out.
 * `through` rather than "proxy <host>", because a host may itself start with
 * "proxy" ("proxy proxyhk.zte.com.cn" read like a stutter).
 */
function viaSource(source?: string, proxy?: string): string {
	const label = source ? UPDATE_SOURCE_LABEL[source] ?? source : '';
	if (label && proxy) return ` via ${label} through ${proxy}`;
	if (label) return ` via ${label}`;
	if (proxy) return ` through ${proxy}`;
	return '';
}

/** Phase shown on the button right now: a click means "reload" once it is done. */
let upgradePhase = 'idle';

const updateLogEl = document.getElementById('set-update-log');

function hideUpdateLog(): void {
	if (!updateLogEl) return;
	updateLogEl.hidden = true;
	updateLogEl.textContent = '';
}

/** Show the tail of update.log in place, so a failure does not need an ssh session. */
function showUpdateLog(tail: string | undefined): void {
	if (!updateLogEl) return;
	const text = (tail || '').trim();
	updateLogEl.textContent = text || '(no log yet)';
	updateLogEl.hidden = false;
	updateLogEl.scrollTop = updateLogEl.scrollHeight;
}

function setUpdateNote(text: string, tone: '' | 'ok' | 'warn' | 'error' = ''): void {
	if (!updateNote) return;
	updateNote.textContent = text;
	updateNote.className = `settings-update-note${tone ? ` ${tone}` : ''}`;
}

async function checkForUpdates(): Promise<void> {
	if (!updateCheck) return;
	updateCheck.disabled = true;
	upgradePhase = 'idle';
	hideUpdateLog();
	if (updateApply) updateApply.hidden = true;
	setUpdateNote('Checking the npm registry…');
	try {
		const res = await fetch('/api/system/update');
		const data = (await res.json().catch(() => ({}))) as UpdateStatus;
		if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
		if (updateVersion && data.current) updateVersion.textContent = `v${data.current}`;
		if (data.error || !data.latest) {
			// The hub already names the sources it tried and what to do about it.
			setUpdateNote(
				data.error ||
					'Could not reach any update source. Behind a proxy, set HTTPS_PROXY, or point TMUX_WEB_UPDATE_URL at a reachable endpoint.',
				'error',
			);
			return;
		}
		const proxy = data.proxy;
		lastCheckedInstallFrom = data.installFrom || '';
		if (!data.hasUpdate) {
			setUpdateNote(`Up to date (${data.current}${viaSource(data.source, proxy)}).`, 'ok');
			return;
		}
		if (data.canSelfUpdate) {
			// A custom URL only reports the version; the install itself still uses npm.
			const caveat = data.source === 'custom' ? ' Detection only — the upgrade installs from npm.' : '';
			const installs = data.installFrom && data.source !== 'custom' ? ` Installing from ${data.installFrom}.` : '';
			setUpdateNote(
				`New version available: ${data.latest}${viaSource(data.source, proxy)} (installed ${data.current}).${caveat}${installs}`,
				'warn',
			);
			if (updateApply) {
				updateApply.hidden = false;
				updateApply.disabled = false;
				delete updateApply.dataset.linked;
				updateApply.textContent = `Upgrade to ${data.latest}`;
			}
			return;
		}
		// A linked development install: replacing it is allowed, but the user has to
		// know that the symlinked checkout stops being what the service runs.
		setUpdateNote(
			`New version available: ${data.latest}${viaSource(data.source, proxy)}. This is a linked dev install (${data.mode}) — installing the published version replaces the link to your local checkout.`,
			'warn',
		);
		if (updateApply) {
			updateApply.hidden = false;
			updateApply.disabled = false;
			updateApply.dataset.linked = '1';
			updateApply.textContent = `Install ${data.latest} (replaces the linked checkout)`;
		}
	} catch (error) {
		setUpdateNote(error instanceof Error ? error.message : String(error), 'error');
	} finally {
		updateCheck.disabled = false;
	}
}

async function applyUpdate(): Promise<void> {
	if (!updateApply) return;
	// After a finished upgrade the same button reloads the page (the hub already runs
	// the new version, this tab still has the old bundle).
	if (upgradePhase === 'done') {
		location.reload();
		return;
	}
	// Installing restarts the hub either way, so both kinds ask first: a linked
	// checkout is replaced on disk, a normal install cuts whatever is running.
	const linked = updateApply.dataset.linked === '1';
	const origin = lastCheckedInstallFrom ? `\n\nWill install from ${lastCheckedInstallFrom}` : '';
	const question = linked
		? `This is a linked install (a symlink to a local checkout). Installing the published package will replace it, and your local source changes will stop being used. The service restarts too, interrupting running sessions and bot turns. Continue?${origin}`
		: `The service will restart; running sessions and bot turns will be interrupted. Continue?${origin}`;
	if (!confirm(question)) return;
	hideUpdateLog();
	updateApply.disabled = true;
	if (updateCheck) updateCheck.disabled = true;
	setUpdateNote('Starting the upgrade…');
	try {
		const res = await fetch('/api/system/update', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(linked ? { force: true } : {}),
		});
		const data = (await res.json().catch(() => ({}))) as {
			ok?: boolean;
			latest?: string | null;
			source?: string;
			proxy?: string;
			error?: string;
		};
		if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
		if (updateApply) {
			updateApply.hidden = false;
			updateApply.disabled = true;
			updateApply.textContent = 'Starting…';
			updateApply.style.setProperty('--upgrade-progress', '0%');
		}
		const from = data.source === 'custom' ? ' from npm' : '';
		setUpdateNote(
			`Upgrading${data.latest ? ` to ${data.latest}` : ''}${data.source === 'custom' ? from : viaSource(data.source, data.proxy)}… watching for progress.`,
			'ok',
		);
		// The service is about to restart under us, so watch the state file instead of
		// waiting for this request to finish.
		watchUpdateProgress();
	} catch (error) {
		setUpdateNote(error instanceof Error ? error.message : String(error), 'error');
		updateApply.disabled = false;
		if (updateCheck) updateCheck.disabled = false;
	}
}

// ── upgrade progress ──
// The upgrade runs detached and restarts the hub, so the page cannot watch the
// request finish: it polls the state file the installer rewrites.

type UpdateStateView = {
	state?: { phase?: string; from?: string; to?: string; error?: string; startedAt?: string; finishedAt?: string };
	current?: string;
	/** The version this process runs, and the one on disk (they differ after a failed restart). */
	running?: string;
	disk?: string;
	log?: string;
	/** Last lines of the upgrade log, shown in place when an upgrade fails. */
	logTail?: string;
};

let statusTimer = 0;
let progressTimer = 0;
const STATUS_POLL_MS = 1500;
const STATUS_GIVE_UP_MS = 3 * 60_000;
/** Where the last known phase sits, so a failure freezes the bar instead of resetting. */
let lastProgress = 0;
/** First time this page saw `restarting`, for the second half of the progress curve. */
let restartSeenAt = 0;
/** Fallback step count when the state file has no startedAt. */
let progressTicks = 0;
let upgradeView: UpdateStateView | null = null;

function stopStatusPolling(): void {
	if (progressTimer) {
		window.clearInterval(progressTimer);
		progressTimer = 0;
	}
	if (!statusTimer) return;
	window.clearInterval(statusTimer);
	statusTimer = 0;
}

function elapsedLabel(view: UpdateStateView): string {
	const started = view.state?.startedAt ? Date.parse(view.state.startedAt) : NaN;
	if (!Number.isFinite(started)) return '';
	const seconds = Math.max(0, Math.round((Date.now() - started) / 1000));
	return ` ${seconds}s`;
}

/**
 * Fill of the upgrade button, 0-100. A pseudo-progress is enough here: installing
 * creeps to 60% over ~50s, restarting adds up to 30% more over ~10s, done is 100.
 */
function upgradeProgress(view: UpdateStateView): number {
	const phase = view.state?.phase;
	if (phase === 'done') return 100;
	if (phase === 'failed') return lastProgress;
	if (phase !== 'installing' && phase !== 'restarting') return 0;
	const started = view.state?.startedAt ? Date.parse(view.state.startedAt) : NaN;
	const elapsed = Number.isFinite(started) ? (Date.now() - started) / 1000 : NaN;
	if (phase === 'installing') {
		return Number.isFinite(elapsed) ? Math.min(60, elapsed * 1.2) : Math.min(90, progressTicks * 5);
	}
	// restarting: the remaining 30% over the ~10s a restart takes.
	const since = restartSeenAt ? (Date.now() - restartSeenAt) / 1000 : 0;
	return 60 + Math.min(30, since * 3);
}

/** The button is the progress bar: colour fill from the left, phase + elapsed in the label. */
function paintUpgradeButton(view: UpdateStateView): void {
	if (!updateApply) return;
	const phase = view.state?.phase || 'idle';
	const to = view.state?.to || '';
	upgradePhase = phase;
	const percent = Math.max(0, Math.min(100, upgradeProgress(view)));
	lastProgress = percent;
	updateApply.style.setProperty('--upgrade-progress', `${percent.toFixed(1)}%`);
	updateApply.classList.toggle('upgrading', phase === 'installing' || phase === 'restarting');
	updateApply.classList.toggle('done', phase === 'done');
	updateApply.classList.toggle('failed', phase === 'failed');
	updateApply.hidden = false;
	if (phase === 'installing') {
		updateApply.textContent = `Installing${to ? ` ${to}` : ''}…${elapsedLabel(view)}`;
		updateApply.disabled = true;
	} else if (phase === 'restarting') {
		updateApply.textContent = `Restarting…${elapsedLabel(view)}`;
		updateApply.disabled = true;
	} else if (phase === 'done') {
		// The new version runs on the hub, but this page is still the old bundle:
		// offer the reload instead of leaving a dead "upgraded" button.
		updateApply.textContent = `Reload to use ${to ? `v${to}` : 'the new version'}`;
		updateApply.disabled = false;
	} else if (phase === 'failed') {
		updateApply.textContent = 'Retry upgrade';
		updateApply.disabled = false;
	}
}

/** Render one phase of an in-flight (or just finished) upgrade. */
function renderUpdateState(view: UpdateStateView): boolean {
	const phase = view.state?.phase;
	const to = view.state?.to || '';
	const log = view.log || '';
	if (updateVersion && view.current) updateVersion.textContent = `v${view.current}`;
	if (!phase || phase === 'idle') return false;
	paintUpgradeButton(view);
	if (phase === 'installing') {
		// The button carries the phase and elapsed time; the note stays out of its way.
		setUpdateNote('Upgrade in progress — the page reconnects by itself.', 'warn');
		return true;
	}
	if (phase === 'restarting') {
		setUpdateNote('The service is restarting…', 'warn');
		return true;
	}
	if (phase === 'done') {
		setUpdateNote(`Upgraded${to ? ` to ${to}` : ''} ✓ — reload the page to use the new version.`, 'ok');
		hideUpdateLog();
		if (updateCheck) updateCheck.disabled = false;
		return false;
	}
	if (phase === 'failed') {
		// An upgrade that installed but never restarted is the common case here: say so,
		// otherwise "failed" looks like npm broke and the new version stays unused.
		const drift =
			view.disk && view.running && view.disk !== view.running
				? ` — v${view.disk} is installed on disk, the service still runs v${view.running}; restart it to use the new version`
				: '';
		setUpdateNote(`Upgrade failed: ${view.state?.error || 'unknown error'}${drift}`, 'error');
		showUpdateLog(view.logTail);
		// The button is clickable again (red) so the upgrade can be retried.
		if (updateCheck) updateCheck.disabled = false;
		return false;
	}
	return false;
}

/** Poll until the upgrade reports done/failed, or we run out of patience. */
function watchUpdateProgress(): void {
	stopStatusPolling();
	upgradeView = null;
	lastProgress = 0;
	restartSeenAt = 0;
	progressTicks = 0;
	// The button itself is the indicator, so it is repainted once a second even
	// between polls (the CSS transition smooths the fill).
	progressTimer = window.setInterval(() => {
		if (upgradeView) paintUpgradeButton(upgradeView);
	}, 1000);
	const startedAt = Date.now();
	statusTimer = window.setInterval(() => {
		void (async () => {
			try {
				const res = await fetch('/api/system/update/status');
				if (!res.ok) return; // hub is mid-restart; try again on the next tick
				const view = (await res.json().catch(() => ({}))) as UpdateStateView;
				progressTicks += 1;
				if (view.state?.phase === 'restarting' && !restartSeenAt) restartSeenAt = Date.now();
				upgradeView = view;
				const busy = renderUpdateState(view);
				if (!busy) stopStatusPolling();
			} catch {
				/* hub unreachable: keep polling until the deadline */
			}
			if (Date.now() - startedAt > STATUS_GIVE_UP_MS) {
				stopStatusPolling();
				setUpdateNote('Still working… check the update log for details.', 'warn');
			}
		})();
	}, STATUS_POLL_MS);
}

/** On load: show the result of an upgrade that finished while the page was away. */
async function loadUpdateStateOnce(): Promise<void> {
	try {
		const res = await fetch('/api/system/update/status');
		if (!res.ok) return;
		const view = (await res.json().catch(() => ({}))) as UpdateStateView;
		const phase = view.state?.phase;
		if (phase === 'done' || phase === 'failed') {
			upgradeView = view;
			renderUpdateState(view);
		}
	} catch {
		/* status is a nicety; the check button still works */
	}
}

updateCheck?.addEventListener('click', () => void checkForUpdates());
updateApply?.addEventListener('click', () => void applyUpdate());
void loadUpdateStateOnce();

document.getElementById('settings-popover')?.addEventListener('click', () => setTimeout(refreshViewportInfo, 0));
window.visualViewport?.addEventListener('resize', refreshViewportInfo);
if (forceNarrowToggle) {
	forceNarrowToggle.checked = forceNarrowEnabled();
	forceNarrowToggle.addEventListener('change', () => {
		try {
			localStorage.setItem(FORCE_NARROW_KEY, forceNarrowToggle.checked ? '1' : '0');
		} catch {}
		applyForceNarrow();
		// Re-render so grouped headers / session rows follow the new layout.
		renderSessionList();
	});
}

applyForceNarrow();

document.getElementById('mode-settings')!.addEventListener('click', () => {
	const open = settingsPopover.classList.toggle('open');
	settingsBackdrop.classList.toggle('open', open);
});
settingsBackdrop.addEventListener('click', () => {
	settingsPopover.classList.remove('open');
	settingsBackdrop.classList.remove('open');
});

// ── Session edit popover ──

let spSessionName = '';
let spTombstone = false;
let spAgentId: string | undefined;

const spBackdrop = document.createElement('div');
spBackdrop.className = 'session-popover-backdrop';
document.body.appendChild(spBackdrop);

const spPopover = document.createElement('div');
spPopover.id = 'session-popover';
spPopover.className = 'session-popover';
spPopover.style.display = 'none';
spPopover.innerHTML = `<div class="sp-field">
  <label>Rename session</label>
  <input type="text" id="sp-name" />
</div>
<div class="sp-actions">
  <button class="btn primary" id="sp-save">Save</button>
  <button class="btn" id="sp-cancel">Cancel</button>
  <button class="btn danger sp-delete" id="sp-delete">Delete</button>
</div>
<hr class="sp-divider" id="sp-divider" />
<button class="btn primary" id="sp-rebuild" style="display:none">重建同名同路径 session</button>`;
document.body.appendChild(spPopover);

function positionPopover(anchorEl: HTMLElement) {
	const rect = anchorEl.getBoundingClientRect();
	const vh = window.innerHeight;
	const ph = spPopover.offsetHeight || 240;
	// Prefer below the anchor; flip above when it would overflow the viewport
	// bottom (rows near the bottom of a long session list).
	let top = rect.bottom + 4;
	if (top + ph > vh - 8) top = Math.max(8, rect.top - ph - 4);
	spPopover.style.top = top + 'px';
	spPopover.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - 240)) + 'px';
}

let spSessionPath = '';

function showSessionPopover(name: string, anchorEl: HTMLElement, opts?: { tombstone?: boolean; agentId?: string }) {
	spSessionName = name;
	spTombstone = !!opts?.tombstone;
	spAgentId = opts?.agentId;
	const input = document.getElementById('sp-name') as HTMLInputElement;
	input.value = name;
	const label = spPopover.querySelector('.sp-field label')!;
	label.textContent = spTombstone ? '重命名 (仅记录，不重建)' : 'Rename session';
	const rebuildBtn = document.getElementById('sp-rebuild')!;
	rebuildBtn.style.display = spTombstone ? '' : 'none';
	const deleteBtn = document.getElementById('sp-delete')!;
	deleteBtn.textContent = spTombstone ? '删除记录' : 'Delete';
	deleteBtn.title = spTombstone ? '删除失效记录（墓碑消失）' : 'Delete session';
	// The divider only exists to separate the rebuild action (tombstones).
	const divider = document.getElementById('sp-divider') as HTMLElement | null;
	if (divider) divider.style.display = spTombstone ? '' : 'none';
	const saveBtn = document.getElementById('sp-save') as HTMLButtonElement;
	saveBtn.textContent = spTombstone ? '重命名' : 'Save';
	spBackdrop.classList.add('open');
	spPopover.style.display = 'block';
	positionPopover(anchorEl);
	setTimeout(() => input.focus(), 50);
}

function closeSessionPopover() {
	spBackdrop.classList.remove('open');
	spPopover.style.display = 'none';
}

spBackdrop.addEventListener('click', closeSessionPopover);

document.getElementById('sp-save')!.addEventListener('click', async () => {
	const newName = (document.getElementById('sp-name') as HTMLInputElement).value.trim();
	if (!newName || newName === spSessionName) { closeSessionPopover(); return; }
	try {
		const body = spTombstone
			? { oldName: spSessionName, newName, agentId: spAgentId }
			: { oldName: spSessionName, newName, ...(spAgentId ? { agentId: spAgentId } : {}) };
		const res = await fetch(apiPath(spTombstone ? '/api/sessions/rename-tombstone' : '/api/sessions/rename'), {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		});
		if (!res.ok) return;
		closeSessionPopover();
		renderSessionList();
		if (!spTombstone && currentSession === spSessionName && (spAgentId ?? null) === currentAgentId) openSession(newName, spAgentId);
	} catch {}
});

document.getElementById('sp-rebuild')!.addEventListener('click', async () => {
	if (!confirm('重建会话 "' + spSessionName + '" (同名同路径，内容为空)？')) return;
	try {
		const res = await fetch(apiPath('/api/sessions/rebuild'), {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: spSessionName, agentId: spAgentId }),
		});
		if (!res.ok) {
			const err = await res.json();
			alert(err.error || '重建失败');
			return;
		}
		closeSessionPopover();
		renderSessionList();
	} catch {}
});

document.getElementById('sp-delete')!.addEventListener('click', async () => {
	if (spTombstone) {
		if (!confirm('删除失效记录 "' + spSessionName + '"？')) return;
		try {
			const res = await fetch(apiPath('/api/sessions/dismiss'), {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ name: spSessionName, agentId: spAgentId }),
			});
			if (!res.ok) return;
			closeSessionPopover();
			renderSessionList();
		} catch {}
		return;
	}
	if (!confirm('Delete session "' + spSessionName + '"?')) return;
	try {
		const res = await fetch(apiPath('/api/sessions/kill'), {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: spSessionName, ...(spAgentId ? { agentId: spAgentId } : {}) }),
		});
		if (!res.ok) return;
		closeSessionPopover();
		if (currentSession === spSessionName && (spAgentId ?? null) === currentAgentId) {
			if (currentTerminal) { currentTerminal.destroy(); currentTerminal = null; }
			currentSession = null;
			terminalContainer.style.display = 'none';
			mainPlaceholder.style.display = 'flex';
		}
		renderSessionList();
	} catch {}
});

document.getElementById('sp-cancel')!.addEventListener('click', closeSessionPopover);

// ── Mobile key toolbar ──

const keyMap: Record<string, string> = {
	esc: '\x1b',
	tab: '\t',
	's-tab': '\x1b[Z',
	up: '\x1b[A',
	down: '\x1b[B',
	left: '\x1b[D',
	right: '\x1b[C',
	space: ' ',
	enter: '\r',
	'ctrl-r': '\x12',
	'ctrl-c': '\x03\x03',
	btw: '/btw ', // trailing space so the command can be completed
	yes: 'yes\r',
};

const mkRoot = document.getElementById('mobile-keys')!;
// Keys that make sense to repeat while held (arrows, tab, space). Commands like
// Ctrl+C or /btw must never fire twice, so they stay single-shot.
const repeatKeys = new Set(['up', 'down', 'left', 'right', 'tab', 's-tab', 'space']);
const REPEAT_DELAY_MS = 400;
const REPEAT_INTERVAL_MS = 80;
let repeatDelayTimer: ReturnType<typeof setTimeout> | 0 = 0;
let repeatTimer: ReturnType<typeof setInterval> | 0 = 0;
let repeatedDuringPress = false;

function stopRepeating(): void {
	if (repeatDelayTimer) { clearTimeout(repeatDelayTimer); repeatDelayTimer = 0; }
	if (repeatTimer) { clearInterval(repeatTimer); repeatTimer = 0; }
}

// Keep focus (and the soft keyboard) where it is. Preventing the default of
// mousedown suppresses the focus change but still lets click fire - doing the
// same on pointerdown also swallowed the click, so single taps sent nothing.
mkRoot.addEventListener('mousedown', (e) => {
	if ((e.target as HTMLElement).closest('button[data-key]')) e.preventDefault();
});

mkRoot.addEventListener('pointerdown', (e) => {
	const btn = (e.target as HTMLElement).closest('button[data-key]') as HTMLElement | null;
	if (!btn) return;
	const key = btn.dataset.key!;
	if (!repeatKeys.has(key)) return;
	repeatedDuringPress = false;
	repeatDelayTimer = setTimeout(() => {
		repeatDelayTimer = 0;
		repeatedDuringPress = true;
		repeatTimer = setInterval(() => {
			const seq = keyMap[key];
			if (seq && currentTerminal) currentTerminal.sendInput(seq);
		}, REPEAT_INTERVAL_MS);
	}, REPEAT_DELAY_MS);
});
for (const evt of ['pointerup', 'pointercancel', 'pointerleave'] as const) {
	mkRoot.addEventListener(evt, stopRepeating);
}

mkRoot.addEventListener('click', (e) => {
	const btn = (e.target as HTMLElement).closest('button[data-key]');
	if (!btn || !currentTerminal) return;
	// A long press already sent the key repeatedly; do not add one more.
	if (repeatedDuringPress) { repeatedDuringPress = false; return; }
	const seq = keyMap[(btn as HTMLElement).dataset.key!];
	if (seq) {
		currentTerminal.sendInput(seq);
		currentTerminal.focus();
	}
});

// ── Mobile keyboard input ──

const mkInput = document.getElementById('mk-input') as HTMLTextAreaElement | null;
const mkSend = document.getElementById('mk-send') as HTMLButtonElement | null;

function sendMkText() {
	if (!mkInput || !currentTerminal) return;
	const text = mkInput.value;
	if (!text) return;
	currentTerminal.sendInput(text + '\r');
	mkInput.value = '';
	mkInput.rows = 1;
	currentTerminal.focus();
}

if (mkInput) {
	mkInput.addEventListener('input', () => {
		mkInput.rows = 1;
		const lines = mkInput.value.split('\n').length;
		mkInput.rows = Math.min(lines, 4);
	});

	mkInput.addEventListener('keydown', (e) => {
		if (e.key === 'Enter' && !e.shiftKey) {
			e.preventDefault();
			sendMkText();
		}
	});
}

if (mkSend) {
	mkSend.addEventListener('click', sendMkText);
}

// ── iOS keyboard: prevent page push-up ──

if (window.visualViewport) {
	const appLayout = document.querySelector('.app-layout') as HTMLElement | null;
	const clampLayout = () => {
		// Keep layout inside visual viewport height
		if (appLayout) appLayout.style.height = window.visualViewport!.height + 'px';
		// iOS auto-scrolls the page when keyboard opens, pushing content up.
		// Scroll back to top immediately to counteract this.
		window.scrollTo(0, 0);
		document.documentElement.scrollTop = 0;
		document.body.scrollTop = 0;
	};
	window.visualViewport.addEventListener('resize', clampLayout);
	window.addEventListener('orientationchange', () => setTimeout(clampLayout, 100));

	// Also reset scroll on any touch that might trigger keyboard
	document.addEventListener('touchstart', () => {
		if (window.scrollY > 0 || document.documentElement.scrollTop > 0) {
			window.scrollTo(0, 0);
		}
	}, { passive: true });
}

// ── Process panel (RAM click → top memory consumers) ──

const processPanel = document.getElementById('process-panel')!;
const procList = document.getElementById('proc-list')!;
const procClose = document.getElementById('proc-close')!;
const procBackdrop = document.getElementById('proc-backdrop')!;
const ramEl = document.getElementById('header-ram')!;

function loadProcesses() {
	procList.innerHTML = '<div class="proc-empty">Loading…</div>';
	fetch(apiPath('/api/system/processes')).then(r => r.json()).then((procs: any[]) => {
		if (!Array.isArray(procs) || !procs.length) {
			procList.innerHTML = '<div class="proc-empty">No processes</div>';
			return;
		}
		let html = '';
		for (const p of procs) {
			const rss = p.rss;
			const rssStr = rss < 1048576 ? (rss / 1024).toFixed(0) + 'K' : (rss / 1048576).toFixed(1) + 'M';
			html += '<div class="proc-row" data-pid="' + p.pid + '">'
				+ '<span class="proc-mem">' + p.mem + '%</span>'
				+ '<span class="proc-rss">' + rssStr + '</span>'
				+ '<span class="proc-cmd" title="' + escHtml(p.command) + '">' + escHtml(p.command) + '</span>'
				+ '<button class="proc-kill" title="Kill PID ' + p.pid + '">&times;</button>'
				+ '</div>';
		}
		procList.innerHTML = html;
		// Wire kill buttons
		for (const row of procList.querySelectorAll('.proc-row')) {
			const btn = row.querySelector('.proc-kill');
			if (!btn) continue;
			btn.addEventListener('click', (e) => {
				const r = (e.target as HTMLElement).closest('.proc-row') as HTMLElement;
				if (!r || !confirm('Kill PID ' + r.dataset.pid + '?')) return;
				fetch(apiPath('/api/system/kill'), {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ pid: parseInt(r.dataset.pid!, 10) }),
				}).then(res => res.json()).then(data => {
					if (data.ok) { r.style.opacity = '0.3'; }
					else { alert('Failed: ' + (data.error || 'unknown')); }
				}).catch(() => alert('Network error'));
			});
		}
	}).catch(() => {
		procList.innerHTML = '<div class="proc-empty">Failed to load</div>';
	});
}

function openProcessPanel() {
	processPanel.classList.add('open');
	procBackdrop.classList.add('open');
	loadProcesses();
}

function closeProcessPanel() {
	processPanel.classList.remove('open');
	procBackdrop.classList.remove('open');
}

ramEl.addEventListener('click', (e) => {
	e.stopPropagation();
	if (processPanel.classList.contains('open')) {
		closeProcessPanel();
	} else {
		openProcessPanel();
	}
});

procClose.addEventListener('click', closeProcessPanel);
procBackdrop.addEventListener('click', closeProcessPanel);

// ── Agent activity (sidebar session-icon coloring) ────────────────────────
// The hub probes every tmux session's output (even ones not open in the
// browser) and pushes { type: 'session.activity' } over /ws/activity.
// working  = orange icon; working → idle flashes green for 2s then clears.

const ACTIVITY_DONE_CLEAR_MS = 2000;
let activityWs: WebSocket | null = null;
let activityReconnectTimer: ReturnType<typeof setTimeout> | null = null;
const activityDoneTimers = new Map<string, ReturnType<typeof setTimeout>>();
const activityStates = new Map<string, { session: string; agentId?: string; state: 'working' | 'idle'; doneUntil?: number; unread?: boolean }>();
// Attach grace: opening a session triggers a resize redraw on the server;
// working flashes reported during this window are fake activity and ignored
// (the server also silences them; this is a belt-and-braces client gate).
const ACTIVITY_ATTACH_GRACE_MS = 5000;
const attachGraceUntil = new Map<string, number>();

function activityKey(session: string, agentId?: string): string {
	return (agentId ? 'a:' + agentId + ':' : 'l:') + session;
}

function applySessionActivity(session: string, agentId: string | undefined, state: 'working' | 'idle'): void {
	const key = activityKey(session, agentId);
	// Ignore fake "working" flashes within a session's attach grace window.
	if (state === 'working') {
		const graceUntil = attachGraceUntil.get(key);
		if (graceUntil && Date.now() < graceUntil) return;
	}
	const prev = activityStates.get(key);
	// Selected sessions get a transient green flash; unselected ones keep a
	// persistent green unread marker until the user opens the session.
	const isCurrent = session === currentSession && (agentId ?? null) === currentAgentId;
	const completed = state === 'idle' && prev?.state === 'working';
	activityStates.set(key, {
		session,
		agentId,
		state,
		doneUntil: completed ? Date.now() + ACTIVITY_DONE_CLEAR_MS : undefined,
		unread: completed ? !isCurrent : false,
	});
	const selector = agentId
		? '.session-item[data-agent="' + CSS.escape(agentId) + '"][data-session="' + CSS.escape(session) + '"]'
		: '.session-item[data-session="' + CSS.escape(session) + '"]:not([data-agent])';
	const el = sidebarContent.querySelector(selector) as HTMLElement | null;
	if (!el) return;
	applyActivityClass(el, key, activityStates.get(key)!);
}

function applyActivityClass(el: HTMLElement, key: string, rec: { session: string; agentId?: string; state: 'working' | 'idle'; doneUntil?: number; unread?: boolean }): void {
	const doneTimer = activityDoneTimers.get(key);
	if (doneTimer) { clearTimeout(doneTimer); activityDoneTimers.delete(key); }
	el.classList.remove('working', 'just-done');
	const isCurrent = rec.session === currentSession && (rec.agentId ?? null) === currentAgentId;
	if (rec.state === 'working') {
		el.classList.add('working');
	} else if (isCurrent && rec.doneUntil && Date.now() < rec.doneUntil) {
		// Selected session: working → idle flashes green briefly, then back to default.
		el.classList.add('just-done');
		activityDoneTimers.set(key, setTimeout(() => {
			el.classList.remove('just-done');
			activityDoneTimers.delete(key);
		}, Math.max(0, rec.doneUntil! - Date.now())));
	} else if (!isCurrent && rec.unread) {
		// Unselected session: persistent green unread marker until it is opened.
		el.classList.add('just-done');
	}
}

// Re-apply persisted activity colors after a sidebar re-render (10s poll).
function restoreActivityClasses(): void {
	for (const [key, rec] of activityStates) {
		const selector = rec.agentId
			? '.session-item[data-agent="' + CSS.escape(rec.agentId) + '"][data-session="' + CSS.escape(rec.session) + '"]'
			: '.session-item[data-session="' + CSS.escape(rec.session) + '"]:not([data-agent])';
		const el = sidebarContent.querySelector(selector) as HTMLElement | null;
		if (el) applyActivityClass(el, key, rec);
	}
}

// Drop the unread green marker of a session the user just opened. The green
// is intentionally not persisted across reloads/restarts — it is a "recently
// changed but unread" hint, not durable state.
function clearUnreadActivity(session: string, agentId?: string): void {
	const key = activityKey(session, agentId);
	const rec = activityStates.get(key);
	if (!rec) return;
	const timer = activityDoneTimers.get(key);
	if (timer) { clearTimeout(timer); activityDoneTimers.delete(key); }
	rec.doneUntil = undefined;
	rec.unread = false;
	const selector = agentId
		? '.session-item[data-agent="' + CSS.escape(agentId) + '"][data-session="' + CSS.escape(session) + '"]'
		: '.session-item[data-session="' + CSS.escape(session) + '"]:not([data-agent])';
	const el = sidebarContent.querySelector(selector) as HTMLElement | null;
	if (el) applyActivityClass(el, key, rec);
}

function connectActivityWs(): void {
	if (activityWs || activityReconnectTimer) return;
	const token = localStorage.getItem('tmux-web-token');
	const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
	let url = proto + '//' + location.host + '/ws/activity';
	if (token) url += '?token=' + encodeURIComponent(token);
	try {
		const ws = new WebSocket(url);
		activityWs = ws;
		ws.onmessage = (e) => {
			try {
				const msg = JSON.parse(String(e.data));
				if (msg && msg.type === 'session.activity' && typeof msg.session === 'string') {
					applySessionActivity(msg.session, msg.agentId || undefined, msg.state === 'working' ? 'working' : 'idle');
				}
			} catch {}
		};
		ws.onclose = () => {
			if (activityWs !== ws) return;
			activityWs = null;
			activityReconnectTimer = setTimeout(() => { activityReconnectTimer = null; connectActivityWs(); }, 5000);
		};
		ws.onerror = () => { try { ws.close(); } catch {} };
	} catch {
		activityWs = null;
	}
}

// ── Init ──

(window as any).__openSession = openSession;
(window as any).__refreshSidebar = renderSessionList;
renderSessionList();
collapseSidebar();
restoreActivityClasses();
connectActivityWs();

// Browser timers are throttled while the tab is hidden, so the 2s green
// 'just-done' timer can stall and leave a stale green icon. When the page
// becomes visible again, re-apply activity classes from persisted state
// (doneUntil timestamps), which clears any expired green immediately.
document.addEventListener('visibilitychange', () => {
	if (document.visibilityState === 'visible') restoreActivityClasses();
});

// Live sidebar refresh: agents come/go and their sessions change asynchronously
// (agent heartbeat ~15s, hub sweep ~10s). Re-render while the page is visible.
setInterval(() => {
	if (document.visibilityState === 'visible') renderSessionList();
}, 10_000);

initBots();

/**
 * Reopen whatever the user was looking at before the app was backgrounded or
 * killed (PWA cold start always begins at "/"). The record is validated against
 * the current data so a deleted session or bot just leaves the list.
 */
async function restoreLastView(): Promise<void> {
	const saved = readLastView();
	if (!saved) return;
	try {
		if (saved.kind === 'session') {
			await renderSessionList();
			const data = lastSidebarData;
			if (!data) return;
			const local = (data.recent || []).some((entry) => entry.name === saved.name);
			const remote = (data.agents || []).some((agent) =>
				agent.agentId === saved.agentId && (agent.sessions || []).some((entry) => entry.name === saved.name),
			);
			if (local || remote) void openSession(saved.name, saved.agentId);
			else clearLastView();
			return;
		}
		await (window as any).__botsReady;
		const bots = ((window as any).__botsSnapshot || []) as { id: string }[];
		if (bots.some((bot) => bot.id === saved.id)) (window as any).__openBot?.(saved.id);
		else clearLastView();
	} catch {
		/* restoration is best effort */
	}
}

void restoreLastView();
