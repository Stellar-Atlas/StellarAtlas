import type { Pool } from './use-reserves';
import type { MarketToken } from './market-metadata';

type Token = Pool['tokens'][number];
export const short = (id: string) => id.slice(0, 5) + '…' + id.slice(-5);

export function symbol(token: MarketToken): string {
	if (token.asset === 'native') return 'XLM';
	return (
		token.asset?.split(':')[0] || token.label || token.name || short(token.id)
	);
}

// Keep even the smallest unit of a large i128 reserve. Never round through Number.
export function amount(token: Token): string {
	const places = token.decimals;
	if (places === null) return token.raw + ' base units';
	const padded = token.raw.padStart(places + 1, '0');
	const dot = padded.length - places;
	const fraction = padded.slice(dot).replace(/0+$/, '');
	return (
		BigInt(padded.slice(0, dot)).toLocaleString('en-US') +
		(fraction ? '.' + fraction : '')
	);
}

export function funded(pool: Pool): boolean {
	return pool.tokens.every((token) => token.raw !== '0');
}

export function poolName(pool: Pool): string {
	return pool.tokens.map(symbol).join(' / ');
}

export const venues = {
	aquarius: 'Aquarius',
	phoenix: 'Phoenix',
	comet: 'Comet',
	curve: 'Curve',
	sushi: 'Sushi V3',
	soroswap: 'Soroswap'
};
