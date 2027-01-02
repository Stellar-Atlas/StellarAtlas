'use client';

import { useMemo, useState } from 'react';
import { funded, poolName, symbol, venues } from './labels';
import { PoolRow } from './pool-row';
import { MarketStat } from './market-stat';
import { Protocols } from './protocols';
import {
	useMarketNames,
	useIssuerLogos,
	type MarketPool
} from './market-metadata';
import { type Pool, useReserves } from './use-reserves';
import { estimatePrices, units, usd, type Mark } from './prices';
import { snapshotLedger, useSnapshots } from './snapshots';
import styles from './markets.module.css';

const pageSize = 20;
const nameOrder = new Intl.Collator('en', {
	numeric: true,
	sensitivity: 'base'
});

function rank(pool: Pool): number {
	if (!funded(pool) || pool.paused) return 3;
	if (pool.tokens.some((t) => t.asset === 'native')) {
		return pool.tokens.some((t) => t.asset?.startsWith('USDC:')) ? -1 : 0;
	}
	if (pool.tokens.some((t) => t.asset?.startsWith('USDC:'))) return 1;
	return 2;
}

function poolUsd(pool: Pool, prices: Map<string, Mark>): number | null {
	let sum = 0;
	for (const token of pool.tokens) {
		const mark = prices.get(token.id);
		const qty = units(token);
		if (qty === null || !mark) return null;
		sum += qty * mark.price;
	}
	return Number.isFinite(sum) ? sum : null;
}

function match(pool: MarketPool, terms: string[], exactPair: boolean): boolean {
	if (exactPair) {
		const symbols = pool.tokens.map((t) => symbol(t).toLowerCase());
		return terms.every((term) => {
			const index = symbols.indexOf(term);
			if (index === -1) return false;
			symbols.splice(index, 1);
			return true;
		});
	}
	const text = [
		pool.id,
		pool.venue,
		pool.kind,
		poolName(pool),
		...pool.tokens.flatMap((t) => [t.id, t.asset, t.name])
	]
		.join(' ')
		.toLowerCase();
	return terms.every((term) => text.includes(term));
}

