/**
 * The page the user was on, so a cold start (backgrounded, killed, PWA reopened)
 * lands where they left off instead of on the session list.
 *
 * Bots and sessions are both remembered; anything else clears the record.
 */
export type LastView = { kind: 'bot'; id: string } | { kind: 'session'; name: string; agentId?: string };

const KEY = 'tmux-web-last-view';

export function saveLastView(view: LastView): void {
	try {
		localStorage.setItem(KEY, JSON.stringify(view));
	} catch {
		/* private mode */
	}
}

export function readLastView(): LastView | null {
	try {
		const raw = localStorage.getItem(KEY);
		if (!raw) return null;
		const parsed = JSON.parse(raw) as Partial<LastView> & { kind?: string };
		if (parsed?.kind === 'bot' && typeof (parsed as { id?: unknown }).id === 'string') {
			return { kind: 'bot', id: (parsed as { id: string }).id };
		}
		if (parsed?.kind === 'session' && typeof (parsed as { name?: unknown }).name === 'string') {
			const agentId = (parsed as { agentId?: unknown }).agentId;
			return {
				kind: 'session',
				name: (parsed as { name: string }).name,
				...(typeof agentId === 'string' && agentId ? { agentId } : {}),
			};
		}
		return null;
	} catch {
		return null;
	}
}

export function clearLastView(): void {
	try {
		localStorage.removeItem(KEY);
	} catch {
		/* private mode */
	}
}
