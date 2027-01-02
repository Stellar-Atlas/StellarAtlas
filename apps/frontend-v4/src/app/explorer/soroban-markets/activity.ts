import { recordValue, requestExplorerJson, type EntityRecord } from '../../../api/explorer-analytics';
import { contractActivityPath, requestContractActivity } from '../../../api/explorer-contract-activity';
import { buildTransferActivityPath } from '../../../api/transfer-activity';
import { isClassicAccount, isContractAccount } from '../../../domain/classic-account';
import type { Pool } from './use-reserves';

export type PoolEvent = {
	id: string;
	hash: string;
	ledger: number;
	label: string;
	kind: 'swap' | 'liquidity' | 'other';
	account: string | null;
	amounts: { token: string; raw: string }[];
};

const historySize = 256;
const pageSize = 200;

function address(value: unknown): string | null {
	const id = recordValue(value).address;
	return typeof id === 'string' && (isClassicAccount(id) || isContractAccount(id)) ? id : null;
}

function integer(value: unknown): string {
	const raw = recordValue(value).i128;
	return typeof raw === 'string' && /^-?\d{1,39}$/.test(raw) ? raw : '';
}

function unsigned(value: unknown): string {
	const raw = recordValue(value).u128;
	return typeof raw === 'string' && /^\d{1,39}$/.test(raw) && BigInt(raw) < 1n << 128n ? raw : '';
}

function fields(data: unknown) {
	const entries = recordValue(data).map;
	const result = new Map<string, unknown>();
	if (Array.isArray(entries)) {
		for (const entry of entries.map(recordValue)) {
			const key = recordValue(entry.key).symbol;
			if (typeof key === 'string') result.set(key, entry.val);
		}
	}
	return result;
}

function decode(
	pool: Pool,
	id: string,
	hash: string,
	ledger: number,
	topic: unknown,
	data: unknown
): PoolEvent {
	const topics: unknown[] = Array.isArray(topic) ? topic : [];
	const names = topics
		.map((t) => recordValue(t).symbol)
		.filter((s): s is string => typeof s === 'string');
	const event: PoolEvent = {
		id,
		hash,
		ledger,
		label: names.join(' · ') || 'Contract event',
		kind: 'other',
		account: null,
		amounts: []
	};
	function classify(
		kind: 'swap' | 'liquidity',
		label: string,
		account: string | null,
		tokens: (string | null)[],
		amounts: string[]
	) {
		const pairs: PoolEvent['amounts'] = [];
		if (new Set(tokens).size !== tokens.length || tokens.length < 2 || amounts.length !== tokens.length)
			return;
		for (const [i, token] of tokens.entries()) {
			const raw = amounts[i];
			if (!token || !pool.tokens.some((t) => t.id === token) || !raw || raw.startsWith('-')) return;
			pairs.push({ token, raw });
		}
		return { ...event, kind, label, account, amounts: pairs };
	}

	const [name, action] = names;
	const vec = recordValue(data).vec;
	if (pool.venue === 'aquarius' && Array.isArray(vec)) {
		const tokens = topics.slice(1).map(address);
		if (name === 'trade' && tokens.length === 3 && vec.length === 3) {
			return (
				classify('swap', 'Swap', tokens[2] ?? null, tokens.slice(0, 2), vec.slice(0, 2).map(integer)) ??
				event
			);
		}
		if (
			(name === 'deposit_liquidity' || name === 'withdraw_liquidity') &&
			tokens.length === pool.tokens.length
		) {
			// The first value is LP shares, not an underlying token amount.
			return (
				classify(
					'liquidity',
					name === 'deposit_liquidity' ? 'Deposit' : 'Withdrawal',
					null,
					tokens,
					vec.slice(1).map(integer)
				) ?? event
			);
		}
	}
	if (pool.venue === 'comet' && name === 'POOL' && action === 'swap') {
		const f = fields(data);
		return (
			classify(
				'swap',
				'Swap',
				address(f.get('caller')),
				[address(f.get('token_in')), address(f.get('token_out'))],
				[integer(f.get('token_amount_in')), integer(f.get('token_amount_out'))]
			) ?? event
		);
	}
	if (pool.venue === 'soroswap' && recordValue(topics[0]).string === 'SoroswapPair') {
		const f = fields(data);
		const tokens = pool.tokens.map((t) => t.id);
		if (name === 'deposit' || name === 'withdraw') {
			return (
				classify(
					'liquidity',
					name === 'deposit' ? 'Deposit' : 'Withdrawal',
					address(f.get('to')),
					tokens,
					[integer(f.get('amount_0')), integer(f.get('amount_1'))]
				) ?? event
			);
		}
		if (name === 'swap') {
			// "to" is the output recipient. Only transfers can identify the payer.
			const x = integer(f.get('amount_0_in')),
				y = integer(f.get('amount_1_in'));
			const a = integer(f.get('amount_0_out')),
				b = integer(f.get('amount_1_out'));
			if (x !== '0' && y === '0' && a === '0' && b !== '0')
				return classify('swap', 'Swap', null, tokens, [x, b]) ?? event;
			if (x === '0' && y !== '0' && a !== '0' && b === '0')
				return classify('swap', 'Swap', null, tokens.reverse(), [y, a]) ?? event;
		}
	}
	if (pool.venue === 'sushi' && (name === 'mint' || name === 'burn')) {
		const f = fields(data);
		// Burn accrues tokens to the position; collection is a separate event.
		return (
			classify(
				'liquidity',
				name === 'mint' ? 'Mint' : 'Burn',
				address(f.get('owner')),
				pool.tokens.map((t) => t.id),
				[unsigned(f.get('amount0')), unsigned(f.get('amount1'))]
			) ?? event
		);
	}
	if (pool.venue === 'sushi' && name === 'swap') {
		const f = fields(data);
		const tokens = pool.tokens.map((t) => t.id);
		const values = [integer(f.get('amount0')), integer(f.get('amount1'))];
		// Pool deltas: positive is what entered the pool, negative what left.
		if (values.filter((v) => v.startsWith('-')).length !== 1) return event;
		if (values[0]?.startsWith('-')) {
			values.reverse();
			tokens.reverse();
		}
		return (
			classify(
				'swap',
				'Swap',
				address(f.get('sender')),
				tokens,
				values.map((v) => v.replace(/^-/, ''))
			) ?? event
		);
	}
	return event;
}

