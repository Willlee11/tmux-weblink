import { execFile, execFileSync, spawn } from 'node:child_process';
import { appendFileSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { atomicWriteFileSync } from './atomicWrite.js';
import { getDataRoot } from './state-paths.js';

const require = createRequire(import.meta.url);

const PKG = 'tmux-weblink';
const REPO = 'Willlee11/tmux-weblink';
const NPM_REGISTRY = 'https://registry.npmjs.org';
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
	/**
	 * Where the upgrade would install from - the registry that answered the check, or
	 * the github spec. Shown before the upgrade runs, because detection and install are
	 * supposed to use the same origin and the user should be able to see which.
	 */
	installFrom?: string;
	error?: string;
};

const SOURCE_URLS: Record<BuiltinSource, string> = {
	npm: `${NPM_REGISTRY}/${PKG}/latest`,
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

/** How far an upgrade got; the UI polls this instead of guessing. */
export type UpdatePhase = 'idle' | 'installing' | 'restarting' | 'done' | 'failed';

export type UpdateState = {
	phase: UpdatePhase;
	from?: string;
	to?: string;
	startedAt?: string;
	/** Where this upgrade installed from (registry or github spec), for the log view. */
	installFrom?: string;
	/** When the restart was handed to systemd; the stale check measures from here. */
	restartingAt?: string;
	finishedAt?: string;
	error?: string;
};

/** The unit the hub runs under; the updater restarts exactly this one. */
const UNIT = 'tmux-weblink';

/**
 * Which systemd bus owns this deployment: `--user` or the system bus.
 *
 * Guessing wrong is fatal for the upgrade: `systemd-run` on the wrong bus reports
 * "Unit tmux-weblink.service not found" (status=5/NOTINSTALLED) and the service is
 * never restarted, which used to leave the phase at "restarting" forever.
 *
 * The probe asks `systemctl show -p LoadState`, not `is-active`: show exits 0 even
 * for a unit that does not exist and prints `LoadState=not-found`, whereas is-active
 * exits non-zero for a unit that is merely stopped - which would have classified a
 * stopped-but-installed user unit as system. The system bus is the default because
 * this is a root-run service on the hosts we ship to.
 */
export function serviceScope(): 'user' | 'system' {
	const loaded = (args: string[]): boolean => {
		try {
			const out = execFileSync('systemctl', args, {
				timeout: 3000,
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'ignore'],
			});
			// Only a loaded unit can be restarted; "masked" or "not-found" means this
			// bus does not own the service.
			return /LoadState=loaded/.test(String(out));
		} catch {
			// No systemctl (not systemd), or no reachable bus: treat as missing.
			return false;
		}
	};
	if (loaded(['--user', 'show', '-p', 'LoadState', UNIT])) return 'user';
	if (loaded(['show', '-p', 'LoadState', UNIT])) return 'system';
	return 'system';
}

function stateFile(): string {
	return path.join(getDataRoot(), 'update-state.json');
}

/** Where the upgrade writes npm's output; the UI points the user at it. */
export function updateLogFile(): string {
	return path.join(getDataRoot(), 'update.log');
}

/**
 * The last lines of the upgrade log, for the failure view: enough to see why npm
 * refused without ssh-ing into the box. Capped so a runaway log cannot fill the page.
 */
export function readUpdateLogTail(maxLines = 20, maxChars = 4000): string {
	let text: string;
	try {
		text = readFileSync(updateLogFile(), 'utf8');
	} catch {
		return '';
	}
	const tail = text.trimEnd().split('\n').slice(-maxLines).join('\n');
	return tail.length > maxChars ? tail.slice(-maxChars) : tail;
}

function readStateFile(): UpdateState {
	try {
		const raw = JSON.parse(readFileSync(stateFile(), 'utf8')) as UpdateState;
		if (raw && typeof raw.phase === 'string') return raw;
	} catch {
		/* no upgrade has run yet */
	}
	return { phase: 'idle' };
}

function writeStateFile(state: UpdateState): void {
	try {
		atomicWriteFileSync(stateFile(), `${JSON.stringify(state)}\n`, 0o600);
	} catch {
		/* a missing data dir must not break the upgrade itself */
	}
}

