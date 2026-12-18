import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Accepted-by-pi is not the same as started-by-pi: a prompt handed over while the
// process is still coming up can be dropped, and nothing used to pick it up again.
// These tests drive the start watch directly with injected clocks, so nothing spawns.
const root = mkdtempSync(path.join(os.tmpdir(), 'tw-start-'));
process.env.TMUX_WEB_BOTS_DIR = path.join(root, 'bots');

const { BotManager } = await import('../src/lib/bots/manager.js');
type BotInstance = import('../src/lib/bots/types.js').BotInstance;

let seq = 0;

function makeInstance(over: Partial<BotInstance> = {}): BotInstance {
	const id = `start-${Date.now().toString(36)}-${++seq}`;
	const now = new Date().toISOString();
	return {
		id,
		templateId: 'tpl-start',
		title: id,
		projectPath: path.join(root, 'project'),
		workspacePath: path.join(root, 'project'),
		isolation: 'shared',
		depth: 0,
		runtimeMode: 'supervised',
		projectResources: 'ignore',
		// Non-terminal: a bot waiting for its run to begin.
		status: 'idle',
		sessionFile: path.join(root, 'sessions', `${id}.jsonl`),
		createdAt: now,
		updatedAt: now,
		...over,
	};
}

type Command = Record<string, unknown>;

/** Stands in for the pi process, so a resend is observable and nothing is spawned. */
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

/** Pretend the grace period has already expired for this bot. */
function expireGrace(manager: any, id: string): void {
	manager.awaitingStart.set(id, Date.now() - 60_000);
}

const notices = (manager: any, id: string): { level?: string; text?: string }[] =>
	manager.store.readEvents(id, 2000, 0).filter((event: { type?: string }) => event.type === 'notice');

describe('start watch after a delivered prompt', () => {
	let manager: any;

	beforeEach(() => {
		manager = new BotManager(0);
	});


	it('keeps the message pending and re-sends it once when pi never starts', async () => {
		const inst = makeInstance();
		manager.store.saveInstance(inst);
		const calls: Command[] = [];
		attachRuntime(manager, inst.id, calls);

		await manager.input(inst.id, 'first message');
		expect(calls).toHaveLength(1);
		// Not consumed yet: the message must still be rescuable.
		expect(manager.getBot(inst.id).pendingMessage?.text).toBe('first message');
		expect(manager.awaitingStart.has(inst.id)).toBe(true);

		expireGrace(manager, inst.id);
		manager.checkAwaitingStart();
		await wait(50);

		expect(calls).toHaveLength(2);
		expect(calls[1]).toMatchObject({ type: 'prompt', message: 'first message' });
		expect(manager.startRetried.has(inst.id)).toBe(true);
		// The clock restarts, so the second silence gets its own full window.
		expect(Date.now() - manager.awaitingStart.get(inst.id)).toBeLessThan(1000);
		expect(notices(manager, inst.id).some((n) => String(n.text).includes('sending it again'))).toBe(true);
	});

	it('treats agent_start as proof: pending is cleared and no resend follows', async () => {
		const inst = makeInstance();
		manager.store.saveInstance(inst);
		const calls: Command[] = [];
		attachRuntime(manager, inst.id, calls);

		await manager.input(inst.id, 'first message');
		manager.handleEvent(inst.id, { type: 'agent_start' });

		expect(manager.getBot(inst.id).pendingMessage).toBeUndefined();
		expect(manager.awaitingStart.has(inst.id)).toBe(false);
		expect(manager.startRetried.has(inst.id)).toBe(false);

		// Even after the window, a started run is never re-sent.
		expireGrace(manager, inst.id);
		manager.checkAwaitingStart();
		await wait(50);
		expect(calls).toHaveLength(1);
	});

	it('clears everything when the resend is followed by agent_start', async () => {
		const inst = makeInstance();
		manager.store.saveInstance(inst);
		const calls: Command[] = [];
		attachRuntime(manager, inst.id, calls);

		await manager.input(inst.id, 'hello');
		expireGrace(manager, inst.id);
		manager.checkAwaitingStart();
		await wait(50);
		expect(calls).toHaveLength(2);

		manager.handleEvent(inst.id, { type: 'agent_start' });
		expect(manager.getBot(inst.id).pendingMessage).toBeUndefined();
		expect(manager.awaitingStart.has(inst.id)).toBe(false);
		expect(manager.startRetried.has(inst.id)).toBe(false);

		// A later silence cannot produce a third attempt.
		expireGrace(manager, inst.id);
		manager.checkAwaitingStart();
		await wait(50);
		expect(calls).toHaveLength(2);
	});

	it('warns once and sets lastError when even the resend never starts', async () => {
		const inst = makeInstance();
		manager.store.saveInstance(inst);
		const calls: Command[] = [];
		attachRuntime(manager, inst.id, calls);

		await manager.input(inst.id, 'again');
		expireGrace(manager, inst.id);
		manager.checkAwaitingStart();
		await wait(50);
		expect(calls).toHaveLength(2);

		expireGrace(manager, inst.id);
		manager.checkAwaitingStart();
		await wait(50);

		// Strictly one resend, then the silence is reported.
		expect(calls).toHaveLength(2);
		const warns = notices(manager, inst.id).filter((n) => n.level === 'warn');
		expect(warns).toHaveLength(1);
		expect(String(warns[0].text)).toContain('accepted the message but never started (tried twice)');
		expect(manager.getBot(inst.id).lastError).toContain('never started (tried twice)');
		// The message is dropped: it already had its second chance, and a later start
		// must not replay it a third time.
		expect(manager.getBot(inst.id).pendingMessage).toBeUndefined();
	});

	it('says nothing and re-sends nothing once the bot has stopped', async () => {
		const inst = makeInstance({ status: 'cancelled' });
		manager.store.saveInstance(inst);
		const calls: Command[] = [];
		attachRuntime(manager, inst.id, calls);

		// A pending message from before the stop, and a stale clock.
		inst.pendingMessage = { text: 'left over', at: new Date().toISOString() };
		manager.store.saveInstance(inst);
		manager.awaitingStart.set(inst.id, Date.now() - 60_000);

		manager.checkAwaitingStart();
		await wait(50);

		expect(calls).toHaveLength(0);
		expect(manager.awaitingStart.has(inst.id)).toBe(false);
		expect(notices(manager, inst.id).filter((n) => String(n.text).includes('never started'))).toHaveLength(0);
	});

	it('does not resend when the runtime is gone', async () => {
		const inst = makeInstance();
		manager.store.saveInstance(inst);
		inst.pendingMessage = { text: 'orphan', at: new Date().toISOString() };
		manager.store.saveInstance(inst);
		expireGrace(manager, inst.id);

		manager.checkAwaitingStart();
		await wait(50);

		expect(manager.awaitingStart.has(inst.id)).toBe(false);
		// Nothing to deliver to: the pending message stays for the next real start.
		expect(manager.getBot(inst.id).pendingMessage?.text).toBe('orphan');
		expect(notices(manager, inst.id).filter((n) => n.level === 'warn')).toHaveLength(0);
	});
});

