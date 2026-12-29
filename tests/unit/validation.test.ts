import { describe, expect, it } from 'vitest';
import {
	accountFilterSchema,
	categoryFilterSchema,
	createAccountSchema,
	createCategorySchema,
	createTagSchema,
	createTransactionSchema,
	createUserSchema,
	listQuerySchema,
	loginSchema,
	transactionFilterSchema,
	transactionLineSchema,
	updateAccountSchema,
	updateAiSettingsSchema,
	updateCategorySchema,
	updateTagSchema,
	updateTransactionSchema
} from '../../src/lib/server/services/validation';

describe('validation schemas', () => {
	describe('accounts', () => {
		it('applies defaults when creating an account', () => {
			expect(createAccountSchema.parse({ code: '1000', name: 'Cash', type: 'asset' })).toEqual({
				code: '1000',
				name: 'Cash',
				type: 'asset',
				currency: 'USD',
				status: 'active'
			});
		});

		it('accepts nullable optional fields', () => {
			expect(
				createAccountSchema.parse({
					code: '1000',
					name: 'Cash',
					type: 'asset',
					description: null,
					parent_id: null
				})
			).toMatchObject({ description: null, parent_id: null });
		});

		it.each([
			[{ code: '', name: 'Cash', type: 'asset' }],
			[{ code: '1000', name: '', type: 'asset' }],
			[{ code: '1000', name: 'Cash', type: 'invalid' }],
			[{ code: '1000', name: 'Cash', type: 'asset', currency: 'US' }],
			[{ code: '1000', name: 'Cash', type: 'asset', parent_id: 0 }],
			[{ code: '1000', name: 'Cash', type: 'asset', status: 'closed' }]
		])('rejects invalid account payload %j', (payload) => {
			expect(createAccountSchema.safeParse(payload).success).toBe(false);
		});

		it('supports partial account updates', () => {
			expect(updateAccountSchema.parse({ name: 'Checking' })).toMatchObject({ name: 'Checking' });
		});

		it('parses account filters with coercion', () => {
			expect(
				accountFilterSchema.parse({ page: '2', limit: '10', type: 'asset', parent_id: '4' })
			).toMatchObject({ page: 2, limit: 10, type: 'asset', parent_id: 4, order: 'asc' });
			expect(accountFilterSchema.safeParse({ type: 'nope' }).success).toBe(false);
			expect(accountFilterSchema.safeParse({ page: '0' }).success).toBe(false);
			expect(accountFilterSchema.safeParse({ order: 'up' }).success).toBe(false);
		});
	});

	describe('categories', () => {
		it('creates a category with defaults', () => {
			expect(createCategorySchema.parse({ name: 'Food' })).toEqual({
				name: 'Food',
				status: 'active'
			});
		});

		it('validates colors and budget amounts', () => {
			expect(createCategorySchema.parse({ name: 'Food', color: '#A1b2C3', budget_amount_cents: 0 })).toMatchObject({
				color: '#A1b2C3',
				budget_amount_cents: 0
			});
			expect(createCategorySchema.safeParse({ name: 'Food', color: 'red' }).success).toBe(false);
			expect(createCategorySchema.safeParse({ name: 'Food', budget_amount_cents: -1 }).success).toBe(false);
			expect(createCategorySchema.safeParse({ name: 'Food', type: null, parent_id: null, description: null, color: null, budget_amount_cents: null }).success).toBe(true);
		});

		it('supports partial updates and filters', () => {
			expect(updateCategorySchema.parse({ description: 'Meals' })).toMatchObject({ description: 'Meals' });
			expect(categoryFilterSchema.parse({ status: 'active' })).toMatchObject({ status: 'active' });
			expect(categoryFilterSchema.safeParse({ status: 'deleted' }).success).toBe(false);
		});
	});

	describe('tags', () => {
		it('creates and updates tags', () => {
			expect(createTagSchema.parse({ name: 'work' })).toEqual({ name: 'work' });
			expect(createTagSchema.parse({ name: 'work', color: '#000000' })).toMatchObject({ color: '#000000' });
			expect(createTagSchema.safeParse({ name: '' }).success).toBe(false);
			expect(createTagSchema.safeParse({ name: 'x'.repeat(101) }).success).toBe(false);
			expect(createTagSchema.safeParse({ name: 'work', color: 'blue' }).success).toBe(false);
			expect(updateTagSchema.parse({ color: null })).toEqual({ color: null });
		});
	});

	describe('transaction lines', () => {
		it('accepts same-currency lines', () => {
			expect(transactionLineSchema.parse({ amount_cents: 100 })).toEqual({ amount_cents: 100 });
		});

		it('accepts complete multi-currency lines', () => {
			expect(
				transactionLineSchema.parse({
					amount_cents: 100,
					original_amount_cents: 2000,
					original_currency: 'MXN',
					exchange_rate_thousandths: 50
				})
			).toMatchObject({ original_currency: 'MXN' });
		});

		it.each([
			[{ amount_cents: 100, original_amount_cents: 2000 }],
			[{ amount_cents: 100, original_currency: 'MXN' }],
			[{ amount_cents: 100, exchange_rate_thousandths: 50 }],
			[{ amount_cents: 100, original_amount_cents: 2000, original_currency: 'MXN', exchange_rate_thousandths: 0 }],
			[{ amount_cents: 1.5 }]
		])('rejects invalid line %j', (line) => {
			expect(transactionLineSchema.safeParse(line).success).toBe(false);
		});
	});

	describe('transactions', () => {
		const valid = {
			transaction_date: '2025-01-15',
			account_id: 1,
			total_cents: 1000,
			lines: [{ amount_cents: 1000 }]
		};

		it('parses valid transactions and coerces dates', () => {
			const parsed = createTransactionSchema.parse(valid);
			expect(parsed.transaction_date).toBeInstanceOf(Date);
			expect(parsed.status).toBe('draft');
		});

		it('accepts matching split lines', () => {
			expect(
				createTransactionSchema.safeParse({
					...valid,
					lines: [{ amount_cents: 400 }, { amount_cents: 600 }]
				}).success
			).toBe(true);
		});

		it('rejects mismatched totals', () => {
			const result = createTransactionSchema.safeParse({
				...valid,
				lines: [{ amount_cents: 999 }]
			});
			expect(result.success).toBe(false);
		});

		it('accepts complete multi-currency transactions matching receipt total', () => {
			expect(
				createTransactionSchema.safeParse({
					...valid,
					total_cents: 55,
					receipt_currency: 'MXN',
					receipt_total_cents: 1000,
					exchange_rate_thousandths: 55,
					lines: [{ amount_cents: 1000 }]
				}).success
			).toBe(true);
		});

		it('rejects incomplete multi-currency transactions', () => {
			expect(
				createTransactionSchema.safeParse({
					...valid,
					receipt_currency: 'MXN'
				}).success
			).toBe(false);
			expect(
				createTransactionSchema.safeParse({
					...valid,
					receipt_total_cents: 1000
				}).success
			).toBe(false);
			expect(
				createTransactionSchema.safeParse({
					...valid,
					exchange_rate_thousandths: 55
				}).success
			).toBe(false);
		});

		it('rejects empty lines and invalid fields', () => {
			expect(createTransactionSchema.safeParse({ ...valid, lines: [] }).success).toBe(false);
			expect(createTransactionSchema.safeParse({ ...valid, account_id: 0 }).success).toBe(false);
			expect(createTransactionSchema.safeParse({ ...valid, status: 'deleted' }).success).toBe(false);
			expect(createTransactionSchema.safeParse({ ...valid, reference: 'x'.repeat(101) }).success).toBe(false);
		});

		it('supports partial updates', () => {
			expect(updateTransactionSchema.parse({ memo: 'Updated' })).toMatchObject({ memo: 'Updated' });
			expect(updateTransactionSchema.parse({})).toMatchObject({ status: 'draft' });
		});

		it('parses transaction filters', () => {
			expect(
				transactionFilterSchema.parse({
					page: '2',
					limit: '25',
					status: 'posted',
					from_date: '2025-01-01',
					to_date: '2025-02-01',
					category: 'Food',
					tag: 'work',
					account: 'Cash',
					counterparty: 'Acme',
					line_level_filter: 'true',
					filter_expr: '{}',
					order: 'desc'
				})
			).toMatchObject({
				page: 2,
				limit: 25,
				status: 'posted',
				line_level_filter: true,
				order: 'desc'
			});
			expect(transactionFilterSchema.safeParse({ status: 'bad' }).success).toBe(false);
			expect(transactionFilterSchema.safeParse({ from_date: 'not-a-date' }).success).toBe(false);
		});
	});

	describe('auth schemas', () => {
		it('validates login and user creation payloads', () => {
			expect(loginSchema.parse({ email: 'user@example.com', password: 'password123' })).toBeTruthy();
			expect(loginSchema.safeParse({ email: 'not-an-email', password: 'password123' }).success).toBe(false);
			expect(loginSchema.safeParse({ email: 'user@example.com', password: 'short' }).success).toBe(false);
			expect(
				createUserSchema.safeParse({
					email: 'user@example.com',
					password: 'password123',
					name: 'Test User'
				}).success
			).toBe(true);
			expect(createUserSchema.safeParse({ email: 'user@example.com', password: 'password123', name: '' }).success).toBe(false);
		});
	});

	describe('AI settings', () => {
		it('accepts valid AI settings and trims fields', () => {
			expect(
				updateAiSettingsSchema.parse({
					enabled: true,
					baseUrl: ' http://localhost:11434/v1 ',
					model: ' llama3.1 '
				})
			).toEqual({
				enabled: true,
				baseUrl: 'http://localhost:11434/v1',
				model: 'llama3.1'
			});
			expect(
				updateAiSettingsSchema.safeParse({
					enabled: false,
					baseUrl: 'https://example.com/v1',
					model: ''
				}).success
			).toBe(true);
		});

		it.each([
			[{ enabled: true, baseUrl: 'http://localhost:11434/v1', model: '' }],
			[{ enabled: 'yes', baseUrl: 'http://localhost:11434/v1', model: 'x' }],
			[{ enabled: true, baseUrl: 'not-a-url', model: 'x' }],
			[{ enabled: true, baseUrl: 'ftp://example.com', model: 'x' }],
			[{ enabled: false, baseUrl: 'http://localhost/v1', model: 'x'.repeat(201) }]
		])('rejects invalid AI settings payload %j', (payload) => {
			expect(updateAiSettingsSchema.safeParse(payload).success).toBe(false);
		});
	});

	describe('list query defaults', () => {
		it('applies pagination defaults and validates limits', () => {
			expect(listQuerySchema.parse({})).toEqual({ page: 1, limit: 50, order: 'asc' });
			expect(listQuerySchema.safeParse({ limit: '0' }).success).toBe(false);
			expect(listQuerySchema.safeParse({ limit: '10000001' }).success).toBe(false);
			expect(listQuerySchema.safeParse({ page: 'x' }).success).toBe(false);
		});
	});
});
