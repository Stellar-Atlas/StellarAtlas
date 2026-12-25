import type { StatusDashboardProps } from './status-dashboard';
import { StatCard } from '../stat-card';
import { combineStatusLevels } from './status-dashboard-headlines';

const sections = {
	api: ['Public API', 'API reachability'],
	network: ['Network monitoring', 'Completed network scans'],
	workers: ['Archive workers', 'Verification runtime, not archive integrity'],
	proof: ['Archive evidence', 'Verified checkpoints, not live availability']
} as const;

type Key = keyof typeof sections;
type Reading = { generatedAt: string; value: string };
export type StatusReadings = Partial<Record<Key, Reading>>;

export function rememberReadings(
	previous: StatusReadings,
	{
		api,
		dataQuality,
		workers,
		archiveSummary
	}: Pick<StatusDashboardProps, 'api' | 'dataQuality' | 'workers'> &
		Partial<Pick<StatusDashboardProps, 'archiveSummary'>>
): StatusReadings {
	const result = { ...previous };
	function keep(key: Key, generatedAt: string, value: string) {
		const time = Date.parse(generatedAt);
		if (!Number.isFinite(time) || time > Date.now()) return;
		if (result[key] && time < Date.parse(result[key].generatedAt)) return;
		result[key] = { generatedAt: new Date(time).toISOString(), value };
	}
	if (api.status !== 'unavailable')
		keep(
			'api',
			api.generatedAt,
			api.status === 'ok' ? 'Responded' : 'Degraded'
		);

	const scan = dataQuality.scans.networkScan;
	const level = combineStatusLevels(
		scan.status,
		dataQuality.dataFreshness.networkScan.status
	);
	if (level !== 'unavailable')
		keep(
			'network',
			dataQuality.generatedAt,
			`${scan.completedScans} / ${scan.totalScans} scans${level === 'degraded' ? ' · degraded' : ''}`
		);
	const runtime = workers.archiveWorkers;
	if (runtime.status !== 'unavailable')
		keep(
			'workers',
			workers.generatedAt,
			`${runtime.freshWorkers} / ${runtime.configuredWorkerProcesses} fresh${runtime.status === 'degraded' ? ' · degraded' : ''}`
		);
	const progress = archiveSummary?.canonicalProofProgress;
	if (archiveSummary && progress && progress.totalCheckpoints > 0)
		keep(
			'proof',
			archiveSummary.generatedAt,
			`${progress.verifiedCheckpoints} / ${progress.totalCheckpoints} checkpoints`
		);
	return result;
}

export function StatusSnapshot({
	readings
}: {
	readonly readings: StatusReadings;
}): React.JSX.Element {
	return (
		<section className="status-dashboard" aria-label="Last recorded status">
			<p className="status-stream-notice">
				These are previous readings, not live health checks. Reload for a newer
				snapshot.
			</p>
			<div className="stats-grid">
				{(Object.keys(sections) as Key[]).map((key) => {
					const [label, description] = sections[key];
					const reading = readings[key];
					return (
						<StatCard
							key={key}
							label={label}
							value={reading?.value ?? 'Unavailable'}
							detail={
								reading
									? `Last recorded ${reading.generatedAt} · ${description}`
									: `${description} · No previous reading available.`
							}
						/>
					);
				})}
			</div>
		</section>
	);
}
