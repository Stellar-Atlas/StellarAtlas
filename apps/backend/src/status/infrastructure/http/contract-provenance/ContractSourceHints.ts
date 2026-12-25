import { Address, StrKey, xdr } from '@stellar/stellar-sdk';
import { fetchRpcJson } from './BoundedProvenanceJson.js';
import { githubRepository, record } from './ContractBuildAttestation.js';
import { readContractWasmMetadata } from './ContractWasmMetadata.js';
import type { RpcEndpoint } from './ProvenanceEndpointPolicy.js';

// The warehouse column contains a ContractDataEntry, not a LedgerEntryData.
// Only schedule a lead if the decoded instance key matches the indexed address.
export function sourceInstances(rows: readonly Record<string, unknown>[]) {
	const instances = new Map<string, string>();
	for (const row of rows) {
		const id = row.contract_id;
		const bytes = row.contract_data_xdr;
		if (typeof id !== 'string' || !StrKey.isValidContract(id) ||
			typeof bytes !== 'string' || !bytes || bytes.length > 256 * 1024) continue;
		try {
			const data = xdr.ContractDataEntry.fromXDR(bytes, 'base64');
			if (data.durability !== xdr.ContractDataDurability.persistent ||
				data.key.type !== 'scvLedgerKeyContractInstance' ||
				data.val.type !== 'scvContractInstance' ||
				Address.fromScAddress(data.contract).toString() !== id) continue;
			const executable = data.val.instance.executable;
			if (executable.type === 'contractExecutableWasm')
				instances.set(id, executable.wasmHash.toString());
		} catch {
			// An unreadable row is not evidence. Other instances can still qualify.
		}
	}
	return instances;
}

// Hints describe uploaded code, not a deployment, source commit, or verification.
// Never fetch a URL from untrusted metadata or submit a hint to the catalogue.
export async function readCodeSources(
	rpc: RpcEndpoint<'native'>, hashes: readonly string[]
) {
	const requested = new Map<string, string>();
	for (const hash of hashes) {
		if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid contract code hash');
		const key = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({
			hash: Buffer.from(hash, 'hex')
		})).toXDR('base64');
		requested.set(key, hash);
	}
	if (!requested.size) return [];
	const response = record(await fetchRpcJson(rpc, {
		jsonrpc: '2.0', id: 1, method: 'getLedgerEntries',
		params: { keys: [...requested.keys()] }
	}));
	if (response.id !== 1 || response.error !== undefined) throw new Error('Code lookup unavailable');
	const result = record(response.result);
	if (!Array.isArray(result.entries) || result.entries.length > requested.size)
		throw new Error('Unexpected code response');
	const hints: { hash: string; repository: string | null; status: string }[] = [];
	for (const raw of result.entries) {
		const entry = record(raw);
		const hash = typeof entry.key === 'string' ? requested.get(entry.key) : undefined;
		if (!hash || typeof entry.xdr !== 'string') throw new Error('Unrequested code key');
		requested.delete(String(entry.key));
		const data = xdr.LedgerEntryData.fromXDR(entry.xdr, 'base64');
		if (data.type !== 'contractCode' || data.contractCode.hash.toString() !== hash)
			throw new Error('Unexpected code identity');
		try {
			const meta = readContractWasmMetadata(data.contractCode.code, hash);
			const repository = githubRepository(meta.sourceRepository);
			hints.push({ hash, repository, status: repository ? 'candidate' : 'no_github_metadata' });
		} catch {
			hints.push({ hash, repository: null, status: 'invalid_code_or_metadata' });
		}
	}
	for (const hash of requested.values())
		hints.push({ hash, repository: null, status: 'unavailable' });
	return hints;
}
