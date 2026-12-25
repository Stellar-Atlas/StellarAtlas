import {
	catalogueInputLimit,
	contractCatalogueNetwork,
	contractVerificationGuidePath,
	verifiedContractsHref,
	verifiedContractsPath,
	type CatalogueQuery,
	type CatalogueResult,
	type ContractCatalogue,
	type ContractCatalogueItem
} from '@api/verified-contract-catalogue';
import { publicNetworkPassphrase } from '@api/explorer-current-account-snapshot';
import { withExplorerReturnTo } from '@api/explorer-return-context';
import { isContractAccount } from '@domain/classic-account';
import { LocalDateTime } from '../local-date-time';
import styles from './explorer-verified-contracts.module.css';
import entity from './explorer-entity.module.css';

export function VerifiedContractFilters({ query }: {
	readonly query: CatalogueQuery | null;
}): React.JSX.Element {
	const limit = query?.limit ?? 25;
	const sizes = [...new Set([10, 25, 50, limit])].sort((a, b) => a - b);
	return (
		<section className={entity.panel} aria-label="Search verified contracts">
			<form className={styles.filters} action={verifiedContractsPath} method="get">
				<label>
					<span>Contract address or GitHub repository</span>
					<input type="search" name="q" defaultValue={query?.q ?? ''} maxLength={catalogueInputLimit}
						placeholder="C-address or owner/repo" aria-describedby="catalogue-help"
						autoCapitalize="none" spellCheck={false} autoComplete="off" />
				</label>
				<label>
					<span>Per page</span>
					<select name="limit" defaultValue={limit}>
						{sizes.map((size) => <option key={size} value={size}>{size}</option>)}
					</select>
				</label>
				<button type="submit">Search</button>
			</form>
			<div className={styles.help}>
				<p id="catalogue-help" className={entity.muted}>
					Paste a full C-address or GitHub repository URL, or type an owner/repo prefix.
				</p>
				{query && (query.q || query.cursor || query.limit !== 25) && (
					<a href={verifiedContractsPath}>Clear filters</a>
				)}
			</div>
			{!query && (
				<p role="alert" className={entity.error}>
					Invalid search or page link. Enter a full contract address or a GitHub owner/repository prefix, or{' '}
					<a href={verifiedContractsPath}>start at the first page</a>.
				</p>
			)}
		</section>
	);
}

function RepositoryFilters({ items, query }: {
	readonly items: ContractCatalogue['items'];
	readonly query: CatalogueQuery;
}): React.JSX.Element {
	const owners = new Set(items.map(({ source }) => source.repository.slice(0, source.repository.indexOf('/')).toLowerCase()));
	const filters = [...owners].sort().map(owner => (
		<a key={owner} aria-current={query.q === owner + '/' ? 'true' : undefined}
			href={verifiedContractsHref({ q: owner + '/', limit: query.limit, cursor: null })}>
			{owner}
		</a>
	));
	return (
		<nav aria-label="Filter by GitHub owner" className={styles.owners}>
			{owners.size > 4 ? (
				<details>
					<summary>GitHub owners on this page ({owners.size})</summary>
					<div>{filters}</div>
				</details>
			) : (
				<div><span>GitHub owners on this page</span>{filters}</div>
			)}
		</nav>
	);
}

function VerifiedContractRow({ row, mainnet, origin, query }: {
	readonly row: ContractCatalogueItem;
	readonly mainnet: boolean;
	readonly origin: string;
	readonly query: CatalogueQuery;
}): React.JSX.Element {
	const detail = withExplorerReturnTo('/explorer/contracts/' + row.contractId, origin) + '#build-provenance';
	const ledger = withExplorerReturnTo('/explorer/ledgers/' + row.observedLedger, origin);
	const ledgerLabel = row.observedLedger.toLocaleString('en-US');
	const { source } = row;
	const repository = source.repository.toLowerCase();
	return (
		<li className={styles.row}>
			<div className={styles.rowHead}>
				<h3>{source.repository}</h3>
				<span className={styles.attested}>Build attested</span>
			</div>
			<div className={styles.address}>
				{mainnet ? <a href={detail}><code>{row.contractId}</code></a> : <code>{row.contractId}</code>}
			</div>
			<p className={styles.observation}>
				<span>Observed ledger {mainnet ? <a href={ledger}>{ledgerLabel}</a> : ledgerLabel}</span>
				<span>Checked <LocalDateTime dateTime={row.checkedAt} /></span>
			</p>
			<div className={styles.links}>
				<a href={source.url} rel="noreferrer">Source <code>{source.commit.slice(0, 8)}</code></a>
				{source.workflow && <a href={source.workflow} rel="noreferrer">Workflow</a>}
				{source.run && <a href={source.run} rel="noreferrer">Build run</a>}
				{source.attestation && <a href={source.attestation} rel="noreferrer">Attestation JSON</a>}
				{query.q !== repository && (
					<a href={verifiedContractsHref({ q: repository, limit: query.limit, cursor: null })}>
						Filter by repository prefix
					</a>
				)}
			</div>
			<details className={styles.hashes}>
				<summary>Full commit and Wasm hash</summary>
				<dl className={styles.identities}>
					<div><dt>Source commit</dt><dd><code>{source.commit}</code></dd></div>
					<div><dt>Wasm SHA-256</dt><dd><code>{row.wasmSha256}</code></dd></div>
				</dl>
			</details>
		</li>
	);
}

