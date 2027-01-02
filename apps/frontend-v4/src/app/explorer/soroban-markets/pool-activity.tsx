import { useEffect, useRef, useState } from 'react';
import { loadActivity, loadLiquidity, type PoolEvent } from './activity';
import { amount, short, symbol } from './labels';
import { Holders } from './pool-holders';
import { type Mark, units, usd } from './prices';
import {
	HistoryVolume,
	RecentVolume,
	periods,
	type Period
} from './history-volume';
import type { Pool } from './use-reserves';
import styles from './markets.module.css';

type Props = { pool: Pool; sequence: number; prices: Map<string, Mark> };
const tabs = ['Transactions', 'Liquidity', 'Top volume', 'LP holders'] as const;
type Tab = (typeof tabs)[number];
type EventList = { events: PoolEvent[]; pool: Pool; prices: Map<string, Mark> };

function address(id: string) {
	return (
		<a
			href={
				'/explorer/' + (id.startsWith('G') ? 'accounts/' : 'contracts/') + id
			}
			title={id}
		>
			{short(id)}
		</a>
	);
}

function tokens(pool: Pool, event: PoolEvent) {
	return event.amounts.flatMap(({ token, raw }) => {
		const meta = pool.tokens.find((t) => t.id === token);
		return meta ? [{ ...meta, raw }] : [];
	});
}

function label(event: PoolEvent) {
	const text = event.label.replace(/_/g, ' ').trim();
	if (text === 'claim reward') return 'Claim rewards';
	if (text === 'pool state' || text === 'update reserves')
		return 'Reserve update';
	return text.charAt(0).toUpperCase() + text.slice(1);
}

function ActivityRows({ pool, events }: Pick<EventList, 'pool' | 'events'>) {
	const transactions = Map.groupBy(events, (e) => e.hash);
	return (
		<div className={styles.scroller}>
			<div className={styles.legend} aria-hidden="true">
				<span>Action</span>
				<span>Amount</span>
				<span>Account</span>
				<span>Transaction</span>
			</div>
			{Array.from(transactions, ([hash, rows]) => {
				const actions = rows.filter((e) => e.kind !== 'other');
				const names = Array.from(
					new Set(rows.filter((e) => e.kind === 'other').map(label))
				);
				const main =
					names.find((n) => n !== 'Reserve update') ?? 'Reserve update';
				const detail = actions.length ? names : names.filter((n) => n !== main);
				return (
					<div key={hash} className={styles.transaction}>
						<div>
							{actions.length ? (
								actions.map((event) => (
									<div key={event.id} className={styles.event}>
										<span className={styles.badge} data-action={event.kind}>
											{label(event)}
										</span>
										<strong>
											{tokens(pool, event).map((t, i) => (
												<span key={t.id}>
													{i > 0 && <b>{event.kind === 'swap' ? '→' : '+'}</b>}
													{amount(t)} {symbol(t)}
												</span>
											))}
										</strong>
										<span>{event.account ? address(event.account) : '—'}</span>
									</div>
								))
							) : (
								<strong className={styles.operation}>{main}</strong>
							)}
							{detail.length > 0 && (
								<details className={styles.related}>
									<summary>
										{detail.length} related{' '}
										{detail.length === 1 ? 'action' : 'actions'}
									</summary>
									{detail.join(' · ')}
								</details>
							)}
						</div>
						<div className={styles.txLink}>
							<a href={'/explorer/transactions/' + hash} title={hash}>
								{short(hash)}
							</a>
							<small>Ledger {rows[0]?.ledger.toLocaleString('en-US')}</small>
						</div>
					</div>
				);
			})}
		</div>
	);
}

function Reserves({ pool, prices }: Pick<Props, 'pool' | 'prices'>) {
	const amounts = pool.tokens
		.filter((t) => /^\d+$/.test(t.raw))
		.map((token) => {
			const price = prices.get(token.id)?.price;
			const qty = units(token);
			return {
				token,
				value: price !== undefined && qty !== null ? price * qty : null
			};
		});
	if (!amounts.length) return null;
	const total =
		amounts.length === pool.tokens.length &&
		amounts.every((x) => x.value !== null)
			? amounts.reduce((n, x) => n + (x.value ?? 0), 0)
			: 0;
	return (
		<section aria-label="Pool reserves" className={styles.reserveCards}>
			{amounts.map(({ token, value }, i) => {
				const share =
					total > 0 && value !== null ? (value * 100) / total : null;
				return (
					<div key={token.id}>
						<span>{symbol(token)} reserve</span>
						<strong>
							{amount(token)} {symbol(token)}
						</strong>
						{value !== null && (
							<small>
								≈ {usd(value)}
								{share !== null && ' · ' + share.toFixed(1) + '% of value'}
							</small>
						)}
						{share !== null && (
							<span className={styles.bar}>
								<i
									style={{
										width: share + '%',
										background: i % 2 ? 'var(--indigo)' : 'var(--accent)'
									}}
								/>
							</span>
						)}
					</div>
				);
			})}
		</section>
	);
}

