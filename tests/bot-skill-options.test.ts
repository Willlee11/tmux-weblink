import { describe, expect, it } from 'vitest';
import { mergeSkillOptions, skillSuggestion } from '../src/browser/skill-options.js';

/**
 * The composer's "/" menu listed only the library's skills, so a bot's project skills
 * (.pi/skills, .claude/skills) and the ones configured on the instance were invisible.
 * The menu now merges the library list with the bot's own, one entry per name.
 */
describe('mergeSkillOptions', () => {
	it('offers the library skills when the bot has none of its own', () => {
		const merged = mergeSkillOptions([{ name: 'code-review', description: 'Review a diff' }], []);
		expect(merged).toEqual([{ name: 'code-review', description: 'Review a diff', source: 'library' }]);
	});

	it('adds the bot skills next to the library ones', () => {
		const merged = mergeSkillOptions(
			[{ name: 'code-review', description: 'Review a diff' }],
			[{ name: 'deploy-notes', description: 'How this project deploys' }],
		);
		expect(merged.map((s) => `${s.name}:${s.source}`)).toEqual(['code-review:library', 'deploy-notes:bot']);
	});

	it('shows one entry when both have a skill of the same name, preferring the bot copy', () => {
		const merged = mergeSkillOptions(
			[{ name: 'code-review', description: 'library wording' }],
			[{ name: 'code-review', description: 'project wording' }],
		);
		expect(merged).toHaveLength(1);
		expect(merged[0]).toEqual({ name: 'code-review', description: 'project wording', source: 'bot' });
	});

	it('keeps the library description when the bot copy has none', () => {
		const merged = mergeSkillOptions([{ name: 'code-review', description: 'library wording' }], [{ name: 'code-review' }]);
		expect(merged).toEqual([{ name: 'code-review', description: 'library wording', source: 'bot' }]);
	});

	it('deduplicates case-insensitively and drops nameless entries', () => {
		const merged = mergeSkillOptions(
			[{ name: 'Code-Review' }, { name: 'code-review' }, { name: '' }],
			[{ name: 'code-review', description: 'x' }, { name: '  ' }],
		);
		expect(merged).toHaveLength(1);
		expect(merged[0].description).toBe('x');
	});

	it('labels the suggestion with /skill: and where it came from', () => {
		expect(skillSuggestion({ name: 'deploy-notes', description: 'How this project deploys', source: 'bot' })).toEqual({
			label: '/skill:deploy-notes',
			detail: 'How this project deploys · project',
			value: '/skill:deploy-notes ',
		});
		expect(skillSuggestion({ name: 'code-review', source: 'library' })).toEqual({
			label: '/skill:code-review',
			detail: 'skill · library',
			value: '/skill:code-review ',
		});
	});
});
