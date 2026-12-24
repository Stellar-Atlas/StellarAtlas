import { dirname, relative, resolve, sep } from 'node:path';
import {
	CURRENT_BULK_MINIMUM_FREE_BYTES,
	parseFullHistoryCurrentCapacityAllowance,
	parseFullHistoryCurrentOnlyCapacity,
	SCOPED_CURRENT_RESERVE_ABSOLUTE_BYTES,
	SCOPED_CURRENT_START_ALLOWANCE_BYTES,
	type FullHistoryCurrentCapacityAllowance,
	type FullHistoryCurrentOnlyCapacity
} from '../../full-history-ledger-close-meta/FullHistoryCurrentCapacityAllowance.js';
import {
	parsePairedCurrentAdmissionPolicy,
	type PairedCurrentAdmissionPolicy
} from './FullHistoryPairedCurrentAdmission.js';
import { parseScopedCurrentAttemptPolicy, type ScopedCurrentAttemptPolicy } from './FullHistoryScopedCurrentAttempt.js';
import { parseCurrentPublisherReadyPath } from './FullHistoryCurrentPublisherReady.js';
import {
	parseFullHistoryLedgerEntryCompactSelection,
	type FullHistoryLedgerEntryCompactSelection
} from '../../full-history-ledger-close-meta/FullHistoryLedgerEntryCompactSelection.js';

const maximumIngressBytesPerSecond = 187_500_000;
const maximumFetchConcurrency = 1_024;
const maximumProcessingConcurrency = 64;
const minimumTypedShardLedgers = 64;
const maximumTypedShardLedgers = 1_024;
const maximumCycleLedgers = 65_536;
const sharedMemoryRoot = '/dev/shm';

export interface FullHistoryLedgerCloseMetaServiceConfig {
	readonly digestOnlyProjections?: boolean;
	readonly compactNewPlans?: boolean;
	readonly compactLedgerEntryChanges?: FullHistoryLedgerEntryCompactSelection;
	readonly currentCapacityAllowance?: FullHistoryCurrentCapacityAllowance;
	readonly currentOnlyCapacity?: FullHistoryCurrentOnlyCapacity;
	readonly pairedCurrentAdmission?: PairedCurrentAdmissionPolicy;
	readonly scopedCurrentAttempt?: ScopedCurrentAttemptPolicy;
	readonly currentBulkCommitGuard?: { readonly publisherReadyPath: string };
	readonly admissionCycleCooldownMilliseconds: number;
	readonly admissionEnabled: boolean;
	readonly admissionMaximumDatabaseConnectionBasisPoints: number;
	readonly admissionMaximumDatabaseProbeMilliseconds: number;
	readonly admissionMaximumIoFullPressureBasisPoints: number;
	readonly admissionMaximumIoSomePressureBasisPoints: number;
	readonly admissionMaximumMd0InflightRequests: number;
	readonly admissionRecoveryHealthySamplesRequired: number;
	readonly admissionRetryMilliseconds: number;
	readonly bulkRoot: string;
	readonly cycleLedgerCount: number;
	readonly errorBackoffMilliseconds: number;
	readonly executablePath: string;
	readonly fetchConcurrency: number;
	readonly firstAvailableLedger: number;
	readonly idlePollMilliseconds: number;
	readonly ingressBytesPerSecond: number;
	readonly ingressBurstBytes: number;
	readonly lastAvailableLedger: number | null;
	readonly minimumFreeBytes: bigint;
	readonly minimumFreeBasisPoints: number;
	readonly maximumStoredBytes: bigint;
	readonly networkName: string;
	readonly networkPassphrase: string;
	readonly processingConcurrency: number;
	readonly prioritizeCurrent?: boolean;
	readonly publicationStagingRoot: string | null;
	readonly processTimeoutMilliseconds: number;
	readonly requestTimeoutMilliseconds: number;
	readonly s3Bucket: string;
	readonly s3Region: string;
	readonly sourceBaseUrl: string;
	readonly sourceLedgersPath: string;
	readonly temporaryInputRoot: string;
	readonly typedOutputRoot: string;
	readonly typedShardLedgerCount: number;
}

