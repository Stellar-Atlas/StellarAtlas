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

// One bounded page discovers candidates only. Events do not establish a balance.
async function recent(token: string, sequence: number, signal: AbortSignal) {
	const filters = new URLSearchParams({
		view: 'typed',
		type_code: '1',
		successful: 'true',
		in_successful_contract_call: 'true',
		min_ledger: String(Math.max(1, sequence - 20000)),
		max_ledger: String(sequence),
		limit: '100'
	});
	const response = await fetch(
		api + '/v1/analytics/contracts/' + token + '/events?' + filters,
		{ signal }
	);
	if (!response.ok) throw new Error('Share activity unavailable');
	const { items, contractId } = obj(await response.json());
	if (!Array.isArray(items) || items.length > 100 || contractId !== token)
		throw new Error('Invalid share activity');
	const owners: string[] = [];
	for (const item of items) {
		const { topicsJson } = obj(item);
		if (typeof topicsJson !== 'string') continue;
		let topics: unknown[];
		try {
			topics = list(JSON.parse(topicsJson));
		} catch {
			continue;
		}
		const event = obj(topics[0]).symbol;
		if (event !== 'mint' && event !== 'burn' && event !== 'transfer') continue;
		// A mint may include the admin before the recipient.
		const parties =
			event === 'transfer' ? topics.slice(1, 3) : topics.slice(-1);
		for (const party of parties) {
			const owner = obj(party).address;
			if (address(owner)) owners.push(owner);
		}
	}
	return owners;
}

export async function loadHolders(
	pool: Pool,
	sequence: number,
	signal: AbortSignal,
	owners: string[] = []
) {
	if (!['aquarius', 'phoenix', 'soroswap'].includes(pool.venue))
		throw new Error('Unsupported pool');

	const key = shareKey(pool);
	const token =
		pool.venue === 'soroswap'
			? pool.id
			: shareToken(pool, (await read([key], signal)).data);
	if (!token) throw new Error('Share token unavailable');
	const candidates = owners.length
		? owners
		: await recent(token, sequence, signal);
	const keys = [key];
	if (token !== pool.id) keys.push(instanceKey(token));
	// One getLedgerEntries batch (200 keys) keeps supply and balances at
	// the same ledger. Only the event sample can be trimmed, never a lookup.
	const ids = new Set<string>();
	for (const id of candidates) {
		if (!address(id) || id === pool.id || ids.has(id)) continue;
		if (keys.length === 200) {
			if (!owners.length) break;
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
export type Ranking = {
	token: string;
	ledger: number;
	total: string | null;
	decimals: number | null;
	count: number;
	complete: boolean;
	sum: string | null;
	rows: { owner: string; raw: string }[];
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
