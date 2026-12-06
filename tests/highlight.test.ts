import { describe, expect, it } from 'vitest';
import { parseHTML } from 'linkedom';
import { highlightCode } from '../src/browser/highlight.js';

const { document } = parseHTML('<html><body></body></html>');
const doc = document as unknown as Document;

function html(code: string, lang: string): string {
	const host = document.createElement('div');
	host.appendChild(highlightCode(doc, code, lang));
	return host.innerHTML;
}

describe('highlightCode', () => {
	it('marks keywords, strings and numbers', () => {
		const out = html('const name = "tw";\nconst n = 42;', 'ts');
		expect(out).toContain('<span class="tok-kw">const</span>');
		expect(out).toContain('<span class="tok-str">"tw"</span>');
		expect(out).toContain('<span class="tok-num">42</span>');
	});

	it('never turns code into markup', () => {
		const out = html('const x = "<img src=x onerror=alert(1)>";', 'ts');
		expect(out).not.toContain('<img');
		expect(out).toContain('&lt;img');
	});

	it('keeps bash comments out of strings', () => {
		const out = html('echo "hi" # note', 'sh');
		expect(out).toContain('<span class="tok-com"># note</span>');
		expect(out).toContain('<span class="tok-str">"hi"</span>');
	});

	it('marks JSON keys and literals', () => {
		const out = html('{"a": 1, "b": true}', 'json');
		expect(out).toContain('<span class="tok-key">"a"</span>');
		expect(out).toContain('<span class="tok-num">1</span>');
	});

	it('colours diff lines', () => {
		const out = html('+added\n-removed\n context', 'diff');
		expect(out).toContain('<span class="tok-add">+added</span>');
		expect(out).toContain('<span class="tok-del">-removed</span>');
	});

	it('leaves unknown languages untouched', () => {
		expect(html('SELECT * FROM t;', 'sql')).toBe('SELECT * FROM t;');
	});
});
