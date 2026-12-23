import { Suspense } from 'react';
import {
	accountDirectoryPath,
	directoryHref,
	directoryQueryMax,
	directoryQueryMin,
	loadDirectory,
	validDirectoryAddress,
	validDirectoryQuery
} from '@api/account-directory';
import { ExplorerEntityNavigation } from '@components/blockchain/explorer-entity-navigation';
import styles from '@components/blockchain/explorer-entity.module.css';
import { PageHeading } from '@components/layout/page-heading';
import directory from './directory.module.css';

type SearchParams = { q?: string | string[]; cursor?: string | string[] };

export default async function AddressDirectoryPage({ searchParams }: {
	readonly searchParams: Promise<SearchParams>;
}): Promise<React.JSX.Element> {
	const params = await searchParams;
	const q = typeof params.q === 'string' ? params.q.trim() : '';
	const validQuery = typeof params.q === 'string' && params.q.length <= directoryQueryMax
		&& validDirectoryQuery(q);
	const cursor = typeof params.cursor === 'string' && validDirectoryAddress(params.cursor)
		? params.cursor : undefined;

	return (
		<main className="shell">
			<PageHeading eyebrow="Explorer" title="Address directory"
				description="Find Stellar mainnet accounts and contracts by public label, domain or address." />
			<div className={styles.workspace}>
				<ExplorerEntityNavigation active="address-directory" />
				<section className={styles.panel} aria-label="Search the address directory">
					<form action={accountDirectoryPath} method="get" className={directory.search}>
						<label htmlFor="directory-query">Name, domain or Stellar address</label>
						<input id="directory-query" name="q" type="search" defaultValue={q.slice(0, directoryQueryMax)}
							aria-describedby="directory-help" minLength={directoryQueryMin} maxLength={directoryQueryMax}
							autoComplete="off" spellCheck={false} required />
						<button type="submit">Search</button>
					</form>
					<p id="directory-help" className={styles.muted}>
						Enter at least three characters from the start of a name, domain or address, or paste a full G or C address.
					</p>
					{params.q === undefined && (
						<p className={directory.examples}>
							Browse by prefix: <a href={directoryHref('stellar')}>Stellar</a>{' · '}
							<a href={directoryHref('GBA')}>GBA…</a>{' · '}
							<a href={directoryHref('CBA')}>CBA…</a>
						</p>
					)}
					{params.q !== undefined && !validQuery && (
						<p role="alert" className={styles.error}>Enter a search of 3–80 characters.</p>
					)}
				</section>
				{validQuery && (
					<Suspense key={directoryHref(q, cursor)} fallback={
						<section className={styles.panel} aria-busy="true">
							<p role="status">Searching the directory…</p>
						</section>
					}>
						<DirectoryResults query={q} cursor={cursor} />
					</Suspense>
				)}
			</div>
		</main>
	);
}

async function DirectoryResults({ query, cursor }: {
	readonly query: string;
	readonly cursor?: string;
}): Promise<React.JSX.Element> {
	const result = await loadDirectory(query, cursor).catch(() => null);
	return (
		<section className={styles.panel} aria-labelledby="directory-results-heading">
			<h2 id="directory-results-heading">Directory results</h2>
			{!result ? (
				<p role="alert" className={styles.error}>The address directory is temporarily unavailable. Try again shortly.</p>
			) : (
				<>
					{!result.upstreamReady && <p role="status">Imported labels are currently unavailable.</p>}
					{result.items.length === 0 && (
						<p>{result.upstreamReady ? <>No directory entries for <bdi>{query}</bdi>.</> : 'No available entries.'}</p>
					)}
					{result.items.length > 0 && (
						<>
							<p className={styles.muted}>Labels are attributed claims, not proof of identity or ownership.</p>
							<ul className={directory.results}>
								{result.items.map(entry => (
									<li key={entry.address}>
										<a className={styles.hash} href={`/explorer/${entry.addressKind === 'account' ? 'accounts' : 'contracts'}/${entry.address}`}>
											{entry.address}
										</a>
										<div className={directory.claims}>
											{entry.atlas && <Claim publisher="StellarAtlas" {...entry.atlas} />}
											{entry.imported && <Claim publisher="StellarExpert" {...entry.imported} />}
											{entry.removed && <p className={styles.muted}>StellarExpert label removed</p>}
											{entry.conflicts && <p className={styles.muted}>Sources disagree.</p>}
										</div>
									</li>
								))}
							</ul>
						</>
					)}
					{(cursor || result.nextCursor) && (
						<nav className={directory.examples} aria-label="Directory pages">
							{cursor && <a href={directoryHref(query)}>First page</a>}
							{result.nextCursor && <a href={directoryHref(query, result.nextCursor)}>Next page</a>}
						</nav>
					)}
				</>
			)}
		</section>
	);
}

function Claim({ publisher, name, domain }: {
	readonly publisher: string;
	readonly name: string;
	readonly domain: string | null;
}): React.JSX.Element {
	return (
		<p>
			<strong><bdi>{name}</bdi></strong>
			{domain && <> · <bdi>{domain}</bdi></>}{' '}
			<span className={styles.muted}>· {publisher}</span>
		</p>
	);
}