export function parseFullHistoryLedgerCloseMetaServiceConfig(
	environment: NodeJS.ProcessEnv
): FullHistoryLedgerCloseMetaServiceConfig {
	if (environment.FULL_HISTORY_LEDGER_CLOSE_META_ENABLED !== 'true') {
		throw new Error('FULL_HISTORY_LEDGER_CLOSE_META_ENABLED must equal true');
	}
	const compactLedgerEntryChanges = parseFullHistoryLedgerEntryCompactSelection(environment);
	const compactNewPlans = booleanValue(environment.FULL_HISTORY_LEDGER_CLOSE_META_COMPACT_NEW_PLANS,
		false, 'compact new plans');
	const digestOnlyProjections = booleanValue(
		environment.FULL_HISTORY_LEDGER_CLOSE_META_DIGEST_ONLY_PROJECTIONS,
		false, 'digest-only projections'
	);
	const bulkRoot = absolutePath(
		environment.FULL_HISTORY_BULK_ROOT ?? '/home/observe/stellarbeat-data',
		'bulk storage root'
	);
	const typedOutputRoot = absolutePath(
		environment.FULL_HISTORY_LEDGER_CLOSE_META_TYPED_ROOT ??
			'/home/observe/stellarbeat-data/full-history/typed',
		'typed output root'
	);
	if (!isChild(bulkRoot, typedOutputRoot)) {
		throw new Error('typed output root must be inside the bulk storage root');
	}
	const temporaryInputRoot = absolutePath(
		environment.FULL_HISTORY_LEDGER_CLOSE_META_TEMP_ROOT ??
			'/dev/shm/stellaratlas-full-history-etl',
		'temporary input root'
	);
	if (!isChild(sharedMemoryRoot, temporaryInputRoot)) {
		throw new Error('temporary input root must be a strict child of /dev/shm');
	}
	assertDistinctRoots(temporaryInputRoot, typedOutputRoot);
	const publicationStagingRoot =
		environment.FULL_HISTORY_LEDGER_CLOSE_META_PUBLICATION_STAGING_ROOT ===
		undefined
			? null
			: absolutePath(
					environment.FULL_HISTORY_LEDGER_CLOSE_META_PUBLICATION_STAGING_ROOT,
					'publication staging root'
				);
	if (
		publicationStagingRoot !== null &&
		(publicationStagingRoot === temporaryInputRoot ||
			publicationStagingRoot === typedOutputRoot ||
			isChild(publicationStagingRoot, temporaryInputRoot) ||
			isChild(temporaryInputRoot, publicationStagingRoot) ||
			isChild(publicationStagingRoot, typedOutputRoot) ||
			isChild(typedOutputRoot, publicationStagingRoot))
	) {
		throw new Error(
			'publication staging root must be disjoint from input and typed output roots'
		);
	}
	const ingressBytesPerSecond = integer(
		environment.FULL_HISTORY_LEDGER_CLOSE_META_INGRESS_BYTES_PER_SECOND,
		maximumIngressBytesPerSecond,
		1,
		maximumIngressBytesPerSecond,
		'ingress bytes per second'
	);
	const typedShardLedgerCount = integer(
		environment.FULL_HISTORY_LEDGER_CLOSE_META_SHARD_LEDGERS,
		maximumTypedShardLedgers,
		minimumTypedShardLedgers,
		maximumTypedShardLedgers,
		'typed shard ledgers'
	);
	const admissionEnabled = booleanValue(
		environment.FULL_HISTORY_LEDGER_CLOSE_META_ADMISSION_ENABLED,
		true,
		'admission enabled'
	);
	const cycleLedgerCount = integer(
		environment.FULL_HISTORY_LEDGER_CLOSE_META_CYCLE_LEDGERS,
		admissionEnabled
			? typedShardLedgerCount
			: typedShardLedgerCount * maximumProcessingConcurrency,
		typedShardLedgerCount,
		maximumCycleLedgers,
		'cycle ledgers'
	);
	if (cycleLedgerCount % typedShardLedgerCount !== 0) {
		throw new Error('cycle ledgers must contain whole typed shards');
	}
	const processingConcurrency = integer(
		environment.FULL_HISTORY_LEDGER_CLOSE_META_PROCESSING_CONCURRENCY,
		admissionEnabled ? 1 : maximumProcessingConcurrency,
		1,
		maximumProcessingConcurrency,
		'processing concurrency'
	);
	if (processingConcurrency > cycleLedgerCount / typedShardLedgerCount) {
		throw new Error(
			'processing concurrency cannot exceed the typed shards in one cycle'
		);
	}
	const firstAvailableLedger = integer(
		environment.FULL_HISTORY_LEDGER_CLOSE_META_FIRST_LEDGER,
		3,
		1,
		0xffff_ffff,
		'first available ledger'
	);
	const lastAvailableLedger = optionalInteger(
		environment.FULL_HISTORY_LEDGER_CLOSE_META_LAST_LEDGER,
		firstAvailableLedger,
		0xffff_ffff,
		'last available ledger'
	);
	const prioritizeCurrent = booleanValue(
		environment.FULL_HISTORY_LEDGER_CLOSE_META_PRIORITIZE_CURRENT,
		false,
		'prioritize current'
	);
	if (prioritizeCurrent && lastAvailableLedger !== null) {
		throw new Error('prioritize current cannot be combined with bounded historical replay');
	}
	if (prioritizeCurrent && (!admissionEnabled || processingConcurrency !== 1)) {
		throw new Error('prioritize current requires admission enabled and processing concurrency 1');
	}
	const currentCapacityAllowance = parseFullHistoryCurrentCapacityAllowance(environment);
	if (currentCapacityAllowance !== undefined && !prioritizeCurrent) {
		throw new Error('current capacity allowance requires prioritize current');
	}
	const minimumFreeBytes = positiveBigInt(
		environment.FULL_HISTORY_LEDGER_CLOSE_META_MINIMUM_FREE_BYTES,
		CURRENT_BULK_MINIMUM_FREE_BYTES,
		'minimum free bytes'
	);
	const currentOnlyCapacity = parseFullHistoryCurrentOnlyCapacity(
		environment, minimumFreeBytes, firstAvailableLedger
	);
	const currentBulkCommitGuard = booleanValue(
		environment.FULL_HISTORY_LEDGER_CLOSE_META_CURRENT_BULK_COMMIT_GUARD,
		false, 'current bulk commit guard'
	);
	const pairedCurrentAdmission = parsePairedCurrentAdmissionPolicy(
		environment.FULL_HISTORY_LEDGER_CLOSE_META_CURRENT_ONLY_PAIRED_ADMISSION,
		currentBulkCommitGuard
	);
	const scopedCurrentAttempt = parseScopedCurrentAttemptPolicy(
		environment.FULL_HISTORY_LEDGER_CLOSE_META_SCOPED_CURRENT_ATTEMPT
	);
	const minimumFreeBasisPoints = integer(
		environment.FULL_HISTORY_LEDGER_CLOSE_META_MINIMUM_FREE_BASIS_POINTS,
		0, 0, 10_000, 'minimum free basis points'
	);
	if (currentBulkCommitGuard &&
		(currentOnlyCapacity === undefined || pairedCurrentAdmission === undefined ||
			scopedCurrentAttempt !== undefined || publicationStagingRoot === null ||
			minimumFreeBasisPoints !== 0 || minimumFreeBytes !== CURRENT_BULK_MINIMUM_FREE_BYTES ||
			currentOnlyCapacity.minimumFreeBytes !== CURRENT_BULK_MINIMUM_FREE_BYTES || typedShardLedgerCount !== 128 ||
			cycleLedgerCount !== 128 || processingConcurrency !== 1)) {
		throw new Error('Current bulk commit guard requires the standing paired 128-ledger mode, fixed 50 GB floors, zero basis points and separate staging');
	}
	const publisherReadyPath = currentBulkCommitGuard ? parseCurrentPublisherReadyPath(
		environment.FULL_HISTORY_LEDGER_CLOSE_META_CURRENT_PUBLISHER_READY_FILE
	) : undefined;
	if (scopedCurrentAttempt !== undefined &&
		(currentOnlyCapacity === undefined || pairedCurrentAdmission === undefined ||
			currentOnlyCapacity.minimumFreeBytes !== SCOPED_CURRENT_RESERVE_ABSOLUTE_BYTES ||
			pairedCurrentAdmission.minimumUnreservedBytes < SCOPED_CURRENT_RESERVE_ABSOLUTE_BYTES + SCOPED_CURRENT_START_ALLOWANCE_BYTES ||
			scopedCurrentAttempt.startLedger < currentOnlyCapacity.minimumLedger ||
			minimumFreeBytes !== 4n * 1024n ** 4n || minimumFreeBasisPoints !== 500 ||
			typedShardLedgerCount !== 128 || cycleLedgerCount !== 128 || processingConcurrency !== 1)) {
		throw new Error('Scoped current attempt requires the exact ordinary floor, paired allowance and one 128-ledger shard');
	}
	if ((currentOnlyCapacity === undefined) !== (pairedCurrentAdmission === undefined)) {
		throw new Error('current-only capacity and paired admission must be configured together');
	}
	if (currentOnlyCapacity !== undefined) {
		if (!prioritizeCurrent) throw new Error('current-only capacity requires prioritize current');
		if (currentCapacityAllowance !== undefined) {
			throw new Error('current-only capacity cannot be combined with an expiring allowance');
		}
		if (cycleLedgerCount !== typedShardLedgerCount) {
			throw new Error('paired current admission requires one typed shard per cycle');
		}
	}
	if (
		lastAvailableLedger !== null &&
		(lastAvailableLedger - firstAvailableLedger + 1) % typedShardLedgerCount !==
			0
	) {
		throw new Error('bounded ledger range must contain whole typed shards');
	}
	const admissionMaximumIoFullPressureBasisPoints = integer(
		environment.FULL_HISTORY_LEDGER_CLOSE_META_ADMISSION_MAX_IO_FULL_BASIS_POINTS,
		500,
		0,
		10_000,
		'admission maximum full I/O pressure basis points'
	);
	const admissionMaximumIoSomePressureBasisPoints = integer(
		environment.FULL_HISTORY_LEDGER_CLOSE_META_ADMISSION_MAX_IO_SOME_BASIS_POINTS,
		2_500,
		0,
		10_000,
		'admission maximum some I/O pressure basis points'
	);
	if (
		admissionMaximumIoFullPressureBasisPoints >
		admissionMaximumIoSomePressureBasisPoints
	) {
		throw new Error(
			'admission maximum full I/O pressure cannot exceed some I/O pressure'
		);
	}
	return Object.freeze({
		compactNewPlans,
		digestOnlyProjections,
		...(compactLedgerEntryChanges === undefined ? {} : { compactLedgerEntryChanges }),
		...(currentCapacityAllowance === undefined ? {} : { currentCapacityAllowance }),
		...(currentOnlyCapacity === undefined ? {} : { currentOnlyCapacity: scopedCurrentAttempt === undefined
			? currentOnlyCapacity : Object.freeze({ ...currentOnlyCapacity, scopedReserve: true as const }) }),
		...(pairedCurrentAdmission === undefined ? {} : { pairedCurrentAdmission }),
		...(scopedCurrentAttempt === undefined ? {} : { scopedCurrentAttempt }),
		...(publisherReadyPath === undefined ? {} : {
			currentBulkCommitGuard: Object.freeze({ publisherReadyPath })
		}),
		admissionCycleCooldownMilliseconds: integer(
			environment.FULL_HISTORY_LEDGER_CLOSE_META_ADMISSION_CYCLE_COOLDOWN_MS,
			30_000,
			1_000,
			3_600_000,
			'admission cycle cooldown'
		),
		admissionEnabled,
		admissionMaximumDatabaseConnectionBasisPoints: integer(
			environment.FULL_HISTORY_LEDGER_CLOSE_META_ADMISSION_MAX_DATABASE_CONNECTION_BASIS_POINTS,
			7_500,
			1,
			10_000,
			'admission maximum database connection basis points'
		),
		admissionMaximumDatabaseProbeMilliseconds: integer(
			environment.FULL_HISTORY_LEDGER_CLOSE_META_ADMISSION_MAX_DATABASE_PROBE_MS,
			250,
			1,
			60_000,
			'admission maximum database probe latency'
		),
		admissionMaximumIoFullPressureBasisPoints,
		admissionMaximumIoSomePressureBasisPoints,
		admissionMaximumMd0InflightRequests: integer(
			environment.FULL_HISTORY_LEDGER_CLOSE_META_ADMISSION_MAX_MD0_INFLIGHT_REQUESTS,
			64,
			0,
			1_000_000,
			'admission maximum md0 in-flight requests'
		),
		admissionRecoveryHealthySamplesRequired: integer(
			environment.FULL_HISTORY_LEDGER_CLOSE_META_ADMISSION_RECOVERY_HEALTHY_SAMPLES_REQUIRED,
			3,
			1,
			60,
			'admission recovery healthy samples required'
		),
		admissionRetryMilliseconds: integer(
			environment.FULL_HISTORY_LEDGER_CLOSE_META_ADMISSION_RETRY_MS,
			30_000,
			1_000,
			3_600_000,
			'admission retry'
		),
		bulkRoot,
		cycleLedgerCount,
		errorBackoffMilliseconds: integer(
			environment.FULL_HISTORY_LEDGER_CLOSE_META_ERROR_BACKOFF_MS,
			30_000,
			1_000,
			300_000,
			'error backoff'
		),
		executablePath: absolutePath(
			environment.FULL_HISTORY_LEDGER_CLOSE_META_EXECUTABLE ??
				'/home/observe/stellarbeat-data/Observer/apps/full-history-etl/bin/stellaratlas-full-history-etl',
			'ETL executable'
		),
		fetchConcurrency: integer(
			environment.FULL_HISTORY_LEDGER_CLOSE_META_FETCH_CONCURRENCY,
			12,
			1,
			maximumFetchConcurrency,
			'fetch concurrency'
		),
		firstAvailableLedger,
		idlePollMilliseconds: integer(
			environment.FULL_HISTORY_LEDGER_CLOSE_META_IDLE_POLL_MS,
			30_000,
			1_000,
			300_000,
			'idle poll'
		),
		ingressBytesPerSecond,
		ingressBurstBytes: integer(
			environment.FULL_HISTORY_LEDGER_CLOSE_META_INGRESS_BURST_BYTES,
			18_750_000,
			1,
			ingressBytesPerSecond,
			'ingress burst bytes'
		),
		lastAvailableLedger,
		minimumFreeBytes,
		minimumFreeBasisPoints,
		maximumStoredBytes: positiveBigInt(
			environment.FULL_HISTORY_LEDGER_CLOSE_META_MAXIMUM_STORED_BYTES,
			40n * 1_024n ** 4n,
			'maximum stored bytes'
		),
		networkName: boundedName(
			environment.FULL_HISTORY_LEDGER_CLOSE_META_NETWORK_NAME ?? 'pubnet',
			'network name'
		),
		networkPassphrase: boundedText(
			environment.FULL_HISTORY_NETWORK_PASSPHRASE,
			'network passphrase',
			1_024
		),
		processingConcurrency,
		prioritizeCurrent,
		publicationStagingRoot,
		processTimeoutMilliseconds: integer(
			environment.FULL_HISTORY_LEDGER_CLOSE_META_PROCESS_TIMEOUT_MS,
			3_600_000,
			60_000,
			3_600_000,
			'process timeout'
		),
		requestTimeoutMilliseconds: integer(
			environment.FULL_HISTORY_LEDGER_CLOSE_META_REQUEST_TIMEOUT_MS,
			60_000,
			5_000,
			300_000,
			'request timeout'
		),
		s3Bucket: boundedName(
			environment.FULL_HISTORY_LEDGER_CLOSE_META_S3_BUCKET ??
				'aws-public-blockchain',
			'S3 bucket'
		),
		s3Region: boundedName(
			environment.FULL_HISTORY_LEDGER_CLOSE_META_S3_REGION ?? 'us-east-2',
			'S3 region'
		),
		sourceBaseUrl: httpsUrl(
			environment.FULL_HISTORY_LEDGER_CLOSE_META_SOURCE_BASE_URL ??
				'https://aws-public-blockchain.s3.us-east-2.amazonaws.com'
		),
		sourceLedgersPath: boundedText(
			environment.FULL_HISTORY_LEDGER_CLOSE_META_LEDGERS_PATH ??
				'v1.1/stellar/ledgers/pubnet',
			'ledger path',
			1_024
		),
		temporaryInputRoot,
		typedOutputRoot,
		typedShardLedgerCount
	});
}

