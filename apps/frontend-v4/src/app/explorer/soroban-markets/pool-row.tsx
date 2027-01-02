import type { Pool } from './use-reserves';
import styles from './markets.module.css';

type Token = Pool['tokens'][number];
const short = (id: string) => id.slice(0, 5) + '…' + id.slice(-5);

export function symbol(token: Token): string {
	if (token.asset === 'native') return 'XLM';
	return token.asset?.split(':')[0] || short(token.id);
}

// Keep even the smallest unit of a large i128 reserve. Never round through Number.
export function amount(token: Token): string {
	const places = token.decimals;
	if (places === null) return token.raw + ' base units';
	const padded = token.raw.padStart(places + 1, '0');
	const dot = padded.length - places;
	const fraction = padded.slice(dot).replace(/0+$/, '');
	return BigInt(padded.slice(0, dot)).toLocaleString('en-US') + (fraction ? '.' + fraction : '');
}

export function funded(pool: Pool): boolean {
	return pool.tokens.every(token => token.raw !== '0');
}

export function poolName(pool: Pool): string {
	return pool.tokens.map(symbol).join(' / ');
}

export const venues = { aquarius: 'Aquarius', phoenix: 'Phoenix', comet: 'Comet', curve: 'Curve' };

function ContractLink({ id }: { readonly id: string }): React.JSX.Element {
	return <a href={'/explorer/contracts/' + id}>{id}</a>;
}

function Mark({ token }: { readonly token: Token }): React.JSX.Element {
	const code = symbol(token);
	const tone = (token.id.charCodeAt(4) * 37 + token.id.charCodeAt(5)) % 360;
	return <span className={styles.mark} style={{ background: 'hsl(' + tone + ' 52% 78%)' }}>
		{token.asset ? code.slice(0, 1) : 'C'}
	</span>;
}

export function PoolRow({ pool, current }: {
	readonly pool: Pool;
	readonly current: boolean;
}): React.JSX.Element {
	const label = poolName(pool);
	const fee = pool.feeBps === null ? null : pool.feeBps / 100 + '%';
	return (
		<details className={styles.pool} data-updated={current || undefined}>
			<summary className={styles.grid}>
				<span className={styles.name}>
					<span className={styles.marks} aria-hidden="true">
						{pool.tokens.map(token => <Mark key={token.id} token={token} />)}
					</span>
					<span>
						<strong>{label}</strong>
						<small>{short(pool.id)}{pool.paused && <b> · Paused</b>}{!funded(pool) && <b> · Empty reserve</b>}</small>
					</span>
				</span>
				<span className={styles.protocol}>
					{venues[pool.venue]} <small>{pool.kind}{pool.weights && ' ' + pool.weights.join('/')}</small>
				</span>
				<span className={styles.fee}>{fee ? <>{fee}<span> fee</span></> : 'Fee unavailable'}</span>
				<span className={styles.reserves}>
					{pool.tokens.map(token => (
						<span key={token.id}><strong>{amount(token)}</strong> <span>{symbol(token)}</span></span>
					))}
				</span>
				<span className={styles.chevron} aria-hidden="true" />
			</summary>
			<div className={styles.detail}>
				<div>
					<h3>Pool contract</h3>
					<ContractLink id={pool.id} />
					{pool.observed && <p>Detected from contract activity. Check the address before relying on this pool.</p>}
					{pool.changedAt !== null && <p>Reserves changed at ledger {pool.changedAt.toLocaleString('en-US')} during this session.</p>}
					{fee === null && <p>No fixed fee reported.</p>}
				</div>
				{pool.tokens.map(token => {
					const issuer = token.asset?.split(':')[1];
					return <div key={token.id}>
						<h3>{symbol(token)} · {token.asset === 'native' ? 'Native token' : 'Token contract'}</h3>
						<ContractLink id={token.id} />
						{issuer && <><h3>Issuer</h3><a href={'/explorer/accounts/' + issuer}>{issuer}</a></>}
						<p>{token.raw} base units{token.decimals !== null && ' · ' + token.decimals + ' decimals'}</p>
					</div>;
				})}
			</div>
		</details>
	);
}
