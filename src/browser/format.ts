/**
 * Human durations for tool cards.
 *
 * Running tools tick every 250ms, so short values keep one decimal and longer
 * ones settle on whole seconds/minutes to avoid a jittery label.
 */
export function formatDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return '0ms';
	if (ms < 1000) return `${Math.round(ms)}ms`;
	if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
	const totalSeconds = Math.round(ms / 1000);
	if (totalSeconds < 60) return `${totalSeconds}s`;
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	if (minutes < 60) return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
	const hours = Math.floor(minutes / 60);
	return `${hours}h ${String(minutes % 60).padStart(2, '0')}m`;
}

/**
 * Textarea / CSV values into a clean list: trimmed, blanks dropped, duplicates
 * removed (order kept). Shared so the template editor, the bot settings pickers and
 * the manifest builder all agree on what a list is.
 */
export function splitLines(value: string): string[] {
	return [...new Set(value.split('\n').map((entry) => entry.trim()).filter(Boolean))];
}

export function splitCommas(value: string): string[] {
	return [...new Set(value.split(',').map((entry) => entry.trim()).filter(Boolean))];
}
