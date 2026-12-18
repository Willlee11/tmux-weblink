import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import type { Catalog } from './types.js';
import { getBotStore } from './store.js';

export const BUILTIN_EXTENSIONS = ['builtin:mcp', 'builtin:codemode', 'builtin:llama.cpp', 'builtin:tool-search'];

export const BUILTIN_TOOLS = ['read', 'bash', 'powershell', 'edit', 'write', 'grep', 'find', 'ls', 'codemode', 'tool_search'];

export const ORCHESTRATION_TOOLS = [
	'bot_create',
	'bot_list',
	'bot_status',
	'bot_message',
	'bot_result',
	'bot_abort',
	'bot_delete',
	'bot_rename',
	'bot_approvals',
	'bot_approve',
];

export const READONLY_TOOLS = new Set(['read', 'grep', 'find', 'ls', 'tool_search']);

const SEED_SKILLS: { id: string; name: string; description: string; body: string }[] = [
	{
		id: 'code-review',
		name: 'code-review',
		description: 'Review a diff for correctness, regressions and missing tests before committing.',
		body: [
			'# Code review',
			'',
			'When asked to review code:',
			'1. Read the diff and the surrounding code, not just the changed lines.',
			'2. Look for correctness bugs, unhandled errors, and behaviour changes that callers rely on.',
			'3. Check for missing tests and for tests that would keep passing if the change were reverted.',
			'4. Report findings as a short list: file, problem, why it matters, suggested fix.',
			'5. Say explicitly when you found nothing.',
		].join('\n'),
	},
	{
		id: 'test-runner',
		name: 'test-runner',
		description: 'Find and run the right tests for a change, then summarise failures.',
		body: [
			'# Test runner',
			'',
			'1. Identify the test command from the project (package.json, Makefile, pytest.ini, ...).',
			'2. Prefer running the narrowest tests that cover the change first.',
			'3. On failure, quote the failing assertion and the smallest reproducer.',
			'4. Never claim tests pass without showing the command and its exit status.',
		].join('\n'),
	},
];

const SEED_PROMPTS: { id: string; name: string; body: string }[] = [
	{
		id: 'handoff',
		name: 'handoff',
		body: '# Handoff\n\nSummarise the current state so another agent can continue:\n- what is done\n- what is in progress (with file paths)\n- what is blocked, and why\n- the next concrete step\n',
	},
];

function ensureLibrary(): string {
	const root = path.join(getBotStore().root, 'library');
	const dirs = ['skills', 'extensions', 'prompts', 'mcp'];
	for (const dir of dirs) mkdirSync(path.join(root, dir), { recursive: true, mode: 0o700 });
	for (const skill of SEED_SKILLS) {
		const dir = path.join(root, 'skills', skill.id);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const file = path.join(dir, 'SKILL.md');
		if (!existsSync(file)) {
			writeFileSync(file, `---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n\n${skill.body}\n`, { mode: 0o600 });
		}
	}
	for (const prompt of SEED_PROMPTS) {
		const file = path.join(root, 'prompts', `${prompt.id}.md`);
		if (!existsSync(file)) writeFileSync(file, prompt.body, { mode: 0o600 });
	}
	const mcpFile = path.join(root, 'mcp', 'filesystem.json');
	if (!existsSync(mcpFile)) {
		writeFileSync(
			mcpFile,
			JSON.stringify(
				{
					name: 'filesystem',
					mcpServers: { filesystem: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '.'] } },
				},
				null,
				2,
			),
			{ mode: 0o600 },
		);
	}
	return root;
}

