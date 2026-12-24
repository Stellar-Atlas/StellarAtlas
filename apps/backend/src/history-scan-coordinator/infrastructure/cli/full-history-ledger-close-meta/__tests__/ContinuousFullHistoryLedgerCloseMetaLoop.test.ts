import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	fullHistoryLedgerCloseMetaRange as range,
	fullHistoryLedgerCloseMetaSha256Digest as digest,
	type FullHistoryLedgerCloseMetaRange
} from '../../../../domain/full-history-ledger-close-meta/FullHistoryLedgerCloseMetaBatch.js';
import type { FullHistoryLedgerCloseMetaIngestionContext } from '../../../../use-cases/ingest-full-history-ledger-close-meta/IngestFullHistoryLedgerCloseMeta.js';
import { TypeOrmFullHistoryLedgerCloseMetaPriorityRangeReader } from '../../../database/full-history-ledger-close-meta/TypeOrmFullHistoryLedgerCloseMetaPriorityRangeReader.js';
import {
	runContinuousFullHistoryLedgerCloseMetaLoop as run,
	type ContinuousFullHistoryLedgerCloseMetaEvent,
	type ContinuousFullHistoryLedgerCloseMetaLoopConfig,
	type ContinuousFullHistoryLedgerCloseMetaLoopDependencies
} from '../ContinuousFullHistoryLedgerCloseMetaLoop.js';
import { performance } from 'node:perf_hooks';
import { PendingPlanChangedError, type PendingPlan } from '../FullHistoryLedgerCloseMetaPendingPlan.js';

