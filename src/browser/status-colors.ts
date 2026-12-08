/**
 * The one place a bot status becomes a colour.
 *
 * Both surfaces read it - the sidebar rows (glyph + status bar) and the chat header
 * (pill + dot), plus the sub-bot strip - so the same bot cannot look queued in the
 * sidebar and grey in the header. Everything is a theme variable, so the mapping
 * holds for every theme instead of only for the one it was eyeballed on.
 */
export function botStatusColor(status: string): string {
	switch (status) {
		case 'running':
			return 'var(--panel-success)';
		case 'waiting_approval':
		case 'waiting_input':
			return 'var(--panel-warn)';
		case 'failed':
			return 'var(--panel-danger)';
		// Finished is warm in every theme, and distinct from "not started yet".
		case 'completed':
			return 'var(--panel-done)';
		// queued / starting / cancelled / stale / unknown: nothing is happening.
		default:
			return 'var(--panel-muted)';
	}
}
