import { useEffect, useMemo, useRef, useState } from 'react';
import { decodeAquarius, instances, loadAquarius } from './aquarius';
import { decodeSoroswap, loadSoroswap } from './soroswap';
import { decodeSushi, loadSushi } from './sushi';
import type { Pool } from './use-reserves';

export const snapshotLedger = (p: Pool) => p.snapshotLedger;
type Section = { pools: Pool[]; busy: boolean; failed: boolean };
const initial: Section = { pools: [], busy: true, failed: false };
const discover = {
	aquarius: loadAquarius,
	sushi: loadSushi,
	soroswap: loadSoroswap
};
type Venue = keyof typeof discover;
const venues = Object.keys(discover) as Venue[];

function decode(pool: Pool, instance: Record<string, unknown>, ledger: number) {
	const { id, venue } = pool;
	if (venue === 'aquarius') return decodeAquarius(id, instance, ledger);
	if (venue === 'soroswap') return decodeSoroswap(id, instance, ledger);
	if (venue === 'sushi')
		return decodeSushi(
			id,
			instance,
			ledger,
			pool.tokens.map((t) => ({
				address: t.id,
				symbol: t.label,
				decimals: t.decimals
			}))
		);
	return null;
}

export function useSnapshots(live: Pool[]) {
	const [sections, publish] = useState({
		aquarius: initial,
		sushi: initial,
		soroswap: initial
	});
	const [snapshots, setSnapshots] = useState(new Map<string, Pool>());
	const streamed = useRef(new Set<string>());
	useEffect(() => {
		const ids = new Set(live.map((p) => p.id));
		streamed.current = ids;
		// A streamed eviction must not uncover an old snapshot.
		setSnapshots((previous) => {
			if (![...previous.keys()].some((id) => ids.has(id))) return previous;
			return new Map([...previous].filter(([id]) => !ids.has(id)));
		});
	}, [live]);

	useEffect(() => {
		const catalog = new Map<string, Pool>();
		const pending = new Set(venues);
		let timer: number | undefined;
		let running: AbortController | undefined;
		let stopped = false;

		function failure(missing: Set<string>, failed: boolean) {
			const affected = new Set(
				[...missing].map((id) => catalog.get(id)?.venue)
			);
			publish((prev) => {
				let next = prev;
				for (const venue of venues) {
					if (affected.has(venue) && prev[venue].failed !== failed)
						next = { ...next, [venue]: { ...prev[venue], failed } };
				}
				return next;
			});
		}

		async function update() {
			if (stopped || running || document.hidden || !navigator.onLine) return;
			window.clearTimeout(timer);
			running = new AbortController();
			const { signal } = running;
			// Discover each venue once. A failed discovery is retried independently.
			const missing = new Set(
				[...catalog.keys()].filter((id) => !streamed.current.has(id))
			);
			try {
				await Promise.all(
					[...pending].map(async (venue) => {
						try {
							const pools = await discover[venue](signal);
							if (signal.aborted) return;
							pending.delete(venue);
							for (const pool of pools) catalog.set(pool.id, pool);
							const fallback = pools.filter((p) => !streamed.current.has(p.id));
							setSnapshots((prev) => {
								const next = new Map(prev);
								for (const pool of fallback) next.set(pool.id, pool);
								return next;
							});
							publish((prev) => ({
								...prev,
								[venue]: { pools, busy: false, failed: false }
							}));
						} catch {
							if (!signal.aborted)
								publish((prev) => ({
									...prev,
									[venue]: { pools: [], busy: false, failed: true }
								}));
						}
					})
				);
				if (!missing.size || signal.aborted) return;
				const next = new Map<string, Pool>();
				await instances(missing, signal, (id, instance, ledger) => {
					const prior = catalog.get(id);
					const pool = prior && decode(prior, instance, ledger);
					if (pool) next.set(id, pool);
				});
				if (signal.aborted) return;
				failure(missing, false);
				const hidden = streamed.current;
				setSnapshots((prev) => {
					const result = new Map(prev);
					for (const id of missing) {
						const pool = next.get(id);
						if (!pool || hidden.has(id)) result.delete(id);
						else if (
							(prev.get(id)?.snapshotLedger ?? 0) <= (pool.snapshotLedger ?? 0)
						)
							result.set(id, pool);
					}
					return result;
				});
			} catch {
				// Keep the last labelled ledger on a transient RPC failure.
				if (!signal.aborted) failure(missing, true);
			} finally {
				running = undefined;
				if (!stopped && !document.hidden && navigator.onLine)
					timer = window.setTimeout(update, signal.aborted ? 0 : 20_000);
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
	}, []);

	// Resolve metadata by token contract only, never by symbol.
	const { aquarius, soroswap, sushi } = sections;
	const pools = useMemo(() => {
		const tokens = new Map<string, Pool['tokens'][number]>();
		for (const p of [
			...sushi.pools,
			...soroswap.pools,
			...aquarius.pools,
			...live
		])
			for (const t of p.tokens)
				if (t.asset || (!tokens.has(t.id) && t.decimals !== null))
					tokens.set(t.id, t);
		const result = new Map(snapshots);
		for (const pool of live) result.set(pool.id, pool);
		return [...result.values()].map((pool) => ({
			...pool,
			tokens: pool.tokens.map((t) => {
				const known = tokens.get(t.id);
				return known
					? {
							...t,
							asset: known.asset ?? t.asset,
							label: t.label ?? known.label,
							decimals: known.decimals ?? t.decimals
						}
					: t;
			})
		}));
	}, [live, snapshots, aquarius.pools, sushi.pools, soroswap.pools]);
	return { pools, aquarius, sushi, soroswap };
}
