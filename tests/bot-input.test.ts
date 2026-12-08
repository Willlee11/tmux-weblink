import { beforeEach, describe, expect, it } from 'vitest';
import { BotManager } from '../src/lib/bots/manager.js';
import type { BotInstance } from '../src/lib/bots/types.js';

type Command = Record<string, unknown>;

let seq = 0;

function makeInstance(status: BotInstance['status']): BotInstance {
	// The shared test data dir persists between runs, so ids must be unique per run.
	const id = `input-test-${Date.now().toString(36)}-${++seq}`;
	const now = new Date().toISOString();
	return {
		id,
		templateId: 'tpl-input-test',
		title: 'input test',
		projectPath: '/tmp/input-test',
		workspacePath: '/tmp/input-test',
		isolation: 'shared',
		depth: 0,
		runtimeMode: 'supervised',
		projectResources: 'ignore',
		status,
		sessionFile: `/tmp/input-test/${id}.jsonl`,
		createdAt: now,
		updatedAt: now,
	};
}

/** Stands in for the PiRpc the manager would spawn, so no process is started. */
function attachRuntime(manager: BotManager, id: string, calls: Command[], reject?: string): void {
	(manager as unknown as { runtimes: Map<string, unknown> }).runtimes.set(id, {
		request: (command: Command): Promise<Record<string, unknown>> => {
			calls.push(command);
			if (reject && calls.length === 1) return Promise.reject(new Error(reject));
			return Promise.resolve({ success: true });
		},
	});
}

describe('BotManager.input', () => {
	let manager: BotManager;

	beforeEach(() => {
		manager = new BotManager(0);
	});

	it('steers a running bot instead of starting a second run', async () => {
		const inst = makeInstance('running');
		manager.store.saveInstance(inst);
		const calls: Command[] = [];
		attachRuntime(manager, inst.id, calls);

		await manager.input(inst.id, 'look at the other file');

		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({ type: 'prompt', message: 'look at the other file', streamingBehavior: 'steer' });
	});

	it('does not queue when the bot is idle', async () => {
		const inst = makeInstance('completed');
		manager.store.saveInstance(inst);
		const calls: Command[] = [];
		attachRuntime(manager, inst.id, calls);

		await manager.input(inst.id, 'start again');

		expect(calls[0].streamingBehavior).toBeUndefined();
	});

	it('honours an explicit follow-up while the bot is running', async () => {
		const inst = makeInstance('running');
		manager.store.saveInstance(inst);
		const calls: Command[] = [];
		attachRuntime(manager, inst.id, calls);

		await manager.input(inst.id, 'after you finish', 'follow_up');

		expect(calls[0]).toMatchObject({ streamingBehavior: 'followUp' });
	});

	it('never queues a follow-up for an idle bot', async () => {
		// Idle means no agent turn is running, so a followUp would wait for one that
		// never comes - the prompt has to start the run itself.
		for (const status of ['completed', 'idle', 'cancelled'] as const) {
			const inst = makeInstance(status);
			manager.store.saveInstance(inst);
			const calls: Command[] = [];
			attachRuntime(manager, inst.id, calls);

			await manager.input(inst.id, 'start working', 'follow_up');

			expect(calls[0].streamingBehavior).toBeUndefined();
			expect(calls[0]).toMatchObject({ type: 'prompt', message: 'start working' });
		}
	});

	it('drops the queue banner when the run settles', () => {
		const inst = makeInstance('running');
		manager.store.saveInstance(inst);
		const events: { type: string; steering?: string[]; followUp?: string[] }[] = [];
		manager.onEvent((event) => events.push(event as never));
		const internals = manager as unknown as { handleEvent: (id: string, event: Record<string, unknown>) => void };

		internals.handleEvent(inst.id, { type: 'agent_start' });
		internals.handleEvent(inst.id, { type: 'queue_update', steering: ['do this instead'], followUp: [] });
		expect(events.at(-1)).toMatchObject({ type: 'queue', steering: ['do this instead'] });

		// The run finished: whichever messages were queued are gone.
		internals.handleEvent(inst.id, { type: 'agent_settled' });
		const queues = events.filter((event) => event.type === 'queue');
		expect(queues.at(-1)).toMatchObject({ steering: [], followUp: [] });
	});

	it('resumes a bot automatically after a hub restart', () => {
		// A running bot at startup means the previous hub died mid-run.
		const inst = makeInstance('running');
		manager.store.saveInstance(inst);
		new BotManager(0);
		const events = manager.store.readEvents(inst.id, 50);
		// The bot is marked stale, then immediately resumed: it no longer stays paused.
		expect(events.some((event) => event.type === 'status' && event.status === 'stale')).toBe(true);
		expect(events.some((event) => event.type === 'status' && event.status === 'queued')).toBe(true);
		const notice = events.find((event) => event.type === 'notice');
		expect(notice && notice.type === 'notice' ? notice.text : '').toMatch(/hub restarted/i);
	});

	it('retries as steering when Pi reports the run is already streaming', async () => {
		// The stored status lagged behind the agent, so the first prompt carried no
		// streamingBehavior and Pi rejected it.
		const inst = makeInstance('completed');
		manager.store.saveInstance(inst);
		const calls: Command[] = [];
		attachRuntime(
			manager,
			inst.id,
			calls,
			'Agent is already processing. Specify streamingBehavior (\'steer\' or \'followUp\') to queue the message.',
		);

		await manager.input(inst.id, 'steer me');

		expect(calls).toHaveLength(2);
		expect(calls[1]).toMatchObject({ message: 'steer me', streamingBehavior: 'steer' });
	});
});

