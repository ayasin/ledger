export interface ParsedImportRow {
	transaction_date: Date;
	amount_cents: number;
	counterparty: string | null;
	receipt_currency: string;
	receipt_total_cents: number | null;
	exchange_rate_thousandths: number | null;
	reference: string | null;
	memo: string | null;
	category_name: string;
	tags: string[];
	description: string | null;
}

export type ParseImportRowResult =
	| { ok: true; data: ParsedImportRow }
	| { ok: false; error: string };

export function buildFieldToColumn(columnMapping: Record<string, string>): Record<string, number> {
	const fieldToColumn: Record<string, number> = {};
	for (const [colIndex, fieldName] of Object.entries(columnMapping)) {
		if (fieldName) fieldToColumn[fieldName] = parseInt(colIndex, 10);
	}
	return fieldToColumn;
}

export function parseImportDate(dateStr: string): Date | null {
	let date: Date | null = null;

	if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
		date = new Date(dateStr);
	} else if (/^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(dateStr)) {
		const parts = dateStr.split('/');
		const month = parseInt(parts[0], 10);
		const day = parseInt(parts[1], 10);
		let year = parseInt(parts[2], 10);
		if (year < 100) year += year < 50 ? 2000 : 1900;
		date = new Date(year, month - 1, day);
	} else if (/^\d{1,2}-\d{1,2}-\d{2,4}$/.test(dateStr)) {
		const parts = dateStr.split('-');
		const day = parseInt(parts[0], 10);
		const month = parseInt(parts[1], 10);
		let year = parseInt(parts[2], 10);
		if (year < 100) year += year < 50 ? 2000 : 1900;
		date = new Date(year, month - 1, day);
	} else {
		date = new Date(dateStr);
	}

	if (date && !isNaN(date.getTime())) return date;
	return null;
}

export function parseImportAmount(amountStr: string): number {
	const cleaned = amountStr.replace(/[$€£¥,\s]/g, '');
	if (cleaned.startsWith('(') && cleaned.endsWith(')')) {
		const value = parseFloat(cleaned.slice(1, -1));
		return Math.round(-value * 100);
	}
	const value = parseFloat(cleaned);
	return Math.round(value * 100);
}

export function parseImportRow(
	row: string[],
	fieldToColumn: Record<string, number>
): ParseImportRowResult {
	const get = (field: string): string => {
		const index = fieldToColumn[field];
		return index !== undefined ? (row[index] ?? '') : '';
	};
	const dateStr = get('date');
	const amountStr = get('amount');
	const counterparty = get('counterparty');
	let receiptAmountStr = get('receipt_amount');
	let receiptCurrency = get('receipt_currency');
	const reference = get('reference');
	const memo = get('memo');
	const categoryName = get('category');
	const description = get('description');
	const tagsStr = get('tags');

	if (receiptAmountStr === amountStr) {
		receiptAmountStr = '';
		receiptCurrency = '';
	}

	if (!dateStr) return { ok: false, error: 'Missing date' };
	if (!amountStr) return { ok: false, error: 'Missing amount' };

	const transactionDate = parseImportDate(dateStr);
	if (!transactionDate) return { ok: false, error: `Invalid date format: ${dateStr}` };

	const amountCents = parseImportAmount(amountStr);
	if (isNaN(amountCents)) return { ok: false, error: `Invalid amount: ${amountStr}` };

	let receiptTotalCents: number | null = null;
	let exchangeRateThousandths: number | null = null;
	if (receiptCurrency && receiptAmountStr) {
		const parsedReceiptTotal = parseImportAmount(receiptAmountStr);
		receiptTotalCents = Number.isNaN(parsedReceiptTotal) ? null : parsedReceiptTotal;
		const rate = parseFloat(receiptAmountStr) / parseFloat(amountStr);
		if (!isNaN(rate)) exchangeRateThousandths = Math.round(rate * 1000);
	}

	return {
		ok: true,
		data: {
			transaction_date: transactionDate,
			amount_cents: amountCents,
			counterparty: counterparty || null,
			receipt_currency: receiptCurrency,
			receipt_total_cents: receiptTotalCents,
			exchange_rate_thousandths: exchangeRateThousandths,
			reference: reference || null,
			memo: memo || null,
			category_name: categoryName,
			tags: tagsStr
				? tagsStr
						.split(',')
						.map((tag) => tag.trim())
						.filter((tag) => tag)
				: [],
			description: description || null
		}
	};
}
