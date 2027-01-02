/// <reference types="next/image-types/global" />
import { useEffect, useMemo, useState } from 'react';
import {
	recordValue,
	requestExplorerJson,
	type EntityRecord
} from '../../../api/explorer-analytics';
import { classicAssetIdentity } from '../../../api/explorer-current-account';
import { isContractAccount } from '../../../domain/classic-account';
import { instanceKey } from './ledger-key';
import usdc from './marks/usdc.svg';
import xlm from './marks/xlm.svg';
import type { Pool } from './use-reserves';

export type MarketToken = Pool['tokens'][number] & {
	name?: string;
	logo?: string;
};
export type MarketPool = Omit<Pool, 'tokens'> & { tokens: MarketToken[] };
type Identity = Partial<Pick<MarketToken, 'label' | 'asset' | 'name' | 'logo'>>;
const atlas = 'https://api.stellaratlas.io';
const logoPath = /^\/v1\/asset-logos\/[a-f0-9]{64}\.(?:png|jpg|webp|gif)$/;

// XLM has no issuer TOML; Circle publishes an SVG outside the raster cache.
// Bind reviewed local marks to mainnet contract IDs, never to a ticker alone.
const builtins = new Map<string, { asset: string; name: string; logo: string }>([
	[
		'CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA',
		{ asset: 'native', name: 'Stellar Lumens', logo: xlm.src }
	],
	[
		'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75',
		{
			asset: 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
			name: 'Circle USDC',
			logo: usdc.src
		}
	]
]);

function displayName(v: unknown): string | undefined {
	if (
		typeof v !== 'string' ||
		/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/.test(
			v
		)
	) {
		return undefined;
	}
	return v.trim().slice(0, 120) || undefined;
}

function field(data: unknown, name: string): EntityRecord {
	if (Array.isArray(data)) {
		for (const item of data) {
			const { key, val } = recordValue(item);
			const { symbol, vec } = recordValue(key);
			if (
				symbol === name ||
				(Array.isArray(vec) &&
					vec.length === 1 &&
					recordValue(vec[0]).symbol === name)
			) {
				return recordValue(val);
			}
		}
	}
	return {};
}

// Classic issuer identity is available only on native Stellar Asset Contracts.
// A custom contract is free to publish the same name or symbol as another token.
function contractIdentity(raw: unknown): Identity {
	const { storage, executable } = recordValue(raw);
	const metadata = field(storage, 'METADATA').map ?? field(storage, 'Meta').map;
	const name = displayName(
		field(metadata, 'name').string ?? field(storage, 'Name').string
	);
	if (executable === 'stellar_asset') {
		return name && classicAssetIdentity(name) ? { asset: name } : {};
	}
	const symbol =
		field(metadata, 'symbol').string ?? field(storage, 'Symbol').string;
	const label =
		typeof symbol === 'string' && /^[\w.-]{1,32}$/.test(symbol)
			? symbol
			: undefined;
	return { label, name };
}

async function contractNames(ids: string[], signal: AbortSignal) {
	const names = new Map<string, Identity>();
	for (let i = 0; i < ids.length; i += 200) {
		const page = ids.slice(i, i + 200);
		const expected = new Set(page);
		const response = await fetch(atlas + '/rpc', {
			method: 'POST',
			credentials: 'omit',
			referrerPolicy: 'no-referrer',
			signal,
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: 1,
				method: 'getLedgerEntries',
				params: { keys: page.map(instanceKey), xdrFormat: 'json' }
			})
		});
		if (!response.ok) break;
		const { latestLedger, entries } = recordValue(
			recordValue(await response.json()).result
		);
		if (
			!Array.isArray(entries) ||
			entries.length > page.length ||
			typeof latestLedger !== 'number' ||
			!Number.isSafeInteger(latestLedger) ||
			latestLedger <= 0
		)
			break;
		for (const entry of entries) {
			const { dataJson, liveUntilLedgerSeq } = recordValue(entry);
			const data = recordValue(recordValue(dataJson).contract_data);
			const id = data.contract;
			if (
				typeof id !== 'string' ||
				!expected.delete(id) ||
				data.key !== 'ledger_key_contract_instance' ||
				data.durability !== 'persistent' ||
				typeof liveUntilLedgerSeq !== 'number' ||
				liveUntilLedgerSeq < latestLedger
			)
				continue;
			names.set(id, contractIdentity(recordValue(data.val).contract_instance));
		}
	}
	return names;
}

