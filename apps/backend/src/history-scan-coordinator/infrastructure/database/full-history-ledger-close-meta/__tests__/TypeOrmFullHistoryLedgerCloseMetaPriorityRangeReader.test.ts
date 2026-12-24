import { fullHistoryLedgerCloseMetaRange as range, fullHistoryLedgerCloseMetaSha256Digest as digest } from '../../../../domain/full-history-ledger-close-meta/FullHistoryLedgerCloseMetaBatch.js';
import {
	selectLatestPriorityRange as select,
	TypeOrmFullHistoryLedgerCloseMetaPriorityRangeReader as Reader
} from '../TypeOrmFullHistoryLedgerCloseMetaPriorityRangeReader.js';
import { FullHistoryCurrentRecoveryRangeReader, parseCurrentRecoveryRange } from '../FullHistoryCurrentRecoveryRange.js';

describe('TypeOrmFullHistoryLedgerCloseMetaPriorityRangeReader', () => {
	it('recovers a fixed outage beyond both age windows and resumes from committed ranges', async () => {
		const scope = { startLedger: 66_149_460, endLedger: 66_155_735 };
		const stored: [number, number][] = [[3, scope.startLedger - 1], [scope.endLedger + 1, 66_300_000]];
		const db = recoveryDatabase(stored);
		let reader = new Reader(db, scope);
		const config = { ...options(), maximumLedgerCount: 128, typedShardLedgerCount: 128,
			minimumPriorityLedger: 66_135_030, minimumPriorityEndLedger: 66_195_905, latestAvailableLedger: 66_200_000 };
		const selected = [];
		for (let i = 0; i < 100; i++) {
			const next = await reader.readNextRange(config);
			if (next === null) break;
			expect(await reader.readNextRange(config)).toEqual(next); // Failed attempt did not advance.
			selected.push(next);
			stored.push([next.startSequence, next.endSequence]);
			reader = new Reader(db, scope); // Restart, with only the committed catalog retained.
		}
		expect(selected[0]?.startSequence).toBe(scope.startLedger);
		expect(selected.at(-1)?.endSequence).toBe(scope.endLedger);
		expect(selected.reduce((count, row) => count + row.ledgerCount, 0)).toBe(6276);
		expect(selected.map(row => row.ledgerCount)).toEqual([...Array(48).fill(128), 68, 64]);
		for (const row of selected) expect(row.ledgerCount).toBeGreaterThanOrEqual(64);
	});

	it('covers the measured 6276-ledger outage when recent recovery meets it from above', async () => {
		const scope = { startLedger: 66_149_460, endLedger: 66_155_735 };
		const stored: [number, number][] = [[3, scope.startLedger - 1], [scope.endLedger + 1, 66_300_000]];
		const config = { ...options(), maximumLedgerCount: 128, typedShardLedgerCount: 128,
			minimumPriorityLedger: 66_135_030, latestAvailableLedger: 66_200_000 };
		const low = new FullHistoryCurrentRecoveryRangeReader(recoveryDatabase(stored), scope);
		const captured = [];
		for (let turn = 0; turn < 100; turn++) {
			const next = turn % 2 === 0 ? select({ startSequence: scope.startLedger, endSequence: scope.endLedger },
				stored.map(([startSequence, endSequence]) => ({ startSequence, endSequence })), config)
				: await low.read(config);
			if (next === null) break;
			expect(next.ledgerCount).toBeGreaterThanOrEqual(64);
			expect(next.ledgerCount).toBeLessThanOrEqual(128);
			expect(stored.every(([start, end]) => next.endSequence < start || next.startSequence > end)).toBe(true);
			stored.push([next.startSequence, next.endSequence]);
			captured.push(next);
		}
		captured.sort((a, b) => a.startSequence - b.startSequence);
		expect(captured.reduce((sum, row) => sum + row.ledgerCount, 0)).toBe(6276);
		expect(captured[0]?.startSequence).toBe(scope.startLedger);
		expect(captured.at(-1)?.endSequence).toBe(scope.endLedger);
		for (let i = 1; i < captured.length; i++) expect(captured[i]!.startSequence).toBe(captured[i - 1]!.endSequence + 1);
		expect(await low.read(config)).toBeNull();
	});

	it('finishes tip work before offering the finite outage range', async () => {
		const scope = { startLedger: 1500, endLedger: 1627 };
		const stored: [number, number][] = [[3, 1499], [1628, 9872]];
		const config = { ...options(), latestAvailableLedger: 10000, minimumPriorityLedger: 1000,
			minimumPriorityEndLedger: 5905, maximumLedgerCount: 128, typedShardLedgerCount: 128 };
		const reader = new Reader(recoveryDatabase(stored), scope);
		expect(await reader.readNextRange(config)).toEqual(range(9873, 10000));
		stored.push([9873, 10000]);
		expect(await reader.readNextRange(config)).toEqual(range(1500, 1627));
		expect(await new Reader(recoveryDatabase(stored)).readNextRange(config)).toBeNull();
	});

	it('bounds catalog scans to 128 rows and resumes scanning a completed prefix', async () => {
		const scope = { startLedger: 1000, endLedger: 1000 + 130 * 64 - 1 };
		const stored: [number, number][] = [[scope.endLedger + 1, 100000]];
		for (let i = 0; i < 129; i++) stored.push([1000 + i * 64, 1063 + i * 64]);
		const reader = new Reader(recoveryDatabase(stored), scope);
		const config = { ...options(), latestAvailableLedger: 100000, minimumPriorityLedger: 1000,
			minimumPriorityEndLedger: 95905, maximumLedgerCount: 128, typedShardLedgerCount: 128 };
		expect(await reader.readNextRange(config)).toBeNull();
		expect(await reader.readNextRange(config)).toEqual(range(scope.endLedger - 63, scope.endLedger));
	});

	it('does not hide an outage fragment smaller than the existing minimum shard', async () => {
		const scope = { startLedger: 1500, endLedger: 1627 };
		const reader = new Reader(recoveryDatabase([[3, 1499], [1563, 10000]]), scope);
		await expect(reader.readNextRange({ ...options(), latestAvailableLedger: 10000,
			minimumPriorityLedger: 1000, minimumPriorityEndLedger: 5905,
			maximumLedgerCount: 128, typedShardLedgerCount: 128 })).rejects.toThrow('below the minimum shard');
	});

	it.each(['{}', '{"startLedger":1,"endLedger":100}', '{"startLedger":1000,"endLedger":1062}',
		'{"startLedger":1000,"endLedger":1127,"expiresAt":"later"}', '{"startLedger":1000,"endLedger":4294967296}'])('rejects invalid recovery scope %s', value => {
		expect(() => parseCurrentRecoveryRange(value, 1000)).toThrow();
	});

	it('requires an explicit standing-source scope with no age expiry', () => {
		expect(parseCurrentRecoveryRange(undefined)).toBeUndefined();
		expect(() => parseCurrentRecoveryRange('{"startLedger":1000,"endLedger":1127}')).toThrow();
		expect(parseCurrentRecoveryRange('{"startLedger":1000,"endLedger":1127}', 1000))
			.toEqual({ startLedger: 1000, endLedger: 1127 });
	});

	it('uses the actual source head, never a stale canonical watermark', async () => {
		const f = fixture();
		await expect(f.reader.readNextRange(options())).resolves.toEqual(range(64979075, 64987266));
		expect(f.query).toHaveBeenCalledTimes(1);
		expect(f.query.mock.calls[0]?.[0]).not.toMatch(/full_history_watermark|count\(\*\)/);
		expect(f.query.mock.calls[0]?.[1]).toEqual([
			Buffer.from('22'.repeat(32), 'hex'), 64987266 - 17280 + 1, 64987266
		]);
	});

	it('repairs a recent gap outside the old two-batch window', async () => {
		const f = fixture([[3, 10000], [12953, 15000]]);
		await expect(f.reader.readNextRange({
			...options(), durableNextLedger: 10001, latestAvailableLedger: 15000, maximumLedgerCount: 1024
		})).resolves.toEqual(range(11929, 12952));
		expect(f.query.mock.calls[0]?.[1]?.[1]).toBe(3);
	});

	it('newest unregistered source range has priority', async () => {
		const f = fixture([[3, 10000]]);
		await expect(f.reader.readNextRange({
			...options(), latestAvailableLedger: 15000, maximumLedgerCount: 1024
		})).resolves.toEqual(range(13977, 15000));
	});

	it('bounds the temporary current window without changing source alignment or querying an absent frontier', async () => {
		const f = fixture();
		await expect(f.reader.readNextRange({ ...options(), minimumPriorityLedger: 64987267 }))
			.resolves.toBeNull();
		expect(f.query).not.toHaveBeenCalled();
		await expect(f.reader.readNextRange({ ...options(), minimumPriorityLedger: 64987100 }))
			.resolves.toEqual(range(64987100, 64987266));
		expect(f.query.mock.calls[0]?.[1]?.[1]).toBe(64987100);
		await expect(f.reader.readNextRange({ ...options(), minimumPriorityLedger: Number.NaN }))
			.rejects.toThrow(/minimumPriorityLedger/);
	});

	it('checks the publisher end floor after preserving a complete historical remainder', async () => {
		const f = fixture([[3, 5902], [6033, 10000]]);
		const current = { ...options(), durableNextLedger: 5903, latestAvailableLedger: 10000,
			maximumLedgerCount: 128, sourceBatchLedgerCount: 2, typedShardLedgerCount: 128 };
		await expect(f.reader.readNextRange({ ...current, minimumPriorityEndLedger: 5905 }))
			.resolves.toEqual(range(5967, 6032));
		expect(f.query.mock.calls[0]?.[1]?.[1]).toBe(3);
		await expect(f.reader.readNextRange({ ...current, minimumPriorityEndLedger: 6032 }))
			.resolves.toEqual(range(5967, 6032));
		await expect(f.reader.readNextRange({ ...current, minimumPriorityEndLedger: 6033 }))
			.resolves.toBeNull();
		const remainder = fixture([[3, 5902], [5967, 6032], [6033, 10000]]);
		await expect(remainder.reader.readNextHistoricalRange(current)).resolves.toEqual(range(5903, 5966));
	});

	it.each([1089, 1090])('requires 64 ledgers in a current tail at head %i', async latestAvailableLedger => {
		const f = fixture([[3, 1026]]);
		await expect(f.reader.readNextRange({
			...options(), latestAvailableLedger, maximumLedgerCount: 1024
		})).resolves.toEqual(latestAvailableLedger === 1090 ? range(1027, 1090) : null);
	});

	it('does not schedule an already registered current window', async () => {
		await expect(fixture([[3, 15000]]).reader.readNextRange({
			...options(), latestAvailableLedger: 15000, maximumLedgerCount: 1024
		})).resolves.toBeNull();
	});

	it('fills newest bounded gaps without overlap or an undersized remainder', () => {
		const bounds = { startSequence: 63379136, endSequence: 63388991 };
		const newest = select(bounds, [], options());
		expect(newest).toEqual(range(63380800, 63388991));
		const previous = select(bounds, [newest!], options());
		expect(previous).toEqual(range(63379136, 63380799));
		expect(select(bounds, [newest!, previous!], options())).toBeNull();
		expect(select({ startSequence: 3, endSequence: 1032 }, [], {
			...options(), maximumLedgerCount: 1024
		})).toEqual(range(67, 1032));
	});

	it('preserves whole source-batch alignment', () => {
		expect(select({ startSequence: 1000, endSequence: 2100 }, [], {
			...options(), maximumLedgerCount: 1024, sourceBatchLedgerCount: 64
		})).toEqual(range(1027, 2050));
	});

	it('historical selection stops before an already committed interval', async () => {
		const f = fixture([[1027, 1090]]);
		await expect(f.reader.readNextHistoricalRange({
			...options(), latestAvailableLedger: 1090, maximumLedgerCount: 1024
		})).resolves.toEqual(range(3, 1026));
	});

	it.each([1028, 1090])('historical lookahead leaves a full minimum before %i', async nextStart => {
		const f = fixture([[nextStart, nextStart + 1023]]);
		const selected = await f.reader.readNextHistoricalRange({
			...options(), latestAvailableLedger: nextStart + 1023, maximumLedgerCount: 1024
		});
		expect(selected?.startSequence).toBe(3);
		expect(nextStart - selected!.endSequence - 1).toBe(64);
		expect(selected!.ledgerCount).toBeGreaterThanOrEqual(64);
	});

	it('fails closed if the durable watermark overlaps a stored batch', async () => {
		await expect(fixture([[3, 100]]).reader.readNextHistoricalRange(options()))
			.rejects.toThrow(/overlaps a committed batch; reload source state/);
	});

	it('fails closed on an unpublished historical interval below the minimum', async () => {
		await expect(fixture([[66, 200]]).reader.readNextHistoricalRange(options()))
			.rejects.toThrow(/below the minimum shard size/);
	});

	it.each([NaN, Infinity, 0, 2, 3.1])('rejects invalid source head %s before querying', async latestAvailableLedger => {
		const f = fixture();
		await expect(f.reader.readNextRange({ ...options(), latestAvailableLedger })).rejects.toThrow(/available range/);
		expect(f.query).not.toHaveBeenCalled();
	});
});

