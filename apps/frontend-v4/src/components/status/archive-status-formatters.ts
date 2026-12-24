import type {
	PublicHistoryArchiveObjectEvents,
	PublicHistoryArchiveStatusSummary
} from '@api/types';
import { sanitizeArchiveEvidenceText } from '@domain/history-archive';
import { formatInteger } from '@format/formatters';
type ArchiveEvent = PublicHistoryArchiveObjectEvents['events'][number];
type ArchiveSource = PublicHistoryArchiveStatusSummary['sources'][number];

export function hasIntegrityMismatch(source: ArchiveSource): boolean {
	return source.mismatchCheckpointProofs > 0;
}

export function formatSourceIntegrity(source: ArchiveSource): string {
	if (source.mismatchCheckpointProofs > 0) {
		return `${formatInteger(source.mismatchCheckpointProofs)} confirmed mismatches`;
	}
	if (source.unclassifiedFailures > 0) {
		return 'Not evaluated for legacy evidence';
	}
	return 'No confirmed mismatch';
}

export function hasRemoteCheckIssue(source: ArchiveSource): boolean {
	return (
		source.archiveEvidenceFailures > 0 ||
		(source.rootObjectStatus === 'failed' &&
			(source.rootFailureChannel === 'archive_evidence' ||
				source.rootFailureChannel === 'archive_availability'))
	);
}

export function formatRemoteAvailability(source: ArchiveSource): string {
	if (source.archiveEvidenceFailures > 0) {
		return `${formatInteger(source.archiveEvidenceFailures)} unresolved file checks`;
	}
	if (hasRemoteCheckIssue(source)) return 'Root file check unresolved';
	if (source.rootObjectStatus === 'failed') {
		return source.rootFailureChannel === 'scanner_issue'
			? 'Not determined by scanner'
			: 'Availability unknown';
	}
	if (source.rootObjectStatus === 'pending') return 'Root check queued';
	if (source.rootObjectStatus === 'scanning') return 'Root check in progress';
	if (source.stateStatus === 'unreachable')
		return 'Unreachable at last observation';
	if (source.unclassifiedFailures > 0) return 'Unclassified checks recorded';
	return 'No unresolved remote checks';
}

export function formatCheckpointCoverage(source: ArchiveSource): string {
	if (source.totalCheckpointProofs === 0) return 'No proof rows discovered yet';
	return `${formatInteger(source.verifiedCheckpointProofs)} / ${formatInteger(source.totalCheckpointProofs)} verified`;
}

export function formatSourceState(source: ArchiveSource): string {
	if (source.rootObjectStatus === 'failed') {
		if (source.rootFailureChannel === 'scanner_issue')
			return 'Scanner issue during root check';
		if (source.rootFailureChannel === 'archive_availability')
			return 'Root availability check failed';
		if (source.rootFailureChannel === 'archive_evidence')
			return 'Root file check failed';
		return 'Root check failed; cause unknown';
	}
	if (source.rootObjectStatus === 'verified')
		return 'Latest root state verified';
	if (source.rootObjectStatus === 'scanning')
		return 'Checking latest root state';
	if (source.rootObjectStatus === 'pending') return 'Latest root check queued';
	if (source.stateStatus === 'invalid')
		return 'Invalid state at last observation';
	return source.stateStatus === 'available'
		? 'State captured; root check not queued'
		: 'No current root state captured';
}

export function formatFailureDetail(event: ArchiveEvent): string {
	return formatArchiveFailureDetail(event.error);
}

export function formatArchiveFailureDetail(
	error: ArchiveEvent['error']
): string {
	return error === null
		? 'Failure detail not recorded'
		: sanitizeArchiveEvidenceText(error.message);
}

export function formatArchiveSourceLabel(value: string): string {
	try {
		const url = new URL(value);
		const path = url.pathname === '/' ? '' : url.pathname.replace(/\/$/, '');
		return `${url.protocol}//${url.host}${path}`;
	} catch {
		return sanitizeArchiveEvidenceText(value);
	}
}
