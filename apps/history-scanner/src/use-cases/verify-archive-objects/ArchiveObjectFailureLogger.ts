import type { Logger } from 'logger';
import { classifyArchiveObservation } from 'shared';
import type { HistoryArchiveObjectFailureDTO } from '../../domain/scan/ScanCoordinatorService.js';

export function logArchiveObjectFailure(
	logger: Logger,
	remoteId: string,
	failure: HistoryArchiveObjectFailureDTO
): void {
	const context = {
		errorMessage: failure.errorMessage,
		errorType: failure.errorType,
		httpStatus: failure.httpStatus ?? null,
		remoteId
	};
	const attribution = classifyArchiveObservation(failure);
	if (attribution === 'scanner_issue') {
		logger.error('History archive scanner failed locally', context);
		return;
	}
	logger.warn(
		attribution === 'http_response'
			? 'History archive request received an unsuccessful HTTP response'
			: attribution === 'archive_fault'
				? 'History archive object failed integrity verification'
				: 'History archive check was inconclusive; fault location is unknown',
		context
	);
}
