import { describe, expect, it } from 'vitest';
import { buildQueryString, parseQuery, type FilterNode } from '../../src/lib/utils/queryParser';

describe('parseQuery', () => {
	it('returns only an empty filters array for blank input', () => {
		expect(parseQuery('')).toEqual({ filters: [] });
		expect(parseQuery('   \t\n')).toEqual({ filters: [] });
	});

	it('parses a single filter', () => {
		const result = parseQuery('category:Food');
		expect(result.filterTree).toMatchObject({
			type: 'filter',
			field: 'category',
			value: 'Food',
			isEmpty: false
		});
		expect(result.filters).toMatchObject([
			{ field: 'category', value: 'Food', isEmpty: false }
		]);
	});

	it('parses quoted values containing spaces', () => {
		const result = parseQuery('counterparty:"Acme Corp"');
		expect(result.filterTree).toMatchObject({
			type: 'filter',
			field: 'counterparty',
			value: 'Acme Corp'
		});
	});

	it('parses negated filters and distinguishes them from empty filters', () => {
		const result = parseQuery('tag:-US or category:-');
		expect(result.filterTree).toMatchObject({
			type: 'group',
			operator: 'or',
			children: [
				{ type: 'filter', field: 'tag', value: 'US', isEmpty: false, negate: true },
				{ type: 'filter', field: 'category', value: '-', isEmpty: true, negate: false }
			]
		});
		expect(result.filters).toMatchObject([
			{ field: 'tag', value: 'US', isEmpty: false, negate: true },
			{ field: 'category', value: '-', isEmpty: true, negate: false }
		]);
	});

	it('marks dash values as empty filters', () => {
		const result = parseQuery('category:- and tag:"-"');
		expect(result.filterTree).toMatchObject({
			type: 'group',
			operator: 'and',
			children: [
				{ type: 'filter', field: 'category', value: '-', isEmpty: true },
				{ type: 'filter', field: 'tag', value: '-', isEmpty: true }
			]
		});
	});

	it('is case-insensitive for field names and operators', () => {
		const result = parseQuery('CATEGORY:food OR Account:cash');
		expect(result.filterTree).toMatchObject({
			type: 'group',
			operator: 'or',
			children: [
				{ type: 'filter', field: 'category', value: 'food', isEmpty: false },
				{ type: 'filter', field: 'account', value: 'cash', isEmpty: false }
			]
		});
	});

	it('gives AND higher precedence than OR', () => {
		const result = parseQuery('category:a or tag:b and counterparty:c');
		const tree = result.filterTree as FilterNode;
		expect(tree.type).toBe('group');
		expect(tree.operator).toBe('or');
		expect(tree.children).toHaveLength(2);
		expect(tree.children![0]).toMatchObject({ type: 'filter', field: 'category' });
		expect(tree.children![1]).toMatchObject({
			type: 'group',
			operator: 'and',
			children: [
				{ type: 'filter', field: 'tag' },
				{ type: 'filter', field: 'counterparty' }
			]
		});
	});

	it('respects parentheses including when directly adjacent to a value', () => {
		const result = parseQuery('(category:a or tag:b) and account:c');
		const tree = result.filterTree as FilterNode;
		expect(tree).toMatchObject({
			type: 'group',
			operator: 'and',
			children: [
				{
					type: 'group',
					operator: 'or',
					children: [
						{ type: 'filter', field: 'category', value: 'a' },
						{ type: 'filter', field: 'tag', value: 'b' }
					]
				},
				{ type: 'filter', field: 'account', value: 'c' }
			]
		});
	});

	it('extends flattened groups of the same operator', () => {
		const result = parseQuery('category:a and tag:b and account:c');
		const tree = result.filterTree as FilterNode;
		expect(tree.type).toBe('group');
		expect(tree.operator).toBe('and');
		expect(tree.children).toHaveLength(3);
	});

	it('parses date ranges and removes them from the filter expression', () => {
		const result = parseQuery('between 01/15/2025 and 02/20/2025 category:food');
		expect(result.dateRange).toEqual({
			from: new Date(2025, 0, 15),
			to: new Date(2025, 1, 20)
		});
		expect(result.filterTree).toMatchObject({
			type: 'filter',
			field: 'category',
			value: 'food'
		});
	});

	it('leaves non-matching between clauses to normal tokenization', () => {
		const result = parseQuery('between nope and never');
		expect(result.dateRange).toBeUndefined();
	});

	it('handles two-digit years in date ranges', () => {
		const result = parseQuery('between 01/01/25 and 12/31/49');
		expect(result.dateRange?.from.getFullYear()).toBe(2025);
		expect(result.dateRange?.to.getFullYear()).toBe(2049);
	});

	it('skips unknown characters without throwing', () => {
		const result = parseQuery('??? category:food !!!');
		expect(result.filterTree).toMatchObject({
			type: 'filter',
			field: 'category',
			value: 'food'
		});
	});

	it('produces empty groups for operators with missing terms', () => {
		const result = parseQuery('or');
		expect(result.filterTree).toEqual({
			type: 'group',
			operator: 'or',
			children: [
				{ type: 'group', operator: 'and', children: [] },
				{ type: 'group', operator: 'and', children: [] }
			]
		});
	});

	it('supports an empty tag filter and flattens OR tree', () => {
		const result = parseQuery('tag:- or account:cash');
		expect(result.filters).toMatchObject([
			{ field: 'tag', value: '-', isEmpty: true },
			{ field: 'account', value: 'cash', isEmpty: false }
		]);
	});
});

describe('buildQueryString', () => {
	it('serializes date range and filter tree', () => {
		const parsed = parseQuery('between 01/15/2025 and 02/20/2025 (category:food or tag:"-")');
		const qs = buildQueryString(parsed);
		const params = new URLSearchParams(qs);
		expect(params.get('from_date')).toBe(new Date(2025, 0, 15).toISOString());
		expect(params.get('to_date')).toBe(new Date(2025, 1, 20).toISOString());
		expect(JSON.parse(params.get('filter_expr')!)).toEqual({
			type: 'group',
			operator: 'or',
			children: [
				{ type: 'filter', field: 'category', value: 'food' },
				{ type: 'filter', field: 'tag', value: '~empty~' }
			]
		});
	});

	it('serializes negated filters', () => {
		const parsed = parseQuery('tag:-US');
		const params = new URLSearchParams(buildQueryString(parsed));
		expect(JSON.parse(params.get('filter_expr')!)).toEqual({
			type: 'filter',
			field: 'tag',
			value: 'US',
			negate: true
		});
	});

	it('returns an empty string when there is nothing to serialize', () => {
		expect(buildQueryString({ filters: [] })).toBe('');
	});

	it('serializes empty filter groups with no children as []', () => {
		const qs = buildQueryString({
			filters: [],
			filterTree: { type: 'group', operator: 'and' }
		});
		const data = JSON.parse(new URLSearchParams(qs).get('filter_expr')!);
		expect(data).toEqual({ type: 'group', operator: 'and', children: [] });
	});
});
