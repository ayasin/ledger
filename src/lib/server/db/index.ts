import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import * as schema from './schema';
import * as dotenv from 'dotenv';

// Load .env file for standalone scripts (SvelteKit handles this automatically)
if (typeof process !== 'undefined' && !process.env.VITE_USER_NODE_ENV) {
	dotenv.config();
}

export type QueryParams = SQLInputValue[];

export interface RunResult {
	changes: number;
	lastInsertRowid: number;
}

export class Database {
	readonly raw: DatabaseSync;

	constructor(path: string) {
		this.raw = new DatabaseSync(path);
		this.raw.exec('PRAGMA journal_mode = WAL');
		this.raw.exec('PRAGMA foreign_keys = ON');
		this.raw.exec('PRAGMA busy_timeout = 5000');
	}

	exec(sql: string): void {
		this.raw.exec(sql);
	}

	all<T>(sql: string, params: QueryParams = []): T[] {
		return this.raw.prepare(sql).all(...params) as T[];
	}

	get<T>(sql: string, params: QueryParams = []): T | undefined {
		return this.raw.prepare(sql).get(...params) as T | undefined;
	}

	run(sql: string, params: QueryParams = []): RunResult {
		const result = this.raw.prepare(sql).run(...params);
		return {
			changes: Number(result.changes),
			lastInsertRowid: Number(result.lastInsertRowid)
		};
	}

	transaction<T>(fn: () => T): T {
		this.exec('BEGIN');
		try {
			const result = fn();
			this.exec('COMMIT');
			return result;
		} catch (error) {
			this.exec('ROLLBACK');
			throw error;
		}
	}

	close(): void {
		this.raw.close();
	}
}

let dbInstance: Database | null = null;

export function getDb(): Database {
	if (!dbInstance) {
		const dbPath = process.env.DATABASE_URL || './data/accounting.db';
		dbInstance = new Database(dbPath);
	}
	return dbInstance;
}

export function closeDb(): void {
	if (dbInstance) {
		dbInstance.close();
		dbInstance = null;
	}
}

export { schema };
