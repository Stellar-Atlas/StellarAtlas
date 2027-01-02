import {
	isClassicAccount,
	isContractAccount
} from '../../../domain/classic-account';
import { instanceKey } from './ledger-key';
import type { Pool } from './use-reserves';

// Mainnet router and its ConstantPoolHash / StableSwapPoolHash / ConcentratedPoolHash.
const router = 'CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK';
const constant =
	'ba2e2579b70bb3bf1df0ce47908b4c490bb17a926d3836fd5fc033e598b556b5';
const stable =
	'616d95d8dd8ffde2d9697c930fac25dee9a06aff52dfad1c9411c682c41693ea';
const concentrated =
	'ea1bcc8e68fded8838af05c9cac5de109f2cce30a318b706521855ca3bf3b17a';
const anonymous = {
	credentials: 'omit',
	referrerPolicy: 'no-referrer'
} as const;
const batchSize = 200;

type Row = Record<string, unknown>;
function object(v: unknown): v is Row {
	return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function row(v: unknown): Row {
	return object(v) ? v : {};
}

function list(v: unknown): unknown[] {
	return Array.isArray(v) ? v : [];
}

function integer(v: unknown, min: number, max: number): v is number {
	return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
}

function amount(v: unknown, bits = 128): v is string {
	return (
		typeof v === 'string' &&
		/^(0|[1-9]\d{0,77})$/.test(v) &&
		BigInt(v) < 1n << BigInt(bits)
	);
}

function contract(id: unknown): id is string {
	return typeof id === 'string' && isContractAccount(id);
}

// Pool storage uses single-symbol enum keys; nested maps use plain symbols.
function fields(storage: unknown, enums = false) {
	const map = new Map<string, Row>();
	for (const entry of list(storage)) {
		const { key, val } = row(entry);
		const vec = list(row(key).vec);
		const name = enums
			? vec.length === 1
				? row(vec[0]).symbol
				: undefined
			: row(key).symbol;
		if (typeof name !== 'string') continue;
		if (map.has(name)) throw new Error('Duplicate Aquarius field');
		map.set(name, row(val));
	}
	return map;
}

export async function instances(
	ids: Set<string>,
	signal: AbortSignal,
	visit: (id: string, instance: Row, ledger: number) => void
) {
	const addresses = [...ids];
	for (let i = 0; i < addresses.length; i += batchSize) {
		const page = addresses.slice(i, i + batchSize);
		const expected = new Set(page);
		const response = await fetch('https://api.stellaratlas.io/rpc', {
			...anonymous,
			signal,
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: 1,
				method: 'getLedgerEntries',
				params: { keys: page.map(instanceKey), xdrFormat: 'json' }
			})
		});
		if (!response.ok) throw new Error('Aquarius snapshot unavailable');
		const { latestLedger: ledger, entries } = row(
			row(await response.json()).result
		);
		if (
			!integer(ledger, 1, 0xffffffff) ||
			!Array.isArray(entries) ||
			entries.length > page.length
		) {
			throw new Error('Invalid Aquarius snapshot');
		}
		for (const entry of list(entries)) {
			const { dataJson, liveUntilLedgerSeq } = row(entry);
			const data = row(row(dataJson).contract_data);
			const id = data.contract;
			if (
				!contract(id) ||
				!expected.delete(id) ||
				data.key !== 'ledger_key_contract_instance' ||
				data.durability !== 'persistent' ||
				!integer(liveUntilLedgerSeq, ledger, 0xffffffff)
			)
				continue;
			visit(id, row(row(data.val).contract_instance), ledger);
		}
	}
}

