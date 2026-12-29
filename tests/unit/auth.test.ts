import { describe, expect, it, vi, afterEach } from 'vitest';
import { AuthService } from '../../src/lib/server/services/auth';

describe('AuthService', () => {
	const auth = new AuthService();

	afterEach(() => {
		vi.useRealTimers();
	});

	it('hashes and verifies passwords', async () => {
		const hash = await auth.hashPassword('password123');
		expect(hash).not.toBe('password123');
		await expect(auth.verifyPassword('password123', hash)).resolves.toBe(true);
		await expect(auth.verifyPassword('wrong-password', hash)).resolves.toBe(false);
	});

	it('generates a verifiable JWT with user claims', async () => {
		const token = await auth.generateToken({
			id: 42,
			email: 'user@example.com',
			name: 'Test User'
		});
		expect(token.split('.')).toHaveLength(3);
		const payload = await auth.verifyToken(token);
		expect(payload).toMatchObject({
			userId: 42,
			email: 'user@example.com',
			name: 'Test User'
		});
		expect(typeof payload?.iat).toBe('number');
		expect(typeof payload?.exp).toBe('number');
	});

	it('returns null for invalid, tampered, or malformed tokens', async () => {
		await expect(auth.verifyToken('not-a-token')).resolves.toBeNull();
		const token = await auth.generateToken({ id: 1, email: 'a@b.com', name: 'A' });
		await expect(auth.verifyToken(token.slice(0, -2) + 'xx')).resolves.toBeNull();
		await expect(auth.verifyToken('')).resolves.toBeNull();
	});

	it('returns null for an expired token', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2025-01-01T00:00:00Z'));
		const token = await auth.generateToken({ id: 1, email: 'a@b.com', name: 'A' });
		vi.setSystemTime(new Date('2025-01-10T00:00:00Z'));
		await expect(auth.verifyToken(token)).resolves.toBeNull();
	});

	it('extracts bearer tokens from authorization headers', () => {
		expect(auth.extractTokenFromHeader('Bearer abc.def.ghi')).toBe('abc.def.ghi');
		expect(auth.extractTokenFromHeader('Bearer ')).toBe('');
		expect(auth.extractTokenFromHeader('bearer abc')).toBeNull();
		expect(auth.extractTokenFromHeader('Basic abc')).toBeNull();
		expect(auth.extractTokenFromHeader(null)).toBeNull();
		expect(auth.extractTokenFromHeader('')).toBeNull();
	});
});
