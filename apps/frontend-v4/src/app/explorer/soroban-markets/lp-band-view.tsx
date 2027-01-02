import { useState } from 'react';
import { useMarketSnapshot } from './history-volume';
import { loadBands } from './lp-bands';
import type { Pool } from './use-reserves';
import styles from './markets.module.css';

export function LiquidityBands({ pool }: { pool: Pool }) {
	const [wide, widen] = useState(false);
	const { data, failed } = useMarketSnapshot(pool.id + wide, (signal) =>
		loadBands(pool, signal, wide)
	);
	const max =
		data?.bands.reduce((m, b) => (m > b.liquidity ? m : b.liquidity), 0n) ?? 0n;
	return (
		<>
			<div className={styles.sources}>
				{data && (
					<>
						<span>Ledger {data.ledger.toLocaleString('en-US')}</span>
						<span>Tick {data.tick.toLocaleString('en-US')}</span>
						<strong>Active: {data.active.toLocaleString('en-US')}</strong>
					</>
				)}
				<button type="button" onClick={() => widen(!wide)}>
					{wide ? 'Nearby ticks' : 'Wider range'}
				</button>
			</div>
			{failed && (
				<p role="status">
					Liquidity bands unavailable.{data && ' Showing earlier results.'}
				</p>
			)}
			{!data && !failed && <p role="status">Reading liquidity bands…</p>}
			{data && (
				<>
					{data.partial && <p>Some ranges are unavailable.</p>}
					{!data.bands.some((b) => b.active) && (
						<p>The active band isn’t fully visible in this range.</p>
					)}
					<div className={styles.scroller}>
						{data.bands.map((b) => (
							<div className={styles.rank} key={b.lower}>
								<span>
									{b.lower.toLocaleString('en-US')} to{' '}
									{b.upper.toLocaleString('en-US')}
								</span>
								<strong>{b.liquidity.toLocaleString('en-US')}</strong>
								<span>{b.active ? 'Active' : ''}</span>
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
	);
}
