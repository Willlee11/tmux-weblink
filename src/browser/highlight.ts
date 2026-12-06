/**
 * A tiny syntax highlighter for fenced code in the transcript.
 *
 * Tokens are appended as text nodes and `<span>`s, never as HTML, so code that
 * contains markup cannot escape the block. Only the languages that show up in
 * agent output are recognised; anything else stays plain.
 */
const JS_KEYWORDS = [
	'const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default',
	'break', 'continue', 'class', 'extends', 'implements', 'interface', 'type', 'enum', 'import', 'export', 'from',
	'as', 'async', 'await', 'try', 'catch', 'finally', 'throw', 'new', 'this', 'super', 'typeof', 'instanceof', 'in',
	'of', 'void', 'null', 'undefined', 'true', 'false', 'public', 'private', 'protected', 'readonly', 'static',
	'yield', 'delete', 'declare', 'namespace', 'satisfies', 'infer', 'keyof', 'is',
];
const PY_KEYWORDS = [
	'def', 'class', 'return', 'if', 'elif', 'else', 'for', 'while', 'try', 'except', 'finally', 'with', 'as',
	'import', 'from', 'pass', 'raise', 'lambda', 'yield', 'assert', 'del', 'global', 'nonlocal', 'and', 'or', 'not',
	'in', 'is', 'None', 'True', 'False', 'async', 'await', 'match', 'case',
];
const SH_KEYWORDS = [
	'if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'do', 'done', 'case', 'esac', 'function', 'return', 'export',
	'local', 'set', 'unset', 'source', 'echo', 'cd', 'exit', 'in',
];

type Family = 'js' | 'py' | 'sh' | 'json' | 'css' | 'diff' | 'plain';

const FAMILIES: Record<string, Family> = {
	js: 'js', jsx: 'js', ts: 'js', tsx: 'js', javascript: 'js', typescript: 'js', node: 'js', mjs: 'js', cjs: 'js',
	py: 'py', python: 'py', sh: 'sh', bash: 'sh', shell: 'sh', zsh: 'sh', console: 'sh',
	json: 'json', jsonc: 'json',
	css: 'css', scss: 'css',
	diff: 'diff', patch: 'diff',
};

const KEYWORDS: Record<Family, string[]> = {
	js: JS_KEYWORDS,
	py: PY_KEYWORDS,
	sh: SH_KEYWORDS,
	json: [],
	css: [],
	diff: [],
	plain: [],
};

type Rule = { cls: string; source: string };

const RULES: Record<Family, Rule[]> = {
	js: [
		{ cls: 'com', source: '\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/' },
		{ cls: 'str', source: '"(?:\\\\.|[^"\\\\])*"|\'(?:\\\\.|[^\'\\\\])*\'|`(?:\\\\.|[^`\\\\])*`' },
		{ cls: 'num', source: '\\b\\d[\\d_]*(?:\\.\\d+)?\\b' },
		{ cls: 'word', source: '\\b[A-Za-z_$][\\w$]*\\b' },
	],
	py: [
		{ cls: 'com', source: '#[^\\n]*' },
		{ cls: 'str', source: '"""[\\s\\S]*?"""|\'\'\'[\\s\\S]*?\'\'\'|"(?:\\\\.|[^"\\\\])*"|\'(?:\\\\.|[^\'\\\\])*\'' },
		{ cls: 'num', source: '\\b\\d[\\d_]*(?:\\.\\d+)?\\b' },
		{ cls: 'word', source: '\\b[A-Za-z_][\\w]*\\b' },
	],
	sh: [
		{ cls: 'com', source: '#[^\\n]*' },
		{ cls: 'str', source: '"(?:\\\\.|[^"\\\\])*"|\'[^\']*\'' },
		{ cls: 'num', source: '\\b\\d+\\b' },
		{ cls: 'word', source: '\\b[A-Za-z_][\\w-]*\\b' },
	],
	json: [
		{ cls: 'str', source: '"(?:\\\\.|[^"\\\\])*"' },
		{ cls: 'num', source: '-?\\b\\d+(?:\\.\\d+)?\\b' },
		{ cls: 'word', source: '\\b(?:true|false|null)\\b' },
	],
	css: [
		{ cls: 'com', source: '\\/\\*[\\s\\S]*?\\*\\/' },
		{ cls: 'str', source: '"(?:\\\\.|[^"\\\\])*"|\'[^\']*\'' },
		{ cls: 'num', source: '#[0-9a-fA-F]{3,8}\\b|-?\\b\\d+(?:\\.\\d+)?(?:px|em|rem|%|vh|vw|s|ms)?\\b' },
		{ cls: 'word', source: '[.#][\\w-]+|@[\\w-]+|\\b[a-z-]+(?=\\s*:)' },
	],
	diff: [],
	plain: [],
};

export function highlightCode(doc: Document, code: string, lang: string): DocumentFragment {
	const family = FAMILIES[lang.trim().toLowerCase()] ?? 'plain';
	const fragment = doc.createDocumentFragment();
	if (family === 'diff') {
		appendDiff(doc, fragment, code);
		return fragment;
	}
	const rules = RULES[family];
	if (rules.length === 0) {
		fragment.appendChild(doc.createTextNode(code));
		return fragment;
	}
	const keywords = new Set(KEYWORDS[family]);
	const names = rules.map((_, index) => `g${index}`).join('');
	const pattern = new RegExp(rules.map((rule, index) => `(?<g${index}>${rule.source})`).join('|'), 'g');
	let last = 0;
	for (const match of code.matchAll(pattern)) {
		const index = match.index ?? 0;
		if (index > last) fragment.appendChild(doc.createTextNode(code.slice(last, index)));
		last = index + match[0].length;
		const groups = (match.groups ?? {}) as Record<string, string | undefined>;
		const ruleIndex = rules.findIndex((_, rule) => groups[`g${rule}`] !== undefined);
		const text = match[0];
		if (ruleIndex < 0) {
			fragment.appendChild(doc.createTextNode(text));
			continue;
		}
		const cls = rules[ruleIndex].cls;
		let className: string | null =
			cls === 'word' ? (keywords.has(text) ? 'tok-kw' : null) : `tok-${cls}`;
		// JSON keys read better as keys than as strings.
		if (family === 'json' && cls === 'str') {
			const rest = code.slice(last).trimStart();
			if (rest.startsWith(':')) className = 'tok-key';
		}
		if (className === null) {
			fragment.appendChild(doc.createTextNode(text));
			continue;
		}
		const span = doc.createElement('span');
		span.className = className;
		span.textContent = text;
		fragment.appendChild(span);
	}
	if (last < code.length) fragment.appendChild(doc.createTextNode(code.slice(last)));
	void names;
	return fragment;
}

function appendDiff(doc: Document, fragment: DocumentFragment, code: string): void {
	const lines = code.split('\n');
	lines.forEach((line, index) => {
		const cls = line.startsWith('+') ? 'tok-add' : line.startsWith('-') ? 'tok-del' : line.startsWith('@@') ? 'tok-meta' : null;
		if (cls) {
			const span = doc.createElement('span');
			span.className = cls;
			span.textContent = line;
			fragment.appendChild(span);
		} else {
			fragment.appendChild(doc.createTextNode(line));
		}
		if (index < lines.length - 1) fragment.appendChild(doc.createTextNode('\n'));
	});
}
