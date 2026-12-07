import { execFileSync, spawn } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);

const PKG = 'tmux-weblink';
const REGISTRY_URL = `https://registry.npmjs.org/${PKG}/latest`;
const REGISTRY_TIMEOUT_MS = 8000;
/** `npm root -g` shells out, so the answer is reused for a minute. */
const PROBE_TTL_MS = 60_000;

/**
 * `npm` means the package was installed from the registry (a real directory under
 * the global node_modules). `linked` means anything else - most often
 * `npm install -g .`, which puts a symlink to a dev checkout there; reinstalling
 * that from npm would silently throw the local changes away.
 */
export type UpdateMode = 'npm' | 'linked';

export type UpdateStatus = {
	current: string;
	latest: string | null;
	hasUpdate: boolean;
	canSelfUpdate: boolean;
	mode: UpdateMode;
	error?: string;
};

/** Version of the running code (the package.json that sits above dist/ or src/). */
export function currentVersion(): string {
	try {
		const pkg = require('../../package.json') as { version?: unknown };
		return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
	} catch {
		return '0.0.0';
	}
}

/** Numeric comparison of dotted versions; build metadata and tags are ignored. */
export function compareVersions(a: string, b: string): number {
	const parse = (value: string): number[] =>
		value
			.replace(/^v/, '')
			.split(/[.+-]/)
			.map((part) => Number.parseInt(part, 10) || 0);
	const left = parse(a);
	const right = parse(b);
	for (let index = 0; index < Math.max(left.length, right.length); index++) {
		const diff = (left[index] ?? 0) - (right[index] ?? 0);
		if (diff !== 0) return diff > 0 ? 1 : -1;
	}
	return 0;
}

let probe: { at: number; mode: UpdateMode } | null = null;

/** Is the global install a normal npm directory, or a link into a checkout? */
export function updateMode(): UpdateMode {
	if (probe && Date.now() - probe.at < PROBE_TTL_MS) return probe.mode;
	let mode: UpdateMode = 'linked';
	try {
		const root = execFileSync('npm', ['root', '-g'], {
			timeout: REGISTRY_TIMEOUT_MS,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore'],
		}).trim();
		const dir = root ? path.join(root, PKG) : '';
		if (dir && dir.includes(`${path.sep}node_modules${path.sep}`) && !lstatSync(dir).isSymbolicLink()) mode = 'npm';
	} catch {
		// No npm on PATH, or no global install at all: nothing to upgrade in place.
		mode = 'linked';
	}
	probe = { at: Date.now(), mode };
	return mode;
}

/** Newest published version, or a thrown error the UI can show as-is. */
async function fetchLatestVersion(): Promise<string> {
	let response: Response;
	try {
		response = await fetch(REGISTRY_URL, {
			headers: { accept: 'application/json' },
			signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
		});
	} catch (error) {
		throw new Error(error instanceof Error ? error.message : String(error));
	}
	if (!response.ok) throw new Error(`registry responded ${response.status}`);
	const body = (await response.json().catch(() => null)) as { version?: unknown } | null;
	if (!body || typeof body.version !== 'string') throw new Error('registry returned no version');
	return body.version;
}

let lastLatest: string | null = null;

export async function checkUpdate(): Promise<UpdateStatus> {
	const current = currentVersion();
	const mode = updateMode();
	let latest: string | null = null;
	let error: string | undefined;
	try {
		latest = await fetchLatestVersion();
		lastLatest = latest;
	} catch (cause) {
		// A broken network is a normal answer here, not a 500.
		error = cause instanceof Error ? cause.message : String(cause);
	}
	return {
		current,
		latest,
		hasUpdate: Boolean(latest && compareVersions(latest, current) > 0),
		canSelfUpdate: mode === 'npm',
		mode,
		...(error ? { error } : {}),
	};
}

/**
 * Run the upgrade in a detached shell so it survives the restart it triggers, and
 * return immediately: the hub is about to be replaced on disk and restarted.
 */
export function startSelfUpdate(): { latest: string | null } {
	if (updateMode() !== 'npm') {
		throw new Error('self-update is disabled for a linked development install; install the package with npm first');
	}
	const script = [
		`npm install -g ${PKG}@latest`,
		// Detached from this unit on purpose: restarting the service would otherwise
		// kill the upgrade halfway through.
		'systemd-run --on-active=8 --unit=tw-ui-upgrade systemctl restart tmux-weblink || systemctl restart tmux-weblink',
	].join(' && ');
	const child = spawn('bash', ['-lc', script], { detached: true, stdio: 'ignore' });
	child.unref();
	return { latest: lastLatest };
}
