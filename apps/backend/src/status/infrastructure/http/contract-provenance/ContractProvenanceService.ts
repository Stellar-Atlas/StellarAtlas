import { StrKey } from '@stellar/stellar-sdk';
import {
	fetchGithubAttestations,
	ProvenanceHttpError
} from './BoundedProvenanceJson.js';
import {
	BuildTrustUnavailable,
	UnsupportedBuildAttestation,
	githubRepository,
	record,
	verifyContractBuildAttestation,
	type ContractBuildRecord
} from './ContractBuildAttestation.js';
import { readContractCode, ContractRpcUnavailable } from './ContractRpcCode.js';
import { readCodeSources, sourceInstances } from './ContractSourceHints.js';
import { readContractWasmMetadata } from './ContractWasmMetadata.js';
import { readNativeHistoricalProvenance } from './NativeHistoricalProvenanceRpc.js';
import type { ScopedProvenanceRpc } from './ScopedProvenanceRpc.js';
import type { RpcEndpoint } from './ProvenanceEndpointPolicy.js';

export type BuildStatus =
	| 'verified'
	| 'not_published'
	| 'metadata_missing'
	| 'metadata_invalid'
	| 'unsupported'
	| 'invalid'
	| 'unavailable'
	| 'builtin'
	| 'not_found_at_ledger';
export interface ContractProvenance {
	readonly contractId: string;
	readonly networkPassphrase: string;
	readonly observedLedger: number;
	readonly ledgerEvidence?: 'configured_rpc_observation' | 'configured_rpc_archived_observation';
	readonly instanceModifiedLedger: number | null;
	readonly checkedAt: string;
	readonly executable: 'wasm' | 'stellar_asset' | 'not_found';
	readonly wasmSha256: string | null;
	readonly metadata: {
		readonly sourceRepository: string | null;
		readonly homeDomain: string | null;
	};
	readonly build: {
		readonly status: BuildStatus;
		readonly record: ContractBuildRecord | null;
	};
	readonly securityAudit: 'not_assessed';
}

export class ProvenanceBusy extends Error {}

const maxCatalogueWrites = 2;

export class ContractProvenanceService {
	private catalogueWrites = 0;
	private discoveryResumeAt = 0;
	private readonly cache = new Map<
		string,
		{ expires: number; value: ContractProvenance }
	>();
	private readonly pending = new Map<string, Promise<ContractProvenance>>();
	private readonly builds = new Map<
		string,
		{ expires: number; value: ContractProvenance['build'] }
	>();
	constructor(
		private readonly rpc: RpcEndpoint<'native'> | undefined,
		private readonly networkPassphrase: string,
		private readonly scopedRpc?: ScopedProvenanceRpc,
		private readonly observe?: (value: ContractProvenance) => Promise<void>
	) {}

	async get(contractId: string): Promise<ContractProvenance> {
		return this.check(contractId, false);
	}

	get discoveryDelayMs(): number {
		return Math.max(0, this.discoveryResumeAt - Date.now());
	}

	async sourceCandidates(rows: readonly Record<string, unknown>[]): Promise<string[]> {
		if (!this.rpc || this.scopedRpc) throw new ContractRpcUnavailable('Native RPC required');
		const links = sourceInstances(rows);
		const hints = await readCodeSources(this.rpc, [...new Set(links.values())]);
		const candidates = new Set(hints.filter(h => h.repository).map(h => h.hash));
		return [...links].filter(([, hash]) => candidates.has(hash)).map(([id]) => id);
	}

	// The scheduler awaits storage separately so it never checkpoints a dropped write.
	async checkForDiscovery(contractId: string): Promise<ContractProvenance> {
		if (!this.observe || this.discoveryDelayMs > 0) throw new ProvenanceBusy();
		return this.check(contractId, true);
	}

	private async check(contractId: string, discovery: boolean): Promise<ContractProvenance> {
		if (!StrKey.isValidContract(contractId))
			throw new Error('Invalid contract address');
		if (!this.rpc && !this.scopedRpc)
			throw new ContractRpcUnavailable('Contract RPC is not configured');
		const existing = this.cache.get(contractId);
		if (existing && existing.expires > Date.now()) return existing.value;
		const pending = this.pending.get(contractId);
		if (pending) return pending;
		// Always leave a slot for interactive checks.
		if (this.pending.size >= (discovery ? 1 : 2))
			throw new ProvenanceBusy('Build verification is busy');
		const job = this.load(contractId)
			.then(({ value, freshUntil }) => {
				const now = Date.now();
				const expires = Math.min(now + 60_000, freshUntil ?? Infinity);
				if (expires <= now)
					throw new ContractRpcUnavailable(
						'Scoped provenance RPC evidence expired'
					);
				this.remember(this.cache, contractId, value, expires);
				if (!discovery) this.recordCatalogueObservation(value);
				return value;
			})
			.finally(() => this.pending.delete(contractId));
		this.pending.set(contractId, job);
		return job;
	}

