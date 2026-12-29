import { afterEach, describe, expect, it, vi } from 'vitest';

const originalSecret = process.env.JWT_SECRET;
const originalExpires = process.env.JWT_EXPIRES_IN;

describe('server env validation', () => {
	afterEach(() => {
		vi.doUnmock('$env/dynamic/private');
		vi.resetModules();
		process.env.JWT_SECRET = originalSecret;
		process.env.JWT_EXPIRES_IN = originalExpires;
	});

	it('throws when JWT_SECRET is missing or too short', async () => {
		vi.resetModules();
		vi.doMock('$env/dynamic/private', () => ({
			env: { JWT_SECRET: 'short', JWT_EXPIRES_IN: '1h' }
		}));
		await expect(import('../../src/lib/server/env')).rejects.toThrow(
			'JWT_SECRET must be at least 32 characters'
		);
	});

	it('exports configured JWT values', async () => {
		vi.resetModules();
		const secret = 'z'.repeat(40);
		vi.doMock('$env/dynamic/private', () => ({
			env: { JWT_SECRET: secret, JWT_EXPIRES_IN: '3d' }
		}));
		const env = await import('../../src/lib/server/env');
		expect(env.JWT_SECRET).toBe(secret);
		expect(env.JWT_EXPIRES_IN).toBe('3d');
	});

	it('falls back to process.env and default expiry', async () => {
		vi.resetModules();
		const secret = 'y'.repeat(32);
		process.env.JWT_SECRET = secret;
		delete process.env.JWT_EXPIRES_IN;
		vi.doMock('$env/dynamic/private', () => ({ env: {} }));
		const env = await import('../../src/lib/server/env');
		expect(env.JWT_SECRET).toBe(secret);
		expect(env.JWT_EXPIRES_IN).toBe('7d');
	});
});
