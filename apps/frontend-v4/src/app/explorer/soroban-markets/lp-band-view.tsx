import { useState } from 'react';
import { loadAquariusBands } from './aquarius-bands';
import { useMarketSnapshot } from './history-volume';
import { symbol } from './labels';
import { loadBands } from './lp-bands';
import type { Pool } from './use-reserves';
import styles from './markets.module.css';

// A tick gives the ratio of raw token1 to token0 units. Only the displayed
// price is approximate; liquidity is always the original integer.
function price(tick: number, scale: number) {
	return Number((1.0001 ** tick * scale).toPrecision(7));
}

export function LiquidityBands({ pool }: { pool: Pool }) {
	const [wide, widen] = useState(false);
	const load = pool.venue === 'aquarius' ? loadAquariusBands : loadBands;
	const { data, failed } = useMarketSnapshot(
		pool.id + wide,
		async (signal) => ({
			...(await load(pool, signal, wide)),
			wide
		})
	);
	const [base, quote] = pool.tokens;
	const scale =
		base?.decimals != null && quote?.decimals != null
			? 10 ** (base.decimals - quote.decimals)
			: null;
	const max =
		data?.bands.reduce((m, b) => (m > b.liquidity ? m : b.liquidity), 0n) ?? 0n;
	const complete = pool.venue === 'aquarius' && data?.partial === false;
	return (
		<>
			<div className={styles.sources}>
				{data && (
					<>
						<span>Ledger {data.ledger.toLocaleString('en-US')}</span>
						<span>Tick {data.tick.toLocaleString('en-US')}</span>
						<strong style={{ overflowWrap: 'anywhere' }}>
							Active: {data.active.toLocaleString('en-US')}
						</strong>
					</>
				)}
				{(!complete || wide) && (
					<button type="button" onClick={() => widen(!wide)}>
						{wide ? 'Nearby ticks' : 'Wider range'}
					</button>
				)}
			</div>
			{failed && (
				<p role="status">
					Liquidity bands unavailable.{data && ' Showing earlier results.'}
				</p>
			)}
			{data?.wide !== wide && !failed && (
				<p role="status">Reading liquidity bands…</p>
			)}
			{data && (
				<>
					{data.partial && (
						<p>Partial range. Gaps don’t mean zero liquidity.</p>
					)}
					{!data.bands.some((b) => b.active) &&
						(complete ? (
							<p>No liquidity band covers the current tick.</p>
						) : (
							<p>
								The active band isn’t fully visible in this range.
								{!data.wide && ' Try a wider range.'}
							</p>
						))}
					{data.bands.length > 0 && (
						<>
							<p style={{ overflowWrap: 'anywhere' }}>
								Liquidity units by tick range.
								{scale &&
									base &&
									quote &&
									' Approximate prices in ' +
										symbol(quote) +
										' per ' +
										symbol(base) +
										'.'}
							</p>
							<div
								className={styles.scroller}
								role="list"
								aria-label="Liquidity by tick range"
							>
								{data.bands.map((b) => (
									<div
										className={styles.rank}
										role="listitem"
										key={b.lower}
										aria-current={b.active || undefined}
									>
										<span>
											{b.lower.toLocaleString('en-US')} to{' '}
											{b.upper.toLocaleString('en-US')}
											{scale && (
												<small
													style={{ display: 'block', color: 'var(--muted)' }}
												>
													≈ {price(b.lower, scale)} – {price(b.upper, scale)}
												</small>
											)}
										</span>
										<strong>{b.liquidity.toLocaleString('en-US')}</strong>
										{b.active && (
											<span style={{ color: 'var(--accent)' }}>Active</span>
										)}
										<i
											aria-hidden="true"
											style={{
												width: max
													? Number((b.liquidity * 10000n) / max) / 100 + '%'
													: '0%',
												opacity: b.active ? 1 : 0.45
											}}
										/>
									</div>
								))}
							</div>
						</>
					)}
				</>
			)}
		</>
	);
}
