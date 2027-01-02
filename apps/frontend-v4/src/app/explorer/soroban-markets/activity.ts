import {
	recordValue,
	requestExplorerJson
} from '../../../api/explorer-analytics';
import {
	contractActivityPath,
	requestContractActivity
} from '../../../api/explorer-contract-activity';
import { buildTransferActivityPath } from '../../../api/transfer-activity';
import {
	isClassicAccount,
	isContractAccount
} from '../../../domain/classic-account';
import type { Pool } from './use-reserves';

import {
	publishedEvents,
	needsAttribution,
	matchTransfers,
	type PoolEvent
} from './history-decoder';
export type { PoolEvent } from './history-decoder';

function checkAccounts(events: PoolEvent[]) {
	for (const event of events)
		if (
			event.account &&
			!isClassicAccount(event.account) &&
			!isContractAccount(event.account)
		)
			event.account = null;
	return events;
}

const historySize = 256;
const liveSize = 120; // Leave some headroom in the RPC node's 128-ledger retention.
const pageSize = 200;

async function recentEvents(
	pool: Pool,
	first: number,
	sequence: number,
	signal: AbortSignal
) {
	const response = await fetch('https://api.stellaratlas.io/rpc', {
		method: 'POST',
		signal,
		credentials: 'omit',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			jsonrpc: '2.0',
			id: 1,
			method: 'getEvents',
			params: {
				startLedger: first,
				endLedger: sequence + 1,
				xdrFormat: 'json',
				filters: [{ type: 'contract', contractIds: [pool.id] }],
				pagination: { limit: pageSize }
			}
		})
	});
	const body = recordValue(await response.json());
	const result = recordValue(body.result);
	const last = Math.min(sequence, Number(result.latestLedger));
	const rows = result.events;
	if (
		!response.ok ||
		body.error ||
		!Array.isArray(rows) ||
		rows.length > pageSize ||
		!Number.isSafeInteger(last) ||
		first > last ||
		Number(result.oldestLedger) > first
	)
		throw new Error('Recent pool activity is unavailable.');
	const records = rows.map(recordValue).map((row) => {
		const { ledger, txHash, id } = row;
		if (
			row.type !== 'contract' ||
			row.contractId !== pool.id ||
			typeof id !== 'string' ||
			typeof txHash !== 'string' ||
			!/^[a-f0-9]{64}$/i.test(txHash) ||
			typeof ledger !== 'number' ||
			!Number.isSafeInteger(ledger) ||
			ledger < first ||
			ledger > last
		)
			throw new Error('Unexpected pool event.');
		return {
			id,
			ledgerSequence: ledger,
			transactionHash: txHash,
			operationId: row.operationIndex,
			inSuccessfulContractCall: row.inSuccessfulContractCall,
			topicsJson: row.topicJson,
			dataJson: row.valueJson
		};
	});
	// getEvents is ascending. A full page may end partway through a ledger;
	// do not advance the cursor past the last ledger actually returned.
	const capped = rows.length === pageSize;
	const through = capped
		? Math.max(...records.map((row) => row.ledgerSequence))
		: last;
	return {
		events: publishedEvents(pool, records).reverse(),
		last: through,
		partialThrough: capped ? through : 0
	};
}

async function attributeTransfers(
	pool: Pool,
	events: PoolEvent[],
	signal: AbortSignal
) {
	const missing = needsAttribution(pool, events);
	if (!missing.length) return;
	const ledgers = missing.map((e) => e.ledger);
	const path = buildTransferActivityPath({
		account: pool.id,
		limit: '100',
		min_ledger: String(Math.min(...ledgers)),
		max_ledger: String(Math.max(...ledgers))
	});
	const page = recordValue(await requestExplorerJson(path, signal));
	if (
		!Array.isArray(page.transfers) ||
		page.transfers.length > 100 ||
		page.nextCursor
	)
		return;
	const transfers = page.transfers.map(recordValue);
	matchTransfers(pool, missing, transfers);
}

type Page = {
	events: PoolEvent[];
	first: number;
	last: number;
	partial: boolean;
};

export type Activity = Page & {
	poolId: string;
	partialThrough: number;
};

async function indexed(
	pool: Pool,
	first: number,
	sequence: number,
	signal: AbortSignal,
	topic = ''
): Promise<Page> {
	const path = contractActivityPath(pool.id, 'events', {
		type_code: '1',
		successful: 'true',
		in_successful_contract_call: 'true',
		min_ledger: String(first),
		max_ledger: String(sequence),
		order: 'desc',
		limit: String(pageSize),
		topic
	});
	const page = await requestContractActivity(
		path,
		pool.id,
		'events',
		'',
		signal
	);
	const last = Math.min(sequence, Number(page.watermark.maximumLedger));
	const ranges = page.coverage.completedRanges;
	const partial =
		Boolean(page.nextPosition) ||
		!Array.isArray(ranges) ||
		!ranges
			.map(recordValue)
			.some(
				(r) => Number(r.firstLedger) <= first && Number(r.lastLedger) >= last
			);
	const events = publishedEvents(
		pool,
		page.rows.filter(
			(row) =>
				row.successful &&
				row.inSuccessfulContractCall &&
				Number(row.ledgerSequence) >= first &&
				Number(row.ledgerSequence) <= last
		)
	);
	return { first, last, partial, events };
}

