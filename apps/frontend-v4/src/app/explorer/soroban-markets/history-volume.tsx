import { useEffect, useEffectEvent, useState } from 'react';
import { recordValue } from '../../../api/explorer-analytics';
import {
	isClassicAccount,
	isContractAccount
} from '../../../domain/classic-account';
import type { PoolEvent } from './history-decoder';
import { amount, short, symbol } from './labels';
import { type Mark, units, usd } from './prices';
import type { Pool } from './use-reserves';
import styles from './markets.module.css';

export const periods = ['Recent', '24h', '7d', '30d', 'All indexed'] as const;
export type Period = (typeof periods)[number];
type Indexed = Exclude<Period, 'Recent'>;
type VolumeRow = {
	account: string | null;
	token: string;
	raw: string;
	swaps: number;
};
type Page = {
	first: number;
	last: number;
	partial: boolean;
	swaps: number;
	rows: VolumeRow[];
	nextCursor: string | null;
};
type Props = { pool: Pool; prices: Map<string, Mark> };

// Pool objects change with the live feed. Read the latest one without
// restarting the request or discarding the visible snapshot at every close.
export function useMarketSnapshot<T>(
	scope: string,
	load: (signal: AbortSignal, previous: T | undefined) => Promise<T>
) {
	const [data, save] = useState<T>();
	const [failed, fail] = useState(false);
	const read = useEffectEvent((signal: AbortSignal) => load(signal, data));
	useEffect(() => {
		let timer: number | undefined;
		let running: AbortController | undefined;
		let stopped = false;
		async function update() {
			if (stopped || running || document.hidden || !navigator.onLine) return;
			window.clearTimeout(timer);
			running = new AbortController();
			const { signal } = running;
			try {
				const value = await read(signal);
				if (!signal.aborted) {
					save(value);
					fail(false);
				}
			} catch {
				if (!signal.aborted) fail(true);
			} finally {
				running = undefined;
				if (!stopped && !document.hidden && navigator.onLine)
					timer = window.setTimeout(update, signal.aborted ? 0 : 30_000);
			}
		}
		function visibility() {
			if (document.hidden || !navigator.onLine) {
				window.clearTimeout(timer);
				running?.abort();
			} else void update();
		}
		document.addEventListener('visibilitychange', visibility);
		window.addEventListener('online', visibility);
		window.addEventListener('offline', visibility);
		void update();
		return () => {
			stopped = true;
			window.clearTimeout(timer);
			running?.abort();
			document.removeEventListener('visibilitychange', visibility);
			window.removeEventListener('online', visibility);
			window.removeEventListener('offline', visibility);
		};
	}, [scope]);
	return { data, failed };
}

function count(value: unknown) {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
		throw new Error('Invalid count');
	return value;
}

async function requestVolume(
	poolId: string,
	period: Indexed,
	signal: AbortSignal,
	after: string | null
): Promise<Page | null> {
	const query = new URLSearchParams({
		period: period === 'All indexed' ? 'all' : period
	});
	if (after) query.set('after', after);
	const path =
		'https://api.stellaratlas.io/v1/markets/pools/' +
		encodeURIComponent(poolId) +
		'/volume?' +
		query;
	const response = await fetch(path, {
		signal,
		credentials: 'omit',
		headers: { accept: 'application/json' }
	});
	if (after && response.status === 409) return null;
	if (!response.ok) throw new Error('Volume history unavailable');
	const page = recordValue(await response.json());
	const first = count(page.first),
		last = count(page.last),
		swaps = count(page.swaps);
	const { partial, nextCursor = null } = page;
	if (
		first > last ||
		typeof partial !== 'boolean' ||
		!Array.isArray(page.rows) ||
		(nextCursor !== null &&
			(typeof nextCursor !== 'string' || !nextCursor || nextCursor === after))
	) {
		throw new Error('Invalid volume page');
	}
	const rows = page.rows.map(recordValue).map((row) => {
		const { account, token, raw } = row;
		if (
			(account !== null &&
				(typeof account !== 'string' ||
					(!isClassicAccount(account) && !isContractAccount(account)))) ||
			typeof token !== 'string' ||
			!isContractAccount(token) ||
			typeof raw !== 'string' ||
			!/^\d{1,78}$/.test(raw)
		)
			throw new Error('Invalid volume row');
		return { account, token, raw, swaps: count(row.swaps) };
	});
	return { first, last, swaps, partial, rows, nextCursor };
}

export function RecentVolume({
	pool,
	prices,
	events
}: Props & { events: PoolEvent[] }) {
	const rows: VolumeRow[] = [];
	for (const event of events) {
		const input = event.amounts[0];
		if (event.kind === 'swap' && input)
			rows.push({ ...input, account: event.account, swaps: 1 });
	}
	return <VolumeRows pool={pool} prices={prices} rows={rows} />;
}

