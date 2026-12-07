import { execFile, execFileSync, spawn } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);

const PKG = 'tmux-weblink';
const REPO = 'Willlee11/tmux-weblink';
const MIRROR_REGISTRY = 'https://registry.npmmirror.com';
/** Per source, so one slow registry cannot eat the whole budget. */
const SOURCE_TIMEOUT_MS = 6000;
/** `npm root -g` shells out, so the answer is reused for a minute. */
const PROBE_TTL_MS = 60_000;
/** How long a successful version probe may be reused when starting the upgrade. */
const VERSION_REUSE_MS = 10 * 60_000;

/**
 * `npm` means the package was installed from the registry (a real directory under
 * the global node_modules). `linked` means anything else - most often
 * `npm install -g .`, which puts a symlink to a dev checkout there; reinstalling
 * that from npm would silently throw the local changes away.
 */
export type UpdateMode = 'npm' | 'linked';

/** Sources we can probe with plain fetch. */
type FetchSource = 'npm' | 'mirror' | 'github-raw' | 'github-api';

/**
 * Where the newest version was read from. `custom` = TMUX_WEB_UPDATE_URL, and the
 * `npm-cli*` ones are the last-ditch fallback through the npm CLI, which honours
 * HTTPS_PROXY / .npmrc proxy settings that Node's fetch ignores.
 */
export type UpdateSource = 'custom' | FetchSource | 'npm-cli' | 'npm-cli-mirror';

export type UpdateStatus = {
	current: string;
	latest: string | null;
	hasUpdate: boolean;
	canSelfUpdate: boolean;
	mode: UpdateMode;
	source?: UpdateSource;
	/** Host:port of the proxy the environment points at, when one is configured. */
	proxy?: string;
	error?: string;
};

const SOURCE_URLS: Record<BuiltinSource, string> = {
	npm: `https://registry.npmjs.org/${PKG}/latest`,
	mirror: `${MIRROR_REGISTRY}/${PKG}/latest`,
	// The default branch is the release branch here: a push is followed by a tag.
	'github-raw': `https://raw.githubusercontent.com/${REPO}/main/package.json`,
	'github-api': `https://api.github.com/repos/${REPO}/tags?per_page=10`,
};

const NAME: Record<string, string> = {
	custom: 'custom',
	npm: 'npm',
	mirror: 'mirror',
	'github-raw': 'github',
	'github-api': 'github-api',
	'npm-cli': 'npm-cli',
	'npm-cli-mirror': 'npm-cli-mirror',
};

/** Registries the npm CLI fallback tries, in order. */
const NPM_CLI_REGISTRIES: { source: UpdateSource; registry: string }[] = [
	{ source: 'npm-cli', registry: 'https://registry.npmjs.org' },
	{ source: 'npm-cli-mirror', registry: MIRROR_REGISTRY },
];

const NPM_CLI_TIMEOUT_MS = 15_000;

/**
 * `npm view` as a last resort: the CLI reads HTTPS_PROXY / HTTP_PROXY and the
 * `.npmrc` proxy settings, so it still works on a machine where Node's fetch (which
 * ignores them) times out on every URL.
 */
function npmViewVersion(registry: string): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(
			'npm',
			['view', PKG, 'version', '--registry', registry],
			{ timeout: NPM_CLI_TIMEOUT_MS, env: process.env },
			(error, stdout) => {
				if (error) {
					reject(new Error(error.killed || error.signal ? 'timeout' : error.message.split('\n')[0] || 'npm view failed'));
					return;
				}
				const version = String(stdout).trim().split(/\s+/).pop() || '';
				if (!/^\d+\.\d+\.\d+/.test(version)) {
					reject(new Error('unparseable output'));
					return;
				}
				resolve(version);
			},
		);
	});
}

/** host:port of the configured proxy, with credentials and scheme stripped. */
function proxyHint(): string | undefined {
	for (const key of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
		const value = process.env[key];
		if (!value) continue;
		try {
			const url = new URL(value.includes('://') ? value : `http://${value}`);
			return url.port ? `${url.hostname}:${url.port}` : url.hostname;
		} catch {
			return 'configured';
		}
	}
	return undefined;
}

/**
 * A completely custom detection endpoint: any URL answering with either
 * `{ version }` (an npm `--registry/latest` document or a raw package.json) or a
 * GitHub-style `[{ name: "v3.3.22" }]` tag list. Tried before the built-in sources;
 * if it fails they still apply, so a stale private mirror cannot brick the check.
 */
function customUrl(): string | undefined {
	const value = (process.env.TMUX_WEB_UPDATE_URL || '').trim();
	return value ? value : undefined;
}

/**
 * Which sources to try, in order. `TMUX_WEB_UPDATE_SOURCE` narrows it:
 * `auto` (default) tries everything, `npm` / `mirror` pin one registry, `github`
 * means "the repository first, then its API".
 */
/** The built-in fetch sources (custom and the npm CLI are handled separately). */
type BuiltinSource = FetchSource;

function sourceOrder(): BuiltinSource[] {
	const setting = (process.env.TMUX_WEB_UPDATE_SOURCE || 'auto').trim().toLowerCase();
	if (setting === 'npm') return ['npm'];
	if (setting === 'mirror') return ['mirror'];
	if (setting === 'github' || setting === 'github-raw' || setting === 'github-api') return ['github-raw', 'github-api'];
	return ['npm', 'mirror', 'github-raw', 'github-api'];
}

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
			timeout: SOURCE_TIMEOUT_MS,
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

/** The last successful probe, reused when the UI starts an upgrade. */
let lastProbe: { at: number; source: UpdateSource; latest: string } | null = null;

