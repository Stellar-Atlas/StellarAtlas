'use client';

import type { PublicHistoryArchiveStatusSummary } from '@api/types';
import { formatInteger } from '@format/formatters';
import { formatArchiveSourceLabel } from './archive-status-formatters';
import {
	getStatusTablePage,
	StatusTablePagination
} from './status-table-pagination';
import { useState } from 'react';

type ArchiveSource = PublicHistoryArchiveStatusSummary['sources'][number];

export function getArchiveRootProgress(source: ArchiveSource): {
	readonly expected: number;
	readonly verified: number | null;
	readonly scanned: number | null;
	readonly scanStatus: 'reconciling' | 'complete' | null;
} {
	const knownLedgers = [
		source.currentLedger,
		source.latestCheckpointLedger,
		source.latestDiscoveredCheckpointLedger
	].filter((ledger): ledger is number => ledger !== null);
	const latestKnownLedger =
		knownLedgers.length === 0 ? null : Math.max(...knownLedgers);
	return {
		expected:
			latestKnownLedger === null || latestKnownLedger < 63
				? 0
				: Math.floor((latestKnownLedger + 1) / 64),
		verified: source.durableVerifiedCheckpointProofs ?? null,
		scanned: source.scanCoverage?.scannedCheckpointPositions ?? null,
		scanStatus: source.scanCoverage?.status ?? null
	};
}

export function ArchiveRootProgressTable({
	sources
}: {
	readonly sources: readonly ArchiveSource[];
}): React.JSX.Element {
	const [page, setPage] = useState(0);
	const currentPage = getStatusTablePage(sources, page, 10);
	return (
		<div className="archive-root-progress">
			<div className="responsive-table">
				<table className="archive-root-progress-table">
					<thead>
						<tr>
							<th>Archive root</th>
							<th>Durable verified evidence</th>
							<th>Scanned positions</th>
							<th>Current checks</th>
						</tr>
					</thead>
					<tbody>
						{currentPage.rows.length === 0 ? (
							<tr>
								<td colSpan={4}>No archive roots captured.</td>
							</tr>
						) : (
							currentPage.rows.map((source) => {
								const progress = getArchiveRootProgress(source);
								return (
									<tr key={source.archiveUrlIdentity}>
										<th scope="row">
											{formatArchiveSourceLabel(source.archiveUrl)}
										</th>
										<td data-label="Durable verified evidence">
											<ProgressMeasure
												label={`Durable verified checkpoint evidence for ${source.archiveUrl}`}
												count={progress.verified}
												expected={progress.expected}
												unit="durable verified"
											/>
										</td>
										<td data-label="Scanned positions">
											<ProgressMeasure
												label={`Scanned checkpoint positions for ${source.archiveUrl}`}
												count={progress.scanned}
												expected={progress.expected}
												unit={
													progress.scanStatus === 'reconciling'
														? 'scanned · reconciling'
														: 'scanned'
												}
											/>
										</td>
										<td data-label="Current checks">
											{formatInteger(source.activeObjectChecks)} active ·{' '}
											{formatInteger(source.pendingCheckpointProofs)} waiting ·{' '}
											{formatInteger(source.notEvaluableCheckpointProofs)}{' '}
											incomplete
										</td>
									</tr>
								);
							})
						)}
					</tbody>
				</table>
			</div>
			<StatusTablePagination
				label="Archive root progress pages"
				onPageChange={setPage}
				page={currentPage.page}
				pageSize={10}
				totalRows={sources.length}
			/>
		</div>
	);
}

function ProgressMeasure({
	count,
	expected,
	label,
	unit
}: {
	readonly count: number | null;
	readonly expected: number;
	readonly label: string;
	readonly unit: string;
}): React.JSX.Element {
	if (count === null) return <span>Unavailable</span>;
	if (expected === 0 || count > expected)
		return (
			<span>
				{formatInteger(count)} {unit} · total unknown
			</span>
		);
	return (
		<>
			<progress aria-label={label} max={expected} value={count} />
			<span>
				{formatInteger(count)} / {formatInteger(expected)} {unit}
			</span>
		</>
	);
}
