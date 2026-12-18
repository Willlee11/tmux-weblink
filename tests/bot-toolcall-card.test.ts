import { describe, expect, it } from 'vitest';
import {
	addToolArgsChars,
	applyToolCallFrame,
	applyToolEvent,
	dropGeneratingTools,
	shortArgsCount,
	type ToolCallItem,
} from '../src/browser/tool-call-items.js';

/**
 * pi names a tool call and streams its arguments before the tool runs. The card has to
 * exist from that first frame - otherwise a bot_message with thousands of characters of
 * arguments shows nothing at all until the call is finished.
 */
type Item = { kind: string; [key: string]: unknown };
const items = (): Item[] => [];
const tools = (list: Item[]): ToolCallItem[] => list.filter((i) => i.kind === 'tool') as unknown as ToolCallItem[];

describe('tool call card lifecycle', () => {
	it('creates a generating card when the call is named', () => {
		const list = items();
		applyToolCallFrame(list, { phase: 'start', callId: 'call-1', name: 'bot_message', at: 1_000 });

		expect(tools(list)).toHaveLength(1);
		expect(tools(list)[0]).toMatchObject({
			kind: 'tool',
			callId: 'call-1',
			name: 'bot_message',
			phase: 'generating',
			argsChars: 0,
			startedAt: 1_000,
		});
	});

	it('does not duplicate the card when the start frame repeats', () => {
		const list = items();
		applyToolCallFrame(list, { phase: 'start', callId: 'call-1', name: 'bot_message' });
		applyToolCallFrame(list, { phase: 'start', callId: 'call-1', name: 'bot_message' });
		expect(tools(list)).toHaveLength(1);
	});

	it('counts argument deltas on the call being generated', () => {
		const list = items();
		applyToolCallFrame(list, { phase: 'start', callId: 'call-1', name: 'bot_message' });

		expect(addToolArgsChars(list, 700)).toBeTruthy();
		expect(addToolArgsChars(list, 500)).toBeTruthy();

		expect(tools(list)[0].argsChars).toBe(1200);
		expect(shortArgsCount(tools(list)[0].argsChars ?? 0)).toBe('1.2k');
	});

	it('marks the arguments complete on the end frame without finishing the card', () => {
		const list = items();
		applyToolCallFrame(list, { phase: 'start', callId: 'call-1', name: 'bash' });
		applyToolCallFrame(list, { phase: 'end', callId: 'call-1' });

		// Still on screen: the tool itself has not started yet.
		expect(tools(list)).toHaveLength(1);
		expect(tools(list)[0].phase).toBe('generating');
		expect(tools(list)[0].argsDone).toBe(true);
	});

	it('lets the tool event take the same card over, with real args and no count', () => {
		const list = items();
		applyToolCallFrame(list, { phase: 'start', callId: 'call-1', name: 'bot_message' });
		addToolArgsChars(list, 900);
		applyToolCallFrame(list, { phase: 'end', callId: 'call-1' });

		const tool = applyToolEvent(list, {
			phase: 'start',
			callId: 'call-1',
			name: 'bot_message',
			args: { botId: 'b1', text: 'hello' },
			at: 2_000,
		});

		expect(tools(list)).toHaveLength(1); // no second card
		expect(tool).toBe(tools(list)[0]);
		expect(tool.phase).toBe('start');
		expect(tool.args).toEqual({ botId: 'b1', text: 'hello' });
		expect(tool.argsChars).toBeUndefined();
		expect(tool.argsDone).toBeUndefined();
		// The clock is the tool's own run, not the time spent writing arguments.
		expect(tool.startedAt).toBe(2_000);
	});

	it('still creates a card for a tool event with no preceding toolcall frame', () => {
		// Older pi versions, or a transcript replayed from stored events.
		const list = items();
		const tool = applyToolEvent(list, { phase: 'start', callId: 'call-9', name: 'bash', args: { command: 'ls' } });
		expect(tools(list)).toHaveLength(1);
		expect(tool.name).toBe('bash');
		expect(tool.phase).toBe('start');
	});

	it('drops a generating card when the turn ends without the tool running', () => {
		const list = items();
		list.push({ kind: 'assistant', text: 'hi' });
		applyToolCallFrame(list, { phase: 'start', callId: 'call-1', name: 'bash' });

		expect(dropGeneratingTools(list)).toBe(true);
		expect(tools(list)).toHaveLength(0);
		// The assistant message is untouched.
		expect(list).toHaveLength(1);
		expect(list[0].kind).toBe('assistant');
	});

	it('leaves a card alone once the tool itself has started', () => {
		const list = items();
		applyToolEvent(list, { phase: 'start', callId: 'call-1', name: 'bash' });
		applyToolEvent(list, { phase: 'end', callId: 'call-1', name: 'bash' });
		expect(dropGeneratingTools(list)).toBe(false);
		expect(tools(list)).toHaveLength(1);
	});

	it('returns null when no call is generating', () => {
		const list = items();
		applyToolEvent(list, { phase: 'start', callId: 'call-1', name: 'bash' });
		expect(addToolArgsChars(list, 10)).toBeNull();
	});

	it('formats argument counts the way the counters do', () => {
		expect(shortArgsCount(940)).toBe('940');
		expect(shortArgsCount(1200)).toBe('1.2k');
		expect(shortArgsCount(12_345)).toBe('12.3k');
	});
});
