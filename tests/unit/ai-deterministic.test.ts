import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PatternService } from '../../src/lib/server/services/patterns';
import {
	ExchangeRateService,
	computeExchangeRateThousandths,
	computeReceiptTotalCents
} from '../../src/lib/server/services/exchange-rate';
import { MultiCurrencyValidationService } from '../../src/lib/server/services/multi-currency';
import { createTestDb, type TestDatabase } from '../helpers/db';
import { seedAccount, seedCategory, seedTag, seedTransaction } from '../helpers/seed';

describe('PatternService', () => {
	let testDb: TestDatabase;
	let service: PatternService;

	beforeEach(() => {
		testDb = createTestDb();
		service = new PatternService(testDb.db);
	});

	afterEach(() => {
		testDb.close();
	});

	it('aggregates historical category/tag patterns from similar transactions', async () => {
		const account = await seedAccount(testDb.db);
		const food = await seedCategory(testDb.db, { name: 'Food' });
		const travel = await seedCategory(testDb.db, { name: 'Travel' });
		const work = await seedTag(testDb.db, { name: 'work' });
		const personal = await seedTag(testDb.db, { name: 'personal' });

		const hist1 = await seedTransaction(testDb.db, account.id!, {
			counterparty: 'UBER *TRIP 111',
			memo: 'Airport ride',
			total_cents: 1000,
			category_id: travel.id!
		});
		const hist2 = await seedTransaction(testDb.db, account.id!, {
			counterparty: 'Uber Trip',
			memo: 'Dinner ride',
			total_cents: 2000,
			category_id: travel.id!
		});
		// Similar transaction with duplicate category lines should count the category once.
		const multiLine = await new (await import('../../src/lib/server/repositories/transactions')).TransactionRepository(
			testDb.db
		).create(
			{
				transaction_date: new Date('2025-01-01T00:00:00Z'),
				account_id: account.id!,
				counterparty: 'Uber Trip Multi',
				total_cents: 1000,
				status: 'posted'
			} as any,
			[
				{ description: 'Ride', amount_cents: 600, category_id: travel.id! },
				{ description: 'Ride fee', amount_cents: 400, category_id: travel.id! }
			]
		);
		await seedTransaction(testDb.db, account.id!, {
			counterparty: 'Grocery Store',
			lineDescription: 'Groceries',
			total_cents: 3000,
			category_id: food.id!
		});
		await seedTransaction(testDb.db, account.id!, {
			counterparty: 'Completely Unrelated',
			lineDescription: 'Zzz',
			total_cents: 500
		});
		await seedTransaction(testDb.db, account.id!, {
			counterparty: 'Uber Food Stop',
			total_cents: 800,
			category_id: food.id!
		});
		const { TransactionRepository } = await import('../../src/lib/server/repositories/transactions');
		const txRepo = new TransactionRepository(testDb.db);
		await txRepo.addTag(hist1.id!, work.id);
		await txRepo.addTag(hist1.id!, personal.id);
		await txRepo.addTag(hist2.id!, work.id);
		const target = await seedTransaction(testDb.db, account.id!, {
			counterparty: 'UBER *TRIP 222',
			total_cents: 1500,
			category_id: travel.id!
		});

		const context = await service.getContext(target.id!);
		expect(context.accountCurrency).toBe('USD');
		expect(context.categories[0]).toMatchObject({
			category_id: travel.id,
			category_name: 'Travel',
			count: 3
		});
		expect(context.categories[0].examples).toHaveLength(3);
		expect(context.categories[1]).toMatchObject({
			category_id: food.id,
			category_name: 'Food',
			count: 1
		});
		expect(multiLine.id).toBeDefined();
		expect(context.tags).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ tag_id: work.id, tag_name: 'work', count: 2 }),
				expect.objectContaining({ tag_id: personal.id, count: 1 })
			])
		);
		expect(context.similarTransactions.length).toBeGreaterThanOrEqual(1);
		expect(context.similarTransactions[0]).toMatchObject({
			transaction_id: expect.any(Number),
			category_ids: [travel.id]
		});
	});

	it('returns empty context for missing or tokenless transactions', async () => {
		expect(await service.getContext(99999)).toEqual({
			accountCurrency: 'USD',
			categories: [],
			tags: [],
			similarTransactions: []
		});
		const account = await seedAccount(testDb.db, { code: '2000' });
		const blank = await seedTransaction(testDb.db, account.id!, {
			counterparty: null,
			memo: null,
			reference: null
		});
		expect(await service.getContext(blank.id!)).toEqual({
			accountCurrency: 'USD',
			categories: [],
			tags: [],
			similarTransactions: []
		});
	});
});

