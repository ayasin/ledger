import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	send: vi.fn(),
	clientConfigs: [] as any[]
}));

vi.mock('@aws-sdk/client-s3', () => {
	class S3Client {
		constructor(public config: any) {
			mocks.clientConfigs.push(config);
		}
		send(command: any) {
			return mocks.send(command);
		}
	}
	class PutObjectCommand {
		constructor(public input: any) {}
	}
	class ListObjectsV2Command {
		constructor(public input: any) {}
	}
	class DeleteObjectCommand {
		constructor(public input: any) {}
	}
	return { S3Client, PutObjectCommand, ListObjectsV2Command, DeleteObjectCommand };
});

import { rotateS3Backups, uploadToS3, type S3BackupConfig } from '../../scripts/s3-lib';

describe('s3-lib', () => {
	let tempDir: string;
	let filePath: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), 'ledger-s3-'));
		filePath = join(tempDir, 'accounting-2025-01-01-00-00-00.db');
		writeFileSync(filePath, 'backup data');
		mocks.send.mockReset();
		mocks.send.mockImplementation(async (command: any) => {
			if (command?.input?.Body) {
				for await (const _chunk of command.input.Body) {
					// consume the stream like the real S3 client does
				}
			}
			return {};
		});
		mocks.clientConfigs.length = 0;
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	const baseConfig: S3BackupConfig = {
		region: 'us-east-1',
		bucket: 'my-bucket',
		maxBackups: 2
	};

	it('uploads a file using the basename when no key is provided', async () => {
		const key = await uploadToS3({ ...baseConfig, prefix: 'accounting/backups' }, filePath);
		expect(key).toBe('accounting/backups/accounting-2025-01-01-00-00-00.db');
		expect(mocks.send).toHaveBeenCalledTimes(1);
		const command = mocks.send.mock.calls[0][0];
		expect(command.constructor.name).toBe('PutObjectCommand');
		expect(command.input.Bucket).toBe('my-bucket');
		expect(command.input.Key).toBe('accounting/backups/accounting-2025-01-01-00-00-00.db');
		expect(command.input.Body.destroyed).toBe(true);
		expect(mocks.clientConfigs[0]).toEqual({ region: 'us-east-1' });
	});

	it('uploads with an explicit key and no prefix or endpoint', async () => {
		const key = await uploadToS3(baseConfig, filePath, 'custom.db');
		expect(key).toBe('custom.db');
		expect(mocks.send.mock.calls[0][0].input.Key).toBe('custom.db');
	});

	it('supports custom endpoints with path style', async () => {
		await uploadToS3(
			{ ...baseConfig, endpoint: 'http://minio:9000', prefix: 'p' },
			filePath
		);
		expect(mocks.clientConfigs[0]).toEqual({
			region: 'us-east-1',
			endpoint: 'http://minio:9000',
			forcePathStyle: true
		});
	});

	it('destroys the upload stream and rethrows when S3 fails', async () => {
		mocks.send.mockImplementation(async (command: any) => {
			for await (const _chunk of command.input.Body) {
				// consume the stream before failing
			}
			throw new Error('upload failed');
		});
		await expect(uploadToS3(baseConfig, filePath)).rejects.toThrow('upload failed');
		expect(mocks.send.mock.calls[0][0].input.Body.destroyed).toBe(true);
	});

	it('rotates old backups and deletes only matching files beyond the limit', async () => {
		mocks.send.mockImplementation(async (command: any) => {
			if (command.constructor.name === 'ListObjectsV2Command') {
				return {
					Contents: [
						{ Key: 'prefix/accounting-2025-01-01-00-00-00.db', LastModified: new Date('2025-01-01') },
						{ Key: 'prefix/accounting-2025-03-01-00-00-00.db', LastModified: new Date('2025-03-01') },
						{ Key: 'prefix/accounting-2025-02-01-00-00-00.db', LastModified: new Date('2025-02-01') },
						{ Key: 'prefix/notes.txt', LastModified: new Date('2025-04-01') }
					]
				};
			}
			return {};
		});

		await rotateS3Backups({ ...baseConfig, prefix: 'prefix', maxBackups: 1 });

		const list = mocks.send.mock.calls[0][0];
		expect(list.constructor.name).toBe('ListObjectsV2Command');
		expect(list.input).toEqual({ Bucket: 'my-bucket', Prefix: 'prefix/' });

		const deletes = mocks.send.mock.calls
			.map(([command]) => command)
			.filter((command) => command.constructor.name === 'DeleteObjectCommand');
		expect(deletes.map((command) => command.input.Key).sort()).toEqual([
			'prefix/accounting-2025-01-01-00-00-00.db',
			'prefix/accounting-2025-02-01-00-00-00.db'
		]);
	});

	it('does nothing when there are fewer backups than the limit or no contents', async () => {
		mocks.send.mockResolvedValue({
			Contents: [
				{ Key: 'accounting-2025-01-01-00-00-00.db', LastModified: new Date('2025-01-01') }
			]
		});
		await rotateS3Backups({ ...baseConfig, maxBackups: 5 });
		expect(mocks.send).toHaveBeenCalledTimes(1);

		mocks.send.mockReset();
		mocks.send.mockResolvedValue({});
		await rotateS3Backups({ ...baseConfig, maxBackups: 5 });
		expect(mocks.send).toHaveBeenCalledTimes(1);
	});
});