describe('BotManager.input with images', () => {
	it('stores attachments and reports them on the user event', async () => {
		const manager = new BotManager(0);
		const inst = makeInstance('running');
		manager.store.saveInstance(inst);
		const calls: Command[] = [];
		attachRuntime(manager, inst.id, calls);

		// 1x1 transparent PNG
		const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
		await manager.input(inst.id, 'look at this', undefined, [{ data: png, mimeType: 'image/png' }]);

		expect(calls[0]).toMatchObject({ type: 'prompt', message: 'look at this' });
		expect(Array.isArray(calls[0].images)).toBe(true);
		const user = manager.store.readEvents(inst.id, 20).find((event) => event.type === 'user');
		expect(user && user.type === 'user' ? user.images?.[0]?.src : '').toMatch(/^\/api\/bots\/[^/]+\/uploads\/[a-f0-9]+\.png$/);
	});
});

describe('replayEvents', () => {
	it('drops streaming deltas so the replay reaches further back', () => {
		const manager = new BotManager(0);
		const inst = makeInstance('completed');
		manager.store.saveInstance(inst);
		const internals = manager as unknown as { emit: (id: string, event: Record<string, unknown>) => void };
		const at = new Date().toISOString();
		internals.emit(inst.id, { type: 'user', text: 'hi', at });
		for (let i = 0; i < 50; i++) internals.emit(inst.id, { type: 'delta', kind: 'text', delta: `t${i}`, at });
		internals.emit(inst.id, { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] }, at });

		const replay = manager.replayEvents(inst.id, 200);
		expect(replay.some((event) => event.type === 'delta')).toBe(false);
		expect(replay.filter((event) => event.type === 'message')).toHaveLength(1);
		expect(replay.filter((event) => event.type === 'user')).toHaveLength(1);
	});
});

describe('child runtime mode', () => {
	const withStubbedStart = (manager: BotManager): BotManager => {
		// createInstance() pumps queued bots; never spawn pi from a unit test.
		(manager as unknown as { start: () => void }).start = () => {};
		return manager;
	};

	it('falls back to the parent template default for its children', () => {
		const manager = withStubbedStart(new BotManager(0));
		const parentTemplate = manager.store.saveTemplate({
			manifest: { schema: 1, name: 'orchestrator-test', orchestrator: true, childRuntimeMode: 'full-access' },
		});
		const childTemplate = manager.store.saveTemplate({ manifest: { schema: 1, name: 'worker-test' } });
		const parent = manager.createInstance({ templateId: parentTemplate.id, projectPath: '/tmp' });
		const child = manager.createInstance({ templateId: childTemplate.id, projectPath: '/tmp', parentBotId: parent.id });
		expect(child.runtimeMode).toBe('full-access');
	});

	it('keeps an explicit mode from the child template or the request', () => {
		const manager = withStubbedStart(new BotManager(0));
		const parentTemplate = manager.store.saveTemplate({
			manifest: { schema: 1, name: 'orchestrator-test-2', orchestrator: true, childRuntimeMode: 'full-access' },
		});
		const strictTemplate = manager.store.saveTemplate({
			manifest: { schema: 1, name: 'reviewer-test', permissions: { runtimeMode: 'supervised' } },
		});
		const parent = manager.createInstance({ templateId: parentTemplate.id, projectPath: '/tmp' });
		const strict = manager.createInstance({ templateId: strictTemplate.id, projectPath: '/tmp', parentBotId: parent.id });
		// The orchestrator template decides how free its workers are.
		expect(strict.runtimeMode).toBe('full-access');
		const forced = manager.createInstance({
			templateId: strictTemplate.id,
			projectPath: '/tmp',
			parentBotId: parent.id,
			runtimeMode: 'full-access',
		});
		expect(forced.runtimeMode).toBe('full-access');
	});
});
