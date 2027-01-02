import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { closeDb, Database, getDb } from '../../src/lib/server/db/index';
import { getMigrationsDir, runMigrations } from '../../src/lib/server/db/migrations';

describe('Database wrapper', () => {
	let tempDir: string | null = null;

	afterEach(() => {
		closeDb();
		if (tempDir) {
			rmSync(tempDir, { recursive: true, force: true });
			tempDir = null;
		}
	});

	it('configures WAL, foreign keys, and busy timeout', () => {
		tempDir = mkdtempSync(join(tmpdir(), 'ledger-db-'));
		const db = new Database(join(tempDir, 'test.db'));
		try {
			expect(db.get<{ journal_mode: string }>('PRAGMA journal_mode')).toEqual({
				journal_mode: 'wal'
			});
			expect(db.get<{ foreign_keys: number }>('PRAGMA foreign_keys')).toEqual({
				foreign_keys: 1
			});
			expect(db.get<{ timeout: number }>('PRAGMA busy_timeout')).toEqual({ timeout: 5000 });
		} finally {
			db.close();
		}
	});

	it('supports all, get, run, and transactions with rollback', () => {
		const db = new Database(':memory:');
		try {
			db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)');
			const insert = db.run('INSERT INTO items (name) VALUES (?)', ['one']);
			expect(insert.changes).toBe(1);
			expect(insert.lastInsertRowid).toBe(1);
			expect(db.get<{ name: string }>('SELECT name FROM items WHERE id = ?', [1])).toEqual({
				name: 'one'
			});
			expect(db.get('SELECT name FROM items WHERE id = ?', [999])).toBeUndefined();
			expect(db.all<{ name: string }>('SELECT name FROM items ORDER BY id')).toEqual([
				{ name: 'one' }
			]);

			expect(
				db.transaction(() => {
					db.run('INSERT INTO items (name) VALUES (?)', ['two']);
					return 'ok';
				})
			).toBe('ok');
			expect(db.all<{ name: string }>('SELECT name FROM items ORDER BY id')).toHaveLength(2);

			expect(() =>
				db.transaction(() => {
					db.run('INSERT INTO items (name) VALUES (?)', ['three']);
					throw new Error('rollback');
				})
			).toThrow('rollback');
			expect(db.all<{ name: string }>('SELECT name FROM items ORDER BY id')).toEqual([
				{ name: 'one' },
				{ name: 'two' }
			]);

			expect(db.run('UPDATE items SET name = ? WHERE id = ?', ['updated', 1]).changes).toBe(1);
			expect(db.run('DELETE FROM items WHERE id = ?', [999]).changes).toBe(0);
			expect(db.run('DELETE FROM items WHERE id = ?', [2]).changes).toBe(1);
		} finally {
			db.close();
		}
	});

	it('manages the singleton connection via getDb and closeDb', () => {
		tempDir = mkdtempSync(join(tmpdir(), 'ledger-db-'));
		const original = process.env.DATABASE_URL;
		try {
			closeDb();
			process.env.DATABASE_URL = join(tempDir, 'singleton.db');
			const first = getDb();
			expect(first).toBeInstanceOf(Database);
			expect(getDb()).toBe(first);
			first.exec('CREATE TABLE singleton_test (id integer)');
			const closedRaw = first.raw;
			closeDb();
			const second = getDb();
			expect(second.raw === closedRaw).toBe(false);
			expect(
				second.all<{ name: string }>(
					"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'singleton_test'"
				)
			).toHaveLength(1);
			closeDb();
			expect(process.env.DATABASE_URL).toBeDefined();
		} finally {
			process.env.DATABASE_URL = original;
			closeDb();
		}
	});
});

