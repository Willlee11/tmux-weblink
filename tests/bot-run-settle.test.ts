import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A turn that died on an upstream error was settled as "completed" (only `aborted` was
// read at agent_settled), so the parent bot was told its worker had finished the job.
// pi reports how the assistant message ended: stopReason (stop / toolUse / length /
// error / aborted) plus, for an error, errorMessage.
const root = mkdtempSync(path.join(os.tmpdir(), 'tw-settle-'));
process.env.TMUX_WEB_BOTS_DIR = path.join(root, 'bots');

const { BotManager } = await import('../src/lib/bots/manager.js');
type BotInstance = import('../src/lib/bots/types.js').BotInstance;

let seq = 0;

function makeInstance(over: Partial<BotInstance> = {}): BotInstance {
	const id = `settle-${Date.now().toString(36)}-${++seq}`;
	const now = new Date().toISOString();
	return {
		id,
		templateId: 'tpl-settle',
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

let manager: any;

beforeEach(() => {
	manager = new BotManager(0);
	for (const inst of manager.store.listInstances()) manager.store.deleteInstance(inst.id);
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

/** What pi sends when an assistant message finishes. */
function assistantEnd(stopReason: string, errorMessage?: string): Record<string, unknown> {
	return {
		type: 'message_end',
		message: {
			role: 'assistant',
			content: [{ type: 'text', text: 'partial answer' }],
			stopReason,
			...(errorMessage ? { errorMessage } : {}),
		},
	};
}

describe('how a run settles', () => {
	it('fails the bot when the turn ended with an error', () => {
		const inst = makeInstance();
		manager.store.saveInstance(inst);

		manager.handleEvent(inst.id, assistantEnd('error', 'Upstream stream stalled for more than 100000 ms between chunks'));
		manager.handleEvent(inst.id, { type: 'agent_settled' });

		const after = manager.getBot(inst.id);
		expect(after.status).toBe('failed');
		expect(after.lastError).toBe('Upstream stream stalled for more than 100000 ms between chunks');
	});

	it('falls back to a generic message when the error has no text', () => {
		const inst = makeInstance();
		manager.store.saveInstance(inst);

		manager.handleEvent(inst.id, assistantEnd('error'));
		manager.handleEvent(inst.id, { type: 'agent_settled' });

		expect(manager.getBot(inst.id).status).toBe('failed');
		expect(manager.getBot(inst.id).lastError).toBe('the run ended with an error');
	});

	it('takes an errorMessage as an error even without the reason', () => {
		// Defensive: some provider wrappers only pass the message along.
		const inst = makeInstance();
		manager.store.saveInstance(inst);
		manager.handleEvent(inst.id, {
			type: 'message_end',
			message: { role: 'assistant', content: [], errorMessage: 'boom' },
		});
		manager.handleEvent(inst.id, { type: 'agent_settled' });
		expect(manager.getBot(inst.id).status).toBe('failed');
		expect(manager.getBot(inst.id).lastError).toBe('boom');
	});

	it('completes a normal turn', () => {
		const inst = makeInstance();
		manager.store.saveInstance(inst);

		manager.handleEvent(inst.id, assistantEnd('stop'));
		manager.handleEvent(inst.id, { type: 'agent_settled' });

		expect(manager.getBot(inst.id).status).toBe('completed');
		expect(manager.getBot(inst.id).lastError).toBeUndefined();
	});

	it('completes a tool-using turn', () => {
		const inst = makeInstance();
		manager.store.saveInstance(inst);
		manager.handleEvent(inst.id, assistantEnd('toolUse'));
		manager.handleEvent(inst.id, { type: 'agent_settled' });
		expect(manager.getBot(inst.id).status).toBe('completed');
	});

	it('cancels when the run was aborted', () => {
		const inst = makeInstance();
		manager.store.saveInstance(inst);
		manager.handleEvent(inst.id, assistantEnd('aborted', 'Request was aborted'));
		manager.handleEvent(inst.id, { type: 'agent_settled', aborted: true });
		// The abort flag wins: this is a cancellation, not a failure.
		expect(manager.getBot(inst.id).status).toBe('cancelled');
	});

	it('completes a truncated answer but says so', () => {
		const inst = makeInstance();
		manager.store.saveInstance(inst);

		manager.handleEvent(inst.id, assistantEnd('length'));
		manager.handleEvent(inst.id, { type: 'agent_settled' });

		const after = manager.getBot(inst.id);
		expect(after.status).toBe('completed');
		expect(after.lastError).toBe('The response hit the output limit and may be incomplete');
		const notices = (manager.store.readEvents(inst.id, 200, 0) as { type?: string; level?: string; text?: string }[]).filter(
			(e) => e.type === 'notice' && e.level === 'warn',
		);
		expect(notices.some((n) => String(n.text).includes('output limit'))).toBe(true);
	});

	it('does not let the previous turn decide the next one', () => {
		const inst = makeInstance();
		manager.store.saveInstance(inst);

		// Turn one fails with a big upstream error.
		manager.handleEvent(inst.id, assistantEnd('error', 'upstream stalled'));
		manager.handleEvent(inst.id, { type: 'agent_settled' });
		expect(manager.getBot(inst.id).status).toBe('failed');

		// Turn two starts and finishes cleanly: the stale error must be gone.
		manager.handleEvent(inst.id, { type: 'agent_start' });
		expect(manager.lastStopReason.has(inst.id)).toBe(false);
		expect(manager.lastStopMessage.has(inst.id)).toBe(false);
		manager.handleEvent(inst.id, assistantEnd('stop'));
		manager.handleEvent(inst.id, { type: 'agent_settled' });
		expect(manager.getBot(inst.id).status).toBe('completed');
	});

	it('tells the parent it failed, with the reason', async () => {
		const parent = makeInstance({ title: 'boss', status: 'completed' });
		const child = makeInstance({ title: 'worker', parentBotId: parent.id, depth: 1 });
		manager.store.saveInstance(parent);
		manager.store.saveInstance(child);
		// A runtime on the parent, so the wake resolves at once and its text can be checked
		// (no pi is spawned - this is a fake, like the other manager tests).
		const calls: Record<string, unknown>[] = [];
		manager.runtimes.set(parent.id, {
			isAlive: () => true,
			request: (command: Record<string, unknown>) => {
				calls.push(command);
				return Promise.resolve({ success: true });
			},
		});

		manager.handleEvent(child.id, assistantEnd('error', 'upstream stalled'));
		manager.handleEvent(child.id, { type: 'agent_settled' });

		expect(manager.getBot(child.id).status).toBe('failed');
		// The parent's log carries the failure notice with the reason…
		const events = manager.store.readEvents(parent.id, 200, 0) as { type?: string; level?: string; text?: string }[];
		const notice = events.find((e) => e.type === 'notice' && String(e.text).includes('Sub-bot failed'));
		expect(notice).toBeDefined();
		expect(String(notice?.text)).toContain('upstream stalled');
		// …and the wake prompt the parent actually receives says 失败 + the error text.
		await new Promise((resolve) => setTimeout(resolve, 60));
		const prompt = calls.find((c) => c.type === 'prompt');
		expect(prompt).toBeDefined();
		expect(String(prompt?.message)).toContain('失败');
		expect(String(prompt?.message)).toContain('upstream stalled');
	});
});
