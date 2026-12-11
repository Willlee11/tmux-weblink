import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// pi's /new writes the fresh conversation to a NEW session file. If the instance keeps
// pointing at the old one, the next restart passes --session <old file> and the "fresh"
// context comes back with the whole old conversation in it.
const root = mkdtempSync(path.join(os.tmpdir(), 'tw-newsession-'));
process.env.TMUX_WEB_BOTS_DIR = path.join(root, 'bots');

const { BotManager } = await import('../src/lib/bots/manager.js');
type BotInstance = import('../src/lib/bots/types.js').BotInstance;

let seq = 0;

function makeInstance(over: Partial<BotInstance> = {}): BotInstance {
	const id = `news-${Date.now().toString(36)}-${++seq}`;
	const now = new Date().toISOString();
	return {
		id,
		templateId: 'tpl-news',
		title: id,
		projectPath: path.join(root, 'project'),
		workspacePath: path.join(root, 'project'),
		isolation: 'shared',
		depth: 0,
		runtimeMode: 'supervised',
		projectResources: 'ignore',
		status: 'idle',
		sessionFile: path.join(root, 'sessions', `${id}.jsonl`),
		createdAt: now,
		updatedAt: now,
		...over,
	};
}

type Command = Record<string, unknown>;

/** Stands in for the pi process: answers the two requests /new needs. */
function attachRuntime(
	manager: any,
	id: string,
	calls: Command[],
	options: { cancelled?: boolean; sessionFile?: string },
): void {
	manager.runtimes.set(id, {
		isAlive: () => true,
		request: (command: Command): Promise<Record<string, unknown>> => {
			calls.push(command);
			if (command.type === 'new_session') return Promise.resolve({ success: true, data: { cancelled: options.cancelled === true } });
			if (command.type === 'get_state') {
				return Promise.resolve({ success: true, data: { sessionFile: options.sessionFile, sessionId: 'new-session-id' } });
			}
			return Promise.resolve({ success: true });
		},
	});
}

describe('BotManager.newSession', () => {
	let manager: any;

	beforeEach(() => {
		manager = new BotManager(0);
	});

	afterAll(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it('moves the instance to the new session file and empties the context figure', async () => {
		const inst = makeInstance();
		manager.store.saveInstance(inst);
		const calls: Command[] = [];
		const events: Record<string, unknown>[] = [];
		manager.onEvent((event: Record<string, unknown>) => events.push(event));
		attachRuntime(manager, inst.id, calls, { sessionFile: '/tmp/new.jsonl' });
		// A footprint from the old conversation is still cached.
		manager.contextUsage.set(inst.id, 123_456);

		const result = await manager.newSession(inst.id);

		expect(result).toEqual({ ok: true, sessionFile: '/tmp/new.jsonl' });
		expect(calls.map((c) => c.type)).toEqual(['new_session', 'get_state']);
		// The path is persisted, not just returned: a restart reads it from the instance.
		expect(manager.getBot(inst.id).sessionFile).toBe('/tmp/new.jsonl');
		expect(manager.store.getInstance(inst.id).sessionFile).toBe('/tmp/new.jsonl');
		// …and the context figure is gone from both the cache and the wire.
		expect(manager.contextUsage.has(inst.id)).toBe(false);
		const telemetry = events.filter((event) => event.type === 'telemetry');
		expect(telemetry.some((event) => event.contextUsed === 0)).toBe(true);
	});

	it('leaves everything alone when an extension cancels the new session', async () => {
		const inst = makeInstance();
		manager.store.saveInstance(inst);
		const calls: Command[] = [];
		attachRuntime(manager, inst.id, calls, { cancelled: true, sessionFile: '/tmp/never.jsonl' });

		const result = await manager.newSession(inst.id);

		expect(result).toEqual({ ok: false, cancelled: true });
		// Only the request was made: no state query, no path change.
		expect(calls.map((c) => c.type)).toEqual(['new_session']);
		expect(manager.getBot(inst.id).sessionFile).toBe(inst.sessionFile);
	});

	it('keeps the old path when the runtime cannot say where the new session went', async () => {
		const inst = makeInstance();
		manager.store.saveInstance(inst);
		const calls: Command[] = [];
		attachRuntime(manager, inst.id, calls, { sessionFile: '' });

		const result = await manager.newSession(inst.id);

		expect(result.ok).toBe(true);
		expect(result.sessionFile).toBeUndefined();
		// Guessing a path would be worse than keeping the old one: the run itself is fine.
		expect(manager.getBot(inst.id).sessionFile).toBe(inst.sessionFile);
	});

	it('refuses when the bot has no runtime', async () => {
		const inst = makeInstance();
		manager.store.saveInstance(inst);
		await expect(manager.newSession(inst.id)).rejects.toThrow('bot is not running');
	});

	it('refuses an unknown bot', async () => {
		await expect(manager.newSession('does-not-exist')).rejects.toThrow('bot not found');
	});
});
