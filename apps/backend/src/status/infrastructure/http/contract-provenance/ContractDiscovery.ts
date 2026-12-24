import { StrKey } from '@stellar/stellar-sdk';
import type { HubbleQuery, HubbleWarehouse } from '../HubbleWarehouseContracts.js';
import { projectCatalogueItem } from './ContractCatalogue.js';
import type { ContractCatalogueStore } from './ContractCatalogueStore.js';
import type { ContractProvenanceService } from './ContractProvenanceService.js';

const minute = 60_000;
const day = 1440 * minute;
const pageSize = 32;
const perTick = 4;

export interface DiscoveryState {
	readonly offset: number;
	readonly queue: readonly string[];
	readonly seen: Readonly<Record<string, number>>;
	readonly failures: number;
}

export const emptyDiscovery: DiscoveryState = {
	offset: 0, queue: [], seen: {}, failures: 0
};

interface DiscoveryDependencies {
	readonly network: string;
	readonly scopedRpc?: boolean;
	readonly load: (offset: number) => Promise<readonly unknown[]>;
	readonly verifier: Pick<ContractProvenanceService, 'checkForDiscovery' | 'discoveryDelayMs'>;
	readonly catalogue: Pick<ContractCatalogueStore, 'observe'>;
}

function address(id: unknown): id is string {
	return typeof id === 'string' && id.length === 56 && StrKey.isValidContract(id);
}

// Rotate over identities, never backward through ledger history. Changing windows
// are samples of activity, not a completeness cursor or evidence of a live build.
export function recentContractsQuery(maxLedger: number, offset: number): HubbleQuery {
	if (!Number.isInteger(maxLedger) || maxLedger < 2 || maxLedger > 0xffffffff ||
		!Number.isInteger(offset) || offset < 0 || offset >= 1024) throw new Error('Invalid discovery window');
	return {
		dataset: 'contract_data',
		select: ['contract_id'],
		distinct: true,
		filters: [
			{ field: '_ledger_sequence', operator: 'gte', value: Math.max(2, maxLedger - 63) },
			{ field: '_ledger_sequence', operator: 'lte', value: maxLedger }
		],
		orderBy: [{ field: 'contract_id', direction: 'asc' }],
		limit: pageSize, offset
	};
}

export async function recentContracts(
	warehouse: Pick<HubbleWarehouse, 'catalog' | 'query'>,
	offset: number
): Promise<readonly unknown[]> {
	const { coverage } = await warehouse.catalog();
	const result = await warehouse.query(recentContractsQuery(Number(coverage.maximumLedger), offset));
	return result.rows.slice(0, pageSize).map(row => row.contract_id);
}

// Read-only planning also supports a dry run without constructing an RPC client.
export function planDiscovery(
	state: DiscoveryState, observed: readonly unknown[], now = Date.now()
): DiscoveryState {
	const seen = Object.fromEntries(Object.entries(state.seen)
		.filter(([id, at]) => address(id) && Number.isSafeInteger(at) && at > now - day)
		.slice(-640));
	const page = observed.slice(0, pageSize);
	const candidates = page.filter(address);
	const queue = [...new Set([...state.queue, ...candidates])]
		.filter(id => address(id) && !Object.hasOwn(seen, id)).slice(0, pageSize);
	return {
		seen, queue, failures: state.failures,
		offset: state.queue.length ? state.offset : page.length === pageSize ? (state.offset + pageSize) % 1024 : 0
	};
}

export async function discoverContracts(
	input: DiscoveryState, deps: DiscoveryDependencies
): Promise<{ state: DiscoveryState; delayMs: number; checked: number; accepted: number }> {
	let state = input;
	let checked = 0, accepted = 0;
	const finish = (delayMs: number) => ({ state, checked, accepted, delayMs });
	if (deps.verifier.discoveryDelayMs > 0) return finish(deps.verifier.discoveryDelayMs);
	const observed = state.queue.length ? [] : await deps.load(state.offset);
	state = planDiscovery(state, observed);
	// One scoped observation can consume its entire four-call RPC window.
	for (const id of state.queue.slice(0, deps.scopedRpc ? 1 : perTick)) {
		const rest = state.queue.slice(1);
		let delay = 10 * minute;
		try {
			const evidence = await deps.verifier.checkForDiscovery(id);
			checked++;
			if (evidence.contractId !== id || evidence.networkPassphrase !== deps.network)
				throw new Error('Unbound discovery evidence');
			if (evidence.build.status === 'unavailable') {
				delay = 60 * minute;
				throw new Error('Provider unavailable');
			}
			if (projectCatalogueItem(evidence)) {
				await deps.catalogue.observe(evidence);
				accepted++;
			}
			state = { ...state, queue: rest, failures: 0, seen: { ...state.seen, [id]: Date.now() } };
		} catch {
			// Retry the same ID on the next lease. A repeatedly failing candidate
			// must not block every later identity or be treated as a negative result.
			state = state.failures >= 1
				? { ...state, queue: rest, failures: 0 }
				: { ...state, failures: 1 };
			return finish(Math.max(delay, deps.verifier.discoveryDelayMs));
		}
	}
	return finish(10 * minute);
}
