import { resolve } from 'node:path';
import { Database } from '../../src/lib/server/db/index';
import { runMigrations } from '../../src/lib/server/db/migrations';

const migrationsDir = resolve(process.cwd(), 'migrations');

export interface TestDatabase {
	db: Database;
	close: () => void;
}

export function createTestDb(): TestDatabase {
	const db = new Database(':memory:');
	runMigrations(db, migrationsDir);
	return {
		db,
		close: () => db.close()
	};
}

export function createTestDbAt(path: string, options: { migrate?: boolean } = {}): TestDatabase {
	const db = new Database(path);
	if (options.migrate !== false) {
		runMigrations(db, migrationsDir);
	}
	return {
		db,
		close: () => db.close()
	};
}
