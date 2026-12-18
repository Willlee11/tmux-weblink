export type RuntimeMode =
	| 'supervised'
	| 'parent-supervised'
	| 'full-access'
	/**
	 * @deprecated Legacy value: the bot constructor rewrites it to `supervised`. It
	 * stays in the union only so stored instances can be read and migrated.
	 */
	| 'auto-accept-edits';

export type ProjectResources = 'ignore' | 'inherit';

export type BotStatus =
	| 'queued'
	| 'starting'
	/** Process is up but no run is active: ready for the next message. */
	| 'idle'
	| 'running'
	| 'waiting_input'
	| 'waiting_approval'
	| 'completed'
	| 'failed'
	| 'cancelled'
	| 'stale';

export const TERMINAL_STATUSES: BotStatus[] = ['completed', 'failed', 'cancelled'];

export type TemplateManifest = {
	schema: 1;
	name: string;
	description?: string;
	/** Literal system prompt for this bot (written to SYSTEM.md). */
	system?: string;
	/** Extra instructions appended to the system prompt. */
	appendSystem?: string[];
	/** Absolute paths (or library ids resolved by the server) of skills. */
	skills?: string[];
	extensions?: string[];
	prompts?: string[];
	/** npm:, git: or local package specs installed into the bot's agent dir. */
	packages?: string[];
	mcp?: { mcpServers: Record<string, unknown> };
	tools?: { allow?: string[]; deny?: string[] };
	model?: { provider?: string; id?: string; thinking?: string };
	permissions?: { runtimeMode?: RuntimeMode };
	/**
	 * Default runtime mode for bots this template spawns (super bots). Lets a
	 * orchestrator hand its children full access without a per-child prompt; a child
	 * template that sets `permissions.runtimeMode` still wins.
	 */
	childRuntimeMode?: RuntimeMode;
	projectResources?: ProjectResources;
	/** When true the bot gets orchestration tools and may create child bots. */
	orchestrator?: boolean;
	binaryPath?: string;
	meta?: { icon?: string; accent?: string };
	/** Which revision of the bundled template this is (see seed-templates.ts). */
	seedVersion?: number;
};

export type Template = {
	id: string;
	manifest: TemplateManifest;
	createdAt: string;
	updatedAt: string;
};

export type BotInstance = {
	id: string;
	templateId: string;
	title: string;
	projectPath: string;
	workspacePath: string;
	isolation: 'shared' | 'worktree';
	parentBotId?: string;
	depth: number;
	runtimeMode: RuntimeMode;
	projectResources: ProjectResources;
	status: BotStatus;
	sessionFile: string;
	createdAt: string;
	updatedAt: string;
	pid?: number;
	model?: { provider?: string; id?: string; thinking?: string };
	lastError?: string;
	lastText?: string;
	brief?: string;
	/** What the bot is working on right now; `title` stays the stable role name. */
	task?: string;
	/**
	 * Instance-level differences from the template: the template stays the default
	 * and only what the user changed is stored here. `tools.allow` / `tools.deny`
	 * replace the template's array for that key (they are never concatenated).
	 */
	overrides?: {
		/** Pull the host agent's skills/extensions/packages in as well (opt-in). */
		inheritGlobal?: boolean;
		/**
		 * Never send image content to the model (`images.blockImages`). The usual reason
		 * is a model without image support and a history that already contains images,
		 * where every request fails.
		 */
		blockImages?: boolean;
		system?: string;
		skills?: string[];
		extensions?: string[];
		packages?: string[];
		tools?: { allow?: string[]; deny?: string[] };
	};
	/**
	 * A message that was accepted but not handed to pi yet, replayed after a restart
	 * so an upgrade cannot swallow a task. Images are deliberately not persisted.
	 */
	pendingMessage?: { text: string; mode?: 'steer' | 'follow_up'; task?: string; at: string };
};

export type ApprovalKind = 'tool' | 'question';

export type Approval = {
	id: string;
	botId: string;
	botTitle: string;
	kind: ApprovalKind;
	method: 'confirm' | 'select' | 'input' | 'editor';
	title: string;
	toolName?: string;
	message?: string;
	options?: string[];
	state: 'pending' | 'allowed' | 'denied' | 'cancelled';
	/** Set when the request was forwarded to the parent bot for a decision. */
	escalatedTo?: string;
	decidedBy?: 'human' | 'parent-bot';
	reason?: string;
	createdAt: string;
	decidedAt?: string;
};

export type BotEvent =
	| { type: 'status'; status: BotStatus; at: string; error?: string }
	/** `partial` marks the catch-up copy of a message still streaming on attach. */
	| { type: 'message'; message: Record<string, unknown>; partial?: boolean; at: string }
	| { type: 'delta'; messageId?: string; contentIndex?: number; kind: 'text' | 'thinking' | 'tool-args'; delta: string; at: string }
	| {
			type: 'tool';
			phase: 'start' | 'update' | 'end';
			callId: string;
			name: string;
			args?: unknown;
			output?: string;
			isError?: boolean;
			durationMs?: number;
			at: string;
	  }
	/**
	 * A tool call being written by the model: `start` when it is named and its arguments
	 * begin streaming, `end` when the arguments are complete. Both arrive before the
	 * `tool` event (tool_execution_start) that actually runs it, so the client can put a
	 * card on screen while the arguments are still being generated.
	 */
	| { type: 'toolcall'; phase: 'start' | 'end'; callId: string; name?: string; contentIndex?: number; at: string }
	| { type: 'approval'; approval: Approval; at: string }
	| { type: 'notice'; level: 'info' | 'warn' | 'error'; text: string; at: string }
	/** `images` are stored uploads (served from /api/bots/:id/uploads/). */
	| { type: 'user'; text: string; at: string; images?: { src: string; mimeType?: string }[] }
	/** Pi's pending steering / follow-up queue changed (both are full snapshots). */
	| { type: 'queue'; steering: string[]; followUp: string[]; at: string }
	/** Streaming throughput; `live` is broadcast-only, `turn` is persisted. */
	| {
			type: 'telemetry';
			live?: { tps: number | null; stale: boolean } | null;
			turn?: import('./telemetry.js').TurnTelemetry;
			contextUsed?: number;
			/** Provider/model behind the context figure, so the client can size the window. */
			model?: { provider: string; id: string };
			at: string;
	  };

export type Catalog = {
	version: string | null;
	models: { provider: string; model: string; context?: string; thinking?: boolean; images?: boolean }[];
	skills: { id: string; name: string; description: string; path: string }[];
	extensions: { id: string; name: string; kind: 'bundled' | 'builtin' | 'package'; description?: string; path?: string }[];
	prompts: { id: string; name: string; path: string }[];
	mcp: { id: string; name: string; servers: Record<string, unknown> }[];
	tools: { name: string; source: 'builtin' | 'orchestration' }[];
};