function VolumeRows({ pool, prices, rows }: Props & { rows: VolumeRow[] }) {
	// Sum integer base units before applying floating-point *current* price marks.
	const tokens = new Map<string, bigint>();
	const totals = new Map<
		string,
		{ raw: bigint; token: string; account: string | null; swaps: number }
	>();
	for (const { token, account, raw, swaps } of rows) {
		const key = (account ?? '') + ':' + token;
		const sum = totals.get(key) ?? { token, account, raw: 0n, swaps: 0 };
		sum.raw += BigInt(raw);
		sum.swaps += swaps;
		totals.set(key, sum);
	}
	const volumes = new Map<string, { total: number; swaps: number }>();
	let thin = false,
		unpriced = 0,
		unknown = 0,
		total = 0,
		priced = 0,
		swaps = 0;
	for (const row of totals.values()) {
		swaps += row.swaps;
		if (!row.account) unknown += row.swaps;
		tokens.set(row.token, (tokens.get(row.token) ?? 0n) + row.raw);
		const token = pool.tokens.find((t) => t.id === row.token);
		const mark = prices.get(row.token);
		const size = token && units({ ...token, raw: String(row.raw) });
		if (!mark || size == null || !Number.isFinite(size * mark.price)) {
			unpriced += row.swaps;
			continue;
		}
		thin ||= mark.depth < 100;
		const value = size * mark.price;
		total += value;
		priced += row.swaps;
		if (!row.account) continue;
		const rank = volumes.get(row.account) ?? { total: 0, swaps: 0 };
		rank.total += value;
		rank.swaps += row.swaps;
		volumes.set(row.account, rank);
	}
	const ranks = [...volumes].sort((a, b) => b[1].total - a[1].total);
	const peak = ranks[0]?.[1].total || 1;
	return (
		<>
			<p>
				<strong>
					{swaps.toLocaleString('en-US')} decoded{' '}
					{swaps === 1 ? 'swap' : 'swaps'}
				</strong>
				{priced > 0 && <> · {usd(total)} at current estimated prices</>}
				{thin && ' Includes thin markets.'}
				{unpriced > 0 &&
					' ' +
						unpriced.toLocaleString('en-US') +
						(unpriced === 1 ? ' unpriced swap' : ' unpriced swaps') +
						' excluded from USD.'}
				{unknown > 0 &&
					' ' +
						unknown.toLocaleString('en-US') +
						(unknown === 1 ? ' swap' : ' swaps') +
						' without a known caller excluded from rankings.'}
			</p>
			<div className={styles.sources}>
				{Array.from(tokens, ([id, raw]) => {
					const meta = pool.tokens.find((t) => t.id === id);
					return (
						<span key={id} title={id}>
							{meta
								? amount({ ...meta, raw: String(raw) }) + ' ' + symbol(meta)
								: raw.toString() + ' base units ' + short(id)}
						</span>
					);
				})}
			</div>
			{!ranks.length && (
				<p>No priced swaps with a known caller in these records.</p>
			)}
			<div className={styles.scroller}>
				{ranks.map(([id, row], i) => (
					<div key={id} className={styles.rank}>
						<span>
							{i + 1}.{' '}
							<a
								href={
									'/explorer/' +
									(id.startsWith('G') ? 'accounts/' : 'contracts/') +
									id
								}
								title={id}
							>
								{short(id)}
							</a>
						</span>
						<span>
							{row.swaps.toLocaleString('en-US')}{' '}
							{row.swaps === 1 ? 'swap' : 'swaps'}
						</span>
						<strong>{usd(row.total)}</strong>
						<i style={{ width: (row.total / peak) * 100 + '%' }} />
					</div>
				))}
			</div>
		</>
	);
}

type Window = Page & { depth: number; firstCursor: string | null };

async function loadWindow(
	id: string,
	period: Indexed,
	depth: number,
	signal: AbortSignal,
	previous?: Window
): Promise<Window> {
	const get = (cursor: string | null) =>
		requestVolume(id, period, signal, cursor);
	// A cursor pins the range and revision. Reuse loaded pages only while
	// that revision is still current. A backfill invalidates the entire chain.
	let result = previous;
	if (!result || depth <= result.depth) {
		const first = await get(null);
		if (!first) throw new Error('Missing volume page');
		if (first.nextCursor && first.nextCursor === result?.firstCursor)
			return result;
		result = { ...first, depth: 1, firstCursor: first.nextCursor };
	}
	while (result.depth < depth && result.nextCursor) {
		const next = await get(result.nextCursor);
		if (!next && result === previous)
			return loadWindow(id, period, depth, signal);
		if (!next || result.first !== next.first || result.last !== next.last)
			throw new Error('Volume range changed');
		result = {
			...result,
			depth: result.depth + 1,
			nextCursor: next.nextCursor,
			partial: result.partial || next.partial,
			rows: result.rows.concat(next.rows),
			swaps: result.swaps + next.swaps
		};
	}
	return { ...result, depth };
}

export function HistoryVolume({
	pool,
	prices,
	period
}: Props & { period: Indexed }) {
	const [depth, extend] = useState(1);
	const { data: page, failed } = useMarketSnapshot<Window>(
		pool.id + period + depth,
		(signal, previous) => loadWindow(pool.id, period, depth, signal, previous)
	);
	return (
		<>
			<div className={styles.sources}>
				{page && (
					<span>
						Indexed ledgers {page.first.toLocaleString('en-US')}–
						{page.last.toLocaleString('en-US')}
						{page.partial && ' · Partial coverage'}
					</span>
				)}
				{!page && !failed && <span role="status">Loading indexed volume…</span>}
				{failed && (
					<span role="status">
						Indexed volume unavailable.{page && ' Showing earlier results.'}
					</span>
				)}
			</div>
			{page && (
				<>
					{page.nextCursor && (
						<div className={styles.sources}>
							<span>Totals for loaded rows</span>
							<button
								type="button"
								disabled={page.depth < depth}
								onClick={() => extend(depth + 1)}
							>
								Load more
							</button>
						</div>
					)}
					<VolumeRows pool={pool} prices={prices} rows={page.rows} />
				</>
			)}
		</>
	);
}
