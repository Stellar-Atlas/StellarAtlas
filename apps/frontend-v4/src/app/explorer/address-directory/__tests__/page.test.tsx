import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';
import type { ComponentProps } from 'react';
import { renderToPipeableStream } from 'react-dom/server';

jest.unstable_mockModule('@components/blockchain/explorer-entity.module.css', () => ({ default: {} }));
jest.unstable_mockModule('../directory.module.css', () => ({ default: {} }));
jest.unstable_mockModule('next/link', () => ({
	default: ({ prefetch: _prefetch, ...props }: ComponentProps<'a'> & { prefetch?: boolean }) => <a {...props} />
}));
const { default: Page } = await import('../page');

const contract = 'CBWP275BNGLHWFTQVB6QHA67MLX7WTX6YZ5LNSUVOK7W2TMKWX7OPYOJ';
const account = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const upstream = { refreshState: 'imported' };
const imported = {
	address: contract,
	state: 'active',
	source: 'stellar-expert/public-directory',
	name: 'StellarBroker Router',
	domain: 'stellar.broker'
};
const evidence = {
	address: contract, addressKind: 'contract', network: 'mainnet', imported, atlas: null, conflicts: []
};
const fetchMock = jest.fn<typeof fetch>();

async function render(searchParams: { q?: string; cursor?: string; tag?: string } = {}) {
	const page = await Page({ searchParams: Promise.resolve(searchParams) });
	return new Promise<string>((resolve, reject) => {
		const stream = new PassThrough();
		stream.setEncoding('utf8');
		let html = '';
		stream.on('data', (chunk: string) => { html += chunk; });
		stream.on('end', () => resolve(html));
		stream.on('error', reject);
		const render = renderToPipeableStream(page, { onAllReady: () => render.pipe(stream), onError: reject });
	});
}

beforeEach(() => {
	jest.replaceProperty(process, 'env', { ...process.env, STELLAR_ATLAS_PUBLIC_API_URL: 'https://atlas.invalid' });
	jest.spyOn(globalThis, 'fetch').mockImplementation(fetchMock);
	fetchMock.mockReset();
});

afterEach(() => { jest.restoreAllMocks(); });

test('browses one bounded page and rejects malformed filters before querying', async () => {
	fetchMock.mockResolvedValueOnce(Response.json({ network: 'mainnet', upstream, items: [evidence], nextCursor: null }));
	const html = await render();
	expect(html).toContain('action="/explorer/address-directory"');
	expect(html).toContain('Name, domain or Stellar address');
	expect(html).toContain('/explorer/address-directory?tag=custodian');
	expect(html.match(/href="\/explorer\/address-directory"[^>]*>Address directory<\/a>/g)).toHaveLength(2);
	expect(await render({ q: 'st' })).toContain('3–80 characters');
	expect(await render({ tag: 'x&y' })).toContain('valid tag');
	expect(fetchMock).toHaveBeenCalledTimes(1);
	expect(fetchMock.mock.calls[0]?.[0]).toContain('browse=all&limit=20');
});

test('shows attributed warning tags and keeps the active filter across pages', async () => {
	const row = { ...evidence, imported: { ...imported, tags: ['unsafe'] } };
	fetchMock.mockResolvedValueOnce(Response.json({ network: 'mainnet', upstream, tag: 'unsafe', items: [row], nextCursor: contract }));
	const html = await render({ tag: 'unsafe', q: 'stellar' });
	expect(html).toContain('data-warning="true"');
	expect(html).toContain(`q=stellar&amp;tag=unsafe&amp;cursor=${contract}`);
	expect(fetchMock.mock.calls[0]?.[0]).toContain('q=stellar&tag=unsafe&limit=20');
});

test('searches a literal prefix, links a contract and keeps the same query in pagination', async () => {
	fetchMock.mockResolvedValueOnce(Response.json({
		network: 'mainnet', upstream, items: [evidence], nextCursor: contract
	}));
	const html = await render({ q: 'Stellar &' });
	expect(fetchMock).toHaveBeenCalledWith(
		'https://atlas.invalid/v1/account-directory?network=mainnet&q=Stellar+%26&limit=20',
		expect.objectContaining({ cache: 'no-store' })
	);
	expect(html).toContain(`href="/explorer/contracts/${contract}"`);
	expect(html).toContain('StellarBroker Router');
	expect(html).toContain('StellarExpert');
	expect(html).toContain(`q=Stellar+%26&amp;cursor=${contract}`);
});

test('uses exact lookup for an account and renders differing labels as separate claims', async () => {
	fetchMock.mockResolvedValueOnce(Response.json({
		upstream,
		evidence: {
			...evidence, address: account, addressKind: 'account', imported: { ...imported, address: account },
			atlas: { address: account, source: 'stellaratlas/overlay', name: 'Different name', domain: null },
			conflicts: ['name']
		}
	}));
	const html = await render({ q: account.toLowerCase() });
	expect(fetchMock).toHaveBeenCalledWith(
		`https://atlas.invalid/v1/account-directory/${account}?network=mainnet`, expect.anything()
	);
	expect(html).toContain(`href="/explorer/accounts/${account}"`);
	expect(html).toContain('Different name');
	expect(html).toContain('Federation name');
	expect(html).toContain('StellarBroker Router');
	expect(html).toContain('Sources disagree.');
});

test('distinguishes no matches, uninitialized data and an API failure', async () => {
	fetchMock.mockResolvedValueOnce(Response.json({ network: 'mainnet', upstream, items: [], nextCursor: null }));
	expect(await render({ q: 'absent' })).toContain('No directory entries');
	fetchMock.mockResolvedValueOnce(Response.json({
		network: 'mainnet', upstream: { refreshState: 'uninitialized' }, items: [], nextCursor: null
	}));
	expect(await render({ q: 'absent' })).toContain('Imported labels are currently unavailable');
	fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
	expect(await render({ q: 'broken' })).toContain('The address directory is temporarily unavailable');
});
