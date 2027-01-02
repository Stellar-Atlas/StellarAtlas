import { useState } from 'react';
import { amount, symbol, short, poolName, funded, venues } from './labels';
import { poolRate } from './pool-rate';
import { PoolActivity } from './pool-activity';
import { ProtocolIcon } from './protocols';
import { snapshotLedger } from './snapshots';
import { type Mark as Estimate, units, usd } from './prices';
import type { MarketPool, MarketToken } from './market-metadata';
import styles from './markets.module.css';

function ContractLink({ id }: { readonly id: string }): React.JSX.Element {
	return <a href={'/explorer/contracts/' + id}>{id}</a>;
}

function Mark({ token }: { readonly token: MarketToken }): React.JSX.Element {
	const code = symbol(token);
	const [broken, fail] = useState<string | null>(null);
	const tone =
		215 + ((token.id.charCodeAt(4) * 37 + token.id.charCodeAt(5)) % 65);
	return (
		<span
			className={styles.mark}
			title={token.name ?? code}
			style={{ background: 'hsl(' + tone + ' 78% 88%)' }}
		>
			{token.logo && token.logo !== broken ? (
				<img
					src={token.logo}
					alt=""
					loading="lazy"
					width="30"
					height="30"
					referrerPolicy="no-referrer"
					onError={() => fail(token.logo ?? null)}
				/>
			) : (
				code.slice(0, 1).toUpperCase()
			)}
		</span>
	);
}

const spotUsd = new Intl.NumberFormat('en-US', {
	style: 'currency',
	currency: 'USD',
	maximumSignificantDigits: 6
});
const displayRate = new Intl.NumberFormat('en-US', {
	maximumSignificantDigits: 7
});
function PoolPrice({
	pool,
	prices
}: {
	pool: MarketPool;
	prices: Map<string, Estimate>;
}) {
	const [a, b] = pool.tokens;
	const ratio = poolRate(pool);
	if (!a || !b || !ratio)
		return (
			<span className={styles.prices}>
				{pool.tokens.map((t) => (
					<span key={t.id}>
						{symbol(t)} <strong>{usd(prices.get(t.id)?.price ?? null)}</strong>
					</span>
				))}
				<small>USD reference only</small>
			</span>
		);
	const inverse = b.asset === 'native' || a.asset?.startsWith('USDC:');
	const [base, quote, price] = inverse
		? ([b, a, 1 / ratio] as const)
		: ([a, b, ratio] as const);
	const mark = prices.get(quote.id);
	const priceUsd =
		mark && !mark.path.includes(base.id) ? price * mark.price : null;
	const formatted =
		price > 1e10 || price < 1e-7
			? price.toExponential(5)
			: displayRate.format(price);
	return (
		<span
			className={styles.prices}
			title="Spot rate before swap fees and price impact. USD uses the quote token’s market reference."
		>
			<span>1 {symbol(base)} =</span>
			<span>
				<strong>
					{formatted} {symbol(quote)}
				</strong>
			</span>
			{priceUsd !== null && Number.isFinite(priceUsd) && (
				<small>
					≈ {spotUsd.format(priceUsd)} per {symbol(base)}
				</small>
			)}
		</span>
	);
}

