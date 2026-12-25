import { Suspense } from 'react';
import {
	accountDirectoryPath,
	directoryHref,
	directoryQueryMax,
	directoryQueryMin,
	loadDirectory,
	validDirectoryAddress,
	validDirectoryQuery,
	validTag
} from '@api/account-directory';
import { ExplorerEntityNavigation } from '@components/blockchain/explorer-entity-navigation';
import { ExplorerAccountFederation } from '@components/blockchain/explorer-account-federation';
import styles from '@components/blockchain/explorer-entity.module.css';
import { PageHeading } from '@components/layout/page-heading';
import directory from './directory.module.css';

type SearchParams = { q?: string | string[]; cursor?: string | string[]; tag?: string | string[] };
const categories = ['exchange', 'custodian', 'defi', 'application', 'infra', 'sdf', 'unsafe', 'malicious'];

export default async function AddressDirectoryPage({ searchParams }: {
	readonly searchParams: Promise<SearchParams>;
}): Promise<React.JSX.Element> {
	const params = await searchParams;
	const q = typeof params.q === 'string' ? params.q.trim() : '';
	const tag = validTag(params.tag) ? params.tag : undefined;
	const validQuery = (params.tag === undefined || tag !== undefined)
		&& (params.q === undefined || (typeof params.q === 'string' && params.q.length <= directoryQueryMax
		&& (!q || validDirectoryQuery(q))));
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
						{tag && <input type="hidden" name="tag" value={tag} />}
						<label htmlFor="directory-query">Name, domain or Stellar address</label>
						<input id="directory-query" name="q" type="search" defaultValue={q.slice(0, directoryQueryMax)}
							aria-describedby="directory-help" minLength={directoryQueryMin} maxLength={directoryQueryMax}
							autoComplete="off" spellCheck={false} placeholder="Search by prefix or paste an address" />
						<button type="submit">Search</button>
					</form>
					<p id="directory-help" className={styles.muted}>
						Use at least three characters. Paste a full G address to check federation.
					</p>
					<nav className={directory.tags} aria-label="Filter by source tag">
						<a href={directoryHref(q)} aria-current={!tag ? 'true' : undefined}>All tags</a>
						{[...new Set([...categories, ...(tag ? [tag] : [])])].map(value => (
							<a key={value} href={directoryHref(q, undefined, value)}
								aria-current={tag === value ? 'true' : undefined}>{value}</a>
						))}
						{(tag || q) && <a href={accountDirectoryPath}>Reset</a>}
					</nav>
					{!validQuery && (
						<p role="alert" className={styles.error}>Use a valid tag and a search of 3–80 characters.</p>
					)}
				</section>
				{validQuery && (
					<Suspense key={directoryHref(q, cursor, tag)} fallback={
						<section className={styles.panel} aria-busy="true">
							<p role="status">Searching the directory…</p>
						</section>
					}>
						<DirectoryResults query={q} cursor={cursor} tag={tag} />
					</Suspense>
				)}
			</div>
		</main>
	);
}

async function DirectoryResults({ query, cursor, tag }: {
	readonly query: string;
	readonly cursor?: string;
	readonly tag?: string;
}): Promise<React.JSX.Element> {
	const result = await loadDirectory(query, cursor, tag).catch(() => null);
	return (
		<section className={styles.panel} aria-labelledby="directory-results-heading">
			<h2 id="directory-results-heading">{query || tag ? 'Matches' : 'All addresses'}</h2>
			{!tag && validDirectoryAddress(query.toUpperCase()) &&
				<ExplorerAccountFederation active network="mainnet" accountId={query.toUpperCase()} />}
			{!result ? (
				<p role="alert" className={styles.error}>The address directory is temporarily unavailable. Try again shortly.</p>
			) : (
				<>
					{!result.upstreamReady && <p role="status">Imported labels are currently unavailable.</p>}
					{result.items.length === 0 && (
						<p>{result.upstreamReady ? 'No directory entries match these filters.' : 'No available entries.'}</p>
					)}
					{result.items.length > 0 && (
						<>
							<p className={styles.muted}>
								{result.importDate && <>StellarExpert import · <time dateTime={result.importDate}>{result.importDate}</time> · </>}
								Source labels and tags do not verify ownership.
							</p>
							<ul className={directory.results}>
								{result.items.map(entry => (
									<li key={entry.address}>
										<div className={directory.claims}>
											{entry.atlas && <Claim publisher="StellarAtlas" {...entry.atlas} />}
											{entry.imported && <Claim publisher="StellarExpert" {...entry.imported} />}
											{entry.removed && <p className={styles.muted}>StellarExpert label removed</p>}
											{entry.conflicts && <p className={styles.muted}>Sources disagree.</p>}
										</div>
										<div className={directory.claims}>
											<span className={styles.muted}>{entry.addressKind === 'account' ? 'Account' : 'Contract'}</span>
											<a className={styles.hash} href={`/explorer/${entry.addressKind === 'account' ? 'accounts' : 'contracts'}/${entry.address}`}>
												{entry.address}
											</a>
										</div>
									</li>
								))}
							</ul>
						</>
					)}
					{(cursor || result.nextCursor) && (
						<nav className={directory.examples} aria-label="Directory pages">
							{cursor && <a href={directoryHref(query, undefined, tag)}>First page</a>}
							{result.nextCursor && <a href={directoryHref(query, result.nextCursor, tag)}>Next page</a>}
						</nav>
					)}
				</>
			)}
		</section>
	);
}

function Claim({ publisher, name, domain, tags }: {
	readonly publisher: string;
	readonly name: string;
	readonly domain: string | null;
	readonly tags: string[];
}): React.JSX.Element {
	return (
		<div>
			<strong><bdi>{name}</bdi></strong>
			{domain && <> · <bdi>{domain}</bdi></>}{' '}
			<span className={styles.muted}>· {publisher}</span>
			{tags.length > 0 && <div className={directory.tags}>
				{tags.map(tag => <a key={tag} href={directoryHref('', undefined, tag)}
					data-warning={/^(malicious|unsafe|scam|phishing)$/i.test(tag) || undefined}>{tag}</a>)}
			</div>}
		</div>
	);
}
