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

export async function loadHolder(
	pool: Pool,
	signal: AbortSignal,
	owner: string,
	indexedToken?: string
) {
	if (!address(owner)) throw new Error('Invalid share owner');
	if (!['aquarius', 'phoenix', 'soroswap'].includes(pool.venue))
		throw new Error('Unsupported pool');

	const key = shareKey(pool);
	const token =
		pool.venue === 'soroswap'
			? pool.id
			: (indexedToken ?? shareToken(pool, (await read([key], signal)).data));
	if (!token) throw new Error('Share token unavailable');
	const keys = [key];
	if (token !== pool.id) keys.push(instanceKey(token));
	// Read the requested balance, supply and precision at the same ledger.
	keys.push(balanceKey(token, owner));
	const { data, ledger } = await read(keys, signal);
	if (shareToken(pool, data) !== token) throw new Error('Share token changed');

	const { total, decimals } = shareDetails(pool, token, data);
	let raw: string | null = null;
	for (const row of data) {
		if (row.contract !== token) continue;
		const parts = list(obj(row.key).vec);
		if (
			parts.length !== 2 ||
			obj(parts[0]).symbol !== 'Balance' ||
			obj(parts[1]).address !== owner
		)
			continue;
		raw = unsigned(obj(row.val).i128, 127);
		if (raw === null) throw new Error('Invalid share balance');
		break;
	}
	// Missing or archived keys have unknown balances, not zero.
	return { token, raw, ledger, total, decimals };
}
export const pageSize = 100;
type Page = {
	token: string;
	ledger: number;
	total: string | null;
	decimals: number | null;
	count: number;
	complete: boolean;
	sum: string | null;
	rows: { owner: string; raw: string }[];
};
export type Ranking = Page & { listedSum: string };
class IndexAdvanced extends Error {}

function check(value: unknown): asserts value {
	if (!value) throw new Error('Invalid share ranking');
}

async function loadPage(
	pool: Pool,
	offset: number,
	pin: number | null,
	signal: AbortSignal
): Promise<Page> {
	const params = new URLSearchParams({
		limit: String(pageSize),
		offset: String(offset)
	});
	if (pin !== null) params.set('ledger', String(pin));
	const response = await fetch(
		api + '/v1/markets/pools/' + pool.id + '/holders?' + params,
		{ signal }
	);
	if (response.status === 409 && pin !== null) throw new IndexAdvanced();
	if (!response.ok) throw new Error('Share ranking unavailable');
	const payload = obj(await response.json());
	const {
		token,
		ledger,
		total = null,
		decimals = null,
		complete,
		count,
		rows,
		sum = null
	} = payload;
	check(typeof token === 'string' && isContractAccount(token));
	check(
		typeof ledger === 'number' &&
			Number.isSafeInteger(ledger) &&
			ledger > 0 &&
			(!pin || ledger === pin)
	);
	check(
		typeof count === 'number' &&
			Number.isSafeInteger(count) &&
			count >= 0 &&
			typeof complete === 'boolean'
	);
	check(
		total === null ||
			(typeof total === 'string' && unsigned(total, 128) !== null)
	);
	check(
		sum === null || (typeof sum === 'string' && unsigned(sum, 128) !== null)
	);
	check(
		decimals === null ||
			(typeof decimals === 'number' &&
				Number.isInteger(decimals) &&
				decimals >= 0 &&
				decimals <= 255)
	);
	check(
		Array.isArray(rows) && rows.length === Math.min(pageSize, count - offset)
	);
	const seen = new Set<string>();
	let last: bigint | null = null;
	const page = rows.map((item: unknown) => {
		const { owner, raw } = obj(item);
		check(address(owner) && owner !== pool.id && !seen.has(owner));
		check(
			typeof raw === 'string' && unsigned(raw, 127) !== null && raw !== '0'
		);
		const balance = BigInt(raw);
		check(last === null || balance <= last);
		last = balance;
		seen.add(owner);
		return { owner, raw };
	});
	return { token, ledger, total, decimals, count, complete, rows: page, sum };
}

function sameSnapshot(a: Page, b: Page) {
	return (
		a.ledger === b.ledger &&
		a.token === b.token &&
		a.count === b.count &&
		a.sum === b.sum &&
		a.total === b.total &&
		a.decimals === b.decimals &&
		a.complete === b.complete
	);
}

async function rankingAtTip(
	pool: Pool,
	signal: AbortSignal,
	previous?: Ranking
): Promise<Ranking> {
	const first = await loadPage(pool, 0, null, signal);
	if (previous && sameSnapshot(previous, first)) return previous;
	const rows = [...first.rows];
	for (let offset = pageSize; offset < first.count; offset += pageSize) {
		const page = await loadPage(pool, offset, first.ledger, signal);
		check(sameSnapshot(page, first));
		rows.push(...page.rows);
	}
	check(
		rows.every((r, i) => !i || BigInt(rows[i - 1]!.raw) >= BigInt(r.raw)) &&
			rows.length === first.count &&
			new Set(rows.map((row) => row.owner)).size === rows.length
	);
	const listed = rows.reduce((sum, row) => sum + BigInt(row.raw), 0n);
	const complete =
		first.complete &&
		first.total !== '0' &&
		first.total !== null &&
		first.total === first.sum &&
		listed <= BigInt(first.total);
	// The API excludes the pool's own balance from the holder list.
	return { ...first, complete, rows, listedSum: listed.toString() };
}

export async function loadRanking(
	pool: Pool,
	signal: AbortSignal,
	previous?: Ranking
): Promise<Ranking> {
	try {
		return await rankingAtTip(pool, signal, previous);
	} catch (error) {
		if (!(error instanceof IndexAdvanced) || signal.aborted) throw error;
		// Discard every partial page and restart once with a fresh, unpinned first page.
		return rankingAtTip(pool, signal, previous);
	}
}
