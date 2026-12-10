import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The manager's store is module-level, so the bots root (and with it the event logs
// these tests inspect) has to be pinned before the import.
const root = mkdtempSync(path.join(os.tmpdir(), 'tw-wake-'));
process.env.TMUX_WEB_BOTS_DIR = path.join(root, 'bots');

const { BotManager } = await import('../src/lib/bots/manager.js');
type BotInstance = import('../src/lib/bots/types.js').BotInstance;

let seq = 0;

function makeInstance(over: Partial<BotInstance> = {}): BotInstance {
	const id = `wake-${Date.now().toString(36)}-${++seq}`;
	const now = new Date().toISOString();
	const inst: BotInstance = {
		id,
		templateId: 'tpl-wake',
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
	return inst;
}

type Command = Record<string, unknown>;

/**
 * Stands in for the PiRpc a bot would have. `failures` is how many requests reject
 * before the runtime starts accepting, so a test can say "always fails" (99) or "the
 * retry succeeds" (1). Nothing is spawned.
 */
function attachRuntime(manager: any, id: string, calls: Command[], failures: number, message = 'pi is not running'): void {
	manager.runtimes.set(id, {
		isAlive: () => true,
		request: (command: Command): Promise<Record<string, unknown>> => {
			calls.push(command);
			if (calls.length <= failures) return Promise.reject(new Error(message));
			return Promise.resolve({ success: true });
		},
	});
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll until `check` is true; the wake path is fire-and-forget, so timing is real. */
async function until(check: () => boolean, timeoutMs = 6000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (check()) return;
		await wait(25);
	}
	throw new Error('condition not met in time');
}

const notices = (manager: any, id: string): { level?: string; text?: string }[] =>
	manager.store
		.readEvents(id, 2000, 0)
		.filter((event: { type?: string }) => event.type === 'notice') as { level?: string; text?: string }[];

const wakeNotices = (manager: any, id: string): { level?: string; text?: string }[] =>
	notices(manager, id).filter((notice) => String(notice.text ?? '').includes('Could not wake this bot'));

describe('notifyParentOfChild', () => {
	let manager: any;

	beforeEach(() => {
		manager = new BotManager(0);
	});

	afterAll(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it('reports a failed wake and retries exactly once', async () => {
		const parent = makeInstance({ status: 'completed' });
		const child = makeInstance({ title: 'worker', parentBotId: parent.id, depth: 1 });
		manager.store.saveInstance(parent);
		manager.store.saveInstance(child);
		const calls: Command[] = [];
		// Always fails: the attempt plus the single retry, then the report.
		attachRuntime(manager, parent.id, calls, 99);

		manager.notifyParentOfChild(manager.getBot(child.id), 'completed');
		await until(() => wakeNotices(manager, parent.id).length > 0);

		expect(calls).toHaveLength(2);
		const [warn] = wakeNotices(manager, parent.id);
		expect(warn.level).toBe('warn');
		expect(warn.text).toContain('pi is not running');
		// The failure is on the instance too, so a reopened chat can show it.
		expect(manager.getBot(parent.id).lastError).toContain('Could not wake this bot for a sub-bot result');
	});

	it('says nothing when the retry succeeds, and clears the earlier failure', async () => {
		const parent = makeInstance({ status: 'completed' });
		const child = makeInstance({ title: 'worker', parentBotId: parent.id, depth: 1 });
		manager.store.saveInstance(parent);
		manager.store.saveInstance(child);
		const calls: Command[] = [];
		// The first delivery fails, the retry gets through.
		attachRuntime(manager, parent.id, calls, 1);

		manager.notifyParentOfChild(manager.getBot(child.id), 'completed');
		await until(() => calls.length >= 2);
		await wait(200);

		expect(calls).toHaveLength(2);
		expect(calls[1]).toMatchObject({ type: 'prompt' });
		expect(wakeNotices(manager, parent.id)).toHaveLength(0);
		expect(manager.getBot(parent.id).lastError).toBeUndefined();
	});

	it('stays quiet when the wake works first time', async () => {
		const parent = makeInstance({ status: 'completed' });
		const child = makeInstance({ title: 'worker', parentBotId: parent.id, depth: 1 });
		manager.store.saveInstance(parent);
		manager.store.saveInstance(child);
		const calls: Command[] = [];
		attachRuntime(manager, parent.id, calls, 0);

		manager.notifyParentOfChild(manager.getBot(child.id), 'completed');
		await until(() => calls.length >= 1);
		await wait(200);

		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({ type: 'prompt' });
		// The delivery carries the child's result, and only the normal UI notice exists.
		expect(String(calls[0].message)).toContain('worker');
		expect(wakeNotices(manager, parent.id)).toHaveLength(0);
	});

	for (const status of ['failed', 'cancelled'] as const) {
		it(`skips a parent that is already ${status}: no request, no warning`, async () => {
			const parent = makeInstance({ status });
			const child = makeInstance({ title: 'worker', parentBotId: parent.id, depth: 1 });
			manager.store.saveInstance(parent);
			manager.store.saveInstance(child);
			const calls: Command[] = [];
			attachRuntime(manager, parent.id, calls, 99);

			manager.notifyParentOfChild(manager.getBot(child.id), 'completed');
			// The skip happens before any async work, so a short wait is enough.
			await wait(150);

			expect(calls).toHaveLength(0);
			expect(wakeNotices(manager, parent.id)).toHaveLength(0);
			expect(manager.getBot(parent.id).lastError).toBeUndefined();
		});
	}

	it('gives up quietly when the parent is stopped during the retry wait', async () => {
		const parent = makeInstance({ status: 'completed' });
		const child = makeInstance({ title: 'worker', parentBotId: parent.id, depth: 1 });
		manager.store.saveInstance(parent);
		manager.store.saveInstance(child);
		const calls: Command[] = [];
		attachRuntime(manager, parent.id, calls, 99);

		manager.notifyParentOfChild(manager.getBot(child.id), 'completed');
		await until(() => calls.length >= 1);
		// The user stopped the bot in the two seconds before the retry.
		manager.stopping.add(parent.id);
		await wait(2500);

		expect(calls).toHaveLength(1);
		expect(wakeNotices(manager, parent.id)).toHaveLength(0);
	});
});
