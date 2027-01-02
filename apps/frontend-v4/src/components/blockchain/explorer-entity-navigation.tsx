'use client';

import Link from 'next/link';
import { useRef } from 'react';
import { verifiedContractsPath } from '../../api/verified-contract-catalogue';
import {
	analyticsCollections,
	buildEntityHref
} from '../../api/explorer-analytics';
import { titleCase } from './explorer-entity-config';
import styles from './explorer-entity.module.css';

const directories = [
	{ id: 'soroban-markets', label: 'Soroban markets', href: '/explorer/soroban-markets' },
	{ id: 'address-directory', label: 'Address directory', href: '/explorer/address-directory' },
	{ id: 'verified-contracts', label: 'Verified contracts', href: verifiedContractsPath }
];
const destinations = [
	{ id: 'transactions', label: 'Transactions', href: '/explorer' },
	...directories,
	{ id: 'transfers', label: 'Transfers', href: '/explorer/transfers' },
	...analyticsCollections.map(id => ({ id, label: titleCase(id), href: buildEntityHref(id) })),
	{ id: 'markets', label: 'Pair reports', href: '/explorer/markets' },
	{ id: 'issuers', label: 'Issuers', href: '/explorer/issuers' },
	{ id: 'contract-events', label: 'Contract events', href: '/explorer/contract-events' }
];

export function ExplorerEntityNavigation({
	active
}: {
	readonly active?: string;
}): React.JSX.Element {
	const disclosure = useRef<HTMLDetailsElement>(null);
	const summary = useRef<HTMLElement>(null);
	const current = active ?? 'transactions';
	const close = (): void => {
		if (disclosure.current?.open) {
			summary.current?.focus({ preventScroll: true });
			disclosure.current.open = false;
		}
	};
	const links = (items: typeof destinations, compact = false) => items.map(item => (
		<Link key={item.id} href={item.href} prefetch={compact || directories.includes(item) ? false : undefined}
			aria-current={current === item.id ? 'page' : undefined} onClick={compact ? close : undefined}>
			{item.label}
		</Link>
	));
	return (
		<nav className={styles.navigation} aria-label="Explore blockchain">
			<div className={styles.navigationLinks}>{links(destinations)}</div>
			<div className={styles.navigationDirectories}>{links(directories)}</div>
			<details key={current} className={styles.navigationPicker} ref={disclosure}
				onKeyDown={event => {
					if (event.key === 'Escape' && disclosure.current?.open) {
						event.preventDefault();
						close();
					}
				}}>
				<summary ref={summary}>Explore: {destinations.find(item => item.id === current)?.label ?? 'Sections'}</summary>
				<div className={styles.navigationOptions}>
					{links(destinations.filter(item => !directories.includes(item)), true)}
				</div>
			</details>
		</nav>
	);
}