describe('runContinuousFullHistoryLedgerCloseMetaLoop', () => {
	it('captures an explicitly bounded old outage through the same paired current guards', async () => {
		const f = fixture(1);
		usePolicy(f, { cycleLedgerCount: 128, typedShardLedgerCount: 128, currentOnlyCapacity: currentOnlyCapacity() });
		const reader = new TypeOrmFullHistoryLedgerCloseMetaPriorityRangeReader({
			query: async <T>(sql: string) => (sql.includes('limit 128') ? [] : [
				{ startLedger: '1628', endLedger: '10000' }
			]) as T
		}, { startLedger: 1500, endLedger: 1627 });
		f.dependencies.priorityRangeReader = reader;
		const paired = f.dependencies.pairedCurrentAdmission!;
		const capacity = jest.fn(paired.assertCapacity);
		f.dependencies.pairedCurrentAdmission = { ...paired, assertCapacity: capacity };
		await run(f.config, f.dependencies);
		expect(f.selected).toEqual([range(1500, 1627)]);
		expect(capacity).toHaveBeenCalled();
		expect(f.calls).toContain('capacity');
		expect(f.calls).toContain('pending-write');
		expect(f.calls).toContain('conversion-fence');
		expect(f.calls).not.toContain('admit-history');
	});

	it.each([false, true])('creates a new durable compact plan with opt-in %s ahead of the old exact selector', async compactNewPlans => {
		const f = fixture(1);
		f.config = { ...f.config, compactNewPlans, cycleLedgerCount: 128,
			compactLedgerEntryChanges: { startLedger: 1000, endLedger: 1063 } };
		f.dependencies.priorityRangeReader.readNextRange = async () => range(1000, 1127);
		f.dependencies.assertCompactSchemaReady = async () => { f.calls.push('compact-ready'); };
		const ingest = f.dependencies.ingestion.ingestRange;
		f.dependencies.ingestion.ingestRange = async (ctx, ...args) => {
			expect(f.pending).toMatchObject(compactNewPlans
				? { version: 3, ledgerEntryChangesSchemaVersion: 4 }
				: { version: 2, compactLedgerEntryChanges: f.config.compactLedgerEntryChanges });
			expect(ctx.ledgerEntryChangesSchemaVersion).toBe(compactNewPlans ? 4 : 3);
			expect(ctx.compactLedgerEntryChanges).toEqual(compactNewPlans ? null : f.config.compactLedgerEntryChanges);
			return ingest(ctx, ...args);
		};
		await run(f.config, f.dependencies);
		expect(f.selected).toEqual([range(1000, 1127)]);
		expect(f.calls.indexOf('compact-ready')).toBeLessThan(f.calls.indexOf('pending-write'));
		expect(f.calls.indexOf('compact-ready')).toBeLessThan(f.calls.indexOf('ingest'));
	});

	it.each([
		{ version: 1, compactNewPlans: false }, { version: 1, compactNewPlans: true },
		{ version: 2, compactNewPlans: false }, { version: 2, compactNewPlans: true },
		{ version: 3, compactNewPlans: false }, { version: 3, compactNewPlans: true }
	] as const)('resumes saved v$version unchanged with new-plan opt-in $compactNewPlans', async ({ version, compactNewPlans }) => {
		const f = fixture(1), legacy = plan('priority', 900);
		const selector = { startLedger: 900, endLedger: 963 };
		const pending: PendingPlan = version === 3 ? { ...legacy, version, ledgerEntryChangesSchemaVersion: 4 }
			: version === 2 ? { ...legacy, version, compactLedgerEntryChanges: selector } : legacy;
		f.pending = pending;
		f.config = { ...f.config, compactNewPlans,
			compactLedgerEntryChanges: { startLedger: 1000, endLedger: 1063 } };
		const ready = jest.fn(async () => { f.calls.push('compact-ready'); });
		f.dependencies.assertCompactSchemaReady = ready;
		const ingest = f.dependencies.ingestion.ingestRange;
		f.dependencies.ingestion.ingestRange = async (ctx, ...args) => {
			expect(f.pending).toEqual(pending);
			expect(ctx.ledgerEntryChangesSchemaVersion).toBe(version === 3 ? 4 : 3);
			expect(ctx.compactLedgerEntryChanges).toEqual(version === 2 ? selector : null);
			return ingest(ctx, ...args);
		};
		await run(f.config, f.dependencies);
		expect(f.selected).toEqual([range(900, 963)]);
		expect(ready).toHaveBeenCalledTimes(version === 1 ? 0 : 1);
		expect(f.calls).not.toContain('frontier');
	});

	it('preserves a version-three pending plan when compact readiness refuses conversion', async () => {
		const f = fixture(1);
		const pending: PendingPlan = { ...plan('priority', 900), version: 3, ledgerEntryChangesSchemaVersion: 4 };
		f.pending = pending;
		f.dependencies.assertCompactSchemaReady = async () => { throw new Error('compact not ready'); };
		f.dependencies.wait = async () => { f.controller.abort(); };
		await run(f.config, f.dependencies);
		expect(f.pending).toBe(pending);
		expect(f.selected).toEqual([]);
		expect(f.calls).not.toContain('pending-write');
	});

	it('offers one historical range after every four successful current ranges', async () => {
		const f = fixture(10);
		await run(f.config, f.dependencies);
		expect(f.selected.map(r => r.startSequence)).toEqual([
			1000, 1064, 1128, 1192, 3, 1256, 1320, 1384, 1448, 67
		]);
	});

	it('waits on denied history and requires fresh current admission', async () => {
		const f = fixture(6);
		let denied = false;
		f.dependencies.admitCycle = async current => {
			f.calls.push(current ? 'admit-current' : 'admit-history');
			if (!current && !denied) { denied = true; return denial(); }
			return { admitted: true };
		};
		await run(f.config, f.dependencies);
		const gate = f.calls.indexOf('admit-history');
		expect(f.calls.slice(gate, gate + 4)).toEqual([
			'admit-history', 'wait-10', 'admit-current', 'priority'
		]);
		expect(f.selected.map(r => r.startSequence)).toEqual([1000, 1064, 1128, 1192, 1256, 3]);
		expect(f.events.filter(e => e.event === 'admission-deferred')).toHaveLength(1);
	});

	it('a denied fresh current gate cannot reuse admission from before the historical wait', async () => {
		const f = fixture(5);
		let historyDenied = false;
		f.dependencies.admitCycle = async current => {
			f.calls.push(current ? 'admit-current' : 'admit-history');
			if (!current) { historyDenied = true; return denial(); }
			return historyDenied ? denial() : { admitted: true };
		};
		f.dependencies.wait = async ms => {
			f.calls.push(`wait-${ms}`);
			if (historyDenied && f.calls.at(-2) === 'admit-current') f.controller.abort();
		};
		await run(f.config, f.dependencies);
		expect(f.selected).toHaveLength(4);
		expect(f.calls.slice(f.calls.indexOf('admit-history'))).toEqual([
			'admit-history', 'wait-10', 'admit-current', 'wait-10'
		]);
	});

	it('retries resumed pending priority unchanged and counts its success once', async () => {
		const f = fixture(6);
		f.pending = plan('priority', 900);
		const ingest = f.dependencies.ingestion.ingestRange;
		let failed = false;
		f.dependencies.ingestion.ingestRange = async (...args) => {
			if (!failed) {
				failed = true;
				f.selected.push(args[1]);
				throw new Error('partial commit');
			}
			return ingest(...args);
		};
		await run(f.config, f.dependencies);
		expect(f.selected.map(r => r.startSequence)).toEqual([900, 900, 1000, 1064, 1128, 3]);
		expect(f.calls.indexOf('ingest')).toBeLessThan(f.calls.indexOf('frontier'));
		expect(f.events.filter(e => e.event === 'priority-processed')).toHaveLength(4);
		expect(f.pending).toBeNull();
	});

	it('resumes pending historical work before selecting new current work', async () => {
		const f = fixture(1);
		f.pending = plan('historical', 3);
		await run(f.config, f.dependencies);
		expect(f.selected).toEqual([range(3, 66)]);
		expect(f.calls).not.toContain('frontier');
		expect(f.calls).not.toContain('priority');
		expect(f.calls).toContain('admit-history');
	});

	it('errors do not erase a due historical offer', async () => {
		const f = fixture(6);
		const historical = f.dependencies.priorityRangeReader.readNextHistoricalRange;
		let failed = false;
		f.dependencies.priorityRangeReader.readNextHistoricalRange = async options => {
			if (!failed) { failed = true; throw new Error('historical lookup failed'); }
			return historical(options);
		};
		await run(f.config, f.dependencies);
		expect(f.selected.map(r => r.startSequence)).toEqual([1000, 1064, 1128, 1192, 1256, 3]);
		expect(f.events.filter(e => e.event === 'cycle-error')).toHaveLength(1);
		expect(f.dependencies.ingestion.prepare).toHaveBeenCalledTimes(2);
	});

	it('a persistently failing unrecorded historical offer does not starve current work', async () => {
		const f = fixture(7);
		f.dependencies.priorityRangeReader.readNextHistoricalRange = async () => {
			f.calls.push('historical-error');
			throw new Error('Historical gap cannot contain a minimum-sized source shard');
		};
		await run(f.config, f.dependencies);
		expect(f.selected.map(r => r.startSequence)).toEqual([1000, 1064, 1128, 1192, 1256, 1320, 1384]);
		expect(f.events.filter(e => e.event === 'cycle-error')).toHaveLength(3);
		expect(f.calls.filter(c => c === 'wait-30')).toHaveLength(3);
		const offer = f.calls.indexOf('historical-error');
		expect(f.calls.slice(offer, offer + 4)).toEqual(['historical-error', 'wait-30', 'admit-current', 'priority']);
		expect(f.events.every(e => e.event !== 'processed')).toBe(true);
		expect(f.pending).toBeNull();
	});

	it('null historical selection does not erase a due historical offer', async () => {
		const f = fixture(6);
		const historical = f.dependencies.priorityRangeReader.readNextHistoricalRange;
		let reads = 0;
		f.dependencies.priorityRangeReader.readNextHistoricalRange = async options =>
			++reads === 1 ? null : historical(options);
		await run(f.config, f.dependencies);
		expect(reads).toBe(2);
		expect(f.selected.map(r => r.startSequence)).toEqual([1000, 1064, 1128, 1192, 1256, 3]);
	});

	it('reads source frontier before selecting current work without advancing genesis', async () => {
		const f = fixture(1);
		await run(f.config, f.dependencies);
		expect(f.calls.indexOf('frontier')).toBeLessThan(f.calls.indexOf('priority'));
		expect(f.events).toContainEqual(expect.objectContaining({
			event: 'priority-processed', nextLedger: 3, startLedger: 1000
		}));
	});

	it('clips bounded replay and completes without priority selection', async () => {
		const f = fixture(100);
		f.config = { ...f.config, prioritizeCurrent: false, lastAvailableLedger: 66 };
		await run(f.config, f.dependencies);
		expect(f.selected).toEqual([range(3, 66)]);
		expect(f.calls).not.toContain('priority');
		expect(f.calls.filter(c => c === 'frontier')).toHaveLength(1);
		expect(f.events).toContainEqual(expect.objectContaining({ event: 'complete', nextLedger: 67 }));
	});

	it('does not contact source for already-complete bounded replay', async () => {
		const f = fixture(100);
		f.config = { ...f.config, prioritizeCurrent: false, lastAvailableLedger: 66 };
		f.dependencies.ingestion.prepare = jest.fn(async () => context(67));
		await run(f.config, f.dependencies);
		expect(f.selected).toEqual([]);
		expect(f.calls).not.toContain('frontier');
	});

	it('storage failure cannot write a pending plan or start ingestion', async () => {
		const f = fixture(1);
		f.dependencies.ensureStorageCapacity = async () => { throw new Error('disk full'); };
		f.dependencies.wait = async () => { f.controller.abort(); };
		await run(f.config, f.dependencies);
		expect(f.selected).toEqual([]);
		expect(f.pending).toBeNull();
		expect(f.calls).not.toContain('pending-write');
		expect(f.events).toContainEqual(expect.objectContaining({ event: 'cycle-error', message: 'Error: disk full' }));
	});

	it.each(currentOnlyPolicies())('uses %s without historical offers and passes the exact plan to capacity admission', async (_name, policy) => {
		const f = fixture(7);
		usePolicy(f, policy);
		const plans: PendingPlan[] = [];
		f.dependencies.ensureStorageCapacity = async pending => { plans.push(pending); };
		await run(f.config, f.dependencies);
		expect(f.selected).toHaveLength(7);
		expect(f.calls).not.toContain('historical');
		expect(plans.map(p => [p.kind, p.startLedger, p.endLedger])).toEqual(
			f.selected.map(r => ['priority', r.startSequence, r.endSequence]));
	});

	it('replays the exact eligible durable plan before discovery, without a time-based fallback', async () => {
		const f = fixture(1);
		f.pending = plan('priority', 1000);
		usePolicy(f, { currentOnlyCapacity: currentOnlyCapacity() });
		f.dependencies.now = () => 3000;
		await run(f.config, f.dependencies);
		expect(f.selected).toEqual([range(1000, 1063)]);
		expect(f.calls).not.toContain('frontier');
		expect(f.pending).toEqual(plan('priority', 1000));
	});

	it('rejects a newly offered range below the durable boundary before storage or pending writes', async () => {
		const f = fixture(1);
		usePolicy(f, { currentOnlyCapacity: currentOnlyCapacity() });
		f.dependencies.priorityRangeReader.readNextRange = async () => range(999, 1062);
		f.dependencies.wait = async () => { f.controller.abort(); };
		await run(f.config, f.dependencies);
		expect(f.calls).not.toContain('capacity');
		expect(f.selected).toEqual([]);
		expect(f.pending).toBeNull();
	});

	it.each([1, 2, 3])('refuses a failed paired capacity check at boundary %i before any conversion', async boundary => {
		const f = fixture(1);
		usePolicy(f, { currentOnlyCapacity: currentOnlyCapacity() });
		let checks = 0;
		f.dependencies.pairedCurrentAdmission = {
			assertHeld: async () => {},
			pendingPublication: async () => 'not-captured',
			assertCapacity: async () => {
				if (++checks === boundary) throw new Error('stale paired sample');
			}
		};
		f.dependencies.wait = async () => { f.controller.abort(); };
		await run(f.config, f.dependencies);
		expect(f.calls.filter(call => call === 'pending-write')).toHaveLength(boundary === 1 ? 0 : 1);
		expect(f.pending).toEqual(boundary === 1 ? null : plan('priority', 1000));
		expect(f.selected).toHaveLength(0);
	});

	it.each(['install lease', 'launch lease', 'launch handoff'] as const)(
		'refuses native launch when the checked standing marker disappears at the %s',
		async boundary => {
			const f = fixture(1);
			usePolicy(f, { currentOnlyCapacity: currentOnlyCapacity() });
			const directory = mkdtempSync(join(tmpdir(), 'current-publisher-fence-'));
			const marker = join(directory, 'ready.json');
			const unavailable = 'Waiting for the bounded current publisher in the same server boot';
			const assertMarker = () => { if (!existsSync(marker)) throw new Error(unavailable); };
			let leases = 0;
			f.dependencies.pairedCurrentAdmission = {
				assertCapacity: async () => { assertMarker(); return assertMarker; },
				pendingPublication: async () => 'not-captured',
				assertHeld: async () => {
					const lease = ++leases;
					await Promise.resolve();
					if ((lease === 1 && boundary === 'install lease') ||
						(lease === 2 && boundary === 'launch lease')) unlinkSync(marker);
				}
			};
			if (boundary === 'launch handoff') {
				const ingest = f.dependencies.ingestion.ingestRange;
				f.dependencies.ingestion.ingestRange = (context, selectedRange, signal, beforeConversion) =>
					ingest(context, selectedRange, signal, async () => {
						const assertAtLaunch = await beforeConversion?.();
						unlinkSync(marker);
						return assertAtLaunch;
					});
			}
			f.dependencies.wait = async () => { f.controller.abort(); };
			try {
				writeFileSync(marker, '{}');
				await run(f.config, f.dependencies);
				expect(f.selected).toEqual([]);
				expect(f.pending).toEqual(boundary === 'install lease' ? null : plan('priority', 1000));
				expect(f.events).toContainEqual(expect.objectContaining({
					event: 'cycle-error', message: `Error: ${unavailable}`
				}));
			} finally {
				rmSync(directory, { recursive: true, force: true });
			}
		}
	);

	it('preserves a byte-identical foreign pending plan installed during staging without launching', async () => {
		const f = fixture(1);
		usePolicy(f, { currentOnlyCapacity: currentOnlyCapacity() });
		const ingest = f.dependencies.ingestion.ingestRange;
		let replacement: PendingPlan | null = null;
		f.dependencies.ingestion.ingestRange = async (...args) => {
			if (f.pending === null) throw new Error('fixture did not install a pending plan');
			replacement = { ...f.pending };
			f.pending = replacement;
			return ingest(...args);
		};
		await expect(run(f.config, f.dependencies)).rejects.toThrow(PendingPlanChangedError);
		expect(f.pending).toBe(replacement);
		expect(f.pending).toEqual(plan('priority', 1000));
		expect(f.selected).toEqual([]);
	});

	it.each([
		['lease', 'Error: post-staging lease lost'],
		['role', 'Error: Paired launch no longer has a current-only priority plan; preserved'],
		['age', 'Error: Paired current launch evidence expired after staging']
	])('preserves the paired pending plan when its post-staging %s fence fails', async (fault, message) => {
		const f = fixture(1);
		const policy = currentOnlyCapacity();
		usePolicy(f, { currentOnlyCapacity: policy });
		let now = 0;
		const clock = jest.spyOn(performance, 'now').mockImplementation(() => now);
		let leaseChecks = 0;
		f.dependencies.pairedCurrentAdmission = {
			assertCapacity: async () => {},
			pendingPublication: async () => 'not-captured',
			assertHeld: async () => {
				if (++leaseChecks !== 2) return;
				if (fault === 'lease') throw new Error('post-staging lease lost');
				if (fault === 'role') policy.minimumLedger = 1001;
				if (fault === 'age') now = 4_001;
			}
		};
		f.dependencies.wait = async () => { f.controller.abort(); };
		try {
			await run(f.config, f.dependencies);
		} finally {
			clock.mockRestore();
		}
		expect(leaseChecks).toBe(2);
		expect(f.selected).toEqual([]);
		expect(f.pending).toEqual(plan('priority', 1000));
		expect(f.events).toContainEqual(expect.objectContaining({ event: 'cycle-error', message }));
	});

	it('keeps the exact prior plan across a restart and waits for full publication before a new cycle', async () => {
		const f = fixture(1);
		usePolicy(f, { currentOnlyCapacity: currentOnlyCapacity() });
		f.pending = plan('priority', 1000);
		let waiting = true;
		f.dependencies.pairedCurrentAdmission = {
			assertHeld: async () => {},
			assertCapacity: async () => {},
			pendingPublication: async pending => {
				expect(pending).toEqual(plan('priority', 1000));
				return waiting ? 'waiting' : 'published';
			}
		};
		f.dependencies.wait = async ms => {
			expect(ms).toBe(30_000);
			expect(f.pending).toEqual(plan('priority', 1000));
			expect(f.calls).not.toContain('frontier');
			expect(f.selected).toEqual([]);
			waiting = false;
		};
		f.dependencies.priorityRangeReader.readNextRange = async () => range(1064, 1127);
		await run(f.config, f.dependencies);
		expect(f.selected).toEqual([range(1064, 1127)]);
		expect(f.pending).toEqual(plan('priority', 1064));
	});

	it('resumes an unpublished paired plan without reinstalling it and passes the held-session fence', async () => {
		const f = fixture(1);
		usePolicy(f, { currentOnlyCapacity: currentOnlyCapacity() });
		const recorded = plan('priority', 1000);
		f.pending = recorded;
		await run(f.config, f.dependencies);
		expect(f.selected).toEqual([range(1000, 1063)]);
		expect(f.pending).toBe(recorded);
		expect(f.calls).not.toContain('pending-write');
		expect(f.calls).toContain('conversion-fence');
	});

	it('defers a captured aged-out range and selects newer work without replaying or offering history', async () => {
		const f = fixture(1);
		usePolicy(f, { currentOnlyCapacity: currentOnlyCapacity() });
		const recorded = plan('priority', 1000);
		f.pending = recorded;
		f.dependencies.pairedCurrentAdmission = {
			assertHeld: async () => { f.calls.push('lease'); },
			assertCapacity: async () => {},
			pendingPublication: async (pending) => {
				expect(pending).toBe(recorded);
				return 'deferred-aged-out';
			}
		};
		f.dependencies.priorityRangeReader.readNextRange = async options => {
			expect(options.minimumPriorityLedger).toBe(1000);
			expect(options.minimumPriorityEndLedger).toBe(5905);
			expect(f.pending).toBeNull();
			expect(f.calls).toContain('lease');
			return range(9937, 10000);
		};
		const confirm = jest.spyOn(f.dependencies.pendingPlans, 'confirmRecorded');
		await run(f.config, f.dependencies);
		expect(f.events).toContainEqual(expect.objectContaining({ event: 'priority-publication-deferred',
			startLedger: 1000, endLedger: 1063, reason: 'outside-publisher-current-window' }));
		expect(f.selected).toEqual([range(9937, 10000)]);
		expect(f.pending).toEqual(plan('priority', 9937));
		expect(f.calls).not.toContain('historical');
		expect(confirm.mock.calls.map(([pending]) => pending.startLedger)).toEqual([9937]);
	});

	it('keeps the aged-out plan when the settlement lease fails', async () => {
		const f = fixture(1);
		usePolicy(f, { currentOnlyCapacity: currentOnlyCapacity() });
		const recorded = plan('priority', 1000);
		f.pending = recorded;
		f.dependencies.pairedCurrentAdmission = {
			assertHeld: async () => { throw new Error('lost settlement lease'); },
			assertCapacity: async () => {},
			pendingPublication: async () => 'deferred-aged-out'
		};
		f.dependencies.wait = async () => { f.controller.abort(); };
		await run(f.config, f.dependencies);
		expect(f.pending).toBe(recorded);
		expect(f.selected).toEqual([]);
		expect(f.calls).not.toContain('frontier');
		expect(f.events).not.toContainEqual(expect.objectContaining({ event: 'priority-publication-deferred' }));
	});

	it('consumes one scoped attempt before recording it and cannot readmit after exact publication', async () => {
		const f = fixture(2);
		const arms = scopedPolicy(f, async () => {});
		f.dependencies.wait = async () => { f.controller.abort(); };
		await run(f.config, f.dependencies);
		expect(f.selected).toEqual([range(1000, 1063)]);
		expect(f.pending).toBeNull();
		expect(arms).toHaveBeenCalledTimes(1);
		expect(f.calls.filter(call => ['scope-consume', 'pending-write', 'conversion-fence', 'ingest'].includes(call)))
			.toEqual(['scope-consume', 'pending-write', 'conversion-fence', 'ingest']);
	});

	it('refuses native launch on a lost post-staging fence and retains the spent plan without retry', async () => {
		const f = fixture(2);
		let boundaries = 0;
		scopedPolicy(f, async () => {
			if (++boundaries === 3) throw new Error('owned hold disappeared after staging');
		});
		f.dependencies.wait = async ms => { if (ms >= 30_000) f.controller.abort(); };
		await run(f.config, f.dependencies);
		expect(boundaries).toBe(3);
		expect(f.selected).toEqual([]);
		expect(f.pending).toEqual(f.spent);
		expect(f.pending?.typedShardLedgerCount).toBe(128);
		expect(f.events).toContainEqual(expect.objectContaining({ message: 'Error: owned hold disappeared after staging' }));
	});

	it('refuses native launch if a same-content replacement appears during staging', async () => {
		const f = fixture(2);
		let boundaries = 0;
		scopedPolicy(f, async () => {
			if (++boundaries === 3 && f.pending !== null) f.pending = { ...f.pending };
		});
		f.dependencies.wait = async ms => { if (ms >= 30_000) f.controller.abort(); };
		await run(f.config, f.dependencies);
		expect(boundaries).toBe(3);
		expect(f.selected).toEqual([]);
		expect(f.pending).toEqual(f.spent);
		expect(f.pending).not.toBe(f.spent);
		expect(f.events).toContainEqual(expect.objectContaining({ message: expect.stringContaining('lost its spent-inode binding') }));
	});

	it.each(['published', 'not-captured', 'deferred-aged-out'] as const)(
		'a disarmed restart settles only exact published work (%s), without pressure or provider preparation',
		async publication => {
			const f = fixture(1);
			const arms = scopedPolicy(f, null);
			f.pending = f.spent = { ...plan('priority', 1000), typedShardLedgerCount: 128 };
			f.dependencies.pairedCurrentAdmission = {
				assertHeld: async () => {},
				assertCapacity: async () => { throw new Error('capture is disarmed'); },
				pendingPublication: async () => publication
			};
			f.dependencies.wait = async () => { f.controller.abort(); };
			await run(f.config, f.dependencies);
			expect(f.pending).toBe(publication === 'published' ? null : f.spent);
			expect(f.dependencies.ingestion.prepare).not.toHaveBeenCalled();
			expect(f.selected).toEqual([]);
			expect(f.calls).not.toContain('admit-current');
			expect(arms).toHaveBeenCalledTimes(publication === 'published' ? 1 : 0);
		}
	);

	describe.each(currentOnlyPolicies())('non-current work under %s', (_name, policy) => {
		it.each([plan('historical', 3), plan('priority', 900)])(
			'preserves and refuses a non-current pending plan', async pending => {
				const f = fixture(1);
				f.pending = pending;
				usePolicy(f, policy);
				f.dependencies.wait = async () => { f.controller.abort(); };
				await run(f.config, f.dependencies);
				expect(f.selected).toEqual([]);
				expect(f.pending).toBe(pending);
				expect(f.calls).not.toContain('pending-write');
				expect(f.calls).not.toContain('capacity');
			});

		it('idles without a historical fallback when there is no current work', async () => {
			const f = fixture(1);
			usePolicy(f, policy);
			f.dependencies.priorityRangeReader.readNextRange = async options => {
				expect(options.minimumPriorityLedger).toBe(1000);
				expect(options.minimumPriorityEndLedger).toBe(policy.currentOnlyCapacity === undefined ? undefined : 5905);
				return null;
			};
			f.dependencies.wait = async () => { f.controller.abort(); };
			await run(f.config, f.dependencies);
			expect(f.calls).not.toContain('historical');
			expect(f.selected).toEqual([]);
		});
	});

	it('restores ordinary historical fairness at the exact expiry boundary', async () => {
		const f = fixture(5);
		f.config = { ...f.config, currentCapacityAllowance: allowance() };
		f.dependencies.now = () => f.selected.length >= 4 ? 2000 : 1000;
		await run(f.config, f.dependencies);
		expect(f.selected.map(r => r.startSequence)).toEqual([1000, 1064, 1128, 1192, 3]);
	});

	it.each([65, 66])('retains 64-ledger historical minimum at source head %i', async head => {
		const f = fixture(1);
		f.dependencies.frontier.readLatestRange = async () => range(head, head);
		f.dependencies.priorityRangeReader.readNextRange = async () => null;
		f.dependencies.wait = async () => { f.controller.abort(); };
		await run(f.config, f.dependencies);
		expect(f.selected).toEqual(head === 66 ? [range(3, 66)] : []);
	});
});