	private recordCatalogueObservation(value: ContractProvenance): void {
		const observe = this.observe;
		if (
			!observe ||
			value.ledgerEvidence !== 'configured_rpc_observation' ||
			value.build.status !== 'verified' ||
			this.catalogueWrites >= maxCatalogueWrites
		)
			return;
		// Bound writes independently of verification, including pool acquisition.
		this.catalogueWrites++;
		void Promise.resolve()
			.then(() => observe(value))
			.catch(() => {
				console.warn('Contract catalogue observation could not be stored');
			})
			.finally(() => {
				this.catalogueWrites--;
			});
	}

	private async load(
		contractId: string
	): Promise<{ value: ContractProvenance; freshUntil?: number }> {
		const scoped = await this.scopedRpc?.read(contractId);
		const nativeHistorical =
			!scoped && this.observe && this.rpc
				? await readNativeHistoricalProvenance(
						this.rpc,
						this.networkPassphrase,
						contractId
					)
				: undefined;
		const observation =
			scoped ?? nativeHistorical ?? (await readContractCode(this.rpc, contractId));
		const nativeCheckedAt = nativeHistorical ? new Date().toISOString() : undefined;
		let metadata: ContractProvenance['metadata'] = {
			sourceRepository: null,
			homeDomain: null
		};
		let build: ContractProvenance['build'];
		if (observation.executable === 'stellar_asset')
			build = { status: 'builtin', record: null };
		else if (!observation.wasm || !observation.wasmSha256)
			build = { status: 'not_found_at_ledger', record: null };
		else {
			try {
				const parsed = readContractWasmMetadata(
					observation.wasm,
					observation.wasmSha256
				);
				const repository = githubRepository(parsed.sourceRepository);
				metadata = {
					sourceRepository: repository,
					homeDomain:
						parsed.homeDomain &&
						/^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/.test(
							parsed.homeDomain
						)
							? parsed.homeDomain
							: null
				};
				build = repository
					? await this.build(repository, observation.wasmSha256)
					: {
							status: parsed.sourceRepository
								? 'unsupported'
								: 'metadata_missing',
							record: null
						};
			} catch {
				build = { status: 'metadata_invalid', record: null };
			}
		}
		return {
			freshUntil: scoped?.freshUntil,
			value: {
				contractId,
				networkPassphrase: this.networkPassphrase,
				observedLedger: observation.ledger,
				...(nativeHistorical?.archived
					? ({ ledgerEvidence: 'configured_rpc_archived_observation' } as const)
					: scoped || nativeHistorical
					? ({ ledgerEvidence: 'configured_rpc_observation' } as const)
					: {}),
				instanceModifiedLedger: observation.modifiedLedger || null,
				checkedAt: nativeCheckedAt ?? new Date().toISOString(),
				executable: observation.executable,
				wasmSha256: observation.wasmSha256,
				metadata,
				build,
				securityAudit: 'not_assessed'
			}
		};
	}

	private async build(
		repository: string,
		hash: string
	): Promise<ContractProvenance['build']> {
		const key = repository + ':' + hash;
		const cached = this.builds.get(key);
		if (cached && cached.expires > Date.now()) return cached.value;
		let value: ContractProvenance['build'];
		try {
			const data = record(await fetchGithubAttestations(repository, hash));
			if (!Array.isArray(data.attestations))
				throw new Error('Invalid attestation response');
			value = {
				status: data.attestations.length ? 'invalid' : 'not_published',
				record: null
			};
			let unavailable = false;
			let invalid = false;
			for (const attestation of data.attestations.slice(0, 5)) {
				try {
					value = {
						status: 'verified',
						record: await verifyContractBuildAttestation(
							record(attestation).bundle,
							repository,
							hash
						)
					};
					break;
				} catch (error) {
					if (error instanceof BuildTrustUnavailable) unavailable = true;
					else if (!(error instanceof UnsupportedBuildAttestation))
						invalid = true;
				}
			}
			if (value.status !== 'verified' && data.attestations.length)
				value = {
					status: unavailable
						? 'unavailable'
						: invalid
							? 'invalid'
							: 'unsupported',
					record: null
				};
		} catch (error) {
			if (error instanceof ProvenanceHttpError && error.status !== 404) {
				const retry = error.retryAfter?.trim() ?? '';
				const now = Date.now();
				const until = /^\d+$/.test(retry)
					? now + Number(retry) * 1000 : Date.parse(retry);
				this.discoveryResumeAt = Math.max(
					this.discoveryResumeAt, now + 3_600_000,
					Number.isFinite(until) ? Math.min(until, now + 86_400_000) : 0
				);
			}
			value = {
				status:
					error instanceof ProvenanceHttpError && error.status === 404
						? 'not_published'
						: 'unavailable',
				record: null
			};
		}
		this.remember(
			this.builds,
			key,
			value,
			Date.now() + (value.status === 'unavailable' ? 30_000 : 30 * 60_000)
		);
		return value;
	}

	private remember<T>(
		cache: Map<string, { expires: number; value: T }>,
		key: string,
		value: T,
		expires: number
	): void {
		cache.delete(key);
		if (cache.size >= 256) cache.delete(cache.keys().next().value!);
		cache.set(key, { expires, value });
	}
}
