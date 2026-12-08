import type { TemplateManifest } from '../lib/bots/types.js';

/**
 * The values the template editor collects. Kept separate from the manifest so the
 * merge below can be tested without a DOM.
 */
export type TemplateFormValues = {
	name: string;
	description: string;
	system: string;
	skills: string[];
	extensions: string[];
	prompts: string[];
	packagesText: string;
	mcpServers?: Record<string, unknown>;
	allow: string[];
	denyText: string;
	model?: { provider: string; id: string; thinking?: string };
	runtimeMode: string;
	projectResources: 'ignore' | 'inherit';
	orchestrator: boolean;
};

function splitLines(value: string): string[] {
	return value
		.split('\n')
		.map((entry) => entry.trim())
		.filter(Boolean);
}

/**
 * Build the manifest to save.
 *
 * It starts from the manifest the template already has, so everything the form does
 * not edit - `seedVersion`, `childRuntimeMode`, `appendSystem`, `binaryPath`, `meta`
 * and any field a future version adds - survives an edit in the UI. Losing
 * `seedVersion` was particularly bad: the next start saw version 0, decided the
 * bundled revision was newer and overwrote the template the user had just saved.
 *
 * Fields the user cleared are removed rather than left at their old value.
 */
export function buildTemplateManifest(
	existing: TemplateManifest | null | undefined,
	values: TemplateFormValues,
): TemplateManifest {
	const base = (existing ?? {}) as Partial<TemplateManifest>;
	const manifest: TemplateManifest = { ...base, schema: 1, name: base.name ?? '' };
	const record = manifest as Record<string, unknown>;
	const put = (key: string, value: unknown): void => {
		if (value === undefined || value === '' || value === false) delete record[key];
		else record[key] = value;
	};
	const putList = (key: string, list: string[]): void => {
		if (list.length) record[key] = list;
		else delete record[key];
	};

	manifest.name = values.name.trim() || 'bot';
	put('description', values.description.trim());
	put('system', values.system.trim());
	putList('skills', values.skills);
	putList('extensions', values.extensions);
	putList('prompts', values.prompts);
	putList('packages', splitLines(values.packagesText));
	put('mcp', values.mcpServers ? { mcpServers: values.mcpServers } : undefined);

	const deny = values.denyText
		.split(',')
		.map((entry) => entry.trim())
		.filter(Boolean);
	if (values.allow.length || deny.length) manifest.tools = { allow: values.allow, deny };
	else delete record.tools;

	put('model', values.model);
	manifest.permissions = { ...(manifest.permissions ?? {}), runtimeMode: values.runtimeMode as never };
	manifest.projectResources = values.projectResources;
	put('orchestrator', values.orchestrator ? true : undefined);
	return manifest;
}