describe('ExchangeRateService', () => {
	let testDb: TestDatabase;
	let service: ExchangeRateService;

	beforeEach(() => {
		testDb = createTestDb();
		service = new ExchangeRateService(testDb.db);
	});

	afterEach(() => {
		testDb.close();
	});

	it('computes receipt totals and exchange rates', () => {
		expect(computeReceiptTotalCents(1000, 18182)).toBe(18182);
		expect(computeExchangeRateThousandths(18182, 1000)).toBe(18182);
		expect(computeExchangeRateThousandths(100, 0)).toBeNull();
	});

	it('finds consistent same-account/same-day rate evidence', async () => {
		const account = await seedAccount(testDb.db, { code: '1111', currency: 'USD' });
		await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-01-15T00:00:00Z'),
			total_cents: 1000,
			receipt_currency: 'MXN',
			receipt_total_cents: 18182,
			exchange_rate_thousandths: 18182
		});
		const fee = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-01-15T05:00:00Z'),
			total_cents: 50
		});
		const evidence = await service.getSameDayRateEvidence(account.id!, fee.transaction_date, {
			excludeTransactionId: fee.id
		});
		expect(evidence).toMatchObject({
			receipt_currency: 'MXN',
			exchange_rate_thousandths: 18182,
			sample_count: 1
		});

		const filtered = await service.getSameDayRateEvidence(account.id!, '2025-01-15', {
			foreignCurrency: 'MXN'
		});
		expect(filtered?.sample_count).toBe(1);
		expect(
			await service.getSameDayRateEvidence(account.id!, '2025-01-15', {
				foreignCurrency: 'EUR'
			})
		).toBeNull();
	});

	it('rejects conflicting rates, multiple currencies, other days/accounts, or invalid rows', async () => {
		const account1 = await seedAccount(testDb.db, { code: '1111', currency: 'USD' });
		const account2 = await seedAccount(testDb.db, { code: '2222', currency: 'USD' });
		const base = {
			transaction_date: new Date('2025-01-15T00:00:00Z'),
			total_cents: 1000,
			receipt_currency: 'MXN',
			receipt_total_cents: 18000,
			exchange_rate_thousandths: 18000
		};
		await seedTransaction(testDb.db, account1.id!, base);
		await seedTransaction(testDb.db, account1.id!, {
			...base,
			exchange_rate_thousandths: 25000
		});
		expect(await service.getSameDayRateEvidence(account1.id!, '2025-01-15')).toBeNull();

		// Consistent duplicate rates pass.
		testDb.db.run('DELETE FROM transactions');
		await seedTransaction(testDb.db, account1.id!, { ...base, exchange_rate_thousandths: 18000 });
		await seedTransaction(testDb.db, account1.id!, { ...base, exchange_rate_thousandths: 18050 });
		expect(
			(await service.getSameDayRateEvidence(account1.id!, '2025-01-15'))?.exchange_rate_thousandths
		).toBe(18000);

		// Multiple currencies -> ambiguous.
		await seedTransaction(testDb.db, account1.id!, {
			...base,
			receipt_currency: 'EUR',
			exchange_rate_thousandths: 9000
		});
		expect(await service.getSameDayRateEvidence(account1.id!, '2025-01-15')).toBeNull();

		// Different account / different day.
		expect(await service.getSameDayRateEvidence(account2.id!, '2025-01-15')).toBeNull();
		expect(await service.getSameDayRateEvidence(account1.id!, '2025-01-16')).toBeNull();
	});

	it('ignores rows with invalid currency or zero total', async () => {
		const account = await seedAccount(testDb.db, { code: '3333' });
		await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-02-01T00:00:00Z'),
			total_cents: 1000,
			receipt_currency: 'US',
			receipt_total_cents: 1000,
			exchange_rate_thousandths: 1000
		});
		expect(await service.getSameDayRateEvidence(account.id!, '2025-02-01')).toBeNull();
	});
});

describe('MultiCurrencyValidationService', () => {
	const service = new MultiCurrencyValidationService();

	it('validates and rewrites lines proportionally with deterministic remainder', () => {
		const tx = { total_cents: 1000 };
		const lines = [{ id: 1, amount_cents: 333 }, { id: 2, amount_cents: 333 }, { id: 3, amount_cents: 334 }];
		const result = service.validateAndPrepare(tx, lines, {
			receipt_currency: 'mxn',
			exchange_rate_thousandths: 18000
		});
		expect(result.valid).toBe(true);
		expect(result.prepared).toMatchObject({
			receipt_currency: 'MXN',
			exchange_rate_thousandths: 18000,
			receipt_total_cents: 18000
		});
		expect(result.prepared!.line_amounts.reduce((a, b) => a + b, 0)).toBe(18000);
		expect(result.prepared!.line_amounts[2]).toBe(18000 - result.prepared!.line_amounts[0] - result.prepared!.line_amounts[1]);
	});

	it('rejects invalid currency, rate, total, empty lines, mismatched receipt total, or line sum', () => {
		const tx = { total_cents: 1000 };
		const lines = [{ id: 1, amount_cents: 1000 }];
		expect(
			service.validateAndPrepare(tx, lines, { receipt_currency: 'usd1', exchange_rate_thousandths: 1000 }).valid
		).toBe(false);
		expect(
			service.validateAndPrepare(tx, lines, { receipt_currency: 'USD', exchange_rate_thousandths: 0 }).valid
		).toBe(false);
		expect(
			service.validateAndPrepare({ total_cents: 0 }, lines, {
				receipt_currency: 'USD',
				exchange_rate_thousandths: 1000
			}).valid
		).toBe(false);
		expect(
			service.validateAndPrepare(tx, [], { receipt_currency: 'USD', exchange_rate_thousandths: 1000 }).valid
		).toBe(false);
		expect(
			service.validateAndPrepare(tx, lines, {
				receipt_currency: 'USD',
				exchange_rate_thousandths: 1000,
				receipt_total_cents: 999
			}).valid
		).toBe(false);
		expect(
			service.validateAndPrepare(tx, [{ id: 1, amount_cents: 999 }], {
				receipt_currency: 'USD',
				exchange_rate_thousandths: 1000
			}).valid
		).toBe(false);
		// Positive total/rate can still round to a zero receipt total.
		expect(
			service.validateAndPrepare({ total_cents: 1 }, [{ id: 1, amount_cents: 1 }], {
				receipt_currency: 'USD',
				exchange_rate_thousandths: 1
			}).valid
		).toBe(false);
	});
});
