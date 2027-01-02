import { useEffect, useRef, useState } from 'react';
import { loadActivity, loadLiquidity, type PoolEvent } from './activity';
import { amount, short, symbol } from './labels';
import { Holders } from './pool-holders';
import { type Mark, units, usd } from './prices';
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

function Volume({ pool, prices, events }: EventList): React.JSX.Element {
	const rows = new Map<string, { swaps: number; total: number }>();
	let excluded = 0;
	let thin = false;
	for (const event of events) {
		if (event.kind !== 'swap') continue;
		const input = tokens(pool, event)[0];
		const price = input && prices.get(input.id);
		const size = input && units(input);
		if (
			!event.account ||
			!price ||
			!size ||
			!Number.isFinite(size * price.price)
		) {
			excluded++;
			continue;
		}
		thin ||= price.depth < 100;
		const entry = rows.get(event.account) ?? { swaps: 0, total: 0 };
		entry.total += size * price.price;
		entry.swaps++;
		rows.set(event.account, entry);
	}
	const ranks = [...rows].sort((a, b) => b[1].total - a[1].total);
	const peak = ranks[0]?.[1].total ?? 1;
	return (
		<>
			<p>
				Swap input at current estimated prices, counted once. Contract callers
				can represent many traders.
				{thin && ' Includes thin markets.'}
				{excluded > 0 && ' ' + excluded + ' swaps lack a caller or price.'}
			</p>
			{!rows.size && (
				<p>No priced swaps with a known caller in these events.</p>
			)}
			<div className={styles.scroller}>
				{ranks.map(([id, row], i) => (
					<div key={id} className={styles.rank}>
						<span>
							{i + 1}. {address(id)}
						</span>
						<span>
							{row.swaps} {row.swaps === 1 ? 'swap' : 'swaps'}
						</span>
						<strong>{usd(row.total)}</strong>
						<i style={{ width: (row.total / peak) * 100 + '%' }} />
					</div>
				))}
			</div>
		</>
	);
}

function ActivityRows({ pool, events }: Pick<EventList, 'pool' | 'events'>) {
	const transactions = Map.groupBy(events, (e) => e.hash);
	if (!events.length) return <p>No matching events in the displayed range.</p>;
	return (
		<div className={styles.scroller}>
			{Array.from(transactions, ([hash, rows]) => (
				<div key={hash} className={styles.transaction}>
					<div>
						<a href={'/explorer/transactions/' + hash} title={hash}>
							{short(hash)}
						</a>
						<small>Ledger {rows[0]?.ledger.toLocaleString('en-US')}</small>
					</div>
					<div>
						{rows.map((event) => (
							<div key={event.id} className={styles.event}>
								<span>{event.label}</span>
								<strong>
									{tokens(pool, event)
										.map((t) => amount(t) + ' ' + symbol(t))
										.join(event.kind === 'swap' ? ' → ' : ' + ')}
								</strong>
								{event.account && address(event.account)}
							</div>
						))}
					</div>
				</div>
			))}
		</div>
	);
}

export function PoolActivity({
	pool,
	sequence,
	prices
}: Props): React.JSX.Element {
	const [tab, select] = useState<Tab>('Transactions');
	const [page, setPage] = useState<Awaited<ReturnType<typeof loadActivity>>>();
	const [extra, extend] = useState<Awaited<ReturnType<typeof loadLiquidity>>>();
	const [extending, working] = useState(false);
	const [failed, fail] = useState(false);
	const [busy, pending] = useState(true);
	const [revision, refresh] = useState(0);
	const latest = useRef({ pool, sequence });
	const holders = tab === 'LP holders';
	useEffect(() => {
		latest.current = { pool, sequence };
	}, [pool, sequence]);

	useEffect(() => {
		if (holders) return;
		const controller = new AbortController();
		const { signal } = controller;
		let fetching = false;
		let lastAttempt = 0;
		async function update() {
			const now = latest.current;
			if (fetching || document.hidden || now.sequence === lastAttempt) return;
			lastAttempt = now.sequence;
			fetching = true;
			pending(true);
			try {
				const data = await loadActivity(now.pool, now.sequence, signal);
				if (!signal.aborted) {
					setPage(data);
					fail(false);
				}
			} catch {
				if (!signal.aborted) fail(true);
			} finally {
				fetching = false;
				if (!signal.aborted) pending(false);
			}
		}
		void update();
		const timer = window.setInterval(() => void update(), 30000);
		return () => {
			controller.abort();
			clearInterval(timer);
		};
	}, [holders, revision]);

	const liquidity = tab === 'Liquidity';
	const extended =
		liquidity &&
		((pool.venue === 'aquarius' && pool.kind !== 'Concentrated') ||
			pool.venue === 'soroswap' || pool.venue === 'sushi');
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
	}, [extended, revision]);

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
				{tabs.map((name) => (
					<button
						type="button"
						key={name}
						aria-pressed={name === tab}
						onClick={() => select(name)}
					>
						{name}
					</button>
				))}
			</div>
			{holders ? (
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
						<button
							type="button"
							disabled={busy}
							onClick={() => refresh((n) => n + 1)}
						>
							{busy ? 'Updating…' : 'Refresh activity'}
						</button>
					</div>
					{!page && supplement && (
						<ActivityRows pool={pool} events={activity} />
					)}
					{liquidity && !extended && (
						<p>
							Liquidity decoding is not available for this pool. See
							Transactions for its contract events.
						</p>
					)}
					{page &&
						(!liquidity || extended) &&
						(tab === 'Top volume' ? (
							<Volume pool={pool} events={page.events} prices={prices} />
						) : (
							<ActivityRows pool={pool} events={activity} />
						))}
					<p>
						Successful contract events · refreshes every 30 seconds. Only
						decoded swaps and liquidity events count toward their respective
						views.
					</p>
				</>
			)}
		</div>
	);
}