function allowance() {
	return { minimumLedger: 1000, maximumReserveBorrowBytes: 512n * 1024n ** 3n,
		expiresAtMilliseconds: 2000 };
}

function currentOnlyCapacity() {
	return { minimumLedger: 1000, minimumFreeBytes: 4000n };
}

function currentOnlyPolicies(): [string, Partial<ContinuousFullHistoryLedgerCloseMetaLoopConfig>][] {
	return [
		['finite allowance', { currentCapacityAllowance: allowance() }],
		['durable current-only mode', { currentOnlyCapacity: currentOnlyCapacity() }]
	];
}

function usePolicy(f: ReturnType<typeof fixture>, policy: Partial<ContinuousFullHistoryLedgerCloseMetaLoopConfig>): void {
	f.config = { ...f.config, ...policy };
	if (policy.currentOnlyCapacity !== undefined) f.dependencies.pairedCurrentAdmission = {
		assertHeld: async () => {},
		assertCapacity: async () => {},
		pendingPublication: async pending => f.selected.some(item =>
			item.startSequence === pending.startLedger && item.endSequence === pending.endLedger)
			? 'published' : 'not-captured'
	};
}

function scopedPolicy(f: ReturnType<typeof fixture>, arm: (() => Promise<(() => void) | void>) | null) {
	usePolicy(f, { cycleLedgerCount: 128, typedShardLedgerCount: 128,
		currentOnlyCapacity: { ...currentOnlyCapacity(), scopedReserve: true } });
	const readArm = jest.fn(async () => arm === null ? null : async () => (await arm()) ?? (() => {}));
	f.dependencies.scopedCurrentAttempt = {
		policy: { permitId: '123e4567-e89b-42d3-a456-426614174000', bulkDevice: 4n,
			startLedger: 1000, endLedger: 1063 },
		readArm
	};
	f.dependencies.frontier = { readLatestRange: async () => range(1000, 1063) };
	return readArm;
}

