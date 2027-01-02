'use client';

import { useMemo, useState } from 'react';
import { funded, poolName, PoolRow, symbol, venues } from './pool-row';
import { type Pool, useReserves } from './use-reserves';
import styles from './markets.module.css';

const pageSize = 20;
const nameOrder = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

function rank(pool: Pool): number {
	if (!funded(pool) || pool.paused) return 3;
	if (pool.tokens.some(t => t.asset === 'native')) {
		return pool.tokens.some(t => t.asset?.startsWith('USDC:')) ? -1 : 0;
	}
	if (pool.tokens.some(t => t.asset?.startsWith('USDC:'))) return 1;
	return 2;
}

function match(pool: Pool, terms: string[], exactPair: boolean): boolean {
	if (exactPair) {
		const symbols = pool.tokens.map(t => symbol(t).toLowerCase());
		return terms.every(term => {
			const index = symbols.indexOf(term);
			if (index === -1) return false;
			symbols.splice(index, 1);
			return true;
		});
	}
	const text = [pool.id, pool.venue, pool.kind, poolName(pool),
		...pool.tokens.flatMap(t => [t.id, t.asset])].join(' ').toLowerCase();
	return terms.every(term => text.includes(term));
}

export function MarketBrowser(): React.JSX.Element {
	const { pools, sequence, status, retry } = useReserves();
	const [search, setSearch] = useState('');
	const [venue, setVenue] = useState('');
	const [filter, setFilter] = useState('');
	const [limit, setLimit] = useState(pageSize);
	const loading = sequence === null;
	const filtered = !!(venue || filter || search);
	const matches = useMemo(() => {
		const terms = search.trim().toLowerCase().split(/[\s/]+/).filter(Boolean);
		const exactPair = search.includes('/') && terms.length > 1;
		return pools.filter(pool => (!venue || venue === pool.venue) &&
			(!filter || (filter === 'changed' ? pool.changedAt !== null : filter === pool.kind)) &&
			match(pool, terms, exactPair)).sort((a, b) => rank(a) - rank(b) ||
				nameOrder.compare(poolName(a), poolName(b)) || a.venue.localeCompare(b.venue) ||
				(a.feeBps ?? 0) - (b.feeBps ?? 0) || a.id.localeCompare(b.id));
	}, [pools, venue, search, filter]);

	function clear(): void {
		setSearch('');
		setVenue('');
		setFilter('');
		setLimit(pageSize);
	}

	return (
		<section className={styles.browser} aria-label="Soroban liquidity pools">
			<div className={styles.head}>
				<h2>Pool reserves {!loading && <span>{matches.length.toLocaleString('en-US')}{filtered && ' of ' + pools.length}</span>}</h2>
				<div className={styles.feed}>
					<span role="status" data-live={status === 'live'}>{status === 'live' ? 'Live' :
						status === 'connecting' ? 'Connecting…' : 'Reconnecting…'}</span>
					{sequence !== null && <span>{status === 'live' ? 'Ledger ' : 'Last seen at ledger '}{sequence.toLocaleString('en-US')}</span>}
				</div>
			</div>
			{status === 'reconnecting' && <div className={styles.warning}>
				{loading ? 'Waiting for a fresh snapshot.' : 'Updates interrupted. These balances may be out of date.'}
				<button type="button" onClick={retry}>Retry now</button>
			</div>}
			<div className={styles.tools}>
				<label className={styles.search}>
					<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="19" height="19" aria-hidden="true">
						<circle cx="10" cy="10" r="7" /><path d="M15 15l6 6" />
					</svg>
					<input aria-label="Search by pair, token, issuer or contract" type="search" placeholder="Pair, token, issuer or contract"
						value={search} onChange={e => { setSearch(e.target.value); setLimit(pageSize); }} />
				</label>
				<select aria-label="Protocol" value={venue} onChange={e => { setVenue(e.target.value); setLimit(pageSize); }}>
					<option value="">All protocols</option>
					{Object.entries(venues).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
				</select>
				<select aria-label="Pool filter" value={filter} onChange={e => { setFilter(e.target.value); setLimit(pageSize); }}>
					<option value="">All pools</option>
					<option value="changed">Changed this session</option>
					<option>Stable</option>
					<option>Weighted</option>
					<option>Constant product</option>
				</select>
			</div>
			<div className={styles.hints}>
				<span>Try a pair</span>
				{['XLM / USDC', 'AQUA / XLM', 'BLND / USDC'].map(pair =>
					<button type="button" key={pair} onClick={() => { clear(); setSearch(pair); }}>{pair}</button>)}
				{filtered && <button type="button" onClick={clear}>Clear filters</button>}
			</div>
			{loading ? <p className={styles.empty} aria-busy="true">Loading reserves from the Stellar network…</p> :
				!matches.length ? <div className={styles.empty}>
					<p>{!pools.length ? 'No decoded pools in this snapshot.' : filter === 'changed'
						? 'No matching reserve changes since the last connection.' : 'No pools match these filters.'}</p>
					{filtered && <button type="button" onClick={clear}>Show all pools</button>}
				</div> : <>
					<div className={styles.list}>
						<div className={styles.grid + ' ' + styles.columns} aria-hidden="true">
							<span>Market</span><span>Protocol</span><span>Fee</span><span>Reserves</span>
						</div>
						{matches.slice(0, limit).map(pool =>
							<PoolRow key={pool.id} pool={pool} current={status === 'live' && pool.changedAt === sequence} />)}
					</div>
					{matches.length > limit && <button type="button" className={styles.more}
						onClick={() => setLimit(limit + pageSize)}>Show {Math.min(pageSize, matches.length - limit)} more pools</button>}
				</>}
			<p className={styles.note}>Only pools with decoded reserves are shown. Amounts are in each token’s own units, not dollar values.
				{' '}Different issuers can use the same symbol. Open a row to check the issuer and token address.</p>
		</section>
	);
}
