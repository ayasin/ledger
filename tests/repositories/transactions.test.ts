import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AttachmentRepository } from '../../src/lib/server/repositories/attachments';
import { TransactionRepository } from '../../src/lib/server/repositories/transactions';
import { createTestDb, type TestDatabase } from '../helpers/db';
import { seedAccount, seedCategory, seedTag, seedTransaction } from '../helpers/seed';

describe('TransactionRepository', () => {
	let testDb: TestDatabase;
	let repo: TransactionRepository;

	beforeEach(() => {
		testDb = createTestDb();
		repo = new TransactionRepository(testDb.db);
	});

	afterEach(() => {
		testDb.close();
		vi.restoreAllMocks();
	});

	it('creates a transaction with lines and finds it by id', async () => {
		const account = await seedAccount(testDb.db);
		const category = await seedCategory(testDb.db, { name: 'Food' });
		const created = await seedTransaction(
			testDb.db,
			account.id!,
			{ total_cents: 1500, memo: 'Dinner', counterparty: 'Restaurant', reference: 'REF-1' },
			[
				{ description: 'Food', amount_cents: 1000, category_id: category.id! },
				{ description: 'Tip', amount_cents: 500 }
			]
		);

		expect(created).toMatchObject({
			id: expect.any(Number),
			account_id: account.id,
			total_cents: 1500,
			memo: 'Dinner',
			counterparty: 'Restaurant',
			reference: 'REF-1',
			status: 'posted'
		});
		expect(created.transaction_date).toEqual(new Date('2025-01-15T00:00:00Z'));
		expect(created.lines).toHaveLength(2);
		expect(created.lines[0]).toMatchObject({
			transaction_id: created.id,
			description: 'Food',
			amount_cents: 1000,
			category_id: category.id
		});

		const found = await repo.findById(created.id!);
		expect(found).toMatchObject({ id: created.id, memo: 'Dinner' });
		expect(found?.lines).toHaveLength(2);
		expect(found?.tags).toEqual([]);
		expect(await repo.findById(99999)).toBeNull();
	});

	it('rolls back transaction creation when a line insert fails', async () => {
		const account = await seedAccount(testDb.db);
		await expect(
			seedTransaction(testDb.db, account.id!, { total_cents: 1000 }, [
				{ amount_cents: 1000, category_id: 99999 }
			])
		).rejects.toThrow();
		expect(await repo.findAll()).toMatchObject({ items: [], meta: { total: 0, pages: 0 } });
	});

	it('updates transaction metadata while preserving lines', async () => {
		const account = await seedAccount(testDb.db);
		const otherAccount = await seedAccount(testDb.db, { code: '2000', name: 'Bank' });
		const tx = await seedTransaction(testDb.db, account.id!, { memo: 'Original' });
		const updated = await repo.update(tx.id!, {
			memo: 'Updated',
			status: 'draft',
			transaction_date: new Date('2025-02-01T00:00:00Z'),
			posting_date: new Date('2025-02-02T00:00:00Z'),
			account_id: otherAccount.id!,
			counterparty: 'Merchant',
			total_cents: 1000,
			receipt_currency: 'MXN',
			receipt_total_cents: 20000,
			exchange_rate_thousandths: 50,
			reference: 'REF-UPDATED'
		} as any);
		expect(updated).toMatchObject({
			id: tx.id,
			memo: 'Updated',
			status: 'draft',
			account_id: otherAccount.id,
			counterparty: 'Merchant',
			receipt_currency: 'MXN',
			receipt_total_cents: 20000,
			exchange_rate_thousandths: 50,
			reference: 'REF-UPDATED'
		});
		expect(updated?.transaction_date).toEqual(new Date('2025-02-01T00:00:00Z'));
		expect(updated?.posting_date).toEqual(new Date('2025-02-02T00:00:00Z'));
		expect(updated?.lines).toHaveLength(1);
		expect((await repo.findById(tx.id!))?.lines.map((l) => l.id)).toEqual([tx.lines[0].id]);

		const cleared = await repo.update(tx.id!, {
			posting_date: null,
			counterparty: null,
			receipt_currency: null,
			receipt_total_cents: null,
			exchange_rate_thousandths: null,
			reference: null
		} as any);
		expect(cleared).toMatchObject({
			posting_date: null,
			counterparty: null,
			receipt_currency: null,
			receipt_total_cents: null,
			exchange_rate_thousandths: null,
			reference: null
		});
		expect(await repo.update(99999, { memo: 'Nope' } as any)).toBeNull();
	});

	it('replaces lines on update and rolls back if replacement fails', async () => {
		const account = await seedAccount(testDb.db);
		const category = await seedCategory(testDb.db, { name: 'Food' });
		const tx = await seedTransaction(testDb.db, account.id!, { total_cents: 1000 });
		const originalLineId = tx.lines[0].id;

		const updated = await repo.update(tx.id!, { total_cents: 1200 } as any, [
			{ description: 'A', amount_cents: 700, category_id: category.id! },
			{ description: 'B', amount_cents: 500 }
		]);
		expect(updated?.lines).toHaveLength(2);
		expect(updated?.lines.map((l) => l.amount_cents)).toEqual([700, 500]);
		expect(updated?.lines.map((l) => l.id)).not.toContain(originalLineId);

		await expect(
			repo.update(tx.id!, { memo: 'Should rollback' } as any, [
				{ amount_cents: 100, category_id: 99999 }
			])
		).rejects.toThrow();
		const afterFailure = await repo.findById(tx.id!);
		expect(afterFailure?.memo).toBeNull();
		expect(afterFailure?.lines.map((l) => l.amount_cents)).toEqual([700, 500]);
	});

	it('deletes transactions, cascading lines, tags, and attachment rows', async () => {
		const account = await seedAccount(testDb.db);
		const tag = await seedTag(testDb.db);
		const tx = await seedTransaction(testDb.db, account.id!);
		await repo.addTag(tx.id!, tag.id);
		const attachments = new AttachmentRepository(testDb.db);
		await attachments.create({
			transaction_id: tx.id!,
			filename: 'receipt.pdf',
			file_path: '/tmp/receipt.pdf',
			file_size: 10,
			mime_type: 'application/pdf'
		} as any);

		expect(await repo.delete(tx.id!)).toBe(true);
		expect(await repo.delete(tx.id!)).toBe(false);
		expect(await repo.findById(tx.id!)).toBeNull();
		expect(await attachments.findByTransactionId(tx.id!)).toEqual([]);
	});

	it('adds tags to transactions and includes tag details when reading', async () => {
		const account = await seedAccount(testDb.db);
		const work = await seedTag(testDb.db, { name: 'work', color: '#112233' });
		const personal = await seedTag(testDb.db, { name: 'personal', color: null });
		const tx = await seedTransaction(testDb.db, account.id!);

		await repo.addTag(tx.id!, work.id);
		await repo.addTag(tx.id!, personal.id);

		const found = await repo.findById(tx.id!);
		expect(found?.tags).toEqual(
			expect.arrayContaining([
				{ id: work.id, name: 'work', color: '#112233' },
				{ id: personal.id, name: 'personal', color: null }
			])
		);
		expect(found?.tags).toHaveLength(2);
	});

	it('rejects tag links with invalid transaction or tag ids', async () => {
		const account = await seedAccount(testDb.db);
		const tx = await seedTransaction(testDb.db, account.id!);
		await expect(repo.addTag(tx.id!, 99999)).rejects.toThrow();
		await expect(repo.addTag(99999, 1)).rejects.toThrow();
	});

	describe('findAll', () => {
		let ids: { t1: number; t2: number; t3: number; t4: number };
		let tags: { work: number; personal: number };

		beforeEach(async () => {
			const cash = await seedAccount(testDb.db, { code: '1000', name: 'Cash', type: 'asset' });
			const savings = await seedAccount(testDb.db, { code: '1100', name: 'Savings', type: 'asset' });
			const food = await seedCategory(testDb.db, { name: 'Food' });
			const travel = await seedCategory(testDb.db, { name: 'Travel' });
			tags = {
				work: (await seedTag(testDb.db, { name: 'work' })).id,
				personal: (await seedTag(testDb.db, { name: 'personal' })).id
			};

			const t1 = await seedTransaction(
				testDb.db,
				cash.id!,
				{
					transaction_date: new Date('2025-01-10T00:00:00Z'),
					status: 'posted',
					counterparty: 'Acme Corp',
					reference: 'REF-1',
					total_cents: 1000
				},
				[
					{ amount_cents: 600, category_id: food.id! },
					{ amount_cents: 400, category_id: travel.id! }
				]
			);
			const t2 = await seedTransaction(
				testDb.db,
				savings.id!,
				{
					transaction_date: new Date('2025-02-15T00:00:00Z'),
					status: 'draft',
					counterparty: 'Beta LLC',
					reference: 'REF-2',
					total_cents: 500
				}
			);
			const t3 = await seedTransaction(
				testDb.db,
				cash.id!,
				{
					transaction_date: new Date('2025-03-20T00:00:00Z'),
					status: 'posted',
					counterparty: null,
					reference: 'REF-3',
					total_cents: 300
				},
				[{ amount_cents: 300, category_id: food.id! }]
			);
			const t4 = await seedTransaction(
				testDb.db,
				savings.id!,
				{
					transaction_date: new Date('2025-01-25T00:00:00Z'),
					status: 'posted',
					counterparty: 'Gamma',
					reference: 'REF-4',
					total_cents: 200
				}
			);
			await repo.addTag(t1.id!, tags.work);
			await repo.addTag(t2.id!, tags.personal);
			ids = { t1: t1.id!, t2: t2.id!, t3: t3.id!, t4: t4.id! };
		});

		it('returns transactions newest-first with lines, tags, and pagination metadata', async () => {
			const result = await repo.findAll();
			expect(result.items.map((t) => t.id)).toEqual([ids.t3, ids.t2, ids.t4, ids.t1]);
			expect(result.meta).toEqual({ total: 4, page: 1, limit: 50, pages: 1 });
			expect(result.items[0].lines).toHaveLength(1);
			expect(result.items.find((t) => t.id === ids.t1)?.lines).toHaveLength(2);
			expect(result.items.find((t) => t.id === ids.t1)?.tags).toEqual([
				{ id: tags.work, name: 'work', color: null }
			]);
			expect(result.items.find((t) => t.id === ids.t3)?.tags).toEqual([]);
			expect(result.meta).not.toHaveProperty('sum');
		});

		it('supports pagination, sorting, and reference sorting', async () => {
			const page2 = await repo.findAll({ page: 2, limit: 2 });
			expect(page2.items.map((t) => t.id)).toEqual([ids.t4, ids.t1]);
			expect(page2.meta).toEqual({ total: 4, page: 2, limit: 2, pages: 2 });

			const asc = await repo.findAll({ order: 'asc' });
			expect(asc.items.map((t) => t.id)).toEqual([ids.t1, ids.t4, ids.t2, ids.t3]);

			const byRef = await repo.findAll({ sort: 'reference', order: 'desc' });
			expect(byRef.items.map((t) => t.reference)).toEqual(['REF-4', 'REF-3', 'REF-2', 'REF-1']);
		});

		it('filters by status and date range', async () => {
			expect((await repo.findAll({ status: 'posted' })).items.map((t) => t.id)).toEqual([
				ids.t3,
				ids.t4,
				ids.t1
			]);
			expect((await repo.findAll({ status: 'draft' })).items.map((t) => t.id)).toEqual([ids.t2]);
			expect((await repo.findAll({ from_date: new Date('2025-02-01T00:00:00Z') })).items.map((t) => t.id)).toEqual([
				ids.t3,
				ids.t2
			]);
			expect((await repo.findAll({ to_date: new Date('2025-01-31T00:00:00Z') })).items.map((t) => t.id)).toEqual([
				ids.t4,
				ids.t1
			]);
			expect(
				(
					await repo.findAll({
						from_date: new Date('2025-01-20T00:00:00Z'),
						to_date: new Date('2025-02-20T00:00:00Z')
					})
				).items.map((t) => t.id)
			).toEqual([ids.t2, ids.t4]);
		});

		it('filters by account name case-insensitively and returns empty for no match', async () => {
			expect((await repo.findAll({ account: 'Cash' })).items.map((t) => t.id)).toEqual([ids.t3, ids.t1]);
			expect((await repo.findAll({ account: 'cash' })).items.map((t) => t.id)).toEqual([ids.t3, ids.t1]);
			expect(await repo.findAll({ account: 'No Such Account' })).toEqual({
				items: [],
				meta: { total: 0, page: 1, limit: 50, pages: 0 }
			});
		});

		it('filters by category name, empty category, and missing category', async () => {
			expect((await repo.findAll({ category: 'Food' })).items.map((t) => t.id)).toEqual([ids.t3, ids.t1]);
			expect((await repo.findAll({ category: '~empty~' })).items.map((t) => t.id)).toEqual([ids.t2, ids.t4]);
			expect(await repo.findAll({ category: 'Missing' })).toEqual({
				items: [],
				meta: { total: 0, page: 1, limit: 50, pages: 0 }
			});
		});

		it('filters by tag name, empty tag, and combines category and tag filters', async () => {
			expect((await repo.findAll({ tag: 'work' })).items.map((t) => t.id)).toEqual([ids.t1]);
			expect((await repo.findAll({ tag: '~empty~' })).items.map((t) => t.id)).toEqual([ids.t3, ids.t4]);
			expect(await repo.findAll({ tag: 'Missing' })).toEqual({
				items: [],
				meta: { total: 0, page: 1, limit: 50, pages: 0 }
			});
			expect((await repo.findAll({ category: 'Food', tag: 'work' })).items.map((t) => t.id)).toEqual([ids.t1]);
			expect((await repo.findAll({ category: '~empty~', tag: '~empty~' })).items.map((t) => t.id)).toEqual([ids.t4]);
			expect(await repo.findAll({ category: 'Food', tag: 'personal' })).toEqual({
				items: [],
				meta: { total: 0, page: 1, limit: 50, pages: 0 }
			});
		});

		it('evaluates filter_expr trees for each field and boolean groups', async () => {
			const filter = (node: unknown) => JSON.stringify(node);
			const byCategory = await repo.findAll({
				filter_expr: filter({ type: 'filter', field: 'category', value: 'Food' })
			});
			expect(byCategory.items.map((t) => t.id)).toEqual([ids.t3, ids.t1]);

			const byTag = await repo.findAll({
				filter_expr: filter({ type: 'filter', field: 'tag', value: 'work' })
			});
			expect(byTag.items.map((t) => t.id)).toEqual([ids.t1]);

			const byAccount = await repo.findAll({
				filter_expr: filter({ type: 'filter', field: 'account', value: 'Savings' })
			});
			expect(byAccount.items.map((t) => t.id)).toEqual([ids.t2, ids.t4]);

			const byAccountCode = await repo.findAll({
				filter_expr: filter({ type: 'filter', field: 'account', value: '1100' })
			});
			expect(byAccountCode.items.map((t) => t.id)).toEqual([ids.t2, ids.t4]);

			const byCounterparty = await repo.findAll({
				filter_expr: filter({ type: 'filter', field: 'counterparty', value: 'acme' })
			});
			expect(byCounterparty.items.map((t) => t.id)).toEqual([ids.t1]);

			const emptyCategory = await repo.findAll({
				filter_expr: filter({ type: 'filter', field: 'category', value: '~empty~' })
			});
			expect(emptyCategory.items.map((t) => t.id)).toEqual([ids.t2, ids.t4]);

			const emptyTag = await repo.findAll({
				filter_expr: filter({ type: 'filter', field: 'tag', value: '~empty~' })
			});
			expect(emptyTag.items.map((t) => t.id)).toEqual([ids.t3, ids.t4]);

			const emptyCounterparty = await repo.findAll({
				filter_expr: filter({ type: 'filter', field: 'counterparty', value: '~empty~' })
			});
			expect(emptyCounterparty.items.map((t) => t.id)).toEqual([ids.t3]);

			const orGroup = await repo.findAll({
				filter_expr: filter({
					type: 'group',
					operator: 'or',
					children: [
						{ type: 'filter', field: 'category', value: 'Food' },
						{ type: 'filter', field: 'tag', value: 'personal' }
					]
				})
			});
			expect(orGroup.items.map((t) => t.id)).toEqual([ids.t3, ids.t2, ids.t1]);

			const andGroup = await repo.findAll({
				filter_expr: filter({
					type: 'group',
					operator: 'and',
					children: [
						{ type: 'filter', field: 'category', value: 'Food' },
						{ type: 'filter', field: 'tag', value: 'work' }
					]
				})
			});
			expect(andGroup.items.map((t) => t.id)).toEqual([ids.t1]);

			const emptyGroup = await repo.findAll({
				filter_expr: filter({ type: 'group', operator: 'and', children: [] })
			});
			expect(emptyGroup.items).toEqual([]);

			const unknownField = await repo.findAll({
				filter_expr: filter({ type: 'filter', field: 'unknown', value: 'x' })
			});
			expect(unknownField.items).toEqual([]);

			const missingAccount = await repo.findAll({
				filter_expr: filter({ type: 'filter', field: 'account', value: 'DoesNotExist' })
			});
			expect(missingAccount.items).toEqual([]);
		});

		it('supports negated filters by returning the complement', async () => {
			const filter = (node: unknown) => JSON.stringify(node);
			const notFood = await repo.findAll({
				filter_expr: filter({ type: 'filter', field: 'category', value: 'Food', negate: true })
			});
			expect(notFood.items.map((t) => t.id)).toEqual([ids.t2, ids.t4]);

			const notWorkTag = await repo.findAll({
				filter_expr: filter({ type: 'filter', field: 'tag', value: 'work', negate: true })
			});
			expect(notWorkTag.items.map((t) => t.id)).toEqual([ids.t3, ids.t2, ids.t4]);

			const notAcme = await repo.findAll({
				filter_expr: filter({ type: 'filter', field: 'counterparty', value: 'acme', negate: true })
			});
			expect(notAcme.items.map((t) => t.id)).toEqual([ids.t3, ids.t2, ids.t4]);

			const notSavings = await repo.findAll({
				filter_expr: filter({ type: 'filter', field: 'account', value: 'Savings', negate: true })
			});
			expect(notSavings.items.map((t) => t.id)).toEqual([ids.t3, ids.t1]);

			const notEmptyCategory = await repo.findAll({
				filter_expr: filter({ type: 'filter', field: 'category', value: '~empty~', negate: true })
			});
			expect(notEmptyCategory.items.map((t) => t.id)).toEqual([ids.t3, ids.t1]);
		});

		it('ignores malformed filter_expr JSON and falls back to unfiltered results', async () => {
			const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
			const result = await repo.findAll({ filter_expr: '{not valid json' });
			expect(result.items).toHaveLength(4);
			expect(spy).toHaveBeenCalled();
		});

		it('filters lines and sums line amounts when line_level_filter is enabled with filter_expr', async () => {
			const result = await repo.findAll({
				line_level_filter: true,
				filter_expr: JSON.stringify({ type: 'filter', field: 'category', value: 'Food' })
			});
			expect(result.items.map((t) => t.id)).toEqual([ids.t3, ids.t1]);
			expect(result.items.find((t) => t.id === ids.t1)?.lines).toHaveLength(1);
			expect(result.items.find((t) => t.id === ids.t1)?.lines[0].amount_cents).toBe(600);
			expect(result.items.find((t) => t.id === ids.t3)?.lines[0].amount_cents).toBe(300);
			expect(result.meta).toMatchObject({ total: 2, sum: 900 });

			const andResult = await repo.findAll({
				line_level_filter: true,
				filter_expr: JSON.stringify({
					type: 'group',
					operator: 'and',
					children: [
						{ type: 'filter', field: 'category', value: 'Food' },
						{ type: 'filter', field: 'tag', value: 'work' }
					]
				})
			});
			expect(andResult.items.map((t) => t.id)).toEqual([ids.t1]);
			expect(andResult.items[0].lines).toHaveLength(1);
			expect(andResult.meta).toMatchObject({ total: 1, sum: 600 });
		});

		it('filters lines and sums using legacy category filters', async () => {
			const food = await repo.findAll({ line_level_filter: true, category: 'Food' });
			expect(food.items.find((t) => t.id === ids.t1)?.lines).toHaveLength(1);
			expect(food.meta).toMatchObject({ total: 2, sum: 900 });

			const empty = await repo.findAll({ line_level_filter: true, category: '~empty~' });
			expect(empty.items.map((t) => t.id)).toEqual([ids.t2, ids.t4]);
			expect(empty.items.every((t) => t.lines.every((l) => l.category_id === null))).toBe(true);
			expect(empty.meta).toMatchObject({ total: 2, sum: 700 });

			const noMatches = await repo.findAll({ line_level_filter: true, category: 'Missing' });
			expect(noMatches.items).toEqual([]);
			expect(noMatches.meta).toEqual({ total: 0, page: 1, limit: 50, pages: 0 });
		});

		it('sums all lines when line_level_filter is enabled with a non-category filter', async () => {
			const result = await repo.findAll({ line_level_filter: true, tag: 'work' });
			expect(result.items.map((t) => t.id)).toEqual([ids.t1]);
			expect(result.items[0].lines).toHaveLength(2);
			expect(result.meta).toMatchObject({ total: 1, sum: 1000 });
		});

		it('handles empty groups and empty-category filters in line-level filtering', async () => {
			const emptyCategory = await repo.findAll({
				line_level_filter: true,
				filter_expr: JSON.stringify({ type: 'filter', field: 'category', value: '~empty~' })
			});
			expect(emptyCategory.items.map((t) => t.id)).toEqual([ids.t2, ids.t4]);
			expect(emptyCategory.items.every((t) => t.lines.every((l) => l.category_id === null))).toBe(true);
			expect(emptyCategory.meta).toMatchObject({ total: 2, sum: 700 });

			const orWithEmptyGroup = await repo.findAll({
				line_level_filter: true,
				filter_expr: JSON.stringify({
					type: 'group',
					operator: 'or',
					children: [
						{ type: 'filter', field: 'category', value: 'Food' },
						{ type: 'group', operator: 'and', children: [] }
					]
				})
			});
			expect(orWithEmptyGroup.items.map((t) => t.id)).toEqual([ids.t3, ids.t1]);
			expect(orWithEmptyGroup.items.find((t) => t.id === ids.t1)?.lines).toHaveLength(1);
			expect(orWithEmptyGroup.meta).toMatchObject({ total: 2, sum: 900 });
		});

		it('returns a zero sum when content and status filters match no transactions', async () => {
			const result = await repo.findAll({
				line_level_filter: true,
				status: 'draft',
				filter_expr: JSON.stringify({ type: 'filter', field: 'category', value: 'Food' })
			});
			expect(result.items).toEqual([]);
			expect(result.meta).toEqual({ total: 0, page: 1, limit: 50, pages: 0, sum: 0 });
		});

		it('supports negated category filters with line-level filtering', async () => {
			const result = await repo.findAll({
				line_level_filter: true,
				filter_expr: JSON.stringify({
					type: 'filter',
					field: 'category',
					value: 'Food',
					negate: true
				})
			});
			expect(result.items.map((t) => t.id)).toEqual([ids.t2, ids.t4]);
			expect(result.items.every((t) => t.lines.every((l) => l.category_id === null))).toBe(true);
			expect(result.meta).toMatchObject({ total: 2, sum: 700 });

			const nonexistentCategory = await repo.findAll({
				line_level_filter: true,
				filter_expr: JSON.stringify({
					type: 'filter',
					field: 'category',
					value: 'DoesNotExist',
					negate: true
				})
			});
			expect(nonexistentCategory.items).toHaveLength(4);
			expect(nonexistentCategory.items.reduce((sum, t) => sum + t.lines.length, 0)).toBe(5);
			expect(nonexistentCategory.meta).toMatchObject({ total: 4, sum: 2000 });
		});

		it('does not compute a line sum without content filters', async () => {
			const result = await repo.findAll({ line_level_filter: true });
			expect(result.meta).not.toHaveProperty('sum');
			expect(result.items).toHaveLength(4);
		});
	});
});