/**
 * A restart that was scheduled but never happened (wrong bus, missing timer) left the
 * phase at "restarting" with nothing to move it: the hub keeps running, the version
 * never changes, and the UI waits forever. After this long it is reported as failed so
 * the user can retry.
 */
const STALE_RESTART_MS = 15 * 60_000;

let reconciled = false;

/**
 * Did the upgrade described by this state actually land?
 *
 * The target version is the strong signal, but it is not always known: an upgrade
 * started from a stale (or absent) version probe recorded `to: null`, and a state file
 * that cannot say what it was installing used to be unreconcilable - the install worked,
 * the service restarted, and the UI sat at "restarting" forever. In that case the
 * version *having changed* is the evidence.
 */
function upgradeArrived(state: UpdateState, current: string): boolean {
	if (state.to) return current === state.to;
	return Boolean(state.from) && current !== state.from;
}

/**
 * What the stored state should become, given the version now running.
 *
 * Pure and exported so the decisions can be tested without touching a package.json:
 * the callers pass currentVersion().
 *  - landed (target reached, or the version moved when there was no target) -> done
 *  - still "restarting" long after the timer should have fired, and not landed -> failed
 *  - anything else -> unchanged (a restart may simply still be in flight)
 */
export function reconcileAgainstVersion(state: UpdateState, current: string, now = Date.now()): UpdateState {
	const inFlight = state.phase === 'installing' || state.phase === 'restarting';
	if (!inFlight) return state;
	if (upgradeArrived(state, current)) {
		return { ...state, phase: 'done', finishedAt: new Date().toISOString(), error: undefined };
	}
	if (state.phase === 'restarting') {
		// The clock starts when the restart was scheduled; older state files only have
		// startedAt, which is a safe fallback (it is never later than the restart).
		const since = Date.parse(String(state.restartingAt ?? state.startedAt ?? ''));
		if (Number.isFinite(since) && now - since >= STALE_RESTART_MS) {
			return {
				...state,
				phase: 'failed',
				finishedAt: new Date().toISOString(),
				error: 'restart never happened (stale)',
			};
		}
	}
	return state;
}

/** The stored state, reconciled against the version this process is running. */
function reconcileStoredState(): UpdateState {
	const state = readStateFile();
	const next = reconcileAgainstVersion(state, currentVersion());
	if (next !== state) writeStateFile(next);
	return next;
}

/**
 * After a restart the stored phase is stale: if the version now running is the one
 * the upgrade was installing, it worked. Runs once per process.
 */
function reconcileState(): void {
	if (reconciled) return;
	reconciled = true;
	reconcileStoredState();
}

export function readUpdateState(): UpdateState {
	reconcileState();
	// Every read re-checks: a restart that was scheduled and never happened has to
	// expire even when the boot-time pass already ran (the upgrade can be started by
	// this very process).
	return reconcileStoredState();
}

/**
 * Called once at startup, before anything reads the state: an upgrade that finished
 * while we were down is only visible as "the version we are running is the target".
 */
export function reconcileUpdateStateOnStart(): void {
	reconcileState();
	reconcileStoredState();
}

export function writeUpdateState(patch: Partial<UpdateState>): UpdateState {
	reconcileState();
	const next = { ...readStateFile(), ...patch };
	writeStateFile(next);
	return next;
}

/**
 * The detached script that performs the install. It is a Node file in the data
 * directory, so the JSON it writes is escaped by JSON.stringify rather than by shell
 * quoting - and it can capture npm's output for the failure message.
 */
/**
 * The detached script that performs the install.
 *
 * Two rules, both learned the hard way:
 *  - it is built line by line (never as one big template with embedded strings), and
 *    any newline the generated code needs is written as String.fromCharCode(10), so
 *    no amount of escaping in this file can corrupt it;
 *  - it is syntax-checked with `node --check` before anything runs, because a broken
 *    updater is worse than no updater.
 */
