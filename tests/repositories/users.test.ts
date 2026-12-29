import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { UserRepository } from '../../src/lib/server/repositories/users';
import { createTestDb, type TestDatabase } from '../helpers/db';
import { seedUser } from '../helpers/seed';

describe('UserRepository', () => {
	let testDb: TestDatabase;
	let repo: UserRepository;

	beforeEach(() => {
		testDb = createTestDb();
		repo = new UserRepository(testDb.db);
	});

	afterEach(() => {
		testDb.close();
	});

	it('creates users and returns boolean is_active', async () => {
		const user = await repo.create({
			email: 'user@example.com',
			password_hash: 'hash',
			name: 'Test User',
			is_active: true
		} as any);
		expect(user).toMatchObject({
			id: expect.any(Number),
			email: 'user@example.com',
			password_hash: 'hash',
			name: 'Test User',
			is_active: true
		});
		expect(user.created_at).toBeInstanceOf(Date);
		expect(user.updated_at).toBeInstanceOf(Date);
	});

	it('finds users by email and id', async () => {
		const user = await seedUser(testDb.db, { email: 'find@example.com' });
		expect(await repo.findByEmail('find@example.com')).toMatchObject({ id: user.id });
		expect(await repo.findByEmail('missing@example.com')).toBeNull();
		expect(await repo.findById(user.id!)).toMatchObject({ email: 'find@example.com' });
		expect(await repo.findById(99999)).toBeNull();
	});

	it('defaults new users to active', async () => {
		const user = await repo.create({
			email: 'default@example.com',
			password_hash: 'hash',
			name: 'Default'
		} as any);
		expect(user.is_active).toBe(true);
	});

	it('preserves inactive users', async () => {
		const user = await seedUser(testDb.db, { email: 'inactive@example.com', is_active: false });
		expect(user.is_active).toBe(false);
		expect((await repo.findById(user.id!))?.is_active).toBe(false);
	});

	it('enforces unique emails', async () => {
		await seedUser(testDb.db, { email: 'dup@example.com' });
		await expect(
			repo.create({ email: 'dup@example.com', password_hash: 'h', name: 'Dup' } as any)
		).rejects.toThrow();
	});
});
