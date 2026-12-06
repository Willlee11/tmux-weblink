// Generates the PWA icons with pure Node (zlib only) — no build tooling needed.
//
// Design: a full-bleed square (the OS applies its own mask, so no inner rounded
// rectangle), a quiet vertical gradient, a soft accent glow behind the glyph and
// a bold ">_" prompt. The maskable variant keeps the glyph inside the safe zone
// (80% circle) so Android never crops it.
import { deflateSync } from "node:zlib";
import { writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ICONS_DIR = join(__dirname, "..", "dist", "assets");

const BG_TOP = [16, 22, 31];
const BG_BOTTOM = [9, 12, 17];
const ACCENT = [125, 211, 252];
const SUPERSAMPLE = 4;

function crc32(buf) {
	let crc = 0xffffffff;
	for (let i = 0; i < buf.length; i++) {
		crc ^= buf[i];
		for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
	const len = Buffer.alloc(4);
	len.writeUInt32BE(data.length);
	const typeB = Buffer.from(type, "ascii");
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(Buffer.concat([typeB, data])));
	return Buffer.concat([len, typeB, data, crc]);
}

function createPNG(width, height, getPixel) {
	const stride = 1 + width * 4;
	const raw = Buffer.alloc(height * stride);
	for (let y = 0; y < height; y++) {
		raw[y * stride] = 0;
		for (let x = 0; x < width; x++) {
			const [r, g, b, a] = getPixel(x, y);
			const p = y * stride + 1 + x * 4;
			raw[p] = Math.max(0, Math.min(255, Math.round(r)));
			raw[p + 1] = Math.max(0, Math.min(255, Math.round(g)));
			raw[p + 2] = Math.max(0, Math.min(255, Math.round(b)));
			raw[p + 3] = Math.max(0, Math.min(255, Math.round(a)));
		}
	}
	// PNG IDAT must be a zlib stream (raw deflate decodes as a corrupt PNG).
	const compressed = deflateSync(raw, { level: 9 });
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = 6;
	const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
	return Buffer.concat([
		signature,
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", compressed),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}

/** Distance from a point to a line segment with round caps. */
function segmentDistance(px, py, x1, y1, x2, y2) {
	const dx = x2 - x1;
	const dy = y2 - y1;
	const length2 = dx * dx + dy * dy;
	const t = length2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / length2));
	return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function mix(a, b, t) {
	return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

function renderIcon(size, { maskable = false } = {}) {
	// Glyph geometry in unit coordinates; maskable art shrinks toward the centre.
	const scale = maskable ? 0.72 : 1;
	const chevron = [
		[0.30, 0.38, 0.44, 0.5],
		[0.44, 0.5, 0.30, 0.62],
	];
	const cursor = [0.51, 0.62, 0.68, 0.62];
	const stroke = 0.042 * scale;
	const point = ([x1, y1, x2, y2]) => [
		0.5 + (x1 - 0.5) * scale,
		0.5 + (y1 - 0.5) * scale,
		0.5 + (x2 - 0.5) * scale,
		0.5 + (y2 - 0.5) * scale,
	];
	const strokes = [...chevron.map(point), point(cursor)];

	const ss = SUPERSAMPLE;
	const large = size * ss;
	const accum = new Float64Array(size * size * 4);

	for (let sy = 0; sy < large; sy++) {
		for (let sx = 0; sx < large; sx++) {
			const x = (sx + 0.5) / large;
			const y = (sy + 0.5) / large;

			// Background: vertical gradient plus a soft glow behind the glyph.
			let [r, g, b] = mix(BG_TOP, BG_BOTTOM, y);
			const glow = Math.max(0, 1 - Math.hypot(x - 0.46, y - 0.5) / 0.62);
			const glowAmount = glow * glow * 0.16;
			r += (ACCENT[0] - r) * glowAmount;
			g += (ACCENT[1] - g) * glowAmount;
			b += (ACCENT[2] - b) * glowAmount;

			// Glyph: distance to the nearest stroke, anti-aliased at the edge.
			let distance = Infinity;
			for (const [x1, y1, x2, y2] of strokes) {
				distance = Math.min(distance, segmentDistance(x, y, x1, y1, x2, y2));
			}
			const edge = 1.4 / large;
			const coverage = Math.max(0, Math.min(1, (stroke - distance) / edge + 0.5));
			if (coverage > 0) {
				r += (ACCENT[0] - r) * coverage;
				g += (ACCENT[1] - g) * coverage;
				b += (ACCENT[2] - b) * coverage;
			}

			const oi = (Math.floor(sy / ss) * size + Math.floor(sx / ss)) * 4;
			accum[oi] += r;
			accum[oi + 1] += g;
			accum[oi + 2] += b;
			accum[oi + 3] += 255;
		}
	}

	const samples = ss * ss;
	return createPNG(size, size, (x, y) => {
		const i = (y * size + x) * 4;
		return [accum[i] / samples, accum[i + 1] / samples, accum[i + 2] / samples, 255];
	});
}

const OUTPUTS = [
	["icon-192.png", 192, {}],
	["icon-512.png", 512, {}],
	["icon-maskable-192.png", 192, { maskable: true }],
	["icon-maskable-512.png", 512, { maskable: true }],
	// iOS ignores the manifest and wants a square, opaque apple-touch-icon.
	["apple-touch-icon-180.png", 180, {}],
];

mkdirSync(ICONS_DIR, { recursive: true });
for (const [name, size, options] of OUTPUTS) {
	const png = renderIcon(size, options);
	const outPath = join(ICONS_DIR, name);
	writeFileSync(outPath, png);
	console.log(`[generate-icons] wrote ${outPath} (${png.length} bytes)`);
}
