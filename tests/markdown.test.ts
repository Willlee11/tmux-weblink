import { describe, expect, it } from 'vitest';
import { parseHTML } from 'linkedom';
import { createMarkdownRenderer, safeHref } from '../src/browser/markdown.js';

const { document } = parseHTML('<html><body></body></html>');
const render = createMarkdownRenderer(document as unknown as Document);

function html(text: string): string {
	const host = document.createElement('div');
	host.appendChild(render(text));
	return host.innerHTML;
}

describe('safeHref', () => {
	it('keeps http, https, mailto and relative links', () => {
		expect(safeHref('https://example.com/a')).toBe('https://example.com/a');
		expect(safeHref('http://example.com')).toBe('http://example.com');
		expect(safeHref('mailto:a@b.c')).toBe('mailto:a@b.c');
		expect(safeHref('/docs/x')).toBe('/docs/x');
		expect(safeHref('#section')).toBe('#section');
		expect(safeHref('src/app.ts')).toBe('src/app.ts');
	});

	it('drops script-capable and host-switching links', () => {
		expect(safeHref('javascript:alert(1)')).toBeNull();
		expect(safeHref('data:text/html,<script>')).toBeNull();
		expect(safeHref('vbscript:msgbox')).toBeNull();
		expect(safeHref('//evil.example/x')).toBeNull();
		expect(safeHref('   ')).toBeNull();
	});
});

describe('renderMarkdown', () => {
	it('renders emphasis, inline code and paragraphs', () => {
		const out = html('**bold** and *italic* with `code`\n\nsecond');
		expect(out).toContain('<strong>bold</strong>');
		expect(out).toContain('<em>italic</em>');
		expect(out).toContain('<code>code</code>');
		expect(out.match(/<p>/g)).toHaveLength(2);
	});

	it('turns soft line breaks into <br>', () => {
		expect(html('a\nb')).toContain('a<br>b');
	});

	it('opens external links in a new tab, without a credential leak', () => {
		const out = html('[docs](https://example.com/x)');
		expect(out).toContain('href="https://example.com/x"');
		expect(out).toContain('target="_blank"');
		expect(out).toContain('rel="noreferrer noopener"');
	});

	it('renders a javascript: link as its label, with no anchor', () => {
		const out = html('[click](javascript:alert(1))');
		expect(out).not.toContain('<a');
		expect(out).toContain('click');
	});

	it('never injects raw HTML from the model', () => {
		const out = html('<img src=x onerror="alert(1)"> and <b>bold</b>');
		expect(out).not.toContain('<img');
		expect(out).not.toContain('<b>');
		expect(out).toContain('&lt;img');
	});

	it('renders fenced code with its language, unexecuted', () => {
		const out = html('```ts\nconst x = "<img src=x>";\n```');
		expect(out).toContain('class="bv-code"');
		expect(out).toContain('language-ts');
		expect(out).toContain('ts');
		expect(out).not.toContain('<img');
		expect(out).toContain('&lt;img');
	});

	it('renders tables with header cells', () => {
		const out = html('| a | b |\n|---|---|\n| 1 | 2 |');
		expect(out).toContain('<table>');
		expect(out).toContain('<th>a</th>');
		expect(out).toContain('<td>2</td>');
	});

	it('renders nested lists', () => {
		const out = html('- one\n  - two\n- three');
		expect(out).toContain('<ul>');
		expect(out).toContain('<li>one<ul><li>two</li></ul></li>');
	});

	it('renders an unterminated fence as a code block while streaming', () => {
		const out = html('text\n\n```sh\npnpm test');
		expect(out).toContain('language-sh');
		expect(out).toContain('pnpm test');
	});

	it('keeps a single message intact when it has no markdown', () => {
		expect(html('just a line')).toBe('<p>just a line</p>');
	});

	it('renders a long reply in chunks without splitting lists or code', () => {
		const filler = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(20);
		const text = [
			filler,
			'',
			'- first item',
			'- second item',
			'',
			'Closing paragraph.',
			'',
			'```ts',
			'const x = 1;',
			'```',
		].join('\n');
		const out = html(text);
		expect(out.match(/<ul>/g)).toHaveLength(1);
		expect(out).toContain('<li>first item</li>');
		expect(out).toContain('<li>second item</li>');
		expect(out).toContain('<p>Closing paragraph.</p>');
		expect(out).toContain('language-ts');
	});

	it('hands out independent copies of a cached message', () => {
		const first = render('**same**');
		const host = document.createElement('div');
		host.appendChild(first);
		host.firstChild?.appendChild(document.createTextNode('mutated'));
		const second = render('**same**');
		const secondHost = document.createElement('div');
		secondHost.appendChild(second);
		expect(secondHost.innerHTML).toBe('<p><strong>same</strong></p>');
	});
});
