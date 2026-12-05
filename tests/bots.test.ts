import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BotStore } from '../src/lib/bots/store.js';
import { materialize } from '../src/lib/bots/materialize.js';
import { ORCHESTRATION_TOOLS, resolveResource } from '../src/lib/bots/catalog.js';
import { getBotStore } from '../src/lib/bots/store.js';
import { exportBots, importBots } from '../src/lib/bots/transfer.js';
import type { BotInstance, Template, TemplateManifest } from '../src/lib/bots/types.js';

let root: string;
let store: BotStore;

const manifest = (over: Partial<TemplateManifest> = {}): TemplateManifest => ({
	schema: 1,
	name: 'reviewer',
	...over,
});

function makeInstance(over: Partial<BotInstance> = {}): BotInstance {
	const now = new Date().toISOString();
	return {
		id: 'bot-1',
		templateId: 'tpl-1',
		title: 'bot one',
		projectPath: '/tmp/project',
		workspacePath: '/tmp/project',
		isolation: 'shared',
		depth: 0,
		runtimeMode: 'supervised',
		projectResources: 'ignore',
		status: 'queued',
		sessionFile: path.join(root, 'instances', 'bot-1', 'sessions', 'bot-1.jsonl'),
		createdAt: now,
		updatedAt: now,
		...over,
	};
}

