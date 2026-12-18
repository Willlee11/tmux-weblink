import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// There is no per-project concurrency limit any more. With a cap of eight, idle / stale
// bots filled the slots and a new bot stayed queued forever, so its messages went
// nowhere; pump() now starts every queued instance.
const root = mkdtempSync(path.join(os.tmpdir(), 'tw-pump-'));
process.env.TMUX_WEB_BOTS_DIR = path.join(root, 'bots');

const { BotManager } = await import('../src/lib/bots/manager.js');
type BotInstance = import('../src/lib/bots/types.js').BotInstance;
type BotStatus = import('../src/lib/bots/types.js').BotStatus;

let seq = 0;
const projectDir = path.join(root, 'project');

function makeInstance(status: BotStatus, over: Partial<BotInstance> = {}): BotInstance {
	const id = `pump-${Date.now().toString(36)}-${++seq}`;
	const now = new Date().toISOString();
	const inst: BotInstance = {
		id,
		templateId: 'tpl-pump',
		title: id,
		projectPath: projectDir,
		workspacePath: projectDir,
		isolation: 'shared',
		depth: 0,
		runtimeMode: 'supervised',
		projectResources: 'ignore',
		status,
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
	// Each test gets a clean instance list: the store is module-level.
	for (const inst of manager.store.listInstances()) manager.store.deleteInstance(inst.id);
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

describe('BotManager.pump', () => {
	it('starts every queued bot in a project, with no slot limit', () => {
		// SPAWN_DISABLED turns start() into "mark idle", which is the proof that it ran.
		const queued = Array.from({ length: 12 }, () => makeInstance('queued'));

		manager.pump();

		for (const bot of queued) expect(manager.getBot(bot.id).status).toBe('idle');
	});

	it('keeps starting new bots while eight others are already running', () => {
		// The case the cap used to block: eight running bots in the same project, and a new
		// one still gets started (and so does a second one).
		for (let i = 0; i < 8; i++) makeInstance('running');
		const queued = [makeInstance('queued'), makeInstance('queued')];

		manager.pump();

		for (const bot of queued) expect(manager.getBot(bot.id).status).toBe('idle');
	});

	it('is not blocked by idle, stale or waiting bots', () => {
		for (let i = 0; i < 4; i++) makeInstance('idle');
		for (let i = 0; i < 2; i++) makeInstance('stale');
		makeInstance('waiting_input');
		makeInstance('waiting_approval');
		const queued = makeInstance('queued');

		manager.pump();

		expect(manager.getBot(queued.id).status).toBe('idle');
	});

	it('leaves bots that are not queued alone', () => {
		const running = makeInstance('running');
		const completed = makeInstance('completed');
		const failed = makeInstance('failed');
		const stale = makeInstance('stale');

		manager.pump();

		expect(manager.getBot(running.id).status).toBe('running');
		expect(manager.getBot(completed.id).status).toBe('completed');
		expect(manager.getBot(failed.id).status).toBe('failed');
		expect(manager.getBot(stale.id).status).toBe('stale');
	});
});
