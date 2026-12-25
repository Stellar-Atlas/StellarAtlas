'use client';

import {
	unresolvedRemoteFailureCount,
	unresolvedListingGapCount
} from '@domain/known-archive-evidence';

import { useId, useRef, useState } from 'react';
import { ArchiveSourceOverview } from './archive-source-overview';
import { ArchiveSourceErrorSummary } from './archive-source-error-summary';
import { ArchiveRadarObservationPanel } from './archive-radar-observation';
import { ArchiveSourceListingSummary } from './archive-source-listing-summary';
import { ArchiveHealthPill } from '@components/status/status-ui';
import {
	assessKnownArchiveEvidence,
	knownArchiveEvidenceTabs,
	type PublicKnownArchiveEvidence
} from '@domain/known-archive-evidence';
import type { ArchiveEvidenceSubject } from '@domain/known-archive-evidence-request';
import { formatInteger } from '@format/formatters';
import { LocalDateTime } from '../local-date-time';
import { NodeArchiveCheckpoints } from '../nodes/node-archive-checkpoints';
import { KnownArchiveEvidenceTabContent } from './known-archive-evidence-views';
import { KnownArchiveRawEvidence } from './known-archive-raw-evidence';
import { useKnownArchiveEvidence } from './use-known-archive-evidence';

interface KnownArchiveEvidenceProps {
	readonly evidence: PublicKnownArchiveEvidence;
	readonly subject: ArchiveEvidenceSubject;
	readonly title: string;
}

export function KnownArchiveEvidence({
	evidence,
	subject,
	title
}: KnownArchiveEvidenceProps): React.JSX.Element {
	const view = useKnownArchiveEvidence(evidence, subject);
	const liveEvidence = view.evidence;
	const sourceRoot =
		subject.kind === 'archive' ? liveEvidence.roots[0] : undefined;
	const [showFileDetails, setShowFileDetails] = useState(false);
	const id = useId();
	const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
	const activeTabId = `${id}-${view.tab}-tab`;
	const panelId = `${id}-panel`;
	const health = assessKnownArchiveEvidence({
		...liveEvidence,
		totals: {
			...liveEvidence.totals,
			objects: {
				...liveEvidence.totals.objects,
				workerIssueObjects: 0
			}
		}
	});

	const moveTabFocus = (
		event: React.KeyboardEvent<HTMLButtonElement>,
		index: number
	): void => {
		let nextIndex: number | null = null;
		if (event.key === 'ArrowRight') {
			nextIndex = (index + 1) % knownArchiveEvidenceTabs.length;
		} else if (event.key === 'ArrowLeft') {
			nextIndex =
				(index - 1 + knownArchiveEvidenceTabs.length) %
				knownArchiveEvidenceTabs.length;
		} else if (event.key === 'Home') {
			nextIndex = 0;
		} else if (event.key === 'End') {
			nextIndex = knownArchiveEvidenceTabs.length - 1;
		}
		if (nextIndex === null) return;
		event.preventDefault();
		const nextTab = knownArchiveEvidenceTabs[nextIndex];
		if (nextTab === undefined) return;
		view.selectTab(nextTab.value);
		tabRefs.current[nextIndex]?.focus();
	};

	return (
		<article className="panel detail-panel archive-panel known-archive-evidence">
			<div className="panel-heading known-evidence-heading">
				<div>
					<h2>{title}</h2>
					<span className="muted-inline">
						Updated <LocalDateTime dateTime={liveEvidence.generatedAt} />;{' '}
						{formatEvidenceScope(liveEvidence)}
					</span>
				</div>
				<ArchiveHealthPill
					state={health}
					text={formatEvidenceStatus(liveEvidence)}
				/>
			</div>
			{sourceRoot ? <ArchiveSourceOverview root={sourceRoot} /> : null}
			{subject.kind === 'node' ? (
				<NodeArchiveCheckpoints
					roots={liveEvidence.roots}
					failures={liveEvidence.remoteFailures.failures}
				/>
			) : (
				<EvidenceMetrics
					evidence={liveEvidence}
					sourceDetail={sourceRoot !== undefined}
				/>
			)}
			{sourceRoot ? (
				<div className="archive-source-findings">
					<ArchiveSourceErrorSummary
						root={sourceRoot}
						onInspect={(objectType) => {
							view.selectTab('failures');
							view.failures.changeObjectType(objectType);
							setShowFileDetails(true);
						}}
					/>
					<ArchiveSourceListingSummary root={sourceRoot} />
					<ArchiveRadarObservationPanel
						archiveUrl={sourceRoot.archiveUrlIdentity}
						failures={view.failures}
					/>
				</div>
			) : null}
			<div
				aria-label="Archive health view"
				aria-orientation="horizontal"
				className="archive-health-tabs segmented known-evidence-tabs"
				role="tablist"
			>
				{knownArchiveEvidenceTabs.map((item, index) => (
					<button
						aria-controls={panelId}
						aria-selected={view.tab === item.value}
						className={view.tab === item.value ? 'active' : ''}
						id={`${id}-${item.value}-tab`}
						key={item.value}
						onClick={() => view.selectTab(item.value)}
						onKeyDown={(event) => moveTabFocus(event, index)}
						ref={(element) => {
							tabRefs.current[index] = element;
						}}
						role="tab"
						tabIndex={view.tab === item.value ? 0 : -1}
						type="button"
					>
						{item.label}
						{item.value === 'failures'
							? ` ${formatFindingCounts(liveEvidence)}`
							: ''}
					</button>
				))}
			</div>
			<KnownArchiveEvidenceTabContent
				evidence={liveEvidence}
				panelId={panelId}
				tabId={activeTabId}
				view={view}
				compactSource={sourceRoot !== undefined}
				showFileDetails={showFileDetails}
				onFileDetailsToggle={setShowFileDetails}
			/>
			<KnownArchiveRawEvidence evidence={evidence} />
		</article>
	);
}