function booleanValue(
	value: string | undefined,
	fallback: boolean,
	field: string
): boolean {
	if (value === undefined) return fallback;
	if (value === 'true') return true;
	if (value === 'false') return false;
	throw new Error(`${field} must equal true or false`);
}

function optionalInteger(
	value: string | undefined,
	minimum: number,
	maximum: number,
	field: string
): number | null {
	if (value === undefined || value.trim().length === 0) return null;
	return integer(value, minimum, minimum, maximum, field);
}

function integer(
	value: string | undefined,
	fallback: number,
	minimum: number,
	maximum: number,
	field: string
): number {
	const parsed = value === undefined ? fallback : Number(value);
	if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
		throw new Error(
			`${field} must be an integer between ${minimum} and ${maximum}`
		);
	}
	return parsed;
}

function positiveBigInt(
	value: string | undefined,
	fallback: bigint,
	field: string
): bigint {
	if (value === undefined) return fallback;
	if (!/^[1-9][0-9]{0,19}$/.test(value)) {
		throw new Error(`${field} must be a positive decimal integer`);
	}
	return BigInt(value);
}

function absolutePath(value: string, field: string): string {
	if (value.length === 0 || value.length > 4_096 || !value.startsWith('/')) {
		throw new Error(`${field} must be a bounded absolute path`);
	}
	const path = resolve(value);
	if (path === dirname(path))
		throw new Error(`${field} cannot be filesystem root`);
	return path;
}

function assertDistinctRoots(temporary: string, typed: string): void {
	if (
		temporary === typed ||
		isChild(temporary, typed) ||
		isChild(typed, temporary)
	) {
		throw new Error('temporary input and typed output roots must be disjoint');
	}
}

function isChild(parent: string, candidate: string): boolean {
	const child = relative(parent, candidate);
	return child.length > 0 && child !== '..' && !child.startsWith(`..${sep}`);
}

function boundedName(value: string, field: string): string {
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) {
		throw new Error(`${field} is invalid`);
	}
	return value;
}

function boundedText(
	value: string | undefined,
	field: string,
	maximumBytes: number
): string {
	if (
		value === undefined ||
		value.trim().length === 0 ||
		Buffer.byteLength(value, 'utf8') > maximumBytes
	) {
		throw new Error(`${field} is required and must be bounded`);
	}
	return value;
}

function httpsUrl(value: string): string {
	const url = new URL(value);
	if (
		url.protocol !== 'https:' ||
		url.username.length > 0 ||
		url.password.length > 0 ||
		url.search.length > 0 ||
		url.hash.length > 0
	) {
		throw new Error('source base URL must be credential-free HTTPS');
	}
	return url.href.replace(/\/$/, '');
}