export function PoolActivity({
	pool,
	sequence,
	prices
}: Props): React.JSX.Element {
	const [selected, select] = useState<Tab>('Transactions');
	const [page, setPage] = useState<Awaited<ReturnType<typeof loadActivity>>>();
	const [extra, extend] = useState<Awaited<ReturnType<typeof loadLiquidity>>>();
	const [extending, working] = useState(false);
	const [failed, fail] = useState(false);
	const cache = useRef<Awaited<ReturnType<typeof loadActivity>> | undefined>(
		undefined
	);
	const hasLiquidity =
		pool.tokens.some((t) => /^\d+$/.test(t.raw)) ||
		page?.events.some((e) => e.kind === 'liquidity') ||
		!!extra?.events.length;
	const bands =
		(pool.venue === 'sushi' || pool.venue === 'aquarius') &&
		pool.kind === 'Concentrated';
	const shares =
		bands ||
		(pool.kind !== 'Concentrated' &&
			['soroswap', 'aquarius', 'phoenix'].includes(pool.venue));
	const visible = tabs.filter(
		(name) =>
			(name !== 'Liquidity' || hasLiquidity) &&
			(name !== 'LP holders' || shares)
	);
	const tab = visible.includes(selected) ? selected : 'Transactions';
	const latest = useRef({ pool, sequence });
	const holders = tab === 'LP holders';
	const [period, choosePeriod] = useState<Period>('Recent');
	const volume = tab === 'Top volume';
	const indexed = volume && period !== 'Recent';
	useEffect(() => {
		latest.current = { pool, sequence };
	}, [pool, sequence]);

	useEffect(() => {
		if (holders || indexed) return;
		const controller = new AbortController();
		const { signal } = controller;
		let fetching = false;

		async function update() {
			const now = latest.current;
			if (fetching || document.hidden || signal.aborted) return;

			fetching = true;

			try {
				const data = await loadActivity(
					now.pool,
					now.sequence,
					signal,
					cache.current
				);
				if (!signal.aborted) {
					cache.current = data;
					setPage(data);
					fail(false);
				}
			} catch {
				if (!signal.aborted) fail(true);
			} finally {
				fetching = false;
			}
		}
		void update();
		const timer = window.setInterval(() => void update(), 30000);
		document.addEventListener('visibilitychange', update);
		return () => {
			document.removeEventListener('visibilitychange', update);
			controller.abort();
			clearInterval(timer);
		};
	}, [holders, indexed]);

	const liquidity = tab === 'Liquidity';
	const extended =
		liquidity &&
		((pool.venue === 'aquarius' && pool.kind !== 'Concentrated') ||
			pool.venue === 'soroswap' ||
			pool.venue === 'sushi');
	useEffect(() => {
		if (!extended) return;
		const controller = new AbortController();
		const at = latest.current;
		working(true);
		loadLiquidity(at.pool, at.sequence, controller.signal)
			.then((data) => {
				if (!controller.signal.aborted) extend(data);
			})
			.catch(() => {
				if (!controller.signal.aborted) extend(undefined);
			})
			.finally(() => {
				if (!controller.signal.aborted) working(false);
			});
		return () => controller.abort();
	}, [extended]);

	const supplement = extended ? extra : undefined;
	const recent = page?.events ?? [];
	const activity = liquidity
		? [
				...recent.filter((e) => e.kind === 'liquidity'),
				...(supplement?.events.filter(
					(e) => e.ledger < (page?.first ?? Infinity)
				) ?? [])
			]
		: recent;

	return (
		<div className={styles.activity}>
			<div className={styles.tabs}>
				{visible.map((name) => (
					<button
						type="button"
						key={name}
						aria-pressed={name === tab}
						onClick={() => select(name)}
					>
						{name === 'LP holders' && bands ? 'Liquidity bands' : name}
					</button>
				))}
			</div>
			{volume && (
				<div className={styles.tabs} role="group" aria-label="Volume period">
					{periods.map((name) => (
						<button
							key={name}
							type="button"
							aria-pressed={name === period}
							onClick={() => choosePeriod(name)}
						>
							{name}
						</button>
					))}
				</div>
			)}
			{indexed ? (
				<HistoryVolume
					pool={pool}
					key={pool.id + period}
					period={period}
					prices={prices}
				/>
			) : holders ? (
				<Holders pool={pool} sequence={sequence} />
			) : (
				<>
					<div className={styles.sources}>
						{page && (
							<span>
								Ledgers{' '}
								{(supplement?.first ?? page.first).toLocaleString('en-US')}–
								{page.last.toLocaleString('en-US')}
								{(page.partial ||
									supplement?.partial ||
									(supplement && supplement.last < page.first - 1)) &&
									' · Partial coverage'}
							</span>
						)}
						{extended && (
							<span>
								{extending
									? 'Loading earlier liquidity events…'
									: !supplement && 'Earlier liquidity unavailable'}
							</span>
						)}
						{failed && (
							<span role="status">
								Activity unavailable.{page && ' Showing previous results.'}
							</span>
						)}
					</div>
					{liquidity && <Reserves pool={pool} prices={prices} />}
					{!page && !failed && !supplement && (
						<p role="status">Loading activity…</p>
					)}
					{volume && page && (
						<RecentVolume pool={pool} events={page.events} prices={prices} />
					)}
					{!volume && activity.length > 0 && (
						<>
							{liquidity && <strong>Recent liquidity changes</strong>}
							<ActivityRows pool={pool} events={activity} />
						</>
					)}
					{!activity.length &&
						!volume &&
						page &&
						!extending &&
						(!liquidity || !!supplement) && (
							<p>
								{liquidity
									? 'No deposits or withdrawals found in these ledgers.'
									: 'No transactions found in these ledgers.'}
							</p>
						)}
				</>
			)}
		</div>
	);
}
