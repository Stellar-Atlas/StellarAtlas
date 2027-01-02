import { useEffect, useRef, useState } from 'react';
import {
	isClassicAccount,
	isContractAccount
} from '../../../domain/classic-account';
import { loadHolders } from './holders';
import { amount, short } from './labels';
import type { Pool } from './use-reserves';
import styles from './markets.module.css';

type List = Awaited<ReturnType<typeof loadHolders>>;

function percent(raw: string, supply: string | null) {
	if (!supply || supply === '0' || BigInt(raw) > BigInt(supply)) return '—';
	const value = Number((BigInt(raw) * 1000000n) / BigInt(supply)) / 10000;
	return value === 0
		? '<0.0001%'
		: value.toLocaleString('en-US', { maximumFractionDigits: 4 }) + '%';
}

export function Holders({ pool, sequence }: { pool: Pool; sequence: number }) {
	const valid =
		pool.kind !== 'Concentrated' &&
		['aquarius', 'phoenix', 'soroswap'].includes(pool.venue);
	const [query, search] = useState('');
	const [owner, select] = useState('');
	const [data, save] = useState<List>();
	const [failed, fail] = useState(false);
	const [version, reload] = useState(0);
	const latest = useRef({ pool, sequence });
	useEffect(() => {
		latest.current = { pool, sequence };
	}, [pool, sequence]);
	useEffect(() => {
		if (!valid) return;
		const controller = new AbortController();
		const { signal } = controller;
		const at = latest.current;
		save(undefined);
		fail(false);
		loadHolders(at.pool, at.sequence, signal, owner ? [owner] : [])
			.then((result) => {
				if (!signal.aborted) save(result);
			})
			.catch(() => {
				if (!signal.aborted) fail(true);
			});
		return () => controller.abort();
	}, [owner, valid, version]);
	if (!valid)
		return (
			<p>
				{pool.kind === 'Concentrated'
					? 'This pool uses positions across tick ranges. Atlas does not yet index their owners.'
					: 'Atlas does not yet index share balances for this pool.'}
			</p>
		);
	const id = query.trim();
	return (
		<>
			<p>
				{owner
					? 'Checking a single address.'
					: 'Current LP shares, largest first. Candidates come from the latest 100 indexed share events in 20,000 ledgers. Inactive owners can be missing.'}
			</p>
			<form
				className={styles.lookup}
				onSubmit={(e) => {
					e.preventDefault();
					select(id);
					reload((n) => n + 1);
				}}
			>
				<input
					aria-label="Pool share owner"
					placeholder="Check a G… or C… address"
					value={query}
					onChange={(e) => search(e.target.value)}
				/>
				<button
					type="submit"
					disabled={!isClassicAccount(id) && !isContractAccount(id)}
				>
					Check shares
				</button>
				{owner && (
					<button
						type="button"
						onClick={() => {
							select('');
							search('');
						}}
					>
						Show ranking
					</button>
				)}
			</form>
			{data ? (
				<>
					<div className={styles.sources}>
						Share token{' '}
						<a href={'/explorer/contracts/' + data.token}>
							{short(data.token)}
						</a>
						<span>
							{data.checked} balances checked at{' '}
							{data.ledger.toLocaleString('en-US')}
						</span>
						{data.total && data.rows.length > 0 && (
							<span>
								{percent(
									data.rows.reduce((s, r) => s + BigInt(r.raw), 0n).toString(),
									data.total
								)}{' '}
								of outstanding shares shown
							</span>
						)}
					</div>
					{!data.rows.length && (
						<p>
							No positive balance confirmed. Missing or archived entries do not
							establish a zero balance.
						</p>
					)}
					<div className={styles.scroller}>
						{data.rows.map((r, i) => (
							<div key={r.owner} className={styles.rank}>
								<span>
									{i + 1}.{' '}
									<a
										title={r.owner}
										href={
											'/explorer/' +
											(r.owner.startsWith('G') ? 'accounts/' : 'contracts/') +
											r.owner
										}
									>
										{short(r.owner)}
									</a>
								</span>
								<strong>
									{amount({
										id: data.token,
										asset: null,
										raw: r.raw,
										decimals: data.decimals
									})}{' '}
									shares
								</strong>
								<span>{percent(r.raw, data.total)}</span>
							</div>
						))}
					</div>
				</>
			) : failed ? (
				<p>
					Share lookup unavailable.{' '}
					<button type="button" onClick={() => reload((n) => n + 1)}>
						Retry
					</button>
				</p>
			) : (
				<p role="status">Checking live share balances…</p>
			)}
		</>
	);
}
