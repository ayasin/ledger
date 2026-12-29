import type { Database, QueryParams } from '$lib/server/db';
import { mapCategory, type CategoryRow } from '$lib/server/db/mappers';
import type { Category, NewCategory } from '$lib/server/db/schema';
import type { ListOptions } from '$lib/types/api';

export interface CategoryFilter extends ListOptions {
	type?: string;
	status?: string;
	parent_id?: number | null;
}

export class CategoryRepository {
	constructor(private db: Database) {}

	async findAll(filter: CategoryFilter = {}) {
		const { page = 1, limit = 50, sort = 'name', order = 'asc', type, status, parent_id } = filter;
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
		const orderByColumn = sort === 'name' ? 'name' : 'name';
		const orderDirection = order === 'desc' ? 'DESC' : 'ASC';

		const rows = this.db.all<CategoryRow>(
			`SELECT * FROM categories ${whereClause} ORDER BY ${orderByColumn} ${orderDirection} LIMIT ? OFFSET ?`,
			[...params, limit, offset]
		);
		const items = rows.map(mapCategory);

		const totalRow = this.db.get<{ value: number }>(
			`SELECT COUNT(*) AS value FROM categories ${whereClause}`,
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

	async findById(id: number): Promise<Category | null> {
		const row = this.db.get<CategoryRow>('SELECT * FROM categories WHERE id = ? LIMIT 1', [id]);
		return row ? mapCategory(row) : null;
	}

	async findByType(type: string): Promise<Category[]> {
		return this.db
			.all<CategoryRow>('SELECT * FROM categories WHERE type = ?', [type])
			.map(mapCategory);
	}

	async create(data: NewCategory): Promise<Category> {
		const row = this.db.get<CategoryRow>(
			`INSERT INTO categories
			 (name, description, type, parent_id, color, budget_amount_cents, status)
			 VALUES (?, ?, ?, ?, ?, ?, ?)
			 RETURNING *`,
			[
				data.name,
				data.description ?? null,
				data.type ?? null,
				data.parent_id ?? null,
				data.color ?? null,
				data.budget_amount_cents ?? null,
				data.status ?? 'active'
			]
		);
		return mapCategory(row!);
	}

	async update(id: number, data: Partial<NewCategory>): Promise<Category | null> {
		const fields: Record<string, (value: any) => any> = {
			name: (value) => value,
			description: (value) => value ?? null,
			type: (value) => value ?? null,
			parent_id: (value) => value ?? null,
			color: (value) => value ?? null,
			budget_amount_cents: (value) => value ?? null,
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

		const row = this.db.get<CategoryRow>(
			`UPDATE categories SET ${sets.join(', ')} WHERE id = ? RETURNING *`,
			params
		);
		return row ? mapCategory(row) : null;
	}

	async delete(id: number): Promise<boolean> {
		const result = this.db.run('DELETE FROM categories WHERE id = ?', [id]);
		return result.changes > 0;
	}
}
