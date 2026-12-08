import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The manager keeps a module-level store, so one isolated root serves the whole file
// and each test gets its own sub-directory inside it.
const root = mkdtempSync(path.join(os.tmpdir(), 'tw-delete-'));
const botsDir = path.join(root, 'bots');
process.env.TMUX_WEB_BOTS_DIR = botsDir;

const { BotManager } = await import('../src/lib/bots/manager.js');
type BotInstance = import('../src/lib/bots/types.js').BotInstance;

const manager = new BotManager(0);
let caseDir = '';
let projectDir = '';
let outsideDir = '';

/** Registered directly: pump() only starts `queued` instances, so nothing spawns. */
function makeInstance(id: string, over: Partial<BotInstance> = {}): BotInstance {
	const now = new Date().toISOString();
	const base: BotInstance = {
		id,
		templateId: 'tpl-worktree',
		title: id,
		projectPath: projectDir,
		workspacePath: projectDir,
		isolation: 'worktree',
		depth: 0,
		runtimeMode: 'supervised',
		projectResources: 'ignore',
		status: 'completed',
		sessionFile: path.join(botsDir, 'instances', id, 'sessions', `${id}.jsonl`),
		createdAt: now,
		updatedAt: now,
		...over,
	};
	manager.store.saveInstance(base);
	return base;
}

beforeEach(() => {
	caseDir = path.join(root, `case-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
	projectDir = path.join(caseDir, 'project');
	outsideDir = path.join(caseDir, 'outside');
	mkdirSync(path.join(projectDir, 'src'), { recursive: true });
	mkdirSync(outsideDir, { recursive: true });
	writeFileSync(path.join(projectDir, 'src', 'main.ts'), 'console.log(1)\n');
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

describe('BotManager.deleteBot worktree safety', () => {
	it('keeps the project when a failed worktree setup left workspacePath === projectPath', () => {
		const notices: { level?: string; text?: string }[] = [];
		manager.onEvent((event) => {
			if (event.type === 'notice') notices.push(event as never);
		});
		const inst = makeInstance('degenerate', { workspacePath: projectDir });

		manager.deleteBot(inst.id);

		// The guard's whole point: the user's sources survive.
		expect(existsSync(path.join(projectDir, 'src', 'main.ts'))).toBe(true);
		expect(manager.getBot(inst.id)).toBeNull();
		expect(notices.some((n) => n.level === 'warn' && /not deleting any workspace/i.test(n.text ?? ''))).toBe(true);
	});

	it('keeps a workspace that lives outside the worktrees directory', () => {
		const inst = makeInstance('outsider', { workspacePath: outsideDir });

		manager.deleteBot(inst.id);

		expect(existsSync(outsideDir)).toBe(true);
		expect(manager.getBot(inst.id)).toBeNull();
	});

	it('does not accept a sibling directory that only shares the worktrees prefix', () => {
		const evil = path.join(botsDir, 'worktrees-evil', 'x');
		mkdirSync(evil, { recursive: true });
		const inst = makeInstance('evil', { workspacePath: evil });

		manager.deleteBot(inst.id);

		expect(existsSync(evil)).toBe(true);
		expect(manager.getBot(inst.id)).toBeNull();
	});

	it('still removes a real worktree under <store>/worktrees', () => {
		const worktree = path.join(botsDir, 'worktrees', 'legit');
		mkdirSync(worktree, { recursive: true });
		const inst = makeInstance('legit', { workspacePath: worktree });

		manager.deleteBot(inst.id);

		expect(existsSync(worktree)).toBe(false);
		expect(existsSync(path.join(projectDir, 'src', 'main.ts'))).toBe(true);
		expect(manager.getBot(inst.id)).toBeNull();
	});
});
