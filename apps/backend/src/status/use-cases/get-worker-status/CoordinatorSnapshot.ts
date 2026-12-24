import { getWorstStatus, type StatusLevel } from '../../domain/StatusTypes.js';
import type { WorkerStatusDTO } from './GetWorkerStatus.js';

type Row = Record<string, unknown>;
function row(value: unknown): Row {
	if (typeof value !== 'object' || value === null || Array.isArray(value))
		throw new Error('Missing coordinator data');
	return value as Row;
}
function count(source: Row, field: string): number {
	const value = source[field];
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
		throw new Error('Invalid coordinator metric');
	return value;
}
function level(value: unknown): StatusLevel {
	if (value === 'ok' || value === 'degraded' || value === 'unavailable') return value;
	throw new Error('Invalid coordinator status');
}
function iso(value: unknown): string {
	if (typeof value !== 'string' || !Number.isFinite(Date.parse(value)))
		throw new Error('Invalid coordinator time');
	return new Date(value).toISOString();
}

// The coordinator owns the process-local registry. Copy only typed public
// aggregates, never the worker rows, object sources, headers or host metadata.
export function publicSnapshot(input: unknown): WorkerStatusDTO {
	const data = row(input);
	const a = row(data.archiveWorkers);
	const s = row(data.communityScanners);
	const generatedAt = iso(data.generatedAt);
	if (Math.abs(Date.now() - Date.parse(generatedAt)) > 30_000 ||
		a.telemetryMode !== 'per-worker' || typeof a.startupGraceActive !== 'boolean')
		throw new Error('Expected a fresh local coordinator snapshot');
	const status = level(a.status);
	const communityStatus = level(s.status);
	return {
		generatedAt,
		status: getWorstStatus([status, communityStatus]),
		archiveWorkers: {
			status,
			telemetryMode: 'aggregate-only',
			workers: [],
			activeWorkers: count(a, 'activeWorkers'),
			configuredWorkerProcesses: count(a, 'configuredWorkerProcesses'),
			freshWorkers: count(a, 'freshWorkers'),
			idleWorkers: count(a, 'idleWorkers'),
			lastHeartbeatAt: a.lastHeartbeatAt === null ? null : iso(a.lastHeartbeatAt),
			missingWorkers: count(a, 'missingWorkers'),
			queueActiveWorkers: count(a, 'queueActiveWorkers'),
			queueStaleWorkers: count(a, 'queueStaleWorkers'),
			registeredWorkers: count(a, 'registeredWorkers'),
			startupGraceActive: a.startupGraceActive,
			startupGraceMs: count(a, 'startupGraceMs'),
			staleWorkers: count(a, 'staleWorkers'),
			totalTakenJobs: count(a, 'totalTakenJobs'),
			staleJobAgeMs: count(a, 'staleJobAgeMs')
		},
		communityScanners: {
			status: communityStatus,
			totalScanners: count(s, 'totalScanners'),
			activeScanners: count(s, 'activeScanners'),
			offlineScanners: count(s, 'offlineScanners'),
			degradedScanners: count(s, 'degradedScanners'),
			blacklistedScanners: count(s, 'blacklistedScanners'),
			heartbeatFreshnessMs: count(s, 'heartbeatFreshnessMs')
		}
	};
}

async function readSnapshot(): Promise<WorkerStatusDTO> {
	const response = await fetch('http://127.0.0.1:3000/v1/status/workers', {
		redirect: 'error',
		signal: AbortSignal.timeout(5000)
	});
	if (!response.ok || !response.headers.get('content-type')?.startsWith('application/json')) {
		await response.body?.cancel();
		throw new Error('Coordinator snapshot unavailable');
	}
	return publicSnapshot(await response.json());
}

// One read per interval per process, including a short backoff after errors.
let pending: Promise<WorkerStatusDTO> | undefined;
let expires = 0;
export function coordinatorSnapshot(): Promise<WorkerStatusDTO> {
	if (!pending || Date.now() >= expires) {
		expires = Date.now() + 5000;
		pending = readSnapshot();
	}
	return pending;
}