export function MarketBrowser(): React.JSX.Element {
	const { pools: live, sequence, status, retry } = useReserves();
	const {
		pools: rows,
		aquarius,
		sushi,
		soroswap,
		refresh
	} = useSnapshots(live);
	const pools = useMarketNames(
		rows,
		aquarius.pools,
		soroswap.pools,
		sushi.pools
	);
	const prices = useMemo(() => estimatePrices(pools), [pools]);
	const values = useMemo(
		() => new Map(pools.map((p) => [p.id, poolUsd(p, prices)])),
		[pools, prices]
	);
	const [sort, setSort] = useState('featured');
	const busy = aquarius.busy || sushi.busy || soroswap.busy;
	const tokens = new Set(pools.flatMap((p) => p.tokens.map((t) => t.id)));
	const shallow = [...prices.values()].filter((p) => p.depth < 100).length;
	const priced = pools.filter((p) => values.get(p.id) != null);
	const protocols = new Set(pools.map((p) => p.venue));
	const streamedIds = new Set(live.map((p) => p.id));
	function sourceLabel(snapshot: Pool[]) {
		if (!snapshot.length) return 'No pools';
		const remaining = snapshot.filter((p) => !streamedIds.has(p.id)).length;
		if (!remaining) return status === 'live' ? 'All streamed' : 'Reconnecting';
		return remaining + ' snapshot only';
	}
	const latest = Math.max(
		sequence ?? 0,
		...pools.map((p) => snapshotLedger(p) ?? 0)
	);
	const [search, setSearch] = useState('');
	const [venue, setVenue] = useState('');
	const [filter, setFilter] = useState('');
	const [limit, setLimit] = useState(pageSize);
	const loading = sequence === null && !pools.length;
	const filtered = !!(venue || filter || search);
	const matches = useMemo(() => {
		const terms = search
			.trim()
			.toLowerCase()
			.split(/[\s/]+/)
			.filter(Boolean);
		const exactPair = search.includes('/') && terms.length > 1;
		return pools
			.filter(
				(pool) =>
					(!venue || venue === pool.venue) &&
					(!filter ||
						(filter === 'priced'
							? values.get(pool.id) != null
							: filter === 'unpriced'
								? values.get(pool.id) == null
								: filter === 'changed'
									? pool.changedAt !== null
									: filter === pool.kind)) &&
					match(pool, terms, exactPair)
			)
			.sort(
				(a, b) =>
					(sort === 'value'
						? (values.get(b.id) ?? -1) - (values.get(a.id) ?? -1)
						: sort === 'fee'
							? (a.feeBps ?? Infinity) - (b.feeBps ?? Infinity)
							: sort === 'name'
								? 0
								: rank(a) - rank(b) ||
									(values.get(b.id) ?? -1) - (values.get(a.id) ?? -1)) ||
					nameOrder.compare(poolName(a), poolName(b)) ||
					a.venue.localeCompare(b.venue) ||
					(a.feeBps ?? 0) - (b.feeBps ?? 0) ||
					a.id.localeCompare(b.id)
			);
	}, [pools, venue, search, filter, sort, values]);
	const visible = useIssuerLogos(matches.slice(0, limit));

	function clear(): void {
		setSearch('');
		setVenue('');
		setFilter('');
		setLimit(pageSize);
	}

	return (
		<section className={styles.browser} aria-label="Soroban liquidity pools">
			<div className={styles.head}>
				<h2>
					Pools{' '}
					{!loading && (
						<span>
							{matches.length.toLocaleString('en-US')}
							{filtered && ' of ' + pools.length}
						</span>
					)}
				</h2>
				<div className={styles.feed}>
					<span role="status" data-live={status === 'live'}>
						{status === 'live'
							? 'Reserve stream live'
							: status === 'connecting'
								? 'Connecting…'
								: 'Reconnecting…'}
					</span>
					{sequence !== null && (
						<span>
							{status === 'live' ? 'Ledger ' : 'Last seen at ledger '}
							{sequence.toLocaleString('en-US')}
						</span>
					)}
				</div>
			</div>
			{status === 'reconnecting' && (
				<div className={styles.warning}>
					{loading
						? 'Waiting for a fresh snapshot.'
						: 'Updates interrupted. These balances may be out of date.'}
					<button type="button" onClick={retry}>
						Retry now
					</button>
				</div>
			)}
			{!loading && (
				<>
					<div className={styles.stats}>
						<MarketStat title="Protocols" help="Protocols represented in this catalogue. Streamed pools receive reserve updates over a live connection. Other pools use on-demand snapshots. Select Refresh snapshots to update them.">
							<strong>{protocols.size}</strong>
							<small>{live.length} streamed pools</small>
						</MarketStat>
						<MarketStat title="Assets priced" help="Distinct token contracts with a USD estimate, out of all tokens. An asset is thin when the weakest step on its best pricing route to USDC has less than $100 of estimated depth. This is not a guaranteed swap quote.">
							<strong>
								{prices.size} / {tokens.size}
							</strong>
							<small>{shallow} assets with thin pricing</small>
						</MarketStat>
						<MarketStat title="Priced pools" help="Pools with a USD estimate for every token, out of all pools. Pools missing a price are excluded rather than valued at zero.">
							<strong>
								{priced.length} / {pools.length}
							</strong>
							<small>Every leg priced</small>
						</MarketStat>
						<MarketStat title="XLM · USD estimate" help="The estimated price of one XLM using Circle USDC as a $1 reference. Atlas chooses the route with the greatest depth at its weakest step. This estimate excludes fees and price impact.">
							<strong>
								{usd(
									prices.get(
										'CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA'
									)?.price ?? null
								)}
							</strong>
							<small>Circle USDC reference</small>
						</MarketStat>
					</div>
					<div className={styles.sources}>
						<strong>Reserve sources</strong>
						{(
							[
								['Aquarius', aquarius],
								['Sushi V3', sushi],
								['Soroswap', soroswap]
							] as const
						).map(([name, source]) => (
							<span key={name}>
								{name} ·{' '}
								{source.busy
									? 'Updating…'
									: source.failed
										? source.pools.length
											? 'Previous snapshot'
											: 'Unavailable'
										: sourceLabel(source.pools)}
							</span>
						))}
						<button type="button" disabled={busy} onClick={refresh}>
							<svg
								width="15"
								height="15"
								viewBox="0 0 24 24"
								fill="none"
								stroke="currentColor"
								strokeWidth="1.8"
								aria-hidden="true"
							>
								<path d="M21 5v6h-6M3 19v-6h6M20 10a8.5 8.5 0 0 0-15-3M4 14a8.5 8.5 0 0 0 15 3" />
							</svg>
							Refresh snapshots
						</button>
					</div>
				</>
			)}
			<div className={styles.controls}>
				<Protocols
					pools={pools}
					value={venue}
					onChange={(v) => {
						setVenue(v);
						setLimit(pageSize);
					}}
				/>
				<div className={styles.tools}>
					<label className={styles.search}>
						<svg
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							strokeWidth="2"
							width="19"
							height="19"
							aria-hidden="true"
						>
							<circle cx="10" cy="10" r="7" />
							<path d="M15 15l6 6" />
						</svg>
						<input
							aria-label="Search by pair, token, issuer or contract"
							type="search"
							placeholder="Pair, token, issuer or contract"
							value={search}
							onChange={(e) => {
								setSearch(e.target.value);
								setLimit(pageSize);
							}}
						/>
					</label>
					<select
						className={styles.selectProtocol}
						aria-label="Protocol"
						value={venue}
						onChange={(e) => {
							setVenue(e.target.value);
							setLimit(pageSize);
						}}
					>
						<option value="">All protocols</option>
						{Object.entries(venues).map(([id, name]) => (
							<option key={id} value={id}>
								{name}
							</option>
						))}
					</select>
					<select
						aria-label="Pool filter"
						value={filter}
						onChange={(e) => {
							setFilter(e.target.value);
							setLimit(pageSize);
						}}
					>
						<option value="">All pools</option>
						<option value="changed">Changed this session</option>
						<option value="priced">Priced pools</option>
						<option value="unpriced">Missing prices</option>
						<option>Concentrated</option>
						<option>Stable</option>
						<option>Weighted</option>
						<option>Constant product</option>
					</select>
					<select
						aria-label="Sort pools"
						value={sort}
						onChange={(e) => {
							setSort(e.target.value);
							setLimit(pageSize);
						}}
					>
						<option value="featured">Featured pairs</option>
						<option value="value">Highest value</option>
						<option value="fee">Lowest fixed fee</option>
						<option value="name">Pair A–Z</option>
					</select>
				</div>
				<div className={styles.hints}>
					<span>Try a pair</span>
					{['XLM / USDC', 'AQUA / XLM', 'BLND / USDC'].map((pair) => (
						<button
							type="button"
							key={pair}
							onClick={() => {
								clear();
								setSearch(pair);
							}}
						>
							{pair}
						</button>
					))}
					{filtered && (
						<button type="button" onClick={clear}>
							Clear filters
						</button>
					)}
				</div>
			</div>
			{loading ? (
				<p className={styles.empty} aria-busy="true">
					Loading reserves from the Stellar network…
				</p>
			) : !matches.length ? (
				<div className={styles.empty}>
					<p>
						{!pools.length
							? 'No decoded pools in this snapshot.'
							: filter === 'changed'
								? 'No matching reserve changes since the last connection.'
								: 'No pools match these filters.'}
					</p>
					{filtered && (
						<button type="button" onClick={clear}>
							Show all pools
						</button>
					)}
				</div>
			) : (
				<>
					<div className={styles.list}>
						<div
							className={styles.grid + ' ' + styles.columns}
							aria-hidden="true"
						>
							<span>Market</span>
							<span>Protocol</span>
							<span>Fee</span>
							<span>USD / token</span>
							<span>Balances</span>
						</div>
						{visible.map((pool) => (
							<PoolRow
								key={pool.id}
								pool={pool}
								prices={prices}
								value={values.get(pool.id) ?? null}
								sequence={latest}
								current={status === 'live' && pool.changedAt === sequence}
							/>
						))}
					</div>
					{matches.length > limit && (
						<button
							type="button"
							className={styles.more}
							onClick={() => setLimit(limit + pageSize)}
						>
							Show {Math.min(pageSize, matches.length - limit)} more pools
						</button>
					)}
				</>
			)}
			<details className={styles.note}>
				<summary>How prices and updates work</summary>
				<p>
					USD estimates use Circle USDC as $1 and the deepest available route of
					up to four pools. Thin means under $100 of estimated backing at the
					weakest step. A dash means no route or unknown precision. Stable pool
					ratios are excluded. These are not trade quotes.
				</p>
				<p>
					Streamed balances update at ledger close. Use Refresh snapshots for
					pools marked Snapshot. Names and logos do not verify a token. Check
					the issuer and contract in the expanded row.
				</p>
			</details>
		</section>
	);
}
