import type { Database } from '$lib/server/db';
import { mapUser, type UserRow } from '$lib/server/db/mappers';
import type { NewUser, User } from '$lib/server/db/schema';

export class UserRepository {
	constructor(private db: Database) {}

	async findByEmail(email: string): Promise<User | null> {
		const row = this.db.get<UserRow>('SELECT * FROM users WHERE email = ? LIMIT 1', [email]);
		return row ? mapUser(row) : null;
	}

	async findById(id: number): Promise<User | null> {
		const row = this.db.get<UserRow>('SELECT * FROM users WHERE id = ? LIMIT 1', [id]);
		return row ? mapUser(row) : null;
	}

	async create(data: NewUser): Promise<User> {
		const row = this.db.get<UserRow>(
			`INSERT INTO users (email, password_hash, name, is_active)
			 VALUES (?, ?, ?, ?)
			 RETURNING *`,
			[
				data.email,
				data.password_hash,
				data.name,
				data.is_active === undefined ? 1 : data.is_active ? 1 : 0
			]
		);
		return mapUser(row!);
	}
}
