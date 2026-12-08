/**
 * Per-turn throughput telemetry for the bots channel.
 *
 * The algorithm mirrors `pi-open-tui`'s `TurnTelemetryTracker`, which the user
 * already trusts in their terminal footer:
 *
 * - **live** rate: estimate tokens from each streamed delta (~4 chars/token for
 *   Latin text, ~1 token per CJK character), keep a 2 s trailing window of
 *   cumulative samples and divide the delta by the elapsed time. Between messages
 *   (tool calls, TTFT) the last rate is reported as `stale`.
 * - **turn average**: provider-reported `output` tokens divided by the generation
 *   time (turn start → assistant `message_end`), which is the honest number when a
 *   provider only reports usage at the end.
 */
export type Usage = {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	totalTokens?: number;
	cost?: { total?: number };
};

export type LiveTps = { tps: number | null; stale: boolean };

export type TurnTelemetry = {
	/** Average output tokens per second (null when the provider reported none). */
	tps: number | null;
	/** Turn start → first streamed token. */
	ttftMs: number | null;
	/** Turn start → assistant message end; the span used for `tps`. */
	generationMs: number;
	/** Turn start → last event of the turn (includes tool time when known). */
	totalMs: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	totalTokens: number;
	costUsd: number;
};

export const LIVE_TPS_WINDOW_MS = 2000;
/** CJK/kana/hangul/fullwidth: roughly one token per character. */
const CJK_CHARS = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/g;

function finite(value: unknown): number {
	return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function round1(value: number): number {
	return Math.round(value * 10) / 10;
}

export function estimateTokens(text: string): number {
	const cjk = text.match(CJK_CHARS)?.length ?? 0;
	return cjk + (text.length - cjk) / 4;
}

type Totals = { input: number; output: number; cacheRead: number; cacheWrite: number; total: number; cost: number };

const zeroTotals = (): Totals => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 });

export class TelemetryTracker {
	private turnStartMs: number | null = null;
	private firstTokenMs: number | null = null;
	private generationMs = 0;
	private messageTokens = 0;
	private samples: { ms: number; tokens: number }[] = [];
	private lastLive: number | null = null;
	private totals: Totals = zeroTotals();
	private lastUsage: Usage | null = null;

	constructor(private readonly now: () => number = () => Date.now()) {}

	agentStart(): void {
		this.turnStartMs = null;
		this.firstTokenMs = null;
		this.generationMs = 0;
		this.messageTokens = 0;
		this.samples = [];
		this.lastLive = null;
		this.totals = zeroTotals();
		// `lastUsage` is kept: the context footprint should not blink out between
		// turns, it is replaced by the next usage report.
	}

	agentSettled(): void {
		this.samples = [];
		this.turnStartMs = null;
		this.lastLive = null;
	}

	turnStart(): void {
		this.turnStartMs = this.now();
		this.firstTokenMs = null;
		this.generationMs = 0;
		this.messageTokens = 0;
		this.samples = [];
		this.totals = zeroTotals();
	}

	messageStart(): void {
		this.messageTokens = 0;
		this.samples = [];
	}

	/** Feed one streamed delta; returns the live rate when a window is available. */
	observeDelta(delta: string): LiveTps | null {
		if (!delta) return null;
		this.messageTokens += estimateTokens(delta);
		const now = this.now();
		if (this.firstTokenMs === null) this.firstTokenMs = now;
		this.samples.push({ ms: now, tokens: this.messageTokens });
		while (this.samples.length > 2 && this.samples[1]!.ms <= now - LIVE_TPS_WINDOW_MS) this.samples.shift();
		const live = this.windowTps();
		if (live === null) return null;
		this.lastLive = live;
		return { tps: live, stale: false };
	}

	/** Between messages the last measured rate is still the best answer. */
	live(): LiveTps | null {
		if (this.lastLive === null) return null;
		const window = this.windowTps();
		if (window !== null && window > 0) return { tps: window, stale: false };
		return { tps: this.lastLive, stale: true };
	}

	/**
	 * Forget the measured context footprint: the last usage no longer describes the
	 * conversation after a compaction, and a stale figure would stick to the footer.
	 */
	resetContext(): void {
		this.lastUsage = null;
	}

	/** Provider usage seen mid-stream; only the context footprint uses it. */
	noteUsage(usage: Usage | undefined): void {
		if (!usage) return;
		const used = finite(usage.input) + finite(usage.cacheRead) + finite(usage.cacheWrite) + finite(usage.output);
		if (used > 0) this.lastUsage = usage;
	}

	messageEnd(usage: Usage | undefined): void {
		if (usage) {
			this.lastUsage = usage;
			this.totals.input += finite(usage.input);
			this.totals.output += finite(usage.output);
			this.totals.cacheRead += finite(usage.cacheRead);
			this.totals.cacheWrite += finite(usage.cacheWrite);
			this.totals.total += finite(usage.totalTokens);
			this.totals.cost += finite(usage.cost?.total);
		}
		if (this.turnStartMs !== null) this.generationMs = Math.max(0, this.now() - this.turnStartMs);
		const window = this.windowTps();
		if (window !== null && window > 0) this.lastLive = window;
		this.samples = [];
	}

	turnEnd(): TurnTelemetry | null {
		const start = this.turnStartMs;
		this.turnStartMs = null;
		if (start === null || this.firstTokenMs === null) {
			this.totals = zeroTotals();
			return null;
		}
		const end = this.now();
		const generationMs = this.generationMs > 0 ? this.generationMs : Math.max(1, end - start);
		const outputTokens = this.totals.output;
		const telemetry: TurnTelemetry = {
			tps: outputTokens > 0 && generationMs > 0 ? round1(outputTokens / (generationMs / 1000)) : null,
			ttftMs: Math.max(0, this.firstTokenMs - start),
			generationMs,
			totalMs: Math.max(generationMs, end - start),
			// "uncached" input, like Pi's own /session totals: cacheWrite is fresh content.
			inputTokens: this.totals.input + this.totals.cacheWrite,
			outputTokens,
			cacheReadTokens: this.totals.cacheRead,
			totalTokens: this.totals.total,
			costUsd: this.totals.cost,
		};
		this.totals = zeroTotals();
		this.firstTokenMs = null;
		this.generationMs = 0;
		return outputTokens > 0 || telemetry.totalTokens > 0 ? telemetry : null;
	}

	/** Context footprint: the last message's prompt plus what it generated. */
	contextUsed(): number {
		const usage = this.lastUsage;
		if (!usage) return 0;
		return finite(usage.input) + finite(usage.cacheRead) + finite(usage.cacheWrite) + finite(usage.output);
	}

	private windowTps(): number | null {
		const samples = this.samples;
		if (samples.length < 2) return null;
		const first = samples[0]!;
		const now = this.now();
		// Samples are only pruned on new deltas, so a long stall means no recent output.
		if (now - samples.at(-1)!.ms >= LIVE_TPS_WINDOW_MS) return 0;
		const elapsedMs = now - first.ms;
		if (elapsedMs <= 0) return null;
		return round1((samples.at(-1)!.tokens - first.tokens) / (elapsedMs / 1000));
	}
}
