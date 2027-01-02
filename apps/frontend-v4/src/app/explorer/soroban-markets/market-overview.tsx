import { useMarketSnapshot } from './history-volume';
import { MarketStat } from './market-stat';
import { usd } from './prices';
import styles from './markets.module.css';

function count(n: unknown): number {
	if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0)
		throw new Error('Invalid market summary');
	return n;
}

async function summary(signal: AbortSignal) {
	const response = await fetch(
		'https://api.stellaratlas.io/v1/markets/summary',
		{ signal }
	);
	if (!response.ok) throw new Error('Market summary unavailable');
	const data = (await response.json()) as Record<string, unknown>;
	const swaps = count(data.swaps),
		identified = count(data.identified),
		traders = count(data.traders);
	const asOf = count(data.asOf);
	if (
		typeof data.partial !== 'boolean' ||
		traders > identified ||
		identified > swaps ||
		!asOf ||
		asOf > 8640000000000
	)
		throw new Error('Invalid market interval');
	return {
		holders: count(data.holders),
		holdersLedger: count(data.holdersLedger),
		swaps,
		traders,
		identified,
		activePools: count(data.activePools),
		partial: data.partial,
		asOf: new Date(asOf * 1000)
	};
}
const dollars = new Intl.NumberFormat('en-US', {
	style: 'currency',
	currency: 'USD',
	notation: 'compact',
	maximumSignificantDigits: 4
});
const number = (n?: number) => n?.toLocaleString('en-US') ?? '—';

export function MarketOverview({
	total,
	xlm
}: {
	total: number | null;
	xlm: number | null;
}) {
	const { data, failed } = useMarketSnapshot<
		Awaited<ReturnType<typeof summary>>
	>('overview', summary);
	const until = data?.asOf.toLocaleString('en-US', {
		month: 'short',
		day: 'numeric',
		hour: 'numeric',
		minute: '2-digit',
		timeZoneName: 'short'
	});
	const coverage = !data
		? failed
			? 'Unavailable'
			: 'Loading…'
		: (failed ? 'Last update · ' : data.partial ? 'Partial · ' : 'Through ') +
			until;
	return (
		<div className={styles.stats}>
			<MarketStat
				title="Total liquidity"
				help="Estimated USD value of reserves across all listed pools, including out-of-range balances. Excludes pools with missing prices or routes below $100 in depth. This is not the amount available for a single swap."
			>
				<strong title={usd(total)}>
					{total === null ? '—' : dollars.format(total)}
				</strong>
				<small>USD estimate · XLM {usd(xlm)}</small>
			</MarketStat>
			<MarketStat
				title="LP holders"
				help="Distinct accounts and contracts with positive indexed pool shares. Each address is counted once across pools. Includes archived shares; excludes pool addresses and concentrated positions. This counts addresses, not people."
			>
				<strong>{number(data?.holders)}</strong>
				<small>
					{data ? 'Addresses · Ledger ' + number(data.holdersLedger) : coverage}
				</small>
			</MarketStat>
			<MarketStat
				title="Swaps · 24h"
				help="Successful swap events decoded in the 24 hours ending at the last indexed ledger. A trade through several pools can include several swaps."
			>
				<strong>{number(data?.swaps)}</strong>
				<small>{coverage}</small>
			</MarketStat>
			<MarketStat
				title="Traders · 24h"
				help={
					'Distinct trading addresses identified in the same 24-hour window. Contracts can represent multiple users.' +
					(data
						? ' Excludes ' +
							number(data.swaps - data.identified) +
							' swaps without an identified address.'
						: '')
				}
			>
				<strong>{number(data?.traders)}</strong>
				<small>
					{data
						? (data.partial ? 'Partial · ' : '') +
							number(data.activePools) +
							' active pools'
						: coverage}
				</small>
			</MarketStat>
		</div>
	);
}
