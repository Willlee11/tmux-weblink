/**
 * Shared overlay menu.
 *
 * One component for "pick one of a few actions" everywhere in the shell: a small
 * popover anchored to its button on wide screens, a bottom sheet on phones. The
 * markup and classes are the same ones the bots channel uses (`.bv-menu`), so
 * both surfaces cannot drift apart.
 */
import { icon, type IconName } from '../lib/icons.js';

export type OverlayMenuItem = {
	icon: IconName;
	label: string;
	detail?: string;
	danger?: boolean;
	disabled?: boolean;
	onSelect?: () => void;
};

type OpenMenu = { anchor: HTMLElement; dispose: () => void };

let open: OpenMenu | null = null;

function escapeHtml(value: string): string {
	return value.replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char] as string);
}

export function closeOverlayMenu(): void {
	open?.dispose();
	open = null;
}

/** Opens a menu for `anchor`; calling it again for the same anchor toggles it. */
export function toggleOverlayMenu(options: { anchor: HTMLElement; items: OverlayMenuItem[]; label?: string }): void {
	const sameAnchor = open?.anchor === options.anchor;
	closeOverlayMenu();
	if (sameAnchor) return;
	showOverlayMenu(options);
}

export function showOverlayMenu(options: { anchor: HTMLElement; items: OverlayMenuItem[]; label?: string }): void {
	const { anchor, items } = options;
	const menu = document.createElement('div');
	menu.className = 'bv-menu overlay-menu';
	menu.setAttribute('role', 'menu');
	if (options.label) menu.setAttribute('aria-label', options.label);

	const rows: HTMLButtonElement[] = [];
	for (const item of items) {
		const row = document.createElement('button');
		row.type = 'button';
		row.className = `bv-menu-item${item.danger ? ' danger' : ''}`;
		row.setAttribute('role', 'menuitem');
		row.disabled = item.disabled === true;
		row.innerHTML =
			`<span class="bv-menu-icon">${icon(item.icon, 'width="15" height="15"')}</span>` +
			`<span class="bv-menu-text"><b>${escapeHtml(item.label)}</b>` +
			`${item.detail ? `<span>${escapeHtml(item.detail)}</span>` : ''}</span>`;
		row.addEventListener('click', () => {
			if (row.disabled) return;
			closeOverlayMenu();
			item.onSelect?.();
		});
		menu.appendChild(row);
		if (!row.disabled) rows.push(row);
	}

	const narrow = window.matchMedia('(max-width: 640px)').matches;
	document.body.appendChild(menu);
	if (!narrow) {
		// Anchor under the button, flip above it when the bottom is crowded.
		menu.classList.add('anchored');
		const rect = anchor.getBoundingClientRect();
		const width = menu.offsetWidth || 260;
		const height = menu.offsetHeight || 0;
		const left = Math.min(Math.max(8, rect.left), window.innerWidth - width - 8);
		const below = window.innerHeight - rect.bottom;
		const top = below > height + 24 ? rect.bottom + 6 : Math.max(8, rect.top - height - 6);
		menu.style.left = `${Math.round(left)}px`;
		menu.style.top = `${Math.round(top)}px`;
	}
	anchor.setAttribute('aria-expanded', 'true');
	rows[0]?.focus();

	const onKeydown = (event: KeyboardEvent): void => {
		if (event.key === 'Escape') {
			event.stopPropagation();
			closeOverlayMenu();
			anchor.focus();
			return;
		}
		if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
		event.preventDefault();
		const index = rows.indexOf(document.activeElement as HTMLButtonElement);
		const delta = event.key === 'ArrowDown' ? 1 : -1;
		rows[(index + delta + rows.length) % rows.length]?.focus();
	};
	const onPointerDown = (event: Event): void => {
		const target = event.target as Node | null;
		if (target && (menu.contains(target) || anchor.contains(target))) return;
		closeOverlayMenu();
	};
	document.addEventListener('keydown', onKeydown, true);
	document.addEventListener('pointerdown', onPointerDown, true);

	open = {
		anchor,
		dispose: () => {
			document.removeEventListener('keydown', onKeydown, true);
			document.removeEventListener('pointerdown', onPointerDown, true);
			menu.remove();
			anchor.setAttribute('aria-expanded', 'false');
		},
	};
}