/** The updater's source. Exported so a test can prove it parses without running it. */
export function buildUpgradeScript(
	spec: string,
	registry: string | null,
	from: string,
	to: string | null,
	scope: 'user' | 'system' = 'system',
	origin?: { source: string; installFrom: string },
): string {
	const nl = 'String.fromCharCode(10)';
	const lines = [
		'// Generated by tmux-weblink: one upgrade, run detached from the service unit.',
		"import { spawn } from 'node:child_process';",
		"import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';",
		'',
		`const statePath = ${JSON.stringify(stateFile())};`,
		`const logPath = ${JSON.stringify(updateLogFile())};`,
		`const spec = ${JSON.stringify(spec)};`,
		`const registry = ${JSON.stringify(registry ?? null)};`,
		// The bus is decided by the running service (see serviceScope) and baked in here:
		// the detached script has no way to ask again, and guessing was what broke
		// upgrades on hosts where the unit lives on the user bus.
		`const scope = ${JSON.stringify(scope)};`,
		`const timedArgs = ${JSON.stringify(
			scope === 'user'
				? ['--user', '--collect', '--on-active=8', '--unit=tw-ui-upgrade', 'systemctl', '--user', 'restart', UNIT]
				: ['--collect', '--on-active=8', '--unit=tw-ui-upgrade', 'systemctl', 'restart', UNIT],
		)};`,
		`const restartArgs = ${JSON.stringify(scope === 'user' ? ['--user', 'restart', UNIT] : ['restart', UNIT])};`,
		'',
		'function log(text) {',
		'  try { appendFileSync(logPath, text + ' + nl + '); } catch {}',
		'}',
		'',
		'function patch(next) {',
		'  let state = {};',
		"  try { state = JSON.parse(readFileSync(statePath, 'utf8')); } catch {}",
		'  Object.assign(state, next);',
		'  writeFileSync(statePath, JSON.stringify(state) + ' + nl + ');',
		'}',
		'',
		`patch({ phase: 'installing', from: ${JSON.stringify(from)}, to: ${JSON.stringify(to)}, startedAt: ${JSON.stringify(new Date().toISOString())}${origin ? `, installFrom: ${JSON.stringify(origin.installFrom)}` : ''} });`,
		// First line of the log: which registry this install uses and why. Detection and
		// install have to agree, and when an upgrade goes wrong this is the answer to
		// "which registry did it actually talk to?".
		origin
			? `log(${JSON.stringify(`installing ${spec} from ${origin.installFrom} (detected via ${origin.source})`)});`
			: "log('updater started: npm install -g ' + spec);",
		"const args = ['install', '-g', spec];",
		"if (registry) args.push('--registry', registry);",
		"log('running: npm ' + args.join(' '));",
		"const child = spawn('npm', args, { stdio: ['ignore', 'pipe', 'pipe'] });",
		"let output = '';",
		'const collect = (chunk) => {',
		'  const text = String(chunk);',
		'  output += text;',
		'  log(text);',
		'};',
		"child.stdout.on('data', collect);",
		"child.stderr.on('data', collect);",
		"child.on('error', (error) => {",
		'  const message = String(error && error.message ? error.message : error).slice(-200);',
		"  log('failed to start npm: ' + message);",
		"  patch({ phase: 'failed', finishedAt: new Date().toISOString(), error: message });",
		'  process.exit(1);',
		'});',
		"child.on('close', (code) => {",
		'  if (code !== 0) {',
		"    const message = output.trim().slice(-200) || ('npm install failed with code ' + code);",
		"    log('npm install failed: ' + message);",
		"    patch({ phase: 'failed', finishedAt: new Date().toISOString(), error: message });",
		'    process.exit(1);',
		'  }',
		"  patch({ phase: 'restarting', restartingAt: new Date().toISOString() });",
		"  log('install finished, scheduling the restart on the ' + scope + ' bus');",
		'  // An on-active timer, so the restart happens after this process is gone. stdio is',
		'  // ignored, so a failure is only visible as an exit code: a missing unit or the',
		'  // wrong bus must still end up as a failed phase, or the UI waits forever.',
		'  // `--collect` drops the timer unit afterwards, so a leftover unit cannot make the',
		'  // next upgrade fail.',
		'  function fail(message) {',
		'    log(message);',
		"    patch({ phase: 'failed', finishedAt: new Date().toISOString(), error: message });",
		'  }',
		'  function restartNow(reason) {',
		"    log('falling back to an immediate restart: ' + reason);",
		"    const direct = spawn('systemctl', restartArgs, { detached: true, stdio: 'ignore' });",
		"    direct.on('error', (error) => {",
		"      fail('restart failed: ' + String(error && error.message ? error.message : error).slice(-200));",
		'    });',
		"    direct.on('close', (code) => { if (code !== 0) fail('restart failed with code ' + code); });",
		'    direct.unref();',
		'  }',
		"  const timed = spawn('systemd-run', timedArgs, { detached: true, stdio: 'ignore' });",
		"  timed.on('error', (error) => {",
		'    restartNow(' + "'systemd-run could not start: ' + String(error && error.message ? error.message : error).slice(-200)" + ');',
		'  });',
		"  timed.on('close', (code) => {",
		'    // systemd-run exits 0 once the timer is enqueued.',
		"    if (code !== 0) restartNow('systemd-run exited with code ' + code);",
		'  });',
		'  timed.unref();',
		'});',
		'',
	];
	return lines.join('\n');
}

