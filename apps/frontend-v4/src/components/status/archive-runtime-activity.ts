export interface ArchiveRuntimeActivity {
	readonly activeChecks: number;
	readonly staleChecks: number;
}

interface ArchiveObjectSample {
	readonly freshActiveObjects: number;
	readonly staleActiveObjects: number;
}

interface ArchiveWorkerSnapshot {
	readonly activeWorkers: number;
	readonly configuredWorkerProcesses?: number;
	readonly lastHeartbeatAt: string | null;
	readonly legacyAggregate?: true;
	readonly registeredWorkers: number;
	readonly staleWorkers: number;
	readonly telemetryMode?: 'aggregate-only' | 'per-worker';
}

export function resolveArchiveRuntimeActivity(
	sample: ArchiveObjectSample,
	workers: ArchiveWorkerSnapshot
): ArchiveRuntimeActivity {
	// A configured coordinator can report zero registrations. The queue
	// snapshot may predate that observation and must not replace it.
	const hasLiveWorkerSnapshot =
		workers.registeredWorkers > 0 ||
		workers.lastHeartbeatAt !== null ||
		(workers.telemetryMode === 'aggregate-only' &&
			!workers.legacyAggregate &&
			(workers.configuredWorkerProcesses ?? 0) > 0);
	if (hasLiveWorkerSnapshot) {
		return {
			activeChecks: workers.activeWorkers,
			staleChecks: workers.staleWorkers
		};
	}

	return {
		activeChecks: sample.freshActiveObjects,
		staleChecks: sample.staleActiveObjects
	};
}
