import { isContractAccount } from '../../../domain/classic-account';
import { instanceKey } from './ledger-key';
import type { Pool } from './use-reserves';

const factory = 'CD3KRKGDRVWPXVB3VXLUMQKMX6XZ6Q2H334IVZD4XXNAMKSRVQL5GLYF';
const wasm = '003710b383f9da7d650a7f719a7be479110266427817ebbed61d924505fcd7c7';
const assets = new Map([
	['CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA', 'native'],
	[
		'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75',
		'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
	]
]);

async function post(url: string, body: unknown, signal: AbortSignal) {
	const response = await fetch(url, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		credentials: 'omit',
		referrerPolicy: 'no-referrer',
		body: JSON.stringify(body),
		signal
	});
	if (!response.ok) throw new Error('Sushi pool data unavailable');
	return obj(await response.json());
}

type RecordValue = Record<string, unknown>;
function obj(value: unknown): RecordValue {
	return value && typeof value === 'object' && !Array.isArray(value)
		? (value as RecordValue)
		: {};
}

function fields(entries: unknown) {
	const map = new Map<string, RecordValue>();
	if (Array.isArray(entries)) {
		for (const item of entries) {
			const { key, val } = obj(item);
			const symbol = obj(key).symbol;
			if (typeof symbol === 'string') map.set(symbol, obj(val));
		}
	}
	return map;
}

function integer(n: unknown, min: number, max: number): n is number {
	return typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max;
}

function unsigned(s: unknown, bits: number): s is string {
	return (
		typeof s === 'string' &&
		/^(0|[1-9]\d{0,77})$/.test(s) &&
		BigInt(s) < 1n << BigInt(bits)
	);
}

function contract(id: unknown): id is string {
	return typeof id === 'string' && isContractAccount(id);
}

function token(id: unknown, raw: unknown, pair: RecordValue[]) {
	if (!contract(id) || !unsigned(raw, 127)) return null;
	const metadata = pair.find((t) => t.address === id);
	if (!metadata) return null;
	const { symbol, decimals } = metadata;
	const asset = assets.get(id) ?? null;
	return {
		id,
		raw,
		asset,
		label:
			typeof symbol === 'string' && /^[\w.-]{1,32}$/.test(symbol)
				? symbol
				: undefined,
		decimals: asset ? 7 : integer(decimals, 0, 255) ? decimals : null
	};
}

// The catalog supplies discovery and labels only. The instance defines
// identity, fee, token order and state. Balances are NOT XYK reserves.
function decode(
	entry: unknown,
	ledger: number,
	catalog: Map<string, RecordValue[]>
): Pool | null {
	const until = obj(entry).liveUntilLedgerSeq;
	if (!integer(until, ledger, 0xffffffff)) return null;
	const data = obj(obj(obj(entry).dataJson).contract_data);
	const id = data.contract;
	if (
		!contract(id) ||
		data.key !== 'ledger_key_contract_instance' ||
		data.durability !== 'persistent'
	)
		return null;
	const pair = catalog.get(id);
	const instance = obj(obj(data.val).contract_instance);
	return pair ? decodeSushi(id, instance, ledger, pair) : null;
}

export function decodeSushi(
	id: string,
	instance: RecordValue,
	ledger: number,
	pair: RecordValue[]
): Pool | null {
	if (obj(instance.executable).wasm !== wasm) return null;
	const storage = fields(instance.storage);
	const params = fields(storage.get('params')?.map);
	if (
		storage.get('schema_v')?.u32 !== 1 ||
		params.get('factory')?.address !== factory
	)
		return null;
	const fee = params.get('fee')?.u32;
	const state = fields(storage.get('pstate')?.map);
	const slot = fields(state.get('slot0')?.map);
	const tick = slot.get('tick')?.i32;
	const sqrtPrice = slot.get('sqrt_price_x96')?.u256;
	const liquidity = state.get('liquidity')?.u128;
	const balances = fields(storage.get('bline')?.map);
	const a = token(
		params.get('token0')?.address,
		balances.get('balance0')?.i128,
		pair
	);
	const b = token(
		params.get('token1')?.address,
		balances.get('balance1')?.i128,
		pair
	);
	if (
		!a ||
		!b ||
		a.id === b.id ||
		!integer(fee, 0, 1_000_000) ||
		!integer(tick, -(2 ** 31), 2 ** 31 - 1) ||
		!unsigned(liquidity, 128) ||
		!unsigned(sqrtPrice, 256)
	)
		return null;
	return {
		id,
		venue: 'sushi',
		kind: 'Concentrated',
		tokens: [a, b],
		feeBps: fee / 100,
		observed: false,
		paused: null,
		changedAt: null,
		weights: null,
		snapshotLedger: ledger,
		external: { ledger, liquidity, tick, sqrtPrice }
	};
}

export async function loadSushi(signal: AbortSignal): Promise<Pool[]> {
	const directory = await post(
		'https://production.data-gcp.sushi.com/api/graphql',
		{
			query: `query StellarPools($chainId: ChainId!) {
			stellarPools(chainId: $chainId) {
				address swapFee token0 { address symbol decimals }
				token1 { address symbol decimals } liquidityUSD
			}
		}`,
			variables: { chainId: -4 }
		},
		signal
	);
	const rows = obj(directory.data).stellarPools;
	const catalog = new Map<string, RecordValue[]>();
	if (Array.isArray(rows)) {
		for (const row of rows) {
			const { address, token0, token1 } = obj(row);
			if (contract(address)) catalog.set(address, [obj(token0), obj(token1)]);
		}
	}
	if (!catalog.size || directory.errors)
		throw new Error('Sushi directory unavailable');
	const rpc = await post(
		'https://api.stellaratlas.io/rpc',
		{
			jsonrpc: '2.0',
			id: 1,
			method: 'getLedgerEntries',
			params: {
				keys: Array.from(catalog.keys(), instanceKey),
				xdrFormat: 'json'
			}
		},
		signal
	);
	const { entries, latestLedger } = obj(rpc.result);
	if (
		rpc.error ||
		!integer(latestLedger, 1, 0xffffffff) ||
		!Array.isArray(entries)
	)
		throw new Error('Sushi ledger snapshot unavailable');
	const pools: Pool[] = [];
	for (const entry of entries) {
		const pool = decode(entry, latestLedger, catalog);
		if (!pool) continue;
		pools.push(pool);
		catalog.delete(pool.id);
	}
	if (!pools.length) throw new Error('No matching Sushi pool instances');
	return pools;
}
