import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// One isolated store for the whole file: the manager keeps a module-level store.
const root = mkdtempSync(path.join(os.tmpdir(), 'tw-resume-'));
const botsDir = path.join(root, 'bots');
process.env.TMUX_WEB_BOTS_DIR = botsDir;

const { BotManager } = await import('../src/lib/bots/manager.js');
const { getBotStore } = await import('../src/lib/bots/store.js');
const { buildUpgradeScript } = await import('../src/lib/update.js');
type BotInstance = import('../src/lib/bots/types.js').BotInstance;

let caseDir = '';

/**
 * Saved through the shared store (the manager keeps that same one in memory). The
 * template id does not exist, so a resume ends at "template disappeared" instead of
 * spawning a real pi process.
 */
function saveInstance(id: string, over: Partial<BotInstance> = {}): void {
	const now = new Date().toISOString();
	getBotStore().saveInstance({
		id,
		templateId: 'missing-template',
		title: id,
		projectPath: caseDir,
		workspacePath: caseDir,
		isolation: 'shared',
		depth: 0,
		runtimeMode: 'supervised',
		projectResources: 'ignore',
		status: 'running',
		sessionFile: path.join(botsDir, 'instances', id, 'sessions', `${id}.jsonl`),
		createdAt: now,
		updatedAt: now,
		...over,
	});
}

beforeEach(() => {
	caseDir = path.join(root, `case-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
	mkdirSync(caseDir, { recursive: true });
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

describe('updater script generation', () => {
	it('produces a script that node can parse', () => {
		// The reported bug: a template newline broke a string literal mid-line.
		const script = buildUpgradeScript('tmux-weblink@9.9.9', 'https://registry.npmmirror.com', '3.3.40', '9.9.9');
		const file = path.join(root, 'update-run-check.mjs');
		writeFileSync(file, script);
		expect(() => execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' })).not.toThrow();
		expect(script).not.toMatch(/\+\s*'\n/);
		expect(script).toContain('String.fromCharCode(10)');
		// The detached process leaves a trace as soon as it starts.
		expect(script).toContain("log('updater started");
		expect(script).toContain('--unit=tw-ui-upgrade');
	});
});

describe('resuming bots interrupted by a restart', () => {
	it('asks a mid-run bot to continue', () => {
		saveInstance('mid-run', { status: 'running' });

		const manager = new BotManager(0);
		const after = manager.getBot('mid-run');
		const events = manager.store.readEvents('mid-run', 50);

		// It was marked stale and told to carry on with the interrupted task.
		expect(events.some((event) => event.type === 'status' && event.status === 'stale')).toBe(true);
		expect(after?.pendingMessage?.text).toContain('your previous turn was interrupted');
		expect(after?.pendingMessage?.text).toContain('continue the task');
	});

	it('keeps a message that never reached pi, without adding the resume note', () => {
		const pending = { text: 'the real task', mode: 'steer' as const, at: new Date().toISOString() };
		saveInstance('with-pending', { status: 'running', pendingMessage: pending });

		const manager = new BotManager(0);
		const after = manager.getBot('with-pending');

		expect(after?.pendingMessage?.text).toBe('the real task');
		expect(after?.pendingMessage?.mode).toBe('steer');
	});

	it('leaves finished and queued bots alone', () => {
		saveInstance('done', { status: 'completed' });
		saveInstance('queued-one', { status: 'queued' });

		const manager = new BotManager(0);

		// A finished bot is untouched: still completed, no note to carry on with.
		expect(manager.getBot('done')?.status).toBe('completed');
		expect(manager.getBot('done')?.pendingMessage).toBeUndefined();
		// A queued bot is never marked stale nor given the resume note. (Its status may
		// move on to failed here because the template used by this test is missing.)
		const queuedEvents = manager.store.readEvents('queued-one', 50);
		expect(queuedEvents.some((event) => event.type === 'status' && event.status === 'stale')).toBe(false);
		expect(manager.getBot('queued-one')?.pendingMessage).toBeUndefined();
	});
});
