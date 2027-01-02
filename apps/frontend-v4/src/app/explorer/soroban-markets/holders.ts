import {
	isClassicAccount,
	isContractAccount
} from '../../../domain/classic-account';
import { balanceKey, contractKey, instanceKey } from './ledger-key';
import type { Pool } from './use-reserves';

type Row = Record<string, unknown>;
const api = 'https://api.stellaratlas.io';
const instance = 'ledger_key_contract_instance';

function obj(value: unknown): Row {
	return value && typeof value === 'object' && !Array.isArray(value)
		? (value as Row)
		: {};
}

function list(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function address(value: unknown): value is string {
	return (
		typeof value === 'string' &&
		(isClassicAccount(value) || isContractAccount(value))
	);
}

function field(map: unknown, name: string): Row {
	for (const item of list(map)) {
		const { key, val } = obj(item);
		const k = obj(key);
		if ((k.symbol ?? obj(list(k.vec)[0]).symbol) === name) return obj(val);
	}
	return {};
}

function unsigned(value: unknown, bits: number): string | null {
	return typeof value === 'string' &&
		/^(0|[1-9]\d{0,38})$/.test(value) &&
		BigInt(value) < 1n << BigInt(bits)
		? value
		: null;
}

async function read(keys: string[], signal: AbortSignal) {
	const response = await fetch(api + '/rpc', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			jsonrpc: '2.0',
			id: 1,
			method: 'getLedgerEntries',
			params: { keys, xdrFormat: 'json' }
		}),
		signal
	});
	if (!response.ok) throw new Error('Could not read share balances');
	const { entries, latestLedger: ledger } = obj(
		obj(await response.json()).result
	);
	if (
		typeof ledger !== 'number' ||
		!Number.isSafeInteger(ledger) ||
		ledger <= 0 ||
		!Array.isArray(entries) ||
		entries.length > keys.length
	)
		throw new Error('Invalid share snapshot');
	const data: Row[] = [];
	for (const entry of entries) {
		const { dataJson, liveUntilLedgerSeq: until } = obj(entry);
		const row = obj(obj(dataJson).contract_data);
		if (
			row.durability === 'persistent' &&
			typeof until === 'number' &&
			until >= ledger
		)
			data.push(row);
	}
	return { data, ledger };
}

function storage(data: Row[], id: string) {
	const row = data.find((d) => d.contract === id && d.key === instance);
	return obj(obj(row?.val).contract_instance).storage;
}

function shareToken(pool: Pool, data: Row[]): string {
	if (pool.venue === 'soroswap') return pool.id;
	const config = data.find(
		(d) => d.contract === pool.id && obj(d.key).symbol === 'CONFIG'
	);
	const token =
		pool.venue === 'phoenix'
			? field(obj(config?.val).map, 'share_token').address
			: field(storage(data, pool.id), 'TokenShare').address;
	if (typeof token !== 'string' || !isContractAccount(token))
		throw new Error('Share token unavailable');
	return token;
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
	// Phoenix stores the share-token ID in persistent Symbol("CONFIG").
	const key =
		pool.venue === 'phoenix'
			? contractKey(
					pool.id,
					[0, 0, 0, 15, 0, 0, 0, 6, 67, 79, 78, 70, 73, 71, 0, 0]
				)
			: instanceKey(pool.id);
	const token =
		pool.venue === 'soroswap'
			? pool.id
			: shareToken(pool, (await read([key], signal)).data);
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
	const lp = storage(data, token);
	if (!Array.isArray(lp)) throw new Error('Share token unavailable');
	const decimal = field(field(lp, 'METADATA').map, 'decimal').u32;
	const decimals =
		typeof decimal === 'number' &&
		Number.isInteger(decimal) &&
		decimal >= 0 &&
		decimal <= 255
			? decimal
			: null;
	const total =
		pool.venue === 'aquarius'
			? unsigned(field(storage(data, pool.id), 'TotalShares').u128, 128)
			: unsigned(field(lp, 'TotalSupply').i128, 127);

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
