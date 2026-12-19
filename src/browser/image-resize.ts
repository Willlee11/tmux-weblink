/**
 * Shrinking a phone photo before it is sent.
 *
 * Attachments used to travel as the original file, base64-encoded: a 12 MP photo is
 * several megabytes of base64 and the upstream proxy answered 413 Request Entity Too
 * Large. The image is re-encoded to fit instead - at most 1568px on the long edge at
 * quality 0.82, and if that is still too big the next step lowers both until it fits.
 */

/** Longest edge of the first attempt: plenty for a model, far smaller than a phone photo. */
export const IMAGE_MAX_EDGE = 1568;
/** A dataURL longer than this (base64 characters, so ~0.9 MB of bytes) is too big to send. */
export const IMAGE_MAX_DATAURL_CHARS = 1_200_000;

/** Successive attempts: smaller edge, lower quality. The last one is accepted as-is. */
export const IMAGE_STEPS: readonly { maxEdge: number; quality: number }[] = [
	{ maxEdge: IMAGE_MAX_EDGE, quality: 0.82 },
	{ maxEdge: 1280, quality: 0.72 },
	{ maxEdge: 1024, quality: 0.6 },
	{ maxEdge: 800, quality: 0.5 },
];

/** Scale (width, height) so the longest edge fits `maxEdge`. Never upscales. */
export function fitWithin(width: number, height: number, maxEdge: number): { width: number; height: number; scale: number } {
	const longest = Math.max(width, height);
	if (!Number.isFinite(longest) || longest <= 0) return { width: 0, height: 0, scale: 1 };
	const scale = Math.min(1, maxEdge / longest);
	return {
		width: Math.max(1, Math.round(width * scale)),
		height: Math.max(1, Math.round(height * scale)),
		scale,
	};
}

/**
 * Does the original file have to be re-encoded?
 *
 * Only when it is actually a problem: an image already within the size budget and the
 * edge limit is left exactly as it is - re-encoding a small screenshot gains nothing and
 * loses its transparency and crispness.
 */
export function shouldReencode(input: { width: number; height: number; dataUrlChars: number }): boolean {
	return Math.max(input.width, input.height) > IMAGE_MAX_EDGE || input.dataUrlChars > IMAGE_MAX_DATAURL_CHARS;
}

/** After an attempt at `chars`, is another (smaller, lower quality) step needed? */
export function needsAnotherStep(chars: number, stepIndex: number): boolean {
	return chars > IMAGE_MAX_DATAURL_CHARS && stepIndex < IMAGE_STEPS.length - 1;
}

/** Bytes behind a base64 dataURL, without decoding it. */
export function dataUrlBytes(dataUrl: string): number {
	const comma = dataUrl.indexOf(',');
	const payload = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
	const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0;
	return Math.max(0, Math.floor((payload.length * 3) / 4) - padding);
}

/** "1024×768 · 180KB" - what the attachment chip's tooltip says. */
export function imageSizeLabel(width: number, height: number, bytes: number): string {
	const size = bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)}MB` : `${Math.round(bytes / 1024)}KB`;
	return `${width}×${height} · ${size}`;
}

/**
 * A proxy's 413 arrives as an HTML page, not as our JSON error. Say what happened in
 * words the reader can act on instead of relaying `<html><head><title>413…`.
 */
export function readableHttpError(status: number, body: string): string | null {
	if (status === 413) {
		return 'Request too large (413) — the image is still bigger than the proxy allows. Try a smaller one.';
	}
	return null;
}
