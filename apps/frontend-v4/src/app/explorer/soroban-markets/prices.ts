import type { Pool } from './use-reserves';

type Token = Pool['tokens'][number];
export type Mark = { price: number; depth: number; path: string[] };

// Circle's Stellar mainnet USDC asset contract. Other issuers can use the same code.
const usdc = 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75';
const maxHops = 4;

// Convert only for approximate marks. Exact balances remain integer strings.
export function units({ raw, decimals }: Token): number | null {
	if (
		decimals === null ||
		!Number.isInteger(decimals) ||
		decimals < 0 ||
		!/^\d+$/.test(raw)
	)
		return null;
	const value = Number(raw + 'e-' + decimals);
	return Number.isFinite(value) ? value : null;
}

const dollars = new Intl.NumberFormat('en-US', {
	style: 'currency',
	currency: 'USD'
});
const small = new Intl.NumberFormat('en-US', {
	style: 'currency',
	currency: 'USD',
	maximumSignificantDigits: 4
});

export function usd(value: number | null): string {
	if (value === null || !Number.isFinite(value) || value < 0) return '—';
	if (value > 0 && value < 1e-8) return '<$0.00000001';
	return (value > 0 && value < 1 ? small : dollars).format(value);
}

type Edge = { to: string; ratio: number; liquidity: number };

function stronger(candidate: Mark, other: Mark | undefined): boolean {
	return (
		!other ||
		candidate.depth > other.depth ||
		(candidate.depth === other.depth &&
			candidate.path.length < other.path.length)
	);
}

/** Indicative pre-fee marks, not executable quotes. Depth is the smaller
 * reserve value in USDC at the weakest step of the route, not total TVL. */
export function estimatePrices(pools: readonly Pool[]): Map<string, Mark> {
	const edges = new Map<string, Edge[]>();
	const marks = new Map<string, Mark>();
	if (!pools.some((p) => p.tokens.some((t) => t.id === usdc))) return marks;

	// For X^a Y^b = k, one Y is worth (X / Y) * (b / a) units of X.
	// Stable pools require their actual invariant, never a reserve ratio.
	function link(
		from: string,
		to: string,
		x: number,
		y: number,
		weight: number
	) {
		const outgoing = edges.get(from) ?? [];
		outgoing.push({
			to,
			ratio: (x / y) * weight,
			liquidity: x * Math.min(1, weight)
		});
		edges.set(from, outgoing);
	}
	for (const pool of pools.toSorted((a, b) => a.id.localeCompare(b.id))) {
		if (pool.paused || pool.kind === 'Stable' || pool.tokens.length !== 2)
			continue;
		const [a, b] = pool.tokens;
		if (!a || !b || a.id === b.id) continue;
		const x = units(a),
			y = units(b);
		if (!x || !y) continue;
		if (pool.kind === 'Concentrated') {
			if (
				!pool.external ||
				pool.external.liquidity === '0' ||
				a.decimals === null ||
				b.decimals === null
			)
				continue;
			// Q96 quotes token1 raw units per raw token0. Do not divide token balances:
			// those also include out-of-range positions. Cap the depth proxy by balances.
			const root = Number(pool.external.sqrtPrice) / 2 ** 96;
			const active = Number(pool.external.liquidity);
			if (!(root > 0 && active > 0)) continue;
			const vx = active / root / 10 ** a.decimals;
			const vy = (active * root) / 10 ** b.decimals;
			const fraction = Math.min(1, x / vx, y / vy);
			link(a.id, b.id, vx * fraction, vy * fraction, 1);
			link(b.id, a.id, vy * fraction, vx * fraction, 1);
			continue;
		}
		let weight = 1;
		if (pool.kind === 'Weighted') {
			const wa = Number(pool.weights?.[0]),
				wb = Number(pool.weights?.[1]);
			if (!(wa > 0 && wb > 0 && Math.abs(wa + wb - 100) < 1e-9)) continue;
			weight = wb / wa;
		}
		link(a.id, b.id, x, y, weight);
		link(b.id, a.id, y, x, 1 / weight);
	}

	// Lock in the deepest known bridge before using its price elsewhere.
	// Descendants can never gain depth or reprice an ancestor through a loop.
	const pending = new Map<string, Mark>();
	pending.set(usdc, { price: 1, depth: Infinity, path: [usdc] });
	while (pending.size) {
		let best: Mark | undefined;
		let id = '';
		for (const [key, mark] of pending) {
			if (stronger(mark, best)) {
				id = key;
				best = mark;
			}
		}
		if (!best) break;
		pending.delete(id);
		marks.set(id, best);
		if (best.path.length > maxHops) continue;
		for (const { to, ratio, liquidity } of edges.get(id) ?? []) {
			if (marks.has(to)) continue;
			const price = best.price * ratio;
			const depth = Math.min(best.depth, best.price * liquidity);
			if (
				!Number.isFinite(price) ||
				price <= 0 ||
				!Number.isFinite(depth) ||
				depth <= 0
			)
				continue;
			const next = { price, depth, path: [to, ...best.path] };
			if (stronger(next, pending.get(to))) pending.set(to, next);
		}
	}
	return marks;
}
