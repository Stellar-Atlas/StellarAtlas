import {
	isClassicAccount,
	isContractAccount
} from '../../../domain/classic-account';
import { contractKey, instanceKey } from './ledger-key';
import type { Pool } from './use-reserves';

// https://github.com/soroswap/core/blob/main/public/mainnet.contracts.json
const factory = 'CA4HEQTL2WPEUYKYKCDOHCDNIV4QHNJ7EL4J4NQ6VADP7SYHVRYZ7AW2';
const factoryWasm =
	'5db738b05d9148128a240b0e2c1cb935c2805192bf98a579421aacda364c8dae';
const pairWasm =
	'18051456816b66f12e773a56f77c5794fac1b1fb7ab6e22d4fad5a412770f73e';
const batchSize = 200;
const instance = 'ledger_key_contract_instance';

type Row = Record<string, unknown>;
function isRow(v: unknown): v is Row {
	return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function row(v: unknown): Row {
	return isRow(v) ? v : {};
}

function list(v: unknown): unknown[] {
	return Array.isArray(v) ? v : [];
}

function uint(v: unknown): v is number {
	return (
		typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0xffffffff
	);
}

function contract(v: unknown): v is string {
	return typeof v === 'string' && isContractAccount(v);
}

function reserve(v: unknown): v is string {
	return (
		typeof v === 'string' &&
		/^(0|[1-9]\d{0,38})$/.test(v) &&
		BigInt(v) < 1n << 127n
	);
}

// Persistent ScVec[Symbol("PairAddressesNIndexed"), U32(i)], zero-based.
function indexKey(i: number): string {
	const symbol = 'PairAddressesNIndexed';
	return contractKey(factory, [
		0,
		0,
		0,
		16,
		0,
		0,
		0,
		1,
		0,
		0,
		0,
		2,
		0,
		0,
		0,
		15,
		0,
		0,
		0,
		symbol.length,
		...Array.from(symbol, (c) => c.charCodeAt(0)),
		0,
		0,
		0,
		0,
		0,
		0,
		3,
		i >>> 24,
		(i >>> 16) & 255,
		(i >>> 8) & 255,
		i & 255
	]);
}

async function read(keys: string[], signal: AbortSignal) {
	const response = await fetch('https://api.stellaratlas.io/rpc', {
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
	if (!response.ok) throw new Error('Soroswap ledger read failed');
	const result = row(row(await response.json()).result);
	const { latestLedger: ledger, entries } = result;
	if (
		!uint(ledger) ||
		!ledger ||
		!Array.isArray(entries) ||
		entries.length > keys.length
	) {
		throw new Error('Invalid Soroswap ledger response');
	}
	return list(entries).map((item) => {
		const { liveUntilLedgerSeq: until, dataJson } = row(item);
		const data = row(row(dataJson).contract_data);
		return {
			ledger,
			live: uint(until) && until >= ledger,
			id: data.contract,
			key: data.key,
			val: row(data.val),
			instance: row(row(data.val).contract_instance)
		};
	});
}

type Entry = Awaited<ReturnType<typeof read>>[number];

async function registry(signal: AbortSignal) {
	// Include the first index page with the factory to avoid a round trip.
	const first = batchSize - 1;
	const entries = await read(
		[
			instanceKey(factory),
			...Array.from({ length: first }, (_, i) => indexKey(i))
		],
		signal
	);
	const state = entries.find(
		(e) => e.id === factory && e.key === instance && e.live
	)?.instance;
	const counter = list(state?.storage).find((item) => {
		const vec = list(row(row(item).key).vec);
		return vec.length === 1 && row(vec[0]).symbol === 'TotalPairs';
	});
	const count = row(row(counter).val).u32;
	if (row(state?.executable).wasm !== factoryWasm || !uint(count)) {
		throw new Error('Unsupported Soroswap registry');
	}

	// An expired immutable index may still name a live pool. Treat it only as a
	// discovery hint; never read reserves from a missing or archived instance.
	const ids = new Set<string>();
	function collect(page: Entry[], start: number, end: number) {
		const seen = new Set<number>();
		for (const e of page) {
			const vec = list(row(e.key).vec);
			const index = row(vec[1]).u32;
			if (
				e.id !== factory ||
				vec.length !== 2 ||
				row(vec[0]).symbol !== 'PairAddressesNIndexed' ||
				!uint(index) ||
				index < start ||
				index >= end ||
				!contract(e.val.address)
			)
				continue;
			if (seen.has(index) || ids.has(e.val.address))
				throw new Error('Duplicate Soroswap registry entry');
			seen.add(index);
			ids.add(e.val.address);
		}
		if (start < end && !seen.size)
			throw new Error('Soroswap registry page made no progress');
	}
	collect(entries, 0, Math.min(first, count));
	for (let start = first; start < count; start += batchSize) {
		const length = Math.min(batchSize, count - start);
		const page = await read(
			Array.from({ length }, (_, i) => indexKey(start + i)),
			signal
		);
		collect(page, start, start + length);
	}
	return ids;
}

async function instances(ids: Set<string>, signal: AbortSignal) {
	const byId = new Map<string, Entry>();
	let remaining = ids.size;
	let keys: string[] = [];
	for (const id of ids) {
		keys.push(instanceKey(id));
		remaining--;
		if (keys.length < batchSize && remaining) continue;
		const entries = await read(keys, signal);
		keys = [];
		for (const e of entries) {
			if (!e.live || e.key !== instance || !contract(e.id) || !ids.has(e.id))
				continue;
			if (byId.has(e.id)) throw new Error('Duplicate Soroswap instance');
			byId.set(e.id, e);
		}
	}
	return byId;
}

export function decodeSoroswap(
	id: string,
	instance: Row,
	ledger: number
): Pool | null {
	if (row(instance.executable).wasm !== pairWasm) return null;
	const fields = new Map<number, Row>();
	for (const item of list(instance.storage)) {
		const key = row(row(item).key).u32;
		if (!uint(key)) continue;
		if (fields.has(key)) return null;
		fields.set(key, row(row(item).val));
	}
	const a = fields.get(0)?.address,
		b = fields.get(1)?.address;
	const x = fields.get(2)?.i128,
		y = fields.get(3)?.i128;
	if (
		fields.get(4)?.address !== factory ||
		!contract(a) ||
		!contract(b) ||
		a === b ||
		!reserve(x) ||
		!reserve(y)
	)
		return null;
	return {
		id,
		venue: 'soroswap',
		kind: 'Constant product',
		snapshotLedger: ledger,
		// contracts/pair/src/lib.rs: ceil(amount_in * 3 / 1000) per input.
		feeBps: 30,
		observed: false,
		paused: null,
		weights: null,
		changedAt: null,
		tokens: [
			{ id: a, asset: null, decimals: null, raw: x },
			{ id: b, asset: null, decimals: null, raw: y }
		]
	};
}

function metadata(token: Pool['tokens'][number], entry: Entry | undefined) {
	if (!entry) return;
	const meta = list(entry.instance.storage).find((s) => {
		const key = row(row(s).key);
		const vec = list(key.vec);
		return (
			key.symbol === 'METADATA' ||
			(vec.length === 1 && row(vec[0]).symbol === 'Meta')
		);
	});
	const values = list(row(row(meta).val).map);
	function field(key: string) {
		return row(row(values.find((s) => row(row(s).key).symbol === key)).val);
	}
	const decimal = field('decimal').u32 ?? field('decimals').u32;
	const name = field('name').string;
	const symbol = field('symbol').string;
	if (uint(decimal) && decimal <= 255) token.decimals = decimal;
	if (typeof symbol === 'string' && /^[a-zA-Z0-9._-]{1,32}$/.test(symbol))
		token.label = symbol;
	// Only SAC metadata identifies a classic asset. Arbitrary tokens can copy names.
	if (entry.instance.executable !== 'stellar_asset' || typeof name !== 'string')
		return;
	if (name === 'native') {
		token.label = 'XLM';
		token.asset = name;
	} else if (
		/^[a-zA-Z0-9]{1,12}:G[A-Z2-7]{55}$/.test(name) &&
		isClassicAccount(name.slice(-56))
	) {
		token.asset = name;
	}
}

export async function loadSoroswap(signal: AbortSignal): Promise<Pool[]> {
	const pairs = await instances(await registry(signal), signal);
	const pools: Pool[] = [];
	for (const [id, entry] of pairs) {
		const pool = decodeSoroswap(id, entry.instance, entry.ledger);
		if (pool) pools.push(pool);
	}
	const tokens = pools.flatMap((pool) => pool.tokens);
	try {
		const details = await instances(new Set(tokens.map((t) => t.id)), signal);
		for (const token of tokens) metadata(token, details.get(token.id));
	} catch {
		// Token metadata is optional. Unknown decimals must not imply seven.
		signal.throwIfAborted();
	}
	return pools;
}
