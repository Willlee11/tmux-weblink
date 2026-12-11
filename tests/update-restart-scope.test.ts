import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildUpgradeScript, compareVersions, installTargetFor } from '../src/lib/update.js';

/**
 * A wrong systemd bus made the hub install the new version and then never restart,
 * leaving the updater stuck at "restarting" forever. These assertions pin the bus
 * into the generated script: nothing here is executed, only inspected.
 */
const scriptFor = (scope: 'user' | 'system'): string =>
	buildUpgradeScript('tmux-weblink@latest', null, '3.4.1', '3.4.2', scope);

const argsLine = (script: string, name: 'timedArgs' | 'restartArgs'): string[] => {
	const match = new RegExp(`const ${name} = (.+);`).exec(script);
	expect(match, `${name} missing from the generated script`).not.toBeNull();
	return JSON.parse(match![1]) as string[];
};

describe('generated upgrade script', () => {
	it('targets the user bus when the unit lives there', () => {
		const script = scriptFor('user');
		const timed = argsLine(script, 'timedArgs');
		expect(timed.slice(0, 2)).toEqual(['--user', '--collect']);
		// systemd-run runs systemctl itself: that inner call needs --user too.
		expect(timed).toContain('--user');
		expect(timed.filter((arg) => arg === '--user')).toHaveLength(2);
		expect(timed).toContain('systemctl');
		expect(timed.slice(-3)).toEqual(['--user', 'restart', 'tmux-weblink']);
		// The fallback must stay on the same bus.
		expect(argsLine(script, 'restartArgs')).toEqual(['--user', 'restart', 'tmux-weblink']);
	});

	it('targets the system bus when the unit lives there', () => {
		const script = scriptFor('system');
		const timed = argsLine(script, 'timedArgs');
		expect(timed).not.toContain('--user');
		expect(timed).toContain('--collect');
		expect(timed.slice(-3)).toEqual(['systemctl', 'restart', 'tmux-weblink']);
		expect(argsLine(script, 'restartArgs')).toEqual(['restart', 'tmux-weblink']);
	});

	it('collects the timer unit so a second upgrade is not blocked', () => {
		expect(scriptFor('user')).toContain('--collect');
		expect(scriptFor('system')).toContain('--collect');
	});

	it('turns a non-zero systemd-run into a failed phase', () => {
		const script = scriptFor('user');
		// Exit codes are the only signal (stdio is ignored), so both the timer and the
		// direct fallback have to report them.
		expect(script).toContain("timed.on('close', (code) => {");
		expect(script).toContain('restart failed with code');
		expect(script).toMatch(/phase: 'failed'/);
	});

	it('keeps the moment the restart was scheduled', () => {
		// The stale check measures from here, not from the start of the install.
		expect(scriptFor('system')).toContain('restartingAt');
	});

	it('parses as JavaScript in both scopes', () => {
		const dir = mkdtempSync(path.join(tmpdir(), 'tw-update-script-'));
		try {
			for (const scope of ['user', 'system'] as const) {
				const file = path.join(dir, `${scope}.mjs`);
				writeFileSync(file, scriptFor(scope));
				// `node --check` only parses: nothing is spawned, no upgrade runs.
				expect(() => execFileSync(process.execPath, ['--check', file], { stdio: 'pipe', timeout: 10_000 })).not.toThrow();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

/**
 * Detection and installation have to agree on the registry. A machine whose .npmrc
 * points at a company mirror would otherwise be told by registry.npmjs.org that a new
 * version exists and then install pkg@latest from the mirror, which may not have it.
 */
describe('installTargetFor', () => {
	it('pins the public registry when the public registry answered', () => {
		expect(installTargetFor('npm', '3.4.14')).toEqual({ spec: 'tmux-weblink@latest', registry: 'https://registry.npmjs.org' });
		// The npm CLI fallback asked the same registry, so it installs from it too.
		expect(installTargetFor('npm-cli', '3.4.14')).toEqual({ spec: 'tmux-weblink@latest', registry: 'https://registry.npmjs.org' });
	});

	it('pins the mirror when the mirror answered', () => {
		expect(installTargetFor('mirror', '3.4.14')).toEqual({
			spec: 'tmux-weblink@latest',
			registry: 'https://registry.npmmirror.com',
		});
		expect(installTargetFor('npm-cli-mirror', '3.4.14')).toEqual({
			spec: 'tmux-weblink@latest',
			registry: 'https://registry.npmmirror.com',
		});
	});

	it('installs a tagged commit for github sources, with no registry', () => {
		expect(installTargetFor('github-raw', '3.4.14')).toEqual({ spec: 'github:Willlee11/tmux-weblink#v3.4.14', registry: null });
		expect(installTargetFor('github-api', '3.4.14')).toEqual({ spec: 'github:Willlee11/tmux-weblink#v3.4.14', registry: null });
	});

	it('cannot derive a registry from a custom endpoint, so it leaves the default', () => {
		expect(installTargetFor('custom', '3.4.14')).toEqual({ spec: 'tmux-weblink@latest', registry: null });
	});
});

describe('update log header', () => {
	it('names the registry the install will use', () => {
		const script = buildUpgradeScript('tmux-weblink@latest', 'https://registry.npmjs.org', '3.4.13', '3.4.14', 'system', {
			source: 'npm',
			installFrom: 'https://registry.npmjs.org',
		});
		// First line of the log: which origin this run talks to, and why.
		expect(script).toContain('installing tmux-weblink@latest from https://registry.npmjs.org (detected via npm)');
		// …and the command itself carries the registry, so .npmrc cannot override it.
		expect(script).toContain("if (registry) args.push('--registry', registry);");
		expect(argsLine(script, 'restartArgs').length).toBeGreaterThan(0);
	});
});

describe('compareVersions', () => {
	it('orders dotted versions numerically', () => {
		expect(compareVersions('3.4.10', '3.4.9')).toBe(1);
		expect(compareVersions('3.4.1', '3.4.1')).toBe(0);
		expect(compareVersions('v3.3.18', '3.4.1')).toBe(-1);
	});
});
