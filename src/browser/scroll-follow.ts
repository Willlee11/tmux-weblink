/**
 * Does the transcript keep following its tail after a scroll event?
 *
 * The naive rule - "within 48px of the bottom" - is measured in a scroll handler that
 * runs a frame after we scrolled, and the transcript keeps growing in between (streamed
 * text, a tool card appearing). By then the distance is bigger than the threshold, so a
 * view we put at the bottom ourselves is mistaken for the reader scrolling up: auto
 * follow silently switches off mid-turn and everything that arrives after (the streaming
 * text, the tool card that just started) renders below the fold - until something puts
 * the view back at the bottom, and then it all appears at once.
 *
 * So: a scroll position at or below where we last anchored the view is not the reader
 * leaving the tail, whatever the content did in the meantime. Only a position *above*
 * that anchor counts as scrolling up.
 */
export function followAfterScroll(input: {
	/** Current scrollTop of the transcript box. */
	scrollTop: number;
	/** The scrollTop we last set ourselves, or -1 when we have not scrolled yet. */
	lastFollowTop: number;
	scrollHeight: number;
	clientHeight: number;
}): boolean {
	const { scrollTop, lastFollowTop, scrollHeight, clientHeight } = input;
	// Never moved above our own anchor: content grew below, which is not the reader
	// scrolling up. (Two pixels of slack for sub-pixel wheel/trackpad steps.)
	if (lastFollowTop >= 0 && scrollTop >= lastFollowTop - 2) return true;
	return scrollHeight - scrollTop - clientHeight < 48;
}

/** How far the reader is from the tail, in pixels. */
export function distanceFromBottom(input: { scrollTop: number; scrollHeight: number; clientHeight: number }): number {
	return input.scrollHeight - input.scrollTop - input.clientHeight;
}
