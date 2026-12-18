import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The composer's "/" menu only ever listed the library's skills. The bot's own skills -
// project .pi/skills and .claude/skills it inherits, plus what the instance was given -
// come from the bot itself, named and described by their SKILL.md front matter.
const root = mkdtempSync(path.join(os.tmpdir(), 'tw-botskills-'));
const botsDir = path.join(root, 'bots');
process.env.TMUX_WEB_BOTS_DIR = botsDir;

const { BotManager } = await import('../src/lib/bots/manager.js');
const { describeSkill } = await import('../src/lib/bots/catalog.js');
type BotInstance = import('../src/lib/bots/types.js').BotInstance;

let seq = 0;

function writeSkill(dir: string, name: string, description?: string): void {
	mkdirSync(dir, { recursive: true });
	const front = description ? `---\nname: ${name}\ndescription: ${description}\n---\n\nBody.\n` : '---\nname: ' + name + '\n---\n\nBody.\n';
	writeFileSync(path.join(dir, 'SKILL.md'), front);
}

function seedTemplate(): string {
	const id = `tpl-skills-${++seq}`;
	const file = path.join(botsDir, 'templates', `${id}.json`);
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(
		file,
		JSON.stringify({
			id,
			manifest: {
				schema: 1,
				name: `tpl-skills-${seq}`,
				description: 'test',
				system: 'you are a worker',
				skills: [],
				extensions: [],
				prompts: [],
				packages: [],
				tools: { allow: [], deny: [] },
				projectResources: 'ignore',
				permissions: { runtimeMode: 'supervised' },
			},
		}),
	);
	return id;
}

function makeInstance(templateId: string, over: Partial<BotInstance> = {}): BotInstance {
	const id = `skills-${Date.now().toString(36)}-${++seq}`;
	const now = new Date().toISOString();
	const inst: BotInstance = {
		id,
		templateId,
		title: id,
		projectPath: path.join(root, 'project'),
		workspacePath: path.join(root, 'project'),
		isolation: 'shared',
		depth: 0,
		runtimeMode: 'supervised',
		projectResources: 'ignore',
		status: 'completed',
		sessionFile: path.join(root, 'sessions', `${id}.jsonl`),
		createdAt: now,
		updatedAt: now,
		...over,
	};
	manager.store.saveInstance(inst);
	return inst;
}

let manager: any;

beforeEach(() => {
	manager = new BotManager(0);
	for (const inst of manager.store.listInstances()) manager.store.deleteInstance(inst.id);
	rmSync(path.join(root, 'project'), { recursive: true, force: true });
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

describe('describeSkill', () => {
	it('reads name and description from SKILL.md', () => {
		const dir = path.join(root, 'one-skill');
		writeSkill(dir, 'deploy-notes', 'How this project deploys');
		expect(describeSkill(dir)).toEqual({ name: 'deploy-notes', description: 'How this project deploys', path: dir });
	});

	it('falls back to the directory name when there is no front matter', () => {
		const dir = path.join(root, 'plain-skill');
		mkdirSync(dir, { recursive: true });
		writeFileSync(path.join(dir, 'SKILL.md'), '# just a heading\n');
		const skill = describeSkill(dir);
		expect(skill.name).toBe('plain-skill');
		expect(skill.description).toBeUndefined();
	});

	it('survives a skill that is not on disk', () => {
		const missing = path.join(root, 'never-installed');
		expect(describeSkill(missing)).toEqual({ name: 'never-installed', path: missing });
	});
});

describe('BotManager.botSkills', () => {
	it('lists the project skills a bot inherits, not just the library ones', () => {
		const project = path.join(root, 'project');
		writeSkill(path.join(project, '.pi', 'skills', 'deploy-notes'), 'deploy-notes', 'How this project deploys');
		writeSkill(path.join(project, '.claude', 'skills', 'claude-style'), 'claude-style', 'House style');
		const templateId = seedTemplate();
		const inst = makeInstance(templateId, { projectResources: 'inherit' });

		const skills = manager.botSkills(inst.id);

		expect(skills.map((s: { name: string }) => s.name).sort()).toEqual(['claude-style', 'deploy-notes']);
		expect(skills.find((s: { name: string }) => s.name === 'deploy-notes')).toMatchObject({
			description: 'How this project deploys',
		});
		expect(skills.find((s: { name: string }) => s.name === 'deploy-notes')?.path).toContain('.pi/skills/deploy-notes');
	});

	it('hides them when the bot ignores project resources', () => {
		const project = path.join(root, 'project');
		writeSkill(path.join(project, '.pi', 'skills', 'deploy-notes'), 'deploy-notes', 'How this project deploys');
		const templateId = seedTemplate();
		const inst = makeInstance(templateId, { projectResources: 'ignore' });

		expect(manager.botSkills(inst.id)).toEqual([]);
	});

	it('includes the skills configured on the instance, and deduplicates by name', () => {
		const project = path.join(root, 'project');
		writeSkill(path.join(project, '.pi', 'skills', 'deploy-notes'), 'deploy-notes', 'project copy');
		const ownDir = path.join(root, 'own-skill');
		writeSkill(ownDir, 'own-skill', 'Only this bot');
		const templateId = seedTemplate();
		const inst = makeInstance(templateId, {
			projectResources: 'inherit',
			overrides: { skills: [ownDir] },
		});

		const names = manager.botSkills(inst.id).map((s: { name: string }) => s.name);
		expect(names).toContain('own-skill');
		expect(names).toContain('deploy-notes');
		// One entry per name, even when the same skill shows up in more than one layer.
		expect(new Set(names).size).toBe(names.length);
	});

	it('refuses an unknown bot', () => {
		expect(() => manager.botSkills('does-not-exist')).toThrow('bot not found');
	});
});
