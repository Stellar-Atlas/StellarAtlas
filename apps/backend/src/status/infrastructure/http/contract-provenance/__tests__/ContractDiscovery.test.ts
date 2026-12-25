import { StrKey } from '@stellar/stellar-sdk';
import type { EntityManager } from 'typeorm';
import { runContractDiscovery } from '../ContractDiscoveryJob.js';
import { ContractCatalogueStore } from '../ContractCatalogueStore.js';
import {
	discoverContracts, emptyDiscovery, planDiscovery, recentContractsQuery
} from '../ContractDiscovery.js';
import type { ContractProvenance } from '../ContractProvenanceService.js';

const ids = Array.from({ length: 40 }, (_, n) => StrKey.encodeContract(new Uint8Array(32).fill(n)));
const network = 'synthetic network';
const sample = (contractId: string): ContractProvenance => ({
	contractId, networkPassphrase: network, observedLedger: 101, instanceModifiedLedger: 99,
	ledgerEvidence: 'configured_rpc_observation', executable: 'stellar_asset', wasmSha256: null,
	metadata: { sourceRepository: null, homeDomain: null }, checkedAt: new Date().toISOString(),
	build: { status: 'builtin', record: null }, securityAudit: 'not_assessed'
});

it('limits discovery to recent state identifiers and rotates through bounded pages', () => {
	const state = planDiscovery(emptyDiscovery, ids);
	expect(state.queue).toEqual(ids.slice(0, 32));
	expect(state.offset).toBe(32);
	expect(recentContractsQuery(100, state.offset)).toMatchObject({
		dataset: 'contract_data', distinct: true, limit: 32, offset: 32, select: ['contract_id'],
		filters: [
			{ field: '_ledger_sequence', operator: 'gte', value: 37 },
			{ field: '_ledger_sequence', operator: 'lte', value: 100 }
		]
	});
	expect(() => recentContractsQuery(0, 0)).toThrow();
	expect(() => recentContractsQuery(99, 1024)).toThrow();
});

it('dry-runs only observed, unique, validated IDs and expires yesterday’s checks', () => {
	const now = Date.now();
	const seen = { [ids[0]!]: now, [ids[1]!]: now - 86_400_000 };
	const plan = planDiscovery({ ...emptyDiscovery, seen },
		[null, 'garbage', ids[0], ids[1], ids[1], ids[2]], now);
	expect(plan.queue).toEqual([ids[1], ids[2]]);
	expect(plan.offset).toBe(0);
});

it('checks four sequentially and resumes the queue without rereading the warehouse', async () => {
	const load = jest.fn(async () => ids.slice(0, 6));
	const observe = jest.fn();
	const checkForDiscovery = jest.fn(async (id: string) => sample(id));
	const config = { network, load, verifier: { checkForDiscovery, discoveryDelayMs: 0 }, catalogue: { observe } };
	const first = await discoverContracts(emptyDiscovery, config);
	expect(first.checked).toBe(4);
	expect(first.state.queue).toEqual(ids.slice(4, 6));
	const second = await discoverContracts(first.state, config);
	expect(second.checked).toBe(2);
	expect(load).toHaveBeenCalledTimes(1);
	expect((await discoverContracts(second.state, config)).checked).toBe(0);
	expect(checkForDiscovery).toHaveBeenCalledTimes(6);
	expect(observe).not.toHaveBeenCalled();
});

it('fails closed on identity mismatch and defers the entire batch on provider failure', async () => {
	const observe = jest.fn();
	const load = jest.fn(async () => ids.slice(0, 2));
	const mismatch = await discoverContracts(emptyDiscovery, {
		network, load, catalogue: { observe },
		verifier: { discoveryDelayMs: 0, checkForDiscovery: async () => sample(ids[2]!) }
	});
	expect(mismatch.state.queue).toEqual(ids.slice(0, 2));
	expect(mismatch.state.seen).toEqual({});
	const failure = await discoverContracts(mismatch.state, {
		network, load, catalogue: { observe },
		verifier: { discoveryDelayMs: 0, checkForDiscovery: async id => ({
			...sample(id), build: { status: 'unavailable', record: null }
		}) }
	});
	expect(failure.state.queue).toEqual([ids[1]]);
	expect(failure.delayMs).toBeGreaterThanOrEqual(3_600_000);
	expect(failure.state.seen).toEqual({});
	expect(observe).not.toHaveBeenCalled();
});

