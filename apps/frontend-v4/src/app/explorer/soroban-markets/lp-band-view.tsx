import { useEffect, useState } from 'react';
import { loadBands } from './lp-bands';
import type { Pool } from './use-reserves';
import styles from './markets.module.css';

type Snapshot = Awaited<ReturnType<typeof loadBands>>;
export function LiquidityBands({ pool }: { pool: Pool }) {
	const [data, save] = useState<Snapshot>();
	const [failed, fail] = useState(false);
	const [wide, widen] = useState(false);
	const [revision, retry] = useState(0);
	useEffect(() => {
		const controller = new AbortController();
		const { signal } = controller;
		save(undefined);
		fail(false);
		loadBands(pool, signal, wide)
			.then((value) => {
				if (!signal.aborted) save(value);
			})
			.catch(() => {
				if (!signal.aborted) fail(true);
			});
		return () => controller.abort();
	}, [pool, wide, revision]);
	const max =
		data?.bands.reduce((m, b) => (m > b.liquidity ? m : b.liquidity), 0n) ?? 0n;
	return (
		<>
			<p>
				Liquidity available across nearby tick ranges. Each lower tick is
				inclusive and each upper tick is exclusive. Amounts are in pool
				liquidity units, not token balances.
			</p>
			<div className={styles.sources}>
				{data && (
					<>
						<span>Ledger {data.ledger.toLocaleString('en-US')}</span>
						<span>Tick {data.tick.toLocaleString('en-US')}</span>
						<strong>Active: {data.active.toLocaleString('en-US')}</strong>
					</>
				)}
				<button type="button" onClick={() => retry((n) => n + 1)}>
					{failed ? 'Retry' : 'Refresh'}
				</button>
				<button type="button" onClick={() => widen(!wide)}>
					{wide ? 'Nearby ticks' : 'Wider range'}
				</button>
			</div>
			{!data ? (
				failed ? (
					<p>Could not confirm a consistent set of ticks. Refresh to retry.</p>
				) : (
					<p role="status">Reading liquidity bands…</p>
				)
			) : (
				<>
					{data.partial && (
						<p>
							Showing only ranges confirmed from the current tick. Some
							boundaries are archived or outside the selected window.
						</p>
					)}
					{!data.bands.some((b) => b.active) && (
						<p>
							The selected range does not contain both boundaries of the active
							band.
						</p>
					)}
					<div className={styles.scroller}>
						{data.bands.map((b) => (
							<div className={styles.rank} key={b.lower}>
								<span>
									{b.lower.toLocaleString('en-US')} to{' '}
									{b.upper.toLocaleString('en-US')}
								</span>
								<strong>{b.liquidity.toLocaleString('en-US')}</strong>
								<span>{b.active ? 'Active at snapshot' : ''}</span>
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
