// Shared by the browser and the indexer. This module has no runtime imports.
type EntityRecord = Readonly<Record<string, unknown>>;
export type HistoryPool = { id: string; venue: string; tokens: readonly { id: string }[] };
type Pool = HistoryPool;

function recordValue(value: unknown): EntityRecord {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
		? (value as EntityRecord)
		: {};
}

export type PoolEvent = {
	id: string;
	hash: string;
	ledger: number;
	label: string;
	kind: 'swap' | 'liquidity' | 'other';
	account: string | null;
	amounts: { token: string; raw: string }[];
};

function address(value: unknown): string | null {
	const id = recordValue(value).address;
	return typeof id === 'string' && /^[GC][A-Z2-7]{55}$/.test(id) ? id : null;
}

function integer(value: unknown): string {
	const raw = recordValue(value).i128;
	if (typeof raw !== 'string' || !/^-?\d{1,39}$/.test(raw)) return '';
	const n = BigInt(raw);
	return n >= -(1n << 127n) && n < 1n << 127n ? raw : '';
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

export function decode(
	pool: Pool,
	id: string,
	hash: string,
	ledger: number,
	topic: unknown,
	data: unknown
): PoolEvent {
	const topics: unknown[] = Array.isArray(topic) ? topic : [];
	const names = topics
		.map((t) => recordValue(t).symbol ?? recordValue(t).string)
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
		if (action === 'deposit' || action === 'withdraw') {
			return (
				classify(
					'liquidity',
					action === 'deposit' ? 'Deposit' : 'Withdrawal',
					address(f.get('to')),
					tokens,
					[integer(f.get('amount_0')), integer(f.get('amount_1'))]
				) ?? event
			);
		}
		if (action === 'swap') {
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

export function needsAttribution(pool: Pool, events: readonly PoolEvent[]) {
	return events.filter(
		(e) =>
			!e.account &&
			((pool.venue === 'aquarius' && e.kind === 'liquidity') ||
				(pool.venue === 'soroswap' && e.kind === 'swap'))
	);
}

export function matchTransfers(pool: Pool, missing: PoolEvent[], transfers: readonly EntityRecord[]) {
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

type Item = {
	id: string;
	hash: string;
	ledger: number;
	operationId: string | null;
	topics: unknown;
	value: unknown;
};

function parsed(value: unknown): unknown {
	if (typeof value !== 'string') return value;
	return value === 'void' ? null : JSON.parse(value);
}

// Input is sorted by event position. Each successful operation change can also appear
// in diagnostic output. Pair copies one-to-one, not by distinct amounts or transaction.
function canonical(pool: Pool, rows: readonly EntityRecord[]): Item[] {
	const remaining = new Map<string, number>();
	const seen = new Set<string>();
	const candidates = [];
	for (const r of rows) {
		if (
			(r.contractId != null && r.contractId !== pool.id) ||
			r.successful === false ||
			r.inSuccessfulContractCall === false ||
			(r.typeCode != null && Number(r.typeCode) !== 1)
		)
			continue;
		const ledger = Number(r.ledgerSequence);
		const hash = r.transactionHash;
		if (
			typeof hash !== 'string' ||
			!/^[a-f0-9]{64}$/i.test(hash) ||
			!Number.isSafeInteger(ledger) ||
			ledger < 1 ||
			typeof r.id !== 'string' ||
			!r.id
		)
			throw new Error('Missing event identity.');
		const identity = hash + ':' + r.id;
		if (seen.has(identity)) continue;
		seen.add(identity);
		const operationId = r.operationId == null || r.operationId === '' ? null : String(r.operationId);
		const item = {
			id: r.id,
			hash,
			ledger,
			operationId,
			topics: parsed(r.topicsJson),
			value: parsed(r.dataJson)
		};
		const key = JSON.stringify([hash, ledger, item.topics, item.value]);
		if (operationId !== null) remaining.set(key, (remaining.get(key) ?? 0) + 1);
		candidates.push({ key, item });
	}
	const events: Item[] = [];
	for (const { item, key } of candidates) {
		const count = remaining.get(key) ?? 0;
		if (item.operationId === null && count > 0) {
			remaining.set(key, count - 1);
			continue;
		}
		events.push(item);
	}
	return events;
}

function decoded(pool: Pool, item: Item) {
	return decode(pool, item.id, item.hash, item.ledger, item.topics, item.value);
}

function phoenixKey(item: Item | undefined) {
	const topics: unknown[] = Array.isArray(item?.topics) ? item.topics : [];
	return recordValue(topics[0]).string === 'swap' ? recordValue(topics[1]).string : null;
}

// Phoenix posts one event per field. Never combine calls across operation boundaries.
// Both descending browser pages and ascending index input are supported.
function phoenix(pool: Pool, items: Item[]) {
	const events: PoolEvent[] = [];
	for (let i = 0; i < items.length; i++) {
		const item = items[i];
		if (!item) continue;
		const reverse = phoenixKey(item) === 'return_amount';
		if (reverse || phoenixKey(item) === 'sender') {
			const parts = items.slice(i, i + 6);
			if (reverse) parts.reverse();
			const sequence = [
				'sender',
				'sell_token',
				'offer_amount',
				'actual received amount',
				'buy_token',
				'return_amount'
			];
			if (
				parts.length === sequence.length &&
				parts.every(
					(p, j) =>
						p.hash === item.hash && p.operationId === item.operationId && phoenixKey(p) === sequence[j]
				)
			) {
				const input = address(parts[1]?.value),
					output = address(parts[4]?.value);
				const amount = integer(parts[3]?.value),
					received = integer(parts[5]?.value);
				if (
					input &&
					output &&
					input !== output &&
					[input, output].every((id) => pool.tokens.some((t) => t.id === id)) &&
					amount &&
					received &&
					!amount.startsWith('-') &&
					!received.startsWith('-')
				) {
					events.push({
						...decoded(pool, item),
						id: parts[0]?.id ?? item.id,
						kind: 'swap',
						label: 'Swap',
						account: address(parts[0]?.value),
						amounts: [
							{ token: input, raw: amount },
							{ token: output, raw: received }
						]
					});
					i += parts.length - 1;
					continue;
				}
			}
		}
		events.push(decoded(pool, item));
	}
	return events;
}

export function publishedEvents(pool: Pool, rows: readonly EntityRecord[]): PoolEvent[] {
	const items = canonical(pool, rows);
	return pool.venue === 'phoenix' ? phoenix(pool, items) : items.map((item) => decoded(pool, item));
}

export type HistoricalSwap = {
	pool: string;
	venue: string;
	kind: 'swap';
	id: string;
	hash: string;
	ledger: number;
	operationId: string | null;
	account: string | null;
	token: string;
	raw: string;
	outputToken: string;
	outputRaw: string;
};

/** Pass ordered rows for one pool, grouping whole transactions into each batch.
 * Optional token transfers identify an input payer when the event gives only a recipient. */
export function decodeHistory(
	pool: HistoryPool,
	rows: readonly EntityRecord[],
	transfers: readonly EntityRecord[] = []
): HistoricalSwap[] {
	const events = publishedEvents(pool, rows);
	if (transfers.length) matchTransfers(pool, needsAttribution(pool, events), transfers);
	const ids = new Map(rows.map((r) => [String(r.transactionHash) + ':' + String(r.id), r.operationId]));
	const swaps: HistoricalSwap[] = [];
	for (const e of events) {
		const [input, output] = e.amounts;
		if (e.kind !== 'swap' || !input || !output) continue;
		const operation = ids.get(e.hash + ':' + e.id);
		swaps.push({
			pool: pool.id,
			venue: pool.venue,
			kind: 'swap',
			id: e.id,
			hash: e.hash,
			ledger: e.ledger,
			operationId: operation == null || operation === '' ? null : String(operation),
			account: e.account,
			token: input.token,
			raw: input.raw,
			outputToken: output.token,
			outputRaw: output.raw
		});
	}
	return swaps;
}
