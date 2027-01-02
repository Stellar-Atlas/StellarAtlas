import { LiquidityBands } from './lp-band-view';
import { useEffect, useState } from 'react';
import {
	isClassicAccount,
	isContractAccount
} from '../../../domain/classic-account';
import { useMarketSnapshot } from './history-volume';
import { loadHolder, loadRanking, pageSize, type Ranking } from './holders';
import { amount, short } from './labels';
import type { Pool } from './use-reserves';
import styles from './markets.module.css';

function percent(raw: string, supply: string | null) {
	if (!supply || supply === '0' || BigInt(raw) > BigInt(supply)) return '—';
	if (raw === '0') return '0%';
	const value = Number((BigInt(raw) * 1000000n) / BigInt(supply)) / 10000;
	return value === 0
		? '<0.0001%'
		: value.toLocaleString('en-US', { maximumFractionDigits: 4 }) + '%';
}

export function Holders({ pool }: { pool: Pool; sequence: number }) {
	if (pool.kind === 'Concentrated') {
		if (pool.venue !== 'sushi' && pool.venue !== 'aquarius') return null;
		return <LiquidityBands key={pool.id} pool={pool} />;
	}
	return <ShareBalances key={pool.id} pool={pool} />;
}

function ShareBalances({ pool }: { pool: Pool }) {
	const [offset, page] = useState(0);
	const [query, search] = useState('');
	const { data, failed } = useMarketSnapshot<Ranking>(
		pool.id,
		(signal, previous) => loadRanking(pool, signal, previous)
	);
	const [request, select] = useState<{
		owner: string;
		pool: Pool;
		token: string | undefined;
	}>();
	const [live, setLive] = useState<Awaited<
		ReturnType<typeof loadHolder>
	> | null>();
	const owner = request?.owner;
	const id = query.trim();
	const start =
		data && offset >= data.count
			? Math.floor(Math.max(0, data.count - 1) / pageSize) * pageSize
			: offset;
	const rows = data?.rows.slice(start, start + pageSize);
	useEffect(() => {
		if (!request) return;
		const controller = new AbortController();
		const { signal } = controller;
		loadHolder(request.pool, signal, request.owner, request.token)
			.then((result) => {
				if (!signal.aborted) setLive(result);
			})
			.catch(() => {
				if (!signal.aborted) setLive(null);
			});
		return () => controller.abort();
	}, [request]);
	const retained =
		data?.complete && data.total
			? BigInt(data.total) - BigInt(data.listedSum)
			: 0n;
	const found =
		owner === pool.id && retained > 0n
			? { owner, raw: retained.toString() }
			: data?.rows.find((r) => r.owner === owner);
	const actual =
		live && (!data || (live.token === data.token && live.ledger >= data.ledger))
			? live
			: null;
	const checked =
		owner && actual?.raw != null ? { owner, raw: actual.raw } : null;
	const snapshot = checked ? actual : data;
	const visible = owner
		? checked
			? [checked]
			: found
				? [found]
				: []
		: (rows ?? []);

	return (
		<>
			{data && (
				<div className={styles.sources}>
					<strong>
						{data.count.toLocaleString('en-US')}{' '}
						{data.complete ? 'holders' : 'known holders'}
					</strong>
					<span>
						{data.complete
							? '100% of supply accounted for'
							: 'Partial coverage'}{' '}
						· Ledger {data.ledger.toLocaleString('en-US')}
					</span>
					<span>Indexed balances include archived holdings.</span>
					{retained > 0n && (
						<span>
							{percent(retained.toString(), data.total)} held by the pool
						</span>
					)}
					<a href={'/explorer/contracts/' + data.token} title={data.token}>
						Share token {short(data.token)}
					</a>
				</div>
			)}
			<form
				className={styles.lookup}
				onSubmit={(e) => {
					e.preventDefault();
					if (!isClassicAccount(id) && !isContractAccount(id)) return;
					setLive(undefined);
					select({ owner: id, pool, token: data?.token });
				}}
			>
				<input
					aria-label="Pool share owner"
					placeholder="Look up an account or contract"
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
							select(undefined);
							setLive(undefined);
							search('');
						}}
					>
						All holders
					</button>
				)}
			</form>
			{failed && (
				<p role="status">
					{data
						? 'Showing the last available balances.'
						: 'Holder list unavailable.'}
				</p>
			)}
			{!data && !failed && <p role="status">Loading holders…</p>}
			{owner && (
				<p role="status">
					{live === undefined
						? 'Checking the live balance…'
						: actual
							? (checked ? 'Live balance' : 'No active balance returned') +
								' · Ledger ' +
								actual.ledger.toLocaleString('en-US') +
								'.'
							: live
								? 'The index has changed since the check. Check shares again.'
								: 'Live lookup unavailable. Try again.'}
					{!checked && found && ' Showing the indexed balance.'}
					{actual && !checked && found && ' It may be archived.'}
					{!checked && !found && data && ' No holding found in this index.'}
				</p>
			)}
			{data && !visible.length && !owner && <p>No positive balances found.</p>}
			{snapshot && visible.length > 0 && (
				<div key={owner || start} className={styles.scroller}>
					{visible.map((r, i) => (
						<div key={r.owner} className={styles.rank}>
							<span>
								{!owner && data?.complete && start + i + 1 + '. '}
								<a
									title={r.owner}
									href={
										'/explorer/' +
										(r.owner.startsWith('G') ? 'accounts/' : 'contracts/') +
										encodeURIComponent(r.owner)
									}
								>
									{short(r.owner)}
								</a>
							</span>
							<strong>
								{amount({
									id: snapshot.token,
									asset: null,
									raw: r.raw,
									decimals: snapshot.decimals
								})}{' '}
								shares
							</strong>
							<span>{percent(r.raw, snapshot.total)}</span>
						</div>
					))}
				</div>
			)}
			{data && !owner && data.count > pageSize && (
				<nav className={styles.sources} aria-label="Holder ranking pages">
					<span>
						{start + 1}–{start + visible.length} of{' '}
						{data.count.toLocaleString('en-US')}
					</span>
					<button
						type="button"
						disabled={!start}
						onClick={() => page(start - pageSize)}
					>
						Previous
					</button>
					<button
						type="button"
						disabled={start + visible.length >= data.count}
						onClick={() => page(start + pageSize)}
					>
						Next
					</button>
				</nav>
			)}
		</>
	);
}
