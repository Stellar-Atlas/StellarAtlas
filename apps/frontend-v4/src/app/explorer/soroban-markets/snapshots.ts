import { useEffect, useMemo, useState } from 'react';
import { loadAquarius } from './aquarius';
import { loadSoroswap } from './soroswap';
import { loadSushi } from './sushi';
import type { Pool } from './use-reserves';

export const snapshotLedger = (p: Pool) =>
	p.external?.ledger ?? p.snapshotLedger;
type Section = { pools: Pool[]; busy: boolean; failed: boolean };
const initial: Section = { pools: [], busy: true, failed: false };

function useSnapshot(
	read: (signal: AbortSignal) => Promise<Pool[]>,
	version: number
) {
	const [section, update] = useState(initial);
	useEffect(() => {
		const abort = new AbortController();
		const { signal } = abort;
		update((prev) => ({ ...prev, busy: true }));
		read(signal)
			.then((pools) => {
				if (!signal.aborted) update({ pools, busy: false, failed: false });
			})
			.catch(() => {
				if (!signal.aborted)
					update((prev) => ({ ...prev, busy: false, failed: true }));
			});
		return () => abort.abort();
	}, [read, version]);
	return section;
}

// Resolve symbols and decimals by contract only. Never merge pools by symbol.
export function useSnapshots(live: Pool[]) {
	const [version, refresh] = useState(0);
	const aquarius = useSnapshot(loadAquarius, version);
	const sushi = useSnapshot(loadSushi, version);
	const soroswap = useSnapshot(loadSoroswap, version);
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
		const result = new Map(live.map((p) => [p.id, p]));
		for (const p of [...sushi.pools, ...soroswap.pools, ...aquarius.pools]) {
			if (result.has(p.id)) continue;
			result.set(p.id, {
				...p,
				tokens: p.tokens.map((t) => {
					const known = tokens.get(t.id);
					return known
						? {
								...t,
								asset: known.asset ?? t.asset,
								label: known.label ?? t.label,
								decimals: known.decimals ?? t.decimals
							}
						: t;
				})
			});
		}
		return [...result.values()];
	}, [live, aquarius.pools, sushi.pools, soroswap.pools]);
	return {
		pools,
		aquarius,
		sushi,
		soroswap,
		refresh: () => refresh((n) => n + 1)
	};
}