// Streamed reserves win over snapshots. Token identity is an independent join,
// including snapshots of the very same pool; never carry over a balance or price.
export function useMarketNames(
	pools: Pool[],
	aquarius: Pool[],
	soroswap: Pool[],
	sushi: Pool[]
): MarketPool[] {
	const known = useMemo(() => {
		const result = new Map<string, Identity>();
		for (const source of [pools, sushi, soroswap, aquarius]) {
			for (const pool of source) {
				for (const t of pool.tokens) {
					const prior = result.get(t.id);
					result.set(t.id, {
						label: t.label ?? prior?.label,
						asset: t.asset ?? prior?.asset
					});
				}
			}
		}
		return result;
	}, [pools, aquarius, soroswap, sushi]);
	const key = [...known]
		.filter(([id, token]) => !builtins.has(id) && !token.asset)
		.map(([id]) => id)
		.sort()
		.join(',');
	const [names, setNames] = useState(new Map<string, Identity>());
	useEffect(() => {
		if (!key) return;
		const abort = new AbortController();
		const timer = window.setTimeout(() => {
			const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(8000)]);
			void contractNames(key.split(',').filter(isContractAccount), signal)
				.then((result) => {
					if (!signal.aborted) setNames(result);
				})
				.catch(() => {
					/* Retain the exact-ID snapshot label if metadata is unavailable. */
				});
		}, 200);
		return () => {
			window.clearTimeout(timer);
			abort.abort();
		};
	}, [key]);
	return useMemo(
		() =>
			pools.map((pool) => ({
				...pool,
				tokens: pool.tokens.map((t) => {
					const builtin = builtins.get(t.id);
					if (builtin) return { ...t, ...builtin };
					const meta = names.get(t.id);
					const snapshot = known.get(t.id);
					return {
						...t,
						asset: meta?.asset ?? t.asset ?? snapshot?.asset ?? null,
						label: meta?.label ?? snapshot?.label ?? t.label,
						name: meta?.name
					};
				})
			})),
		[pools, known, names]
	);
}

// Only accept issuer claims for an exact code, issuer AND token contract.
// The browser never fetches an issuer's TOML or an arbitrary image URL.
function issuerClaim(
	value: unknown,
	expected: Map<string, string>
): Identity | null {
	const entry = recordValue(value);
	const asset =
		typeof entry.id === 'string' ? classicAssetIdentity(entry.id) : null;
	if (
		!asset ||
		entry.kind !== 'classic' ||
		entry.code !== asset.code ||
		entry.issuer !== asset.issuer ||
		!expected.has(asset.id) ||
		expected.get(asset.id) !== entry.contractId ||
		entry.status !== 'ready' ||
		entry.cacheStatus !== 'hit'
	)
		return null;
	const logo =
		entry.logoStatus === 'ready' &&
		typeof entry.logoUrl === 'string' &&
		logoPath.test(entry.logoUrl)
			? atlas + entry.logoUrl
			: undefined;
	return { name: displayName(entry.name), logo };
}

export function useIssuerLogos(visible: MarketPool[]): MarketPool[] {
	const [cache, update] = useState(new Map<string, Identity>());
	const ids = new Set<string>();
	for (const pool of visible)
		for (const token of pool.tokens) {
			if (
				!token.logo &&
				token.asset &&
				token.asset !== 'native' &&
				classicAssetIdentity(token.asset)
			) {
				ids.add(token.asset + '/' + token.id);
			}
		}
	const key = [...ids].sort().join(',');
	useEffect(() => {
		const page = key
			.split(',')
			.filter((id) => id && !cache.has(id))
			.slice(0, 16);
		if (!page.length) return;
		const controller = new AbortController();
		const expected = new Map<string, string>();
		for (const id of page) expected.set(id.slice(0, -57), id.slice(-56));
		const query = new URLSearchParams({
			cacheOnly: 'true',
			assets: JSON.stringify([...expected.keys()])
		});
		const signal = AbortSignal.any([
			controller.signal,
			AbortSignal.timeout(5000)
		]);
		void requestExplorerJson(atlas + '/v1/asset-metadata?' + query, signal)
			.catch(() => null)
			.then((data) => {
				if (controller.signal.aborted) return;
				const next = new Map(cache);
				for (const id of page) next.set(id, {});
				const rows = recordValue(data).assets;
				if (Array.isArray(rows) && rows.length <= expected.size) {
					for (const item of rows) {
						const meta = issuerClaim(item, expected);
						const row = recordValue(item);
						if (meta) next.set(row.id + '/' + row.contractId, meta);
					}
				}
				update(next);
			});
		return () => controller.abort();
	}, [key, cache]);
	return visible.map((pool) => ({
		...pool,
		tokens: pool.tokens.map((t) => {
			const claims = t.asset && cache.get(t.asset + '/' + t.id);
			return claims
				? { ...t, name: claims.name ?? t.name, logo: claims.logo }
				: t;
		})
	}));
}
