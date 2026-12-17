import { describe, expect, it } from 'vitest';
import { reconcileAgainstVersion } from '../src/lib/update.js';
import type { UpdateState } from '../src/lib/update.js';

/**
 * A finished upgrade has to be recognisable from the stored state alone.
 *
 * The field that mattered: an upgrade started without a fresh version probe recorded
 * `to: null`, and reconciliation used to bail out on exactly that. The 3.4.15 -> 3.4.16
 * upgrade on the other machine installed, restarted, and then sat at "restarting"
 * forever because nothing could prove it had worked.
 */
const NOW = Date.parse('2026-12-16T10:00:00.000Z');
const restarting = (over: Partial<UpdateState> = {}): UpdateState => ({
	phase: 'restarting',
	from: '3.4.15',
	startedAt: '2026-12-16T09:59:00.000Z',
	restartingAt: '2026-12-16T09:59:30.000Z',
	...over,
});

describe('reconcileAgainstVersion', () => {
	it('calls it done when the version moved and no target was recorded', () => {
		// `to: null`, `from: 3.4.15`, running 3.4.16: the only evidence available, and
		// the one that was missing.
		const next = reconcileAgainstVersion(restarting({ to: undefined }), '3.4.16', NOW);
		expect(next.phase).toBe('done');
		expect(next.finishedAt).toBeDefined();
	});

	it('leaves it alone when the version did not move', () => {
		// Same inputs but the service is still on the old build: the restart may be in
		// flight (one minute in), so nothing is decided yet.
		const state = restarting({ to: undefined, from: '3.4.16' });
		const next = reconcileAgainstVersion(state, '3.4.16', NOW);
		expect(next).toBe(state);
		expect(next.phase).toBe('restarting');
	});

	it('keeps the recorded target as proof when there is one', () => {
		const done = reconcileAgainstVersion(restarting({ to: '3.4.16' }), '3.4.16', NOW);
		expect(done.phase).toBe('done');
		// …and a target that has not arrived yet is not success.
		const state = restarting({ to: '3.4.16' });
		expect(reconcileAgainstVersion(state, '3.4.15', NOW)).toBe(state);
	});

	it('does not fail an upgrade that did land, even long after the deadline', () => {
		// 20 minutes later: the stale rule would fire, but the version proves success.
		const late = NOW + 20 * 60_000;
		const next = reconcileAgainstVersion(restarting({ to: undefined }), '3.4.16', late);
		expect(next.phase).toBe('done');
		expect(next.error).toBeUndefined();
	});

	it('fails a restart that never happened once it is stale', () => {
		const late = NOW + 20 * 60_000;
		const next = reconcileAgainstVersion(restarting({ to: '3.4.16' }), '3.4.15', late);
		expect(next.phase).toBe('failed');
		expect(next.error).toBe('restart never happened (stale)');
	});

	it('never expires an install that is still running', () => {
		// `installing` has no deadline: a slow npm install is not a missing restart.
		const late = NOW + 60 * 60_000;
		const state: UpdateState = { phase: 'installing', from: '3.4.15', to: '3.4.16', startedAt: '2026-12-16T09:00:00.000Z' };
		expect(reconcileAgainstVersion(state, '3.4.15', late)).toBe(state);
	});

	it('leaves finished states untouched', () => {
		for (const phase of ['done', 'failed', 'idle'] as const) {
			const state: UpdateState = { phase, from: '3.4.15', to: '3.4.16', error: phase === 'failed' ? 'boom' : undefined };
			expect(reconcileAgainstVersion(state, '3.4.16', NOW)).toBe(state);
		}
	});
});
