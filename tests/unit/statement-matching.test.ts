import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	ExistingTransactionMatchService,
	type StatementExistingMatchInput
} from '../../src/lib/server/services/statement-matching';
import { createTestDb, type TestDatabase } from '../helpers/db';
import { seedAccount, seedTransaction } from '../helpers/seed';

const baseInput: StatementExistingMatchInput = {
	transaction_date: new Date('2025-01-15T00:00:00Z'),
	amount_cents: -1234,
	counterparty: 'Uber',
	reference: null
};

describe('ExistingTransactionMatchService', () => {
	let testDb: TestDatabase;
	let service: ExistingTransactionMatchService;

	beforeEach(() => {
		testDb = createTestDb();
		service = new ExistingTransactionMatchService(testDb.db);
	});

	afterEach(() => {
		testDb.close();
	});

	it('matches same-currency existing transactions using absolute amount, date, and counterparty', async () => {
		const account = await seedAccount(testDb.db, { name: 'Checking', currency: 'USD' });
		const tx = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-01-15T00:00:00Z'),
			counterparty: 'Uber Trip',
			total_cents: 1234,
			reference: 'REF-123'
		});
		const matches = await service.findMatches(
			{ ...baseInput, reference: 'ref-123' },
			account
		);
		expect(matches).toHaveLength(1);
		expect(matches[0].transaction).toMatchObject({
			id: tx.id,
			account_name: 'Checking',
			account_currency: 'USD',
			total_cents: 1234
		});
		expect(matches[0].score).toBe(105);
		expect(matches[0].confidence).toBe('high');
		expect(matches[0].reasons).toEqual(
			expect.arrayContaining([
				'Exact amount match ($12.34 USD)',
				'Same date',
				'Same account',
				'Reference matches',
				'Counterparty matches exactly'
			])
		);
	});

	it('requires amount within tolerance for same currency and reports mismatches', async () => {
		const account = await seedAccount(testDb.db, { currency: 'USD' });
		await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-01-15T00:00:00Z'),
			counterparty: 'Uber',
			total_cents: 1334
		});
		const near = await service.findMatches(baseInput, account);
		expect(near).toHaveLength(1);
		expect(near[0].reasons).toContain('Amount within tolerance ($1.00 difference in USD)');
		expect(near[0].score).toBe(85);

		const outside = await service.findMatches(
			{ ...baseInput, amount_cents: -2000 },
			account
		);
		expect(outside).toEqual([]);
	});

	it('uses receipt amounts when the existing transaction receipt currency is the target currency', async () => {
		const account = await seedAccount(testDb.db, { currency: 'USD' });
		await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-01-15T00:00:00Z'),
			counterparty: 'Uber',
			total_cents: 9999,
			receipt_currency: 'USD',
			receipt_total_cents: 1234
		});
		const matches = await service.findMatches(baseInput, account);
		expect(matches).toHaveLength(1);
		expect(matches[0].reasons).toContain('Exact amount match ($12.34 USD)');
	});

	it('matches counterparty and date only when currencies differ', async () => {
		const usd = await seedAccount(testDb.db, { code: '1111', currency: 'USD' });
		const mxn = await seedAccount(testDb.db, { code: '2222', name: 'MXN Card', currency: 'MXN' });
		const foreign = await seedTransaction(testDb.db, mxn.id!, {
			transaction_date: new Date('2025-01-15T00:00:00Z'),
			counterparty: 'Uber',
			total_cents: 99999
		});
		const matches = await service.findMatches(baseInput, usd);
		expect(matches).toHaveLength(1);
		expect(matches[0].transaction.id).toBe(foreign.id);
		expect(matches[0].reasons).toContain(
			'Currencies differ (account USD, existing MXN); matched on counterparty and date'
		);
		expect(matches[0].confidence).toBe('medium');
	});

	it('scores date windows, partial counterparty matches, and excludes outside/void rows', async () => {
		const account = await seedAccount(testDb.db, { currency: 'USD' });
		const oneDay = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-01-16T00:00:00Z'),
			counterparty: 'Uber Eats',
			total_cents: 1234
		});
		await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-01-17T00:00:00Z'),
			counterparty: 'Uber',
			total_cents: 1234
		});
		await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-01-20T00:00:00Z'),
			counterparty: 'Uber',
			total_cents: 1234
		});
		await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-01-21T00:00:00Z'),
			counterparty: 'Uber',
			total_cents: 1234
		});
		await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-01-15T00:00:00Z'),
			counterparty: 'Uber',
			total_cents: 1234,
			status: 'void'
		});

		const matches = await service.findMatches(
			{ ...baseInput, counterparty: 'Uber Trip' },
			account
		);
		expect(matches).toHaveLength(3);
		const partial = matches.find((match) => match.transaction.id === oneDay.id)!;
		expect(partial.reasons.join(' ')).toContain('Counterparty similarity');
		expect(partial.reasons).toContain('Date within 1 day');
		expect(partial.mismatches).toContain('Date differs by 1 day');
		expect(matches.some((match) => match.reasons.includes('Date within 2 days'))).toBe(true);
		expect(matches.some((match) => match.reasons.includes('Date within 5 days'))).toBe(true);
	});

	it('uses memo fallback, favors same account, and limits results to five', async () => {
		const account = await seedAccount(testDb.db, { code: '1111', currency: 'USD' });
		const other = await seedAccount(testDb.db, { code: '2222', currency: 'USD' });
		await seedTransaction(testDb.db, other.id!, {
			transaction_date: new Date('2025-01-15T00:00:00Z'),
			counterparty: null,
			memo: 'Uber',
			total_cents: 1234
		});
		const memoMatch = await service.findMatches(baseInput, account);
		expect(memoMatch).toHaveLength(1);
		expect(memoMatch[0].transaction.account_name).toBeDefined();
		for (let index = 0; index < 6; index++) {
			await seedTransaction(testDb.db, account.id!, {
				transaction_date: new Date('2025-01-15T00:00:00Z'),
				counterparty: 'Uber',
				total_cents: 1234
			});
		}
		const matches = await service.findMatches(baseInput, account);
		expect(matches).toHaveLength(5);
		expect(matches[0].reasons).toContain('Same account');
		expect(matches.every((match) => match.score === 95)).toBe(true);

		const otherAccountMatches = await service.findMatches(baseInput, {
			...account,
			id: 99999
		});
		expect(otherAccountMatches.length).toBe(5);
	});

	it('returns no matches without a counterparty', async () => {
		const account = await seedAccount(testDb.db, { currency: 'USD' });
		await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-01-15T00:00:00Z'),
			counterparty: 'Uber',
			total_cents: 1234
		});
		expect(await service.findMatches({ ...baseInput, counterparty: null }, account)).toEqual([]);
		expect(await service.findMatches({ ...baseInput, counterparty: '  ' }, account)).toEqual([]);
	});
});
