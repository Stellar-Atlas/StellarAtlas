import { renderToStaticMarkup } from 'react-dom/server';
import { parseStatusLivePayload } from '@api/status-live-contract';
import { createStatusLivePayload } from '../../../api/__tests__/support/status-live-contract-fixtures';
import { StatusSnapshot, rememberReadings } from '../status-snapshot';

describe('initial status readings', () => {
	it('shows all four components without claiming that missing samples are healthy', () => {
		const html = renderToStaticMarkup(<StatusSnapshot readings={{}} />);
		expect(html.match(/<strong>Unavailable<\/strong>/g)).toHaveLength(4);
		expect(html).toContain('Public API');
		expect(html).toContain('Network monitoring');
		expect(html).toContain('Archive evidence');
		expect(html).toContain('Archive workers');
		expect(html).not.toContain('stat-card good');
	});

	it('keeps the original dates through outages and out-of-order replies', () => {
		const sample = parseStatusLivePayload(createStatusLivePayload(), true);
		if (!sample?.api || !sample.workers || !sample.dataQuality)
			throw Error('Expected a full status fixture');
		const input = {
			api: sample.api,
			workers: sample.workers,
			dataQuality: sample.dataQuality,
			archiveSummary: sample.archiveSummary
		};
		const first = rememberReadings({}, input);
		const unavailable = rememberReadings(first, {
			...input,
			api: { ...input.api, status: 'unavailable' },
			archiveSummary: undefined
		});
		expect(unavailable).toEqual(first);
		for (const generatedAt of [
			'invalid',
			'2000-01-01T00:00:00Z',
			'2999-01-01T00:00:00Z'
		]) {
			expect(
				rememberReadings(first, {
					...input,
					api: { ...input.api, status: 'degraded', generatedAt }
				})
			).toEqual(first);
		}
		const html = renderToStaticMarkup(
			<StatusSnapshot readings={unavailable} />
		);
		expect(html).toContain('Last recorded ' + input.api.generatedAt);
		expect(html).toContain('9 / 10 checkpoints');
		expect(html).not.toContain('archive.example');
	});
});
