import { cssVarsStyle } from '../theme.js';
import type { TmuxWebTheme, TerminalTheme } from '../themes/types.js';
import type { TerminalBufferConfig } from '../terminal-config.js';
import { newSessionModalCSS, newSessionModalHTML, newSessionModalScript, reducedMotion } from '../shared-layout.js';
import { icon } from '../icons.js';
import { escapeHtml } from '../html.js';

export type ShellConfig = {
	theme: TmuxWebTheme;
	/** Running package version, shown in Settings so a stale page is obvious. */
	version?: string;
	fsRoots: string[];
	terminalCfg: TerminalBufferConfig;
	scrollback: number;
	/** WS path prefix for terminal attach ('' or '/ws' local; '/ws/a/<agentId>' remote). */
	wsBase?: string;
};


function focusRing(accent = 'var(--panel-accent)'): string {
	return `box-shadow: 0 0 0 2px ${accent}; outline: none;`;
}

export function renderShell(cfg: ShellConfig): string {
	const { theme, fsRoots, terminalCfg, scrollback, wsBase } = cfg;
	const version = cfg.version ? escapeHtml(cfg.version) : '';

	// ram fetched client-side

	const shellCSS = `
  /* Stacking order, highest last. Keep a new layer inside this list instead of picking
     a number that happens to look right:
       5-8     chrome inside the bots view (transcript overlay, jump button, menus)
       149-150 sidebar drawer and its rail
       170     in-page menu sheets (bots "..." and mode pickers)
       200     fixed header
       300     git diff popover + process panel
       400-500 settings popover and its backdrop
       450     modal dialogs (bots modal): above the header and the drawer, below the
               app popovers opened from the header
       550-600 session edit popover + backdrop
   */
  /* Two extra type steps for dense UI: badges and captions. */
  :root {
    --text-3xs: 10px;
    --text-2xs: 11px;
    /* Two elevation steps: floating menus, and dialogs above them. */
    --shadow-pop: 0 8px 24px rgba(0, 0, 0, 0.18);
    --shadow-modal: 0 16px 48px rgba(0, 0, 0, 0.28);
    --overlay: rgba(0, 0, 0, 0.4);
  }
  *, *::before, *::after { box-sizing: border-box; }
  html, body {
    background: var(--page-bg); color: var(--page-fg);
    height: 100%; overflow: hidden;
    font-family: var(--font-sans); margin: 0; padding: 0;
  }

  /* ── Fixed header ── */
  .fixed-header {
    position: fixed; top: 0; left: 0; right: 0; z-index: 200;
    height: calc(48px + env(safe-area-inset-top, 0px));
    padding-top: env(safe-area-inset-top, 0px);
    background: color-mix(in srgb, var(--panel-bg) 92%, transparent);
    backdrop-filter: blur(12px);
    border-bottom: 1px solid var(--panel-border);
    display: flex; align-items: center; gap: 8px;
    padding-left: 12px; padding-right: 12px;
    box-sizing: border-box;
    /* Last line of defence: a long branch name, a wide readout or a badge must not
       push the strip past the viewport edge and clip something off-screen. */
    overflow: hidden;
  }
  .fixed-header .brand {
    font-size: var(--text-base); font-weight: 600; color: var(--page-fg);
    flex-shrink: 0;
    /* The logo is the session-list toggle on a phone, so it needs a real touch
       target (44px) rather than the height of the text itself. */
    display: inline-flex; align-items: center;
    min-height: 44px; padding: 0 6px; margin-left: -6px;
    border-radius: 8px; cursor: pointer;
    touch-action: manipulation; -webkit-tap-highlight-color: transparent;
    user-select: none;
  }
  .fixed-header .brand:active { background: color-mix(in srgb, var(--panel-accent) 10%, transparent); }
  .fixed-header .brand:focus-visible { ${focusRing()} }
  .fixed-header .brand span { color: var(--panel-accent); font-weight: 500; }
  .fixed-header .brand a { color: inherit; text-decoration: none; }
  /* Git status and the RAM readout share a right-aligned group. The push lives on the
     group, not on #header-git: that element is hidden whenever there are no changes,
     and an auto margin on a display:none child takes the RAM readout with it. */
  .header-meta {
    margin-left: auto; display: flex; align-items: center; gap: 8px; min-width: 0;
  }
  #header-git {
    flex-shrink: 1; min-width: 0; max-width: 100%;
    overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
    font-size: 11px; font-family: var(--font-mono);
    color: var(--panel-muted); cursor: pointer;
    padding: 0 4px; display: none;
  }
  #header-git:hover { color: var(--panel-accent); }
  #header-git .branch { color: var(--panel-accent); font-weight: 500; }
  #header-git .diff-add { color: var(--panel-success); }
  #header-git .diff-del { color: var(--panel-danger); }
  #header-git .sep { margin: 0 3px; color: var(--panel-muted); opacity: 0.4; }
  .header-actions { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
  #header-ram {
    flex-shrink: 0;
    font-size: 11px; font-family: var(--font-mono);
    color: color-mix(in srgb, var(--page-fg) 55%, transparent);
    white-space: nowrap; cursor: pointer;
    padding: 2px 4px; border-radius: 4px;
    transition: background 0.15s;
  }
  #header-ram:hover { background: color-mix(in srgb, var(--panel-accent) 8%, transparent); }

  /* ── App layout ── */
  .app-layout {
    display: flex;
    height: 100dvh;
    overflow: hidden;
    padding-top: calc(48px + env(safe-area-inset-top, 0px));
    /* No height transition: on iOS WebKit a 50ms animated height makes
       ResizeObserver fire with intermediate sizes while load_history
       rewrites the buffer, corrupting line wrapping (see issue #4). */
  }

  /* ── Sidebar ── */
  .sidebar {
    flex: 0 0 250px;
    display: flex;
    flex-direction: column;
    border-right: 1px solid var(--panel-border);
    background: var(--page-bg);
    overflow: hidden;
  }
  .sidebar-content {
    flex: 1;
    overflow-y: auto;
    padding: 8px;
  }
  .sidebar-footer {
    display: flex;
    border-top: 1px solid var(--panel-border);
    padding: 4px 6px;
    gap: 2px;
  }
  .sidebar-footer .mode-btn {
    flex: 1;
    display: flex; align-items: center; justify-content: center;
    min-height: 40px;
    background: none; border: none; color: var(--panel-muted);
    cursor: pointer; border-radius: 8px;
    font-size: 18px; line-height: 1;
    transition: color 0.15s, background 0.15s;
  }
  .sidebar-footer .mode-btn:hover { color: var(--panel-accent); background: color-mix(in srgb, var(--panel-accent) 8%, transparent); }
  .sidebar-footer .mode-btn.active { color: var(--panel-accent); background: color-mix(in srgb, var(--panel-accent) 10%, transparent); }
  .sidebar-footer .mode-btn:focus-visible { ${focusRing()} }

  /* ── Sidebar session mode ── */
  .session-item {
    display: flex; align-items: center; gap: 8px;
    padding: 10px 12px; border-radius: 8px;
    cursor: pointer; font-size: var(--text-sm); color: var(--page-fg);
    touch-action: manipulation;
    text-decoration: none; margin-bottom: 2px;
    transition: background 0.1s;
  }
  /* The author-level display:flex on .session-item outranks the UA rule for [hidden],
     so folded bot groups need this line to actually disappear. */
  .session-item[hidden] { display: none; }
  .session-item:hover { background: color-mix(in srgb, var(--panel-accent) 8%, transparent); }
  .session-item.active { background: color-mix(in srgb, var(--panel-accent) 12%, transparent); color: var(--panel-accent); font-weight: 500; }
  .session-item .meta { margin-left: auto; font-size: var(--text-xs); color: var(--panel-muted); white-space: nowrap; }
  .session-item svg { width: 16px; height: 16px; flex-shrink: 0; fill: currentColor; }
  .session-edit-btn {
    display: none; margin-left: auto; flex-shrink: 0;
    background: none; border: none; cursor: pointer;
    color: var(--panel-muted); padding: 2px 4px; border-radius: 4px;
    line-height: 1; transition: color 0.1s, background 0.1s;
  }
  .session-item:hover .session-edit-btn { display: flex; align-items: center; }
  .session-edit-btn:hover { color: var(--panel-accent); background: color-mix(in srgb, var(--panel-accent) 8%, transparent); }
  /* No hover on touch devices: keep the session menu (and "create bot here") reachable. */
  @media (hover: none) {
    .session-edit-btn { display: flex; align-items: center; opacity: 0.7; }
    .session-item.active .session-edit-btn { opacity: 1; color: var(--panel-accent); }
  }
  .session-edit-btn:focus-visible { ${focusRing()} }

  .sidebar-section-label {
    font-size: var(--text-xs); text-transform: uppercase; letter-spacing: 0.05em;
    color: var(--panel-muted); padding: 8px 12px 4px; font-weight: 500;
  }
  .sidebar-section-label.agent-offline-label { color: color-mix(in srgb, var(--panel-muted) 60%, transparent); }
  .sidebar-section-label.clickable {
    cursor: pointer;
    user-select: none;
    transition: color 0.15s;
  }
  .sidebar-section-label.clickable:hover { color: var(--panel-accent); }
  .session-group-header {
    display: flex; align-items: center; gap: 6px;
    padding: 7px 12px 3px; cursor: pointer; user-select: none;
    font-size: var(--text-xs); font-weight: 500; color: var(--panel-muted);
  }
  .session-group-header:hover { color: var(--page-fg); }
  .sg-folder { flex-shrink: 0; font-size: 12px; }
  .sg-label {
    flex: 1; overflow: hidden; white-space: nowrap;
    direction: rtl; text-align: left; text-overflow: ellipsis;
  }
  .session-group-body.collapsed { display: none; }
  .session-group-body .session-item { padding-left: 30px; }
  .session-item.session-offline { opacity: 0.5; cursor: default; }
  .session-item.session-tombstone { opacity: 0.55; cursor: default; }
  .session-item.session-tombstone span { text-decoration: line-through; text-decoration-color: color-mix(in srgb, var(--panel-muted) 70%, transparent); text-underline-offset: 3px; }
  .session-item.session-tombstone:hover { background: transparent; }
  .tombstone-label { opacity: 0.8; }
  .session-item.working svg { color: #f5a623; }
  .session-item.just-done svg { color: var(--panel-success); }
  .session-item .meta { margin-left: auto; }
  .new-session-sidebar-btn {
    display: flex; align-items: center; gap: 8px;
    width: 100%; padding: 10px 12px; border-radius: 8px; margin-bottom: 6px;
    background: none; border: 1px dashed var(--panel-border); color: var(--panel-muted);
    cursor: pointer; font-size: var(--text-sm); font-family: inherit;
    transition: color 0.15s, border-color 0.15s, background 0.15s;
  }
  .new-session-sidebar-btn:hover {
    color: var(--panel-accent); border-color: var(--panel-accent);
    background: color-mix(in srgb, var(--panel-accent) 6%, transparent);
  }
  .new-session-sidebar-btn:focus-visible { ${focusRing()} }
  .new-session-sidebar-btn svg { width: 16px; height: 16px; fill: currentColor; }

  /* ── Sidebar files mode ── */
  .file-tree-item {
    display: flex; align-items: center; gap: 6px;
    padding: 6px 10px; border-radius: 8px; cursor: pointer;
    font-size: var(--text-sm); color: var(--page-fg);
    transition: background 0.1s; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .file-tree-item:hover { background: color-mix(in srgb, var(--panel-accent) 8%, transparent); }
  .file-tree-item svg { width: 16px; height: 16px; flex-shrink: 0; fill: currentColor; }
  .file-tree-item.file { color: var(--panel-muted); }
  .file-tree-item .file-icon { flex-shrink: 0; }
  .file-tree-empty { font-size: var(--text-xs); color: var(--panel-muted); padding: 12px; text-align: center; }
  .file-tree-error { font-size: var(--text-xs); color: color-mix(in srgb, var(--panel-danger) 88%, #000); padding: 12px; }
  .file-tree-info { font-size: var(--text-xs); color: var(--panel-muted); padding: 12px; line-height: 1.5; }
  .file-tree-info code { background: color-mix(in srgb, var(--panel-accent) 8%, transparent); padding: 2px 6px; border-radius: 4px; }

  /* ── Files view: sticky path bar + landing groups ── */
  .files-head {
    position: sticky; top: 0; z-index: 6;
    display: flex; align-items: center; gap: 6px;
    margin: -8px -8px 6px; padding: 6px 8px;
    background: color-mix(in srgb, var(--page-bg) 92%, var(--panel-bg));
    border-bottom: 1px solid var(--panel-border);
    backdrop-filter: blur(8px);
  }
  .files-crumbs {
    display: flex; align-items: center; gap: 2px;
    flex: 1 1 auto; min-width: 0; overflow-x: auto;
    scrollbar-width: none;
  }
  .files-crumbs::-webkit-scrollbar { display: none; }
  .files-crumb {
    flex: 0 0 auto; border: none; background: none;
    color: var(--panel-muted); font: inherit;
    font-size: 11.5px; font-family: var(--font-mono);
    padding: 3px 5px; border-radius: 6px; white-space: nowrap;
    cursor: pointer; touch-action: manipulation;
  }
  button.files-crumb:hover { color: var(--panel-accent); background: color-mix(in srgb, var(--panel-accent) 10%, transparent); }
  .files-crumb:last-child { color: var(--page-fg); }
  .files-sep { color: var(--panel-muted); opacity: 0.45; font-size: 10px; flex: 0 0 auto; }
  .files-actions { display: flex; gap: 4px; flex: 0 0 auto; }
  .files-icon-btn {
    width: 26px; height: 26px; flex: 0 0 auto;
    display: inline-flex; align-items: center; justify-content: center;
    border: 1px solid var(--panel-border); border-radius: 6px;
    background: var(--page-bg); color: var(--panel-muted);
    cursor: pointer; touch-action: manipulation;
    transition: color 0.15s, border-color 0.15s;
  }
  .files-icon-btn:hover { color: var(--panel-accent); border-color: var(--panel-accent); }
  .files-icon-btn:disabled { opacity: 0.35; cursor: default; }
  .files-icon-btn:disabled:hover { color: var(--panel-muted); border-color: var(--panel-border); }
  .files-group-label {
    padding: 10px 10px 4px; font-size: 10px; letter-spacing: 0.06em;
    text-transform: uppercase; color: var(--panel-muted);
  }
  .file-tree-item .file-tree-path {
    margin-left: auto; padding-left: 8px; flex: 0 1 auto;
    font-size: 10px; color: var(--panel-muted); font-family: var(--font-mono);
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  @media (pointer: coarse) {
    .files-icon-btn { width: 40px; height: 40px; }
    .files-crumb { padding: 8px 6px; }
  }

  .file-tree-item .file-tree-bot-btn {
    margin-left: auto; flex: 0 0 auto;
    display: inline-flex; align-items: center; justify-content: center;
    width: 20px; height: 20px; line-height: 1;
    border: 1px solid var(--panel-border); border-radius: 6px;
    background: transparent; color: var(--panel-muted);
    font-size: 13px; cursor: pointer; opacity: 0.55;
  }
  .file-tree-item:hover .file-tree-bot-btn { opacity: 1; color: var(--panel-accent); border-color: var(--panel-accent); }
  @media (hover: none) { .file-tree-item .file-tree-bot-btn { opacity: 0.8; } }
  .bots-group-label { display: flex; align-items: center; gap: 6px; }
  .bots-group-add { width: 18px; height: 18px; font-size: 12px; margin-left: auto; opacity: 0.5; }
  .bots-group-label:hover .bots-group-add { opacity: 1; }

  .file-tree-create-bot { color: var(--panel-accent); font-size: var(--text-xs); gap: 6px; }
  .file-tree-bot-plus { display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px; border: 1px solid currentColor; border-radius: 4px; }
  .file-tree-bot-plus svg { width: 11px; height: 11px; }

  /* Bots merged into session groups. The left bar carries the run state; it is an
     inset shadow rather than a border so the row width never shifts. */
  .session-item.bot-item {
    box-shadow: inset 3px 0 0 color-mix(in srgb, var(--bot-status, var(--panel-accent)) 80%, transparent);
  }
  /* The bot glyph carries the run state (colour set per row in shell-client). */
  /* Sub-bots sit under their parent. The indent carries that on its own now - the
     corner glyph that used to mark them read as a stray bracket, and the count chip on
     the parent row already says there is a group to open.
     It has to be measured from the group body's 30px, not from zero: 28px here (which
     outranks the group rule) put children two pixels *left* of their parent. 52px is
     that 30px plus one clear step of 22px, still leaving ~250px of title on a 360px
     screen. */
  .session-item.bot-item.bot-child { padding-left: 52px; }
  /* "3 sub-bots" on the parent row: the count is the reason to open the group, so it
     rides on the right edge where the other row metadata sits. A button, because it
     folds the group without leaving the chat. */
  .bot-child-count {
    margin-left: auto; flex-shrink: 0;
    background: none; border: none; padding: 2px 4px; border-radius: 4px;
    font: inherit; font-size: var(--text-3xs); font-family: var(--font-mono);
    color: var(--panel-muted); cursor: pointer; touch-action: manipulation;
  }
  .bot-child-count:hover { color: var(--page-fg); background: color-mix(in srgb, var(--panel-accent) 10%, transparent); }
  /* The indent eats into the room a title has. Flex items do not shrink below their
     text by default, so a long bot name used to be clipped mid-glyph by the sidebar
     edge; truncate it instead. The count chip is a button and is unaffected. */
  .session-item.bot-item > span {
    min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
  }
  .session-item.bot-item .bot-icon {
    width: 17px; height: 17px; flex-shrink: 0;
    fill: var(--bot-status, var(--panel-accent));
    transition: fill 0.2s;
  }
  /* Slightly smaller for sub-bots: the size difference reads as one step down in the
     tree, and the status colour still comes from the same --bot-status variable, so
     the running pulse (which targets .bot-icon) keeps working unchanged. The selector
     repeats the parent's specificity on purpose - a bare .bot-icon-child would lose to
     .session-item.bot-item .bot-icon and stay at 17px. */
  .session-item.bot-item .bot-icon-child { width: 15px; height: 15px; opacity: 0.9; }
  /* One visual channel per meaning: the row background says "this is the session
     you are looking at", the bar and the glyph say what the bot is doing. Without
     this the status tint outranked .session-item.active and the open row was
     impossible to pick out. A hairline ring makes the open row unmistakable without
     touching the status bar on the left. */
  .session-item.bot-item.active {
    background: color-mix(in srgb, var(--panel-accent) 18%, transparent);
    color: var(--panel-accent); font-weight: 500;
    box-shadow:
      inset 0 0 0 1px color-mix(in srgb, var(--panel-accent) 35%, transparent),
      inset 3px 0 0 color-mix(in srgb, var(--bot-status, var(--panel-accent)) 80%, transparent);
  }
  /* Waiting on you: breathe, so a running conversation is noticed without a badge.
     That applies to every bot (a human is needed, opened or not).
     "Working" uses its own slower, shallower curve so busy and needs-you read
     differently - and it applies to sub-bots too, since their glyph and their dot in
     the strip are the only sign they are alive.
     A finished bot is deliberately static: completed is a resting state, and the
     accent colour is the only thing marking it as unseen.
     Everything here respects reduced motion. */
  @media (prefers-reduced-motion: no-preference) {
    .session-item.bot-item[data-status="waiting_approval"] .bot-icon,
    .session-item.bot-item[data-status="waiting_input"] .bot-icon {
      animation: bot-wait 1.8s ease-in-out infinite;
    }
    /* Sidebar glyph of any bot that is working. */
    .session-item.bot-item[data-status="running"] .bot-icon {
      animation: bot-run 2.2s ease-in-out infinite;
    }
    /* A folded group whose sub-bot is running breathes too, so a parent sitting at
       "done" does not look idle while its worker is busy. Only the animation is added:
       --bot-status and data-status keep describing the parent's own state, and the same
       animation name means a parent that is itself running does not pulse twice. */
    .session-item.bot-item.bot-group-running .bot-icon {
      animation: bot-run 2.2s ease-in-out infinite;
    }
    /* Its dot in the sub-bot strip (kept in one place, so the two duplicated strip
       blocks in the mobile query cannot drift apart). */
    .bv-child[data-status="running"] .bv-child-dot {
      animation: bot-run 2.2s ease-in-out infinite;
    }
    /* The header pill breathes very faintly - subtler than the glyph, because it
       carries text. */
    .bv-status[data-status="running"] {
      animation: bot-run 2.2s ease-in-out infinite;
    }
  }
  @keyframes bot-wait { 0%, 100% { opacity: 1; } 50% { opacity: 0.4; } }
  @keyframes bot-run { 0%, 100% { opacity: 1; } 50% { opacity: 0.55; } }
  .settings-item { display: flex; align-items: center; gap: 8px; width: 100%; text-align: left; background: none; border: none; color: inherit; font: inherit; cursor: pointer; }
  .settings-item-icon { display: inline-flex; color: var(--panel-muted); flex: 0 0 auto; }
  .settings-item #bots-inbox-badge { margin-left: auto; }
  /* "Add to this folder" — one entry point for a session or a bot. */
  .session-group-header .sg-add-btn {
    margin-left: auto; flex: 0 0 auto;
    display: inline-flex; align-items: center; justify-content: center;
    width: 28px; height: 28px; padding: 0;
    border: 1px solid transparent; border-radius: 6px;
    background: transparent; color: var(--panel-muted);
    cursor: pointer; opacity: 0.6; touch-action: manipulation;
    transition: color 0.15s, border-color 0.15s, opacity 0.15s;
  }
  .session-group-header:hover .sg-add-btn { opacity: 1; color: var(--panel-accent); border-color: var(--panel-accent); }
  .session-group-header .sg-add-btn:focus-visible { ${focusRing()} }
  @media (hover: none) { .session-group-header .sg-add-btn { opacity: 0.9; } }
  @media (pointer: coarse) { .session-group-header .sg-add-btn { width: 44px; height: 44px; opacity: 1; } }
  .bv-mode { display: inline-flex; }
  .bv-mode-btn, .bv-icon-btn {
    display: inline-flex; align-items: center; justify-content: center;
    width: 28px; height: 28px; padding: 0; flex: 0 0 auto;
    background: var(--page-bg); color: var(--panel-muted);
    border: 1px solid var(--panel-border); border-radius: 8px;
    cursor: pointer; touch-action: manipulation;
    transition: color 0.15s, border-color 0.15s, background 0.15s;
  }
  .bv-mode-btn:hover, .bv-icon-btn:hover { border-color: var(--panel-accent); color: var(--panel-accent); }
  .bv-mode-btn[aria-expanded="true"], .bv-icon-btn[aria-expanded="true"] {
    border-color: var(--panel-accent); color: var(--panel-accent);
    background: color-mix(in srgb, var(--panel-accent) 10%, transparent);
  }
  /* The shield glyph carries the mode: plain = supervised, arrow = delegated,
     exclamation = everyone runs unattended. */
  .bv-mode-btn[data-mode="parent-supervised"] { color: var(--panel-accent); }
  .bv-mode-btn[data-mode="full-access"] { color: var(--panel-warn); border-color: color-mix(in srgb, var(--panel-warn) 45%, var(--panel-border)); }
  /* One menu component for every "pick an action" surface: the bots mode picker,
     the bots overflow sheet and the sidebar's add button (see browser/menu.ts).
     z-index 170 keeps a sheet above the sidebar drawer (150) on a phone. */
  .bv-menu {
    position: absolute; right: 12px; top: 46px; z-index: 170;
    width: min(320px, calc(100vw - 24px));
    background: var(--panel-bg); border: 1px solid var(--panel-border);
    border-radius: 12px; padding: 4px; display: flex; flex-direction: column; gap: 2px;
    box-shadow: var(--shadow-pop);
  }
  .bv-menu[hidden] { display: none; }
  /* Anchored to its button instead of the bots header's fixed slot. */
  .bv-menu.anchored { position: fixed; top: auto; right: auto; width: min(264px, calc(100vw - 24px)); }
  .bv-menu-item {
    display: grid; grid-template-columns: 18px minmax(0, 1fr) 14px;
    align-items: start; gap: 8px; text-align: left;
    background: none; border: none; border-radius: 8px; padding: 8px 9px;
    color: var(--page-fg); cursor: pointer; font: inherit; touch-action: manipulation;
  }
  .bv-menu-item:hover { background: color-mix(in srgb, var(--panel-accent) 8%, transparent); }
  .bv-menu-item.active { background: color-mix(in srgb, var(--panel-accent) 12%, transparent); }
  .bv-menu-item:disabled { opacity: 0.45; cursor: default; }
  .bv-menu-icon { color: var(--panel-muted); padding-top: 1px; }
  .bv-menu-item.active .bv-menu-icon { color: var(--panel-accent); }
  .bv-menu-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .bv-menu-text b { font-size: var(--text-xs); font-weight: 600; }
  .bv-menu-text span { font-size: var(--text-2xs); color: var(--panel-muted); line-height: 1.45; }
  .bv-menu-check { color: var(--panel-accent); visibility: hidden; padding-top: 2px; }
  .bv-menu-item.active .bv-menu-check { visibility: visible; }
  .bv-menu-item.danger { color: var(--panel-danger); }
  .bv-menu-item.danger .bv-menu-icon { color: inherit; }
  .bv-menu-sep { height: 1px; margin: 2px 4px; background: var(--panel-border); }
  /* Action rows have a single line of text: centre them in the row. */
  .bv-menu:not(.bv-mode-menu) .bv-menu-item { align-items: center; grid-template-columns: 18px minmax(0, 1fr); }
  .bv-menu:not(.bv-mode-menu) .bv-menu-text b { font-size: 13px; font-weight: 500; }
  .bv-actions .btn {
    height: 28px; min-height: 28px; padding: 0 10px;
    font-size: var(--text-2xs); border-radius: 8px;
  }
  .bv-actions .btn[hidden] { display: none; }

  /* ── Git status indicators ── */
  .git-branch-badge {
    display: flex; align-items: center; gap: 6px;
    padding: 4px 10px; margin: 4px 8px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--panel-accent) 12%, transparent);
    color: var(--panel-accent);
    font-size: var(--text-2xs); font-family: var(--font-mono);
    font-weight: 500; cursor: pointer;
  }
  .git-branch-badge svg { width: 14px; height: 14px; flex-shrink: 0; }
  .sidebar-git:hover .git-branch-badge { background: color-mix(in srgb, var(--panel-accent) 18%, transparent); }
  .git-diff-stats {
    font-size: var(--text-3xs); color: var(--panel-muted);
    margin: 2px 8px 6px 8px; padding: 0 10px;
    font-family: var(--font-mono); cursor: pointer;
    /* The sidebar is narrow and the counts sit next to a branch name: truncate rather
       than widen the sidebar. */
    overflow: hidden; white-space: nowrap; text-overflow: ellipsis; min-width: 0;
  }
  .sidebar-git:hover .git-diff-stats { color: var(--page-fg); }
  .git-diff-stats .add { color: var(--panel-success); }
  .git-diff-stats .del { color: var(--panel-danger); }
  .file-tree-item.git-mod { border-left: 3px solid #eab308; padding-left: 7px; }
  .file-tree-item.git-add { border-left: 3px solid var(--panel-success); padding-left: 7px; }
  .file-tree-item.git-del { border-left: 3px solid var(--panel-danger); padding-left: 7px; }
  .file-tree-item.git-untracked { border-left: 3px solid var(--panel-muted); padding-left: 7px; opacity: 0.75; }
  .git-file-status {
    display: inline-flex; align-items: center; justify-content: center;
    width: 16px; height: 16px; border-radius: 4px;
    font-size: 9px; font-weight: 700; flex-shrink: 0;
    margin-right: 2px;
  }
  .git-file-status.M { background: #eab30822; color: #eab308; }
  .git-file-status.A { background: color-mix(in srgb, var(--panel-success) 13%, transparent); color: var(--panel-success); }
  .git-file-status.D { background: color-mix(in srgb, var(--panel-danger) 13%, transparent); color: var(--panel-danger); }
  .git-file-status.\? { background: var(--panel-muted); color: var(--page-bg); }
  .git-file-status.R { background: #3b82f622; color: #3b82f6; }
  .git-loading {
    font-size: 11px; color: var(--panel-muted);
    padding: 4px 12px; font-style: italic;
  }

  /* ── Git diff view in main area (wide screen) ── */
  #git-diff-view {
    overflow: hidden;
  }
  .gd-content {
    flex: 1; overflow: auto;
    background: var(--page-bg);
    font-family: var(--font-mono);
    font-size: 12px; line-height: 1.6;
    padding: 8px 0;
  }
  .gd-content .diff-line {
    display: flex; white-space: pre; min-height: 20px;
    padding: 0 16px;
  }
  .gd-content .diff-line.add { background: color-mix(in srgb, var(--panel-success) 5%, transparent); color: var(--panel-success); }
  .gd-content .diff-line.del { background: color-mix(in srgb, var(--panel-danger) 5%, transparent); color: var(--panel-danger); }
  .gd-content .diff-line.hunk { color: #3b82f6; }
  .gd-content .diff-line.header { color: var(--panel-muted); font-weight: 500; }
  .gd-content .diff-line .ln-no {
    display: inline-block; width: 40px; text-align: right;
    color: var(--panel-muted); opacity: 0.4; flex-shrink: 0; margin-right: 16px;
    user-select: none;
  }
  .gd-content .diff-line .ln-body { flex: 1; overflow: hidden; }

  /* ── Git diff popover ── */
  .git-popover-backdrop {
    display: none; position: fixed; inset: 0; z-index: 300;
  }
  .git-popover-backdrop.open { display: block; }
  .git-popover {
    display: none; position: fixed; z-index: 350;
    background: var(--panel-bg); border: 1px solid var(--panel-border);
    border-radius: 12px; box-shadow: var(--shadow-pop);
    /* No min-width: on a narrow screen a 320px floor is wider than the viewport and
       the popover runs off the right edge. Width comes from the clamp alone. */
    width: min(480px, calc(100vw - 24px)); max-height: 60vh;
    /* overflow-y: auto forces the horizontal axis to auto as well, which is how a single
       long path turned into a sideways scrollbar (and looked like clipped text). */
    overflow-y: auto; overflow-x: hidden; padding: 4px 0;
  }
  .git-popover.open { display: block; }
  .git-popover-header {
    padding: 8px 12px 4px; font-size: 10px; text-transform: uppercase;
    letter-spacing: 0.05em; color: var(--panel-muted); font-weight: 500;
    overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
  }
  .git-popover-item {
    display: flex; align-items: center; gap: 6px; min-width: 0;
    padding: 7px 12px; font-size: 11px; font-family: var(--font-mono);
    color: var(--page-fg); cursor: default;
  }
  .git-popover-item:hover { background: color-mix(in srgb, var(--panel-accent) 6%, transparent); }
  /* The path absorbs the leftover width and truncates: the numbers on the right keep
     their place instead of being pushed out of the popover. */
  .git-popover-item .file-path {
    flex: 1 1 auto; min-width: 0;
    overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
  }
  .git-popover-item .file-add { color: var(--panel-success); flex-shrink: 0; width: 36px; text-align: right; }
  .git-popover-item .file-del { color: var(--panel-danger); flex-shrink: 0; width: 36px; text-align: right; }
  .git-popover-footer {
    padding: 6px 12px 6px; border-top: 1px solid var(--panel-border);
    min-width: 0; overflow: hidden;
  }
  .git-popover-footer button {
    width: 100%; padding: 8px; border: none; border-radius: 8px;
    background: none; color: var(--panel-accent); font-size: var(--text-xs);
    cursor: pointer; font-family: inherit;
  }
  .git-popover-footer button:hover { background: color-mix(in srgb, var(--panel-accent) 8%, transparent); }

  /* ── Git diff detail view ── */
  .git-diff-view {
    padding: 0; font-family: var(--font-mono);
  }
  .git-diff-view .diff-header {
    display: flex; align-items: center; gap: 8px;
    padding: 8px 12px; border-bottom: 1px solid var(--panel-border);
  }
  .git-diff-view .diff-back {
    background: none; border: none; color: var(--panel-accent);
    cursor: pointer; padding: 2px 8px; border-radius: 6px;
    font-size: 11px; font-family: inherit;
  }
  .git-diff-view .diff-back:hover { background: color-mix(in srgb, var(--panel-accent) 10%, transparent); }
  .git-diff-view .diff-filename {
    flex: 1; font-size: 11px; font-weight: 500; color: var(--page-fg);
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .git-diff-view .diff-filesize {
    font-size: 10px; color: var(--panel-muted); flex-shrink: 0;
  }
  .git-diff-view .diff-content {
    max-height: 50vh; overflow: auto;
    padding: 8px 0; font-size: 10px; line-height: 1.5;
  }
  .git-diff-view .diff-line {
    display: flex; white-space: pre; min-height: 18px;
    padding: 0 12px;
  }
  .git-diff-view .diff-line.ln { background: var(--page-bg); }
  .git-diff-view .diff-line.add { background: color-mix(in srgb, var(--panel-success) 7%, transparent); color: var(--panel-success); }
  .git-diff-view .diff-line.del { background: color-mix(in srgb, var(--panel-danger) 7%, transparent); color: var(--panel-danger); }
  .git-diff-view .diff-line.header { color: var(--panel-muted); font-weight: 500; }
  .git-diff-view .diff-line.hunk { color: #3b82f6; }
  .git-diff-view .diff-line .ln-no {
    display: inline-block; width: 36px; text-align: right;
    color: var(--panel-muted); opacity: 0.5; flex-shrink: 0; margin-right: 12px;
    user-select: none;
  }
  .git-diff-view .diff-line .ln-body { flex: 1; overflow: hidden; }
  .git-diff-view .diff-empty {
    padding: 24px 12px; text-align: center; color: var(--panel-muted);
    font-size: 11px;
  }

  /* ── Process panel (RAM click) ── */
  #process-panel {
    position: fixed; top: 52px; right: 12px; z-index: 300;
    background: var(--panel-bg); border: 1px solid var(--panel-border);
    border-radius: 8px;
    box-shadow: var(--shadow-pop);
    min-width: 340px; max-width: 480px;
    max-height: 70vh;
    display: none; flex-direction: column;
    font-size: 12px;
  }
  #process-panel.open { display: flex; }
  #process-panel .panel-header {
    display: flex; justify-content: space-between; align-items: center;
    padding: 8px 12px;
    border-bottom: 1px solid var(--panel-border);
    font-weight: 600; font-size: 11px; text-transform: uppercase;
    letter-spacing: 0.5px; color: var(--panel-muted);
  }
  #process-panel .panel-header button {
    background: none; border: none; color: var(--panel-muted);
    cursor: pointer; padding: 2px 6px; border-radius: 4px; font-size: 14px;
  }
  #process-panel .panel-header button:hover { color: var(--page-fg); background: color-mix(in srgb, var(--panel-accent) 8%, transparent); }
  #process-panel .proc-list { overflow-y: auto; flex: 1; padding: 4px 0; }
  #process-panel .proc-row {
    display: flex; align-items: center; gap: 6px;
    padding: 4px 12px;
  }
  #process-panel .proc-row:hover { background: color-mix(in srgb, var(--panel-accent) 4%, transparent); }
  #process-panel .proc-mem { width: 44px; text-align: right; font-family: var(--font-mono); color: var(--panel-muted); flex-shrink: 0; }
  #process-panel .proc-rss { width: 60px; text-align: right; font-family: var(--font-mono); color: var(--panel-muted); flex-shrink: 0; }
  #process-panel .proc-cmd {
    flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    color: var(--page-fg);
  }
  #process-panel .proc-kill {
    background: none; border: none; color: var(--panel-muted);
    cursor: pointer; padding: 2px 6px; border-radius: 4px; font-size: 13px; flex-shrink: 0;
  }
  #process-panel .proc-kill:hover { color: var(--panel-danger); background: color-mix(in srgb, var(--panel-danger) 10%, transparent); }
  #process-panel .proc-empty { padding: 24px; text-align: center; color: var(--panel-muted); }

  @media (max-width: 600px) {
    #process-panel {
      top: auto; bottom: 0; left: 0; right: 0;
      min-width: 0; max-width: none; max-height: 60vh;
      border-radius: 12px 12px 0 0;
    }
  }

  /* ── Main area ── */
  .main-area {
    flex: 1;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    position: relative;
  }
  .main-placeholder {
    display: flex; align-items: center; justify-content: center;
    flex: 1; color: var(--panel-muted); font-size: var(--text-sm);
    text-align: center; line-height: 1.6; padding: 24px;
  }

  /* ── File editor in main area ── */
  .file-editor-toolbar {
    display: flex; align-items: center; gap: 8px;
    padding: 10px 16px; border-bottom: 1px solid var(--panel-border);
    flex-wrap: wrap;
  }
  .file-editor-toolbar .path {
    font-size: var(--text-xs); font-family: var(--font-mono);
    color: var(--panel-muted); flex: 1; word-break: break-all; min-width: 0;
  }
  .file-editor-toolbar .status { font-size: var(--text-xs); color: var(--panel-muted); }
  .file-editor-content {
    flex: 1; display: flex; flex-direction: column;
  }
  .file-editor-content textarea {
    flex: 1; width: 100%; padding: 16px;
    background: var(--page-bg); border: none;
    color: var(--page-fg); font-size: var(--text-sm); font-family: var(--font-mono);
    resize: none; outline: none;
  }
  .file-editor-new {
    display: flex; gap: 8px; padding: 8px 16px;
    border-top: 1px solid var(--panel-border);
  }
  .file-editor-new input {
    flex: 1; padding: 8px 12px;
    background: var(--page-bg); border: 1px solid var(--panel-border);
    border-radius: 8px; color: var(--page-fg); font-size: var(--text-sm);
    font-family: var(--font-mono); outline: none;
  }
  .file-editor-new input:focus { border-color: var(--panel-accent); }

  /* ── Buttons ── */
  .btn {
    display: inline-flex; align-items: center; justify-content: center;
    min-height: 36px; padding: 6px 14px; border-radius: 8px;
    font-size: var(--text-sm); font-family: inherit; cursor: pointer;
    /* No double-tap zoom on iOS: a second tap should press the button again,
       not zoom the page. */
    touch-action: manipulation;
    border: 1px solid var(--panel-border); background: var(--panel-bg);
    color: var(--page-fg); transition: color 0.15s, border-color 0.15s, filter 0.15s; text-decoration: none;
  }
  .btn:hover { border-color: var(--panel-accent); color: var(--panel-accent); }
  .btn:focus-visible { ${focusRing()} }
  .btn.primary { background: var(--panel-accent); border-color: var(--panel-accent); color: var(--panel-accent-on); font-weight: 500; }
  .btn.primary:hover { color: var(--panel-accent-on); filter: brightness(1.08); }
  .btn.danger { color: color-mix(in srgb, var(--panel-danger) 88%, #000); border-color: color-mix(in srgb, var(--panel-danger) 30%, transparent); }
  .btn svg { width: 16px; height: 16px; fill: currentColor; }

  /* ── Settings popover ── */
  .popover-backdrop {
    display: none; position: fixed; inset: 0; z-index: 400;
  }
  .popover-backdrop.open { display: block; }
  .settings-popover {
    display: none; position: fixed; bottom: 56px; left: 12px;
    z-index: 500; min-width: 260px;
    background: var(--panel-bg); border: 1px solid var(--panel-border);
    border-radius: 14px; box-shadow: var(--shadow-pop);
    padding: 8px;
  }
  .settings-popover.open { display: block; }
  .force-narrow-row {
    display: flex; align-items: center; justify-content: space-between; gap: 12px;
    padding: 10px 12px; cursor: pointer; font-size: var(--text-sm); color: var(--page-fg);
  }
  .force-narrow-row:hover { background: color-mix(in srgb, var(--panel-accent) 8%, transparent); }
  .force-narrow-row input { width: 16px; height: 16px; accent-color: var(--panel-accent); cursor: pointer; }
  .settings-item {
    display: flex; align-items: center; justify-content: space-between;
    padding: 10px 12px; border-radius: 8px;
    font-size: var(--text-sm); color: var(--page-fg);
  }
  .settings-item:hover { background: color-mix(in srgb, var(--panel-accent) 6%, transparent); }
  .settings-item .toggle {
    width: 36px; height: 20px; border-radius: 999px;
    background: var(--panel-border); cursor: pointer; position: relative;
    border: none; padding: 0; transition: background 0.15s;
  }
  .settings-item .toggle.on { background: var(--panel-accent); }
  .settings-item .toggle::after {
    content: ''; position: absolute; top: 2px; left: 2px;
    width: 16px; height: 16px; border-radius: 50%; background: #fff;
    transition: transform 0.15s;
  }
  .settings-item .toggle.on::after { transform: translateX(16px); }
  .settings-divider { border: none; border-top: 1px solid var(--panel-border); margin: 6px 0; }
  /* Update block: current version, a check button, and (npm installs only) upgrade. */
  .settings-update { padding: 2px 8px 4px; }
  .settings-update-head {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    font-size: var(--text-xs); color: var(--panel-muted);
    text-transform: uppercase; letter-spacing: 0.04em;
  }
  .settings-update-version { font-family: var(--font-mono); text-transform: none; }
  .settings-update-note { margin: 4px 0 6px; font-size: var(--text-xs); line-height: 1.5; color: var(--panel-muted); }
  .settings-update-note.ok { color: var(--panel-success); }
  .settings-update-note.warn { color: var(--panel-warn); }
  .settings-update-note.error { color: var(--panel-danger); }
  .settings-update-actions { display: flex; gap: 6px; }
  .settings-update-btn {
    flex: 1 1 auto; padding: 7px 10px; border-radius: 8px;
    border: 1px solid var(--panel-border);
    background: color-mix(in srgb, var(--panel-accent) 8%, transparent);
    color: var(--page-fg); font: inherit; font-size: var(--text-xs);
    cursor: pointer; touch-action: manipulation;
  }
  .settings-update-btn:hover { border-color: var(--panel-accent); color: var(--panel-accent); }
  .settings-update-btn.primary { background: var(--panel-accent); border-color: var(--panel-accent); color: #fff; font-weight: 600; }
  .settings-update-btn.primary:hover { color: #fff; filter: brightness(1.05); }
  .settings-update-btn:disabled { opacity: 0.55; cursor: default; }
  /* While upgrading the button doubles as the progress bar: a solid accent layer is
     revealed left-to-right by animating background-size (gradient stops themselves
     are not interpolatable). --upgrade-progress is set by shell-client. */
  .settings-update-btn.primary.upgrading {
    opacity: 1;
    background-color: color-mix(in srgb, var(--panel-accent) 40%, transparent);
    background-image: linear-gradient(var(--panel-accent), var(--panel-accent));
    background-repeat: no-repeat;
    background-size: var(--upgrade-progress, 0%) 100%;
    transition: background-size 0.8s linear;
    color: #fff; font-weight: 600;
    text-shadow: 0 1px 2px rgba(0, 0, 0, 0.35);
  }
  .settings-update-btn.primary.done {
    background: var(--panel-success); border-color: var(--panel-success); color: var(--panel-bg);
    opacity: 1; cursor: default;
  }
  .settings-update-btn.primary.failed {
    background: var(--panel-danger); border-color: var(--panel-danger);
    color: var(--panel-bg); opacity: 1;
  }
  .settings-update-btn[hidden] { display: none; }
  /* Failure detail without leaving the page: the last lines of the upgrade log. */
  .settings-update-log {
    margin: 6px 0 0; padding: 6px 8px; max-height: 180px; overflow: auto;
    background: var(--page-bg); border: 1px solid var(--panel-border); border-radius: 8px;
    font-family: var(--font-mono); font-size: var(--text-3xs); line-height: 1.45;
    color: var(--panel-muted); white-space: pre-wrap; word-break: break-word;
  }
  .settings-update-log[hidden] { display: none; }
  /* Thumb-sized target on touch screens, without changing the popover's rhythm. */
  @media (pointer: coarse) {
    .settings-update-btn { min-height: 44px; }
  }
  .theme-option {
    display: flex; align-items: center; gap: 8px;
    width: 100%; min-height: 36px; padding: 8px 12px; border-radius: 8px;
    border: none; background: none; color: var(--page-fg);
    font-size: var(--text-sm); cursor: pointer; font-family: inherit; text-align: left;
  }
  .theme-option:hover { background: color-mix(in srgb, var(--panel-accent) 8%, transparent); color: var(--panel-accent); }
  .theme-option .theme-dot { width: 10px; height: 10px; border-radius: 50%; flex-shrink: 0; }
  .theme-option .theme-check { margin-left: auto; width: 14px; height: 14px; }

  /* ── Session edit popover ── */
  .session-popover {
    position: fixed; z-index: 600;
    background: var(--panel-bg); border: 1px solid var(--panel-border);
    border-radius: 14px; box-shadow: var(--shadow-pop);
    padding: 12px; min-width: 200px;
  }
  .session-popover-backdrop {
    display: none; position: fixed; inset: 0; z-index: 550;
  }
  .session-popover-backdrop.open { display: block; }
  .sp-field { margin-bottom: 10px; }
  .sp-field label {
    display: block; font-size: var(--text-xs); color: var(--panel-muted);
    margin-bottom: 4px; font-weight: 500;
  }
  .sp-field input {
    width: 100%; padding: 10px 12px;
    background: var(--page-bg); border: 1px solid var(--panel-border);
    border-radius: 8px; color: var(--page-fg); font-size: var(--text-sm);
    font-family: inherit; outline: none;
  }
  .sp-field input:focus { border-color: var(--panel-accent); }
  .sp-actions { display: flex; gap: 6px; margin-top: 0; align-items: center; }
  .sp-actions .sp-delete { margin-left: auto; }
  .sp-divider { border: none; border-top: 1px solid var(--panel-border); margin: 10px 0; }

  /* ── Status indicator for terminal ── */
  .terminal-status {
    display: flex; align-items: center; gap: 6px;
    font-size: var(--text-xs); color: var(--panel-muted);
  }
  .status-dot {
    width: 8px; height: 8px; border-radius: 50%;
    background: var(--panel-danger); flex-shrink: 0;
  }
  .status-dot.connected { background: var(--panel-success); }

  /* ── Terminal container ── */
  #terminal-container {
    flex: 1; overflow: hidden; position: relative;
    /* Disable the browser's touch -> synthetic-wheel path so the custom
       touch drag/inertia in terminal-core handles scrolling exclusively. */
    touch-action: none;
  }
  #terminal-container.terminal-pending { visibility: hidden; }
  #terminal-container.terminal-pending::before {
    content: "Connecting…";
    visibility: visible;
    position: absolute; inset: 0; z-index: 5;
    display: flex; align-items: center; justify-content: center;
    color: var(--panel-muted); font-size: 13px;
    background: var(--panel-bg);
    animation: tw-pulse 1.2s ease-in-out infinite;
  }
  @keyframes tw-pulse { 50% { opacity: 0.35; } }
  #terminal-container .terminal-drag-over {
    outline: 2px dashed var(--panel-accent);
    outline-offset: -2px;
  }
  #terminal-container .terminal-copy-banner {
    position: absolute; bottom: 6px; left: 6px; z-index: 20;
    display: flex; align-items: center; gap: 8px;
    padding: 4px 10px; border-radius: 6px;
    background: rgba(0,0,0,0.72); color: #fff;
    font-size: 11px; font-family: var(--font-mono);
    pointer-events: none; box-shadow: 0 2px 8px rgba(0,0,0,0.35);
    white-space: nowrap;
  }
  #terminal-container .terminal-copy-banner[hidden] { display: none; }
  #terminal-container .terminal-copy-banner .hint { opacity: 0.7; }
  #terminal-container .terminal-copy-toast {
    right: 6px; left: auto;
    background: rgba(22,163,74,0.92);
    font-weight: 600;
  }
  #terminal-container.terminal-copy-mode-active { cursor: text; }

  /* ── Mobile key toolbar ── */
  .mobile-keys {
    display: none; flex-wrap: wrap; gap: 4px;
    padding: 6px 8px; border-top: 1px solid var(--panel-border);
    background: var(--panel-bg); flex-shrink: 0;
  }
  .mobile-keys button {
    /* Fixed size, never squeezed: with nowrap wrapping the row used to shrink
       buttons below their label and the text spilled out of the cell. */
    flex: 0 0 auto;
    min-width: 40px; height: 40px; padding: 0 8px;
    border: 1px solid var(--panel-border); border-radius: 8px;
    background: var(--page-bg); color: var(--page-fg);
    font-size: 12px; font-family: var(--font-mono); cursor: pointer;
    line-height: 1; white-space: nowrap; overflow: hidden;
    touch-action: manipulation; user-select: none;
    display: inline-flex; align-items: center; justify-content: center;
  }
  /* Arrows and other single-glyph keys are square; label keys size to content. */
  .mobile-keys button[data-key="up"],
  .mobile-keys button[data-key="down"],
  .mobile-keys button[data-key="left"],
  .mobile-keys button[data-key="right"],
  .mobile-keys button[data-key="space"],
  .mobile-keys button[data-key="enter"] { width: 40px; padding: 0; font-size: 15px; }
  .mobile-keys button:active { opacity: 0.55; }
  /* Full-width tappable bar in the space under the input: tap anywhere on it to
     expand or collapse the extra keys. flex-basis 100% keeps it on its own row
     (the toolbar itself is a wrapping flex row). */
  .mobile-keys .mk-handle {
    flex: 1 1 100%;
    display: flex; align-items: center; justify-content: center; gap: 6px;
    height: 26px; margin: 2px 0 0; border-radius: 6px;
    background: color-mix(in srgb, var(--page-bg), var(--panel-bg) 55%);
    border: 1px solid var(--panel-border);
    color: var(--panel-muted);
    font-size: 11px; font-family: var(--font-mono); letter-spacing: 0.04em;
    cursor: pointer; touch-action: manipulation; -webkit-tap-highlight-color: transparent;
    user-select: none;
  }
  .mobile-keys .mk-handle:active {
    color: var(--page-fg);
    border-color: var(--panel-accent);
  }
  .mobile-keys .mk-handle svg { transition: transform 0.15s; }
  .mobile-keys.mk-open .mk-handle svg { transform: rotate(180deg); }
  .mobile-keys .mk-handle .mk-when-open { display: none; }
  .mobile-keys.mk-open .mk-handle .mk-when-closed { display: none; }
  .mobile-keys.mk-open .mk-handle .mk-when-open { display: inline; }
  .mobile-keys .mk-input {
    display: flex; gap: 4px; flex: 1 1 100%;
  }
  .mobile-keys .mk-input textarea {
    flex: 1; resize: none; box-sizing: border-box;
    min-height: 38px; max-height: 80px;
    background: color-mix(in srgb, var(--page-bg), var(--panel-bg) 50%);
    color: var(--page-fg);
    border: 1px solid var(--panel-border);
    border-radius: 8px; padding: 6px 10px;
    font-family: var(--font-mono); font-size: var(--text-base); line-height: 1.4;
    outline: none;
  }
  .mobile-keys .mk-input textarea:focus {
    border-color: var(--panel-accent);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--panel-accent) 15%, transparent);
  }
  .mobile-keys .mk-input textarea::placeholder { color: var(--panel-muted); opacity: 0.6; }
  .mobile-keys .mk-input button {
    min-width: 44px; padding: 0 12px;
    border: none; color: var(--panel-bg);
    background: var(--panel-success);
    border-radius: 8px; cursor: pointer;
    display: flex; align-items: center; justify-content: center;
    touch-action: manipulation;
  }
  .mobile-keys .mk-input button:hover {
    filter: brightness(1.15);
  }
  .mobile-keys .mk-input button:active {
    filter: brightness(0.85);
  }


  /* ── Bots channel ── */
  .bots-section { border-top: 1px solid var(--panel-border); margin-top: 8px; padding-top: 6px; }
  .bots-head { display: flex; align-items: center; justify-content: space-between; padding: 2px 10px 4px; }
  .bots-title { font-size: var(--text-2xs); letter-spacing: 0.06em; text-transform: uppercase; color: var(--panel-muted); display: inline-flex; align-items: center; gap: 6px; }
  .bots-badge { background: var(--panel-warn); color: var(--panel-bg); border-radius: 8px; padding: 0 6px; font-size: var(--text-3xs); line-height: 15px; font-weight: 600; }
  .bots-head-actions { display: inline-flex; gap: 4px; }
  .bots-icon-btn { background: transparent; border: 1px solid var(--panel-border); color: var(--panel-muted); border-radius: 6px; width: 22px; height: 22px; line-height: 1; cursor: pointer; font-size: 13px; }
  .bots-icon-btn:hover { color: var(--panel-accent); border-color: var(--panel-accent); }
  .bots-list { display: flex; flex-direction: column; gap: 2px; padding: 0 6px 6px; }
  .bots-empty { color: var(--panel-muted); font-size: var(--text-2xs); padding: 6px 10px; opacity: 0.7; }
  .bots-group-label { font-size: var(--text-3xs); color: var(--panel-muted); opacity: 0.8; padding: 6px 8px 2px; font-family: var(--font-mono); }
  .bots-row { display: flex; align-items: center; gap: 7px; padding: 5px 8px; border-radius: 8px; cursor: pointer; font-size: 12px; }
  .bots-row:hover { background: color-mix(in srgb, var(--panel-accent) 8%, transparent); }
  .bots-row.active { background: color-mix(in srgb, var(--panel-accent) 14%, transparent); }
  .bots-row-child { margin-left: 14px; opacity: 0.9; }
  .bots-dot { width: 7px; height: 7px; border-radius: 50%; flex: 0 0 auto; background: var(--panel-muted); }
  .bots-name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bots-meta { font-size: var(--text-3xs); color: var(--panel-muted); }

  .bots-view { position: absolute; inset: 0; display: flex; flex-direction: column; background: var(--page-bg); z-index: 6; }
  .bots-view[hidden] { display: none; }
  .bots-view-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 12px; border-bottom: 1px solid var(--panel-border); flex-shrink: 0; }
  .bv-title { display: flex; align-items: center; gap: 7px; min-width: 0; flex: 1 1 auto; }
  .bv-title-text { font-family: var(--font-mono); font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* What the bot is doing right now: one muted line that yields to the title. */
  .bv-task {
    flex: 0 1 auto; min-width: 0; max-width: 38%;
    font-size: var(--text-2xs); color: var(--panel-muted);
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .bv-task[hidden] { display: none; }
  /* A pill carries the run state (colour + word); the template and path live in
     its tooltip so the header stays one row on a phone. */
  .bv-status {
    flex: 0 0 auto; max-width: 42%; padding: 0 7px; border-radius: 999px;
    font-size: var(--text-3xs); line-height: 1.7; white-space: nowrap;
    overflow: hidden; text-overflow: ellipsis;
    border: 1px solid color-mix(in srgb, currentColor 32%, transparent);
    background: color-mix(in srgb, currentColor 12%, transparent);
  }
  /* A child bot's pill also links back to its parent, so it reads as clickable. */
  .bv-status-link { cursor: pointer; touch-action: manipulation; }
  .bv-status-link:hover,
  .bv-status-link:focus-visible { text-decoration: underline; background: color-mix(in srgb, currentColor 20%, transparent); }
  .bv-actions { display: flex; gap: 6px; flex-shrink: 0; align-items: center; }
  /* Inbox icon with a count badge, same geometry as the other header icons. */
  .bv-inbox-btn { position: relative; }
  .bv-inbox-badge {
    position: absolute; top: -5px; right: -5px;
    min-width: 15px; height: 15px; padding: 0 3px;
    border-radius: 999px; background: var(--panel-warn); color: var(--panel-bg); font-weight: 600;
    font-family: var(--font-sans); font-size: 9.5px; font-weight: 600;
    line-height: 15px; text-align: center;
    box-shadow: 0 0 0 2px var(--page-bg);
    pointer-events: none;
  }
  .bv-inbox-badge[hidden] { display: none; }
  /* Paused after a restart: bring the bot back in one tap. */
  .bv-resume { color: var(--panel-accent); border-color: color-mix(in srgb, var(--panel-accent) 45%, var(--panel-border)); }
  .bv-resume:hover { background: color-mix(in srgb, var(--panel-accent) 10%, transparent); }
  .bv-resume:disabled { opacity: 0.5; }
  .bots-dot { width: 7px; height: 7px; border-radius: 50%; flex: 0 0 auto; background: var(--panel-muted); }

  /* Sub-bot strip above the transcript: what this bot spawned, tap to open.
     Always exactly one row: extra sub-bots scroll sideways instead of pushing the
     transcript down. */
  .bv-children {
    display: flex; align-items: center; gap: 6px; flex-wrap: nowrap;
    overflow-x: auto; overflow-y: hidden;
    overscroll-behavior-x: contain; -webkit-overflow-scrolling: touch;
    scrollbar-width: none;
    padding: 6px 12px; border-bottom: 1px solid var(--panel-border);
    background: color-mix(in srgb, var(--page-bg), var(--panel-bg) 40%);
    flex-shrink: 0;
  }
  /* A sideways swipe should scroll the strip, not paint a bar over it. */
  .bv-children::-webkit-scrollbar { display: none; }
  .bv-children[hidden] { display: none; }
  .bv-children-label { flex: 0 0 auto; font-size: var(--text-3xs); letter-spacing: 0.04em; text-transform: uppercase; color: var(--panel-muted); }
  .bv-child {
    display: inline-flex; align-items: center; gap: 5px; flex: 0 0 auto;
    padding: 2px 8px; border-radius: 999px;
    border: 1px solid var(--panel-border); background: var(--page-bg);
    color: var(--page-fg); font: inherit; font-size: var(--text-2xs); cursor: pointer;
    touch-action: manipulation; max-width: 46vw;
  }
  .bv-child:hover { border-color: var(--panel-accent); color: var(--panel-accent); }
  .bv-child-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bv-child-dot { width: 6px; height: 6px; border-radius: 50%; flex: 0 0 auto; }
  .bv-child.needs { border-color: color-mix(in srgb, var(--panel-warn) 55%, var(--panel-border)); }
  .bv-children-needs {
    flex: 0 0 auto;
    padding: 2px 9px; border-radius: 999px; cursor: pointer;
    border: 1px solid color-mix(in srgb, var(--panel-warn) 55%, transparent);
    background: color-mix(in srgb, var(--panel-warn) 12%, transparent);
    color: var(--panel-warn); font: inherit; font-size: var(--text-2xs); touch-action: manipulation;
  }
  .bv-children-needs:hover { background: color-mix(in srgb, var(--panel-warn) 20%, transparent); }

  .bots-messages {
    flex: 1; overflow-y: auto; padding: 14px 16px;
    display: flex; flex-direction: column; gap: 10px;
    /* The transcript is its own scroll surface: momentum scrolling, and the
       gesture never chains to the page (which would move the pinned view). */
    -webkit-overflow-scrolling: touch;
    overscroll-behavior: contain;
  }
  /* A short conversation sits at the bottom, next to the composer, instead of
     leaving a screen-high void above it; long transcripts scroll as usual. */
  .bots-messages > :first-child { margin-top: auto; }
  /* Shown only while the reader is away from the tail during streaming. */
  .bv-jump {
    position: absolute; right: 14px; bottom: calc(70px + env(safe-area-inset-bottom, 0px));
    z-index: 7; min-width: 44px; height: 44px; padding: 0 12px;
    border-radius: 999px; border: 1px solid var(--panel-border);
    background: color-mix(in srgb, var(--panel-bg) 92%, transparent);
    color: var(--page-fg); font-size: 12px; font-family: var(--font-mono);
    display: inline-flex; align-items: center; justify-content: center; gap: 4px;
    cursor: pointer; touch-action: manipulation;
    box-shadow: var(--shadow-pop);
  }
  .bv-jump[hidden] { display: none; }
  .bv-jump:hover { border-color: var(--panel-accent); color: var(--panel-accent); }
  .bv-msg { max-width: min(860px, 100%); font-size: 13px; line-height: 1.55; }
  /* A message the hub has not echoed yet. */
  .bv-user.bv-pending { opacity: 0.75; }
  .bv-user { align-self: flex-end; background: color-mix(in srgb, var(--panel-accent) 16%, transparent); border: 1px solid color-mix(in srgb, var(--panel-accent) 30%, transparent); padding: 8px 12px; border-radius: 12px; word-break: break-word; overflow-wrap: anywhere; }
  .bv-assistant { align-self: flex-start; }
  /* Images attached to a user message (served from the hub, never inlined). */
  .bv-user-images { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
  .bv-user-image { display: block; border-radius: 8px; overflow: hidden; border: 1px solid color-mix(in srgb, var(--panel-accent) 25%, transparent); }
  .bv-user-images img { display: block; max-width: 100%; max-height: 180px; object-fit: cover; }
  .bv-text { word-break: break-word; overflow-wrap: anywhere; }
  .bv-thinking { margin-bottom: 6px; color: var(--panel-muted); font-size: 12px; }
  .bv-thinking summary { cursor: pointer; opacity: 0.8; }
  .bv-thinking div {
    white-space: pre-wrap; border-left: 2px solid var(--panel-border);
    padding-left: 8px; margin-top: 4px;
  }

  /* ── Rendered markdown in a message ──
     Markdown can arrive in either bubble: the assistant's .bv-text and the user's
     .bv-user. Every rule below therefore covers both - a user message with a list
     used to hang its bullets outside the bubble and its table had no borders. */
  .bv-text > :first-child, .bv-user > :first-child { margin-top: 0; }
  .bv-text > :last-child, .bv-user > :last-child { margin-bottom: 0; }
  .bv-text p, .bv-user p { margin: 0 0 8px; }
  .bv-text h1, .bv-text h2, .bv-text h3, .bv-text h4, .bv-text h5, .bv-text h6,
  .bv-user h1, .bv-user h2, .bv-user h3, .bv-user h4, .bv-user h5, .bv-user h6 {
    margin: 14px 0 6px; line-height: 1.3; font-weight: 600;
  }
  .bv-text h1, .bv-user h1 { font-size: 17px; }
  .bv-text h2, .bv-user h2 { font-size: 15.5px; }
  .bv-text h3, .bv-user h3 { font-size: 14px; }
  .bv-text h4, .bv-text h5, .bv-text h6,
  .bv-user h4, .bv-user h5, .bv-user h6 { font-size: 13px; color: var(--panel-muted); }
  /* The 20px indent lives inside the bubble's own 12px padding, so bullets line up
     with the text instead of escaping to its left. */
  .bv-text ul, .bv-text ol, .bv-user ul, .bv-user ol { margin: 0 0 8px; padding-left: 20px; }
  .bv-text li, .bv-user li { margin: 2px 0; }
  .bv-text li > ul, .bv-text li > ol, .bv-user li > ul, .bv-user li > ol { margin: 2px 0; }
  /* Task-list boxes hang into the list padding by design; clamped so they stay in. */
  .bv-text li > input[type="checkbox"], .bv-user li > input[type="checkbox"] { margin: 0 5px 0 -16px; vertical-align: middle; }
  .bv-text a, .bv-user a { color: var(--panel-accent); text-decoration: underline; text-underline-offset: 2px; }
  .bv-text code, .bv-user code {
    font-family: var(--font-mono); font-size: var(--text-2xs);
    background: color-mix(in srgb, var(--page-bg), var(--panel-bg) 55%);
    border: 1px solid var(--panel-border); border-radius: 4px; padding: 0 4px;
  }
  .bv-text blockquote, .bv-user blockquote {
    margin: 0 0 8px; padding: 1px 10px;
    border-left: 2px solid var(--panel-border); color: var(--panel-muted);
  }
  .bv-text hr, .bv-user hr { border: none; border-top: 1px solid var(--panel-border); margin: 12px 0; }
  /* Parent-independent wrappers: they work in either bubble. */
  .bv-table { max-width: 100%; overflow-x: auto; margin: 0 0 8px; }
  .bv-text table, .bv-user table { border-collapse: collapse; font-size: 12px; }
  .bv-text th, .bv-text td, .bv-user th, .bv-user td { border: 1px solid var(--panel-border); padding: 4px 8px; vertical-align: top; }
  .bv-text th, .bv-user th { background: color-mix(in srgb, var(--page-bg), var(--panel-bg) 55%); font-weight: 600; }
  .bv-code {
    margin: 0 0 8px; border: 1px solid var(--panel-border); border-radius: 8px;
    background: color-mix(in srgb, var(--page-bg), var(--panel-bg) 45%); overflow: hidden;
  }
  .bv-code-head {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    padding: 3px 8px; border-bottom: 1px solid var(--panel-border);
    font-family: var(--font-mono); font-size: var(--text-3xs); color: var(--panel-muted);
  }
  .bv-code-copy {
    background: none; border: none; color: var(--panel-muted); cursor: pointer;
    font-family: inherit; font-size: var(--text-3xs); padding: 2px 4px; border-radius: 4px;
  }
  .bv-code-copy:hover { color: var(--panel-accent); background: color-mix(in srgb, var(--panel-accent) 10%, transparent); }
  .bv-code pre { margin: 0; padding: 8px 10px; overflow-x: auto; }
  /* Syntax tokens: muted enough to stay readable in the quiet palette. */
  .bv-code .tok-kw { color: #c792ea; }
  .bv-code .tok-str { color: #a5d6a7; }
  .bv-code .tok-num { color: #ffb86c; }
  .bv-code .tok-com { color: var(--panel-muted); font-style: italic; }
  .bv-code .tok-key { color: #82aaff; }
  .bv-code .tok-add { color: #4ade80; }
  .bv-code .tok-del { color: #f87171; }
  .bv-code .tok-meta { color: var(--panel-accent); }
  /* Light panels need their own palette: the defaults above are tuned for dark code
     blocks. Contrast on the light code background is 4.8-7.0:1. */
  html[data-theme="warm-clay"] .bv-code .tok-kw { color: #7c3aed; }
  html[data-theme="warm-clay"] .bv-code .tok-str { color: #0f766e; }
  html[data-theme="warm-clay"] .bv-code .tok-num { color: #9a3412; }
  html[data-theme="warm-clay"] .bv-code .tok-key { color: #1d4ed8; }
  html[data-theme="warm-clay"] .bv-code .tok-add { color: #15803d; }
  html[data-theme="warm-clay"] .bv-code .tok-del { color: #b91c1c; }
  .bv-code code {
    font-family: var(--font-mono); font-size: var(--text-2xs); line-height: 1.5;
    background: none; border: none; padding: 0; white-space: pre;
  }

  .bv-tool { border: 1px solid var(--panel-border); border-radius: 8px; background: color-mix(in srgb, var(--page-bg), var(--panel-bg) 45%); font-family: var(--font-mono); font-size: var(--text-2xs); }
  .bv-tool > summary { padding: 6px 10px; cursor: pointer; display: flex; gap: 8px; align-items: center; }
  .bv-tool-name { color: var(--panel-accent); }
  .bv-tool-phase { color: var(--panel-muted); font-size: var(--text-3xs); }
  .bv-tool-error { color: var(--panel-danger); font-size: var(--text-3xs); }
  .bv-tool-meta {
    margin-left: auto; color: var(--panel-muted); font-size: var(--text-3xs);
    font-variant-numeric: tabular-nums; /* the live counter must not jitter */
  }
  .bv-tool[data-running="1"] .bv-tool-meta { color: var(--panel-accent); }
  .bv-tool-spinner { display: inline-flex; color: var(--panel-accent); }
  .bv-tool-spinner svg { display: block; }
  @media (prefers-reduced-motion: no-preference) {
    /* Mirrored, the arrowhead comes first in a clockwise turn, so the glyph spins
       clockwise with its head leading. Order matters: mirror in glyph space first,
       then rotate (the other order ends up counter-clockwise again). */
    .bv-tool[data-running="1"] .bv-tool-spinner svg {
      transform: rotate(0deg) scaleX(-1);
      animation: bv-spin-cw 1s linear infinite;
    }
  }
  @keyframes bv-spin-cw {
    from { transform: rotate(0deg) scaleX(-1); }
    to { transform: rotate(360deg) scaleX(-1); }
  }
  .bv-pre { margin: 0; padding: 8px 10px; white-space: pre-wrap; word-break: break-word; max-height: 260px; overflow: auto; border-top: 1px solid var(--panel-border); color: var(--panel-muted); }
  .bv-output { color: var(--page-fg); }

  .bv-approval {
    border: 1px solid color-mix(in srgb, var(--panel-warn) 55%, var(--panel-border));
    border-radius: 12px; padding: 12px;
    background: color-mix(in srgb, var(--panel-warn) 7%, transparent);
    display: flex; flex-direction: column; gap: 9px;
  }
  .bv-approval-tag { font-size: var(--text-3xs); letter-spacing: 0.08em; text-transform: uppercase; color: var(--panel-warn); }
  .bv-approval-title { font-size: 13px; font-weight: 600; line-height: 1.45; white-space: pre-wrap; word-break: break-word; }
  .bv-approval-detail {
    margin: 0; padding: 8px 10px; max-height: 160px; overflow: auto;
    border: 1px solid var(--panel-border); border-top: 1px solid var(--panel-border);
    border-radius: 8px; background: var(--page-bg); color: var(--panel-muted);
  }
  /* Stacked, full-width buttons: the primary answer is reachable with a thumb and
     long tool names cannot squeeze the row. */
  .bv-approval-actions { display: flex; flex-direction: column; gap: 8px; }
  .bv-approval-actions .btn { width: 100%; min-height: 40px; padding: 0 12px; justify-content: center; }
  .bv-approval-decided { font-size: var(--text-2xs); color: var(--panel-muted); }
  .bv-reason { width: 100%; min-width: 0; background: var(--page-bg); color: var(--page-fg); border: 1px solid var(--panel-border); border-radius: 8px; padding: 8px 10px; font-size: 12px; }
  .bv-reason::placeholder { color: var(--panel-muted); opacity: 0.6; }

  .bv-notice { font-size: var(--text-2xs); color: var(--panel-muted); }
  .bv-notice-warn { color: var(--panel-warn); }
  .bv-notice-error { color: var(--panel-danger); }

  /* Same look and metrics as the terminal's mobile input row (.mk-input). */
  .bots-composer-wrap { position: relative; flex-shrink: 0; border-top: 1px solid var(--panel-border); background: var(--panel-bg); }
  .bots-composer-wrap.drop-target { outline: 2px dashed var(--panel-accent); outline-offset: -2px; }
  /* Pi's pending queue (steering / follow-up) sits above the field. */
  .bv-queue {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    padding: 6px 12px; font-size: var(--text-2xs); color: var(--panel-warn);
    background: color-mix(in srgb, var(--panel-warn) 10%, transparent);
    border-bottom: 1px solid color-mix(in srgb, var(--panel-warn) 30%, transparent);
  }
  .bv-queue[hidden] { display: none; }
  /* Connection banner: the only place that admits the hub is unreachable. */
  .bv-conn-bar {
    padding: 6px 12px; font-size: var(--text-2xs);
    border-bottom: 1px solid var(--panel-border);
    color: var(--panel-muted);
    background: color-mix(in srgb, var(--panel-muted) 12%, transparent);
  }
  .bv-conn-bar[hidden] { display: none; }
  .bv-conn-bar.degraded { color: var(--panel-warn); background: color-mix(in srgb, var(--panel-warn) 12%, transparent); border-bottom-color: color-mix(in srgb, var(--panel-warn) 30%, transparent); }
  .bv-conn-bar.offline { color: var(--panel-danger); background: color-mix(in srgb, var(--panel-danger) 12%, transparent); border-bottom-color: color-mix(in srgb, var(--panel-danger) 30%, transparent); }
  .bv-conn-bar.ok { color: var(--panel-success); background: color-mix(in srgb, var(--panel-success) 12%, transparent); border-bottom-color: color-mix(in srgb, var(--panel-success) 30%, transparent); }
  /* Pagination row at the top of the transcript: loading / start / retry. */
  .bv-load-more {
    align-self: center; display: flex; align-items: center; gap: 8px;
    margin: 2px 0 8px; padding: 4px 10px;
    font-size: var(--text-2xs); color: var(--panel-muted);
    border: 1px solid var(--panel-border); border-radius: 999px;
    background: color-mix(in srgb, var(--page-bg), var(--panel-bg) 50%);
  }
  .bv-load-more .btn { height: 24px; min-height: 24px; padding: 0 10px; font-size: var(--text-2xs); }
  /* A message the hub accepted but has not handed to the model yet. */
  .bv-user-queued { display: block; margin-top: 4px; font-size: var(--text-3xs); color: var(--panel-muted); }
  /* Pending approvals block the bot outright, so they get their own strip. */
  .bv-approvals-bar {
    display: flex; align-items: center; gap: 8px;
    padding: 6px 12px; font-size: var(--text-2xs);
    color: var(--panel-warn);
    background: color-mix(in srgb, var(--panel-warn) 12%, transparent);
    border-bottom: 1px solid color-mix(in srgb, var(--panel-warn) 30%, transparent);
  }
  .bv-approvals-bar[hidden] { display: none; }
  .bv-approvals-open {
    background: none; border: none; padding: 2px 0; cursor: pointer;
    color: inherit; font: inherit; text-align: left;
    text-decoration: underline; text-underline-offset: 2px;
    touch-action: manipulation;
  }
  @media (pointer: coarse) { .bv-approvals-open { min-height: 40px; } }
  /* Empty transcript: role, task, and why nothing has happened yet. */
  .bv-empty {
    margin: auto; max-width: 420px; padding: 32px 16px;
    display: flex; flex-direction: column; align-items: center; gap: 6px;
    text-align: center; color: var(--panel-muted);
  }
  .bv-empty-title { font-family: var(--font-mono); font-size: 13px; color: var(--page-fg); }
  .bv-empty-task {
    font-size: 12px; line-height: 1.5; color: var(--panel-muted);
    max-width: 100%; overflow: hidden; text-overflow: ellipsis;
  }
  .bv-empty-status { font-size: 12px; line-height: 1.5; color: var(--panel-muted); margin-top: 4px; }
  .bv-empty-status.error { color: var(--panel-danger); word-break: break-word; }
  .bv-empty .btn { margin-top: 10px; }
  .bv-queue-clear {
    background: none; border: 1px solid color-mix(in srgb, var(--panel-warn) 45%, transparent);
    color: inherit; border-radius: 6px; font: inherit; font-size: var(--text-2xs);
    padding: 2px 8px; min-height: 28px; cursor: pointer; touch-action: manipulation;
  }
  /* "Now" sends the queue immediately; it carries the accent so it reads as the
     primary action of the strip (Clear stays a plain outline).
     margin-left: auto pins Now and Clear to the right edge as a pair: with three
     children, justify-content: space-between would park Now in the middle. With only
     the label and Clear, auto on the first of them collapses to nothing and the
     original left/right split is unchanged. */
  .bv-queue-now {
    border-color: color-mix(in srgb, var(--panel-warn) 60%, transparent);
    background: color-mix(in srgb, var(--panel-warn) 18%, transparent);
    font-weight: 600; margin-left: auto;
  }
  .bv-queue-now:hover:not(:disabled) { background: color-mix(in srgb, var(--panel-warn) 28%, transparent); }
  .bv-queue-now:disabled { opacity: 0.6; cursor: default; }
  .bv-attach-strip { display: flex; gap: 6px; padding: 8px 10px 0; overflow-x: auto; }
  .bv-attach-strip[hidden] { display: none; }
  .bv-attach-chip { position: relative; flex: 0 0 auto; }
  /* The image is being resized: hold the place in the strip so the order of the
     attachments does not depend on which one finishes compressing first. */
  .bv-attach-chip.bv-attach-pending { display: inline-flex; align-items: center; }
  .bv-attach-note {
    display: inline-flex; align-items: center; padding: 6px 8px; border-radius: 6px;
    border: 1px dashed var(--panel-border); color: var(--panel-muted);
    font-size: var(--text-3xs);
  }
  .bv-attach-chip img {
    width: 56px; height: 56px; object-fit: cover; display: block;
    border-radius: 8px; border: 1px solid var(--panel-border);
  }
  .bv-attach-remove {
    position: absolute; top: -6px; right: -6px; width: 22px; height: 22px; border-radius: 50%;
    border: 1px solid var(--panel-border); background: var(--panel-bg); color: var(--page-fg);
    font-size: 12px; line-height: 1; cursor: pointer;
    display: flex; align-items: center; justify-content: center;
  }
  .bv-attach-btn {
    flex: 0 0 auto; width: 38px; min-height: 38px; border-radius: 8px;
    border: 1px solid var(--panel-border); background: var(--page-bg); color: var(--panel-muted);
    display: inline-flex; align-items: center; justify-content: center;
    cursor: pointer; touch-action: manipulation;
  }
  .bv-attach-btn:hover { color: var(--panel-accent); border-color: var(--panel-accent); }
  /* Slash-command and file completion above the field. */
  .bv-suggest {
    position: absolute; left: 8px; right: 8px; bottom: calc(100% - 4px); z-index: 8;
    max-height: 46vh; overflow-y: auto;
    background: var(--panel-bg); border: 1px solid var(--panel-border);
    border-radius: 12px; padding: 4px; display: flex; flex-direction: column; gap: 2px;
    box-shadow: var(--shadow-pop);
  }
  .bv-suggest[hidden] { display: none; }
  .bv-suggest-item {
    display: grid; grid-template-columns: 16px auto minmax(0, 1fr); align-items: center; gap: 8px;
    text-align: left; background: none; border: none; border-radius: 6px; padding: 8px 9px;
    color: var(--page-fg); font: inherit; cursor: pointer; touch-action: manipulation;
  }
  .bv-suggest-item.active { background: color-mix(in srgb, var(--panel-accent) 14%, transparent); }
  .bv-suggest-kind { font-family: var(--font-mono); color: var(--panel-accent); }
  .bv-suggest-label { font-family: var(--font-mono); font-size: var(--text-xs); white-space: nowrap; }
  .bv-suggest-detail { font-size: var(--text-2xs); color: var(--panel-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bv-composer-error {
    padding: 6px 10px; font-size: var(--text-2xs); line-height: 1.45; word-break: break-word;
    color: var(--panel-danger);
  }
  .bv-composer-error[hidden] { display: none; }
  /* Throughput strip under the field: live rate, turn summary, context usage. */
  .bots-telemetry {
    display: flex; align-items: center; gap: 8px;
    padding: 0 12px 4px;
    font-size: var(--text-3xs); color: var(--panel-muted);
    font-variant-numeric: tabular-nums;
  }
  .bots-telemetry[hidden] { display: none; }
  .bv-tele-tps { display: inline-flex; align-items: center; gap: 5px; color: var(--panel-accent); }
  .bv-tele-tps.done { color: var(--panel-muted); }
  .bv-tele-tps.stale { color: var(--panel-muted); }
  .bv-tele-dot {
    width: 6px; height: 6px; border-radius: 50%;
    background: var(--panel-success);
  }
  @media (prefers-reduced-motion: no-preference) {
    .bv-tele-dot { animation: bv-pulse 1.3s ease-in-out infinite; }
  }
  @keyframes bv-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
  .bv-tele-meta { color: var(--panel-muted); }
  .bv-tele-meta:empty { display: none; }
  /* Model badge: short name only, and it is a picker, so it reads as clickable. */
  .bv-tele-model {
    color: var(--panel-accent); cursor: pointer; border-radius: 4px; padding: 0 1px;
    white-space: nowrap;
  }
  .bv-tele-model:hover { text-decoration: underline; }
  .bv-tele-model:focus-visible { outline: 1px solid var(--panel-accent); outline-offset: 1px; }
  .bv-tele-model[hidden] { display: none; }
  /* Opens upwards from the strip: the composer wrapper is the anchor. */
  .bv-model-menu {
    left: 12px; right: 12px; top: auto; bottom: 100%; width: auto;
    max-height: 46vh; overflow-y: auto;
  }
  /* Context popover: usage plus the two compaction actions, above the figure. */
  .bv-ctx-pop {
    left: auto; right: 8px; top: auto; bottom: 100%;
    width: min(320px, calc(100vw - 24px));
    gap: 2px; padding: 6px;
  }
  .bv-ctx-pop-title { font-size: var(--text-2xs); font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: var(--panel-muted); padding: 4px 8px 0; }
  .bv-ctx-pop-usage { font-family: var(--font-mono); font-size: 12px; color: var(--page-fg); padding: 2px 8px 6px; }
  .bv-ctx-pop-btn {
    display: flex; flex-direction: column; gap: 2px; width: 100%; text-align: left;
    background: none; border: none; border-radius: 8px; padding: 8px; cursor: pointer;
    color: var(--page-fg); font: inherit; touch-action: manipulation;
  }
  .bv-ctx-pop-btn:hover:not(:disabled) { background: color-mix(in srgb, var(--panel-accent) 10%, transparent); }
  .bv-ctx-pop-btn:disabled { opacity: 0.55; cursor: default; }
  .bv-ctx-pop-btn:focus-visible { outline: 1px solid var(--panel-accent); outline-offset: -1px; }
  .bv-ctx-pop-label { font-size: var(--text-xs); font-weight: 500; }
  .bv-ctx-pop-desc { font-size: var(--text-2xs); color: var(--panel-muted); line-height: 1.45; }
  .bv-ctx-pop-link {
    background: none; border: none; padding: 6px 8px; text-align: left; cursor: pointer;
    font: inherit; font-size: var(--text-2xs); color: var(--panel-accent); text-decoration: underline;
  }
  .bv-ctx-pop-link:focus-visible { outline: 1px solid var(--panel-accent); outline-offset: -1px; }
  @media (pointer: coarse) { .bv-ctx-pop-btn { min-height: 40px; } .bv-ctx-pop-link { min-height: 40px; } }
  /* Model rows are one line of text, so they skip the icon column. */
  .bv-model-menu .bv-menu-item { grid-template-columns: minmax(0, 1fr); }
  /* Group heading inside a menu: "Model" / "Thinking". */
  .bv-menu-label {
    padding: 6px 9px 2px; font-size: var(--text-3xs); letter-spacing: 0.06em;
    text-transform: uppercase; color: var(--panel-muted); cursor: default;
  }
  .bv-tele-ctx { margin-left: auto; color: var(--panel-muted); }
  .bv-tele-ctx[hidden] { display: none; }
  /* Near the context limit: colour it (never block sending) and hint that it is
     clickable, because compacting is the way out. */
  .bv-tele-ctx.warn { color: var(--panel-warn); font-weight: 600; }
  .bv-tele-ctx.danger { color: var(--panel-danger); font-weight: 600; }
  .bv-tele-ctx-action { cursor: pointer; border-radius: 4px; }
  .bv-tele-ctx-action:hover { text-decoration: underline; color: var(--panel-accent); }
  .bv-tele-ctx-action:focus-visible { outline: 1px solid var(--panel-accent); outline-offset: 1px; }
  .bots-composer { display: flex; gap: 4px; padding: 6px 8px; align-items: stretch; }
  .bots-composer .btn.primary[aria-busy="true"] { opacity: 0.55; cursor: default; }
  /* Acknowledging a send: the glyph spins instead of the button just dimming. */
  .bots-composer .btn.primary.bv-sending svg { animation: bv-spin 1s linear infinite; }
  @keyframes bv-spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
  /* While a run is live the send button stops it instead (red, square glyph). */
  .bots-composer .btn.primary.bv-send-stop {
    background: var(--panel-danger); color: var(--panel-bg);
  }
  /* "Esc to stop" hint inside the telemetry strip. */
  .bv-tele-hint { color: var(--panel-muted); opacity: 0.85; }
  .bv-tele-hint[hidden] { display: none; }
  .bots-composer .btn.primary:disabled { filter: none; }
  .bots-composer textarea {
    flex: 1; resize: none; box-sizing: border-box;
    min-height: 38px; max-height: 80px;
    /* Focus on the first tap: no double-tap zoom and no 300ms click delay. */
    touch-action: manipulation;
    background: color-mix(in srgb, var(--page-bg), var(--panel-bg) 50%);
    color: var(--page-fg); border: 1px solid var(--panel-border);
    border-radius: 8px; padding: 6px 10px;
    font-family: var(--font-mono); font-size: var(--text-base); line-height: 1.4; outline: none;
  }
  .bots-composer textarea:focus { border-color: var(--panel-accent); box-shadow: 0 0 0 2px color-mix(in srgb, var(--panel-accent) 15%, transparent); }
  /* Same muted placeholder as the terminal's mobile input row. */
  .bots-composer textarea::placeholder { color: var(--panel-muted); opacity: 0.6; }
  .bots-composer .btn.primary {
    min-width: 44px; padding: 0 12px; border: none; color: var(--panel-bg);
    background: var(--panel-success); border-radius: 8px; cursor: pointer;
    display: flex; align-items: center; justify-content: center;
  }
  .bots-composer .btn.primary:hover { filter: brightness(1.15); }
  .bots-composer .btn.primary:active { filter: brightness(0.85); }

  /* 450: covers the header (200) and the phone sidebar drawer (150); it used to sit at
     40 and was painted under both. */
  .bots-modal { position: fixed; inset: 0; background: var(--overlay); display: flex; align-items: center; justify-content: center; z-index: 450; }
  .bots-modal[hidden] { display: none; }
  .bots-modal-card { background: var(--panel-bg); border: 1px solid var(--panel-border); border-radius: 14px; width: min(760px, 94vw); max-height: 86vh; display: flex; flex-direction: column; box-shadow: var(--shadow-modal); }
  .bots-modal-head { display: flex; align-items: center; justify-content: space-between; padding: 10px 14px; border-bottom: 1px solid var(--panel-border); font-size: 13px; }
  .bots-modal-body { padding: 12px 14px; overflow-y: auto; display: flex; flex-direction: column; gap: 10px; }
  .bv-field { display: flex; flex-direction: column; gap: 4px; }
  .bv-label { font-size: var(--text-2xs); color: var(--panel-muted); text-transform: uppercase; letter-spacing: 0.05em; }
  .bv-input { background: var(--page-bg); color: var(--page-fg); border: 1px solid var(--panel-border); border-radius: 8px; padding: 7px 9px; font-size: 12px; font-family: var(--font-mono); }
  .bv-textarea { background: var(--page-bg); color: var(--page-fg); border: 1px solid var(--panel-border); border-radius: 8px; padding: 8px 10px; font-size: 12px; font-family: var(--font-mono); resize: vertical; }
  .bv-check-grid { display: flex; flex-wrap: wrap; gap: 6px 14px; }
  .bv-check { display: inline-flex; gap: 6px; align-items: center; font-size: 12px; }
  /* Bot settings dialog: one box per configuration layer. */
  .bv-config-section {
    border: 1px solid var(--panel-border); border-radius: 8px;
    padding: 8px 10px; display: flex; flex-direction: column; gap: 6px;
  }
  .bv-config-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
  .bv-config-title { font-size: 12px; font-weight: 600; }
  .bv-config-note {
    font-size: var(--text-3xs); color: var(--panel-muted); min-width: 0;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .bv-config-chips { display: flex; flex-wrap: wrap; gap: 4px 6px; }
  .bv-config-chip {
    font-size: var(--text-3xs); font-family: var(--font-mono); padding: 1px 7px;
    border-radius: 999px; border: 1px solid var(--panel-border); color: var(--panel-muted);
    max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  /* Toggleable version of a config chip: ticked = in effect for this bot. */
  button.bv-config-chip {
    cursor: pointer; color: var(--page-fg); background: var(--panel-bg);
    font-family: var(--font-mono); touch-action: manipulation;
    display: inline-flex; align-items: center; gap: 5px;
  }
  button.bv-config-chip:hover { border-color: var(--panel-accent); color: var(--panel-accent); }
  button.bv-config-chip:focus-visible { outline: 1px solid var(--panel-accent); outline-offset: 1px; }
  button.bv-config-chip.on {
    border-color: var(--panel-accent);
    background: color-mix(in srgb, var(--panel-accent) 16%, transparent);
    color: var(--panel-accent);
  }
  button.bv-config-chip.on::before { content: '✓'; font-size: 9.5px; }
  .bv-chip-label { max-width: 190px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bv-chip-badge {
    font-size: 8.5px; padding: 0 4px; border-radius: 999px; line-height: 1.5;
    background: color-mix(in srgb, var(--panel-muted) 18%, transparent);
    color: var(--panel-muted); letter-spacing: 0.03em; text-transform: uppercase;
  }
  button.bv-config-chip.on .bv-chip-badge {
    background: color-mix(in srgb, var(--panel-accent) 20%, transparent);
    color: var(--panel-accent);
  }
  /* Typed-in values: textbox + Add under the chips. */
  .bv-chip-add { display: flex; gap: 6px; align-items: center; }
  .bv-chip-add .bv-input { flex: 1 1 auto; min-width: 0; font-size: var(--text-2xs); }
  .bv-chip-add .btn { flex: 0 0 auto; height: 30px; }
  /* Touch screens: every control the reader taps gets a 44px box. Widths are only
     touched where the element is a square icon. */
  @media (pointer: coarse) {
    .btn { min-height: 44px; }
    .mobile-keys button { min-width: 44px; height: 44px; }
    .mobile-keys .mk-handle { min-height: 36px; }
    .bots-icon-btn, .files-icon-btn { width: 44px; height: 44px; }
    .session-edit-btn { min-height: 44px; min-width: 44px; }
    .bv-code-copy { min-height: 44px; padding: 0 10px; }
    .bv-queue-clear { min-height: 44px; }
    .bv-attach-btn { min-height: 44px; min-width: 44px; }
    .bv-suggest-item { min-height: 44px; }
    .bv-config-chip { min-height: 44px; }
    .bv-chip-add .btn { min-height: 44px; }
    .bv-child { min-height: 44px; }
    .bv-children-needs { min-height: 44px; }
    /* The pill is text, not a button block: keep the row height, widen the hit area. */
    .bv-status-link { padding: 0 9px; line-height: 2.1; }
    .theme-option { min-height: 44px; }
  }
  .bv-config-empty { font-size: var(--text-2xs); color: var(--panel-muted); opacity: 0.7; }
  .bv-config-row { display: flex; align-items: center; gap: 8px; font-size: var(--text-2xs); }
  .bv-config-status { font-size: var(--text-2xs); }
  .bv-config-status.ok { color: var(--panel-success); }
  .bv-config-status.warn { color: var(--panel-warn); }
  .bv-config-actions { display: flex; gap: 8px; flex-wrap: wrap; justify-content: flex-end; }
  .bv-template-list { display: flex; flex-direction: column; gap: 6px; }
  .bv-template-row { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border: 1px solid var(--panel-border); border-radius: 8px; }
  .bv-template-name { font-family: var(--font-mono); font-size: var(--text-xs); }
  .bv-template-desc { flex: 1; color: var(--panel-muted); font-size: var(--text-2xs); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bv-template-actions { display: flex; gap: 4px; }

  /* ── File list view (when no root selected) ── */
  .file-roots-list { list-style: none; padding: 0; margin: 16px; }
  .file-roots-list li {
    display: flex; align-items: center; gap: 10px;
    padding: 14px 16px; border: 1px solid var(--panel-border); border-radius: 12px;
    margin-bottom: 8px; cursor: pointer; font-size: var(--text-sm);
    font-family: var(--font-mono); color: var(--page-fg); background: var(--panel-bg);
    transition: border-color 0.15s;
  }
  .file-roots-list li:hover { border-color: var(--panel-accent); }
  .file-roots-list li svg { width: 20px; height: 20px; flex-shrink: 0; fill: var(--panel-accent); }

  /* ── Sidebar drawer (phones and narrow tablets) ──
     The list slides over the terminal/chat instead of stacking above it, so the
     main area keeps the full width and height. Matches T3's mobile sheet, whose
     breakpoint is 767px; the composer's compact mode stays at 640. */
  .sidebar-backdrop {
    display: none; position: fixed; z-index: 149;
    top: calc(48px + env(safe-area-inset-top, 0px)); right: 0; bottom: 0; left: 0;
    background: rgba(0, 0, 0, 0.45);
    opacity: 0; pointer-events: none;
    transition: opacity 0.18s ease;
  }
  .sidebar-backdrop.open { opacity: 1; pointer-events: auto; }
  @media (max-width: 767px) {
    .app-layout { flex-direction: column; }
    .sidebar {
      position: fixed; z-index: 150;
      top: calc(48px + env(safe-area-inset-top, 0px)); bottom: 0; left: 0;
      width: min(320px, 88vw);
      border-right: 1px solid var(--panel-border); border-bottom: none;
      background: var(--page-bg);
      transform: translateX(-100%);
      transition: transform 0.2s ease;
      box-shadow: var(--shadow-modal);
    }
    .sidebar.open { transform: none; }
    .sidebar-backdrop { display: block; }
  }

  ${reducedMotion()}
  ${newSessionModalCSS()}
  @media (max-width: 640px) {
    .app-layout { flex-direction: column; }
    /* Bots chat on phones: one header row (title + status pill + three thumb-sized
       controls), menus as bottom sheets, and a 16px composer so iOS does not zoom
       the page on focus. */
    .bots-view-head { flex-wrap: nowrap; row-gap: 0; padding: 4px 10px; }
    .bots-dot { display: none; }
    .bv-actions { flex: 0 0 auto; overflow: visible; }
    .bv-actions .btn, .bv-mode-btn, .bv-icon-btn { height: 44px; min-height: 44px; }
    .bv-actions .btn { padding: 0 12px; font-size: 12px; }
    .bv-mode-btn, .bv-icon-btn { width: 44px; padding: 0; }
    .bv-mode-btn svg, .bv-icon-btn svg { width: 18px; height: 18px; }
    /* Full-width bottom sheet: anything less leaves a strip of the composer
       (and its placeholder) visible around the panel. */
    .bv-menu {
      position: fixed; left: 0; right: 0; top: auto; bottom: 0;
      width: auto; max-height: 70vh; overflow-y: auto;
      border-radius: 12px 12px 0 0;
      border-left: none; border-right: none; border-bottom: none;
      padding: 6px 8px calc(8px + env(safe-area-inset-bottom, 0px));
      box-shadow: 0 -8px 28px rgba(0,0,0,0.45);
    }
    .bv-menu-item { padding: 12px 10px; }
    .bv-menu-text b { font-size: 13.5px; }
    .bv-menu-text span { font-size: 12px; }
    /* Sub-bot strip above the transcript: what this bot spawned, tap to open.
     Always exactly one row: extra sub-bots scroll sideways instead of pushing the
     transcript down. */
  .bv-children {
    display: flex; align-items: center; gap: 6px; flex-wrap: nowrap;
    overflow-x: auto; overflow-y: hidden;
    overscroll-behavior-x: contain; -webkit-overflow-scrolling: touch;
    scrollbar-width: none;
    padding: 6px 12px; border-bottom: 1px solid var(--panel-border);
    background: color-mix(in srgb, var(--page-bg), var(--panel-bg) 40%);
    flex-shrink: 0;
  }
  /* A sideways swipe should scroll the strip, not paint a bar over it. */
  .bv-children::-webkit-scrollbar { display: none; }
  .bv-children[hidden] { display: none; }
  .bv-children-label { flex: 0 0 auto; font-size: var(--text-3xs); letter-spacing: 0.04em; text-transform: uppercase; color: var(--panel-muted); }
  .bv-child {
    display: inline-flex; align-items: center; gap: 5px; flex: 0 0 auto;
    padding: 2px 8px; border-radius: 999px;
    border: 1px solid var(--panel-border); background: var(--page-bg);
    color: var(--page-fg); font: inherit; font-size: var(--text-2xs); cursor: pointer;
    touch-action: manipulation; max-width: 46vw;
  }
  .bv-child:hover { border-color: var(--panel-accent); color: var(--panel-accent); }
  .bv-child-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bv-child-dot { width: 6px; height: 6px; border-radius: 50%; flex: 0 0 auto; }
  .bv-child.needs { border-color: color-mix(in srgb, var(--panel-warn) 55%, var(--panel-border)); }
  .bv-children-needs {
    flex: 0 0 auto;
    padding: 2px 9px; border-radius: 999px; cursor: pointer;
    border: 1px solid color-mix(in srgb, var(--panel-warn) 55%, transparent);
    background: color-mix(in srgb, var(--panel-warn) 12%, transparent);
    color: var(--panel-warn); font: inherit; font-size: var(--text-2xs); touch-action: manipulation;
  }
  .bv-children-needs:hover { background: color-mix(in srgb, var(--panel-warn) 20%, transparent); }

  .bots-messages { padding: 10px; }
    .bv-msg { max-width: 100%; font-size: 14px; }
    .bv-text code, .bv-user code { font-size: var(--text-xs); }
    .bv-code code { font-size: 12px; }
    .bv-text table, .bv-user table { font-size: 13px; }
    .bv-tool { font-size: 12px; }
    .bv-pre { font-size: var(--text-2xs); }
    .bv-tool > summary { min-height: 44px; padding: 6px 10px; }
    .bv-approval { padding: 12px; }
    .bv-approval-actions .btn { min-height: 44px; }
    /* Keep the field and the strip under it clear of the home-indicator bar: the
       inset lives on the wrapper so it applies whether the strip is shown or not. */
    .bots-composer-wrap { padding-bottom: env(safe-area-inset-bottom, 0px); }
    .bots-composer { padding: 8px 10px; gap: 6px; }
    .bv-attach-btn { width: 44px; min-height: 44px; }
    .bv-attach-chip img { width: 64px; height: 64px; }
    .bv-suggest-item { padding: 12px 10px; }
    .bv-queue { padding: 8px 10px; }
    .bots-telemetry { padding: 0 10px 2px; font-size: var(--text-2xs); }
    .bv-queue-clear { min-height: 36px; }
    /* Dialogs are bottom sheets on a phone: reachable with a thumb, and the
       keyboard cannot push them off-screen. */
    .bots-modal { align-items: flex-end; }
    .bots-modal-card {
      width: 100%; max-height: 88vh;
      border-radius: 14px 14px 0 0;
      padding-bottom: env(safe-area-inset-bottom, 0px);
    }
    .mobile-keys { display: flex; }
    .mobile-keys .mk-buttons { display: none; }
    /* Expanded state is explicit (remembered per browser) rather than tied to
       input focus: tapping a key moves focus, which used to collapse the strip
       after every press. */
    .mobile-keys.mk-open .mk-buttons {
      display: flex; flex-wrap: nowrap; gap: 4px;
      overflow-x: auto; overscroll-behavior-x: contain;
      -webkit-overflow-scrolling: touch;
    }
  }

  /* A finger needs 44px targets regardless of width: landscape phones and
     tablets lay out like desktop but are still touched. */
  @media (pointer: coarse) {
    .bv-actions .btn, .bv-mode-btn, .bv-icon-btn { height: 44px; min-height: 44px; }
    .bv-actions .btn { padding: 0 12px; font-size: 12px; }
    .bv-mode-btn, .bv-icon-btn { width: 44px; }
    .bv-mode-btn svg, .bv-icon-btn svg { width: 18px; height: 18px; }
    .bv-approval-actions .btn { min-height: 44px; }
    .bv-tool > summary { min-height: 44px; }
  }

  /* Forced narrow layout (settings toggle): same rules as the 640px
     breakpoint, applied unconditionally when the html has .force-narrow. */
  html.force-narrow .app-layout { flex-direction: column; }
  html.force-narrow .sidebar {
    position: fixed; z-index: 150;
    top: calc(48px + env(safe-area-inset-top, 0px)); bottom: 0; left: 0;
    width: min(320px, 88vw);
    border-right: 1px solid var(--panel-border); border-bottom: none;
    background: var(--page-bg);
    transform: translateX(-100%);
    transition: transform 0.2s ease;
    box-shadow: var(--shadow-modal);
  }
  html.force-narrow .sidebar.open { transform: none; }
  html.force-narrow .sidebar-backdrop { display: block; }
  html.force-narrow .mobile-keys { display: flex; }
  html.force-narrow .mobile-keys .mk-buttons { display: none; }
  html.force-narrow .mobile-keys.mk-open .mk-buttons {
    display: flex; flex-wrap: nowrap; gap: 4px;
    overflow-x: auto; overscroll-behavior-x: contain;
  }
  `;

	const terminalThemeJson = JSON.stringify(theme.terminal).replace(/</g, '\\u003c');
	const shellConfigJson = JSON.stringify({
		terminal: terminalCfg,
		scrollback,
		theme: theme.terminal,
		fsRoots,
		wsBase: wsBase || '',
	}).replace(/</g, '\\u003c');

	return /* html */ `<!DOCTYPE html>
<html lang="en" data-theme="${theme.template}">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
<meta name="tw-build" content="${version}" />
<meta name="apple-mobile-web-app-capable" content="yes" />
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
<meta name="apple-mobile-web-app-title" content="tmux-web" />
<!-- iOS reads the apple-touch-icon (opaque, square); everything else uses the manifest. -->
<link rel="apple-touch-icon" sizes="180x180" href="/assets/apple-touch-icon-180.png" />
<link rel="icon" type="image/svg+xml" href="/favicon.svg" />
<link rel="icon" type="image/png" sizes="192x192" href="/assets/icon-192.png" />
<link rel="manifest" href="/manifest.json" />
<meta name="theme-color" content="${theme.shell.pageBg}" />
<title>tmux-weblink</title>
<style>
  ${cssVarsStyle(theme.shell)}
  ${shellCSS}
</style>
</head>
<body>

<script>
(function() {
  const token = localStorage.getItem('tmux-web-token');
  if (token) {
    const orig = window.fetch;
    window.fetch = function(input, init) {
      init = init || {};
      const headers = init.headers || {};
      if (typeof headers === 'object' && !Array.isArray(headers) && !headers['Authorization'] && !headers['authorization']) {
        init.headers = { ...headers, Authorization: 'Bearer ' + token };
      }
      return orig(input, init);
    };
  }
})();
</script>

<header class="fixed-header">
  <div class="brand" id="brand-toggle" role="button" tabindex="0" aria-label="Toggle session list" aria-expanded="true" title="Toggle session list">tmux<span>-weblink</span></div>
  <div class="header-actions">
  </div>
  <div class="header-meta">
    <div id="header-git" title="Click to browse repository"></div>
    <span id="header-ram"></span>
  </div>
</header>

<div class="sidebar-backdrop" id="sidebar-backdrop"></div>

<div class="app-layout">
  <aside class="sidebar">
    <div class="sidebar-content" id="sidebar-content"></div>
    <div class="sidebar-footer">
      <button class="mode-btn active" id="mode-sessions" title="Sessions">${icon('sessions', 'width="20" height="20"')}</button>
      <button class="mode-btn" id="mode-files" title="Files">${icon('folder', 'width="20" height="20"')}</button>
      <button class="mode-btn" id="mode-settings" title="Settings">${icon('settings', 'width="20" height="20"')}</button>
    </div>
  </aside>

  <main class="main-area">
    <div class="main-placeholder" id="main-placeholder">
      Select a session from the sidebar to get started.
    </div>
    <div id="terminal-container" class="terminal-pending" style="display:none"></div>
    <div id="file-editor" style="display:none;flex:1;display:none;flex-direction:column">
      <div class="file-editor-toolbar">
        <span class="path" id="fe-path"></span>
        <span class="status" id="fe-status"></span>
        <button class="btn primary" id="fe-save" style="display:none">Save</button>
        <button class="btn danger" id="fe-delete">Delete</button>
        <button class="btn" id="fe-back">Back</button>
      </div>
      <div class="file-editor-content">
        <textarea id="fe-content" spellcheck="false"></textarea>
      </div>
      <div class="file-editor-new">
        <input type="text" id="fe-new-name" placeholder="filename.txt" spellcheck="false" />
        <button class="btn primary" id="fe-new-btn">New File</button>
      </div>
    </div>
    <div id="git-diff-view" style="display:none;flex:1;flex-direction:column">
      <div class="file-editor-toolbar">
        <span class="path" id="gd-path"></span>
        <span class="status" id="gd-status"></span>
        <button class="btn" id="gd-back">← Back</button>
      </div>
      <div class="gd-content" id="gd-content"></div>
    </div>
    <div class="mobile-keys" id="mobile-keys">
      <div class="mk-input">
        <textarea id="mk-input" placeholder="Type or voice input…" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false" rows="1"></textarea>
        <button id="mk-send" type="button" title="Send (Enter)"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg></button>
      </div>
      <div class="mk-handle" id="mk-handle" role="button" tabindex="0" aria-pressed="false" title="Show/hide extra keys" aria-label="Show or hide extra keys"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6 15l6-6 6 6"/></svg><span class="mk-when-closed">展开按键</span><span class="mk-when-open">收起按键</span></div>
      <div class="mk-buttons" id="mk-buttons">
        <button data-key="esc" title="Esc" aria-label="Esc">Esc</button>
        <button data-key="tab" title="Tab" aria-label="Tab">Tab</button>
        <button data-key="s-tab" title="Shift+Tab" aria-label="Shift Tab">⇧Tab</button>
        <button data-key="up" title="Up" aria-label="Up">↑</button>
        <button data-key="down" title="Down" aria-label="Down">↓</button>
        <button data-key="left" title="Left" aria-label="Left">←</button>
        <button data-key="right" title="Right" aria-label="Right">→</button>
        <button data-key="space" title="Space" aria-label="Space">␣</button>
        <button data-key="enter" title="Enter" aria-label="Enter">↵</button>
        <button data-key="ctrl-r" title="Ctrl+R" aria-label="Control R">^R</button>
        <button data-key="ctrl-c" title="Ctrl+C" aria-label="Control C">^C</button>
        <button data-key="btw" title="/btw — pass a side note to the agent" aria-label="slash btw">/btw</button>
        <button data-key="yes" title="yes" aria-label="yes">Yes</button>
      </div>
    </div>
  </main>
</div>

<!-- Settings popover -->
<div class="popover-backdrop" id="settings-backdrop"></div>
<div class="settings-popover" id="settings-popover">
<div style="padding:1px 2px 6px;font-size:10px;color:var(--panel-muted);opacity:.8;font-family:var(--font-mono)">tmux-weblink v${version}</div>
  <div id="set-viewport-info" style="padding:0 2px 6px;font-size:10px;color:var(--panel-muted);opacity:.7;font-family:var(--font-mono);line-height:1.5">viewport —</div>
  <div style="padding:4px 0">
    <button class="theme-option" data-theme="vscode" title="VS Code"><span class="theme-dot" style="background:#007acc"></span>VS Code${theme.template === 'vscode' ? '<span class="theme-check">✓</span>' : ''}</button>
    <button class="theme-option" data-theme="ghostty" title="Ghostty"><span class="theme-dot" style="background:#ff5f00"></span>Ghostty${theme.template === 'ghostty' ? '<span class="theme-check">✓</span>' : ''}</button>
    <button class="theme-option" data-theme="warm-clay" title="Warm Clay"><span class="theme-dot" style="background:#b86b52"></span>Warm Clay${theme.template === 'warm-clay' ? '<span class="theme-check">✓</span>' : ''}</button>
    <button class="theme-option" data-theme="dark-cove" title="Dark Cove"><span class="theme-dot" style="background:#7aa2f7"></span>Dark Cove${theme.template === 'dark-cove' ? '<span class="theme-check">✓</span>' : ''}</button>
  </div>
  <label class="force-narrow-row" title="窄屏时侧边栏折叠为顶栏、终端占满、底部显示虚拟键盘工具栏（仅影响本浏览器）">
    <span>强制窄屏（移动布局）</span>
    <input type="checkbox" id="force-narrow-toggle" />
  </label>
  <hr class="settings-divider" />
  <button class="settings-item" id="set-bot-templates">
    <span class="settings-item-icon">${icon('layers', 'width="13" height="13"')}</span>
    <span>Bot templates</span>
  </button>
  <button class="settings-item" id="set-bot-new">
    <span class="settings-item-icon">${icon('add', 'width="13" height="13"')}</span>
    <span>New bot</span>
  </button>
  <button class="settings-item" id="set-bot-inbox">
    <span class="settings-item-icon">${icon('inbox', 'width="13" height="13"')}</span>
    <span>Needs you</span>
    <span id="bots-inbox-badge" style="display:none;background:var(--panel-warn);color:#1b1b1b;border-radius:9px;padding:0 6px;font-size:10px;line-height:15px"></span>
  </button>
  <hr class="settings-divider" />
  <div class="settings-update">
    <div class="settings-update-head">
      <span>Updates</span>
      <span class="settings-update-version" id="set-update-version">v${version}</span>
    </div>
    <div class="settings-update-note" id="set-update-note">Check the npm registry for a newer release.</div>
    <div class="settings-update-actions">
      <button type="button" class="settings-update-btn" id="set-update-check">Check for updates</button>
      <button type="button" class="settings-update-btn primary" id="set-update-apply" hidden>Upgrade</button>
    </div>
    <pre class="settings-update-log" id="set-update-log" hidden></pre>
  </div>
  <hr class="settings-divider" />
  <a href="/settings" class="settings-item" id="set-settings-link" style="cursor:pointer;color:inherit;text-decoration:none">
    <span>Settings</span>
    <span style="font-size:var(--text-xs);color:var(--panel-muted)">→</span>
  </a>
</div>

<!-- Git diff popover -->
<div class="git-popover-backdrop" id="git-popover-backdrop"></div>
<div class="git-popover" id="git-popover"></div>

<!-- Process panel (top memory consumers) -->
<div class="git-popover-backdrop" id="proc-backdrop"></div>
<div id="process-panel">
  <div class="panel-header">
    <span>Top Processes</span>
    <button id="proc-close" aria-label="Close">&times;</button>
  </div>
  <div class="proc-list" id="proc-list"></div>
</div>

<script>
(function() {
  var popover = document.getElementById('settings-popover');
  popover.addEventListener('click', function(e) {
    var opt = e.target.closest('.theme-option');
    if (!opt) return;
    var theme = opt.dataset.theme;
    fetch('/api/theme', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ template: theme }),
    }).then(function(r) {
      if (r.ok) location.reload();
    }).catch(function() {});
  });
})();
</script>

${newSessionModalHTML()}

<script>
window.__TMUX_WEB_SHELL__ = ${shellConfigJson};
</script>
<script type="module">
await import('/assets/shell-client.js');
// Wrapper: refresh sidebar list, then open session
window.__onSessionCreated = async function(name, agentId) {
  await window.__refreshSidebar();
  window.__openSession(name, agentId || undefined);
};
${newSessionModalScript('__onSessionCreated')}
</script>
<script>
// Sync app-layout height to visual viewport so mobile keyboard doesn't overlap
(function(){
  var el = document.querySelector('.app-layout');
  var vv = window.visualViewport;
  if (!vv || !el) return;
  function sync(){ el.style.height = vv.height + 'px'; }
  vv.addEventListener('resize', sync);
  sync();
})();
</script>
<script>
(function(){
  var el = document.getElementById('header-ram');
  if (!el) return;
  function ramUrl(){
    var a = window.__tmuxWebScopeAgent;
    return a ? '/a/' + encodeURIComponent(a) + '/api/system/status' : '/api/system/status';
  }
  function poll(){
    fetch(ramUrl()).then(function(r){ return r.json(); }).then(function(s){
      el.textContent = 'RAM ' + s.memory.percent + '%';
    }).catch(function(){});
  }
  poll();
  setInterval(poll, 10000);
})();
</script>
<script>
(function(){
  /* Logo toggles the session list. It is the main way out of the bot chat on a
     phone, so it acts on pointerdown (a tap during heavy streaming output still
     lands) and a double tap in quick succession cannot undo itself. */
  var brand = document.getElementById('brand-toggle');
  var sbar = document.querySelector('.sidebar');
  if (brand && sbar) {
    var backdrop = document.getElementById('sidebar-backdrop');
    var setExpanded = function(expanded) {
      sbar.classList.toggle('open', expanded);
      if (backdrop) backdrop.classList.toggle('open', expanded);
      brand.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      /* Unpin/repin the bot chat before the next paint, so the list is never
         drawn underneath the pinned chat view. */
      if (window.__syncBotsViewport) window.__syncBotsViewport();
    };
    var lastToggle = 0;
    var toggle = function(e) {
      if (e) e.preventDefault();
      var now = Date.now();
      if (now - lastToggle < 350) return;
      lastToggle = now;
      setExpanded(!sbar.classList.contains('open'));
    };
    brand.addEventListener('pointerdown', toggle);
    brand.addEventListener('keydown', function(e) {
      if (e.key === 'Enter' || e.key === ' ') toggle(e);
    });
    brand.setAttribute('aria-expanded', sbar.classList.contains('open') ? 'true' : 'false');
  }

  /* Mobile keys: collapsible strip, expanded by tapping the space under the
     input. The expanded state is remembered per browser and does not depend on
     input focus, so keys stay pressable without re-activating the text field. */
  (function() {
    var mobileKeys = document.getElementById('mobile-keys');
    var mkHandle = document.getElementById('mk-handle');
    if (!mobileKeys || !mkHandle) return;
    var MK_OPEN_KEY = 'tmux-web-mk-open';
    function stored() {
      try { return localStorage.getItem(MK_OPEN_KEY) === '1'; } catch (e) { return false; }
    }
    function apply(open) {
      mobileKeys.classList.toggle('mk-open', open);
      mkHandle.setAttribute('aria-pressed', open ? 'true' : 'false');
    }
    apply(stored());
    function toggle(e) {
      if (e) { e.preventDefault(); e.stopPropagation(); }
      var open = !mobileKeys.classList.contains('mk-open');
      apply(open);
      try { localStorage.setItem(MK_OPEN_KEY, open ? '1' : '0'); } catch (err) {}
    }
    mkHandle.addEventListener('click', toggle);
    mkHandle.addEventListener('keydown', function(e) {
      if (e.key === 'Enter' || e.key === ' ') toggle(e);
    });
  })();
})();
</script>
<script>
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js', { scope: '/' });
}
</script>
</body>
</html>`;
}
