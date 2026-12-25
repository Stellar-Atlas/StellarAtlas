export interface HistoryArchiveFailureAttributionInput {
	readonly failureChannel?: string | null;
	readonly httpStatus?: number | null;
	readonly errorType?: string | null;
	readonly errorMessage?: string | null;
}

// Only positive evidence may identify a source-content fault. A channel is a
// historical routing decision, not a verdict about the operator of the archive.
export const archiveObservationPatterns = {
	localType:
		'^(WORKER_.*|SCANNER_.*|LOCAL_ERROR|HTTP_CLIENT_FAILURE|CATEGORY_(SCANNER|PIPELINE)_FAILURE|BUCKET_CACHE_FAILURE|ARCHIVE_DESTINATION_REFUSED|UNSUPPORTED_OBJECT_TYPE|INVALID_(BUCKET|CATEGORY)_RESPONSE|INVALID_BUCKET_OBJECT)$',
	localCode:
		'(^|[^A-Z0-9_])(ENOSPC|EDQUOT|EROFS|EMFILE|ENFILE|PUBLIC_ARCHIVE_POLICY)([^A-Z0-9_]|$)',
	contentType:
		'^(INVALID_(HISTORY_ARCHIVE|CHECKPOINT)_STATE|CHECKPOINT_STATE_LEDGER_MISMATCH|[A-Z0-9_]*HASH_MISMATCH|CATEGORY_CONTENT_INVALID|ARCHIVE_XDR_ERROR)$',
	bucketMessage: '(^|[^A-Z0-9_])(WRONG BUCKET HASH|Z_DATA_ERROR)([^A-Z0-9_]|$)',
	registrationConflict: '(^|[^A-Z0-9_])PARSED_HISTORY_CONFLICT([^A-Z0-9_]|$)'
} as const;
const observation = Object.fromEntries(
	Object.entries(archiveObservationPatterns).map(([name, pattern]) => [
		name,
		new RegExp(pattern)
	])
) as Record<keyof typeof archiveObservationPatterns, RegExp>;

export type ArchiveObservationAttribution =
	'archive_fault' | 'http_response' | 'scanner_issue' | 'inconclusive';
export function classifyArchiveObservation(
	input: HistoryArchiveFailureAttributionInput
): ArchiveObservationAttribution {
	const type = (input.errorType ?? '')
		.trim()
		.replaceAll('-', '_')
		.toUpperCase();
	const message = (input.errorMessage ?? '').toUpperCase();
	if (
		input.failureChannel === 'scanner_issue' ||
		observation.localType.test(type) ||
		observation.localCode.test(message)
	)
		return 'scanner_issue';
	if (
		typeof input.httpStatus === 'number' &&
		input.httpStatus >= 300 &&
		input.httpStatus <= 599
	)
		return 'http_response';
	if (observation.registrationConflict.test(message)) return 'inconclusive';
	if (
		observation.contentType.test(type) ||
		(type === 'BUCKET_VERIFICATION_FAILED' &&
			observation.bucketMessage.test(message))
	)
		return 'archive_fault';
	return 'inconclusive';
}

// Kept as portable regular-expression sources so indexed SQL reads use the same rules.
export const historyArchiveContentFailurePattern =
	'(CONTENT|CHECKSUM|HASH|MISMATCH|INVALID|XDR|PROOF|MALFORMED|INTEGRITY|CORRUPT|DECODE)';
export const historyArchiveTransportFailurePattern =
	'(TRANSPORT|TIMEOUT|TIMEDOUT|ABORT|CANCEL|ECONN|ENETRESET|EPIPE|EAI_|ENOTFOUND|SOCKET|TLS)';
export const historyArchiveInterruptedMessagePattern =
	'(^|[^A-Z0-9])(ABORTED|ABORT_ERR|ABORTERROR|CANCELED|CANCELLED|ERR_CANCELED|ERR_CANCELLED|ECONNRESET|ECONNABORTED|ENETRESET|EPIPE|ETIMEDOUT|ESOCKETTIMEDOUT|ERR_REQUEST_ABORTED|ERR_STREAM_PREMATURE_CLOSE|UND_ERR_(ABORTED|BODY_TIMEOUT|CONNECT_TIMEOUT|HEADERS_TIMEOUT|SOCKET)|Z_BUF_ERROR|SOCKET HANG UP|CONNECTION RESET|CONNECTION TIMED OUT|CONNECT TIMEOUT|CONNECTION TIMEOUT|CONNECTION TIME[- ]OUT|REQUEST TIMED OUT|REQUEST TIMEOUT|TIMEOUT OF [0-9]+MS EXCEEDED)([^A-Z0-9]|$)';
// Missing detail is only inconclusive for unclassified/generic errors. A blank
// message on a known worker/configuration or content error keeps its attribution.
export const historyArchiveGenericFailureTypePattern =
	'^\\s*(HTTP_?ERROR|ARCHIVE_HTTP_ERROR|UNKNOWN(_ERROR)?|ERROR)?\\s*$';
export const historyArchiveBlankFailureMessagePattern =
	'^\\s*((HTTP_?ERROR|ERROR|UNKNOWN(_ERROR)?)\\s*:?)?\\s*$';

const content = new RegExp(historyArchiveContentFailurePattern);
const transport = new RegExp(historyArchiveTransportFailurePattern);
const interrupted = new RegExp(historyArchiveInterruptedMessagePattern);
const generic = new RegExp(historyArchiveGenericFailureTypePattern);
const blank = new RegExp(historyArchiveBlankFailureMessagePattern);

/** Inconclusive exchange, not proof of archive damage and not proof of a local fault. */
export function isHistoryArchiveInconclusiveTransportFailure(
	input: HistoryArchiveFailureAttributionInput
): boolean {
	if (
		typeof input.httpStatus === 'number' &&
		input.httpStatus >= 300 &&
		input.httpStatus <= 599
	)
		return false;
	const errorType = (input.errorType ?? '')
		.trim()
		.replaceAll('-', '_')
		.toUpperCase();
	if (content.test(errorType)) return false;
	const errorMessage = (input.errorMessage ?? '').toUpperCase();
	return (
		transport.test(errorType) ||
		interrupted.test(errorMessage) ||
		(generic.test(errorType) && blank.test(errorMessage))
	);
}