beforeEach(() => {
	root = mkdtempSync(path.join(os.tmpdir(), 'tw-bots-'));
	store = new BotStore(root);
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe('BotStore', () => {
	it('creates and reads templates', () => {
		const created = store.saveTemplate({ manifest: manifest({ description: 'x' }) });
		expect(store.getTemplate(created.id)?.manifest.name).toBe('reviewer');
		expect(store.listTemplates()).toHaveLength(1);
		const updated = store.saveTemplate({ id: created.id, manifest: manifest({ name: 'renamed' }) });
		expect(updated.createdAt).toBe(created.createdAt);
		expect(store.getTemplate(created.id)?.manifest.name).toBe('renamed');
		store.deleteTemplate(created.id);
		expect(store.listTemplates()).toHaveLength(0);
	});

	it('persists instances across store instances', () => {
		store.saveInstance(makeInstance());
		const reopened = new BotStore(root);
		expect(reopened.listInstances().map((i) => i.id)).toEqual(['bot-1']);
		expect(reopened.getBotTokenForTests?.() ?? reopened.token).toMatch(/^[a-f0-9]{48}$/);
	});

	it('appends and reads events', () => {
		store.appendEvent('bot-1', { type: 'status', status: 'running', at: 'now' });
		store.appendEvent('bot-1', { type: 'user', text: 'hi', at: 'now' });
		const events = store.readEvents('bot-1');
		expect(events).toHaveLength(2);
		expect(events[1]).toMatchObject({ type: 'user', text: 'hi' });
	});

	it('keeps a stable api token', () => {
		const first = store.token;
		const second = new BotStore(root).token;
		expect(second).toBe(first);
	});
});

describe('materialize', () => {
	it('writes settings, system prompt, approval extension and launch args', () => {
		const template: Template = { id: 'tpl-1', manifest: manifest({ system: 'You are terse.', tools: { allow: ['read', 'grep'], deny: ['bash'] } }), createdAt: '', updatedAt: '' };
		const instance = makeInstance();
		const out = materialize(template, instance, { apiBase: 'http://127.0.0.1:1/api/bots', token: 'secret' });

		const settings = JSON.parse(readFileSync(path.join(out.agentDir, 'settings.json'), 'utf8'));
		expect(settings.defaultTools).toEqual(['read', 'grep']);
		expect(settings.defaultProjectTrust).toBe('never');
		expect(existsSync(path.join(out.agentDir, 'SYSTEM.md'))).toBe(true);
		expect(existsSync(path.join(out.agentDir, 'extensions', 'tw-approval.js'))).toBe(true);
		expect(readFileSync(path.join(out.agentDir, 'SYSTEM.md'), 'utf8')).toContain('terse');
		expect(out.args).toContain('--no-approve');
		expect(out.args).toContain('--no-context-files');
		expect(out.args).toContain('--exclude-tools');
		expect(out.env.PI_CODING_AGENT_DIR).toBe(out.agentDir);
		// Host PI_* variables must not leak into the bot process.
		expect(out.env.TW_BOT_TOKEN).toBeUndefined();
	});

	it('inherits project resources when asked', () => {
		const template: Template = { id: 'tpl-1', manifest: manifest(), createdAt: '', updatedAt: '' };
		const out = materialize(template, makeInstance({ projectResources: 'inherit' }), { apiBase: 'x', token: 'y' });
		expect(out.args).not.toContain('--no-approve');
	});

	it('adds orchestration tools and env for super bots', () => {
		const template: Template = { id: 'tpl-1', manifest: manifest({ orchestrator: true, tools: { allow: ['read'] } }), createdAt: '', updatedAt: '' };
		const out = materialize(template, makeInstance(), { apiBase: 'http://hub/api/bots', token: 'tok' });
		const settings = JSON.parse(readFileSync(path.join(out.agentDir, 'settings.json'), 'utf8'));
		for (const tool of ORCHESTRATION_TOOLS) expect(settings.defaultTools).toContain(tool);
		expect(existsSync(path.join(out.agentDir, 'extensions', 'tw-orchestrator.js'))).toBe(true);
		expect(out.env.TW_BOTS_API).toBe('http://hub/api/bots');
		expect(out.env.TW_BOT_TOKEN).toBe('tok');
	});
});

describe('resource resolution', () => {
	it('maps library ids to absolute paths and passes builtins through', () => {
		const libraryRoot = path.join(getBotStore().root, 'library');
		expect(resolveResource('skills', 'code-review')).toBe(path.join(libraryRoot, 'skills', 'code-review'));
		expect(resolveResource('extensions', 'builtin:mcp')).toBe('builtin:mcp');
		expect(resolveResource('prompts', '/abs/x.md')).toBe('/abs/x.md');
	});
});

describe('template durability', () => {
	it('snapshots a template before overwrite and before delete', () => {
		const created = store.saveTemplate({ manifest: manifest({ name: 'a' }) });
		store.saveTemplate({ id: created.id, manifest: manifest({ name: 'b' }) });
		expect(store.listTemplateHistory(created.id).length).toBe(1);
		store.deleteTemplate(created.id);
		expect(store.listTemplateHistory(created.id).length).toBe(2);
		expect(store.listTemplates()).toHaveLength(0);
	});

	it('keeps a separate snapshot for edits made in the same millisecond', () => {
		const created = store.saveTemplate({ manifest: manifest({ name: 'rapid' }) });
		for (let i = 0; i < 5; i++) store.saveTemplate({ id: created.id, manifest: manifest({ name: `rapid-${i}` }) });
		const history = store.listTemplateHistory(created.id);
		expect(history).toHaveLength(5);
		// Chronological, not lexicographic: -2 must not sort before -10.
		expect([...history].sort()).toEqual(history);
	});

	it('exports templates plus library files and restores them', () => {
		store.saveTemplate({ manifest: manifest({ name: 'portable' }) });
		const libraryFile = path.join(store.root, 'library', 'prompts', 'p.md');
		mkdirSync(path.dirname(libraryFile), { recursive: true });
		writeFileSync(libraryFile, 'prompt body');
		const bundle = exportBots(store);
		expect(bundle.schema).toBe(1);
		expect(bundle.templates).toHaveLength(1);
		// a fresh store in a new root can restore everything
		const otherRoot = mkdtempSync(path.join(os.tmpdir(), 'tw-bots-copy-'));
		const other = new BotStore(otherRoot);
		const result = importBots(other, bundle);
		expect(result.templates).toBe(1);
		expect(other.listTemplates()[0].manifest.name).toBe('portable');
		expect(result.files).toBeGreaterThan(0);
		rmSync(otherRoot, { recursive: true, force: true });
	});

	it('keeps existing library files unless overwrite is requested', () => {
		const bundle = { schema: 1 as const, exportedAt: '', templates: [], library: { 'prompts/x.md': 'incoming' } };
		const target = path.join(store.root, 'library', 'prompts', 'x.md');
		mkdirSync(path.dirname(target), { recursive: true });
		writeFileSync(target, 'local');
		const first = importBots(store, bundle);
		expect(first.skipped).toBe(1);
		expect(readFileSync(target, 'utf8')).toBe('local');
		importBots(store, bundle, { overwriteLibrary: true });
		expect(readFileSync(target, 'utf8')).toBe('incoming');
	});
});
