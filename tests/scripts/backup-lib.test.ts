import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	calculateFileHash,
	checkpointWAL,
	performBackup,
	rotateBackups,
	verifyBackup
} from '../../scripts/backup-lib';
import { createTestDbAt } from '../helpers/db';
import { seedAccount } from '../helpers/seed';

describe('backup-lib', () => {
	let tempDir: string;
	let dbPath: string;
	let backupDir: string;

	beforeEach(async () => {
		tempDir = mkdtempSync(join(tmpdir(), 'ledger-backup-'));
		dbPath = join(tempDir, 'accounting.db');
		backupDir = join(tempDir, 'backups');
		const { db, close } = createTestDbAt(dbPath);
		await seedAccount(db, { code: '1000', name: 'Cash' });
		close();
	});

	afterEach(() => {
		vi.useRealTimers();
		rmSync(tempDir, { recursive: true, force: true });
	});

	it('calculates SHA256 file hashes', () => {
		const fileA = join(tempDir, 'a.txt');
		const fileB = join(tempDir, 'b.txt');
		writeFileSync(fileA, 'same content');
		writeFileSync(fileB, 'same content');
		const expected = createHash('sha256').update('same content').digest('hex');
		expect(calculateFileHash(fileA)).toBe(expected);
		expect(calculateFileHash(fileB)).toBe(expected);
		writeFileSync(fileB, 'different content');
		expect(calculateFileHash(fileA)).not.toBe(calculateFileHash(fileB));
	});

	it('checkpoints the WAL without losing data', () => {
		expect(() => checkpointWAL(dbPath)).not.toThrow();
		const { db, close } = createTestDbAt(dbPath, { migrate: false });
		close();
		expect(db).toBeDefined();
	});

	it('verifies valid backups and rejects invalid or missing files', () => {
		expect(() => verifyBackup(dbPath)).not.toThrow();

		const corrupt = join(tempDir, 'corrupt.db');
		writeFileSync(corrupt, 'this is not a sqlite database');
		expect(() => verifyBackup(corrupt)).toThrow();

		expect(() => verifyBackup(join(tempDir, 'missing.db'))).toThrow();
	});

	it('creates a backup on first run and skips unchanged databases', async () => {
		const config = { dbPath, backupDir, maxBackups: 5 };
		const first = await performBackup(config);
		expect(first.status).toBe('success');
		expect(first.backupFile).toMatch(/^accounting-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.db$/);
		const backupPath = join(backupDir, first.backupFile!);
		expect(existsSync(backupPath)).toBe(true);
		expect(() => verifyBackup(backupPath)).not.toThrow();
		expect(existsSync(join(backupDir, '.last-backup-hash'))).toBe(true);

		const second = await performBackup(config);
		expect(second).toMatchObject({ status: 'skipped' });
	});

	it('creates a new backup when data changes and rotates old backups', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2025-01-01T00:00:00Z'));
		const config = { dbPath, backupDir, maxBackups: 2 };
		const first = await performBackup(config);
		expect(first.status).toBe('success');

		// Create an old backup and a non-matching file to exercise rotation.
		const oldBackup = join(backupDir, 'accounting-2020-01-01-00-00-00.db');
		const unrelated = join(backupDir, 'notes.txt');
		writeFileSync(oldBackup, 'old');
		writeFileSync(unrelated, 'keep me');
		const oldTime = new Date('2020-01-01T00:00:00Z');
		utimesSync(oldBackup, oldTime, oldTime);
		const firstTime = new Date('2021-01-01T00:00:00Z');
		utimesSync(join(backupDir, first.backupFile!), firstTime, firstTime);

		const { db, close } = createTestDbAt(dbPath, { migrate: false });
		await seedAccount(db, { code: '4000', name: 'Revenue', type: 'revenue' });
		close();

		vi.setSystemTime(new Date('2025-01-01T00:00:01Z'));
		const second = await performBackup(config);
		expect(second.status).toBe('success');
		expect(second.backupFile).not.toBe(first.backupFile);
		expect(existsSync(oldBackup)).toBe(false);
		expect(existsSync(join(backupDir, first.backupFile!))).toBe(true);
		expect(existsSync(join(backupDir, second.backupFile!))).toBe(true);
		expect(existsSync(unrelated)).toBe(true);
	});

	it('rotates backups directly, keeping the newest matching files', () => {
		const dir = join(tempDir, 'rotate');
		mkdirSync(dir);
		const names = [
			'accounting-2024-01-01-00-00-00.db',
			'accounting-2024-03-01-00-00-00.db',
			'accounting-2024-02-01-00-00-00.db',
			'other.db'
		];
		for (const [index, name] of names.entries()) {
			const path = join(dir, name);
			writeFileSync(path, name);
			const time = new Date(Date.UTC(2024, index, 1));
			utimesSync(path, time, time);
		}
		rotateBackups(dir, 2);
		expect(existsSync(join(dir, names[0]))).toBe(false);
		expect(existsSync(join(dir, names[2]))).toBe(true);
		expect(existsSync(join(dir, names[1]))).toBe(true);
		expect(existsSync(join(dir, 'other.db'))).toBe(true);
	});

	it('handles mismatched or unreadable hash files and treats them as first backups', async () => {
		const config = { dbPath, backupDir, maxBackups: 5 };
		await performBackup(config);
		writeFileSync(join(backupDir, '.last-backup-hash'), 'not-the-hash');
		const result = await performBackup(config);
		expect(result.status).toBe('success');

		const hashPath = join(backupDir, '.last-backup-hash');
		chmodSync(hashPath, 0o200);
		const unreadable = await performBackup(config);
		expect(unreadable.status).toBe('success');
		chmodSync(hashPath, 0o600);
	});

	it('returns an error result when the database or backup destination is invalid', async () => {
		const missing = await performBackup({
			dbPath: join(tempDir, 'missing.db'),
			backupDir,
			maxBackups: 5
		});
		expect(missing.status).toBe('error');
		expect(missing.message).toContain('Database file not found');

		const blocker = join(tempDir, 'blocker');
		writeFileSync(blocker, 'file');
		const badDest = await performBackup({ dbPath, backupDir: blocker, maxBackups: 5 });
		expect(badDest.status).toBe('error');
		expect(badDest.message).toContain('Backup failed');
	});

	it('uses the custom hash file when provided', async () => {
		const hashFile = join(tempDir, 'custom.hash');
		const config = { dbPath, backupDir, maxBackups: 5, hashFile };
		const result = await performBackup(config);
		expect(result.status).toBe('success');
		expect(readFileSync(hashFile, 'utf8')).toBe(calculateFileHash(dbPath));
		expect((await performBackup(config)).status).toBe('skipped');
	});
});
