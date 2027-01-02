import { decodeAquarius } from './aquarius';
import { contractKey, instanceKey } from './ledger-key';
import { list, obj, read, unsigned } from './lp-catalog';
import type { Pool } from './use-reserves';

type Row = Record<string, unknown>;
type Key = 'WordBitmap' | 'ChunkBitmap' | 'TickChunk';

function check(condition: unknown): asserts condition {
	if (!condition) throw new Error('Inconsistent Aquarius liquidity snapshot');
}

// Aquarius stores 16 aligned ticks per chunk and 256 chunks per bitmap.
// Persistent SCVec [Symbol(name), I32(index)], including negative indices.
function key(id: string, name: Key, index: number) {
	const bytes = Array.from(name, (c) => c.charCodeAt(0));
	while (bytes.length % 4) bytes.push(0);
	return contractKey(id, [
		0, 0, 0, 16, 0, 0, 0, 1, 0, 0, 0, 2,
		0, 0, 0, 15, 0, 0, 0, name.length, ...bytes,
		0, 0, 0, 4, index >>> 24, (index >>> 16) & 255, (index >>> 8) & 255, index & 255
	]);
}

function values(data: Row[], name: Key) {
	const entries = new Map<number, Row>();
	for (const row of data) {
		const pair = list(obj(row.key).vec);
		if (obj(pair[0]).symbol !== name) continue;
		const i = obj(pair[1]).i32;
		check(pair.length === 2 && typeof i === 'number' && Number.isInteger(i) && !entries.has(i));
		entries.set(i, obj(row.val));
	}
	return entries;
}

function bitmap(data: Row[], name: 'WordBitmap' | 'ChunkBitmap') {
	const indexes: number[] = [];
	for (const [word, value] of values(data, name)) {
		const raw = value.u256;
		check(typeof raw === 'string' && /^\d{1,78}$/.test(raw) && BigInt(raw) < 1n << 256n);
		for (let bits = BigInt(raw), i = 0; bits; bits >>= 1n, i++)
			if (bits & 1n) indexes.push(word * 256 + i);
	}
	return indexes.sort((a, b) => a - b);
}

function inspect(pool: Pool, data: Row[], ledger: number) {
	check(data.every((row) => row.contract === pool.id));
	const instance = data.find((row) => row.key === 'ledger_key_contract_instance');
	const current = decodeAquarius(pool.id, obj(obj(instance?.val).contract_instance), ledger);
	check(current?.external && current.feeBps === pool.feeBps);
	const chunks = bitmap(data, 'ChunkBitmap');
	const words = [...new Set(chunks.map((c) => Math.floor(c / 256)))];
	check(words.join() === bitmap(data, 'WordBitmap').join());
	return { chunks, tick: current.external.tick, active: BigInt(current.external.liquidity) };
}

function boundaries(entries: Map<number, Row>, chunks: number[], spacing: number) {
	const result: { tick: number; net: bigint }[] = [];
	for (const chunk of chunks) {
		const ticks = list(entries.get(chunk)?.vec);
		check(ticks.length === 16);
		for (const [offset, entry] of ticks.entries()) {
			// Packed TickInfo: fee growth 0 and 1, gross u128, signed net i128.
			const fields = list(obj(entry).vec);
			const gross = unsigned(obj(fields[2]).u128, 128);
			const raw = obj(fields[3]).i128;
			check(fields.length === 4 && gross !== null && typeof raw === 'string' && /^-?\d{1,39}$/.test(raw));
			const net = BigInt(raw);
			check(net >= -(1n << 127n) && net < 1n << 127n && net >= -BigInt(gross) && net <= BigInt(gross));
			if (gross === '0') continue;
			const tick = (chunk * 16 + offset) * spacing;
			check(Math.abs(tick) <= 887272);
			result.push({ tick, net });
		}
	}
	return result;
}

export async function loadAquariusBands(pool: Pool, signal: AbortSignal, wide = false) {
	const { id, feeBps } = pool;
	check(pool.venue === 'aquarius' && pool.kind === 'Concentrated' &&
		feeBps !== null && [10, 30, 100].includes(feeBps));
	const spacing = feeBps * 2;
	const extent = Math.ceil(887272 / (spacing * 16 * 256));
	const keys = [instanceKey(id), key(id, 'WordBitmap', -1), key(id, 'WordBitmap', 0)];
	for (let i = -extent; i < extent; i++) keys.push(key(id, 'ChunkBitmap', i));

	// Discover only the keys. The second RPC supplies all displayed values,
	// including the instance and both levels of the bitmap, at a single close.
	const first = await read(keys, signal, true);
	const initial = inspect(pool, first.data, first.ledger);
	const limit = wide ? 200 - keys.length : 9;
	const center = Math.floor(initial.tick / (spacing * 16));
	const cursor = initial.chunks.filter((c) => c < center).length;
	const start = Math.max(0, Math.min(initial.chunks.length - limit, cursor - Math.floor(limit / 2)));
	const wanted = initial.chunks.slice(start, start + limit);
	const { data, ledger } = await read([...keys, ...wanted.map((i) => key(id, 'TickChunk', i))], signal);
	const { chunks, tick, active } = inspect(pool, data, ledger);
	const entries = values(data, 'TickChunk');
	// Walk outward from the current tick. Never span an unrequested, archived
	// or newly initialized chunk missing from this response.
	const pivot = Math.floor(tick / (spacing * 16));
	let left = chunks.filter((c) => c < pivot).length;
	let right = left;
	check(chunks[right] !== pivot || entries.has(pivot));
	while (left > 0 && entries.has(chunks[left - 1]!)) left--;
	while (right < chunks.length && entries.has(chunks[right]!)) right++;
	const partial = left > 0 || right < chunks.length;
	const ticks = boundaries(entries, chunks.slice(left, right), spacing);
	let liquidity = active;
	for (const point of ticks) if (point.tick <= tick) liquidity -= point.net;
	if (!left) check(liquidity === 0n);
	const bands = [];
	for (const [index, point] of ticks.entries()) {
		liquidity += point.net;
		check(liquidity >= 0n && liquidity < 1n << 128n);
		const upper = ticks[index + 1]?.tick;
		if (upper !== undefined)
			bands.push({ lower: point.tick, upper, liquidity, active: point.tick <= tick && tick < upper });
	}
	if (right === chunks.length) check(liquidity === 0n);
	return { ledger, tick, active, bands, partial };
}
