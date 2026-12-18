import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A sub-bot that runs for a long time in silence should not leave its parent guessing:
// every 10 minutes of running the parent gets a steer to check on it, three times at
// most, and the count resets only when the child leaves `running`.
const root = mkdtempSync(path.join(os.tmpdir(), 'tw-nudge-'));
process.env.TMUX_WEB_BOTS_DIR = path.join(root, 'bots');

const { BotManager } = await import('../src/lib/bots/manager.js');
type BotInstance = import('../src/lib/bots/types.js').BotInstance;

let seq = 0;

function makeInstance(over: Partial<BotInstance> = {}): BotInstance {
	const id = `nudge-${Date.now().toString(36)}-${++seq}`;
	const now = new Date().toISOString();
	return {
		id,
		templateId: 'tpl-nudge',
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

/** Records what would be sent to the parent; nothing is spawned. */
function attachRuntime(manager: any, id: string, calls: Command[]): void {
	manager.runtimes.set(id, {
		isAlive: () => true,
		request: (command: Command): Promise<Record<string, unknown>> => {
			calls.push(command);
			return Promise.resolve({ success: true });
		},
	});
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const MINUTE = 60_000;

/** The nudges only: a completion notice goes down the same channel to the same parent. */
const nudges = (calls: Command[]): Command[] =>
	calls.filter((c) => String(c.message ?? '').includes('has been running for'));

describe('BotManager.checkChildNudges', () => {
	let manager: any;

	beforeEach(() => {
		manager = new BotManager(0);
		for (const inst of manager.store.listInstances()) manager.store.deleteInstance(inst.id);
	});

	afterAll(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it('nudges the parent after ten minutes, then twice more, then stops', async () => {
		const parent = makeInstance({ status: 'completed', title: 'boss' });
		const child = makeInstance({ title: 'long worker', parentBotId: parent.id, depth: 1 });
		manager.store.saveInstance(parent);
		manager.store.saveInstance(child);
		const calls: Command[] = [];
		attachRuntime(manager, parent.id, calls);

		const start = Date.now();
		// First sighting starts the clock - nothing is sent yet.
		manager.checkChildNudges(start);
		expect(calls).toHaveLength(0);

		// 9 minutes: still too early.
		manager.checkChildNudges(start + 9 * MINUTE);
		expect(calls).toHaveLength(0);

		// 11 minutes: first nudge.
		manager.checkChildNudges(start + 11 * MINUTE);
		await wait(40);
		expect(nudges(calls)).toHaveLength(1);
		expect(nudges(calls)[0]).toMatchObject({ type: 'prompt' });
		expect(String(nudges(calls)[0].message)).toContain('Child "long worker" has been running for 11 minutes with no report.');
		expect(String(nudges(calls)[0].message)).toContain('Check it (bot_status / bot_message)');

		// ~10 minutes later: second, then third.
		manager.checkChildNudges(start + 21 * MINUTE);
		await wait(40);
		expect(nudges(calls)).toHaveLength(2);
		manager.checkChildNudges(start + 31 * MINUTE);
		await wait(40);
		expect(nudges(calls)).toHaveLength(3);

		// Fourth window: the cap is three, the parent is left alone.
		manager.checkChildNudges(start + 41 * MINUTE);
		manager.checkChildNudges(start + 61 * MINUTE);
		await wait(40);
		expect(nudges(calls)).toHaveLength(3);
		expect(manager.childNudges.get(child.id).count).toBe(3);
	});

	it('resets the count when the child stops running', async () => {
		const parent = makeInstance({ status: 'completed' });
		const child = makeInstance({ parentBotId: parent.id, depth: 1 });
		manager.store.saveInstance(parent);
		manager.store.saveInstance(child);
		const calls: Command[] = [];
		attachRuntime(manager, parent.id, calls);

		const start = Date.now();
		manager.checkChildNudges(start);
		manager.checkChildNudges(start + 11 * MINUTE);
		await wait(40);
		expect(manager.childNudges.get(child.id).count).toBe(1);

		// The child finishes: leaving `running` clears its record. (Its completion notice
		// goes to the parent over the same channel, so only nudges are counted here.)
		manager.setStatus(child.id, 'completed');
		expect(manager.childNudges.has(child.id)).toBe(false);
		await wait(40);
		expect(nudges(calls)).toHaveLength(1);

		// A new task: the clock starts over, so the next nudge is another ten minutes out.
		manager.setStatus(child.id, 'running');
		const restart = start + 12 * MINUTE;
		manager.checkChildNudges(restart);
		manager.checkChildNudges(restart + 5 * MINUTE);
		await wait(40);
		expect(nudges(calls)).toHaveLength(1);
		manager.checkChildNudges(restart + 11 * MINUTE);
		await wait(40);
		expect(nudges(calls)).toHaveLength(2);
		// …and it is a fresh allowance of three, not an exhausted one.
		expect(manager.childNudges.get(child.id).count).toBe(1);
	});

	it('does not nudge a parent that failed, was cancelled, is stopping or is gone', async () => {
		for (const parentStatus of ['failed', 'cancelled'] as const) {
			const parent = makeInstance({ status: parentStatus });
			const child = makeInstance({ parentBotId: parent.id, depth: 1 });
			manager.store.saveInstance(parent);
			manager.store.saveInstance(child);
			const calls: Command[] = [];
			attachRuntime(manager, parent.id, calls);

			const start = Date.now();
			manager.checkChildNudges(start);
			manager.checkChildNudges(start + 11 * MINUTE);
			await wait(40);

			expect(nudges(calls), parentStatus).toHaveLength(0);
			// Nothing was sent, so nothing was used up either.
			expect(manager.childNudges.get(child.id)?.count ?? 0, parentStatus).toBe(0);
		}

		// Stopping in progress, and a deleted parent, are equally pointless to wake.
		const stoppingParent = makeInstance({ status: 'completed' });
		const stoppingChild = makeInstance({ parentBotId: stoppingParent.id, depth: 1 });
		manager.store.saveInstance(stoppingParent);
		manager.store.saveInstance(stoppingChild);
		const calls: Command[] = [];
		attachRuntime(manager, stoppingParent.id, calls);
		manager.stopping.add(stoppingParent.id);
		const start = Date.now();
		manager.checkChildNudges(start);
		manager.checkChildNudges(start + 11 * MINUTE);
		await wait(40);
		expect(calls).toHaveLength(0);

		const orphan = makeInstance({ parentBotId: 'no-such-parent', depth: 1 });
		manager.checkChildNudges(start);
		manager.checkChildNudges(start + 11 * MINUTE);
		await wait(40);
		expect(manager.childNudges.get(orphan.id)?.count ?? 0).toBe(0);
	});

	it('ignores root bots and children that are not running', async () => {
		const root1 = makeInstance({ status: 'running' });
		const parent = makeInstance({ status: 'completed' });
		const child = makeInstance({ parentBotId: parent.id, depth: 1, status: 'idle' });
		const calls: Command[] = [];
		attachRuntime(manager, parent.id, calls);
		attachRuntime(manager, root1.id, calls);

		const start = Date.now();
		manager.checkChildNudges(start);
		manager.checkChildNudges(start + 11 * MINUTE);
		await wait(40);

		expect(nudges(calls)).toHaveLength(0);
		expect(manager.childNudges.get(root1.id)).toBeUndefined();
		expect(manager.childNudges.get(child.id)).toBeUndefined();
	});

	it('steers a parent that is busy, and simply prompts one that is idle', async () => {
		const busyParent = makeInstance({ status: 'running' });
		const busyChild = makeInstance({ parentBotId: busyParent.id, depth: 1 });
		manager.store.saveInstance(busyParent);
		manager.store.saveInstance(busyChild);
		const calls: Command[] = [];
		attachRuntime(manager, busyParent.id, calls);

		const start = Date.now();
		manager.checkChildNudges(start);
		manager.checkChildNudges(start + 11 * MINUTE);
		await wait(40);

		// A busy parent gets the reminder between its tool calls instead of a second run.
		expect(nudges(calls)).toHaveLength(1);
		expect(nudges(calls)[0]).toMatchObject({ type: 'prompt', streamingBehavior: 'steer' });
	});

	it('reports a wake that fails instead of dropping it silently', async () => {
		const parent = makeInstance({ status: 'completed' });
		const child = makeInstance({ parentBotId: parent.id, depth: 1 });
		manager.store.saveInstance(parent);
		manager.store.saveInstance(child);
		// A runtime whose prompt is refused: the parent cannot be woken.
		manager.runtimes.set(parent.id, {
			isAlive: () => true,
			request: () => Promise.reject(new Error('pi is not running')),
		});

		const start = Date.now();
		manager.checkChildNudges(start);
		manager.checkChildNudges(start + 11 * MINUTE);
		await wait(200);

		const events = manager.store.readEvents(parent.id, 2000, 0) as { type?: string; level?: string; text?: string }[];
		// Same failure reporting as a completion notice: the retry then the warn on the parent.
		expect(events.some((e) => e.type === 'notice' && e.level === 'warn' && String(e.text).includes('Could not wake this bot'))).toBe(true);
	});
});
