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
		proc.on('error', () => {
			this.failAll('failed to spawn pi');
		});
		proc.on('exit', (code, signal) => {
			this.failAll(`pi exited (${code ?? signal ?? 'unknown'})`);
			this.opts.onExit(code, signal);
		});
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
		if (!this.proc || this.killed) return;
		this.proc.stdin.write(`${JSON.stringify(command)}\n`);
	}

	request(command: Record<string, unknown>, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<Record<string, unknown>> {
		if (!this.proc || this.killed) return Promise.reject(new Error('pi is not running'));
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
