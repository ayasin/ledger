import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Database } from './index';

export function getMigrationsDir(): string {
	return process.env.MIGRATIONS_DIR || resolve(process.cwd(), 'migrations');
}

interface MigrationRow {
	name: string;
}

export function runMigrations(db: Database, migrationsDir = getMigrationsDir()): string[] {
	if (!existsSync(migrationsDir)) {
		throw new Error(`Migrations directory not found: ${migrationsDir}`);
	}

	db.exec(`
		CREATE TABLE IF NOT EXISTS _migrations (
			id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
			name text NOT NULL UNIQUE,
			applied_at integer DEFAULT (unixepoch()) NOT NULL
		)
	`);

	const applied = new Set(
		db.all<MigrationRow>('SELECT name FROM _migrations ORDER BY name').map((row) => row.name)
	);
	const files = readdirSync(migrationsDir)
		.filter((file) => file.endsWith('.sql'))
		.sort();
	const newlyApplied: string[] = [];

	for (const file of files) {
		if (applied.has(file)) continue;
		const sql = readFileSync(resolve(migrationsDir, file), 'utf8');
		db.transaction(() => {
			db.exec(sql);
			db.run('INSERT INTO _migrations (name) VALUES (?)', [file]);
		});
		newlyApplied.push(file);
	}

	return newlyApplied;
}
