import { describe, expect, it } from 'vitest';
import { distanceFromBottom, followAfterScroll } from '../src/browser/scroll-follow.js';

/**
 * The reported symptom: a bot is running, the live tok/s keeps moving, and no new content
 * appears - until a tool card pops in already finished. One way the transcript stops
 * following is this measurement, done in a scroll handler a frame after we scrolled: the
 * content grew in between, so the distance from the bottom is larger than the threshold
 * and a view we placed at the bottom ourselves is judged as "the reader scrolled up".
 */
const box = (scrollTop: number, scrollHeight: number, clientHeight = 600) => ({ scrollTop, scrollHeight, clientHeight });

describe('followAfterScroll', () => {
	it('keeps following when the view is still at the anchor we set, even after growth', () => {
		// We followed to the bottom at scrollTop 1000 (content was 1600 tall). A tool card
		// and a paragraph were appended before the scroll event ran: scrollTop is still
		// 1000, the bottom is now 1300. The old rule measured 300px > 48 and switched
		// follow off, so everything after that rendered below the fold.
		const input = { ...box(1000, 1900), lastFollowTop: 1000 };
		expect(distanceFromBottom(input)).toBe(300);
		expect(followAfterScroll(input)).toBe(true);
	});

	it('stops following when the reader scrolls above the anchor', () => {
		// The reader dragged up: scrollTop is now well above where we left them.
		expect(followAfterScroll({ ...box(300, 1600), lastFollowTop: 1000 })).toBe(false);
	});

	it('still follows when the reader scrolls back to the bottom', () => {
		// Away and back: the distance is tiny again, which is what it always meant.
		expect(followAfterScroll({ ...box(1000, 1600), lastFollowTop: 1000 })).toBe(true);
		expect(followAfterScroll({ ...box(1060, 1600), lastFollowTop: 1000 })).toBe(true);
	});

	it('treats the tail threshold as before when we have never scrolled', () => {
		// Opening a chat: no anchor yet, so "close to the bottom" is the only signal.
		expect(followAfterScroll({ ...box(1000, 1600), lastFollowTop: -1 })).toBe(true); // 0px away
		expect(followAfterScroll({ ...box(960, 1600), lastFollowTop: -1 })).toBe(true); // 40px away
		expect(followAfterScroll({ ...box(900, 1600), lastFollowTop: -1 })).toBe(false); // 100px away
	});

	it('allows a sub-pixel nudge around the anchor', () => {
		// Trackpads and fractional zoom report fractional scrollTop values.
		expect(followAfterScroll({ ...box(998.5, 1900), lastFollowTop: 1000 })).toBe(true);
		// Two pixels above the anchor is still "at the anchor"; further up is the reader
		// leaving the tail, whatever the distance happens to be.
		expect(followAfterScroll({ ...box(993, 1900), lastFollowTop: 1000 })).toBe(false);
	});

	it('a wheel down that never moves the view leaves follow on', () => {
		// The gesture listeners used to set the flag off unconditionally. A wheel while
		// already at the bottom produces no scroll at all, so nothing should change.
		const atBottom = { ...box(1000, 1900), lastFollowTop: 1000 };
		expect(followAfterScroll(atBottom)).toBe(true);
	});
});
