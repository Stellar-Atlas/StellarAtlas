import { LiquidityBands } from './lp-band-view';
import { useEffect, useRef, useState } from 'react';
import {
	isClassicAccount,
	isContractAccount
} from '../../../domain/classic-account';
import { loadHolders, loadRanking, pageSize, type Ranking } from './holders';
import { amount, short } from './labels';
import type { Pool } from './use-reserves';
import styles from './markets.module.css';

type List = Awaited<ReturnType<typeof loadHolders>> | Ranking;

function percent(raw: string, supply: string | null) {
	if (!supply || supply === '0' || BigInt(raw) > BigInt(supply)) return '—';
	const value = Number((BigInt(raw) * 1000000n) / BigInt(supply)) / 10000;
	return value === 0
		? '<0.0001%'
		: value.toLocaleString('en-US', { maximumFractionDigits: 4 }) + '%';
}

export function Holders({ pool, sequence }: { pool: Pool; sequence: number }) {
	const valid =
		pool.kind !== 'Concentrated' &&
		['aquarius', 'phoenix', 'soroswap'].includes(pool.venue);
	const [{ offset, pin }, page] = useState<{
		offset: number;
		pin: number | null;
	}>({ offset: 0, pin: null });
	const [query, search] = useState('');
	const [owner, select] = useState('');
	const [data, save] = useState<List>();
	const [failed, fail] = useState(false);
	const [version, reload] = useState(0);
	const latest = useRef({ pool, sequence });
	useEffect(() => {
		latest.current = { pool, sequence };
	}, [pool, sequence]);
	useEffect(() => {
		if (!valid) return;
		const controller = new AbortController();
		const { signal } = controller;
		const at = latest.current;
		save(undefined);
		fail(false);
		const pending = owner
			? loadHolders(at.pool, signal, [owner])
			: loadRanking(at.pool, offset, pin, signal);
		pending
			.then((result) => {
				if (!signal.aborted) save(result);
			})
			.catch(() => {
				if (!signal.aborted) fail(true);
			});
		return () => controller.abort();
	}, [owner, valid, version, pool.id, offset, pin]);
	if (!valid)
		return pool.kind === 'Concentrated' && pool.venue === 'sushi' ? (
			<LiquidityBands key={pool.id} pool={pool} />
		) : (
			<p>Atlas does not yet index share balances for this pool.</p>
		);
	const id = query.trim();
	const ranking = data && 'count' in data ? data : null;
	function reset() {
		page({ offset: 0, pin: null });
		reload((n) => n + 1);
	}
	return (
		<>
			<p>
				{owner
					? 'Direct check of the latest available share balance.'
					: ranking?.complete
						? 'Live balances account for the entire share supply.'
						: ranking
							? 'Live balances for known addresses on this page, sorted by shares. Other holders may be missing.'
							: 'Ranked by shares held. Check any address against the latest ledger.'}
			</p>
			<form
				className={styles.lookup}
				onSubmit={(e) => {
					e.preventDefault();
					select(id);
					reset();
				}}
			>
				<input
					aria-label="Pool share owner"
					placeholder="Check a G… or C… address"
					value={query}
					onChange={(e) => search(e.target.value)}
				/>
				<button
					type="submit"
					disabled={!isClassicAccount(id) && !isContractAccount(id)}
				>
					Check shares
				</button>
				{owner && (
					<button
						type="button"
						onClick={() => {
							select('');
							search('');
							reset();
						}}
					>
						Show ranking
					</button>
				)}
			</form>
			{data ? (
				<>
					<div className={styles.sources}>
						Share token{' '}
						<a href={'/explorer/contracts/' + data.token}>
							{short(data.token)}
						</a>
						<span>
							{ranking
								? ranking.count.toLocaleString('en-US') + ' indexed addresses'
								: 'Live lookup'}{' '}
							· Balance snapshot at ledger {data.ledger.toLocaleString('en-US')}
						</span>
						{ranking && ranking.checked < ranking.pageCount && (
							<span>{ranking.pageCount - ranking.checked} entries unconfirmed at this ledger</span>
						)}
						{ranking?.sum &&
							data.total &&
							BigInt(ranking.sum) <= BigInt(data.total) &&
							data.total !== '0' && (
								<span>
									{percent(ranking.sum, data.total)} of supply confirmed on this page
								</span>
							)}
						<button type="button" onClick={reset}>
							Refresh
						</button>
					</div>
					{!data.rows.length && (
						<p>
							No positive balance confirmed. Missing or archived entries do not
							establish a zero balance.
						</p>
					)}
					<div
						key={data.ledger + ':' + offset + ':' + owner}
						className={styles.scroller}
					>
						{data.rows.map((r, i) => (
							<div key={r.owner} className={styles.rank}>
								<span>
									{ranking?.complete
										? (i + 1).toLocaleString('en-US') + '. '
										: ''}
									<a
										title={r.owner}
										href={
											'/explorer/' +
											(r.owner.startsWith('G') ? 'accounts/' : 'contracts/') +
											r.owner
										}
									>
										{short(r.owner)}
									</a>
								</span>
								<strong>
									{amount({
										id: data.token,
										asset: null,
										raw: r.raw,
										decimals: data.decimals
									})}{' '}
									shares
								</strong>
								<span>{percent(r.raw, data.total)}</span>
							</div>
						))}
					</div>
					{ranking && ranking.count > pageSize && (
						<nav className={styles.sources} aria-label="Holder ranking pages">
							<span>
								{(offset + 1).toLocaleString('en-US')}–
								{(offset + ranking.pageCount).toLocaleString('en-US')} of{' '}
								{ranking.count.toLocaleString('en-US')}
							</span>
							<button
								type="button"
								disabled={!offset}
								onClick={() =>
									page({ offset: offset - pageSize, pin: ranking.indexLedger })
								}
							>
								Previous
							</button>
							<button
								type="button"
								disabled={offset + pageSize >= ranking.count}
								onClick={() =>
									page({ offset: offset + pageSize, pin: ranking.indexLedger })
								}
							>
								Next
							</button>
						</nav>
					)}
				</>
			) : failed ? (
				<p>
					{pin
						? 'That ranking snapshot is no longer available.'
						: owner
							? 'Live balance unavailable.'
							: 'The ranking is unavailable. You can still check an address.'}{' '}
					<button type="button" onClick={reset}>
						{pin ? 'Latest ranking' : 'Retry'}
					</button>
				</p>
			) : (
				<p role="status">
					{owner ? 'Checking live share balance…' : 'Loading holder ranking…'}
				</p>
			)}
		</>
	);
}
