import type { Database, QueryParams } from '$lib/server/db';
import { mapAccount, type AccountRow } from '$lib/server/db/mappers';
import type { Account, NewAccount } from '$lib/server/db/schema';
import type { ListOptions } from '$lib/types/api';

export interface AccountFilter extends ListOptions {
	type?: string;
	status?: string;
	parent_id?: number | null;
}

export class AccountRepository {
	constructor(private db: Database) {}

	async findAll(filter: AccountFilter = {}) {
		const { page = 1, limit = 50, sort = 'code', order = 'asc', type, status, parent_id } = filter;
		const offset = (page - 1) * limit;

		const conditions: string[] = [];
		const params: QueryParams = [];
		if (type) {
			conditions.push('type = ?');
			params.push(type);
		}
		if (status) {
			conditions.push('status = ?');
			params.push(status);
		}
		if (parent_id !== undefined) {
			if (parent_id === null) {
				conditions.push('parent_id IS NULL');
			} else {
				conditions.push('parent_id = ?');
				params.push(parent_id);
			}
		}

		const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
		const orderByColumn = sort === 'name' ? 'name' : 'code';
		const orderDirection = order === 'desc' ? 'DESC' : 'ASC';

		const rows = this.db.all<AccountRow>(
			`SELECT * FROM accounts ${whereClause} ORDER BY ${orderByColumn} ${orderDirection} LIMIT ? OFFSET ?`,
			[...params, limit, offset]
		);
		const items = rows.map(mapAccount);

		const totalRow = this.db.get<{ value: number }>(
			`SELECT COUNT(*) AS value FROM accounts ${whereClause}`,
			params
		);
		const total = Number(totalRow?.value ?? 0);

		return {
			items,
			meta: {
				total,
				page,
				limit,
				pages: Math.ceil(total / limit)
			}
		};
	}

	async findById(id: number): Promise<Account | null> {
		const row = this.db.get<AccountRow>('SELECT * FROM accounts WHERE id = ? LIMIT 1', [id]);
		return row ? mapAccount(row) : null;
	}

	async findByCode(code: string): Promise<Account | null> {
		const row = this.db.get<AccountRow>('SELECT * FROM accounts WHERE code = ? LIMIT 1', [code]);
		return row ? mapAccount(row) : null;
	}

	async findByType(type: string): Promise<Account[]> {
		return this.db
			.all<AccountRow>('SELECT * FROM accounts WHERE type = ?', [type])
			.map(mapAccount);
	}

	async create(data: NewAccount): Promise<Account> {
		const row = this.db.get<AccountRow>(
			`INSERT INTO accounts (code, name, type, description, parent_id, currency, status)
			 VALUES (?, ?, ?, ?, ?, ?, ?)
			 RETURNING *`,
			[
				data.code,
				data.name,
				data.type,
				data.description ?? null,
				data.parent_id ?? null,
				data.currency ?? 'USD',
				data.status ?? 'active'
			]
		);
		return mapAccount(row!);
	}

	async update(id: number, data: Partial<NewAccount>): Promise<Account | null> {
		const fields: Record<string, (value: any) => any> = {
			code: (value) => value,
			name: (value) => value,
			type: (value) => value,
			description: (value) => value ?? null,
			parent_id: (value) => value ?? null,
			currency: (value) => value,
			status: (value) => value
		};

		const sets: string[] = [];
		const params: QueryParams = [];
		for (const [key, convert] of Object.entries(fields)) {
			const value = (data as Record<string, any>)[key];
			if (value !== undefined) {
				sets.push(`${key} = ?`);
				params.push(convert(value));
			}
		}
		sets.push('updated_at = unixepoch()');
		params.push(id);

		const row = this.db.get<AccountRow>(
			`UPDATE accounts SET ${sets.join(', ')} WHERE id = ? RETURNING *`,
			params
		);
		return row ? mapAccount(row) : null;
	}

	async delete(id: number): Promise<boolean> {
		const result = this.db.run('DELETE FROM accounts WHERE id = ?', [id]);
		return result.changes > 0;
	}
}
