import { describe, expect, it } from 'vitest';
import { estimateTokens, TelemetryTracker } from '../src/lib/bots/telemetry.js';

describe('estimateTokens', () => {
	it('uses ~4 latin characters per token', () => {
		expect(estimateTokens('hello world!')).toBeCloseTo(3, 5);
	});

	it('counts CJK characters as one token each', () => {
		expect(estimateTokens('你好世界')).toBe(4);
		expect(estimateTokens('你好 world')).toBeCloseTo(2 + 1.5, 5);
	});
});

describe('TelemetryTracker', () => {
	it('reports the live rate over a trailing window', () => {
		let clock = 0;
		const tracker = new TelemetryTracker(() => clock);
		tracker.agentStart();
		tracker.turnStart();
		tracker.messageStart();
		// 40 latin chars at t=0 → 10 tokens, then 10 more tokens per second.
		expect(tracker.observeDelta('x'.repeat(40))).toBeNull();
		clock = 1000;
		tracker.observeDelta('x'.repeat(40));
		clock = 2000;
		tracker.observeDelta('x'.repeat(40));
		const live = tracker.observeDelta('x'.repeat(40));
		expect(live?.stale).toBe(false);
		// The window keeps one sample before it as a baseline: 30 tokens (t=0 → 40)
		// over the 2s span.
		expect(live?.tps).toBe(15);
	});

	it('keeps the last rate as stale between messages', () => {
		let clock = 0;
		const tracker = new TelemetryTracker(() => clock);
		tracker.agentStart();
		tracker.turnStart();
		tracker.messageStart();
		tracker.observeDelta('x'.repeat(40));
		clock = 1000;
		tracker.observeDelta('x'.repeat(40));
		const measured = tracker.observeDelta('x'.repeat(40));
		expect(measured?.tps).toBeGreaterThan(0);
		tracker.messageEnd({ output: 30 });
		clock = 5000;
		const stale = tracker.live();
		expect(stale?.stale).toBe(true);
	});

	it('averages provider usage over the generation time', () => {
		let clock = 0;
		const tracker = new TelemetryTracker(() => clock);
		tracker.agentStart();
		tracker.turnStart();
		tracker.messageStart();
		tracker.observeDelta('x'.repeat(40));
		clock = 2000;
		tracker.messageEnd({ input: 900, output: 120, cacheRead: 400, cacheWrite: 100, totalTokens: 1520, cost: { total: 0.0042 } });
		const turn = tracker.turnEnd();
		expect(turn?.tps).toBe(60); // 120 tokens over 2s
		expect(turn?.ttftMs).toBe(0);
		expect(turn?.inputTokens).toBe(1000); // input + cacheWrite
		expect(turn?.cacheReadTokens).toBe(400);
		expect(turn?.generationMs).toBe(2000);
		expect(turn?.costUsd).toBeCloseTo(0.0042, 6);
		expect(tracker.contextUsed()).toBe(1520);
	});

	it('has no average when the provider never reported output', () => {
		let clock = 0;
		const tracker = new TelemetryTracker(() => clock);
		tracker.agentStart();
		tracker.turnStart();
		tracker.messageStart();
		tracker.observeDelta('x'.repeat(40));
		clock = 1000;
		tracker.messageEnd(undefined);
		expect(tracker.turnEnd()).toBeNull();
	});
});

describe('readSessionFootprint', () => {
	it('uses the last assistant usage recorded in the session file', async () => {
		const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
		const os = await import('node:os');
		const path = await import('node:path');
		const { readSessionFootprint } = await import('../src/lib/bots/manager.js');
		const dir = mkdtempSync(path.join(os.tmpdir(), 'tw-telemetry-'));
		const file = path.join(dir, 'session.jsonl');
		writeFileSync(
			file,
			[
				JSON.stringify({ type: 'message', message: { role: 'assistant', usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 } } }),
				JSON.stringify({ type: 'message', message: { role: 'user', content: [] } }),
				JSON.stringify({ type: 'message', message: { role: 'assistant', provider: 'deepseek', model: 'deepseek-flash', usage: { input: 100, output: 20, cacheRead: 300, cacheWrite: 0 } } }),
			].join('\n'),
		);
		const footprint = readSessionFootprint(file);
		expect(footprint.used).toBe(420);
		expect(footprint.provider).toBe('deepseek');
		expect(footprint.model).toBe('deepseek-flash');
		rmSync(dir, { recursive: true, force: true });
	});

	it('returns 0 for a missing file', async () => {
		const { readSessionFootprint } = await import('../src/lib/bots/manager.js');
		expect(readSessionFootprint('/nonexistent/session.jsonl').used).toBe(0);
	});
});