function EvidenceMetrics({
	evidence,
	sourceDetail
}: {
	readonly evidence: PublicKnownArchiveEvidence;
	readonly sourceDetail: boolean;
}): React.JSX.Element {
	const objects = evidence.totals.objects;
	return (
		<dl className="known-evidence-metrics">
			{unresolvedListingGapCount(evidence.roots) > 0 ? (
				<Metric
					label="Missing-file listing ranges"
					tone="danger"
					value={unresolvedListingGapCount(evidence.roots)}
				/>
			) : null}
			<Metric
				label="Unresolved remote checks"
				tone={unresolvedRemoteFailureCount(objects) > 0 ? 'danger' : 'neutral'}
				value={unresolvedRemoteFailureCount(objects)}
			/>
			<Metric
				label={
					sourceDetail
						? 'Queued file records'
						: 'Recorded scanning / queued files'
				}
				tone="neutral"
				value={
					sourceDetail
						? objects.pendingObjects
						: `${formatInteger(objects.activeObjects)} / ${formatInteger(objects.pendingObjects)}`
				}
			/>
			<Metric
				label="Verified / recorded files"
				tone="good"
				value={`${formatInteger(objects.verifiedObjects)} / ${formatInteger(objects.totalObjects)}`}
			/>
		</dl>
	);
}

function formatFindingCounts(evidence: PublicKnownArchiveEvidence): string {
	const gaps = unresolvedListingGapCount(evidence.roots);
	return `${formatInteger(unresolvedRemoteFailureCount(evidence.totals.objects))}${gaps > 0 ? ` · ${formatInteger(gaps)} gaps` : ''}`;
}

function formatEvidenceScope(evidence: PublicKnownArchiveEvidence): string {
	const sources = evidence.totals.archiveRoots;
	const nodes = evidence.totals.nodes;
	return `${formatInteger(sources)} archive ${sources === 1 ? 'source' : 'sources'} across ${formatInteger(nodes)} ${nodes === 1 ? 'node' : 'nodes'}`;
}

function formatEvidenceStatus(
	evidence: PublicKnownArchiveEvidence
): string | undefined {
	if (unresolvedListingGapCount(evidence.roots) > 0)
		return 'Missing checkpoint files';
	const objects = evidence.totals.objects;
	if (unresolvedRemoteFailureCount(objects) > 0) {
		return (
			`${formatInteger(unresolvedRemoteFailureCount(objects))} remote ${unresolvedRemoteFailureCount(objects) === 1 ? 'check' : 'checks'}` +
			' unresolved'
		);
	}
	return undefined;
}

function Metric({
	label,
	tone,
	value
}: {
	readonly label: string;
	readonly tone: 'danger' | 'good' | 'neutral' | 'warning';
	readonly value: number | string;
}): React.JSX.Element {
	return (
		<div className={tone}>
			<dt>{label}</dt>
			<dd>{typeof value === 'number' ? formatInteger(value) : value}</dd>
		</div>
	);
}