function startLedger(pool: Pool, sequence: number, size: number) {
	if (
		!isContractAccount(pool.id) ||
		!Number.isSafeInteger(sequence) ||
		sequence < 1
	)
		throw new Error('Invalid pool or ledger.');
	return Math.max(1, sequence - size + 1);
}

async function readRange(
	pool: Pool,
	first: number,
	sequence: number,
	signal: AbortSignal,
	incremental: boolean
) {
	const liveFirst = Math.max(first, sequence - liveSize + 1);
	const preferLive = incremental && liveFirst === first;
	if (preferLive) {
		try {
			return await recentEvents(pool, first, sequence, signal);
		} catch {
			signal.throwIfAborted();
		}
	}

	const page = await indexed(pool, first, sequence, signal).catch(() => {
		signal.throwIfAborted();
		return null;
	});
	const last = Math.max(first - 1, page?.last ?? 0);
	const events = page?.events ?? [];
	const partialThrough = page?.partial && last >= first ? last : 0;
	if (!preferLive && last < sequence) {
		const start = Math.max(liveFirst, last + 1);
		try {
			const tail = await recentEvents(pool, start, sequence, signal);
			return {
				events: tail.events.concat(events),
				last: tail.last,
				partialThrough: Math.max(
					partialThrough,
					tail.partialThrough,
					start > last + 1 ? start - 1 : 0
				)
			};
		} catch (error) {
			signal.throwIfAborted();
			if (last < first) throw error;
		}
	}
	if (last < first) throw new Error('No new pool activity coverage.');
	return { events, last, partialThrough };
}

export async function loadActivity(
	pool: Pool,
	sequence: number,
	signal: AbortSignal,
	previous?: Activity
): Promise<Activity> {
	signal.throwIfAborted();
	const first = startLedger(pool, sequence, historySize);
	const prior =
		previous?.poolId === pool.id &&
		previous.first <= first &&
		previous.last >= first &&
		previous.last <= sequence
			? previous
			: undefined;
	if (prior?.last === sequence) return prior;
	const start = prior ? prior.last + 1 : first;
	const { events, last, partialThrough } = await readRange(
		pool,
		start,
		sequence,
		signal,
		!!prior
	);
	await attributeTransfers(pool, events, signal).catch(() =>
		signal.throwIfAborted()
	);
	signal.throwIfAborted();
	const seen = new Set<string>();
	const merged = checkAccounts(events)
		.concat(prior?.events ?? [])
		.filter((event) => {
			if (event.ledger < first || event.ledger > last) return false;
			const key = event.hash + ':' + event.id;
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
	// Lag can be caught up next tick. Real gaps or clipped pages stay marked
	// until they slide out of the window, even after a successful live read.
	const gap = Math.max(prior?.partialThrough ?? 0, partialThrough);
	return {
		poolId: pool.id,
		events: merged,
		first,
		last,
		partialThrough: gap,
		partial: gap >= first || last < sequence
	};
}

// Indexed supplement only: the view merges these with loadActivity's live tail.
export async function loadLiquidity(
	pool: Pool,
	sequence: number,
	signal: AbortSignal
): Promise<Page> {
	const first = startLedger(pool, sequence, 2048);
	const topics =
		pool.venue === 'aquarius'
			? ['deposit_liquidity', 'withdraw_liquidity']
			: pool.venue === 'soroswap'
				? ['deposit', 'withdraw']
				: pool.venue === 'sushi'
					? ['mint', 'burn']
					: [];
	if (!topics.length)
		return {
			events: [],
			first: startLedger(pool, sequence, historySize),
			last: sequence,
			partial: true
		};
	const results = await Promise.allSettled(
		topics.map((topic) => indexed(pool, first, sequence, signal, topic))
	);
	signal.throwIfAborted();
	const pages = results.flatMap((r) =>
		r.status === 'fulfilled' ? [r.value] : []
	);
	if (!pages.length) throw new Error('Liquidity history unavailable.');
	const last = Math.max(...pages.map((p) => p.last));
	const events = pages
		.flatMap((p) => p.events)
		.filter((e) => e.kind === 'liquidity')
		.sort((a, b) => b.ledger - a.ledger);
	const partial =
		pages.length !== topics.length ||
		pages.some(
			(p) =>
				p.partial ||
				p.last !== last ||
				p.events.some((e) => e.kind !== 'liquidity')
		);
	await attributeTransfers(pool, events, signal).catch(() =>
		signal.throwIfAborted()
	);
	return { events: checkAccounts(events), first, last, partial };
}
