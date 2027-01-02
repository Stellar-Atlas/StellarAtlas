import { useId, useState, type ReactNode } from 'react';
import styles from './markets.module.css';

type Props = { title: string; help: string; children: ReactNode };

export function MarketStat({ title, help, children }: Props) {
	const tip = useId();
	const [visible, setVisible] = useState(false);
	return (
		<div
			className={styles.stat}
			onPointerEnter={(e) => { if (e.pointerType === 'mouse') setVisible(true); }}
			onPointerLeave={(e) => { if (e.pointerType === 'mouse') setVisible(false); }}
			onBlur={() => setVisible(false)}
			onKeyDown={(e) => { if (e.key === 'Escape') setVisible(false); }}
		>
			<button
				type="button"
				className={styles.statTitle}
				aria-describedby={tip}
				aria-expanded={visible}
				onFocus={(e) => { if (e.currentTarget.matches(':focus-visible')) setVisible(true); }}
				onClick={(e) => {
					e.currentTarget.focus({ preventScroll: true });
					setVisible(e.detail === 0 ? true : !visible);
				}}
			>
				{title}
				<svg aria-hidden="true" width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5">
					<circle cx="10" cy="10" r="8" />
					<path strokeLinecap="round" d="M10 9v5M10 6v.25" />
				</svg>
			</button>
			{children}
			<div role="tooltip" id={tip} className={styles.explanation} hidden={!visible}>{help}</div>
		</div>
	);
}
