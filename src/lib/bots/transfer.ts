import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { BotStore } from './store.js';
import type { Template, TemplateManifest } from './types.js';

const MAX_FILE_BYTES = 512 * 1024;

export type BotsBundle = {
	schema: 1;
	exportedAt: string;
	templates: Template[];
	/** Library files, keyed by path relative to <bots>/library. */
	library: Record<string, string>;
};

function walkFiles(dir: string, rel = ''): string[] {
	if (!existsSync(dir)) return [];
	const out: string[] = [];
	for (const entry of readdirSync(dir)) {
		if (entry.startsWith('.')) continue;
		const full = path.join(dir, entry);
		const relPath = rel ? `${rel}/${entry}` : entry;
		const info = statSync(full);
		if (info.isDirectory()) out.push(...walkFiles(full, relPath));
		else if (info.size <= MAX_FILE_BYTES) out.push(relPath);
	}
	return out;
}

/** Templates plus the library resources they can reference (skills, prompts, mcp, extensions). */
export function exportBots(store: BotStore): BotsBundle {
	const libraryDir = path.join(store.root, 'library');
	const library: Record<string, string> = {};
	for (const relPath of walkFiles(libraryDir)) {
		try {
			library[relPath] = readFileSync(path.join(libraryDir, relPath), 'utf8');
		} catch {
			/* skip unreadable */
		}
	}
	return {
		schema: 1,
		exportedAt: new Date().toISOString(),
		templates: store.listTemplates(),
		library,
	};
}

export type ImportResult = { templates: number; files: number; skipped: number };

/**
 * Restore a bundle. Library files are only written when missing unless
 * `overwriteLibrary` is set, so importing on a machine that already has newer
 * shared skills does not silently revert them.
 */
export function importBots(
	store: BotStore,
	bundle: BotsBundle,
	options: { overwriteLibrary?: boolean } = {},
): ImportResult {
	if (!bundle || bundle.schema !== 1) throw new Error('unsupported bundle');
	const libraryDir = path.join(store.root, 'library');
	let files = 0;
	let skipped = 0;
	for (const [relPath, content] of Object.entries(bundle.library || {})) {
		const target = path.join(libraryDir, relPath);
		if (existsSync(target) && !options.overwriteLibrary) {
			skipped += 1;
			continue;
		}
		mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
		writeFileSync(target, content, { mode: 0o600 });
		files += 1;
	}
	let templates = 0;
	for (const template of bundle.templates || []) {
		if (!template || !template.manifest || typeof template.manifest.name !== 'string') continue;
		store.saveTemplate({ id: template.id, manifest: template.manifest as TemplateManifest });
		templates += 1;
	}
	return { templates, files, skipped };
}
