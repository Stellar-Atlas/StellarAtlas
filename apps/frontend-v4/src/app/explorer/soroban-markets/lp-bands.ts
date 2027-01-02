import { contractKey, instanceKey } from './ledger-key';
import { field, list, obj, read, storage, unsigned } from './lp-catalog';
import type { Pool } from './use-reserves';

type Row = Record<string, unknown>;

function check(ok: unknown): asserts ok {
	if (!ok) throw new Error('Incomplete liquidity band snapshot');
}

// Persistent [Symbol("TickBitmap" | "Tick"), I32(index)].
function key(id: string, name: 'TickBitmap' | 'Tick', index: number) {
	const bytes = Array.from(name, (c) => c.charCodeAt(0));
	while (bytes.length % 4) bytes.push(0);
	return contractKey(id, [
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
		name.length,
		...bytes,
		0,
		0,
		0,
		4,
		index >>> 24,
		(index >>> 16) & 255,
		(index >>> 8) & 255,
		index & 255
	]);
}

function values(data: Row[], id: string, name: string) {
	const result = new Map<number, Row>();
	for (const row of data) {
		const pair = list(obj(row.key).vec);
		if (row.contract !== id || obj(pair[0]).symbol !== name) continue;
		const i = obj(pair[1]).i32;
		check(typeof i === 'number' && Number.isInteger(i) && !result.has(i));
		result.set(i, obj(row.val));
	}
	return result;
}

function state(data: Row[], id: string) {
	const store = storage(data, id);
	const spacing = field(field(store, 'params').map, 'tick_spacing').i32;
	const info = field(store, 'pstate').map;
	const tick = field(field(info, 'slot0').map, 'tick').i32;
	const liquidity = unsigned(field(info, 'liquidity').u128, 128);
	check(
		typeof spacing === 'number' &&
			Number.isInteger(spacing) &&
			spacing > 0 &&
			spacing <= 32767
	);
	check(
		typeof tick === 'number' && Number.isInteger(tick) && liquidity !== null
	);
	return { spacing, tick, active: BigInt(liquidity) };
}

function bitmap(data: Row[], id: string, words: number[]) {
	const entries = values(data, id, 'TickBitmap');
	const ticks: number[] = [];
	for (const word of words) {
		const row = entries.get(word);
		if (!row) continue;
		const raw = row.u256;
		check(
			typeof raw === 'string' &&
				/^\d{1,78}$/.test(raw) &&
				BigInt(raw) < 1n << 256n
		);
		let bits = BigInt(raw);
		for (let bit = 0; bits; bit++, bits >>= 1n) {
			if (bits & 1n) ticks.push(word * 256 + bit);
		}
	}
	return ticks;
}

// Cross a boundary left to right by adding its signed liquidity_net.
// The on-chain active liquidity is the anchor, not a sum of token balances.
export async function loadBands(pool: Pool, signal: AbortSignal, wide = false) {
	check(pool.venue === 'sushi' && pool.external);
	const { id } = pool;
	// Fee-tier spacing is a discovery hint only. Decode the actual spacing below.
	const hint = pool.feeBps === 5 ? 10 : pool.feeBps === 30 ? 60 : 200;
	const center = Math.floor(pool.external.tick / (256 * hint));
	const radius = wide ? 32 : 4;
	const words = Array.from(
		{ length: radius * 2 + 1 },
		(_, i) => center - radius + i
	);
	const keys = [
		instanceKey(id),
		...words.map((word) => key(id, 'TickBitmap', word))
	];
	const first = await read(keys, signal, true);
	const { spacing, tick: initial } = state(first.data, id);
	const bits = bitmap(first.data, id, words);
	const indexes = bits.map((bit) => bit * spacing);
	// Keep a contiguous window around the active tick. Read boundaries,
	// bitmaps and the pool together so deltas never mix different closes.
	const capacity = 200 - keys.length;
	const cursor = indexes.filter((i) => i <= initial).length;
	const start = Math.max(
		0,
		Math.min(indexes.length - capacity, cursor - Math.floor(capacity / 2))
	);
	const ticks = indexes.slice(start, start + capacity);
	// Some initialized ticks have archived state. Keep the live rows and
	// verify the instance and bitmap again before using any of their deltas.
	const { data, ledger } = await read(
		[...keys, ...ticks.map((i) => key(id, 'Tick', i))],
		signal
	);
	const current = state(data, id);
	check(
		current.spacing === spacing &&
			bitmap(data, id, words).join(',') === bits.join(',')
	);
	const net = values(data, id, 'Tick');
	const changes = ticks.map((t) => {
		const entry = net.get(t);
		if (!entry) return null;
		const map = entry.map;
		const raw = field(map, 'liquidity_net').i128;
		check(
			field(map, 'initialized').bool === true &&
				typeof raw === 'string' &&
				/^-?\d{1,39}$/.test(raw)
		);
		const value = BigInt(raw);
		check(value >= -(1n << 127n) && value < 1n << 127n);
		return value;
	});
	const { active, tick } = current;
	check(Math.abs(Math.floor(tick / (spacing * 256)) - center) <= radius);
	if (indexes.length > ticks.length)
		check(indexes.filter((i) => i <= tick).length === cursor);
	// The bitmap supplies boundaries; only crossing one needs its net change.
	// Stop each direction independently. Never bridge an unavailable tick.
	const pivot = ticks.filter((t) => t <= tick).length;
	const levels = new Map<number, bigint>([[pivot - 1, active]]);
	for (const direction of [-1, 1]) {
		let liquidity = active;
		let i = pivot - 1;
		while (i + direction >= 0 && i + direction < ticks.length - 1) {
			const delta = changes[direction > 0 ? i + 1 : i];
			if (delta === null || delta === undefined) break;
			liquidity += direction > 0 ? delta : -delta;
			check(liquidity >= 0n && liquidity < 1n << 128n);
			i += direction;
			levels.set(i, liquidity);
		}
	}
	const bands = ticks.slice(0, -1).flatMap((lower, i) => {
		const liquidity = levels.get(i);
		const upper = ticks[i + 1];
		return liquidity === undefined || upper === undefined
			? []
			: [{ lower, upper, liquidity, active: i === pivot - 1 }];
	});
	return {
		ledger,
		tick,
		active,
		bands,
		partial: bands.length < indexes.length - 1
	};
}
