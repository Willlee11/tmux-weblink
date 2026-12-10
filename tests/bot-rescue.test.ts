import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// One isolated bots root for the file; each test gets its own sub-directory. The
// manager keeps a module-level store, so this must be set before it is imported.
const root = mkdtempSync(path.join(os.tmpdir(), 'tw-rescue-'));
const botsDir = path.join(root, 'bots');
process.env.TMUX_WEB_BOTS_DIR = botsDir;

const { BotManager } = await import('../src/lib/bots/manager.js');
type BotInstance = import('../src/lib/bots/types.js').BotInstance;

const manager = new BotManager(0);
const TEMPLATE_ID = 'tpl-rescue';

/** The template only has to exist; nothing here spawns pi (SPAWN_DISABLED in tests). */
function seedTemplate(): void {
	mkdirSync(path.join(botsDir, 'templates'), { recursive: true });
	const template = {
		id: TEMPLATE_ID,
		manifest: {
			name: 'worker-dev',
			description: 'implements things',
			system: 'you are a worker',
			skills: [],
			extensions: [],
			prompts: [],
			packages: [],
			tools: { allow: [], deny: [] },
			projectResources: 'inherit',
			permissions: { runtimeMode: 'supervised' },
		},
	};
	const file = path.join(botsDir, 'templates', `${TEMPLATE_ID}.json`);
	writeFileSync(file, JSON.stringify(template));
}

/** A session file in the shape pi writes: session line, then message lines. */
function sessionJsonl(): string {
	const png = Buffer.from('not really a png, but base64 that must not be inlined', 'utf8').toString('base64');
	const lines = [
		{ type: 'session', version: 3, id: 'sess-1', timestamp: '2026-01-01T10:00:00.000Z', cwd: '/tmp/project' },
		{ type: 'model_change', id: 'm1', timestamp: '2026-01-01T10:00:01.000Z', provider: 'deepseek', modelId: 'x' },
		{ type: 'delta', timestamp: '2026-01-01T10:00:02.000Z', delta: 'partial text that must be skipped' },
		{
			type: 'message',
			timestamp: '2026-01-01T10:00:03.000Z',
			message: { role: 'system', content: '', sections: { preamble: 'long system prompt' } },
		},
		{
			type: 'message',
			timestamp: '2026-01-01T10:00:04.000Z',
			message: {
				role: 'user',
				content: [
					{ type: 'text', text: 'Fix the flaky test in the auth module, please.' },
					{ type: 'image', data: png, mimeType: 'image/png' },
				],
			},
		},
		{
			type: 'message',
			timestamp: '2026-01-01T10:00:05.000Z',
			message: {
				role: 'assistant',
				content: [
					{ type: 'thinking', thinking: 'I should look at the failing spec first.' },
					{ type: 'text', text: 'Looking at the auth spec now.' },
					{
						type: 'toolCall',
						id: 'call-1',
						name: 'bash',
						arguments: { command: 'npx vitest run tests/auth.test.ts', cwd: '/tmp/project' },
					},
				],
			},
		},
		{
			type: 'message',
			timestamp: '2026-01-01T10:00:06.000Z',
			message: {
				role: 'toolResult',
				toolCallId: 'call-1',
				toolName: 'bash',
				content: [{ type: 'text', text: 'FAIL tests/auth.test.ts > logs in after a redirect' }],
			},
		},
		{
			type: 'message',
			timestamp: '2026-01-01T10:00:07.000Z',
			message: { role: 'assistant', content: [{ type: 'text', text: 'Found it: the redirect drops the cookie.' }] },
		},
	];
	return `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`;
}

function makeInstance(id: string, over: Partial<BotInstance> = {}): BotInstance {
	const now = new Date().toISOString();
	const base: BotInstance = {
		id,
		templateId: TEMPLATE_ID,
		title: id,
		projectPath: path.join(root, 'project'),
		workspacePath: path.join(root, 'project'),
		isolation: 'shared',
		depth: 0,
		runtimeMode: 'supervised',
		projectResources: 'inherit',
		status: 'failed',
		sessionFile: path.join(botsDir, 'instances', id, 'sessions', `${id}.jsonl`),
		createdAt: now,
		updatedAt: now,
		...over,
	};
	mkdirSync(path.dirname(base.sessionFile), { recursive: true });
	manager.store.saveInstance(base);
	return base;
}