function writeUpgradeScript(
	dataRoot: string,
	spec: string,
	registry: string | null,
	from: string,
	to: string | null,
	scope: 'user' | 'system',
	origin: { source: UpdateSource; installFrom: string },
): string {
	const scriptPath = path.join(dataRoot, 'update-run.mjs');
	const script = buildUpgradeScript(spec, registry, from, to, scope, origin);
	writeFileSync(scriptPath, script, { mode: 0o700 });
	// Never hand a broken script to a detached process: it would fail unobserved.
	try {
		execFileSync(process.execPath, ['--check', scriptPath], { timeout: 5000, stdio: 'pipe' });
	} catch (cause) {
		const error =
			cause && typeof cause === 'object' && 'stderr' in cause
				? String((cause as { stderr?: unknown }).stderr ?? '').trim().slice(0, 200)
				: cause instanceof Error
					? cause.message
					: String(cause);
		throw new Error(`generated updater script is invalid: ${error || 'node --check failed'}`);
	}
	return scriptPath;
}

/** Registries the npm CLI fallback tries, in order. */
const NPM_CLI_REGISTRIES: { source: UpdateSource; registry: string }[] = [
	{ source: 'npm-cli', registry: NPM_REGISTRY },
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

/**
 * The version sitting on disk *now*.
 *
 * `currentVersion()` reads through `require`, so Node caches it: that value is the
 * version this process started with. After an upgrade the two differ until the
 * service restarts - exactly the situation a silent restart failure leaves behind,
 * so the UI can show "installed, not running yet" instead of looking stale.
 */
export function diskVersion(): string {
	try {
		const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: unknown };
		return typeof pkg.version === 'string' ? pkg.version : currentVersion();
	} catch {
		return currentVersion();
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
		...(latest && 'source' in resolved ? { installFrom: installFromLabel(installTargetFor(resolved.source, latest)) } : {}),
		...(proxy ? { proxy } : {}),
		...('error' in resolved
			? {
					error: `Could not reach any update source. Behind a proxy, set HTTPS_PROXY (npm fallback supports it), or point TMUX_WEB_UPDATE_URL at a reachable endpoint. (${resolved.error})`,
				}
			: {}),
	};
}

/**
 * What to install, and from where.
 *
 * Detection and installation must use the same registry: a machine whose `.npmrc`
 * points at a company mirror would otherwise be told there is a new version by
 * registry.npmjs.org and then install `pkg@latest` from the mirror, which may not have
 * it yet - the upgrade installs an old build or fails outright, and the version check
 * afterwards looks like a lie.
 *
 * GitHub sources install a tagged commit (`github:owner/repo#vX`), which carries its own
 * origin, and a custom TMUX_WEB_UPDATE_URL only reports a version - nothing to derive a
 * registry from, so those keep the CLI default (npmjs.org) and say so in the log.
 */
export function installTargetFor(source: UpdateSource, latest: string | null): { spec: string; registry: string | null } {
	if (source === 'github-raw' || source === 'github-api') {
		return { spec: `github:${REPO}#v${latest}`, registry: null };
	}
	if (source === 'mirror' || source === 'npm-cli-mirror') {
		return { spec: `${PKG}@latest`, registry: MIRROR_REGISTRY };
	}
	if (source === 'custom') {
		return { spec: `${PKG}@latest`, registry: null };
	}
	// Every registry-backed source (npm, npm-cli) pins the public registry explicitly.
	return { spec: `${PKG}@latest`, registry: NPM_REGISTRY };
}

