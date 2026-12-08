/**
 * The one list cleaner for bot configuration: trim every entry, drop blanks and
 * duplicates, keep the first occurrence's order. Used for skills, extensions,
 * packages and tool allow/deny lists on both the instance and materialize sides.
 */
export function uniqueList(values: (string | undefined)[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const value of values) {
		const entry = (value || '').trim();
		if (!entry || seen.has(entry)) continue;
		seen.add(entry);
		out.push(entry);
	}
	return out;
}
