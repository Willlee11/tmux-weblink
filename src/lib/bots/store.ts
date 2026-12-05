import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync, appendFileSync, copyFileSync } from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { getDataRoot } from '../state-paths.js';
import type { BotEvent, BotInstance, Template, TemplateManifest } from './types.js';

/** Filesystem store for bot templates, instances, event logs and the internal API token. */
export class BotStore {
	readonly root: string;
	private instancesFile: string;
	private instances: Map<string, BotInstance> = new Map();
	readonly token: string;

	constructor(root?: string) {
		// Templates are user content, so the location can be pinned independently of
		// the dev/prod data root (TMUX_WEB_BOTS_DIR) and always lives outside the
		// npm package: reinstalling or upgrading never touches it.
		this.root = root || process.env.TMUX_WEB_BOTS_DIR || path.join(getDataRoot(), 'bots');
		mkdirSync(this.root, { recursive: true, mode: 0o700 });
		mkdirSync(path.join(this.root, 'templates'), { recursive: true, mode: 0o700 });
		mkdirSync(path.join(this.root, 'templates', '.history'), { recursive: true, mode: 0o700 });
		mkdirSync(path.join(this.root, 'instances'), { recursive: true, mode: 0o700 });
		this.instancesFile = path.join(this.root, 'instances.json');
		this.loadInstances();
		this.token = this.loadOrCreateToken();
	}

	// ── token ────────────────────────────────────────────────────────────────
	private loadOrCreateToken(): string {
		const file = path.join(this.root, 'api-token');
		if (existsSync(file)) {
			const value = readFileSync(file, 'utf8').trim();
			if (value) return value;
		}
		const token = randomBytes(24).toString('hex');
		writeFileSync(file, token, { mode: 0o600 });
		return token;
	}

	// ── templates ───────────────────────────────────────────────────────────
	readonly templatesDir = (): string => path.join(this.root, 'templates');

	listTemplates(): Template[] {
		const dir = this.templatesDir();
		if (!existsSync(dir)) return [];
		const out: Template[] = [];
		for (const name of readdirSync(dir)) {
			if (!name.endsWith('.json')) continue;
			try {
				const t = JSON.parse(readFileSync(path.join(dir, name), 'utf8')) as Template;
				if (t && t.id && t.manifest) out.push(t);
			} catch {
				/* ignore broken file */
			}
		}
		return out.sort((a, b) => a.manifest.name.localeCompare(b.manifest.name));
	}

	getTemplate(id: string): Template | null {
		const file = path.join(this.templatesDir(), `${id}.json`);
		if (!existsSync(file)) return null;
		try {
			return JSON.parse(readFileSync(file, 'utf8')) as Template;
		} catch {
			return null;
		}
	}

	saveTemplate(input: { id?: string; manifest: TemplateManifest }): Template {
		const now = new Date().toISOString();
		const id = input.id || `${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
		const existing = this.getTemplate(id);
		if (existing) this.snapshotTemplate(path.join(this.templatesDir(), `${id}.json`), id);
		const template: Template = {
			id,
			manifest: { ...input.manifest, schema: 1 },
			createdAt: existing?.createdAt || now,
			updatedAt: now,
		};
		writeFileSync(path.join(this.templatesDir(), `${id}.json`), JSON.stringify(template, null, 2), { mode: 0o600 });
		return template;
	}

	deleteTemplate(id: string): boolean {
		const file = path.join(this.templatesDir(), `${id}.json`);
		if (!existsSync(file)) return false;
		this.snapshotTemplate(file, id);
		rmSync(file);
		return true;
	}

	/** Copy the current template into .history/<id>/ so an edit or delete is recoverable. */
	private snapshotTemplate(file: string, id: string): void {
		try {
			const dir = path.join(this.templatesDir(), '.history', id);
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			// Two edits in the same millisecond must not overwrite one another, and the
			// counter keeps the directory in chronological order (plain "-10" would sort
			// before "-2").
			const base = new Date().toISOString().replace(/[:.]/g, '-');
			let stamp = '';
			for (let n = 1; n < 1000; n++) {
				const candidate = `${base}-${String(n).padStart(3, '0')}`;
				if (!existsSync(path.join(dir, `${candidate}.json`))) {
					stamp = candidate;
					break;
				}
			}
			if (!stamp) return;
			copyFileSync(file, path.join(dir, `${stamp}.json`));
			const files = readdirSync(dir).sort();
			for (const old of files.slice(0, Math.max(0, files.length - 10))) rmSync(path.join(dir, old), { force: true });
		} catch {
			/* history is best effort */
		}
	}

	listTemplateHistory(id: string): string[] {
		const dir = path.join(this.templatesDir(), '.history', id);
		if (!existsSync(dir)) return [];
		return readdirSync(dir).sort();
	}

	// ── instances ───────────────────────────────────────────────────────────
	private loadInstances(): void {
		if (!existsSync(this.instancesFile)) return;
		try {
			const raw = JSON.parse(readFileSync(this.instancesFile, 'utf8')) as BotInstance[];
			for (const inst of raw) this.instances.set(inst.id, inst);
		} catch {
			/* ignore */
		}
	}

	private persistInstances(): void {
		writeFileSync(this.instancesFile, JSON.stringify([...this.instances.values()], null, 2), { mode: 0o600 });
	}

	listInstances(): BotInstance[] {
		return [...this.instances.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
	}

	getInstance(id: string): BotInstance | null {
		return this.instances.get(id) || null;
	}

	saveInstance(inst: BotInstance): void {
		inst.updatedAt = new Date().toISOString();
		this.instances.set(inst.id, inst);
		this.persistInstances();
	}

	deleteInstance(id: string): void {
		this.instances.delete(id);
		this.persistInstances();
		rmSync(this.instanceDir(id), { recursive: true, force: true });
	}

	instanceDir(id: string): string {
		return path.join(this.root, 'instances', id);
	}

	agentDir(id: string): string {
		return path.join(this.instanceDir(id), 'agent');
	}

	sessionsDir(id: string): string {
		return path.join(this.instanceDir(id), 'sessions');
	}

	appendEvent(id: string, event: BotEvent): void {
		try {
			mkdirSync(this.instanceDir(id), { recursive: true, mode: 0o700 });
			appendFileSync(path.join(this.instanceDir(id), 'events.jsonl'), `${JSON.stringify(event)}\n`, { mode: 0o600 });
		} catch {
			/* logging must never break the bot */
		}
	}

	readEvents(id: string, limit = 2000): BotEvent[] {
		const file = path.join(this.instanceDir(id), 'events.jsonl');
		if (!existsSync(file)) return [];
		const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
		const slice = lines.slice(-limit);
		const out: BotEvent[] = [];
		for (const line of slice) {
			try {
				out.push(JSON.parse(line) as BotEvent);
			} catch {
				/* skip */
			}
		}
		return out;
	}

	newId(): string {
		return randomUUID();
	}
}

let store: BotStore | null = null;
export function getBotStore(): BotStore {
	if (!store) store = new BotStore();
	return store;
}
