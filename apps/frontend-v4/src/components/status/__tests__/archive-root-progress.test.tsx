import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
	ArchiveRootProgressTable,
	getArchiveRootProgress
} from '../archive-root-progress';
import type { PublicHistoryArchiveStatusSummary } from '@api/types';
import { parseStatusLiveMessage } from '@api/status-live-stream';
import { createStatusLivePayload } from '../../../api/__tests__/support/status-live-contract-fixtures';
import {
	formatRemoteAvailability,
	formatSourceState,
	hasRemoteCheckIssue
} from '../archive-status-formatters';

type ArchiveSource = PublicHistoryArchiveStatusSummary['sources'][number];

const source = {
	archiveUrl: 'https://archive.example/root',
	archiveUrlIdentity: 'https://archive.example/root',
	currentLedger: 641,
	latestCheckpointLedger: 639,
	latestDiscoveredCheckpointLedger: 640,
	verifiedCheckpointProofs: 2,
	durableVerifiedCheckpointProofs: 8,
	totalCheckpointProofs: 10,
	scanCoverage: {
		checkedCheckpointPositions: 4,
		listingCoveredCheckpointPositions: 3,
		scannedCheckpointPositions: 7,
		status: 'reconciling',
		updatedAt: null
	},
	activeObjectChecks: 3,
	pendingCheckpointProofs: 5,
	notEvaluableCheckpointProofs: 1
} as ArchiveSource;

describe('archive root progress', () => {
	it('uses verified and scanned counts without claiming scheduler position', () => {
		expect(getArchiveRootProgress(source)).toEqual({
			expected: 10,
			verified: 8,
			scanned: 7,
			scanStatus: 'reconciling'
		});
	});

	it('renders two progress measures and current check counts per root', () => {
		const html = renderToStaticMarkup(
			createElement(ArchiveRootProgressTable, { sources: [source] })
		);
		expect(html).toContain(
			'Durable verified checkpoint evidence for https://archive.example/root'
		);
		expect(html).toContain(
			'Scanned checkpoint positions for https://archive.example/root'
		);
		expect(html.match(/<progress/g)).toHaveLength(2);
		expect(html).toContain('data-label="Durable verified evidence"');
		expect(html).toContain('data-label="Scanned positions"');
		expect(html).toContain('data-label="Current checks"');
		expect(html).toContain('8 / 10 durable verified');
		expect(html).toContain('7 / 10 scanned · reconciling');
		expect(html).toContain('3 active');
		expect(html).toContain('5 waiting');
		expect(html).toContain('1 incomplete');
		expect(html).not.toMatch(/scheduler position|next checkpoint/i);
	});

	it('does not turn an older stream with absent readings into zero progress', () => {
		const html = renderToStaticMarkup(
			createElement(ArchiveRootProgressTable, { sources: [liveSource()] })
		);
		expect(html.match(/Unavailable/g)).toHaveLength(2);
		expect(html).not.toMatch(/<progress|NaN|0 \/ 10 scanned/);
	});

	it('retains validated per-source progress and strips unknown fields', () => {
		const row = liveSource({
			durableVerifiedCheckpointProofs: 8,
			scanCoverage: { ...source.scanCoverage, privateData: 'not public' },
			listingGapCount: 1
		});
		expect(getArchiveRootProgress(row)).toEqual(getArchiveRootProgress(source));
		expect(row.listingGapCount).toBe(1);
		expect(row.scanCoverage).not.toHaveProperty('privateData');
		expect(() => liveSource({ durableVerifiedCheckpointProofs: -1 })).toThrow(
			'Invalid stream'
		);
		expect(() =>
			liveSource({
				scanCoverage: { ...source.scanCoverage, scannedCheckpointPositions: -1 }
			})
		).toThrow('Invalid stream');
	});

	it('does not attribute a local failure to a provider or invent prior state', () => {
		const row = liveSource({
			archiveEvidenceFailures: 0,
			rootObjectStatus: 'failed',
			stateStatus: 'unreachable',
			rootFailureChannel: 'scanner_issue'
		});
		expect(formatRemoteAvailability(row)).toBe('Not determined by scanner');
		expect(formatSourceState(row)).toBe('Scanner issue during root check');
		expect(hasRemoteCheckIssue(row)).toBe(false);
	});

	it('does not hide failed availability checks or mistake queued work for failure', () => {
		const failed = liveSource({
			archiveEvidenceFailures: 0,
			rootObjectStatus: 'failed',
			rootFailureChannel: 'archive_availability'
		});
		expect(formatRemoteAvailability(failed)).toBe('Root file check unresolved');
		expect(formatSourceState(failed)).toBe('Root availability check failed');
		expect(hasRemoteCheckIssue(failed)).toBe(true);
		const pending = liveSource({
			archiveEvidenceFailures: 0,
			rootObjectStatus: 'pending'
		});
		expect(formatRemoteAvailability(pending)).toBe('Root check queued');
		expect(hasRemoteCheckIssue(pending)).toBe(false);
	});
});

function liveSource(overrides: Record<string, unknown> = {}): ArchiveSource {
	const payload = createStatusLivePayload();
	const summary = payload.archiveSummary;
	if (
		!summary ||
		typeof summary !== 'object' ||
		!('sources' in summary) ||
		!Array.isArray(summary.sources)
	)
		throw new Error('Missing fixture');
	Object.assign(summary.sources[0], overrides);
	const result = parseStatusLiveMessage({ type: 'status', payload });
	const row =
		result?.type === 'status'
			? result.payload.archiveSummary.sources[0]
			: undefined;
	if (!row) throw new Error('Invalid stream');
	return row;
}
