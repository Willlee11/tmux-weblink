/**
 * The card for a tool call the model is still writing.
 *
 * pi names a tool call (`toolcall_start`), streams its arguments (`toolcall_delta`) and
 * closes them (`toolcall_end`) before the tool runs (`tool_execution_start`). Mapping
 * only the deltas left the transcript motionless for seconds while a long argument
 * object - a `bot_message` with thousands of characters - was being written, and only
 * then showed a finished card. These helpers own the card's whole lifecycle so the view
 * can be a set of small, testable rules.
 */
export type ToolCallItem = {
	kind: 'tool';
	callId: string;
	name: string;
	args?: unknown;
	output?: string;
	isError?: boolean;
	durationMs?: number;
	/** `generating` while the arguments are being written; then start / update / end. */
	phase: string;
	/** Characters of arguments streamed so far. */
	argsChars?: number;
	/** The argument stream closed but the tool has not started. */
	argsDone?: boolean;
	startedAt?: number;
};

/** Anything in the transcript list; only `kind === 'tool'` entries are touched. */
type ItemLike = { kind: string; [key: string]: unknown };

function toolItems(items: ItemLike[]): ToolCallItem[] {
	return items.filter((item) => item.kind === 'tool') as unknown as ToolCallItem[];
}

/**
 * `toolcall` frame from the hub.
 *
 * `start` puts the card on screen (once per callId - a replayed frame must not duplicate
 * it); `end` says the arguments are complete, and the tool event that follows takes the
 * same card over.
 */
export function applyToolCallFrame(
	items: ItemLike[],
	frame: { phase: string; callId: string; name?: string; at?: number },
): ToolCallItem | null {
	const existing = toolItems(items).find((item) => item.callId === frame.callId);
	if (frame.phase === 'start') {
		if (existing) return existing;
		const created: ToolCallItem = {
			kind: 'tool',
			callId: frame.callId,
			name: frame.name || 'tool',
			phase: 'generating',
			argsChars: 0,
			startedAt: typeof frame.at === 'number' && Number.isFinite(frame.at) ? frame.at : Date.now(),
		};
		(items as unknown as ToolCallItem[]).push(created);
		return created;
	}
	if (existing && existing.phase === 'generating') existing.argsDone = true;
	return existing ?? null;
}

/**
 * A `tool-args` delta: count it on the call the model is writing.
 *
 * The most recent generating card is the one being written (the model finishes one call
 * before it names the next). Returns the item it was counted on, if any.
 */
export function addToolArgsChars(items: ItemLike[], deltaLength: number): ToolCallItem | null {
	const generating = toolItems(items)
		.filter((item) => item.phase === 'generating')
		.pop();
	if (!generating) return null;
	generating.argsChars = (generating.argsChars ?? 0) + deltaLength;
	return generating;
}

/**
 * A `tool` event (tool_execution_start/update/end): take over the generating card for the
 * same callId instead of adding a second one, or create the card if there was none.
 */
export function applyToolEvent(
	items: ItemLike[],
	event: {
		phase: string;
		callId: string;
		name?: string;
		args?: unknown;
		at?: number;
	},
): ToolCallItem {
	const existing = toolItems(items).find((item) => item.callId === event.callId);
	const startedAt = typeof event.at === 'number' && Number.isFinite(event.at) ? event.at : Date.now();
	if (existing) {
		existing.phase = event.phase;
		if (event.phase === 'start') {
			existing.args = event.args;
			existing.startedAt = startedAt;
			// The argument stream is over; the tool's own clock starts now.
			delete existing.argsChars;
			delete existing.argsDone;
		}
		return existing;
	}
	const created: ToolCallItem = {
		kind: 'tool',
		callId: event.callId,
		name: event.name || 'tool',
		phase: event.phase,
		args: event.args,
		startedAt,
	};
	(items as unknown as ToolCallItem[]).push(created);
	return created;
}

/**
 * Remove cards that never became a tool run (the argument stream ended without the call
 * executing - a turn that stopped or failed mid-generation). Returns whether the list
 * changed.
 */
export function dropGeneratingTools(items: ItemLike[]): boolean {
	const list = items as unknown as ToolCallItem[];
	let dropped = false;
	for (let index = list.length - 1; index >= 0; index--) {
		const item = list[index];
		if (item && item.kind === 'tool' && item.phase === 'generating') {
			list.splice(index, 1);
			dropped = true;
		}
	}
	return dropped;
}

/** Argument characters as the counters show them: 940, 1.2k, 12.3k. */
export function shortArgsCount(chars: number): string {
	if (chars < 1000) return String(chars);
	return `${(chars / 1000).toFixed(1)}k`;
}
