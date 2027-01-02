import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	applyImportAutoClassification,
	classifyImportedTransaction,
	loadImportHistory,
	type HistoricalClassificationCandidate
} from '../../src/lib/server/services/import-auto-classify';
import { TransactionRepository } from '../../src/lib/server/repositories/transactions';
import { createTestDb, type TestDatabase } from '../helpers/db';
import { seedAccount, seedCategory, seedTag, seedTransaction } from '../helpers/seed';

function candidate(
	id: number,
	overrides: Partial<HistoricalClassificationCandidate> = {}
): HistoricalClassificationCandidate {
	return {
		id,
		counterparty: 'Uber',
		memo: null,
		reference: null,
		categoryIds: [],
		tagIds: [],
		...overrides
	};
}

describe('import auto classification from history', () => {
	let testDb: TestDatabase;

	beforeEach(() => {
		testDb = createTestDb();
	});

	afterEach(() => {
		testDb.close();
	});

	it('loads historical transactions with deduplicated categories and tags', async () => {
		const account = await seedAccount(testDb.db);
		const food = await seedCategory(testDb.db, { name: 'Food' });
		const travel = await seedCategory(testDb.db, { name: 'Travel' });
		const work = await seedTag(testDb.db, { name: 'work' });
		const tx = await seedTransaction(
			testDb.db,
			account.id!,
			{ counterparty: 'UBER *TRIP', memo: null, reference: 'REF-1' },
			[
				{ description: 'Ride', amount_cents: 600, category_id: food.id! },
				{ description: 'Tip', amount_cents: 100, category_id: food.id! },
				{ description: 'Other', amount_cents: 300, category_id: travel.id! }
			]
		);
		const repo = new TransactionRepository(testDb.db);
		await repo.addTag(tx.id!, work.id!);
		await seedTransaction(testDb.db, account.id!, {
			counterparty: 'Ignored Void',
			status: 'void'
		});

		const history = loadImportHistory(testDb.db);
		expect(history).toHaveLength(1);
		expect(history[0]).toMatchObject({
			id: tx.id,
			counterparty: 'UBER *TRIP',
			reference: 'REF-1'
		});
		expect(history[0].categoryIds.sort((a, b) => a - b)).toEqual(
			[food.id!, travel.id!].sort((a, b) => a - b)
		);
		expect(history[0].tagIds).toEqual([work.id]);
		expect(loadImportHistory(testDb.db)).toHaveLength(1);
	});

	it('returns no classification for empty/unmatched input', () => {
		expect(classifyImportedTransaction([], { counterparty: 'Uber' })).toEqual({
			categoryId: null,
			tagIds: []
		});
		expect(
			classifyImportedTransaction([candidate(1, { categoryIds: [1], tagIds: [1] })], {
				counterparty: 'Completely Different Merchant'
			})
		).toEqual({ categoryId: null, tagIds: [] });
		expect(classifyImportedTransaction([candidate(1)], { counterparty: '   ' })).toEqual({
			categoryId: null,
			tagIds: []
		});
	});

	it('classifies categories and tags only when a strong historical majority agrees', () => {
		const history = [
			candidate(1, { categoryIds: [10], tagIds: [100, 101], memo: 'Ride' }),
			candidate(2, { categoryIds: [10], tagIds: [100], reference: 'Ride ref' }),
			candidate(3, { categoryIds: [20], tagIds: [] })
		];
		expect(classifyImportedTransaction(history, { counterparty: 'Uber Trip' })).toEqual({
			categoryId: 10,
			tagIds: [100]
		});

		// Category tie is ambiguous, while tags with enough support still apply.
		const tied = [
			candidate(1, { categoryIds: [10], tagIds: [100] }),
			candidate(2, { categoryIds: [20], tagIds: [100] })
		];
		expect(classifyImportedTransaction(tied, { counterparty: 'Uber' })).toEqual({
			categoryId: null,
			tagIds: [100]
		});

		// Only one of three similar transactions has a category/tag -> no auto-apply.
		const minority = [
			candidate(1, { categoryIds: [10], tagIds: [100] }),
			candidate(2),
			candidate(3)
		];
		expect(classifyImportedTransaction(minority, { counterparty: 'Uber' })).toEqual({
			categoryId: null,
			tagIds: []
		});
	});

	it('applies category only to uncategorized lines and adds missing tags', async () => {
		const account = await seedAccount(testDb.db);
		const food = await seedCategory(testDb.db, { name: 'Food' });
		const work = await seedTag(testDb.db, { name: 'work' });
		const history = [
			candidate(1, { categoryIds: [food.id!], tagIds: [work.id!] })
		];
		const repo = new TransactionRepository(testDb.db);
		const target = await repo.create(
			{
				transaction_date: new Date('2025-01-15T00:00:00Z'),
				account_id: account.id!,
				counterparty: 'Uber Trip',
				total_cents: 1000,
				status: 'posted'
			} as any,
			[
				{ description: 'Ride', amount_cents: 600, category_id: null },
				{ description: 'Tip', amount_cents: 400, category_id: null }
			]
		);
		const classificationInput = {
			counterparty: target.counterparty,
			memo: target.memo,
			reference: target.reference,
			description: target.lines[0].description
		};
		const result = applyImportAutoClassification(testDb.db, target.id!, classificationInput, history);
		expect(result).toEqual({ categorized: true, tagIds: [work.id!] });
		const updated = await repo.findById(target.id!);
		expect(updated!.lines.every((line) => line.category_id === food.id)).toBe(true);
		expect(updated!.tags?.map((tag) => tag.id)).toEqual([work.id]);

		// Running again does not duplicate tags.
		const second = applyImportAutoClassification(
			testDb.db,
			target.id!,
			classificationInput,
			history
		);
		expect(second).toEqual({ categorized: false, tagIds: [work.id!] });
		const final = await repo.findById(target.id!);
		expect(final!.tags).toHaveLength(1);
	});

	it('returns no changes when there is no historical match', async () => {
		const account = await seedAccount(testDb.db);
		const repo = new TransactionRepository(testDb.db);
		const target = await seedTransaction(testDb.db, account.id!, {
			counterparty: 'Brand New Merchant'
		});
		const result = applyImportAutoClassification(
			testDb.db,
			target.id!,
			{ counterparty: 'Brand New Merchant', memo: null, reference: null, description: null },
			[]
		);
		expect(result).toEqual({ categorized: false, tagIds: [] });
		const full = await repo.findById(target.id!);
		expect(full!.lines[0].category_id).toBeNull();
		expect(full!.tags).toEqual([]);
	});
});
