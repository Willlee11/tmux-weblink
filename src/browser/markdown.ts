/**
 * Markdown rendering for the bots transcript.
 *
 * `marked` only tokenizes; the tokens are turned into DOM nodes, never into an
 * HTML string. Model output therefore cannot inject markup or script — raw HTML
 * in the source is shown as the text the model wrote (T3 renders chat markdown
 * with `escapeHtml` for the same reason).
 *
 * Parsed fragments are cached by source text: the transcript re-renders on every
 * streamed frame, and re-parsing every finished message each time is the bulk of
 * the cost (see T3's `createMarkdownRenderer` cache).
 */
import { marked } from 'marked';
import { highlightCode } from './highlight.js';

/** The subset of marked's tokens this renderer walks. Kept structural so the code
 *  does not fight the (very large) upstream union types. */
type Token = {
	type: string;
	raw?: string;
	text?: string;
	tokens?: Token[];
	href?: string;
	title?: string | null;
	lang?: string;
	depth?: number;
	ordered?: boolean;
	start?: number | string;
	task?: boolean;
	checked?: boolean;
	header?: Token[];
	rows?: Token[][];
	align?: Array<'left' | 'right' | 'center' | null>;
	items?: Token[];
};

const SAFE_SCHEMES = new Set(['http:', 'https:', 'mailto:']);

/** A href we are willing to put on an anchor, or null to render the label as text. */
export function safeHref(raw: string | undefined): string | null {
	const value = (raw ?? '').trim();
	if (!value) return null;
	// Protocol-relative URLs point at another host, like absolute ones, but carry
	// no scheme for the check below.
	if (value.startsWith('//')) return null;
	if (!/^[a-z][a-z0-9+.-]*:/i.test(value)) return value;
	try {
		return SAFE_SCHEMES.has(new URL(value).protocol) ? value : null;
	} catch {
		return null;
	}
}

const isExternal = (href: string): boolean => /^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith('mailto:');

export type MarkdownRenderer = (text: string) => DocumentFragment;

/** One cache budget for the whole transcript, like T3's 500k-character cap. */
const MAX_CACHE_CHARS = 400_000;
const ENTRY_OVERHEAD_CHARS = 200;
/** Below this a whole message parses cheaply; above it the reply is chunked. */
const SPLIT_MIN_CHARS = 900;

/**
 * Cuts Markdown at blank lines that close every open block, so each piece renders
 * exactly as it would inside the whole text (the trick T3 uses while streaming:
 * the stable prefix stays cached and only the growing tail is re-parsed).
 *
 * Returns null when the text uses syntax that can span blocks, in which case the
 * caller parses the whole message instead.
 */
