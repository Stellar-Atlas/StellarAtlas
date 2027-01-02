import {
	isClassicAccount,
	isContractAccount
} from '../../../domain/classic-account';
import { balanceKey, instanceKey } from './ledger-key';
import type { Pool } from './use-reserves';

import {
	obj,
	list,
	read,
	unsigned,
	shareKey,
	shareToken,
	shareDetails
} from './lp-catalog';
const api = 'https://api.stellaratlas.io';
function address(value: unknown): value is string {
	return (
		typeof value === 'string' &&
		(isClassicAccount(value) || isContractAccount(value))
	);
}

export async function loadHolders(
	pool: Pool,
	signal: AbortSignal,
	owners: string[],
	indexedToken?: string
) {
	if (!['aquarius', 'phoenix', 'soroswap'].includes(pool.venue))
		throw new Error('Unsupported pool');

	const key = shareKey(pool);
	const token =
		pool.venue === 'soroswap'
			? pool.id
			: indexedToken ?? shareToken(pool, (await read([key], signal)).data);
	if (!token) throw new Error('Share token unavailable');
	const keys = [key];
	if (token !== pool.id) keys.push(instanceKey(token));
	// One getLedgerEntries batch (200 keys) keeps supply and balances at
	// the same ledger. Only the address list comes from the index, never the balances.
	const ids = new Set<string>();
	for (const id of owners) {
		if (!address(id) || id === pool.id || ids.has(id)) continue;
		if (keys.length === 200) {
			throw new Error('Too many owners for a single ledger snapshot');
		}
		ids.add(id);
		keys.push(balanceKey(token, id));
	}
	const { data, ledger } = await read(keys, signal);
	if (shareToken(pool, data) !== token) throw new Error('Share token changed');

	const { total, decimals } = shareDetails(pool, token, data);
	const balances = new Map<string, string>();
	for (const row of data) {
		if (row.contract !== token) continue;
		const parts = list(obj(row.key).vec);
		const owner = obj(parts[1]).address;
		if (
			parts.length !== 2 ||
			obj(parts[0]).symbol !== 'Balance' ||
			!address(owner) ||
			!ids.has(owner)
		)
			continue;
		const raw = unsigned(obj(row.val).i128, 127);
		if (raw !== null) balances.set(owner, raw);
	}
	// Missing or archived keys have unknown balances, not zero.
	const rows = Array.from(balances, ([owner, raw]) => ({ owner, raw }))
		.filter((r) => r.raw !== '0')
		.sort((a, b) => b.raw.length - a.raw.length || b.raw.localeCompare(a.raw));
	return { token, rows, ledger, total, decimals, checked: balances.size };
}
export const pageSize = 100;
export type Ranking = Awaited<ReturnType<typeof loadHolders>> & {
	count: number;
	indexLedger: number;
	pageCount: number;
	complete: boolean;
	sum: string;
};

function check(value: unknown): asserts value {
	if (!value) throw new Error('Invalid share ranking');
}

export async function loadRanking(
	pool: Pool,
	offset: number,
	pin: number | null,
	signal: AbortSignal
): Promise<Ranking> {
	const params = new URLSearchParams({
		limit: String(pageSize),
		offset: String(offset)
	});
	if (pin !== null) params.set('ledger', String(pin));
	const response = await fetch(
		api + '/v1/markets/pools/' + pool.id + '/holders?' + params,
		{ signal }
	);
	if (!response.ok) throw new Error('Share ranking unavailable');
	const payload = obj(await response.json());
	const { token, ledger, count, rows } = payload;
	check(typeof token === 'string' && isContractAccount(token));
	check(typeof ledger === 'number' && Number.isSafeInteger(ledger) && ledger > 0 && (!pin || ledger === pin));
	check(typeof count === 'number' && Number.isSafeInteger(count) && count >= offset);
	check(Array.isArray(rows) && rows.length === Math.min(pageSize, count - offset));
	const owners = rows.map((item: unknown) => {
		const { owner } = obj(item);
		check(address(owner) && owner !== pool.id);
		return owner;
	});
	check(new Set(owners).size === owners.length);
	const current = await loadHolders(pool, signal, owners, token);
	check(current.ledger >= ledger);
	const sum = current.rows.reduce((n, r) => n + BigInt(r.raw), 0n).toString();
	return {
		...current,
		indexLedger: ledger,
		pageCount: owners.length,
		count,
		sum,
		complete: count === owners.length && current.checked === count &&
			sum !== '0' && current.total === sum
	};
}
