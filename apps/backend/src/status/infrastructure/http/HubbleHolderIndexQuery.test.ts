import {
	holderIndexSql,
	requireHolderIndex
} from './HubbleHolderIndexQuery.js';
import { HubbleWarehouseUnavailableError } from './HubbleWarehouseErrors.js';
import type { HubbleSemanticQueryExecutor } from './HubbleSemanticWarehouse.js';

describe('HubbleHolderIndexQuery', () => {
	it('requires a ready holder index and accepts ready=1', async () => {
		const execute = jest
			.fn()
			.mockResolvedValueOnce({ data: [{ ready: 0 }] })
			.mockResolvedValueOnce({ data: [{ rows: '0' }] })
			.mockResolvedValueOnce({ data: [{ ready: 1 }] })
			.mockResolvedValueOnce({ data: [{ ready: 0 }] })
			.mockResolvedValueOnce({ data: [{ rows: '4' }] });
		const executor = {
			database: 'stellar_hubble',
			execute
		} as unknown as HubbleSemanticQueryExecutor;

		await expect(
			requireHolderIndex(executor, 'USD:issuer')
		).rejects.toBeInstanceOf(HubbleWarehouseUnavailableError);
		await expect(requireHolderIndex(executor, 'USD:issuer')).resolves.toBe(
			true
		);
		await expect(requireHolderIndex(executor, 'USD:issuer')).resolves.toBe(
			false
		);
		expect(execute).toHaveBeenCalledTimes(5);
		expect(execute.mock.calls[0][1]).toEqual([
			{ name: 'asset_key', type: 'String', value: 'USD:issuer' }
		]);
		expect(execute.mock.calls[1][1]).toEqual([
			{ name: 'asset_key', type: 'String', value: 'USD:issuer' }
		]);
	});

	it('binds asset identity and reads only visible, non-deleted holder-index state', () => {
		const sql = holderIndexSql(
			'stellar_hubble',
			'AND account_id > {account_cursor:String}',
			'AND _latest_balance < {balance_cursor:Float64}',
			'balance',
			'desc'
		);

		expect(sql).toContain('FROM `stellar_hubble`._asset_holder_current');
		expect(sql).not.toMatch(/\b(?:trustlines|accounts)\b/);
		expect(sql).toContain('asset_key = {asset_key:String}');
		expect(sql).toContain('(NOT deleted AND _latest_balance>0)');
		expect(sql).toContain("= 'complete'");
		expect(sql).toContain('ORDER BY _latest_balance DESC, account_id ASC');
		expect(sql).toContain('GROUP BY asset_key, account_id');
		expect(sql).toContain('SETTINGS optimize_aggregation_in_order=1');
		expect(sql.match(/FROM snapshot\b/g)).toHaveLength(1);
		expect(sql.match(/FROM balances\b/g)).toHaveLength(1);
		expect(sql).not.toMatch(/\bJOIN\b/);
		expect(sql).toContain(
			'countIf(NOT published) OVER () AS unpublished_count'
		);
		expect(sql).toContain(
			"throwIf(unpublished_count>0, 'Holder index source visibility changed; reconciliation required')=0"
		);
		expect(sql.indexOf('AS indexed_balance_total')).toBeLessThan(
			sql.indexOf('AND account_id > {account_cursor:String}')
		);
	});

	it.each([
		['positive', false, '(NOT deleted AND _latest_balance>0)'],
		['positive', true, '(true AND (deleted OR _latest_balance>0))'],
		['all', false, '(NOT deleted AND true)'],
		['all', true, '(true AND true)']
	] as const)(
		'keeps %s balances, deleted=%s and asset totals consistent',
		(filter, deleted, selected) => {
			const sql = holderIndexSql(
				'stellar_hubble',
				'',
				'',
				'account',
				'asc',
				filter,
				deleted
			);
			expect(sql).toContain(`countIf(${selected}) OVER ()`);
			expect(sql).toContain(`sumIf(_latest_balance, ${selected}) OVER ()`);
			expect(sql).toContain(`AND ${selected}`);
			expect(sql).toContain('SELECT * EXCEPT (published, unpublished_count)');
		}
	);
});
