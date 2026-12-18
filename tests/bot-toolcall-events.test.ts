import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// pi streams a tool call before running it: toolcall_start (id + toolName),
// toolcall_delta (arguments) then toolcall_end, all inside message_update. Only the
// deltas used to be mapped, so the UI had nothing to show until tool_execution_start.
const root = mkdtempSync(path.join(os.tmpdir(), 'tw-toolcall-'));
process.env.TMUX_WEB_BOTS_DIR = path.join(root, 'bots');

const { BotManager } = await import('../src/lib/bots/manager.js');
type BotInstance = import('../src/lib/bots/types.js').BotInstance;

let seq = 0;

function makeInstance(over: Partial<BotInstance> = {}): BotInstance {
	const id = `toolcall-${Date.now().toString(36)}-${++seq}`;
	const now = new Date().toISOString();
	return {
		id,
		templateId: 'tpl-toolcall',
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
let sent: Record<string, unknown>[] = [];

beforeEach(() => {
	manager = new BotManager(0);
	for (const inst of manager.store.listInstances()) manager.store.deleteInstance(inst.id);
	sent = [];
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

/** A fake socket, so the broadcast can be observed without a browser. */
function attachSocket(id: string): void {
	manager.sockets.set(id, new Set([{ readyState: 1, send: (payload: string) => sent.push(JSON.parse(payload)) }]));
}

const update = (assistantMessageEvent: Record<string, unknown>): Record<string, unknown> => ({
	type: 'message_update',
	assistantMessageEvent,
});

describe('tool call frames', () => {
	it('broadcasts toolcall_start with the tool name', () => {
		const inst = makeInstance();
		manager.store.saveInstance(inst);
		attachSocket(inst.id);

		manager.handleEvent(inst.id, update({ type: 'toolcall_start', contentIndex: 2, id: 'call-1', toolName: 'bot_message' }));

		const frame = sent.find((e) => e.type === 'toolcall');
		expect(frame).toMatchObject({ type: 'toolcall', phase: 'start', callId: 'call-1', name: 'bot_message', contentIndex: 2 });
	});

	it('broadcasts toolcall_end naming the same call', () => {
		const inst = makeInstance();
		manager.store.saveInstance(inst);
		attachSocket(inst.id);

		manager.handleEvent(inst.id, update({ type: 'toolcall_start', contentIndex: 0, id: 'call-1', toolName: 'bash' }));
		manager.handleEvent(
			inst.id,
			update({ type: 'toolcall_end', contentIndex: 0, toolCall: { id: 'call-1', name: 'bash', arguments: { command: 'ls' } } }),
		);

		const ends = sent.filter((e) => e.type === 'toolcall' && e.phase === 'end');
		expect(ends).toHaveLength(1);
		expect(ends[0]).toMatchObject({ callId: 'call-1', contentIndex: 0 });
	});

	it('keeps mapping argument deltas as tool-args', () => {
		const inst = makeInstance();
		manager.store.saveInstance(inst);
		attachSocket(inst.id);

		manager.handleEvent(inst.id, update({ type: 'toolcall_delta', contentIndex: 0, delta: '{"botId":' }));

		const delta = sent.find((e) => e.type === 'delta');
		expect(delta).toMatchObject({ type: 'delta', kind: 'tool-args', delta: '{"botId":', contentIndex: 0 });
	});

	it('leaves tool_execution_start as the tool event it always was', () => {
		const inst = makeInstance();
		manager.store.saveInstance(inst);
		attachSocket(inst.id);

		manager.handleEvent(inst.id, {
			type: 'tool_execution_start',
			toolCallId: 'call-1',
			toolName: 'bot_message',
			args: { botId: 'b1', text: 'hi' },
		});

		const tool = sent.find((e) => e.type === 'tool');
		expect(tool).toMatchObject({ type: 'tool', phase: 'start', callId: 'call-1', name: 'bot_message' });
		// The new frames never replace the tool events.
		expect(sent.some((e) => e.type === 'toolcall')).toBe(false);
	});

	it('ignores an update it does not know', () => {
		const inst = makeInstance();
		manager.store.saveInstance(inst);
		attachSocket(inst.id);

		manager.handleEvent(inst.id, update({ type: 'something_new', contentIndex: 0 }));
		expect(sent).toHaveLength(0);
	});
});