describe('a run that started is never mistaken for a missing one', () => {
	let manager: any;

	beforeEach(() => {
		manager = new BotManager(0);
	});

	it('does not re-send when agent_start arrives while the prompt is in flight', async () => {
		// The real sequence that produced "the bot accepted the message but never started":
		// pi emits agent_start while the prompt request is still returning. Arming the clock
		// only afterwards left an entry that no event could clear - except 25 seconds later,
		// when it fired and re-sent a prompt the bot was in the middle of running.
		const inst = makeInstance();
		manager.store.saveInstance(inst);
		const calls: Command[] = [];
		manager.runtimes.set(inst.id, {
			isAlive: () => true,
			request: (command: Command): Promise<Record<string, unknown>> => {
				calls.push(command);
				// agent_start lands before the request resolves.
				if (command.type === 'prompt') manager.handleEvent(inst.id, { type: 'agent_start' });
				return Promise.resolve({ success: true });
			},
		});

		await manager.input(inst.id, 'do the thing');
		expect(manager.awaitingStart.has(inst.id)).toBe(false);

		// Well past the grace period: nothing to re-send, nothing to warn about.
		expireGrace(manager, inst.id);
		manager.checkAwaitingStart();
		await wait(50);
		expect(calls).toHaveLength(1);
		expect(notices(manager, inst.id).filter((n) => n.level === 'warn')).toHaveLength(0);
	});

	it('skips the watch while the bot is streaming, running or inside a tool call', async () => {
		for (const how of ['streaming', 'status-running', 'tool-running'] as const) {
			manager = new BotManager(0);
			const inst = makeInstance();
			manager.store.saveInstance(inst);
			const calls: Command[] = [];
			attachRuntime(manager, inst.id, calls);
			await manager.input(inst.id, 'a long one');
			expect(calls).toHaveLength(1);

			// The bot is visibly working - just not through an agent_start we recorded.
			if (how === 'streaming') manager.streaming.add(inst.id);
			else if (how === 'status-running') manager.setStatus(inst.id, 'running');
			else manager.runningTools.set(inst.id, new Set(['call-1']));

			expireGrace(manager, inst.id);
			manager.checkAwaitingStart();
			await wait(50);

			expect(calls, how).toHaveLength(1);
			expect(manager.awaitingStart.has(inst.id), how).toBe(false);
			expect(notices(manager, inst.id).filter((n) => n.level === 'warn'), how).toHaveLength(0);
		}
	});

	it('still re-sends once when the bot really is idle and never started', async () => {
		const inst = makeInstance();
		manager.store.saveInstance(inst);
		const calls: Command[] = [];
		attachRuntime(manager, inst.id, calls);

		await manager.input(inst.id, 'dropped');
		expireGrace(manager, inst.id);
		manager.checkAwaitingStart();
		await wait(50);

		// The safety net is intact: one resend, then the silence is reported.
		expect(calls).toHaveLength(2);
		expireGrace(manager, inst.id);
		manager.checkAwaitingStart();
		await wait(50);
		expect(notices(manager, inst.id).filter((n) => n.level === 'warn')).toHaveLength(1);
	});
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

describe('agent_start clears the recorded failure', () => {
	let manager: any;

	beforeEach(() => {
		manager = new BotManager(0);
	});

	it('drops a stale lastError once a run really begins', async () => {
		// A "never started" warning (or a wake that failed) is history as soon as the bot
		// is running again; leaving it in place keeps the chat looking broken.
		const inst = makeInstance();
		manager.store.saveInstance({ ...inst, lastError: 'The bot accepted the message but never started (tried twice).' });
		const calls: Command[] = [];
		attachRuntime(manager, inst.id, calls);

		manager.handleEvent(inst.id, { type: 'agent_start' });

		expect(manager.getBot(inst.id).lastError).toBeUndefined();
		expect(manager.getBot(inst.id).status).toBe('running');
	});

	it('does not touch an instance that has no error', () => {
		const inst = makeInstance();
		manager.store.saveInstance(inst);
		manager.handleEvent(inst.id, { type: 'agent_start' });
		expect(manager.getBot(inst.id).lastError).toBeUndefined();
	});
});
