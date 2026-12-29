import type { Database, QueryParams } from '$lib/server/db';
import { mapTag, type TagRow } from '$lib/server/db/mappers';
import type { NewTag, Tag } from '$lib/server/db/schema';
import type { ListOptions } from '$lib/types/api';

export interface TagFilter extends ListOptions {}

export class TagRepository {
	constructor(private db: Database) {}

	async findAll(filter: TagFilter = {}) {
		const { page = 1, limit = 50, order = 'asc' } = filter;
		const offset = (page - 1) * limit;
		const orderDirection = order === 'desc' ? 'DESC' : 'ASC';

		const rows = this.db.all<TagRow>(
			`SELECT * FROM tags ORDER BY name ${orderDirection} LIMIT ? OFFSET ?`,
			[limit, offset]
		);
		const items = rows.map(mapTag);

		const totalRow = this.db.get<{ value: number }>('SELECT COUNT(*) AS value FROM tags');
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

	async findById(id: number): Promise<Tag | undefined> {
		const row = this.db.get<TagRow>('SELECT * FROM tags WHERE id = ? LIMIT 1', [id]);
		return row ? mapTag(row) : undefined;
	}

	async create(data: NewTag): Promise<Tag> {
		const row = this.db.get<TagRow>(
			'INSERT INTO tags (name, color) VALUES (?, ?) RETURNING *',
			[data.name, data.color ?? null]
		);
		return mapTag(row!);
	}

	async update(id: number, data: Partial<NewTag>): Promise<Tag | undefined> {
		const fields: Record<string, (value: any) => any> = {
			name: (value) => value,
			color: (value) => value ?? null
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

		const row = this.db.get<TagRow>(
			`UPDATE tags SET ${sets.join(', ')} WHERE id = ? RETURNING *`,
			params
		);
		return row ? mapTag(row) : undefined;
	}

	async delete(id: number): Promise<boolean> {
		const result = this.db.run('DELETE FROM tags WHERE id = ?', [id]);
		return result.changes > 0;
	}
}