function splitBlocks(text: string): string[] | null {
	if (text.length < SPLIT_MIN_CHARS) return null;
	// Raw HTML, container directives, display math and footnotes bind blocks together.
	if (/^ {0,3}(?:<|:::|\$\$|\\\[|\[\^)/m.test(text)) return null;
	// Link definitions apply document-wide.
	if (/^[ \t]*\[[^\]]+\]:/m.test(text)) return null;
	const lines = text.split('\n');
	const blocks: string[] = [];
	let current: string[] = [];
	let fence: string | null = null;
	const flush = (): void => {
		const block = current.join('\n');
		if (block.trim()) blocks.push(block);
		current = [];
	};
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index];
		const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
		if (fence) {
			current.push(line);
			if (fenceMatch && line.trimStart().startsWith(fence)) fence = null;
			continue;
		}
		if (fenceMatch) {
			fence = fenceMatch[1];
			current.push(line);
			continue;
		}
		current.push(line);
		if (line.trim() !== '') continue;
		// Only split when the next non-empty line starts a fresh block: lists,
		// quotes, tables, fences and indented continuations keep a blank line inside.
		let next = index + 1;
		while (next < lines.length && lines[next].trim() === '') next++;
		if (next >= lines.length) break;
		const upcoming = lines[next];
		if (/^[ \t]/.test(upcoming)) continue;
		if (/^(?:[-*+](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)|>|\||:::|```|~~~)/.test(upcoming)) continue;
		const previous = [...current].reverse().find((candidate) => candidate.trim() !== '') ?? '';
		if (/^[ \t]*(?:\||>)/.test(previous)) continue;
		const trimmed = previous.trim();
		if (/^[-*+]$/.test(trimmed) || /^\d{1,9}[.)]$/.test(trimmed)) continue;
		flush();
	}
	flush();
	return blocks.length > 1 ? blocks : null;
}

export function createMarkdownRenderer(doc: Document): MarkdownRenderer {
	const cache = new Map<string, { fragment: DocumentFragment; chars: number }>();
	let cachedChars = 0;

	function remember(text: string, fragment: DocumentFragment): void {
		const chars = text.length + ENTRY_OVERHEAD_CHARS;
		// One huge message would otherwise evict everything else.
		if (chars > MAX_CACHE_CHARS / 4) return;
		cache.set(text, { fragment, chars });
		cachedChars += chars;
		for (const oldest of cache.keys()) {
			if (cachedChars <= MAX_CACHE_CHARS) break;
			const entry = cache.get(oldest);
			if (!entry) continue;
			cache.delete(oldest);
			cachedChars -= entry.chars;
		}
	}

	// Soft line breaks read as newlines in chat, the way the composer showed them.
	function appendText(parent: Node, text: string): void {
		const lines = text.split('\n');
		lines.forEach((line, index) => {
			if (index > 0) parent.appendChild(doc.createElement('br'));
			if (line) parent.appendChild(doc.createTextNode(line));
		});
	}

	function inline(parent: Node, token: Token): void {
		switch (token.type) {
			case 'text': {
				if (token.tokens?.length) {
					for (const child of token.tokens) inline(parent, child);
					return;
				}
				appendText(parent, token.text ?? token.raw ?? '');
				return;
			}
			case 'escape':
				parent.appendChild(doc.createTextNode(token.text ?? ''));
				return;
			case 'strong':
			case 'em':
			case 'del': {
				const node = doc.createElement(token.type === 'strong' ? 'strong' : token.type === 'em' ? 'em' : 'del');
				for (const child of token.tokens ?? []) inline(node, child);
				parent.appendChild(node);
				return;
			}
			case 'codespan': {
				const code = doc.createElement('code');
				code.textContent = token.text ?? '';
				parent.appendChild(code);
				return;
			}
			case 'br':
				parent.appendChild(doc.createElement('br'));
				return;
			case 'link': {
				const label = token.tokens ?? [];
				const href = safeHref(token.href);
				if (!href) {
					for (const child of label) inline(parent, child);
					return;
				}
				const anchor = doc.createElement('a');
				anchor.href = href;
				anchor.rel = 'noreferrer noopener';
				if (token.title) anchor.title = token.title;
				if (isExternal(href)) anchor.target = '_blank';
				for (const child of label) inline(anchor, child);
				parent.appendChild(anchor);
				return;
			}
			case 'image': {
				// Remote images are shown as links: loading them would leak the
				// reader's IP to whatever host the model named.
				const href = safeHref(token.href);
				const label = token.text?.trim() || token.href || 'image';
				if (!href) {
					parent.appendChild(doc.createTextNode(label));
					return;
				}
				const anchor = doc.createElement('a');
				anchor.href = href;
				anchor.textContent = label;
				anchor.rel = 'noreferrer noopener';
				if (isExternal(href)) anchor.target = '_blank';
				parent.appendChild(anchor);
				return;
			}
			case 'html':
				parent.appendChild(doc.createTextNode(token.raw ?? token.text ?? ''));
				return;
			default:
				if (token.tokens?.length) {
					for (const child of token.tokens) inline(parent, child);
					return;
				}
				appendText(parent, token.text ?? token.raw ?? '');
		}
	}

	function codeBlock(token: Token): HTMLElement {
		const wrap = doc.createElement('div');
		wrap.className = 'bv-code';
		const head = doc.createElement('div');
		head.className = 'bv-code-head';
		const lang = (token.lang ?? '').trim().split(/\s+/)[0] ?? '';
		const label = doc.createElement('span');
		label.className = 'bv-code-lang';
		label.textContent = lang || 'text';
		const copy = doc.createElement('button');
		copy.type = 'button';
		copy.className = 'bv-code-copy';
		copy.textContent = 'Copy';
		const source = token.text ?? '';
		copy.addEventListener('click', () => {
			// `writeText` is unavailable outside a secure context; keep the button inert
			// rather than throwing from the click handler.
			const pending = navigator.clipboard?.writeText(source);
			if (!pending) return;
			void pending.then(
				() => {
					copy.textContent = 'Copied';
					window.setTimeout(() => {
						copy.textContent = 'Copy';
					}, 1200);
				},
				() => {},
			);
		});
		head.append(label, copy);
		const pre = doc.createElement('pre');
		const code = doc.createElement('code');
		if (lang) code.className = `language-${lang}`;
		// Tokens are built as nodes, so highlighted code stays injection-proof.
		code.appendChild(highlightCode(doc, source, lang));
		pre.appendChild(code);
		wrap.append(head, pre);
		return wrap;
	}

	function table(parent: Node, token: Token): void {
		const wrap = doc.createElement('div');
		wrap.className = 'bv-table';
		const node = doc.createElement('table');
		const head = doc.createElement('thead');
		const headRow = doc.createElement('tr');
		const align = token.align ?? [];
		const cell = (tag: 'th' | 'td', source: Token, index: number): HTMLElement => {
			const node = doc.createElement(tag);
			if (align[index]) node.style.textAlign = align[index] as string;
			for (const child of source.tokens ?? []) inline(node, child);
			return node;
		};
		(token.header ?? []).forEach((source, index) => headRow.appendChild(cell('th', source, index)));
		head.appendChild(headRow);
		const body = doc.createElement('tbody');
		for (const row of token.rows ?? []) {
			const tr = doc.createElement('tr');
			row.forEach((source, index) => tr.appendChild(cell('td', source, index)));
			body.appendChild(tr);
		}
		node.append(head, body);
		wrap.appendChild(node);
		parent.appendChild(wrap);
	}

	function listItem(parent: Node, token: Token): void {
		const item = doc.createElement('li');
		if (token.task) {
			const box = doc.createElement('input');
			box.type = 'checkbox';
			box.disabled = true;
			box.checked = token.checked === true;
			item.appendChild(box);
		}
		for (const child of token.tokens ?? []) {
			// Tight lists hold inline tokens; loose ones hold paragraphs.
			if (child.type === 'text') inline(item, child);
			else if (child.type === 'paragraph') {
				for (const inlineToken of child.tokens ?? []) inline(item, inlineToken);
			} else block(item, child);
		}
		parent.appendChild(item);
	}

	function block(parent: Node, token: Token): void {
		switch (token.type) {
			case 'space':
				return;
			case 'heading': {
				const depth = Math.min(Math.max(token.depth ?? 1, 1), 6);
				const heading = doc.createElement(`h${depth}` as 'h1');
				for (const child of token.tokens ?? []) inline(heading, child);
				parent.appendChild(heading);
				return;
			}
			case 'paragraph': {
				const paragraph = doc.createElement('p');
				for (const child of token.tokens ?? []) inline(paragraph, child);
				parent.appendChild(paragraph);
				return;
			}
			case 'text':
				inline(parent, token);
				return;
			case 'code':
				parent.appendChild(codeBlock(token));
				return;
			case 'blockquote': {
				const quote = doc.createElement('blockquote');
				for (const child of token.tokens ?? []) block(quote, child);
				parent.appendChild(quote);
				return;
			}
			case 'list': {
				const items = token.items ?? token.tokens ?? [];
				if (token.ordered) {
					const list = doc.createElement('ol');
					if (typeof token.start === 'number' && token.start !== 1) list.start = token.start;
					for (const item of items) listItem(list, item);
					parent.appendChild(list);
				} else {
					const list = doc.createElement('ul');
					for (const item of items) listItem(list, item);
					parent.appendChild(list);
				}
				return;
			}
			case 'table':
				table(parent, token);
				return;
			case 'hr':
				parent.appendChild(doc.createElement('hr'));
				return;
			case 'html':
			case 'escape':
				parent.appendChild(doc.createTextNode(token.raw ?? token.text ?? ''));
				return;
			default:
				if (token.tokens?.length) {
					for (const child of token.tokens) block(parent, child);
					return;
				}
				if (token.text) parent.appendChild(doc.createTextNode(token.text));
		}
	}

	function parse(text: string): DocumentFragment {
		const fragment = doc.createDocumentFragment();
		try {
			const tokens = marked.lexer(text) as unknown as Token[];
			for (const token of tokens) block(fragment, token);
		} catch {
			// A tokenizer failure must not lose the message.
			fragment.replaceChildren(doc.createTextNode(text));
		}
		return fragment;
	}

	function renderChunk(chunk: string): DocumentFragment {
		const cached = cache.get(chunk);
		if (cached) {
			cache.delete(chunk);
			cache.set(chunk, cached);
			return cached.fragment.cloneNode(true) as DocumentFragment;
		}
		const fragment = parse(chunk);
		remember(chunk, fragment);
		return fragment.cloneNode(true) as DocumentFragment;
	}

	return (text: string): DocumentFragment => {
		const cached = cache.get(text);
		if (cached) {
			// Refresh its place in the eviction order.
			cache.delete(text);
			cache.set(text, cached);
			return cached.fragment.cloneNode(true) as DocumentFragment;
		}
		const chunks = splitBlocks(text);
		if (chunks) {
			// Streaming a long reply: every closed chunk is a cache hit, only the tail
			// is parsed again, and the whole-text entry is never stored.
			const combined = doc.createDocumentFragment();
			for (const chunk of chunks) combined.appendChild(renderChunk(chunk));
			return combined;
		}
		const fragment = parse(text);
		remember(text, fragment);
		// Appending moves children out of the fragment, so hand out a copy and
		// keep the cache intact.
		return fragment.cloneNode(true) as DocumentFragment;
	};
}
