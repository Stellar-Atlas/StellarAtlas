import { isClassicAccount, isContractAccount } from '@domain/classic-account';
import { fetchValidatedJson } from './http-client';

export const accountDirectoryPath = '/explorer/address-directory';
export const directoryQueryMin = 3;
export const directoryQueryMax = 80;
const network = 'mainnet';
const apiPath = '/v1/account-directory';

type Claim = { name: string; domain: string | null; tags: string[] };
export const validTag = (tag: unknown): tag is string =>
	typeof tag === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$(?!\s)/.test(tag);
type DirectoryEntry = {
	address: string;
	addressKind: 'account' | 'contract';
	atlas: Claim | null;
	imported: Claim | null;
	removed: boolean;
	conflicts: boolean;
};
type DirectoryResults = {
	importDate?: string;
	items: readonly DirectoryEntry[];
	nextCursor: string | null;
	upstreamReady: boolean;
};

export function validDirectoryQuery(query: string): boolean {
	return query.length >= directoryQueryMin && query.length <= directoryQueryMax
		&& !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(query);
}

export function validDirectoryAddress(address: string): boolean {
	return isClassicAccount(address) || isContractAccount(address);
}

export function directoryHref(q: string, cursor?: string, tag?: string): string {
	const params = new URLSearchParams();
	if (q) params.set('q', q);
	if (tag) params.set('tag', tag);
	if (cursor) params.set('cursor', cursor);
	return params.size ? `${accountDirectoryPath}?${params}` : accountDirectoryPath;
}

export async function loadDirectory(q: string, cursor?: string, tag?: string): Promise<DirectoryResults> {
	const address = q.toUpperCase();
	const exact = !tag && validDirectoryAddress(address);
	const params = new URLSearchParams({ network });
	if (!exact) {
		if (q) params.set('q', q);
		if (tag) params.set('tag', tag);
		if (!q && !tag) params.set('browse', 'all');
		params.set('limit', '20');
	}
	if (!exact && cursor) params.set('cursor', cursor);
	const path = exact ? `${apiPath}/${address}` : apiPath;
	return fetchValidatedJson(
		`${path}?${params}`,
		value => {
			if (!isRecord(value) || (tag && value.tag !== tag)) return null;
			const result = parseResults(value, exact ? address : null);
			if (!result || !isRecord(value.upstream) || !isRecord(value.upstream.checkpoint)) return result;
			const { observedAt } = value.upstream.checkpoint;
			return typeof observedAt === 'string' && Number.isFinite(Date.parse(observedAt))
				? { ...result, importDate: new Date(observedAt).toISOString().slice(0, 10) } : result;
		},
		{ cache: 'no-store', timeoutMs: 5000 }
	);
}

function parseResults(value: unknown, exact: string | null): DirectoryResults | null {
	if (!isRecord(value) || !isRecord(value.upstream)) return null;
	const refreshState = value.upstream.refreshState;
	if (refreshState !== 'imported' && refreshState !== 'uninitialized') return null;
	const upstreamReady = refreshState === 'imported';
	if (exact) {
		const entry = parseEntry(value.evidence);
		if (!entry || entry.address !== exact) return null;
		const visible = entry.atlas || entry.imported || entry.removed;
		return { items: visible ? [entry] : [], nextCursor: null, upstreamReady };
	}
	if (value.network !== network || !Array.isArray(value.items) || value.items.length > 20)
		return null;
	const nextCursor = value.nextCursor;
	if (nextCursor !== null && (typeof nextCursor !== 'string' || !validDirectoryAddress(nextCursor)))
		return null;
	const items: DirectoryEntry[] = [];
	for (const raw of value.items) {
		const entry = parseEntry(raw);
		if (!entry || (!entry.atlas && !entry.imported)) return null;
		items.push(entry);
	}
	return { items, nextCursor, upstreamReady };
}

function parseEntry(value: unknown): DirectoryEntry | null {
	if (!isRecord(value) || typeof value.address !== 'string' || value.network !== network
		|| !Array.isArray(value.conflicts)) return null;
	const { address, addressKind } = value;
	if (!(addressKind === 'account' && isClassicAccount(address))
		&& !(addressKind === 'contract' && isContractAccount(address))) return null;
	const atlas = readClaim(value.atlas, address, 'stellaratlas/overlay');
	const removed = isRecord(value.imported) && value.imported.state === 'deleted'
		&& value.imported.source === 'stellar-expert/public-directory'
		&& value.imported.address === address;
	const imported = isRecord(value.imported) && value.imported.state === 'active'
		? readClaim(value.imported, address, 'stellar-expert/public-directory') : null;
	if ((value.atlas !== null && !atlas) || (value.imported !== null && !imported && !removed))
		return null;
	return { address, addressKind, atlas, imported, removed, conflicts: value.conflicts.length > 0 };
}

function readClaim(value: unknown, address: string, source: string): Claim | null {
	if (!isRecord(value) || value.address !== address || value.source !== source
		|| typeof value.name !== 'string' || (value.domain !== null && typeof value.domain !== 'string'))
		return null;
	const tags = value.tags ?? [];
	if (!Array.isArray(tags) || tags.length > 24 || !tags.every(validTag)) return null;
	return { name: value.name, domain: value.domain, tags };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}