/** How the install target reads in the log: registry, or the github spec. */
function installFromLabel(target: { spec: string; registry: string | null }): string {
	return target.registry ?? (target.spec.startsWith('github:') ? target.spec : 'the default npm registry');
}

/**
 * Run the upgrade in a detached shell so it survives the restart it triggers, and
 * return immediately: the hub is about to be replaced on disk and restarted.
 *
 * The install target follows the source that produced the version: a registry gets
 * `pkg@latest` (plus `--registry` for the mirror), GitHub gets the tagged commit.
 */
export async function startSelfUpdate(opts: { force?: boolean } = {}): Promise<{
	latest: string | null;
	source: UpdateSource;
	proxy?: string;
	/** Where this upgrade will fetch the package from, for the progress view. */
	installFrom?: string;
}> {
	if (updateMode() !== 'npm' && opts.force !== true) {
		// A linked install is a symlink into a checkout: installing the published
		// package would silently stop using those sources. Refuse unless the caller
		// has said, explicitly, that this is what they want.
		throw new Error(
			'self-update would replace a linked development install; pass force to install the published package instead',
		);
	}
	// The version has to be known *here*, not remembered: a stale (or absent) probe used
	// to leave `to: null` in the state file, and the check after the restart - which
	// compares that target with the version now running - could never say "done". The
	// install worked, the service restarted, and the UI stayed at "restarting" forever.
	const recent = lastProbe && Date.now() - lastProbe.at < VERSION_REUSE_MS ? lastProbe : null;
	let source: UpdateSource = recent?.source ?? 'npm';
	let latest: string | null = recent?.latest ?? null;
	if (!latest) {
		const status = await checkUpdate();
		if (!status.latest) {
			// Nothing to install: fail loudly instead of writing a state file that cannot
			// be reconciled later.
			const detail = status.error || 'no update source answered';
			const message = `could not determine the version to install (${detail})`;
			writeUpdateState({ phase: 'failed', finishedAt: new Date().toISOString(), error: message });
			try {
				appendFileSync(updateLogFile(), `${message}\n`);
			} catch {
				/* the log is best effort */
			}
			throw new Error(message);
		}
		latest = status.latest;
		source = status.source ?? 'npm';
	}
	const target = installTargetFor(source, latest);
	const dataRoot = getDataRoot();
	// Record the intent before anything runs: the UI polls this file, and the version
	// check after the restart reconciles it to 'done'.
	const from = currentVersion();
	writeUpdateState({ phase: 'installing', from, to: latest ?? undefined, startedAt: new Date().toISOString(), finishedAt: undefined, error: undefined });
	let scriptPath: string;
	try {
		scriptPath = writeUpgradeScript(dataRoot, target.spec, target.registry, from, latest, serviceScope(), {
			source,
			installFrom: installFromLabel(target),
		});
	} catch (cause) {
		const message = cause instanceof Error ? cause.message : String(cause);
		writeUpdateState({ phase: 'failed', finishedAt: new Date().toISOString(), error: message });
		try {
			appendFileSync(updateLogFile(), `could not prepare the upgrade: ${message}\n`);
		} catch {
			/* the log is best effort */
		}
		throw new Error(`could not prepare the upgrade: ${message}`);
	}
	// Detached from this unit on purpose: restarting the service would otherwise kill
	// the upgrade halfway through. stdio is ignored, so a failure to start has to be
	// observed here or it disappears.
	const child = spawn(process.execPath, [scriptPath], { detached: true, stdio: 'ignore' });
	child.on('error', (error: Error) => {
		const message = error instanceof Error ? error.message : String(error);
		writeUpdateState({ phase: 'failed', finishedAt: new Date().toISOString(), error: `could not start the updater: ${message}` });
		try {
			appendFileSync(updateLogFile(), `could not start the updater: ${message}\n`);
		} catch {
			/* the log is best effort */
		}
	});
	child.unref();
	const proxy = proxyHint();
	return { latest, source, installFrom: installFromLabel(target), ...(proxy ? { proxy } : {}) };
}