it('does no work when the lease is held and fences a stale checkpoint', async () => {
	// Exercise the bounded SQL protocol, not a substitute for a PostgreSQL integration test.
	const query = jest.fn(async (_sql: string, _args?: unknown[]): Promise<unknown[]> => []);
	const manager = {
		transaction: (work: (tx: { query: typeof query }) => Promise<unknown>) => work({ query })
	} as unknown as EntityManager;
	const checkForDiscovery = jest.fn(async (id: string) => sample(id));
	const config = {
		manager, network, scopedRpc: true,
		warehouse: { catalog: jest.fn(), query: jest.fn() },
		catalogue: { observe: jest.fn() }, verifier: { checkForDiscovery, discoveryDelayMs: 0 }
	};
	await runContractDiscovery(config);
	expect(checkForDiscovery).not.toHaveBeenCalled();
	expect(config.warehouse.catalog).not.toHaveBeenCalled();
	expect(query.mock.calls[2]?.[0]).toContain('current_job.resume_at <= clock_timestamp()');
	const leased = { revision: '8', state: { ...emptyDiscovery, queue: ids.slice(0, 4) } };
	query.mockImplementation(async sql => sql.startsWith('INSERT') ? [leased] : []);
	await expect(runContractDiscovery(config)).rejects.toThrow('lease expired');
	expect(checkForDiscovery).toHaveBeenCalledTimes(1);
	expect(query.mock.calls.at(-1)?.[0]).toContain('revision = $2 AND resume_at > clock_timestamp()');
	expect(query.mock.calls.at(-1)?.[1]?.[1]).toBe('8');
});

function verified(contractId: string): ContractProvenance {
	const repository = 'example/contract';
	return {
		...sample(contractId), executable: 'wasm', wasmSha256: 'a'.repeat(64),
		metadata: { sourceRepository: repository, homeDomain: null },
		build: {
			status: 'verified', record: {
				repository, commit: 'b'.repeat(40), sourceUrl: 'https://github.com/example/contract',
				workflowUrl: '', runUrl: null, attestationUrl: ''
			}
		}
	};
}

it.each(['expired', 'current', 'write-failed'])(
	'fences the catalogue and checkpoint together: %s', async outcome => {
		const lease = { revision: '8', state: { ...emptyDiscovery, queue: ids.slice(0, 2) } };
		const claim = jest.fn(async (sql: string) => sql.startsWith('INSERT') ? [lease] : []);
		const save = jest.fn(async (sql: string) => {
			if (sql.startsWith('WITH saved')) return outcome === 'expired' ? [] : [{ revision: '8' }];
			if (sql.startsWith('INSERT') && outcome === 'write-failed') throw new Error('upsert failed');
			return [];
		});
		// Distinct managers catch accidental use of a separate transaction.
		const transaction = jest.fn()
			.mockImplementationOnce(work => work({ query: claim }))
			.mockImplementationOnce(work => work({ query: save }));
		const manager = { transaction } as unknown as EntityManager;
		const checkForDiscovery = jest.fn(async (id: string) => verified(id));
		const job = runContractDiscovery({
			manager, network, scopedRpc: false,
			warehouse: { catalog: jest.fn(), query: jest.fn() },
			catalogue: new ContractCatalogueStore(manager, network),
			verifier: { checkForDiscovery, discoveryDelayMs: 0 }
		});
		if (outcome === 'expired') await expect(job).rejects.toThrow('lease expired');
		else if (outcome === 'write-failed') await expect(job).rejects.toThrow('upsert failed');
		else await job;
		expect(checkForDiscovery).toHaveBeenCalledTimes(2);
		expect(transaction).toHaveBeenCalledTimes(2);
		expect(save.mock.calls[2]?.[0]).toContain('UPDATE contract_discovery');
		const inserts = save.mock.calls.slice(3);
		expect(inserts).toHaveLength(outcome === 'expired' ? 0 : outcome === 'current' ? 2 : 1);
		for (const [sql] of inserts) expect(sql).toContain('INSERT INTO contract_verification_catalogue');
	}
);
