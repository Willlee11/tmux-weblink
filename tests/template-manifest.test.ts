import { describe, expect, it } from 'vitest';
import { buildTemplateManifest, type TemplateFormValues } from '../src/browser/template-manifest.js';
import { botStatusColor } from '../src/browser/status-colors.js';
import type { TemplateManifest } from '../src/lib/bots/types.js';

const baseValues = (over: Partial<TemplateFormValues> = {}): TemplateFormValues => ({
	name: 'worker-dev',
	description: 'implements things',
	system: 'you are a worker',
	skills: ['code-review'],
	extensions: ['builtin:todo'],
	prompts: [],
	packagesText: 'npm:pi-something\n',
	mcpServers: undefined,
	allow: ['read', 'grep'],
	denyText: 'write, edit',
	model: { provider: 'deepseek', id: 'deepseek-flash' },
	runtimeMode: 'full-access',
	projectResources: 'ignore',
	orchestrator: true,
	...over,
});

/** A manifest as the hub ships it: fields the form never shows. */
const stored: TemplateManifest = {
	schema: 1,
	name: 'worker-dev',
	description: 'old description',
	system: 'old prompt',
	skills: ['handoff'],
	packages: ['npm:old'],
	tools: { allow: ['read'], deny: [] },
	permissions: { runtimeMode: 'supervised' },
	childRuntimeMode: 'full-access',
	appendSystem: ['extra instructions'],
	binaryPath: '/opt/pi/pi',
	meta: { icon: 'bot', accent: '#b86b52' },
	seedVersion: 2,
};

describe('buildTemplateManifest', () => {
	it('keeps the fields the editor does not know about', () => {
		const manifest = buildTemplateManifest(stored, baseValues());
		// The P0: losing seedVersion made the next start overwrite the user's edit.
		expect(manifest.seedVersion).toBe(2);
		expect(manifest.childRuntimeMode).toBe('full-access');
		expect(manifest.appendSystem).toEqual(['extra instructions']);
		expect(manifest.binaryPath).toBe('/opt/pi/pi');
		expect(manifest.meta).toEqual({ icon: 'bot', accent: '#b86b52' });
		expect(manifest.schema).toBe(1);
	});

	it('applies the edited fields', () => {
		const manifest = buildTemplateManifest(stored, baseValues());
		expect(manifest.name).toBe('worker-dev');
		expect(manifest.system).toBe('you are a worker');
		expect(manifest.skills).toEqual(['code-review']);
		expect(manifest.packages).toEqual(['npm:pi-something']);
		expect(manifest.tools).toEqual({ allow: ['read', 'grep'], deny: ['write', 'edit'] });
		expect(manifest.permissions?.runtimeMode).toBe('full-access');
	});

	it('removes what the user cleared instead of resurrecting the old value', () => {
		const manifest = buildTemplateManifest(
			stored,
			baseValues({
				description: '   ',
				system: '',
				skills: [],
				extensions: [],
				prompts: [],
				packagesText: '',
				allow: [],
				denyText: '',
				model: undefined,
				orchestrator: false,
			}),
		);
		expect(manifest.description).toBeUndefined();
		expect(manifest.system).toBeUndefined();
		expect(manifest.skills).toBeUndefined();
		expect(manifest.packages).toBeUndefined();
		expect(manifest.tools).toBeUndefined();
		expect(manifest.model).toBeUndefined();
		expect(manifest.orchestrator).toBeUndefined();
		// ...while the untouched extras survive the clearing too.
		expect(manifest.seedVersion).toBe(2);
		expect(manifest.childRuntimeMode).toBe('full-access');
	});

	it('creates a sane manifest for a brand new template', () => {
		const manifest = buildTemplateManifest(null, baseValues({ name: '  ' }));
		expect(manifest.schema).toBe(1);
		expect(manifest.name).toBe('bot');
		expect(manifest.seedVersion).toBeUndefined();
	});
});

describe('botStatusColor', () => {
	it('maps every status to a theme token, once', () => {
		expect(botStatusColor('running')).toBe('var(--panel-success)');
		expect(botStatusColor('waiting_approval')).toBe('var(--panel-warn)');
		expect(botStatusColor('waiting_input')).toBe('var(--panel-warn)');
		expect(botStatusColor('failed')).toBe('var(--panel-danger)');
		expect(botStatusColor('completed')).toBe('var(--panel-done)');
		// "Not started" and "stopped" are quiet, and never the completed colour.
		for (const status of ['queued', 'starting', 'cancelled', 'stale', 'idle', 'whatever']) {
			expect(botStatusColor(status)).toBe('var(--panel-muted)');
		}
	});
});