// A published operation event can also have a transaction-level diagnostic
// copy. Remove only paired copies, preserving repeated identical operations.
function publishedEvents(pool: Pool, rows: readonly EntityRecord[]): PoolEvent[] {
	const entries = rows.map((row) => ({
		row,
		key: JSON.stringify([row.transactionHash, row.topicsJson, row.dataJson])
	}));
	const paired = new Map<string, number>();
	for (const { row, key } of entries) {
		if (row.operationId != null) paired.set(key, (paired.get(key) ?? 0) + 1);
	}
	const events: PoolEvent[] = [];
	for (const { row, key } of entries) {
		const remaining = paired.get(key) ?? 0;
		if (row.operationId == null && remaining > 0) {
			paired.set(key, remaining - 1);
			continue;
		}
		events.push(
			decode(
				pool,
				String(row.id),
				String(row.transactionHash),
				Number(row.ledgerSequence),
				JSON.parse(String(row.topicsJson)),
				row.dataJson === 'void' ? null : JSON.parse(String(row.dataJson))
			)
		);
	}
	return events;
}

async function recentEvents(pool: Pool, first: number, sequence: number, signal: AbortSignal) {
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
	const events = rows.map(recordValue).map((row) => {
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
		return decode(pool, id, txHash, ledger, row.topicJson, row.valueJson);
	});
	return {
		events: events.reverse(),
		last,
		partial: last !== sequence || rows.length === pageSize
	};
}

