import { AccountRepository } from '../../src/lib/server/repositories/accounts';
import { CategoryRepository } from '../../src/lib/server/repositories/categories';
import { TagRepository } from '../../src/lib/server/repositories/tags';
import { TransactionRepository } from '../../src/lib/server/repositories/transactions';
import { UserRepository } from '../../src/lib/server/repositories/users';
import type { TransactionLineInput } from '../../src/lib/server/services/accounting';

export async function seedAccount(db: any, overrides: Record<string, any> = {}) {
	const repo = new AccountRepository(db);
	return repo.create({
		code: overrides.code ?? '1000',
		name: overrides.name ?? 'Cash',
		type: overrides.type ?? 'asset',
		currency: overrides.currency ?? 'USD',
		status: overrides.status ?? 'active',
		...(overrides.description !== undefined ? { description: overrides.description } : {}),
		...(overrides.parent_id !== undefined ? { parent_id: overrides.parent_id } : {})
	});
}

export async function seedCategory(db: any, overrides: Record<string, any> = {}) {
	const repo = new CategoryRepository(db);
	return repo.create({
		name: overrides.name ?? 'Food',
		status: overrides.status ?? 'active',
		...(overrides.description !== undefined ? { description: overrides.description } : {}),
		...(overrides.type !== undefined ? { type: overrides.type } : {}),
		...(overrides.parent_id !== undefined ? { parent_id: overrides.parent_id } : {}),
		...(overrides.color !== undefined ? { color: overrides.color } : {}),
		...(overrides.budget_amount_cents !== undefined
			? { budget_amount_cents: overrides.budget_amount_cents }
			: {})
	});
}

export async function seedTag(db: any, overrides: Record<string, any> = {}) {
	const repo = new TagRepository(db);
	return repo.create({
		name: overrides.name ?? 'work',
		...(overrides.color !== undefined ? { color: overrides.color } : {})
	});
}

export async function seedTransaction(
	db: any,
	accountId: number,
	overrides: Record<string, any> = {},
	lines?: TransactionLineInput[]
) {
	const repo = new TransactionRepository(db);
	const total = overrides.total_cents ?? 1000;
	const lineInputs = lines ?? [
		{
			description: overrides.lineDescription ?? 'Test line',
			amount_cents: total,
			...(overrides.category_id !== undefined ? { category_id: overrides.category_id } : {})
		}
	];
	return repo.create(
		{
			transaction_date: overrides.transaction_date ?? new Date('2025-01-15T00:00:00Z'),
			posting_date: overrides.posting_date ?? null,
			account_id: accountId,
			counterparty: overrides.counterparty ?? null,
			total_cents: total,
			receipt_currency: overrides.receipt_currency ?? null,
			receipt_total_cents: overrides.receipt_total_cents ?? null,
			exchange_rate_thousandths: overrides.exchange_rate_thousandths ?? null,
			reference: overrides.reference ?? null,
			memo: overrides.memo ?? null,
			status: overrides.status ?? 'posted'
		} as any,
		lineInputs
	);
}

export async function seedUser(db: any, overrides: Record<string, any> = {}) {
	const repo = new UserRepository(db);
	const bcrypt = await import('bcryptjs');
	const password = overrides.password ?? 'password123';
	return repo.create({
		email: overrides.email ?? 'user@example.com',
		password_hash: overrides.password_hash ?? (await bcrypt.hash(password, 4)),
		name: overrides.name ?? 'Test User',
		is_active: overrides.is_active ?? true
	} as any);
}