export function PoolRow({
	pool,
	current,
	prices,
	value,
	sequence
}: {
	readonly pool: MarketPool;
	readonly prices: Map<string, Estimate>;
	readonly value: number | null;
	readonly sequence: number;
	readonly current: boolean;
}): React.JSX.Element {
	const label = poolName(pool);
	const [open, setOpen] = useState(false);
	const ledger = snapshotLedger(pool);
	const thin = pool.tokens.some(
		(t) => (prices.get(t.id)?.depth ?? Infinity) < 100
	);
	const fee =
		pool.feeBps === null ? null : Number((pool.feeBps / 100).toFixed(6)) + '%';
	return (
		<details
			name="selected-market"
			className={styles.pool}
			onToggle={(e) => setOpen(e.currentTarget.open)}
			data-updated={current || undefined}
		>
			<summary className={styles.grid}>
				<span className={styles.name}>
					<span className={styles.marks} aria-hidden="true">
						{pool.tokens.map((token) => (
							<Mark key={token.id} token={token} />
						))}
					</span>
					<span className={styles.pair}>
						<strong>{label}</strong>
						<small>
							{short(pool.id)}
							{value !== null && ' · ≈ ' + usd(value)}
							{thin && <b> · Thin</b>}
							{pool.paused && <b> · Paused</b>}
							{!funded(pool) && <b> · Empty reserve</b>}
						</small>
					</span>
				</span>
				<span className={styles.protocol}>
					<span className={styles.venue}>
						<ProtocolIcon venue={pool.venue} />
						{venues[pool.venue]}
					</span>
					<small>
						{pool.kind}
						{pool.weights && ' ' + pool.weights.join('/')}
					</small>
					{ledger && (
						<small className={styles.snapshot}>
							Snapshot · {ledger.toLocaleString('en-US')}
						</small>
					)}
				</span>
				<span className={styles.fee}>
					{fee ? (
						<>
							{fee}
							<span> fee</span>
						</>
					) : pool.venue === 'curve' ? (
						'Variable'
					) : (
						'Fee unavailable'
					)}
				</span>
				<PoolPrice pool={pool} prices={prices} />
				<span className={styles.reserves}>
					{pool.tokens.map((token) => (
						<span key={token.id}>
							<strong>{amount(token)}</strong> <span>{symbol(token)}</span>
						</span>
					))}
				</span>
				<span className={styles.chevron} aria-hidden="true" />
			</summary>
			{open && <PoolActivity pool={pool} sequence={sequence} prices={prices} />}
			<div className={styles.detail}>
				<div>
					<h3>Pool contract</h3>
					<ContractLink id={pool.id} />
					{pool.observed && (
						<p>
							Detected from contract activity. Check the address before relying
							on this pool.
						</p>
					)}
					{pool.changedAt !== null && (
						<p>
							Reserves changed at ledger{' '}
							{pool.changedAt.toLocaleString('en-US')} during this session.
						</p>
					)}
					<p>
						{fee
							? 'Swap fee: ' +
								fee +
								' (' +
								pool.feeBps +
								' bps). Excludes network fees and price impact.'
							: pool.baseFeeBps !== undefined
								? 'Variable fee · ' +
									pool.baseFeeBps / 100 +
									'% base, adjusted for imbalance.'
								: 'No fixed fee reported.'}
					</p>
					{pool.external && (
						<p>
							Tick {pool.external.tick.toLocaleString('en-US')} ·{' '}
							{pool.external.liquidity === '0'
								? 'No active liquidity.'
								: 'Balances include out-of-range positions. Price uses the current tick’s square-root price.'}
						</p>
					)}
				</div>
				{pool.tokens.map((token) => {
					const mark = prices.get(token.id),
						qty = units(token);
					const issuer = token.asset?.split(':')[1];
					return (
						<div key={token.id}>
							<h3>
								{symbol(token)} ·{' '}
								{token.asset === 'native' ? 'Native token' : 'Token contract'}
							</h3>
							{token.name && token.name !== symbol(token) && (
								<p className={styles.tokenName}>{token.name}</p>
							)}
							<ContractLink id={token.id} />
							{issuer && (
								<>
									<h3>Issuer</h3>
									<a href={'/explorer/accounts/' + issuer}>{issuer}</a>
								</>
							)}
							<p>
								{mark
									? 'Market reference: ' +
										usd(mark.price) +
										' per token' +
										(qty !== null ? ' · ≈ ' + usd(qty * mark.price) : '')
									: 'No USD estimate'}
								{mark &&
									(mark.path.length === 1
										? ' · USDC reference'
										: ' · ' +
											(mark.path.length - 1) +
											'-pool route · ' +
											usd(mark.depth) +
											' estimated depth')}
							</p>
							<p>
								{token.raw} base units
								{token.decimals !== null &&
									' · ' + token.decimals + ' decimals'}
							</p>
						</div>
					);
				})}
			</div>
		</details>
	);
}
