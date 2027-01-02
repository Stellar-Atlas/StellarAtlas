'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
	isClassicAccount,
	isContractAccount
} from '../../../domain/classic-account';

export type Pool = {
	id: string;
	venue: 'aquarius' | 'phoenix' | 'comet' | 'curve' | 'sushi' | 'soroswap';
	snapshotLedger?: number;
	kind: 'Constant product' | 'Stable' | 'Weighted' | 'Concentrated';
	external?: {
		ledger: number;
		liquidity: string;
		tick: number;
		sqrtPrice: string;
	};
	baseFeeBps?: number;
	tokens: {
		id: string;
		label?: string;
		asset: string | null;
		decimals: number | null;
		raw: string;
	}[];
	feeBps: number | null;
	paused: boolean | null;
	observed: boolean;
	weights: string[] | null;
	changedAt: number | null;
};

type State = {
	pools: Pool[];
	sequence: number | null;
	status: 'connecting' | 'live' | 'reconnecting';
};

function check(ok: unknown): asserts ok {
	if (!ok) throw new Error('Invalid reserve frame');
}

function record(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

function list(value: unknown): value is unknown[] {
	return Array.isArray(value);
}

function uint(value: unknown, max = 0xffffffff): value is number {
	return (
		typeof value === 'number' &&
		Number.isInteger(value) &&
		value >= 0 &&
		value <= max
	);
}

function contract(value: unknown): value is string {
	return typeof value === 'string' && isContractAccount(value);
}

function token(id: unknown, asset: unknown, decimals: unknown, raw: unknown) {
	check(contract(id) && (decimals === null || uint(decimals, 255)));
	check(typeof raw === 'string' && /^(0|[1-9]\d{0,38})$/.test(raw));
	check(raw.length < 39 || BigInt(raw) < 1n << 128n);
	if (asset !== null && asset !== 'native') {
		check(
			typeof asset === 'string' &&
				/^[a-zA-Z0-9]{1,12}:G[A-Z2-7]{55}$/.test(asset)
		);
		check(isClassicAccount(asset.slice(-56)));
	}
	return { id, asset, decimals, raw };
}

function weightLabels(data: unknown): string[] {
	check(record(data) && list(data.weights) && data.weights.length === 2);
	const { scale, weights } = data;
	check(typeof scale === 'string' && /^10{1,13}$/.test(scale));
	const units = weights.map((w) => {
		check(typeof w === 'string' && /^[1-9]\d{0,12}$/.test(w));
		return Number(w);
	});
	check(units.reduce((sum, n) => sum + n, 0) === Number(scale));
	return units.map((n) => String((n * 100) / Number(scale)));
}

function decode(id: string, data: unknown, basket: boolean, ledger: number): Pool {
	check(record(data));
	const { venue, observed = false, decimals } = data;
	check(typeof observed === 'boolean' && basket === (venue === 'curve'));
	if (venue === 'curve') {
		const { tokens, reserves, classicAssets } = data;
		check(
			list(tokens) &&
				tokens.length >= 2 &&
				new Set(tokens).size === tokens.length
		);
		check(list(reserves) && list(classicAssets) && list(decimals));
		check(
			[reserves, classicAssets, decimals].every(
				(a) => a.length === tokens.length
			)
		);
		return {
			id,
			venue,
			observed,
			kind: 'Stable',
			changedAt: null,
			feeBps: null,
			...(record(data.parameters) &&
			typeof data.parameters.fee === 'string' &&
			/^\d{1,10}$/.test(data.parameters.fee)
				? { baseFeeBps: Number(data.parameters.fee) / 1_000_000 }
				: {}),
			paused: null,
			weights: null,
			tokens: tokens.map((t, i) =>
				token(t, classicAssets[i], decimals[i], reserves[i])
			)
		};
	}

	const { poolType, feeBps, swapPaused, emergencyMode } = data;
	check(
		(venue === 'aquarius' && (poolType === 0 || poolType === 1)) ||
			(venue === 'phoenix' && poolType === 0) ||
			(venue === 'comet' && poolType === 2) ||
			(venue === 'sushi' && poolType === 3) ||
			(venue === 'soroswap' && poolType === 0)
	);
	let external: Pool['external'];
	if (venue === 'sushi') {
		const { concentrated } = data;
		check(record(concentrated));
		const { tick, liquidity, sqrtPrice } = concentrated;
		check(typeof tick === 'number' && Number.isSafeInteger(tick));
		check(typeof liquidity === 'string' && /^\d{1,39}$/.test(liquidity));
		check(typeof sqrtPrice === 'string' && /^\d{1,78}$/.test(sqrtPrice));
		external = { ledger, tick, liquidity, sqrtPrice };
	}
	check((uint(feeBps, 10000) || (venue === 'sushi' && typeof feeBps === 'number' && feeBps >= 0 && feeBps <= 10000)) && data.tokenA !== data.tokenB);
	check(decimals === null || (list(decimals) && decimals.length === 2));
	check(swapPaused === null || typeof swapPaused === 'boolean');
	check(emergencyMode === null || typeof emergencyMode === 'boolean');
	return {
		id,
		venue,
		observed,
		feeBps,
		changedAt: null,
		...(external ? { external } : {}),
		kind: poolType === 3 ? 'Concentrated' :
			poolType === 2
				? 'Weighted'
				: poolType === 1
					? 'Stable'
					: 'Constant product',
		paused: emergencyMode === true || swapPaused,
		weights: poolType === 2 ? weightLabels(data.weighted) : null,
		tokens: [
			token(
				data.tokenA,
				data.classicAssetA,
				decimals?.[0] ?? null,
				data.reserveA
			),
			token(
				data.tokenB,
				data.classicAssetB,
				decimals?.[1] ?? null,
				data.reserveB
			)
		]
	};
}

type Book = {
	sequence: number;
	hash: string;
	rows: Map<string, Pool>;
	pools: Pool[];
};
const digest = /^[a-f0-9]{64}$/;

function apply(frame: unknown, prior: Book | null): Book {
	check(
		record(frame) && frame.type === 'reserves' && frame.snapshot === !prior
	);
	const { sequence, hash, previousHash, contracts, baskets, additional = [] } = frame;
	check(
		uint(sequence) &&
			sequence > 0 &&
			typeof hash === 'string' &&
			digest.test(hash)
	);
	check(
		typeof previousHash === 'string' &&
			digest.test(previousHash) &&
			list(contracts) &&
			list(baskets) && list(additional)
	);
	check(
		!prior || (sequence === prior.sequence + 1 && previousHash === prior.hash)
	);
	if (prior && !contracts.length && !baskets.length && !additional.length)
		return { ...prior, sequence, hash };

	// Publish atomically. A bad row or a gap invalidates the whole delta.
	const rows = new Map(prior?.rows);
	for (const group of [contracts, baskets, additional]) {
		for (const change of group) {
			check(record(change));
			const { contract: id, action, pool } = change;
			// Snapshots have one row per ID; deltas apply in event order.
			check(contract(id) && (prior || !rows.has(id)));
			if (action !== 'write') {
				check(
					prior &&
						pool === null &&
						(action === 'remove' ||
							action === 'evict' ||
							action === 'unsupported')
				);
				rows.delete(id);
				continue;
			}
			const next = decode(id, pool, group === baskets, sequence);
			const prev = rows.get(id);
			if (
				prev &&
				prev.tokens.length === next.tokens.length &&
				prev.tokens.every((t, i) => t.id === next.tokens[i]?.id)
			) {
				next.changedAt = prev.tokens.some(
					(t, i) => t.raw !== next.tokens[i]?.raw
				)
					? sequence
					: prev.changedAt;
			}
			rows.set(id, next);
		}
	}
	return { sequence, hash, rows, pools: Array.from(rows.values()) };
}

const staleMs = 20_000; // Same freshness window as the stream.

export function useReserves(): State & { retry: () => void } {
	const [state, setState] = useState<State>({
		pools: [],
		sequence: null,
		status: 'connecting'
	});
	const restart = useRef<(() => void) | null>(null);
	const retry = useCallback(() => restart.current?.(), []);

	useEffect(() => {
		let socket: WebSocket | null = null;
		let timer: number | undefined;
		let delay = 1000;
		function stop() {
			window.clearTimeout(timer);
			if (socket) {
				socket.onmessage =
					socket.onerror =
					socket.onclose =
					socket.onopen =
						null;
				socket.close();
				socket = null;
			}
		}
		function stale() {
			stop();
			setState((s) => ({ ...s, status: 'reconnecting' }));
		}
		function reconnect() {
			stale();
			if (!navigator.onLine) return;
			timer = window.setTimeout(connect, delay);
			delay = Math.min(delay * 2, 30_000);
		}
		function connect() {
			stop();
			if (!navigator.onLine) return stale();
			let book: Book | null = null;
			try {
				const ws = new WebSocket(
					'wss://api.stellaratlas.io/v1/stream/markets',
					'atlas.market.v1'
				);
				socket = ws;
				timer = window.setTimeout(reconnect, staleMs);
				ws.onerror = ws.onclose = reconnect;
				ws.onopen = () =>
					ws.send(
						JSON.stringify({
							type: 'subscribe',
							channel: 'reserves',
							after: null
						})
					);
				ws.onmessage = ({ data }: MessageEvent<unknown>) => {
					try {
						check(typeof data === 'string');
						const next = apply(JSON.parse(data), book);
						if (book) delay = 1000;
						book = next;
						window.clearTimeout(timer);
						timer = window.setTimeout(reconnect, staleMs);
						setState({
							pools: book.pools,
							sequence: book.sequence,
							status: 'live'
						});
					} catch {
						reconnect();
					}
				};
			} catch {
				reconnect();
			}
		}
		restart.current = () => {
			delay = 1000;
			stale();
			connect();
		};
		window.addEventListener('offline', stale);
		window.addEventListener('online', retry);
		connect();
		return () => {
			restart.current = null;
			window.removeEventListener('offline', stale);
			window.removeEventListener('online', retry);
			stop();
		};
	}, [retry]);

	return { ...state, retry };
}
