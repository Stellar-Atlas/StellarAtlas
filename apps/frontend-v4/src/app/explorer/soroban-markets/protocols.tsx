/// <reference types="next/image-types/global" />
import aquarius from './marks/aquarius.svg';
import curve from './marks/curve.svg';
import phoenix from './marks/phoenix.svg';
import soroswap from './marks/soroswap.svg';
import sushi from './marks/sushi.svg';
import { venues } from './labels';
import type { Pool } from './use-reserves';
import styles from './markets.module.css';

const marks: Partial<Record<Pool['venue'], { src: string }>> = {
	aquarius,
	curve,
	phoenix,
	soroswap,
	sushi
};

export function ProtocolIcon({ venue }: { venue: Pool['venue'] }) {
	const mark = marks[venue];
	return mark ? (
		<img
			className={styles.brand}
			src={mark.src}
			width="22"
			height="22"
			alt=""
		/>
	) : (
		<span className={styles.initial} aria-hidden="true">
			{venues[venue][0]}
		</span>
	);
}

export function Protocols({
	pools,
	value,
	onChange
}: {
	pools: readonly Pool[];
	value: string;
	onChange: (id: string) => void;
}) {
	const counts = new Map<string, number>();
	for (const p of pools) counts.set(p.venue, (counts.get(p.venue) ?? 0) + 1);
	return (
		<div
			className={styles.protocols}
			role="group"
			aria-label="Filter by protocol"
		>
			<button type="button" aria-pressed={!value} onClick={() => onChange('')}>
				<svg
					width="18"
					height="18"
					viewBox="0 0 18 18"
					fill="currentColor"
					aria-hidden="true"
				>
					<rect width="7" height="7" rx="2" />
					<rect x="10" width="7" height="7" rx="2" />
					<rect y="10" width="7" height="7" rx="2" />
					<rect x="10" y="10" width="7" height="7" rx="2" />
				</svg>
				All protocols <span>{pools.length}</span>
			</button>
			{(Object.keys(venues) as Pool['venue'][]).map((id) => (
				<button
					type="button"
					key={id}
					onClick={() => onChange(id === value ? '' : id)}
					aria-pressed={id === value}
				>
					<ProtocolIcon venue={id} /> {venues[id]}{' '}
					<span>{counts.get(id) ?? 0}</span>
				</button>
			))}
		</div>
	);
}