type Dependencies = { -readonly [K in keyof ContinuousFullHistoryLedgerCloseMetaLoopDependencies]:
	ContinuousFullHistoryLedgerCloseMetaLoopDependencies[K] };

function fixture(stopAfter: number) {
	const controller = new AbortController();
	const selected: FullHistoryLedgerCloseMetaRange[] = [];
	const events: ContinuousFullHistoryLedgerCloseMetaEvent[] = [];
	const calls: string[] = [];
	let priorityReads = 0;
	let durableNextLedger = 3;
	const f = {
		controller, selected, events, calls, pending: null as PendingPlan | null, spent: null as PendingPlan | null,
		config: {
			admissionRetryMilliseconds: 10, cycleCooldownMilliseconds: 0,
			cycleLedgerCount: 64, errorBackoffMilliseconds: 30, idlePollMilliseconds: 20,
			lastAvailableLedger: null, prioritizeCurrent: true, typedShardLedgerCount: 64
		} as ContinuousFullHistoryLedgerCloseMetaLoopConfig,
		dependencies: {} as Dependencies
	};
	const historical = new TypeOrmFullHistoryLedgerCloseMetaPriorityRangeReader({
		query: async <T>() => [] as T
	});
	f.dependencies = {
		admitCycle: async current => {
			calls.push(current ? 'admit-current' : 'admit-history');
			return { admitted: true };
		},
		emit: event => events.push(event),
		ensureStorageCapacity: async () => { calls.push('capacity'); },
		formatError: String,
		frontier: { readLatestRange: async () => { calls.push('frontier'); return range(10000, 10000); } },
		ingestion: {
			prepare: jest.fn(async () => context(durableNextLedger)),
			ingestRange: async (_context, selectedRange, _signal, assertBeforeConversion) => {
				if (assertBeforeConversion !== undefined) {
					(await assertBeforeConversion())?.();
					calls.push('conversion-fence');
				}
				calls.push('ingest');
				selected.push(selectedRange);
				if (selected.length >= stopAfter) controller.abort();
				if (selectedRange.startSequence < 100) durableNextLedger = selectedRange.endSequence + 1;
				return receipt(selectedRange, durableNextLedger);
			}
		},
		now: () => 1000,
		pendingPlans: {
			read: async () => f.pending,
			installScopedAttempt: async (_permit, pending, assertHeld) => {
				await assertHeld();
				if (f.spent !== null) throw new Error('permit already spent');
				f.calls.push('scope-consume');
				f.spent = pending;
				await assertHeld();
				if (f.pending !== null) throw new Error('unexpected competing plan in fixture');
				calls.push('pending-write');
				f.pending = pending;
				return pending;
			},
			matchesConsumedScopedAttempt: (_permit, pending) => f.spent === pending && f.pending === pending,
			write: async pending => { calls.push('pending-write'); f.pending = pending; },
			installVerified: async (pending, assertHeld) => {
				(await assertHeld())?.();
				if (f.pending !== null) throw new Error('unexpected competing plan in fixture');
				calls.push('pending-write');
				f.pending = pending;
				return pending;
			},
			confirmRecorded: async (expected, assertHeld) => {
				calls.push('pending-confirm');
				const assertNamed = () => {
					if (f.pending !== expected) throw new PendingPlanChangedError();
				};
				assertNamed();
				const assertReady = await assertHeld();
				assertNamed();
				if (assertReady !== undefined) {
					assertReady();
					return () => { assertNamed(); assertReady(); };
				}
			},
			clear: async () => { f.pending = null; },
			clearVerified: async (expected, assertHeld) => {
				await assertHeld();
				if (expected !== f.pending) throw new Error('unexpected replacement in fixture');
				f.pending = null;
			}
		},
		priorityRangeReader: {
			readNextRange: async () => {
				calls.push('priority');
				const start = 1000 + priorityReads++ * 64;
				return range(start, start + 63);
			},
			readNextHistoricalRange: async options => {
				calls.push('historical');
				return historical.readNextHistoricalRange(options);
			}
		},
		signal: controller.signal,
		wait: async ms => {
			calls.push(`wait-${ms}`);
			if (calls.length > 2000) {
				controller.abort();
				const error = events.filter(event => event.event === 'cycle-error').at(-1);
				throw new Error(`Fixture exceeded 2000 calls: ${error?.message ?? calls.slice(-10).join(', ')}`);
			}
		}
	};
	return f;
}

