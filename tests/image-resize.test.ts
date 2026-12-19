import { describe, expect, it } from 'vitest';
import {
	dataUrlBytes,
	fitWithin,
	IMAGE_MAX_DATAURL_CHARS,
	IMAGE_MAX_EDGE,
	IMAGE_STEPS,
	imageSizeLabel,
	needsAnotherStep,
	readableHttpError,
	shouldReencode,
} from '../src/browser/image-resize.js';

/**
 * A phone photo used to be sent as the original base64 file - several megabytes - and the
 * proxy answered 413. It is re-encoded to fit: at most 1568px on the long edge at quality
 * 0.82, stepping down until the dataURL is small enough.
 */
describe('fitWithin', () => {
	it('scales the long edge down to the limit and keeps the aspect ratio', () => {
		expect(fitWithin(4000, 3000, 1568)).toEqual({ width: 1568, height: 1176, scale: 1568 / 4000 });
		// Portrait: the height is the long edge.
		expect(fitWithin(3000, 4000, 1568)).toEqual({ width: 1176, height: 1568, scale: 1568 / 4000 });
	});

	it('never upscales a small image', () => {
		expect(fitWithin(800, 600, 1568)).toEqual({ width: 800, height: 600, scale: 1 });
	});

	it('handles a square and a degenerate size', () => {
		expect(fitWithin(2000, 2000, 800)).toEqual({ width: 800, height: 800, scale: 0.4 });
		expect(fitWithin(0, 0, 1568)).toEqual({ width: 0, height: 0, scale: 1 });
	});
});

describe('shouldReencode', () => {
	it('leaves a small image alone', () => {
		expect(shouldReencode({ width: 1024, height: 768, dataUrlChars: 200_000 })).toBe(false);
	});

	it('re-encodes an image that is too large or has too many pixels', () => {
		expect(shouldReencode({ width: 4032, height: 3024, dataUrlChars: 1_500_000 })).toBe(true);
		// A huge but well-compressed file still gets scaled: the edge limit is its own rule.
		expect(shouldReencode({ width: 4032, height: 3024, dataUrlChars: 300_000 })).toBe(true);
		// Small dimensions but a dataURL over the budget.
		expect(shouldReencode({ width: 1500, height: 1500, dataUrlChars: IMAGE_MAX_DATAURL_CHARS + 1 })).toBe(true);
	});

	it('treats the limits themselves as fitting', () => {
		expect(shouldReencode({ width: IMAGE_MAX_EDGE, height: IMAGE_MAX_EDGE, dataUrlChars: IMAGE_MAX_DATAURL_CHARS })).toBe(false);
	});
});

describe('needsAnotherStep', () => {
	it('stops as soon as the dataURL fits', () => {
		expect(needsAnotherStep(IMAGE_MAX_DATAURL_CHARS - 1, 0)).toBe(false);
		expect(needsAnotherStep(IMAGE_MAX_DATAURL_CHARS, 0)).toBe(false);
	});

	it('steps down while it is still too big', () => {
		expect(needsAnotherStep(IMAGE_MAX_DATAURL_CHARS + 1, 0)).toBe(true);
		expect(needsAnotherStep(IMAGE_MAX_DATAURL_CHARS + 1, IMAGE_STEPS.length - 2)).toBe(true);
	});

	it('accepts the last attempt rather than looping for ever', () => {
		expect(needsAnotherStep(IMAGE_MAX_DATAURL_CHARS + 1, IMAGE_STEPS.length - 1)).toBe(false);
	});

	it('walks the documented scale', () => {
		expect(IMAGE_STEPS.map((s) => s.maxEdge)).toEqual([1568, 1280, 1024, 800]);
		// Each step is smaller and cheaper than the one before it.
		for (let i = 1; i < IMAGE_STEPS.length; i++) {
			expect(IMAGE_STEPS[i].maxEdge).toBeLessThan(IMAGE_STEPS[i - 1].maxEdge);
			expect(IMAGE_STEPS[i].quality).toBeLessThan(IMAGE_STEPS[i - 1].quality);
		}
	});
});

describe('dataUrlBytes / imageSizeLabel', () => {
	it('measures a base64 payload without decoding it', () => {
		expect(dataUrlBytes('data:image/jpeg;base64,AAAA')).toBe(3);
		expect(dataUrlBytes('data:image/jpeg;base64,AA==')).toBe(1);
		expect(dataUrlBytes('data:image/jpeg;base64,')).toBe(0);
	});

	it('formats the chip tooltip', () => {
		expect(imageSizeLabel(1024, 768, 180 * 1024)).toBe('1024×768 · 180KB');
		expect(imageSizeLabel(1568, 1176, 1.5 * 1024 * 1024)).toBe('1568×1176 · 1.5MB');
	});
});

describe('readableHttpError', () => {
	it('explains a 413 instead of relaying the proxy HTML', () => {
		const message = readableHttpError(413, '<html><head><title>413 Request Entity Too Large</title></head></html>');
		expect(message).toContain('413');
		expect(message).toContain('too large');
		expect(message).not.toContain('<html');
	});
});
