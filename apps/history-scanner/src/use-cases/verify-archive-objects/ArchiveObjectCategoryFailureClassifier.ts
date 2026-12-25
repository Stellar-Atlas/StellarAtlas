import type { HistoryArchiveObjectFailureDTO } from '../../domain/scan/ScanCoordinatorService.js';
import { ParsedHistoryRegistrationConflictError } from '../../infrastructure/services/ParsedHistoryRegistrationConflictError.js';
import { isArchiveXdrError } from '../../domain/scanner/ArchiveXdrError.js';
import {
	archiveAvailabilityFailure,
	archiveEvidenceFailure,
	ScannerIssueError,
	scannerIssueFailure
} from './ArchiveObjectFailure.js';

const transportErrorCodes = new Set([
	'ABORT_ERR',
	'ECONNABORTED',
	'ECONNRESET',
	'ENETRESET',
	'EPIPE',
	'ERR_REQUEST_ABORTED',
	'ERR_STREAM_PREMATURE_CLOSE',
	'ETIMEDOUT',
	'UND_ERR_ABORTED',
	'UND_ERR_BODY_TIMEOUT',
	'UND_ERR_CONNECT_TIMEOUT',
	'UND_ERR_HEADERS_TIMEOUT',
	'UND_ERR_SOCKET',
	'Z_BUF_ERROR'
]);

const contentErrorCodes = new Set(['Z_DATA_ERROR']);

export function classifyCategoryVerificationFailure(
	error: unknown,
	httpStatus: number
): HistoryArchiveObjectFailureDTO {
	if (error instanceof ScannerIssueError) {
		return scannerIssueFailure({
			error,
			errorType: 'category_scanner_failure'
		});
	}
	if (error instanceof ParsedHistoryRegistrationConflictError) {
		// Our stored identity and this batch disagree. Neither input is an
		// independent reference for deciding which one is incorrect.
		// Preserve the non-retryable discrepancy and its history; the public
		// attribution classifier does not equate this channel with source blame.
		return archiveEvidenceFailure({
			error,
			errorType: 'parsed_history_registration_conflict',
			httpStatus
		});
	}
	if (isArchiveXdrError(error) || hasErrorCode(error, contentErrorCodes)) {
		return archiveEvidenceFailure({
			error,
			errorType: 'category_content_invalid',
			httpStatus
		});
	}
	if (hasErrorCode(error, transportErrorCodes)) {
		return archiveAvailabilityFailure({
			error,
			errorType: 'archive_transport_error',
			httpStatus
		});
	}
	return scannerIssueFailure({
		error,
		errorType: 'category_pipeline_failure'
	});
}

function hasErrorCode(error: unknown, codes: ReadonlySet<string>): boolean {
	let current: unknown = error;
	const seen = new Set<unknown>();
	while (
		typeof current === 'object' &&
		current !== null &&
		!seen.has(current)
	) {
		seen.add(current);
		const candidate = current as {
			readonly cause?: unknown;
			readonly code?: unknown;
		};
		if (typeof candidate.code === 'string' && codes.has(candidate.code)) {
			return true;
		}
		current = candidate.cause;
	}
	return false;
}
