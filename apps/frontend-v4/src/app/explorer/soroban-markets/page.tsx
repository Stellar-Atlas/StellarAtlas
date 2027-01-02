import type { Metadata } from 'next';
import { ExplorerEntityNavigation } from '@components/blockchain/explorer-entity-navigation';
import { PageHeading } from '@components/layout/page-heading';
import { MarketBrowser } from './market-browser';

export const metadata: Metadata = {
	title: 'Soroban markets · StellarAtlas',
	description: 'Compare live token reserves and fees across Soroban liquidity pools on Stellar.'
};

export default function SorobanMarketsPage(): React.JSX.Element {
	return (
		<main className="shell">
			<PageHeading eyebrow="Explorer" title="Soroban markets"
				description="Compare pool reserves and fees. Open a pool to check the exact assets and contract."
				aside={<a href="/explorer/markets">Historical pair reports →</a>} />
			<ExplorerEntityNavigation active="soroban-markets" />
			<MarketBrowser />
		</main>
	);
}
