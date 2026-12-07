import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

type Pending = {
	resolve: (value: Record<string, unknown>) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
};

export type PiRpcOptions = {
	command: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	onEvent: (event: Record<string, unknown>) => void;
	onStderr?: (line: string) => void;
	onExit: (code: number | null, signal: NodeJS.Signals | null) => void;
};

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Minimal Pi RPC client.
 *
 * Framing is strict JSONL: records are separated by LF only. Node's readline
 * would also split on U+2028/U+2029, which are valid inside JSON strings, so the
 * buffer is split by hand.
 */
export class PiRpc {
	private proc: ChildProcessWithoutNullStreams | null = null;
	private buffer = '';
	private seq = 0;
	private pending = new Map<string, Pending>();
	private killed = false;
	/** Why the process could not be started (ENOENT and friends), if it could not. */
	private spawnError: string | null = null;
	/** Set once the exit callback has run, so 'error' + 'exit' only fire it once. */
	private exited = false;

	constructor(private readonly opts: PiRpcOptions) {}

	start(): void {
		const proc = spawn(this.opts.command, this.opts.args, {
			cwd: this.opts.cwd,
			env: this.opts.env,
			stdio: ['pipe', 'pipe', 'pipe'],
			detached: process.platform !== 'win32',
		});
		this.proc = proc;
		proc.stdout.setEncoding('utf8');
		proc.stdout.on('data', (chunk: string) => this.consume(chunk));
		proc.stderr.setEncoding('utf8');
		proc.stderr.on('data', (chunk: string) => {
			for (const line of String(chunk).split(/\r?\n/)) {
				if (line.trim()) this.opts.onStderr?.(line);
			}
		});
		proc.on('error', (error: Error) => {
			// A failed spawn emits 'error' and no useful 'exit': report it as an exit
			// anyway, otherwise the manager keeps a dead runtime that looks healthy.
			this.spawnError = error instanceof Error ? error.message : String(error);
			this.failAll(`failed to spawn ${this.opts.command}: ${this.spawnError}`);
			this.fireExit(null, null);
		});
		proc.on('exit', (code, signal) => this.fireExit(code, signal));
	}

	/** One-shot exit notification: 'error' and 'exit' must not both report. */
	private fireExit(code: number | null, signal: NodeJS.Signals | null): void {
		if (this.exited) return;
		this.exited = true;
		this.failAll(
			this.spawnError
				? `failed to spawn ${this.opts.command}: ${this.spawnError}`
				: `pi exited (${code ?? signal ?? 'unknown'})`,
		);
		this.opts.onExit(code, signal);
	}

	/** Can this client actually talk to a live process right now? */
	isAlive(): boolean {
		const proc = this.proc;
		if (!proc || this.killed || this.exited) return false;
		if (proc.exitCode !== null || proc.signalCode !== null) return false;
		return proc.stdin?.writable !== false;
	}

	getSpawnError(): string | null {
		return this.spawnError;
	}

	private consume(chunk: string): void {
		this.buffer += chunk;
		let index = this.buffer.indexOf('\n');
		while (index >= 0) {
			const line = this.buffer.slice(0, index).replace(/\r$/, '');
			this.buffer = this.buffer.slice(index + 1);
			if (line.trim()) this.handleLine(line);
			index = this.buffer.indexOf('\n');
		}
	}

	private handleLine(line: string): void {
		let record: Record<string, unknown>;
		try {
			record = JSON.parse(line) as Record<string, unknown>;
		} catch {
			this.opts.onStderr?.(line);
			return;
		}
		const id = typeof record.id === 'string' ? record.id : undefined;
		if (record.type === 'response' && id) {
			const pending = this.pending.get(id);
			if (pending) {
				this.pending.delete(id);
				clearTimeout(pending.timer);
				if (record.success === false) pending.reject(new Error(String(record.error || 'command failed')));
				else pending.resolve(record);
			}
			return;
		}
		this.opts.onEvent(record);
	}

	private failAll(message: string): void {
		for (const [, pending] of this.pending) {
			clearTimeout(pending.timer);
			pending.reject(new Error(message));
		}
		this.pending.clear();
	}

	send(command: Record<string, unknown>): void {
		// Writing to a dead child's stdin neither throws nor errors: it just never
		// arrives. Refuse instead of pretending.
		if (!this.isAlive() || !this.proc) return;
		try {
			this.proc.stdin.write(`${JSON.stringify(command)}\n`);
		} catch {
			/* the process died between the check and the write */
		}
	}

	request(command: Record<string, unknown>, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<Record<string, unknown>> {
		// Fail fast: a command to a dead process would otherwise sit in the pending map
		// until its timeout, which the user experiences as a 30 second hang.
		if (!this.isAlive()) {
			return Promise.reject(new Error(this.spawnError ? `pi is not running: ${this.spawnError}` : 'pi is not running'));
		}
		const id = typeof command.id === 'string' ? command.id : `r${++this.seq}`;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`pi command ${String(command.type)} timed out`));
			}, timeoutMs);
			this.pending.set(id, { resolve, reject, timer });
			this.send({ ...command, id });
		});
	}

	kill(): void {
		if (!this.proc || this.killed) return;
		this.killed = true;
		const proc = this.proc;
		const signalGroup = (signal: NodeJS.Signals): void => {
			try {
				if (process.platform !== 'win32' && proc.pid) process.kill(-proc.pid, signal);
				else proc.kill(signal);
			} catch {
				/* already gone */
			}
		};
		signalGroup('SIGTERM');
		setTimeout(() => {
			if (proc.exitCode === null && proc.signalCode === null) signalGroup('SIGKILL');
		}, 2000).unref?.();
	}
}