function readFrontmatter(text: string): { name?: string; description?: string } {
	const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
	if (!match) return {};
	const out: { name?: string; description?: string } = {};
	for (const line of match[1].split(/\r?\n/)) {
		const kv = /^(name|description)\s*:\s*(.+)$/.exec(line.trim());
		if (kv) out[kv[1] as 'name' | 'description'] = kv[2].replace(/^["']|["']$/g, '').trim();
	}
	return out;
}

/**
 * Name and description of a skill that lives at `skillPath` - a directory holding a
 * SKILL.md, or a single markdown file. Falls back to the file/directory name when there
 * is no front matter (or the path is a library reference that was never installed).
 */
export function describeSkill(skillPath: string): { name: string; description?: string; path: string } {
	const base = path.basename(skillPath).replace(/\.md$/, '');
	let file = skillPath;
	if (!file.endsWith('.md')) file = path.join(skillPath, 'SKILL.md');
	let meta: { name?: string; description?: string } = {};
	try {
		meta = readFrontmatter(readFileSync(file, 'utf8'));
	} catch {
		/* not on disk: the name is all we can offer */
	}
	return {
		name: meta.name || base,
		...(meta.description ? { description: meta.description } : {}),
		path: skillPath,
	};
}

function listSkills(library: string): Catalog['skills'] {
	const dir = path.join(library, 'skills');
	const out: Catalog['skills'] = [];
	if (!existsSync(dir)) return out;
	for (const entry of readdirSync(dir)) {
		const full = path.join(dir, entry);
		const skillFile = path.join(full, 'SKILL.md');
		if (existsSync(skillFile)) {
			const meta = readFrontmatter(readFileSync(skillFile, 'utf8'));
			out.push({ id: entry, name: meta.name || entry, description: meta.description || '', path: full });
			continue;
		}
		if (entry.endsWith('.md') && statSync(full).isFile()) {
			const meta = readFrontmatter(readFileSync(full, 'utf8'));
			out.push({ id: entry.replace(/\.md$/, ''), name: meta.name || entry.replace(/\.md$/, ''), description: meta.description || '', path: full });
		}
	}
	return out.sort((a, b) => a.name.localeCompare(b.name));
}

function listExtensions(library: string): Catalog['extensions'] {
	const dir = path.join(library, 'extensions');
	const out: Catalog['extensions'] = BUILTIN_EXTENSIONS.map((name) => ({
		id: name,
		name,
		kind: 'builtin' as const,
		description: 'Bundled with Pi; enable or disable per template.',
	}));
	if (!existsSync(dir)) return out;
	for (const entry of readdirSync(dir)) {
		const full = path.join(dir, entry);
		if (entry.endsWith('.js') || entry.endsWith('.ts')) {
			out.push({ id: entry, name: entry.replace(/\.(js|ts)$/, ''), kind: 'bundled', path: full });
			continue;
		}
		const index = ['index.ts', 'index.js'].map((f) => path.join(full, f)).find((f) => existsSync(f));
		if (index) out.push({ id: entry, name: entry, kind: 'bundled', path: full });
	}
	return out.sort((a, b) => a.name.localeCompare(b.name));
}

function listPrompts(library: string): Catalog['prompts'] {
	const dir = path.join(library, 'prompts');
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((f) => f.endsWith('.md'))
		.map((f) => ({ id: f.replace(/\.md$/, ''), name: f.replace(/\.md$/, ''), path: path.join(dir, f) }))
		.sort((a, b) => a.name.localeCompare(b.name));
}

function listMcp(library: string): Catalog['mcp'] {
	const dir = path.join(library, 'mcp');
	if (!existsSync(dir)) return [];
	const out: Catalog['mcp'] = [];
	for (const f of readdirSync(dir)) {
		if (!f.endsWith('.json')) continue;
		try {
			const raw = JSON.parse(readFileSync(path.join(dir, f), 'utf8')) as { name?: string; mcpServers?: Record<string, unknown> };
			out.push({ id: f.replace(/\.json$/, ''), name: raw.name || f.replace(/\.json$/, ''), servers: raw.mcpServers || {} });
		} catch {
			/* skip broken preset */
		}
	}
	return out;
}

function run(cmd: string, args: string[], timeoutMs = 8000): Promise<string | null> {
	return new Promise((resolve) => {
		execFile(cmd, args, { timeout: timeoutMs, env: process.env }, (err, stdout) => {
			resolve(err ? null : String(stdout));
		});
	});
}

export async function buildCatalog(): Promise<Catalog> {
	const library = ensureLibrary();
	const versionRaw = await run('pi', ['--version']);
	const version = versionRaw ? versionRaw.trim().split(/\s+/)[0] : null;
	let models: Catalog['models'] = [];
	const modelOut = await run('pi', ['--list-models']);
	if (modelOut) {
		for (const line of modelOut.split(/\r?\n/)) {
			const m = /^(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(yes|no)\s+(yes|no)\s*$/.exec(line.trim());
			if (m && !/pro/i.test(m[2])) models.push({ provider: m[1], model: m[2], context: m[3], thinking: m[5] === 'yes', images: m[6] === 'yes' });
		}
	}
	return {
		version,
		models,
		skills: listSkills(library),
		extensions: listExtensions(library),
		prompts: listPrompts(library),
		mcp: listMcp(library),
		tools: [
			...BUILTIN_TOOLS.map((name) => ({ name, source: 'builtin' as const })),
			...ORCHESTRATION_TOOLS.map((name) => ({ name, source: 'orchestration' as const })),
		],
	};
}

/** Resolve a template resource reference to an absolute path (library id or path). */
export function resolveResource(kind: 'skills' | 'extensions' | 'prompts', ref: string): string {
	if (ref.startsWith('/') || ref.startsWith('~')) return ref;
	if (ref.startsWith('builtin:') || ref.startsWith('-builtin:') || ref.startsWith('+builtin:')) return ref;
	const library = path.join(getBotStore().root, 'library', kind);
	return path.join(library, ref);
}