function receipt(selected: FullHistoryLedgerCloseMetaRange, nextLedger: number) {
	return {
		committedBatches: [{ batchId: 'batch', nextLedger, replayed: false, watermarkVersion: 1 }],
		endLedger: selected.endSequence, ledgerCount: selected.ledgerCount,
		sourceObjectCount: selected.ledgerCount, startLedger: selected.startSequence
	};
}

function context(nextLedger = 3): FullHistoryLedgerCloseMetaIngestionContext {
	return {
		config: { batchesPerPartition: 64000, compression: 'zstd', ledgersPerBatch: 1,
			networkPassphrase: 'Public Global Stellar Network ; September 2015', version: '1.0' },
		registeredSource: { configDigest: digest('11'.repeat(32)), firstAvailableLedger: range(3, 3).startSequence,
			networkPassphraseHash: digest('22'.repeat(32)), nextLedger, sourceId: 'source', watermarkVersion: 0 }
	};
}

function plan(kind: PendingPlan['kind'], startLedger: number): PendingPlan {
	const registered = context().registeredSource;
	return {
		version: 1, kind, networkPassphraseHash: registered.networkPassphraseHash,
		sourceId: registered.sourceId, configDigest: registered.configDigest,
		partitionVersion: 'source-aligned-remainder-v1', sourceBatchLedgerCount: 1,
		typedShardLedgerCount: 64, startLedger, endLedger: startLedger + 63,
		shards: [{ startLedger, endLedger: startLedger + 63 }]
	};
}

function denial() {
	return {
		admitted: false as const, reasons: ['io-full-pressure' as const],
		snapshot: { databaseConnectionBasisPoints: 0, databaseProbeMilliseconds: 0,
			ioFullPressureBasisPoints: 100, ioSomePressureBasisPoints: 100,
			md0InflightRequests: 0, recoveryHealthySamples: 0, recoveryHealthySamplesRequired: 1 }
	};
}
