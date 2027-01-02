import type { ReactNode } from 'react';
import Link from 'next/link';
import { DocsLayout } from 'fumadocs-ui/layouts/docs';
import '../../../generated/fumadocs.css';
import {
	getDocsTree,
	getDocsOperations
} from '../../components/docs/docs-catalog';
import { collectDocsSearchItems } from '../../components/docs/docs-search-model';
import { marketDataSearch } from '../../components/docs/developer-guide-market-data';
import { DeveloperDocsProvider } from '../../components/docs/developer-docs-provider';
import { AtlasAnalytics } from '../../components/atlas-analytics';

export default async function DeveloperLayout({
	children
}: {
	children: ReactNode;
}): Promise<React.JSX.Element> {
	const tree = await getDocsTree();
	return (
		<DeveloperDocsProvider
			searchItems={collectDocsSearchItems(tree, [
				...(await getDocsOperations()),
				...marketDataSearch
			])}
		>
			<DocsLayout
				tree={tree}
				nav={{ title: 'StellarAtlas Developers', url: '/docs' }}
				themeSwitch={{ enabled: false }}
				sidebar={{
					prefetch: false,
					defaultOpenLevel: 0,
					footer: (
						<div className="developer-docs-nav-footer">
							<span>Scrollable navigation ↕</span>
							<Link href="/docs/api" prefetch={false}>
								Browse all endpoints →
							</Link>
						</div>
					)
				}}
				links={[
					{ text: 'Explorer', url: '/explorer' },
					{ text: 'Network status', url: '/status' }
				]}
			>
				<AtlasAnalytics event="docs" />
				{children}
			</DocsLayout>
		</DeveloperDocsProvider>
	);
}