describe('runMigrations', () => {
	let tempDir: string | null = null;

	afterEach(() => {
		if (tempDir) {
			rmSync(tempDir, { recursive: true, force: true });
			tempDir = null;
		}
		delete process.env.MIGRATIONS_DIR;
	});

	it('applies the bundled migrations once', () => {
		const db = new Database(':memory:');
		try {
			const applied = runMigrations(db, resolve(process.cwd(), 'migrations'));
			expect(applied).toEqual([
				'0001_initial.sql',
				'0002_ai_settings.sql',
				'0003_ai_agents.sql',
				'0004_receipt_items.sql',
				'0005_ai_analysis_approval.sql'
			]);
			expect(runMigrations(db, resolve(process.cwd(), 'migrations'))).toEqual([]);
			const tables = db
				.all<{ name: string }>(
					"SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
				)
				.map((row) => row.name);
			expect(tables).toEqual(
				expect.arrayContaining([
					'_migrations',
					'accounts',
					'ai_settings',
					'ai_transaction_analyses',
					'attachments',
					'categories',
					'receipt_items',
					'receipts',
					'tags',
					'transaction_lines',
					'transaction_links',
					'transaction_tags',
					'transactions',
					'users'
				])
			);
			expect(
				db.all<{ name: string }>('SELECT name FROM _migrations ORDER BY name')
			).toEqual([
				{ name: '0001_initial.sql' },
				{ name: '0002_ai_settings.sql' },
				{ name: '0003_ai_agents.sql' },
				{ name: '0004_receipt_items.sql' },
				{ name: '0005_ai_analysis_approval.sql' }
			]);
			expect(db.get<{ id: number }>('SELECT id FROM ai_settings')).toEqual({ id: 1 });
		} finally {
			db.close();
		}
	});

	it('applies an idempotent initial migration to a pre-existing database', () => {
		tempDir = mkdtempSync(join(tmpdir(), 'ledger-migrations-'));
		const db = new Database(join(tempDir, 'legacy.db'));
		try {
			const initial = readFileSync(resolve(process.cwd(), 'migrations/0001_initial.sql'), 'utf8');
			db.exec(initial);
			const applied = runMigrations(db, resolve(process.cwd(), 'migrations'));
			expect(applied).toEqual([
				'0001_initial.sql',
				'0002_ai_settings.sql',
				'0003_ai_agents.sql',
				'0004_receipt_items.sql',
				'0005_ai_analysis_approval.sql'
			]);
			expect(db.get<{ id: number }>('SELECT id FROM ai_settings')).toEqual({ id: 1 });
		} finally {
			db.close();
		}
	});

	it('applies custom migrations in sorted order and supports MIGRATIONS_DIR', () => {
		tempDir = mkdtempSync(join(tmpdir(), 'ledger-migrations-'));
		const migrationsDir = join(tempDir, 'migrations');
		mkdirSync(migrationsDir);
		writeFileSync(
			join(migrationsDir, '0001_create.sql'),
			'CREATE TABLE sample (id integer PRIMARY KEY, name text);'
		);
		writeFileSync(
			join(migrationsDir, '0002_add_row.sql'),
			"INSERT INTO sample (name) VALUES ('from-migration');"
		);
		process.env.MIGRATIONS_DIR = migrationsDir;
		expect(getMigrationsDir()).toBe(migrationsDir);

		const db = new Database(join(tempDir, 'custom.db'));
		try {
			expect(runMigrations(db)).toEqual(['0001_create.sql', '0002_add_row.sql']);
			expect(runMigrations(db)).toEqual([]);
			expect(db.all<{ name: string }>('SELECT name FROM sample')).toEqual([
				{ name: 'from-migration' }
			]);
		} finally {
			db.close();
		}
	});

	it('rolls back a failing migration and does not mark it as applied', () => {
		tempDir = mkdtempSync(join(tmpdir(), 'ledger-migrations-'));
		const migrationsDir = join(tempDir, 'migrations');
		mkdirSync(migrationsDir);
		writeFileSync(
			join(migrationsDir, '0001_bad.sql'),
			'CREATE TABLE partial (id integer); INSERT INTO missing_table VALUES (1);'
		);
		const db = new Database(join(tempDir, 'bad.db'));
		try {
			expect(() => runMigrations(db, migrationsDir)).toThrow();
			expect(
				db.all<{ name: string }>(
					"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'partial'"
				)
			).toEqual([]);
			expect(db.all<{ name: string }>('SELECT name FROM _migrations')).toEqual([]);
		} finally {
			db.close();
		}
	});

	it('throws when the migrations directory is missing', () => {
		const db = new Database(':memory:');
		try {
			expect(() => runMigrations(db, '/definitely/not/here')).toThrow(
				'Migrations directory not found'
			);
		} finally {
			db.close();
		}
	});
});