export function decodeAquarius(
	id: string,
	instance: Row,
	ledger: number
): Pool | null {
	const wasm = row(instance.executable).wasm;
	if (wasm !== constant && wasm !== stable && wasm !== concentrated)
		return null;
	const state = fields(instance.storage, true);
	if (state.get('Router')?.address !== router) return null;
	const feeBps = state.get(wasm === constant ? 'FeeFraction' : 'Fee')?.u32;
	if (!integer(feeBps, 0, 10000)) return null;

	const suffix = wasm === constant ? ['A', 'B'] : ['0', '1'];
	const addresses =
		wasm === stable
			? list(state.get('Tokens')?.vec)
			: suffix.map((s) => state.get('Token' + s));
	const reserves =
		wasm === stable
			? list(state.get('Reserves')?.vec)
			: suffix.map((s) => state.get('Reserve' + s));
	const decimals = list(state.get('Decimals')?.vec);
	if (
		addresses.length < 2 ||
		addresses.length !== reserves.length ||
		addresses.length !== decimals.length
	) {
		return null;
	}
	const tokens: Pool['tokens'] = [];
	for (const [i, address] of addresses.entries()) {
		const token = row(address).address;
		const raw = row(reserves[i]).u128;
		const scale = row(decimals[i]).u32;
		if (!contract(token) || !amount(raw) || !integer(scale, 0, 255))
			return null;
		tokens.push({ id: token, raw, decimals: scale, asset: null });
	}
	if (new Set(tokens.map((t) => t.id)).size !== tokens.length) return null;

	let external: Pool['external'];
	if (wasm === concentrated) {
		// https://docs.aqua.network/developers/concentrated-liquidity
		// Q64.96 square root of raw token1/token0, not a ratio of Reserve0 and Reserve1.
		const slot = fields(state.get('Slot0')?.map);
		const sqrtPrice = slot.get('sqrt_price_x96')?.u256;
		const tick = slot.get('tick')?.i32;
		const liquidity = state.get('Liquidity')?.u128;
		if (
			!amount(sqrtPrice, 256) ||
			!integer(tick, -887272, 887272) ||
			!amount(liquidity) ||
			![10, 30, 100].includes(feeBps) ||
			state.get('TickSpacing')?.i32 !== feeBps * 2
		)
			return null;
		external = { ledger, liquidity, tick, sqrtPrice };
	}
	const killed = state.get('IsKilledSwap')?.bool;
	const emergency = state.get('EmergencyMode')?.bool;
	const paused =
		killed === true || emergency === true
			? true
			: killed === false && emergency === false
				? false
				: null;
	return {
		id,
		venue: 'aquarius',
		snapshotLedger: ledger,
		feeBps,
		tokens,
		external,
		paused,
		kind:
			wasm === constant
				? 'Constant product'
				: wasm === stable
					? 'Stable'
					: 'Concentrated',
		weights: null,
		observed: false,
		changedAt: null
	};
}

// Join by token contract only. A custom token's name cannot establish a SAC issuer.
async function addLabels(pools: Pool[], signal: AbortSignal) {
	const tokens = pools.flatMap((pool) => pool.tokens);
	const labels = new Map<string, { label: string; asset: string | null }>();
	await instances(new Set(tokens.map((t) => t.id)), signal, (id, instance) => {
		const meta =
			fields(instance.storage).get('METADATA') ??
			fields(instance.storage, true).get('Meta');
		const info = fields(meta?.map);
		const symbol = info.get('symbol')?.string;
		const name = info.get('name')?.string;
		if (typeof symbol !== 'string' || !/^[\w.-]{1,32}$/.test(symbol)) return;
		const asset =
			instance.executable === 'stellar_asset' &&
			typeof name === 'string' &&
			(name === 'native' ||
				(/^[a-zA-Z0-9]{1,12}:G[A-Z2-7]{55}$/.test(name) &&
					isClassicAccount(name.slice(-56))))
				? name
				: null;
		labels.set(id, { label: asset === 'native' ? 'XLM' : symbol, asset });
	});
	for (const token of tokens) {
		const meta = labels.get(token.id);
		if (meta) Object.assign(token, meta);
	}
}

export async function loadAquarius(signal: AbortSignal): Promise<Pool[]> {
	// Tickers are discovery hints only, including zero-volume markets. No quoted
	// prices, USD values, currency ordering or reserve amounts come from this API.
	const response = await fetch('https://amm-api.aqua.network/api/tickers/', {
		...anonymous,
		signal
	});
	if (!response.ok) throw new Error('Aquarius catalog unavailable');
	const ids = new Set<string>();
	for (const item of list(await response.json())) {
		const id = row(item).pool_id;
		if (contract(id)) ids.add(id);
	}
	const pools: Pool[] = [];
	await instances(ids, signal, (id, instance, ledger) => {
		const pool = decodeAquarius(id, instance, ledger);
		if (pool) pools.push(pool);
	});
	if (!pools.length) throw new Error('No matching Aquarius pool instances');
	try {
		await addLabels(pools, signal);
	} catch {
		// Labels are optional. Retain contract IDs and authoritative pool decimals.
		signal.throwIfAborted();
	}
	return pools;
}
