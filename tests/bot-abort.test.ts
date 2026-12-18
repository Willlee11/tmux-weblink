import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// There is no separate "stop" any more: abort interrupts the current turn and leaves
// the bot alive (pi ends the turn and exits on its own), delete removes it. These tests
// pin what abort has to clean up, that cascade is opt-in, and that `text` is delivered
// as a new instruction afterwards.
const root = mkdtempSync(path.join(os.tmpdir(), 'tw-abort-'));
process.env.TMUX_WEB_BOTS_DIR = path.join(root, 'bots');

const { BotManager } = await import('../src/lib/bots/manager.js');
type BotInstance = import('../src/lib/bots/types.js').BotInstance;

let seq = 0;

function makeInstance(over: Partial<BotInstance> = {}): BotInstance {
	const id = `abort-${Date.now().toString(36)}-${++seq}`;
	const now = new Date().toISOString();
	return {
		id,
		templateId: 'tpl-abort',
		title: id,
		projectPath: path.join(root, 'project'),
		workspacePath: path.join(root, 'project'),
		isolation: 'shared',
		depth: 0,
		runtimeMode: 'supervised',
		projectResources: 'ignore',
		status: 'running',
		sessionFile: path.join(root, 'sessions', `${id}.jsonl`),
		createdAt: now,
		updatedAt: now,
		...over,
	};
}

type Command = Record<string, unknown>;

/** Stands in for the pi process: records requests, nothing is spawned. */
function attachRuntime(manager: any, id: string, calls: Command[]): void {
	manager.runtimes.set(id, {
		isAlive: () => true,
		request: (command: Command): Promise<Record<string, unknown>> => {
			calls.push(command);
			if (command.type === 'abort') return Promise.resolve({ success: true });
			return Promise.resolve({ success: true });
		},
	});
}

let manager: any;

