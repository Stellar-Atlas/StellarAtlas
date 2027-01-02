import { isContractAccount } from '../../../domain/classic-account';
import { contractKey, instanceKey } from './ledger-key';
type Identity = { id: string; venue: string };
type Row = Record<string, unknown>;
const api = 'https://api.stellaratlas.io';
const instance = 'ledger_key_contract_instance';

export function obj(value: unknown): Row {
	return value && typeof value === 'object' && !Array.isArray(value)
		? (value as Row)
		: {};
}

export function list(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

export function field(map: unknown, name: string): Row {
	for (const item of list(map)) {
		const { key, val } = obj(item);
		const k = obj(key);
		if ((k.symbol ?? obj(list(k.vec)[0]).symbol) === name) return obj(val);
	}
	return {};
}

export function unsigned(value: unknown, bits: number): string | null {
	return typeof value === 'string' &&
		/^(0|[1-9]\d{0,38})$/.test(value) &&
		BigInt(value) < 1n << BigInt(bits)
		? value
		: null;
}

export async function read(
	keys: string[],
	signal: AbortSignal,
	requireLive = false
) {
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
		else if (requireLive)
			throw new Error('Inactive or unavailable market entry');
	}
	return { data, ledger };
}

export function storage(data: Row[], id: string) {
	const row = data.find((d) => d.contract === id && d.key === instance);
	return obj(obj(row?.val).contract_instance).storage;
}

export function shareToken(pool: Identity, data: Row[]): string | null {
	if (pool.venue === 'soroswap') return pool.id;
	const config = data.find(
		(d) => d.contract === pool.id && obj(d.key).symbol === 'CONFIG'
	);
	const token =
		pool.venue === 'phoenix'
			? field(obj(config?.val).map, 'share_token').address
			: field(storage(data, pool.id), 'TokenShare').address;
	if (typeof token !== 'string' || !isContractAccount(token)) return null;
	return token;
}

export function shareKey(pool: Identity) {
	// Phoenix stores the share-token ID in persistent Symbol("CONFIG").
	return pool.venue === 'phoenix'
		? contractKey(
				pool.id,
				[0, 0, 0, 15, 0, 0, 0, 6, 67, 79, 78, 70, 73, 71, 0, 0]
			)
		: instanceKey(pool.id);
}

export function shareDetails(pool: Identity, token: string, data: Row[]) {
	const lp = storage(data, token);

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

	return { total, decimals };
}

export async function loadShareSnapshot(
	pools: readonly Identity[],
	signal: AbortSignal
) {
	const tokens = new Map<string, string>(),
		supplies = new Map<string, string>(),
		decimals = new Map<string, number>(),
		ledgers = new Map<string, number>();
	const targets = pools.filter(
		(p) =>
			isContractAccount(p.id) &&
			['aquarius', 'phoenix', 'soroswap'].includes(p.venue)
	);
	for (let offset = 0; offset < targets.length; offset += 200) {
		const chunk = targets.slice(offset, offset + 200);
		const { data, ledger } = await read(chunk.map(shareKey), signal);
		for (const pool of chunk) {
			if (!data.some((row) => row.contract === pool.id)) continue;
			const token = shareToken(pool, data);
			if (!token) continue;
			const info = shareDetails(pool, token, data);
			tokens.set(pool.id, token);
			ledgers.set(pool.id, ledger);
			if (info.total !== null) supplies.set(pool.id, info.total);
			if (pool.venue === 'aquarius') decimals.set(pool.id, 7);
			if (info.decimals !== null) decimals.set(pool.id, info.decimals);
		}
	}
	const phoenix = targets.filter(
		(p) => p.venue === 'phoenix' && tokens.has(p.id)
	);
	for (let offset = 0; offset < phoenix.length; offset += 200) {
		const chunk = phoenix.slice(offset, offset + 200);
		const { data } = await read(
			chunk.map((p) => instanceKey(tokens.get(p.id)!)),
			signal
		);
		for (const p of chunk) {
			const token = tokens.get(p.id);
			if (!token) continue;
			const info = shareDetails(p, token, data);
			if (info.decimals !== null) decimals.set(p.id, info.decimals);
		}
	}
	return { tokens, supplies, decimals, ledgers };
}