function VerifiedContractRows({ catalogue, query }: {
	readonly catalogue: ContractCatalogue;
	readonly query: CatalogueQuery;
}): React.JSX.Element {
	const origin = verifiedContractsHref(query);
	const firstPage = verifiedContractsHref({ ...query, cursor: null });
	const mainnet = catalogue.networkPassphrase === publicNetworkPassphrase;
	const { items, nextCursor } = catalogue;
	const unchecked = mainnet && !items.length && !query.cursor && isContractAccount(query.q)
		? withExplorerReturnTo('/explorer/contracts/' + query.q, origin) + '#build-provenance'
		: null;
	return (
		<section className={entity.panel} aria-labelledby="verified-contract-results">
			<header className={styles.resultsHead}>
				<h2 id="verified-contract-results">Catalogue results</h2>
				<span className={styles.network}>{contractCatalogueNetwork(catalogue.networkPassphrase)}</span>
			</header>
			<p className={entity.muted}>
				This catalogue lists build attestations, not every contract on the network.
				Each signed build matched the Wasm observed via RPC at that ledger.
				Contracts can change. Attestations do not prove ownership or safety.
			</p>
			{!mainnet && <p className={entity.muted}>Contract and ledger detail links are available for Mainnet records only.</p>}
			{items.length ? (
				<>
					<ul className={styles.evidence} aria-label="Evidence for all results">
						<li>{items.length + (items.length === 1 ? ' contract' : ' contracts') + ' on this page'}</li>
						<li>Source reproduction: <strong>Not assessed</strong></li>
						<li>Security audit: <strong>Not assessed</strong></li>
					</ul>
					<RepositoryFilters items={items} query={query} />
					<ul className={styles.rows} aria-label="Contracts with build attestations">
						{items.map((row) => <VerifiedContractRow key={row.contractId} row={row} mainnet={mainnet} origin={origin} query={query} />)}
					</ul>
				</>
			) : (
				<p role="status">{query.cursor ? 'No records remain on this page.' : query.q
					? 'No recorded attestations match this search.' : 'No build attestations are recorded for this network yet.'}</p>
			)}
			{!items.length && !query.cursor && !isContractAccount(query.q) && (query.q || mainnet) && (
				<p className={entity.muted}>
					{query.q && <>Try a shorter GitHub owner prefix or <a href={verifiedContractsPath}>browse all recorded builds</a>. </>}
					{mainnet && <>For public names and domains, search the <a href="/explorer/address-directory">address directory</a>.</>}
				</p>
			)}
			{unchecked && (
				<p><a href={unchecked}>Open this contract</a> and select <strong>Check build</strong> to look for a published attestation.</p>
			)}
			{(query.cursor || nextCursor) && (
				<nav aria-label="Verified contract pages" className={styles.pagination}>
					{query.cursor && <a href={firstPage}>First page</a>}
					{nextCursor && <a href={verifiedContractsHref({ ...query, cursor: nextCursor })}>Next page →</a>}
				</nav>
			)}
		</section>
	);
}

export function VerifiedContractResults({ result, query }: {
	readonly result: CatalogueResult;
	readonly query: CatalogueQuery;
}): React.JSX.Element {
	if (result.kind === 'ready') return <VerifiedContractRows catalogue={result.catalogue} query={query} />;
	const rejected = result.kind === 'query_rejected';
	return (
		<section className={entity.panel} aria-label="Catalogue results">
			<p role="alert" className={entity.error}>{rejected ? (query.cursor ? 'This page link is no longer valid for the search.' : 'The catalogue could not use these search filters.')
				: 'The verified-contract catalogue is unavailable right now.'}</p>
			<p><a href={rejected ? verifiedContractsHref({ ...query, cursor: null, q: query.cursor ? query.q : '' }) : verifiedContractsHref(query)}>
				{rejected ? 'Return to the first page' : 'Try again'}
			</a></p>
		</section>
	);
}

export function VerificationLinks(): React.JSX.Element {
	return (
		<div className={styles.guide}>
			<a href="/developer/verification">Verify a build</a>
			<a href={contractVerificationGuidePath}>Verification guide</a>
		</div>
	);
}
