import { Address, Networks, StrKey, xdr } from '@stellar/stellar-sdk';
import type { EntityManager } from 'typeorm';
import { runContractDiscovery } from '../ContractDiscoveryJob.js';
import { ContractCatalogueStore } from '../ContractCatalogueStore.js';
import { sourceInstances } from '../ContractSourceHints.js';
import {
	deploymentPage, discoverContracts, emptyDiscovery, planDiscovery, recentContractsQuery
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

it('binds persistent instance XDR to its indexed address and exposes only its Wasm hash', () => {
	const hash = 'b'.repeat(64);
	const entry = new xdr.ContractDataEntry({
		ext: xdr.ExtensionPoint.v0(), contract: new Address(ids[0]!).toScAddress(),
		key: xdr.ScVal.scvLedgerKeyContractInstance(), durability: xdr.ContractDataDurability.persistent,
		val: xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({
			executable: xdr.ContractExecutable.contractExecutableWasm(hash), storage: null
		}))
	}).toXDR('base64');
	expect([...sourceInstances([
		{ contract_id: ids[1], contract_data_xdr: entry },
		{ contract_id: ids[2], contract_data_xdr: 'malformed' },
		{ contract_id: ids[0], contract_data_xdr: entry }
	])]).toEqual([[ids[0], hash]]);
});

it('pages completed history across gaps without losing the forward cursor or replaying an old window', async () => {
	const coverage = { maximumLedger: '50005000', completedRanges: [
		{ firstLedger: '2', lastLedger: '50000100' },
		{ firstLedger: '50002000', lastLedger: '50005000' }
	] };
	const query = jest.fn().mockResolvedValue({ rows: [] });
	const warehouse = { catalog: jest.fn().mockResolvedValue({ coverage }), query };
	const screen = jest.fn(async () => [] as string[]);
	const first = await deploymentPage(warehouse, emptyDiscovery, Networks.PUBLIC, screen);
	expect(first.next).toMatchObject({
		deployments: { first: 50005001 }, older: { first: 50002953, last: 50003976 }, scanOlder: true
	});
	coverage.maximumLedger = '50005064';
	query.mockResolvedValueOnce({ rows: ids.slice(0, 32).map(contract_id => ({ contract_id })) });
	const history = await deploymentPage(warehouse, { ...emptyDiscovery, ...first.next }, Networks.PUBLIC, screen);
	expect(query.mock.calls[1]?.[0]).toMatchObject({
		limit: 32, offset: 0, select: ['contract_id', 'contract_data_xdr'],
		filters: expect.arrayContaining([{ field: 'ledger_entry_change', operator: 'in', values: [0, 1, 4] }])
	});
	expect(history.next).toMatchObject({ older: { first: 50002953, last: 50003976, offset: 32 } });
	const tip = await deploymentPage(warehouse, { ...emptyDiscovery, ...history.next }, Networks.PUBLIC, screen);
	expect(tip.next).toMatchObject({ deployments: { first: 50005065 }, scanOlder: true });
	const resume = await deploymentPage(warehouse, { ...emptyDiscovery, ...tip.next }, Networks.PUBLIC, screen);
	expect(query.mock.calls[3]?.[0]).toMatchObject({ offset: 32, filters: query.mock.calls[1]?.[0].filters });
	expect(resume.next).toMatchObject({ older: { first: 50002000, last: 50002952, offset: 0 } });
	const gap = await deploymentPage(warehouse, { ...emptyDiscovery, ...resume.next }, Networks.PUBLIC, screen);
	expect(gap.next).toMatchObject({ older: { first: 50000000, last: 50000100, offset: 0 } });
	expect(query).toHaveBeenCalledTimes(5);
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

it('only queues screened leads, checks current evidence and never checkpoints a failed source lookup', async () => {
	const lease = { revision: '8', state: { ...emptyDiscovery, offset: 96 } };
	const query = jest.fn(async (sql: string, _args?: unknown[]) =>
		sql.startsWith('INSERT') ? [lease] : sql.startsWith('WITH saved') ? [{ revision: '8' }] : []);
	const manager = {
		transaction: (work: (tx: { query: typeof query }) => Promise<unknown>) => work({ query })
	} as unknown as EntityManager;
	const catalog = jest.fn().mockResolvedValue({ coverage: { maximumLedger: '5000' } });
	const rows = ids.slice(0, 7).map(contract_id => ({ contract_id }));
	const sourceCandidates = jest.fn().mockRejectedValueOnce(new Error('RPC unavailable'))
		.mockResolvedValue(ids.slice(1, 6));
	const observe = jest.fn();
	const checkForDiscovery = jest.fn(async (id: string): Promise<ContractProvenance> =>
		id === ids[1] ? { ...verified(id), ledgerEvidence: 'configured_rpc_archived_observation' } : verified(id));
	const config = {
		manager, network, scopedRpc: false, warehouse: { catalog, query: jest.fn().mockResolvedValue({ rows }) },
		catalogue: { observe }, verifier: { sourceCandidates, checkForDiscovery, discoveryDelayMs: 0 }
	};
	await expect(runContractDiscovery(config)).rejects.toThrow('RPC unavailable');
	expect(query.mock.calls.find(([sql]) => sql.startsWith('WITH saved'))).toBeUndefined();
	expect(checkForDiscovery).not.toHaveBeenCalled();
	await runContractDiscovery(config);
	expect(sourceCandidates).toHaveBeenCalledWith(rows);
	expect(checkForDiscovery.mock.calls.map(([id]) => id)).toEqual(ids.slice(1, 5));
	expect(observe.mock.calls.map(([item]) => item.contractId)).toEqual(ids.slice(2, 5));
	const saved = query.mock.calls.find(([sql]) => sql.startsWith('WITH saved'));
	expect(JSON.parse(String(saved?.[1]?.[2]))).toMatchObject({
		deployments: { first: 5001 }, queue: [ids[5]], offset: 96
	});
});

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
