import { describe, expect, it } from 'vitest';
import { formatDuration } from '../src/browser/format.js';

describe('formatDuration', () => {
	it('keeps milliseconds for very short runs', () => {
		expect(formatDuration(0)).toBe('0ms');
		expect(formatDuration(128)).toBe('128ms');
		expect(formatDuration(999)).toBe('999ms');
	});

	it('uses one decimal for the first ten seconds', () => {
		expect(formatDuration(1000)).toBe('1.0s');
		expect(formatDuration(4200)).toBe('4.2s');
		expect(formatDuration(9999)).toBe('10.0s');
	});

	it('rounds to seconds, then minutes, then hours', () => {
		expect(formatDuration(12_300)).toBe('12s');
		// Rounding into a minute reads better than "60s".
		expect(formatDuration(59_600)).toBe('1m 00s');
		expect(formatDuration(59_000)).toBe('59s');
		expect(formatDuration(65_000)).toBe('1m 05s');
		expect(formatDuration(3_600_000)).toBe('1h 00m');
		expect(formatDuration(5_430_000)).toBe('1h 30m');
	});

	it('never explodes on bad input', () => {
		expect(formatDuration(Number.NaN)).toBe('0ms');
		expect(formatDuration(-5)).toBe('0ms');
	});
});
