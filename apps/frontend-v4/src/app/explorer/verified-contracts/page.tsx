import type { Metadata } from 'next';
import { Suspense } from 'react';
import {
	loadContractCatalogue,
	parseCatalogueQuery,
	verifiedContractsHref,
	type CatalogueQuery,
	type CatalogueSearchParams
} from '@api/verified-contract-catalogue';
import { ExplorerEntityNavigation } from '@components/blockchain/explorer-entity-navigation';
import {
	VerifiedContractFilters,
	VerifiedContractResults,
	VerificationLinks
} from '@components/blockchain/explorer-verified-contracts';
import styles from '@components/blockchain/explorer-entity.module.css';
import { PageHeading } from '@components/layout/page-heading';

export const metadata: Metadata = {
	title: 'Verified contracts · StellarAtlas',
	description: 'Find recorded Stellar contract build attestations by C-address or GitHub repository.'
};

async function CatalogueResults({ query }: { readonly query: CatalogueQuery }): Promise<React.JSX.Element> {
	return <VerifiedContractResults query={query} result={await loadContractCatalogue(query)} />;
}

export default async function VerifiedContractsPage({ searchParams }: {
	readonly searchParams: Promise<CatalogueSearchParams>;
}): Promise<React.JSX.Element> {
	const query = parseCatalogueQuery(await searchParams);
	return (
		<main className="shell">
			<PageHeading eyebrow="Explorer" title="Verified contracts"
				description="Find the GitHub source and signed build behind an observed Stellar contract."
				aside={<VerificationLinks />} />
			<div className={styles.workspace}>
				<ExplorerEntityNavigation active="verified-contracts" />
				<VerifiedContractFilters query={query} />
				{query && (
					<Suspense key={verifiedContractsHref(query)} fallback={
						<section className={styles.panel} aria-label="Catalogue results" aria-busy="true">
							<p role="status">Loading verified contracts…</p>
						</section>
					}>
						<CatalogueResults query={query} />
					</Suspense>
				)}
			</div>
		</main>
	);
}
