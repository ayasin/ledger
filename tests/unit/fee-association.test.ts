import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FeeAssociationService } from '../../src/lib/server/services/fee-association';
import { TransactionLinkRepository } from '../../src/lib/server/repositories/transaction-links';
import { createTestDb, type TestDatabase } from '../helpers/db';
import { seedAccount, seedTransaction } from '../helpers/seed';

describe('FeeAssociationService', () => {
	let testDb: TestDatabase;
	let service: FeeAssociationService;

	beforeEach(() => {
		testDb = createTestDb();
		service = new FeeAssociationService(testDb.db);
	});

	afterEach(() => {
		testDb.close();
	});

	it('detects fee text keywords', () => {
		expect(service.isFeeText('WISE TRANSFER FEE')).toBe(true);
		expect(service.isFeeText('ATM Fee')).toBe(true);
		expect(service.isFeeText('Groceries')).toBe(false);
	});

	it('builds nearby same-account and cross-account Wise candidates with ranking hints', async () => {
		const checking = await seedAccount(testDb.db, { code: '1111', name: 'Checking' });
		const savings = await seedAccount(testDb.db, { code: '2222', name: 'Savings' });
		const transfer = await seedTransaction(testDb.db, checking.id!, {
			transaction_date: new Date('2025-01-04T00:00:00Z'),
			counterparty: 'Wise Transfer',
			total_cents: 100000,
			reference: 'WISE-1'
		});
		const crossAccount = await seedTransaction(testDb.db, savings.id!, {
			transaction_date: new Date('2025-01-03T00:00:00Z'),
			counterparty: 'WISE Europe',
			total_cents: 50000,
			reference: 'WISE-1'
		});
		const fee = await seedTransaction(testDb.db, checking.id!, {
			transaction_date: new Date('2025-01-05T00:00:00Z'),
			counterparty: 'WISE FEE',
			total_cents: 450,
			reference: 'WISE-1'
		});
		await seedTransaction(testDb.db, checking.id!, {
			transaction_date: new Date('2024-10-01T00:00:00Z'),
			counterparty: 'Old Wise Transfer',
			total_cents: 10000
		});

		const context = await service.getFeeContext(fee.id!);
		expect(context).not.toBeNull();
		expect(context!.nearby_candidates.map((c) => c.transaction_id)).toEqual(
			expect.arrayContaining([transfer.id, crossAccount.id])
		);
		expect(context!.nearby_candidates.length).toBeLessThanOrEqual(10);
		const top = context!.nearby_candidates[0];
		expect(top).toMatchObject({ transaction_id: transfer.id, account_name: 'Checking' });
		expect(context!.nearby_candidates.find((c) => c.transaction_id === crossAccount.id)?.account_name).toBe(
			'Savings'
		);
	});

	it('detects small-amount fee candidates only when a transfer-like nearby transaction exists', async () => {
		const account = await seedAccount(testDb.db, { code: '1111' });
		const small = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-01-05T00:00:00Z'),
			counterparty: 'Misc',
			total_cents: 500
		});
		expect(await service.getFeeContext(small.id!)).toBeNull();

		await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-01-04T00:00:00Z'),
			counterparty: 'Wise Transfer',
			total_cents: 10000
		});
		expect(await service.getFeeContext(small.id!)).not.toBeNull();

		const nonFee = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-01-05T00:00:00Z'),
			counterparty: 'Lunch',
			total_cents: 2500
		});
		expect(await service.getFeeContext(nonFee.id!)).toBeNull();
		expect(await service.getFeeContext(99999)).toBeNull();
	});

	it('returns an empty-candidate context for a keyword fee with no nearby transactions', async () => {
		const account = await seedAccount(testDb.db, { code: '5555' });
		const fee = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-05-05T00:00:00Z'),
			counterparty: 'Bank Fee',
			total_cents: 100
		});
		const context = await service.getFeeContext(fee.id!);
		expect(context).toEqual({
			transaction_id: fee.id,
			nearby_candidates: [],
			existing_links: []
		});
	});

	it('allows DAG links without flagging false cycles', async () => {
		const account = await seedAccount(testDb.db, { code: '5556' });
		const fee = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-05-05T00:00:00Z'),
			counterparty: 'Wise Fee',
			total_cents: 100
		});
		const principal = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-05-04T00:00:00Z'),
			counterparty: 'Wise Transfer',
			total_cents: 10000
		});
		const x = await seedTransaction(testDb.db, account.id!, { total_cents: 10 });
		const y = await seedTransaction(testDb.db, account.id!, { total_cents: 20 });
		const links = new TransactionLinkRepository(testDb.db);
		await links.create({ transaction_id: principal.id!, related_transaction_id: x.id!, relationship: 'other' });
		await links.create({ transaction_id: x.id!, related_transaction_id: y.id!, relationship: 'other' });
		await links.create({ transaction_id: principal.id!, related_transaction_id: y.id!, relationship: 'other' });
		expect(
			await service.validateFeeSuggestion({
				feeTransactionId: fee.id!,
				principalTransactionId: principal.id!,
				candidateIds: [principal.id!]
			})
		).toEqual({ valid: true });
	});

	it('validates fee targets, conflicts, self-links, missing rows, and cycles', async () => {
		const account = await seedAccount(testDb.db, { code: '1111' });
		const fee = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-01-05T00:00:00Z'),
			counterparty: 'Wise Fee',
			total_cents: 450
		});
		const principal1 = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-01-04T00:00:00Z'),
			counterparty: 'Wise Transfer',
			total_cents: 10000
		});
		const principal2 = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-01-04T00:00:00Z'),
			counterparty: 'Wise Transfer 2',
			total_cents: 20000
		});
		const candidates = [principal1.id!, principal2.id!];

		expect(await service.validateFeeSuggestion({
			feeTransactionId: fee.id!,
			principalTransactionId: fee.id!,
			candidateIds: [fee.id!, ...candidates]
		})).toEqual({ valid: false, error: 'A transaction cannot be linked to itself' });

		expect(await service.validateFeeSuggestion({
			feeTransactionId: fee.id!,
			principalTransactionId: 99999,
			candidateIds: candidates
		})).toEqual({ valid: false, error: 'Target transaction is not in the provided nearby candidate set' });

		expect((await service.validateFeeSuggestion({
			feeTransactionId: fee.id!,
			principalTransactionId: 88888,
			candidateIds: [88888]
		})).valid).toBe(false);

		const links = new TransactionLinkRepository(testDb.db);
		expect((await service.validateFeeSuggestion({
			feeTransactionId: fee.id!,
			principalTransactionId: principal1.id!,
			candidateIds: candidates
		})).valid).toBe(true);

		await links.create({
			transaction_id: fee.id!,
			related_transaction_id: principal1.id!,
			relationship: 'fee_for'
		});
		// Same link is idempotent/valid.
		expect((await service.validateFeeSuggestion({
			feeTransactionId: fee.id!,
			principalTransactionId: principal1.id!,
			candidateIds: candidates
		})).valid).toBe(true);

		// Conflicting fee_for link rejected.
		const conflict = await service.validateFeeSuggestion({
			feeTransactionId: fee.id!,
			principalTransactionId: principal2.id!,
			candidateIds: candidates
		});
		expect(conflict).toEqual({ valid: false, error: 'Fee already has a conflicting fee_for link' });

		// Cycle: principal1 -> fee already exists would make fee -> principal1 a cycle.
		await links.create({
			transaction_id: principal1.id!,
			related_transaction_id: fee.id!,
			relationship: 'other'
		});
		const cycle = await service.validateFeeSuggestion({
			feeTransactionId: fee.id!,
			principalTransactionId: principal1.id!,
			candidateIds: candidates
		});
		expect(cycle).toEqual({ valid: false, error: 'Creating this link would create a cycle' });
	});
});