beforeEach(() => {
	manager = new BotManager(0);
	for (const inst of manager.store.listInstances()) manager.store.deleteInstance(inst.id);
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

describe('BotManager.abort', () => {
	it('interrupts the turn and clears everything a stop used to clear', async () => {
		const inst = makeInstance({ status: 'running' });
		manager.store.saveInstance(inst);
		const calls: Command[] = [];
		attachRuntime(manager, inst.id, calls);

		// Runtime state that must not survive the abort.
		manager.streaming.add(inst.id);
		manager.awaitingStart.set(inst.id, Date.now());
		manager.startRetried.add(inst.id);
		manager.childNudges.set(inst.id, { count: 2, lastAt: Date.now() });
		manager.queues.set(inst.id, { steering: ['later'], followUp: [] });
		manager.approvals.set(
			inst.id,
			new Map([['req-1', { id: 'req-1', botId: inst.id, state: 'pending', kind: 'tool', summary: 'run rm' }]]),
		);

		const result = await manager.abort(inst.id);

		expect(result).toEqual({ ok: true });
		expect(calls.map((c) => c.type)).toEqual(['abort']);
		// The bot is interrupted, not deleted: its record and session stay.
		expect(manager.getBot(inst.id).status).toBe('cancelled');
		expect(manager.getBot(inst.id).sessionFile).toBe(inst.sessionFile);
		// Nothing left running or waiting.
		expect(manager.runtimes.has(inst.id)).toBe(false);
		expect(manager.streaming.has(inst.id)).toBe(false);
		expect(manager.awaitingStart.has(inst.id)).toBe(false);
		expect(manager.startRetried.has(inst.id)).toBe(false);
		expect(manager.childNudges.has(inst.id)).toBe(false);
		expect(manager.queues.get(inst.id)?.steering ?? []).toEqual([]);
		const approval = manager.approvals.get(inst.id)?.get('req-1');
		expect(approval.state).toBe('cancelled');
		expect(approval.reason).toContain('aborted');
	});

	it('reports ok:false with no runtime, and still cleans up', async () => {
		const inst = makeInstance({ status: 'running' });
		manager.store.saveInstance(inst);
		manager.streaming.add(inst.id);

		const result = await manager.abort(inst.id);

		expect(result).toEqual({ ok: false });
		expect(manager.getBot(inst.id).status).toBe('cancelled');
		expect(manager.streaming.has(inst.id)).toBe(false);
	});

	it('leaves the sub-bots alone unless cascade is asked for', async () => {
		const parent = makeInstance({ title: 'parent' });
		const child = makeInstance({ title: 'child', parentBotId: parent.id, depth: 1 });
		const grandchild = makeInstance({ title: 'grandchild', parentBotId: child.id, depth: 2 });
		for (const inst of [parent, child, grandchild]) manager.store.saveInstance(inst);
		const calls: Command[] = [];
		for (const inst of [parent, child, grandchild]) attachRuntime(manager, inst.id, calls);

		await manager.abort(parent.id);

		expect(manager.getBot(parent.id).status).toBe('cancelled');
		expect(manager.getBot(child.id).status).toBe('running');
		expect(manager.getBot(grandchild.id).status).toBe('running');
		expect(calls.map((c) => c.type)).toEqual(['abort']);
	});

	it('aborts the whole tree when cascade is true', async () => {
		const parent = makeInstance({ title: 'parent' });
		const child = makeInstance({ title: 'child', parentBotId: parent.id, depth: 1 });
		const grandchild = makeInstance({ title: 'grandchild', parentBotId: child.id, depth: 2 });
		const stranger = makeInstance({ title: 'stranger' });
		for (const inst of [parent, child, grandchild, stranger]) manager.store.saveInstance(inst);
		const calls: Command[] = [];
		for (const inst of [parent, child, grandchild, stranger]) attachRuntime(manager, inst.id, calls);

		await manager.abort(parent.id, { cascade: true });

		expect(manager.getBot(parent.id).status).toBe('cancelled');
		expect(manager.getBot(child.id).status).toBe('cancelled');
		expect(manager.getBot(grandchild.id).status).toBe('cancelled');
		// A different tree is untouched.
		expect(manager.getBot(stranger.id).status).toBe('running');
		expect(calls.filter((c) => c.type === 'abort')).toHaveLength(3);
	});

	it('delivers text as a fresh instruction after the abort', async () => {
		const inst = makeInstance({ status: 'running' });
		manager.store.saveInstance(inst);
		const calls: Command[] = [];
		attachRuntime(manager, inst.id, calls);
		// A new run needs a runtime: let start() hand one over straight away instead of
		// waiting for a real process (the test runner never spawns pi).
		manager.start = (target: BotInstance) => {
			manager.runtimes.set(target.id, {
				isAlive: () => true,
				request: (command: Command): Promise<Record<string, unknown>> => {
					calls.push(command);
					return Promise.resolve({ success: true });
				},
			});
		};

		const result = await manager.abort(inst.id, { text: 'now do the other thing' });

		expect(result).toEqual({ ok: true });
		// abort first, then the new prompt - never the other way round.
		expect(calls.map((c) => c.type)).toEqual(['abort', 'prompt']);
		expect(String(calls[1].message)).toBe('now do the other thing');
		// The instruction started a new run, so the bot is no longer left cancelled.
		expect(manager.getBot(inst.id).status).not.toBe('cancelled');
	});

	it('does not send an empty or blank text after aborting', async () => {
		const inst = makeInstance({ status: 'running' });
		manager.store.saveInstance(inst);
		const calls: Command[] = [];
		attachRuntime(manager, inst.id, calls);

		await manager.abort(inst.id, { text: '   ' });

		expect(calls.map((c) => c.type)).toEqual(['abort']);
		expect(manager.getBot(inst.id).status).toBe('cancelled');
	});

	it('refuses an unknown bot', async () => {
		await expect(manager.abort('does-not-exist')).rejects.toThrow('bot not found');
	});
});