function options() {
	return {
		durableNextLedger: 3, firstAvailableLedger: 3, latestAvailableLedger: 64987266,
		maximumLedgerCount: 8192, networkPassphraseHash: digest('22'.repeat(32)),
		sourceBatchLedgerCount: 1, typedShardLedgerCount: 1024
	};
}

function fixture(ranges: readonly (readonly [number, number])[] = []) {
	const query = jest.fn(async (_sql: string, _parameters?: unknown[]) =>
		ranges.map(([start, end]) => ({ startLedger: String(start), endLedger: String(end) })));
	return { query, reader: new Reader({ query: async <T>(sql: string, parameters?: unknown[]) =>
		await query(sql, parameters) as T }) };
}

function recoveryDatabase(stored: readonly [number, number][]) {
	return { query: async <T>(sql: string, parameters?: unknown[]) => {
		const recovery = sql.includes('limit 128');
		if (recovery) expect(sql).not.toMatch(/17_?280|4096|updated_at|processed_at/);
		const from = Number(parameters?.[1]), to = Number(parameters?.[2]);
		const rows = stored.filter(([start, end]) => end >= from && start <= to)
			.sort((a, b) => a[0] - b[0]);
		return (recovery ? rows.slice(0, 128) : rows).map(([start, end]) => ({
			startLedger: String(start), endLedger: String(end)
		})) as T;
	} };
}
