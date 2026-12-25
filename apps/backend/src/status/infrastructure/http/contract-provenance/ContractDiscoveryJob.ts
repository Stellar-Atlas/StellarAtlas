import type { EntityManager } from 'typeorm';
import type { HubbleWarehouse } from '../HubbleWarehouseContracts.js';
import { catalogueNetworkKey } from './ContractCatalogue.js';
import type { ContractCatalogueStore } from './ContractCatalogueStore.js';
import type { ContractProvenance, ContractProvenanceService } from './ContractProvenanceService.js';
import {
	discoverContracts, emptyDiscovery, recentContracts, type DiscoveryState
} from './ContractDiscovery.js';

interface DiscoveryJobConfig {
	readonly manager: EntityManager;
	readonly warehouse: Pick<HubbleWarehouse, 'catalog' | 'query'>;
	readonly network: string;
	readonly scopedRpc: boolean;
	readonly catalogue: Pick<ContractCatalogueStore, 'observe'>;
	readonly verifier: Pick<ContractProvenanceService, 'checkForDiscovery' | 'discoveryDelayMs'>;
}

// Hold a connection only during claim/checkpoint, never over warehouse, RPC or
// GitHub I/O. An expired worker cannot overwrite its successor's resume time.
async function transaction<T>(
	manager: EntityManager, work: (tx: EntityManager) => Promise<T>
): Promise<T> {
	return manager.transaction(async tx => {
		await tx.query("SET LOCAL statement_timeout = '1s'");
		await tx.query("SET LOCAL lock_timeout = '250ms'");
		return work(tx);
	});
}

export async function runContractDiscovery(config: DiscoveryJobConfig): Promise<void> {
	const key = catalogueNetworkKey(config.network);
	const [lease] = await transaction(config.manager, tx => tx.query<{
		revision: string; state: DiscoveryState
	}[]>(
		`INSERT INTO contract_discovery AS current_job (network_key, revision, resume_at, state)
		 VALUES ($1, 1, clock_timestamp() + interval '10 minutes', $2::jsonb)
		 ON CONFLICT (network_key) DO UPDATE SET
			revision = current_job.revision + 1,
			resume_at = EXCLUDED.resume_at
		 WHERE current_job.resume_at <= clock_timestamp()
		 RETURNING revision::text, state`,
		[key, JSON.stringify(emptyDiscovery)]
	));
	if (!lease) return;
	// Stage at most one tick in memory. No connection is held during the checks.
	const accepted: ContractProvenance[] = [];
	const result = await discoverContracts(lease.state, {
		...config,
		catalogue: { observe: async value => { accepted.push(value); } },
		load: offset => recentContracts(config.warehouse, offset)
	});
	await transaction(config.manager, async tx => {
		// Fence both side effects. A stale lease must not write observations;
		// a failed upsert must not advance the cursor or mark the ID seen.
		const saved = await tx.query<{ revision: string }[]>(
			`WITH saved AS (
				UPDATE contract_discovery
				SET state = $3::jsonb, resume_at = clock_timestamp() + $4::int * interval '1 millisecond'
				WHERE network_key = $1 AND revision = $2 AND resume_at > clock_timestamp()
				RETURNING revision
			) SELECT revision::text FROM saved`,
			[key, lease.revision, JSON.stringify(result.state), result.delayMs]
		);
		if (!saved.length) throw new Error('Discovery lease expired');
		for (const value of accepted) await config.catalogue.observe(value, tx);
	});
	console.info('Contract discovery', {
		checked: result.checked, accepted: result.accepted, pending: result.state.queue.length,
		delayMs: result.delayMs, retry: result.state.failures > 0
	});
}

export function startContractDiscovery(config: DiscoveryJobConfig): () => void {
	let stopped = false;
	const tick = async () => {
		try {
			await runContractDiscovery(config);
		} catch {
			console.warn('Contract discovery cycle unavailable');
		}
		if (!stopped) timer = setTimeout(tick, 60_000).unref();
	};
	let timer = setTimeout(tick, 30_000).unref();
	return () => { stopped = true; clearTimeout(timer); };
}
