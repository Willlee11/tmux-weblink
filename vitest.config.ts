import { defineConfig } from 'vitest/config';

const os = await import('node:os');
const fs = await import('node:fs');
const path = await import('node:path');

// Point every test at a throwaway data dir so db/state writes (e.g.
// sessionState tombstone tests) never touch the real ~/.tmux-web state.
//
// A fresh directory per run, not one fixed name: a fixed path accumulated thousands of
// bot instances over a few dozen runs, and since every BotManager rewrites the whole
// store, the suite went from two minutes to ten and a single file looked hung.
const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmux-web-test-data-'));
process.env.TMUX_WEB_DATA_DIR = testDataDir;

export default defineConfig({
	test: {
		environment: 'node',
		include: ['tests/**/*.test.ts', 'packages/**/tests/**/*.test.ts'],
		// Two workers at most: every bot test builds a BotManager, and running all of
		// them side by side was enough to saturate the machine when they still spawned.
		pool: 'forks',
		poolOptions: { forks: { maxForks: 2, minForks: 1 } },
		coverage: {
			provider: 'v8',
			reportsDirectory: 'coverage',
		},
	},
});