async function attributeTransfers(pool: Pool, events: PoolEvent[], signal: AbortSignal) {
	const missing = events.filter(
		(e) =>
			!e.account &&
			((pool.venue === 'aquarius' && e.kind === 'liquidity') ||
				(pool.venue === 'soroswap' && e.kind === 'swap'))
	);
	if (!missing.length) return;
	const ledgers = missing.map((e) => e.ledger);
	const path = buildTransferActivityPath({
		account: pool.id,
		limit: '100',
		min_ledger: String(Math.min(...ledgers)),
		max_ledger: String(Math.max(...ledgers))
	});
	const page = recordValue(await requestExplorerJson(path, signal));
	if (!Array.isArray(page.transfers) || page.transfers.length > 100 || page.nextCursor) return;
	const transfers = page.transfers.map(recordValue);
	for (const event of missing) {
		const required = event.kind === 'swap' ? event.amounts.slice(0, 1) : event.amounts;
		const parties = required
			.filter((a) => BigInt(a.raw) !== 0n)
			.map(({ token, raw }) => {
				// Deposits can refund change. Compare net flows, never the signer.
				const net = new Map<string, bigint>();
				for (const row of transfers) {
					const { from, to, amountRaw } = row;
					if (
						row.ledgerSequence !== event.ledger ||
						row.transactionHash !== event.hash ||
						row.contractId !== token ||
						row.eventTopic !== 'transfer' ||
						typeof amountRaw !== 'string' ||
						!/^\d{1,39}$/.test(amountRaw)
					)
						continue;
					const party = address({
						address: to === pool.id ? from : from === pool.id ? to : null
					});
					if (party)
						net.set(party, (net.get(party) ?? 0n) + (to === pool.id ? 1n : -1n) * BigInt(amountRaw));
				}
				const expected = BigInt(raw) * (event.label === 'Withdrawal' ? -1n : 1n);
				const matches = [...net].filter(([, delta]) => delta === expected);
				return matches.length === 1 ? matches[0]?.[0] : null;
			});
		if (parties.length && new Set(parties).size === 1) event.account = parties[0] ?? null;
	}
}

type Activity = {
	events: PoolEvent[];
	first: number;
	last: number;
	partial: boolean;
};

async function indexed(
	pool: Pool,
	first: number,
	sequence: number,
	signal: AbortSignal,
	topic = ''
): Promise<Activity> {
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
	const page = await requestContractActivity(path, pool.id, 'events', '', signal);
	const last = Math.min(sequence, Number(page.watermark.maximumLedger));
	const ranges = page.coverage.completedRanges;
	const partial =
		Boolean(page.nextPosition) ||
		!Array.isArray(ranges) ||
		!ranges.map(recordValue).some((r) => Number(r.firstLedger) <= first && Number(r.lastLedger) >= last);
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
	if (!isContractAccount(pool.id) || !Number.isSafeInteger(sequence) || sequence < 1)
		throw new Error('Invalid pool or ledger.');
	return Math.max(1, sequence - size + 1);
}

export async function loadActivity(
	pool: Pool,
	sequence: number,
	signal: AbortSignal
): Promise<Activity> {
	const first = startLedger(pool, sequence, historySize);
	let events: PoolEvent[] = [];
	let last = first - 1;
	let partial = true;
	try {
		({ events, last, partial } = await indexed(pool, first, sequence, signal));
	} catch {
		signal.throwIfAborted();
	}

	if (last < sequence) {
		// The public node currently retains 128 closes. Never re-read the
		// published interval; leave a visible coverage gap if it is older.
		const start = Math.max(first, last + 1, sequence - 119);
		try {
			const tail = await recentEvents(pool, start, sequence, signal);
			partial ||= tail.partial || start > last + 1;
			events = tail.events.concat(events);
			last = tail.last;
		} catch (error) {
			signal.throwIfAborted();
			if (last < first) throw error;
			partial = true;
		}
	}
	await attributeTransfers(pool, events, signal).catch(() => signal.throwIfAborted());
	return { events, first, last, partial };
}

// Indexed supplement only: the view merges these with loadActivity's live tail.
export async function loadLiquidity(
	pool: Pool,
	sequence: number,
	signal: AbortSignal
): Promise<Activity> {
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
	const pages = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
	if (!pages.length) throw new Error('Liquidity history unavailable.');
	const last = Math.max(...pages.map((p) => p.last));
	const events = pages
		.flatMap((p) => p.events)
		.filter((e) => e.kind === 'liquidity')
		.sort((a, b) => b.ledger - a.ledger);
	const partial =
		pages.length !== topics.length ||
		pages.some((p) => p.partial || p.last !== last || p.events.some((e) => e.kind !== 'liquidity'));
	await attributeTransfers(pool, events, signal).catch(() => signal.throwIfAborted());
	return { events, first, last, partial };
}
