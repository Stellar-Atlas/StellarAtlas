import { parseFullHistoryLedgerCloseMetaServiceConfig } from '../FullHistoryLedgerCloseMetaServiceConfig.js';
import { selectsCompactLedgerEntryChanges } from '../../../full-history-ledger-close-meta/FullHistoryLedgerEntryCompactSelection.js';

describe('parseFullHistoryLedgerCloseMetaServiceConfig', () => {
	it('requires an explicit digest-only projection opt-in', () => {
		const read = (value?: string) => parseFullHistoryLedgerCloseMetaServiceConfig({
			...environment(), FULL_HISTORY_LEDGER_CLOSE_META_DIGEST_ONLY_PROJECTIONS: value
		}).digestOnlyProjections;
		expect(read()).toBe(false);
		expect(read('false')).toBe(false);
		expect(read('true')).toBe(true);
		for (const value of ['', '1', 'TRUE', 'true\n']) {
			expect(() => read(value)).toThrow('digest-only projections must equal true or false');
		}
	});

	it('opts only new plans into compact format with a strict default-false flag', () => {
		for (const [value, expected] of [[undefined, false], ['false', false], ['true', true]] as const) {
			const config = parseFullHistoryLedgerCloseMetaServiceConfig({ ...environment(),
				FULL_HISTORY_LEDGER_CLOSE_META_COMPACT_NEW_PLANS: value,
				FULL_HISTORY_LEDGER_CLOSE_META_COMPACT_FIRST_LEDGER: '53312000',
				FULL_HISTORY_LEDGER_CLOSE_META_COMPACT_LAST_LEDGER: '53312127'
			});
			expect(config.compactNewPlans).toBe(expected);
			expect(config.compactLedgerEntryChanges).toEqual({ startLedger: 53312000, endLedger: 53312127 });
		}
		for (const value of ['', 'TRUE', '1', 'true\n']) {
			expect(() => parseFullHistoryLedgerCloseMetaServiceConfig({ ...environment(),
				FULL_HISTORY_LEDGER_CLOSE_META_COMPACT_NEW_PLANS: value
			})).toThrow('compact new plans must equal true or false');
		}
	});

	it('keeps compact output default-off and selects the same exact shard after restart', () => {
		const range = { startLedger: 53_312_000, endLedger: 53_312_127 };
		const values = { ...environment(),
			FULL_HISTORY_LEDGER_CLOSE_META_COMPACT_FIRST_LEDGER: String(range.startLedger),
			FULL_HISTORY_LEDGER_CLOSE_META_COMPACT_LAST_LEDGER: String(range.endLedger)
		};
		expect(parseFullHistoryLedgerCloseMetaServiceConfig(environment()).compactLedgerEntryChanges).toBeUndefined();
		expect(selectsCompactLedgerEntryChanges(undefined, range)).toBe(false);
		for (let restart = 0; restart < 2; restart += 1) {
			const selection = parseFullHistoryLedgerCloseMetaServiceConfig(values).compactLedgerEntryChanges;
			expect(selection).toEqual(range);
			expect(Object.isFrozen(selection)).toBe(true);
			expect(selectsCompactLedgerEntryChanges(selection, range)).toBe(true);
			expect(selectsCompactLedgerEntryChanges(selection, { startLedger: 53_312_128, endLedger: 53_312_255 })).toBe(false);
			expect(() => selectsCompactLedgerEntryChanges(selection, { ...range, endLedger: 53_312_063 })).toThrow(/exact configured shard range/);
		}
		for (const overrides of [
			{ FULL_HISTORY_LEDGER_CLOSE_META_COMPACT_FIRST_LEDGER: undefined },
			{ FULL_HISTORY_LEDGER_CLOSE_META_COMPACT_LAST_LEDGER: undefined },
			{ FULL_HISTORY_LEDGER_CLOSE_META_COMPACT_FIRST_LEDGER: '0' },
			{ FULL_HISTORY_LEDGER_CLOSE_META_COMPACT_FIRST_LEDGER: '53312128' },
			{ FULL_HISTORY_LEDGER_CLOSE_META_COMPACT_LAST_LEDGER: '4294967296' },
			{ FULL_HISTORY_LEDGER_CLOSE_META_COMPACT_FIRST_LEDGER: '53312000\n' }
		]) {
			expect(() => parseFullHistoryLedgerCloseMetaServiceConfig({ ...values, ...overrides })).toThrow(/Compact ledger-entry changes/);
		}
	});

	it('uses the bounded production resource and storage defaults', () => {
		const config = parseFullHistoryLedgerCloseMetaServiceConfig(environment());

		expect(config).toEqual(
			expect.objectContaining({
				cycleLedgerCount: 1_024,
				fetchConcurrency: 12,
				ingressBytesPerSecond: 187_500_000,
				lastAvailableLedger: null,
				processingConcurrency: 1,
				publicationStagingRoot: null,
				temporaryInputRoot: '/dev/shm/stellaratlas-full-history-etl',
				typedOutputRoot: '/home/observe/stellarbeat-data/full-history/typed',
				typedShardLedgerCount: 1_024
			})
		);
		expect(config.minimumFreeBytes).toBe(50_000_000_000n);
		expect(config.minimumFreeBasisPoints).toBe(0);
		expect(config.maximumStoredBytes).toBe(40n * 1_024n ** 4n);
	});

	it('accepts a disjoint absolute publication staging root', () => {
		const config = parseFullHistoryLedgerCloseMetaServiceConfig({
			...environment(),
			FULL_HISTORY_LEDGER_CLOSE_META_PUBLICATION_STAGING_ROOT:
				'/mnt/stellaratlas-archive-spool/full-history-etl'
		});

		expect(config.publicationStagingRoot).toBe(
			'/mnt/stellaratlas-archive-spool/full-history-etl'
		);
	});

	it('wires a complete finite current allowance only with current priority enabled', () => {
		const values = {
			...environment(),
			FULL_HISTORY_LEDGER_CLOSE_META_CURRENT_CAPACITY_MIN_LEDGER: '1000',
			FULL_HISTORY_LEDGER_CLOSE_META_CURRENT_CAPACITY_RESERVE_BORROW_BYTES: '549755813888',
			FULL_HISTORY_LEDGER_CLOSE_META_CURRENT_CAPACITY_EXPIRES_AT: new Date(Date.now() + 3_600_000).toISOString()
		};
		expect(() => parseFullHistoryLedgerCloseMetaServiceConfig(values)).toThrow(/requires prioritize current/);
		const config = parseFullHistoryLedgerCloseMetaServiceConfig({ ...values,
			FULL_HISTORY_LEDGER_CLOSE_META_PRIORITIZE_CURRENT: 'true' });
		expect(config.currentCapacityAllowance?.minimumLedger).toBe(1000);
		expect(config.currentCapacityAllowance?.maximumReserveBorrowBytes).toBe(512n * 1024n ** 3n);
	});

	it('opts in to durable current-only capacity without changing the ordinary floor', () => {
		const values = {
			...environment(),
			FULL_HISTORY_LEDGER_CLOSE_META_CURRENT_ONLY_MIN_LEDGER: '1000',
			FULL_HISTORY_LEDGER_CLOSE_META_CURRENT_ONLY_MINIMUM_FREE_BYTES: '4000',
			FULL_HISTORY_LEDGER_CLOSE_META_CURRENT_ONLY_PAIRED_ADMISSION: JSON.stringify({
				bootId: 'abcdabcd-abcd-abcd-abcd-abcdabcdabcd',
				warehouseReportedPath: '/bulk/warehouse',
				warehouseMetadataPath: '/run/warehouse-metadata',
				warehouseMetadataInode: '1',
				minimumUnreservedBytes: '10000000000'
			}),
			FULL_HISTORY_LEDGER_CLOSE_META_MINIMUM_FREE_BYTES: '5000',
			FULL_HISTORY_LEDGER_CLOSE_META_PRIORITIZE_CURRENT: 'true'
		};
		const config = parseFullHistoryLedgerCloseMetaServiceConfig(values);
		expect(config.currentOnlyCapacity).toEqual({ minimumLedger: 1000, minimumFreeBytes: 4000n });
		expect(config.minimumFreeBytes).toBe(5000n);
		expect(config.pairedCurrentAdmission?.minimumUnreservedBytes).toBe(10_000_000_000n);
		expect(parseFullHistoryLedgerCloseMetaServiceConfig({ ...values,
			FULL_HISTORY_LEDGER_CLOSE_META_CURRENT_ONLY_MINIMUM_FREE_BYTES: '5000'
		}).currentOnlyCapacity?.minimumFreeBytes).toBe(5000n);
		for (const overrides of [
			{ FULL_HISTORY_LEDGER_CLOSE_META_PRIORITIZE_CURRENT: 'false' },
			{ FULL_HISTORY_LEDGER_CLOSE_META_ADMISSION_ENABLED: 'false' },
			{ FULL_HISTORY_LEDGER_CLOSE_META_LAST_LEDGER: '1026' },
			{ FULL_HISTORY_LEDGER_CLOSE_META_CURRENT_ONLY_MIN_LEDGER: undefined },
			{ FULL_HISTORY_LEDGER_CLOSE_META_CURRENT_ONLY_PAIRED_ADMISSION: undefined },
			{ FULL_HISTORY_LEDGER_CLOSE_META_CYCLE_LEDGERS: '2048' },
			{ FULL_HISTORY_LEDGER_CLOSE_META_CURRENT_ONLY_MIN_LEDGER: '2' },
			{ FULL_HISTORY_LEDGER_CLOSE_META_CURRENT_ONLY_MINIMUM_FREE_BYTES: '0' },
			{ FULL_HISTORY_LEDGER_CLOSE_META_CURRENT_ONLY_MINIMUM_FREE_BYTES: '4000\n' },
			{ FULL_HISTORY_LEDGER_CLOSE_META_CURRENT_ONLY_MINIMUM_FREE_BYTES: '5001' },
			{
				FULL_HISTORY_LEDGER_CLOSE_META_CURRENT_CAPACITY_MIN_LEDGER: '1000',
				FULL_HISTORY_LEDGER_CLOSE_META_CURRENT_CAPACITY_RESERVE_BORROW_BYTES: '1000',
				FULL_HISTORY_LEDGER_CLOSE_META_CURRENT_CAPACITY_EXPIRES_AT: '2026-01-01T00:00:00.000Z'
			}
		]) {
			expect(() => parseFullHistoryLedgerCloseMetaServiceConfig({ ...values, ...overrides })).toThrow();
		}
	});

	it('accepts multiple admitted shards with bounded parallel processing', () => {
		const config = parseFullHistoryLedgerCloseMetaServiceConfig({
			...environment(),
			FULL_HISTORY_LEDGER_CLOSE_META_CYCLE_LEDGERS: '12288',
			FULL_HISTORY_LEDGER_CLOSE_META_FETCH_CONCURRENCY: '256',
			FULL_HISTORY_LEDGER_CLOSE_META_PROCESSING_CONCURRENCY: '12'
		});

		expect(config.cycleLedgerCount).toBe(12_288);
		expect(config.fetchConcurrency).toBe(256);
		expect(config.processingConcurrency).toBe(12);
	});

	it('renews the boot identity only for the guarded standing current path', () => {
		const paired = JSON.stringify({
			bootId: 'current', warehouseReportedPath: '/bulk/warehouse',
			warehouseMetadataPath: '/run/warehouse-metadata', warehouseMetadataInode: '1',
			minimumUnreservedBytes: '127309411328'
		});
		const values = {
			...environment(),
			FULL_HISTORY_LEDGER_CLOSE_META_PRIORITIZE_CURRENT: 'true',
			FULL_HISTORY_LEDGER_CLOSE_META_CYCLE_LEDGERS: '128',
			FULL_HISTORY_LEDGER_CLOSE_META_SHARD_LEDGERS: '128',
			FULL_HISTORY_LEDGER_CLOSE_META_MINIMUM_FREE_BYTES: '50000000000',
			FULL_HISTORY_LEDGER_CLOSE_META_MINIMUM_FREE_BASIS_POINTS: '0',
			FULL_HISTORY_LEDGER_CLOSE_META_CURRENT_ONLY_MIN_LEDGER: '65366208',
			FULL_HISTORY_LEDGER_CLOSE_META_CURRENT_ONLY_MINIMUM_FREE_BYTES: '50000000000',
			FULL_HISTORY_LEDGER_CLOSE_META_CURRENT_ONLY_PAIRED_ADMISSION: paired,
			FULL_HISTORY_LEDGER_CLOSE_META_CURRENT_BULK_COMMIT_GUARD: 'true',
			FULL_HISTORY_LEDGER_CLOSE_META_CURRENT_PUBLISHER_READY_FILE: '/run/publisher/current.json',
			FULL_HISTORY_LEDGER_CLOSE_META_PUBLICATION_STAGING_ROOT: '/other/filesystem'
		};
		const config = parseFullHistoryLedgerCloseMetaServiceConfig(values);
		expect(config.currentBulkCommitGuard).toEqual({ publisherReadyPath: '/run/publisher/current.json' });
		expect(config.pairedCurrentAdmission?.bootId).toBe('current');
		expect(config.currentOnlyCapacity?.scopedReserve).toBeUndefined();
		for (const override of [
			{ FULL_HISTORY_LEDGER_CLOSE_META_CURRENT_BULK_COMMIT_GUARD: undefined },
			{ FULL_HISTORY_LEDGER_CLOSE_META_PUBLICATION_STAGING_ROOT: undefined },
			{ FULL_HISTORY_LEDGER_CLOSE_META_CURRENT_PUBLISHER_READY_FILE: undefined },
			{ FULL_HISTORY_LEDGER_CLOSE_META_MINIMUM_FREE_BASIS_POINTS: '472' },
			{ FULL_HISTORY_LEDGER_CLOSE_META_MINIMUM_FREE_BASIS_POINTS: '500' },
			{ FULL_HISTORY_LEDGER_CLOSE_META_MINIMUM_FREE_BYTES: '4398046511104' },
			{ FULL_HISTORY_LEDGER_CLOSE_META_CURRENT_ONLY_MINIMUM_FREE_BYTES: '49999999999' },
			{ FULL_HISTORY_LEDGER_CLOSE_META_CYCLE_LEDGERS: '64', FULL_HISTORY_LEDGER_CLOSE_META_SHARD_LEDGERS: '64' }
		]) expect(() => parseFullHistoryLedgerCloseMetaServiceConfig({ ...values, ...override })).toThrow();
	});

	it('allows the scoped reserve only with the exact ordinary policy, 128 geometry and full paired allowance', () => {
		const values = {
			...environment(),
			FULL_HISTORY_LEDGER_CLOSE_META_PRIORITIZE_CURRENT: 'true',
			FULL_HISTORY_LEDGER_CLOSE_META_CYCLE_LEDGERS: '128',
			FULL_HISTORY_LEDGER_CLOSE_META_SHARD_LEDGERS: '128',
			FULL_HISTORY_LEDGER_CLOSE_META_MINIMUM_FREE_BYTES: '4398046511104',
			FULL_HISTORY_LEDGER_CLOSE_META_MINIMUM_FREE_BASIS_POINTS: '500',
			FULL_HISTORY_LEDGER_CLOSE_META_CURRENT_ONLY_MIN_LEDGER: '65366208',
			FULL_HISTORY_LEDGER_CLOSE_META_CURRENT_ONLY_MINIMUM_FREE_BYTES: '3023656976384',
			FULL_HISTORY_LEDGER_CLOSE_META_CURRENT_ONLY_PAIRED_ADMISSION: JSON.stringify({
				bootId: 'abcdabcd-abcd-abcd-abcd-abcdabcdabcd', warehouseReportedPath: '/bulk/warehouse',
				warehouseMetadataPath: '/run/warehouse-metadata', warehouseMetadataInode: '1',
				minimumUnreservedBytes: '3375844294656'
			}),
			FULL_HISTORY_LEDGER_CLOSE_META_SCOPED_CURRENT_ATTEMPT: JSON.stringify({
				version: 1, permitId: '123e4567-e89b-42d3-a456-426614174000', bulkDevice: '64517',
				startLedger: 65366208, endLedger: 65366335
			})
		};
		expect(parseFullHistoryLedgerCloseMetaServiceConfig(values).currentOnlyCapacity?.scopedReserve).toBe(true);
		expect(parseFullHistoryLedgerCloseMetaServiceConfig({
			...values, FULL_HISTORY_LEDGER_CLOSE_META_SCOPED_CURRENT_ATTEMPT: undefined
		}).currentOnlyCapacity?.scopedReserve).toBeUndefined();
		for (const override of [
			{ FULL_HISTORY_LEDGER_CLOSE_META_SCOPED_CURRENT_ATTEMPT: '{}' },
			{ FULL_HISTORY_LEDGER_CLOSE_META_MINIMUM_FREE_BASIS_POINTS: '472' },
			{ FULL_HISTORY_LEDGER_CLOSE_META_CYCLE_LEDGERS: '64', FULL_HISTORY_LEDGER_CLOSE_META_SHARD_LEDGERS: '64' },
			{ FULL_HISTORY_LEDGER_CLOSE_META_CURRENT_ONLY_PAIRED_ADMISSION:
				values.FULL_HISTORY_LEDGER_CLOSE_META_CURRENT_ONLY_PAIRED_ADMISSION.replace('3375844294656', '3375844294655') }
		]) expect(() => parseFullHistoryLedgerCloseMetaServiceConfig({ ...values, ...override })).toThrow(/scoped current/i);
	});

	it('accepts an inclusive bounded range made of complete typed shards', () => {
		const config = parseFullHistoryLedgerCloseMetaServiceConfig({
			...environment(),
			FULL_HISTORY_LEDGER_CLOSE_META_CYCLE_LEDGERS: '64',
			FULL_HISTORY_LEDGER_CLOSE_META_LAST_LEDGER: '66',
			FULL_HISTORY_LEDGER_CLOSE_META_SHARD_LEDGERS: '64'
		});

		expect(config.firstAvailableLedger).toBe(3);
		expect(config.lastAvailableLedger).toBe(66);
	});

	it.each(['2', '65', '67'])(
		'rejects invalid bounded last ledger %s',
		(last) => {
			expect(() =>
				parseFullHistoryLedgerCloseMetaServiceConfig({
					...environment(),
					FULL_HISTORY_LEDGER_CLOSE_META_CYCLE_LEDGERS: '64',
					FULL_HISTORY_LEDGER_CLOSE_META_LAST_LEDGER: last,
					FULL_HISTORY_LEDGER_CLOSE_META_SHARD_LEDGERS: '64'
				})
			).toThrow();
		}
	);

	it.each([
		{
			FULL_HISTORY_LEDGER_CLOSE_META_FETCH_CONCURRENCY: '1025'
		},
		{
			FULL_HISTORY_LEDGER_CLOSE_META_PROCESSING_CONCURRENCY: '65'
		},
		{
			FULL_HISTORY_LEDGER_CLOSE_META_INGRESS_BYTES_PER_SECOND: '187500001'
		},
		{
			FULL_HISTORY_LEDGER_CLOSE_META_SHARD_LEDGERS: '1025'
		},
		{
			FULL_HISTORY_LEDGER_CLOSE_META_SHARD_LEDGERS: '63'
		},
		{
			FULL_HISTORY_LEDGER_CLOSE_META_SHARD_LEDGERS: '1000',
			FULL_HISTORY_LEDGER_CLOSE_META_CYCLE_LEDGERS: '8192'
		}
	])(
		'rejects resource settings that exceed or split a bounded lane',
		(extra) => {
			expect(() =>
				parseFullHistoryLedgerCloseMetaServiceConfig({
					...environment(),
					...extra
				})
			).toThrow();
		}
	);

	it('rejects typed output outside bulk storage or inside transient input', () => {
		expect(() =>
			parseFullHistoryLedgerCloseMetaServiceConfig({
				...environment(),
				FULL_HISTORY_LEDGER_CLOSE_META_TYPED_ROOT: '/var/lib/full-history'
			})
		).toThrow(/bulk storage/i);
		expect(() =>
			parseFullHistoryLedgerCloseMetaServiceConfig({
				...environment(),
				FULL_HISTORY_BULK_ROOT: '/dev/shm',
				FULL_HISTORY_LEDGER_CLOSE_META_TEMP_ROOT: '/dev/shm/transient',
				FULL_HISTORY_LEDGER_CLOSE_META_TYPED_ROOT: '/dev/shm/transient/typed'
			})
		).toThrow(/disjoint/i);
	});

	it('rejects transient provider storage outside shared memory', () => {
		expect(() =>
			parseFullHistoryLedgerCloseMetaServiceConfig({
				...environment(),
				FULL_HISTORY_LEDGER_CLOSE_META_TEMP_ROOT: '/tmp/full-history'
			})
		).toThrow(/\/dev\/shm/i);
	});
});

function environment(): NodeJS.ProcessEnv {
	return {
		FULL_HISTORY_LEDGER_CLOSE_META_ENABLED: 'true',
		FULL_HISTORY_NETWORK_PASSPHRASE:
			'Public Global Stellar Network ; September 2015'
	};
}
