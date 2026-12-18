import type { Hono, MiddlewareHandler } from 'hono';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { BotManager, PromptImage } from './manager.js';
import type { BotInstance } from './types.js';
import { exportBots, importBots, type BotsBundle } from './transfer.js';
import { checkUpdate, currentVersion, diskVersion, readUpdateLogTail, readUpdateState, startSelfUpdate, updateLogFile } from '../update.js';

type Guard = () => MiddlewareHandler;

/** Images travel as base64 in the JSON body: keep them few and small. */
const MAX_PROMPT_IMAGES = 4;
const MAX_PROMPT_IMAGE_BYTES = 4 * 1024 * 1024;

function parsePromptImages(value: unknown): PromptImage[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) throw new Error('images must be an array');
	if (value.length > MAX_PROMPT_IMAGES) throw new Error(`at most ${MAX_PROMPT_IMAGES} images per message`);
	const images: PromptImage[] = [];
	for (const entry of value) {
		const record = (entry ?? {}) as { data?: unknown; mimeType?: unknown };
		if (typeof record.data !== 'string' || typeof record.mimeType !== 'string') {
			throw new Error('each image needs data and mimeType');
		}
		if (!/^image\//.test(record.mimeType)) throw new Error('only image/* attachments are supported');
		// Base64 is 4/3 of the payload; guard before decoding anything.
		if (record.data.length * 0.75 > MAX_PROMPT_IMAGE_BYTES) throw new Error('image is larger than 4 MB');
		images.push({ data: record.data, mimeType: record.mimeType });
	}
	return images.length ? images : undefined;
}

export type BotRouteOptions = {
	manager: BotManager;
	/** User-session auth (token cookie / bearer). */
	userAuth: Guard;
};

/**
 * REST surface for the bots channel.
 *
 * Two callers use it: the web UI (user auth) and injected orchestration tools
 * running inside a super bot (the internal `x-bots-token`). Bot-token requests
 * may only touch instances, never templates.
 */
