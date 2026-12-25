import {
	archiveObservationPatterns as patterns,
	historyArchiveContentFailurePattern,
	historyArchiveTransportFailurePattern,
	historyArchiveInterruptedMessagePattern,
	historyArchiveGenericFailureTypePattern,
	historyArchiveBlankFailureMessagePattern
} from 'shared';

/** Read-time provenance only: never change retry policy or rewrite historical channels. */
export function archiveObservationAttributionSql(alias: string): string {
	if (!/^[a-z_][a-z0-9_]*$/i.test(alias))
		throw new Error('Invalid failure SQL alias');
	const type = `upper(replace(trim(coalesce(${alias}."errorType", '')), '-', '_'))`;
	const message = `upper(coalesce(${alias}."errorMessage", ''))`;
	return `case
		when ${alias}."failureChannel" = 'scanner_issue' or ${type} ~ '${patterns.localType}' or ${message} ~ '${patterns.localCode}' then 'scanner_issue'
		when ${alias}."httpStatus" between 300 and 599 then 'http_response'
		when ${message} ~ '${patterns.registrationConflict}' then 'inconclusive'
		when ${type} ~ '${patterns.contentType}' or (${type} = 'BUCKET_VERIFICATION_FAILED' and ${message} ~ '${patterns.bucketMessage}') then 'archive_fault'
		else 'inconclusive' end`;
}

/** Alias is source-owned SQL, never user input. Same rule as the shared public classifier. */
export function historyArchiveInconclusiveTransportFailureSql(
	alias: string
): string {
	if (!/^[a-z_][a-z0-9_]*$/i.test(alias))
		throw new Error('Invalid failure SQL alias');
	const type = `upper(replace(coalesce(${alias}."errorType", ''), '-', '_'))`;
	const message = `upper(coalesce(${alias}."errorMessage", ''))`;
	return `(not coalesce(${alias}."httpStatus" between 300 and 599, false)
		and not (${type} ~ '${historyArchiveContentFailurePattern}')
		and (${type} ~ '${historyArchiveTransportFailurePattern}'
			or ${message} ~ '${historyArchiveInterruptedMessagePattern}'
			or (${type} ~ '${historyArchiveGenericFailureTypePattern}'
				and ${message} ~ '${historyArchiveBlankFailureMessagePattern}')))`;
}