beforeEach(() => {
	seedTemplate();
	for (const inst of manager.store.listInstances()) manager.store.deleteInstance(inst.id);
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

describe('BotManager.rescueBot', () => {
	it('keeps the conversation as files and clones the configuration', async () => {
		const old = makeInstance('old-bot', {
			title: 'auth worker',
			runtimeMode: 'full-access',
			projectResources: 'ignore',
			model: { provider: 'deepseek', id: 'deepseek-flash', thinking: 'high' },
			overrides: { blockImages: true, tools: { deny: ['write'] }, system: 'custom prompt' },
		});
		writeFileSync(old.sessionFile, sessionJsonl());

		const { newBotId, rescueDir } = await manager.rescueBot('old-bot');

		// 1. the rescue directory: raw copy, readable transcript, README
		expect(rescueDir).toBe(path.join(botsDir, 'rescues', 'old-bot'));
		for (const name of ['transcript.jsonl', 'transcript.md', 'README.md']) {
			expect(existsSync(path.join(rescueDir, name)), `${name} missing`).toBe(true);
		}
		expect(readFileSync(path.join(rescueDir, 'transcript.jsonl'), 'utf8')).toBe(sessionJsonl());

		const markdown = readFileSync(path.join(rescueDir, 'transcript.md'), 'utf8');
		expect(markdown).toContain('## user');
		expect(markdown).toContain('Fix the flaky test in the auth module');
		expect(markdown).toContain('## assistant');
		expect(markdown).toContain('Found it: the redirect drops the cookie.');
		expect(markdown).toContain('- **tool** bash');
		expect(markdown).toContain('command: npx vitest run tests/auth.test.ts');
		expect(markdown).toContain('- **result** bash');
		expect(markdown).toContain('logs in after a redirect');
		// Images become a marker; their base64 must never end up in the text.
		expect(markdown).toContain('[image omitted: image/png,');
		expect(markdown).not.toContain('not really a png');
		// Bots and metadata are not content.
		expect(markdown).not.toContain('partial text that must be skipped');
		expect(markdown).not.toContain('long system prompt');

		const readme = readFileSync(path.join(rescueDir, 'README.md'), 'utf8');
		expect(readme).toContain('Rescue of "auth worker"');
		expect(readme).toContain('old-bot');
		expect(readme).toContain('messages: 3');
		expect(readme).toContain('offset');
		expect(readme).toContain('grep');

		// 2. the new bot carries the old configuration
		const created = manager.getBot(newBotId)!;
		expect(created.id).not.toBe('old-bot');
		expect(created.title).toBe('auth worker (rescued)');
		expect(created.templateId).toBe(TEMPLATE_ID);
		expect(created.projectPath).toBe(old.projectPath);
		expect(created.runtimeMode).toBe('full-access');
		expect(created.projectResources).toBe('ignore');
		expect(created.model).toEqual({ provider: 'deepseek', id: 'deepseek-flash', thinking: 'high' });
		expect(created.overrides).toEqual({ blockImages: true, tools: { deny: ['write'] }, system: 'custom prompt' });
		// …and is told where to read
		expect(created.brief).toContain(path.join(rescueDir, 'README.md'));
		expect(created.brief).toContain(path.join(rescueDir, 'transcript.md'));
		expect(created.brief).toContain(path.join(rescueDir, 'transcript.jsonl'));
		expect(created.brief).toContain('offset+limit');

		// 3. the original is gone, its children are not
		expect(manager.getBot('old-bot')).toBeNull();
	});

	it('re-parents the sub-bots onto the rescue and deletes the original only', async () => {
		const old = makeInstance('parent-bot', { title: 'orchestrator' });
		writeFileSync(old.sessionFile, sessionJsonl());
		makeInstance('child-a', { title: 'child a', parentBotId: 'parent-bot', depth: 1 });
		makeInstance('child-b', { title: 'child b', parentBotId: 'parent-bot', depth: 1 });
		makeInstance('grandchild', { title: 'grandchild', parentBotId: 'child-a', depth: 2 });
		makeInstance('unrelated', { title: 'unrelated' });

		const { newBotId } = await manager.rescueBot('parent-bot');

		expect(manager.getBot('parent-bot')).toBeNull();
		expect(manager.getBot('child-a')!.parentBotId).toBe(newBotId);
		expect(manager.getBot('child-b')!.parentBotId).toBe(newBotId);
		// Unrelated bots keep their place, and the grandchildren keep their own parent.
		expect(manager.getBot('unrelated')!.parentBotId).toBeUndefined();
		expect(manager.getBot('grandchild')!.parentBotId).toBe('child-a');
		expect(manager.children(newBotId).map((bot) => bot.id).sort()).toEqual(['child-a', 'child-b']);
	});

	it('keeps the parent of the rescued bot, so the tree keeps its shape', async () => {
		const boss = makeInstance('boss', { title: 'boss' });
		expect(boss.id).toBe('boss');
		const middle = makeInstance('middle', { title: 'middle', parentBotId: 'boss', depth: 1 });
		writeFileSync(middle.sessionFile, sessionJsonl());

		const { newBotId } = await manager.rescueBot('middle');

		const rescued = manager.getBot(newBotId)!;
		expect(rescued.parentBotId).toBe('boss');
		expect(rescued.depth).toBe(1);
	});

	it('still rescues a bot whose session file never got written', async () => {
		makeInstance('no-session', { title: 'never started' });

		const { newBotId, rescueDir } = await manager.rescueBot('no-session');

		expect(manager.getBot(newBotId)).not.toBeNull();
		expect(existsSync(path.join(rescueDir, 'transcript.md'))).toBe(true);
		expect(readFileSync(path.join(rescueDir, 'transcript.md'), 'utf8')).toContain('no messages');
		expect(readFileSync(path.join(rescueDir, 'README.md'), 'utf8')).toContain('No session file was found');
	});

	it('copies a huge session whole but renders only a bounded tail', async () => {
		const old = makeInstance('huge-bot', { title: 'huge' });
		// ~5 MB: bigger than the markdown window, so the rendering has to truncate.
		const filler = 'x'.repeat(2000);
		const lines: string[] = [];
		for (let i = 0; i < 2500; i++) {
			lines.push(
				JSON.stringify({
					type: 'message',
					timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, i % 60)).toISOString(),
					message: { role: i % 2 === 0 ? 'user' : 'assistant', content: [{ type: 'text', text: `turn ${i} ${filler}` }] },
				}),
			);
		}
		lines.push(
			JSON.stringify({
				type: 'message',
				timestamp: '2026-01-01T00:00:00.000Z',
				message: { role: 'user', content: [{ type: 'text', text: 'the newest thing, and the only one rendered' }] },
			}),
		);
		const body = `${lines.join('\n')}\n`;
		writeFileSync(old.sessionFile, body);

		const { rescueDir } = await manager.rescueBot('huge-bot');

		// The raw copy is complete; the markdown says so and is much smaller.
		expect(readFileSync(path.join(rescueDir, 'transcript.jsonl'), 'utf8').length).toBe(body.length);
		const markdown = readFileSync(path.join(rescueDir, 'transcript.md'), 'utf8');
		expect(markdown.length).toBeLessThan(body.length);
		expect(markdown).toContain('the newest thing, and the only one rendered');
		expect(markdown).toContain('Only the last');
		expect(markdown).toContain('transcript.jsonl');
	});

	it('refuses an unknown bot', async () => {
		await expect(manager.rescueBot('does-not-exist')).rejects.toThrow('bot not found');
	});
});
