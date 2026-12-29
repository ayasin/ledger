import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vitest/config';

export default defineConfig({
	plugins: [sveltekit()],
	test: {
		environment: 'node',
		include: ['tests/**/*.test.ts'],
		setupFiles: ['./tests/setup.ts'],
		coverage: {
			provider: 'v8',
			reporter: ['text', 'html', 'lcov'],
			include: [
				'src/lib/server/**/*.ts',
				'src/routes/api/**/*.ts',
				'src/hooks.server.ts',
				'scripts/backup-lib.ts',
				'scripts/s3-lib.ts'
			],
			exclude: ['src/lib/server/db/schema.ts', 'scripts/**/*.d.ts']
		}
	}
});
