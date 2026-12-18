/**
 * Which skills the composer's `/` menu offers.
 *
 * The catalog only lists the library's shared skills, so a bot whose project keeps its
 * own skills in `.pi/skills` or `.claude/skills` (or that was given skills of its own)
 * appeared to have none of them. The bot's list comes from its own endpoint; this merges
 * the two, one entry per name, and says where each one came from.
 */
export type SkillOption = { name: string; description?: string; source: 'library' | 'bot' };

/**
 * Merge library skills with the bot's own.
 *
 * One entry per name: a skill the bot has (project or instance) wins over the library
 * copy - it is the one that will actually load - and its description falls back to the
 * library's when the bot's copy has none. Names are compared case-insensitively, since
 * that is how they read in the menu.
 */
export function mergeSkillOptions(
	library: { name: string; description?: string }[],
	bot: { name: string; description?: string }[],
): SkillOption[] {
	const byName = new Map<string, SkillOption>();
	for (const skill of library) {
		const name = String(skill.name ?? '').trim();
		const key = name.toLowerCase();
		if (!name || byName.has(key)) continue;
		byName.set(key, { name, ...(skill.description ? { description: skill.description } : {}), source: 'library' });
	}
	for (const skill of bot) {
		const name = String(skill.name ?? '').trim();
		const key = name.toLowerCase();
		if (!name) continue;
		const existing = byName.get(key);
		const description = skill.description || existing?.description;
		byName.set(key, {
			name: existing?.name ?? name,
			...(description ? { description } : {}),
			source: 'bot',
		});
	}
	return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** `/skill:<name>` label, description as the detail, plus where it came from. */
export function skillSuggestion(option: SkillOption): { label: string; detail: string; value: string } {
	const detail = `${option.description || 'skill'} · ${option.source === 'bot' ? 'project' : 'library'}`;
	return {
		label: `/skill:${option.name}`,
		detail,
		value: `/skill:${option.name} `,
	};
}