export function registerBotRoutes(app: Hono, options: BotRouteOptions): void {
	const { manager, userAuth } = options;

	const anyAuth: MiddlewareHandler = async (c, next) => {
		const token = c.req.header('x-bots-token');
		if (token && token === manager.token) return next();
		return userAuth()(c, next);
	};
	const botOrUser = () => anyAuth;
	const userOnly = () => userAuth();

	// ── self update (user only) ────────────────────────────────────────────
	// Lives here because this module already has the user-only guard wired up; the
	// paths are /api/system/*, not /api/bots/*.
	app.get('/api/system/update', userOnly(), async (c) => c.json(await checkUpdate()));

	// Progress of a running upgrade: the page polls this while the service restarts.
	app.get('/api/system/update/status', userOnly(), (c) =>
		c.json({
			state: readUpdateState(),
			current: currentVersion(),
			// The running process and the disk can disagree after an upgrade whose
			// restart never happened; the popover names both so it is visible.
			running: currentVersion(),
			disk: diskVersion(),
			log: updateLogFile(),
			// Shown in the popover when an upgrade fails, so nobody has to ssh in.
			logTail: readUpdateLogTail(),
		}),
	);

	app.post('/api/system/update', userOnly(), async (c) => {
		const body = await c.req.json().catch(() => ({})) as { force?: unknown };
		try {
			// Returns as soon as the detached updater is started (it restarts the service);
			// with no fresh version probe this awaits one, so the state file always knows
			// what it is installing.
			// `force` lets a linked install be replaced by the published package, which
			// the UI only sends after its own confirmation.
			// The response carries installFrom as well: the page shows where the upgrade
			// is fetching from while it runs.
			return c.json({ ok: true, ...(await startSelfUpdate({ force: body.force === true })) });
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
		}
	});

	// ── catalog & templates (user only) ────────────────────────────────────
	app.get('/api/bots/catalog', userOnly(), async (c) => c.json(await manager.catalog()));

	app.get('/api/bots/templates', userOnly(), (c) => c.json(manager.listTemplates()));

	app.post('/api/bots/templates', userOnly(), async (c) => {
		const body = await c.req.json().catch(() => null);
		if (!body || !body.manifest || typeof body.manifest.name !== 'string') {
			return c.json({ error: 'manifest.name is required' }, 400);
		}
		try {
			const template = manager.saveTemplate({ id: typeof body.id === 'string' ? body.id : undefined, manifest: body.manifest });
			return c.json(template, 200);
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
		}
	});

	app.get('/api/bots/export', userOnly(), (c) => {
		const bundle = exportBots(manager.store);
		return c.json(bundle, 200, {
			'content-disposition': `attachment; filename="tmux-weblink-bots-${bundle.exportedAt.slice(0, 10)}.json"`,
		});
	});

	app.post('/api/bots/import', userOnly(), async (c) => {
		const body = (await c.req.json().catch(() => null)) as (BotsBundle & { overwriteLibrary?: boolean }) | null;
		if (!body) return c.json({ error: 'invalid bundle' }, 400);
		try {
			return c.json(importBots(manager.store, body, { overwriteLibrary: body.overwriteLibrary === true }));
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
		}
	});

	app.delete('/api/bots/templates/:id', userOnly(), (c) => {
		const removed = manager.deleteTemplate(c.req.param('id'));
		return removed ? c.json({ ok: true }) : c.json({ error: 'not found' }, 404);
	});

	// ── instances ──────────────────────────────────────────────────────────
	app.get('/api/bots', anyAuth, (c) => {
		const project = c.req.query('project') || undefined;
		const parent = c.req.query('parent') || undefined;
		const status = c.req.query('status') || undefined;
		return c.json(manager.listBots({ project, parentBotId: parent, parentOnly: Boolean(parent), status }));
	});

	const createHandler = async (c: any) => {
		const body = await c.req.json().catch(() => null);
		if (!body || typeof body.templateId !== 'string') return c.json({ error: 'templateId is required' }, 400);
		try {
			const created = manager.createInstance({
				templateId: body.templateId,
				title: typeof body.title === 'string' ? body.title : undefined,
				projectPath: typeof body.projectPath === 'string' ? body.projectPath : undefined,
				isolation: body.isolation === 'worktree' ? 'worktree' : 'shared',
				parentBotId: typeof body.parentBotId === 'string' ? body.parentBotId : undefined,
				runtimeMode: body.runtimeMode,
				brief: typeof body.brief === 'string' ? body.brief : undefined,
				task: typeof body.task === 'string' ? body.task : undefined,
			});
			return c.json(created, 201);
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
		}
	};
	app.post('/api/bots', userOnly(), createHandler as never);
	app.post('/api/bots/create', botOrUser(), createHandler as never);

	// Bot-facing orchestration helpers (all POST).
	app.post('/api/bots/list_templates', anyAuth, (c) =>
		c.json(
			manager.listTemplates().map((t) => ({
				id: t.id,
				name: t.manifest.name,
				description: t.manifest.description,
				orchestrator: Boolean(t.manifest.orchestrator),
			})),
		),
	);

	app.post('/api/bots/list', anyAuth, async (c) => {
		const body = await c.req.json().catch(() => ({})) as { parentBotId?: string; parentOnly?: boolean; status?: string };
		const parent = body.parentBotId;
		const items = manager.listBots({ parentBotId: body.parentOnly && parent ? parent : undefined, status: body.status });
		return c.json(
			items.map((inst) => ({
				id: inst.id,
				title: inst.title,
				task: inst.task,
				status: inst.status,
				projectPath: inst.projectPath,
				parentBotId: inst.parentBotId,
				depth: inst.depth,
				lastText: inst.lastText?.slice(0, 400),
				updatedAt: inst.updatedAt,
			})),
		);
	});

	app.post('/api/bots/status', anyAuth, async (c) => {
		const body = await c.req.json().catch(() => ({})) as { botId?: string };
		if (!body.botId) return c.json({ error: 'botId is required' }, 400);
		try {
			return c.json(manager.status(body.botId));
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error) }, 404);
		}
	});

	app.post('/api/bots/message', anyAuth, async (c) => {
		const body = await c.req.json().catch(() => ({})) as { botId?: string; text?: string; mode?: string; task?: string };
		if (!body.botId || typeof body.text !== 'string') return c.json({ error: 'botId and text are required' }, 400);
		try {
			const result = await manager.input(body.botId, body.text, body.mode === 'follow_up' ? 'follow_up' : body.mode === 'steer' ? 'steer' : undefined, undefined, typeof body.task === 'string' ? body.task : undefined);
			// The orchestration tool sees the same distinction the UI does.
			return c.json({ ok: true, ...(result.queued ? { queued: true } : {}) });
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
		}
	});

	app.post('/api/bots/result', anyAuth, async (c) => {
		const body = await c.req.json().catch(() => ({})) as { botId?: string };
		if (!body.botId) return c.json({ error: 'botId is required' }, 400);
		try {
			return c.json(manager.result(body.botId));
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error) }, 404);
		}
	});

	// A bot aborting a child: same guard as /delete - only its own direct children.
	app.post('/api/bots/abort', anyAuth, async (c) => {
		const body = await c.req.json().catch(() => ({})) as {
			botId?: string;
			cascade?: boolean;
			text?: string;
			parentBotId?: string;
		};
		if (!body.botId) return c.json({ error: 'botId is required' }, 400);
		if (c.req.header('x-bots-token') === manager.token) {
			const target = manager.getBot(body.botId);
			if (!target || target.parentBotId !== body.parentBotId) {
				return c.json({ error: 'can only abort your own child bots' }, 403);
			}
		}
		try {
			const result = await manager.abort(body.botId, {
				cascade: body.cascade === true,
				...(typeof body.text === 'string' ? { text: body.text } : {}),
			});
			return c.json({ ok: true, ...(result.ok ? {} : { idle: true }) });
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
		}
	});

	app.post('/api/bots/delete', anyAuth, async (c) => {
		const body = await c.req.json().catch(() => ({})) as { botId?: string; cascade?: boolean; parentBotId?: string };
		if (!body.botId) return c.json({ error: 'botId is required' }, 400);
		if (c.req.header('x-bots-token') === manager.token) {
			const target = manager.getBot(body.botId);
			if (!target || target.parentBotId !== body.parentBotId) return c.json({ error: 'can only delete your own child bots' }, 403);
		}
		try {
			manager.deleteBot(body.botId, body.cascade !== false);
			return c.json({ ok: true });
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
		}
	});

	app.post('/api/bots/rename', anyAuth, async (c) => {
		const body = await c.req.json().catch(() => ({})) as { botId?: string; title?: string; parentBotId?: string };
		if (typeof body.botId !== 'string' || !body.botId) return c.json({ error: 'botId is required' }, 400);
		if (typeof body.title !== 'string' || !body.title.trim()) return c.json({ error: 'title is required' }, 400);
		if (c.req.header('x-bots-token') === manager.token) {
			const target = manager.getBot(body.botId);
			if (!target || target.parentBotId !== body.parentBotId) return c.json({ error: 'can only rename your own child bots' }, 403);
		}
		try {
			return c.json(manager.renameBot(body.botId, body.title));
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
		}
	});

	app.post('/api/bots/approvals', anyAuth, (c) => c.json(manager.listApprovals()));

	app.post('/api/bots/approve', anyAuth, async (c) => {
		const body = await c.req.json().catch(() => ({})) as { botId?: string; requestId?: string; allow?: boolean; always?: boolean; reason?: string };
		if (!body.botId || !body.requestId) return c.json({ error: 'botId and requestId are required' }, 400);
		const by = c.req.header('x-bots-token') === manager.token ? 'parent-bot' : 'human';
		if (by === 'parent-bot' && !body.reason) return c.json({ error: 'a reason is required when a bot approves' }, 400);
		try {
			return c.json(manager.respondApproval(body.botId, body.requestId, body.allow === true, body.reason, by, body.always === true));
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
		}
	});

	// ── single bot (UI) ────────────────────────────────────────────────────
	app.get('/api/bots/approvals', userOnly(), (c) => c.json(manager.listApprovals()));

	app.get('/api/bots/:id', userOnly(), (c) => {
		const inst = manager.getBot(c.req.param('id'));
		return inst ? c.json(inst) : c.json({ error: 'not found' }, 404);
	});

	app.get('/api/bots/:id/events', userOnly(), (c) => {
		const limit = Number(c.req.query('limit')) || 400;
		// `offset` pages backwards from the tail: 0 is the newest window.
		const offset = Math.max(0, Number(c.req.query('offset')) || 0);
		// Deltas are live-only; including them made the replay cover ~1 message.
		return c.json(manager.replayEvents(c.req.param('id'), limit, offset));
	});

	app.post('/api/bots/:id/input', userOnly(), async (c) => {
		const body = await c.req.json().catch(() => ({})) as { text?: string; mode?: string; images?: unknown };
		if (typeof body.text !== 'string' || !body.text.trim()) return c.json({ error: 'text is required' }, 400);
		let images: PromptImage[] | undefined;
		try {
			images = parsePromptImages(body.images);
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
		}
		try {
			const result = await manager.input(
				c.req.param('id'),
				body.text,
				body.mode === 'follow_up' ? 'follow_up' : body.mode === 'steer' ? 'steer' : undefined,
				images,
			);
			// 202 for "accepted, waiting for the bot to start": the client keeps its
			// bubble instead of rolling it back as a failure.
			if (result.queued) return c.json({ ok: true, queued: true }, 202);
			return c.json({ ok: true });
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
		}
	});

	// Images attached to a prompt: stored per instance, only served to a signed-in user.
	app.get('/api/bots/:id/uploads/:file', userOnly(), (c) => {
		const file = c.req.param('file');
		if (!/^[a-f0-9]{8,64}\.(png|jpg|webp|gif)$/.test(file)) return c.json({ error: 'not found' }, 404);
		const full = path.join(manager.store.root, 'instances', c.req.param('id'), 'uploads', file);
		if (!existsSync(full)) return c.json({ error: 'not found' }, 404);
		const ext = path.extname(file);
		const mime: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
		return c.body(readFileSync(full), 200, {
			'Content-Type': mime[ext] ?? 'application/octet-stream',
			'Cache-Control': 'private, max-age=31536000, immutable',
		});
	});

	app.post('/api/bots/:id/queue/clear', userOnly(), async (c) => {
		try {
			return c.json({ cleared: await manager.clearQueue(c.req.param('id')) });
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
		}
	});

	// Rescue: clone this bot's configuration into a new bot, keep the old conversation
	// as files, re-parent its sub-bots, then delete it. The front end opens the new bot.
	app.post('/api/bots/:id/rescue', userOnly(), async (c) => {
		try {
			const { newBotId, rescueDir } = await manager.rescueBot(c.req.param('id'));
			return c.json({ ok: true, newBotId, rescueDir });
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
		}
	});

	// Fresh conversation (pi's /new). The transcript file stays; the context does not.
	app.post('/api/bots/:id/new-session', userOnly(), async (c) => {
		try {
			const result = await manager.newSession(c.req.param('id'));
			return c.json(result);
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
		}
	});

	app.post('/api/bots/:id/resume', userOnly(), (c) => {
		try {
			manager.resume(c.req.param('id'));
			return c.json({ ok: true });
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
		}
	});

	app.post('/api/bots/:id/approve', userOnly(), async (c) => {
		const body = await c.req.json().catch(() => ({})) as { requestId?: string; allow?: boolean; always?: boolean; reason?: string };
		if (!body.requestId) return c.json({ error: 'requestId is required' }, 400);
		try {
			return c.json(manager.respondApproval(c.req.param('id'), body.requestId, body.allow === true, body.reason, 'human', body.always === true));
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
		}
	});

	app.post('/api/bots/:id/mode', userOnly(), async (c) => {
		const body = await c.req.json().catch(() => ({})) as { mode?: string };
		const mode = body.mode;
		if (mode !== 'supervised' && mode !== 'parent-supervised' && mode !== 'full-access') {
			return c.json({ error: 'mode must be supervised, parent-supervised or full-access' }, 400);
		}
		try {
			manager.setRuntimeMode(c.req.param('id'), mode);
			return c.json({ ok: true, mode });
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
		}
	});

	app.post('/api/bots/:id/model', userOnly(), async (c) => {
		const body = await c.req.json().catch(() => ({})) as { provider?: unknown; modelId?: unknown };
		if (typeof body.provider !== 'string' || !body.provider.trim()) return c.json({ error: 'provider is required' }, 400);
		if (typeof body.modelId !== 'string' || !body.modelId.trim()) return c.json({ error: 'modelId is required' }, 400);
		try {
			const model = await manager.setModel(c.req.param('id'), body.provider, body.modelId);
			return c.json({ ok: true, model });
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
		}
	});

	app.post('/api/bots/:id/abort', userOnly(), async (c) => {
		const body = await c.req.json().catch(() => ({})) as { cascade?: boolean; text?: string };
		try {
			const result = await manager.abort(c.req.param('id'), {
				cascade: body.cascade === true,
				...(typeof body.text === 'string' ? { text: body.text } : {}),
			});
			return c.json({ ok: result.ok });
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
		}
	});

	// Manual context compaction: the composer's context figure calls this.
	app.post('/api/bots/:id/compact', userOnly(), async (c) => {
		try {
			const data = await manager.compact(c.req.param('id'));
			return c.json({ ok: true, data });
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
		}
	});

	app.post('/api/bots/:id/thinking', userOnly(), async (c) => {
		const body = await c.req.json().catch(() => ({})) as { level?: unknown };
		if (typeof body.level !== 'string' || !body.level.trim()) return c.json({ error: 'level is required' }, 400);
		try {
			const model = await manager.setThinking(c.req.param('id'), body.level);
			return c.json({ ok: true, model });
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
		}
	});

	// ── per-instance configuration (user only) ─────────────────────────────
	// The template stays the default; these endpoints only store the differences and
	// never restart a run - the response says whether the caller should.
	const runtimeTouching = ['inheritGlobal', 'blockImages', 'system', 'skills', 'extensions', 'packages', 'tools'] as const;

	function parseOverridePatch(body: Record<string, unknown>): { patch: NonNullable<BotInstance['overrides']> } | { error: string } {
		const patch: NonNullable<BotInstance['overrides']> = {};
		if (body.inheritGlobal !== undefined) {
			if (typeof body.inheritGlobal !== 'boolean') return { error: 'inheritGlobal must be a boolean' };
			patch.inheritGlobal = body.inheritGlobal;
		}
		if (body.blockImages !== undefined) {
			if (typeof body.blockImages !== 'boolean') return { error: 'blockImages must be a boolean' };
			patch.blockImages = body.blockImages;
		}
		if (body.system !== undefined) {
			if (typeof body.system !== 'string') return { error: 'system must be a string' };
			patch.system = body.system;
		}
		for (const key of ['skills', 'extensions', 'packages'] as const) {
			const value = body[key];
			if (value === undefined) continue;
			if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
				return { error: `${key} must be an array of strings` };
			}
			patch[key] = value as string[];
		}
		if (body.tools !== undefined) {
			const tools = body.tools as Record<string, unknown> | null;
			if (!tools || typeof tools !== 'object' || Array.isArray(tools)) return { error: 'tools must be an object' };
			const parsed: { allow?: string[]; deny?: string[] } = {};
			for (const key of ['allow', 'deny'] as const) {
				const value = tools[key];
				if (value === undefined) continue;
				if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
					return { error: `tools.${key} must be an array of strings` };
				}
				parsed[key] = value as string[];
			}
			patch.tools = parsed;
		}
		return { patch };
	}

	// The skills this bot has: template + instance overrides, the project's .pi/.claude
	// skills, and the global layer when the instance inherits it. The composer's "/"
	// suggestions merge this with the library list from the catalog.
	app.get('/api/bots/:id/skills', userOnly(), (c) => {
		try {
			return c.json({ skills: manager.botSkills(c.req.param('id')) });
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
		}
	});

	app.get('/api/bots/:id/config', userOnly(), async (c) => {
		const id = c.req.param('id');
		const inst = manager.getBot(id);
		if (!inst) return c.json({ error: 'not found' }, 404);
		const template = manager.getTemplate(inst.templateId);
		return c.json({
			instance: {
				id: inst.id,
				title: inst.title,
				task: inst.task,
				model: inst.model,
				runtimeMode: inst.runtimeMode,
				overrides: inst.overrides ?? null,
			},
			// The four provenance layers plus what last materialize actually wrote.
			config: manager.effectiveConfig(id),
			template: template
				? {
						id: template.id,
						name: template.manifest.name,
						manifest: {
							skills: template.manifest.skills ?? [],
							extensions: template.manifest.extensions ?? [],
							packages: template.manifest.packages ?? [],
							tools: template.manifest.tools ?? null,
							hasSystem: Boolean(template.manifest.system),
							systemLength: template.manifest.system?.length ?? 0,
						},
					}
				: null,
		});
	});

	app.post('/api/bots/:id/config', userOnly(), async (c) => {
		const id = c.req.param('id');
		const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
		// Project resources live on the instance itself, not in its overrides.
		const projectResources = body.projectResources;
		if (projectResources !== undefined && projectResources !== 'ignore' && projectResources !== 'inherit') {
			return c.json({ error: 'projectResources must be ignore or inherit' }, 400);
		}
		const parsed = parseOverridePatch(body);
		if ('error' in parsed) return c.json({ error: parsed.error }, 400);
		const hasOverrides = Object.keys(parsed.patch).length > 0;
		if (!hasOverrides && projectResources === undefined) return c.json({ error: 'nothing to update' }, 400);
		try {
			const before = manager.getBot(id);
			const inst = hasOverrides ? manager.setConfig(id, parsed.patch) : before;
			if (!inst) return c.json({ error: 'not found' }, 404);
			const projectChanged = projectResources !== undefined && before?.projectResources !== projectResources;
			const updated = projectChanged ? manager.setProjectResources(id, projectResources) : inst;
			const needsRestart =
				manager.isRunning(id) && (projectChanged || runtimeTouching.some((key) => key in parsed.patch));
			return c.json({ ok: true, instance: updated, needsRestart });
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
		}
	});

	// Template <-> instance: pull the template in, or push this bot's settings out.
	app.post('/api/bots/:id/template/sync', userOnly(), (c) => {
		try {
			const result = manager.syncFromTemplate(c.req.param('id'));
			return c.json({ ok: true, ...result });
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
		}
	});

	app.post('/api/bots/:id/template/overwrite', userOnly(), (c) => {
		try {
			const result = manager.overwriteTemplateFromInstance(c.req.param('id'));
			return c.json({ ok: true, ...result });
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
		}
	});

	app.post('/api/bots/:id/config/reset', userOnly(), async (c) => {
		const id = c.req.param('id');
		try {
			const had = Boolean(manager.getBot(id)?.overrides);
			const inst = manager.resetConfig(id);
			return c.json({ ok: true, instance: inst, needsRestart: had && manager.isRunning(id) });
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
		}
	});

	app.post('/api/bots/:id/allowed-tools', userOnly(), async (c) => {
		const body = await c.req.json().catch(() => ({})) as { tool?: string };
		if (!body.tool) return c.json({ error: 'tool is required' }, 400);
		try {
			return c.json({ tools: manager.allowTool(c.req.param('id'), body.tool) });
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
		}
	});

	app.delete('/api/bots/:id', userOnly(), (c) => {
		try {
			manager.deleteBot(c.req.param('id'), true);
			return c.json({ ok: true });
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
		}
	});
}
