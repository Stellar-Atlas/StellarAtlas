import type { Metadata } from 'next';
import { ExplorerEntityNavigation } from '@components/blockchain/explorer-entity-navigation';
import { PageHeading } from '@components/layout/page-heading';
import { MarketBrowser } from './market-browser';
import styles from './markets.module.css';

export const metadata: Metadata = {
	title: 'Soroban markets · StellarAtlas',
	description:
		'Compare live token reserves and fees across Soroban liquidity pools on Stellar.'
};

export default function SorobanMarketsPage(): React.JSX.Element {
	return (
		<main className={'shell ' + styles.markets}>
			<PageHeading
				eyebrow="Explorer"
				title="Soroban markets"
				description="Compare prices, reserves and fees. Open a pool for trades, liquidity and holders."
				aside={
					<a className={styles.history} href="/explorer/markets">
						Historical pair reports →
					</a>
				}
			/>
			<ExplorerEntityNavigation active="soroban-markets" />
			<MarketBrowser />
		</main>
	);
}