async function fetchVersion(source: UpdateSource, url: string): Promise<string> {
	let response: Response;
	try {
		response = await fetch(url, {
			headers: { accept: 'application/json', 'user-agent': PKG },
			signal: AbortSignal.timeout(SOURCE_TIMEOUT_MS),
		});
	} catch (error) {
		const name = error instanceof Error ? error.name : '';
		throw new Error(name === 'TimeoutError' ? 'timeout' : error instanceof Error ? error.message : String(error));
	}
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	const body = (await response.json().catch(() => null)) as unknown;
	// A tag list (GitHub, or any custom endpoint shaped like it).
	if (Array.isArray(body)) {
		const versions = body
			.map((tag) => (tag && typeof tag === 'object' ? String((tag as { name?: unknown }).name ?? '') : ''))
			.filter((name) => /^v\d/.test(name))
			.map((name) => name.slice(1));
		if (versions.length === 0) throw new Error('no release tags');
		return versions.reduce((best, candidate) => (compareVersions(candidate, best) > 0 ? candidate : best));
	}
	// A document carrying `version` (npm `…/latest`, a raw package.json, or custom).
	const version = (body as { version?: unknown } | null)?.version;
	if (typeof version !== 'string' || !version.trim()) throw new Error('no version field');
	return version.trim();
}

/** Try each configured source in turn; the first answer wins. */
async function resolveLatest(): Promise<{ source: UpdateSource; version: string } | { error: string }> {
	const failures: string[] = [];
	const custom = customUrl();
	if (custom) {
		// Asked for explicitly, so it is tried first; a failure falls through to the
		// built-in sources rather than leaving the user with no answer at all.
		try {
			const version = await fetchVersion('custom', custom);
			lastProbe = { at: Date.now(), source: 'custom', latest: version };
			return { source: 'custom', version };
		} catch (cause) {
			failures.push(`custom: ${cause instanceof Error ? cause.message : String(cause)}`);
		}
	}
	for (const source of sourceOrder()) {
		try {
			const version = await fetchVersion(source, SOURCE_URLS[source]);
			lastProbe = { at: Date.now(), source, latest: version };
			return { source, version };
		} catch (cause) {
			failures.push(`${NAME[source]}: ${cause instanceof Error ? cause.message : String(cause)}`);
		}
	}
	// Nothing answered over fetch - most often a proxy that only the npm CLI knows
	// about, or a network that only allows the registry. Try `npm view` last.
	for (const entry of NPM_CLI_REGISTRIES) {
		try {
			const version = await npmViewVersion(entry.registry);
			lastProbe = { at: Date.now(), source: entry.source, latest: version };
			return { source: entry.source, version };
		} catch (cause) {
			failures.push(`${NAME[entry.source]}: ${cause instanceof Error ? cause.message : String(cause)}`);
		}
	}
	return { error: failures.join('; ') || 'no update source configured' };
}

export async function checkUpdate(): Promise<UpdateStatus> {
	const current = currentVersion();
	const mode = updateMode();
	const resolved = await resolveLatest();
	const latest = 'version' in resolved ? resolved.version : null;
	const proxy = proxyHint();
	return {
		current,
		latest,
		hasUpdate: Boolean(latest && compareVersions(latest, current) > 0),
		canSelfUpdate: mode === 'npm',
		mode,
		...(latest && 'source' in resolved ? { source: resolved.source } : {}),
		...(proxy ? { proxy } : {}),
		...('error' in resolved
			? {
					error: `Could not reach any update source. Behind a proxy, set HTTPS_PROXY (npm fallback supports it), or point TMUX_WEB_UPDATE_URL at a reachable endpoint. (${resolved.error})`,
				}
			: {}),
	};
}

/**
 * Run the upgrade in a detached shell so it survives the restart it triggers, and
 * return immediately: the hub is about to be replaced on disk and restarted.
 *
 * The install target follows the source that produced the version: a registry gets
 * `pkg@latest` (plus `--registry` for the mirror), GitHub gets the tagged commit.
 */
export function startSelfUpdate(opts: { force?: boolean } = {}): { latest: string | null; source: UpdateSource; proxy?: string } {
	if (updateMode() !== 'npm' && opts.force !== true) {
		// A linked install is a symlink into a checkout: installing the published
		// package would silently stop using those sources. Refuse unless the caller
		// has said, explicitly, that this is what they want.
		throw new Error(
			'self-update would replace a linked development install; pass force to install the published package instead',
		);
	}
	const recent = lastProbe && Date.now() - lastProbe.at < VERSION_REUSE_MS ? lastProbe : null;
	const source: UpdateSource = recent?.source ?? 'npm';
	const latest = recent?.latest ?? null;
	// A custom endpoint only told us the version; where to install from is derived from
	// the source that answered, and a custom URL gives nothing to derive from.
	const target =
		source === 'github-raw' || source === 'github-api' ? `github:${REPO}#v${latest}` : `${PKG}@latest`;
	const registry = source === 'mirror' || source === 'npm-cli-mirror' ? ` --registry=${MIRROR_REGISTRY}` : '';
	const script = [
		`npm install -g ${target}${registry}`,
		// Detached from this unit on purpose: restarting the service would otherwise
		// kill the upgrade halfway through.
		'systemd-run --on-active=8 --unit=tw-ui-upgrade systemctl restart tmux-weblink || systemctl restart tmux-weblink',
	].join(' && ');
	const child = spawn('bash', ['-lc', script], { detached: true, stdio: 'ignore' });
	child.unref();
	const proxy = proxyHint();
	return { latest, source, ...(proxy ? { proxy } : {}) };
}
