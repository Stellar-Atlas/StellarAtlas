import { units } from './prices';
import type { Pool } from './use-reserves';

/** Marginal token1 per token0 in display units, before fees or price impact. */
export function poolRate(pool: Pool): number | null {
	// Stable pools do not expose their invariant parameters on Pool.
	if (pool.paused || pool.kind === 'Stable' || pool.tokens.length !== 2)
		return null;
	const [a, b] = pool.tokens;
	if (!a || !b || a.id === b.id || a.decimals === null || b.decimals === null)
		return null;
	const x = units(a);
	const y = units(b);
	if (!x || !y) return null;

	let rate: number;
	switch (pool.kind) {
		case 'Constant product':
			rate = y / x;
			break;
		case 'Weighted': {
			if (pool.weights?.length !== 2) return null;
			const wa = Number(pool.weights[0]);
			const wb = Number(pool.weights[1]);
			if (!(wa > 0 && wb > 0 && Math.abs(wa + wb - 100) < 1e-9))
				return null;
			// Differentiate x^wa * y^wb = k in the token0 -> token1 direction.
			rate = (y / x) * (wa / wb);
			break;
		}
		case 'Concentrated': {
			const state = pool.external;
			if (!state || !(Number(state.liquidity) > 0)) return null;
			// Q96 encodes the square root of the raw ratio, not reserve depth.
			const root = Number(state.sqrtPrice) / 2 ** 96;
			if (!(root > 0)) return null;
			rate = root ** 2 * 10 ** (a.decimals - b.decimals);
			break;
		}
		default:
			return null;
	}
	return Number.isFinite(rate) && rate > 0 ? rate : null;
}
