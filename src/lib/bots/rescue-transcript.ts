/**
 * Turn a Pi session file (JSONL) into something a rescued bot can read on demand.
 *
 * A rescue does not fork the dead bot's session: the new bot gets the raw file plus a
 * readable rendering, and decides for itself how much to read. That makes the shape of
 * this output a usability question, not a fidelity one: headings per turn, one line per
 * tool call, results clipped, and no inline base64 - a single screenshot would other-
 * wise make the file impossible to grep or page through.
 */

/** How much of the session the *readable* rendering covers (the raw copy is complete). */
export const MARKDOWN_TAIL_BYTES = 4 * 1024 * 1024;

export type RescueTranscript = {
	/** The markdown rendering; empty-safe (a missing session produces an explanation). */
	markdown: string;
	/** User + assistant turns, i.e. what a reader would call "messages". */
	messageCount: number;
	firstAt?: string;
	lastAt?: string;
	/** Byte size of the raw JSONL that was copied. */
	bytes: number;
};

/** Arguments are shown, not faithfully reproduced: 200 characters each is enough. */
const ARG_LIMIT = 200;
/** Tool output can be a whole file; 500 characters still gives the gist. */
const RESULT_LIMIT = 500;
/** Thinking is scaffolding for the reader; keep a slice, not the essay. */
const THINKING_LIMIT = 1200;

function clip(text: string, limit: number): string {
	const value = text.replace(/\r\n/g, '\n').trim();
	if (value.length <= limit) return value;
	return `${value.slice(0, limit)}… [${value.length - limit} more chars]`;
}

/** Base64 length to bytes without decoding: every 4 chars carry 3 bytes. */
function base64Bytes(data: unknown): number {
	if (typeof data !== 'string') return 0;
	const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
	return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
}

type Block = Record<string, unknown>;

function blocksOf(message: Record<string, unknown>): Block[] {
	const content = message.content;
	if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
	if (!Array.isArray(content)) return [];
	return content.filter((block): block is Block => Boolean(block) && typeof block === 'object');
}

/** Text of one block, with images replaced by a marker that names their cost. */
function textOf(block: Block): string {
	const type = String(block.type ?? '');
	if (type === 'image') {
		const mime = typeof block.mimeType === 'string' ? block.mimeType : 'image';
		const bytes = base64Bytes(block.data);
		return `[image omitted: ${mime}, ${bytes} bytes]`;
	}
	if (type === 'text') return typeof block.text === 'string' ? block.text : '';
	return '';
}

function renderArgs(args: unknown): string {
	if (args === null || args === undefined) return '';
	if (typeof args !== 'object') return clip(String(args), ARG_LIMIT);
	const entries = Object.entries(args as Record<string, unknown>).map(
		([key, value]) => `${key}: ${clip(typeof value === 'string' ? value : JSON.stringify(value) ?? '', ARG_LIMIT)}`,
	);
	return entries.join(', ');
}

/**
 * Render the session as markdown.
 *
 * Metadata lines (model changes, thinking level, deltas) are dropped: the reader wants
 * what was said and done, not the bookkeeping. A `session` line contributes its
 * timestamp, so the reader can see when the work happened.
 */
export function summarizeSessionJsonl(raw: string, opts: { truncated?: boolean } = {}): RescueTranscript {
	const bytes = Buffer.byteLength(raw, 'utf8');
	const lines = raw.split('\n');
	const out: string[] = [];
	/** toolCallId -> tool name, so a result can be attributed. */
	const toolNames = new Map<string, string>();
	let messageCount = 0;
	let skipped = 0;
	let firstAt: string | undefined;
	let lastAt: string | undefined;

	for (const line of lines) {
		if (!line.trim()) continue;
		let entry: Record<string, unknown>;
		try {
			entry = JSON.parse(line) as Record<string, unknown>;
		} catch {
			skipped += 1;
			continue;
		}
		const at = typeof entry.timestamp === 'string' ? entry.timestamp : undefined;
		if (at) {
			firstAt ??= at;
			lastAt = at;
		}
		const type = String(entry.type ?? '');
		if (type !== 'message') continue;
		const message = entry.message;
		if (!message || typeof message !== 'object') continue;
		const record = message as Record<string, unknown>;
		const role = String(record.role ?? '');
		const blocks = blocksOf(record);

		if (role === 'user' || role === 'assistant') {
			messageCount += 1;
			const parts: string[] = [`## ${role}`];
			const text = blocks
				.filter((block) => String(block.type ?? '') === 'text')
				.map(textOf)
				.join('\n\n')
				.trim();
			const thinking = blocks
				.filter((block) => String(block.type ?? '') === 'thinking')
				.map((block) => String(block.thinking ?? ''))
				.join('\n\n')
				.trim();
			const images = blocks.filter((block) => String(block.type ?? '') === 'image').map(textOf);
			if (thinking) parts.push(`> ${clip(thinking, THINKING_LIMIT).split('\n').join('\n> ')}`);
			if (text) parts.push(text);
			for (const image of images) parts.push(image);
			for (const block of blocks) {
				if (String(block.type ?? '') !== 'toolCall') continue;
				const id = typeof block.id === 'string' ? block.id : '';
				const name = typeof block.name === 'string' ? block.name : 'tool';
				if (id) toolNames.set(id, name);
				const args = renderArgs(block.arguments);
				parts.push(`- **tool** ${name}${args ? ` (${args})` : ''}`);
			}
			out.push(parts.join('\n\n'));
			continue;
		}

		if (role === 'toolResult') {
			const name = toolNames.get(String(record.toolCallId ?? '')) ?? String(record.toolName ?? 'tool');
			const text = blocks.map(textOf).filter(Boolean).join('\n');
			out.push(`  - **result** ${name}: ${clip(text, RESULT_LIMIT) || '(empty)'}`);
			continue;
		}
		// `system` is the bot's own instructions: long, unchanged, and never the answer.
	}

	const body =
		out.length > 0
			? out.join('\n\n')
			: 'This session file contained no messages (the bot died before it said anything, or the file is empty).';
	const notices: string[] = [];
	if (opts.truncated) {
		notices.push(
			`_Only the last ${formatBytes(MARKDOWN_TAIL_BYTES)} of this session is rendered here. The full conversation is in transcript.jsonl — grep it for anything older._`,
		);
	}
	if (skipped > 0) notices.push(`_${skipped} unreadable line(s) were skipped._`);
	const footer = notices.length > 0 ? `\n\n---\n\n${notices.join('\n\n')}\n` : '\n';
	return { markdown: `${body}${footer}`, messageCount, firstAt, lastAt, bytes };
}

/** Human-readable size for the README, so a reader knows before opening anything. */
export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${Math.round((bytes / 1024) * 10) / 10} KB`;
	return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
}
