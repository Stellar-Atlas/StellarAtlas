import { api, Code, type DeveloperGuidePage } from './developer-guide-elements';
import { marketDataExample } from './market-data-example';

export const marketDataGuide: DeveloperGuidePage = {
	slug: 'market-data',
	title: 'Market snapshot and WebSocket',
	group: 'Querying data',
	description:
		'Build Classic order books from individual offers and keep liquidity pool reserves current, one ledger at a time.',
	sections: [
		{
			id: 'snapshot',
			title: 'Download all offers and pools',
			content: (
				<>
					<p>
						For a complete Classic market index, load the snapshot once and
						apply subsequent changes from the WebSocket. Both endpoints are
						public and read-only. The snapshot includes all active offers and
						Classic constant-product pools at one ledger, not aggregated price
						levels, past trades or Soroban contract reserves.
					</p>
					<Code>{`curl --fail --compressed '${api}/v1/markets/offers/snapshot'`}</Code>
					<p>
						The response is newline-delimited JSON (
						<code>application/x-ndjson</code>). Request gzip and parse one line
						at a time. This is a large download; use <code>curl --head</code>{' '}
						instead of a GET to inspect <code>Latest-Ledger</code> and{' '}
						<code>X-Atlas-Ledger-Hash</code> without downloading the body.
						Always take the cursor from the GET response itself: a newer
						snapshot may become available between requests.
					</p>
					<ol>
						<li>
							The <code>snapshot</code> line gives <code>sequence</code>,{' '}
							<code>hash</code> and the expected <code>offers</code> and{' '}
							<code>pools</code> counts.
						</li>
						<li>
							Index each <code>offer</code> or <code>pool</code> row by its{' '}
							<code>id</code> and store its <code>value</code>.
						</li>
						<li>
							Require a final <code>end</code> line with the same sequence, hash
							and counts. Check the number of unique IDs in each index. Discard
							a truncated or inconsistent download. On HTTP 503, wait for{' '}
							<code>Retry-After</code> before trying again.
						</li>
					</ol>
				</>
			)
		},
		{
			id: 'records',
			title: 'Read amounts and prices',
			content: (
				<>
					<Code language="typescript">{`type Offer = {
  seller: string; selling: string; buying: string
  amount: string; price: { n: number; d: number }
}
type Pool = {
  assetA: string; assetB: string
  reserveA: string; reserveB: string
  feeBps: number; totalShares: string; trustlines: string
}
type Row =
  | { type: "snapshot" | "end"; sequence: number; hash: string; offers: number; pools: number }
  | { type: "offer"; id: string; value: Offer }
  | { type: "pool"; id: string; value: Pool }`}</Code>
					<p>
						An offer ID is <code>seller/offerId</code>. A pool ID is a
						hexadecimal string. XLM is <code>native</code>; other assets use{' '}
						<code>CODE:issuer</code>. Keep the issuer in every pair key. Group
						offers by <code>selling</code> and <code>buying</code> to build each
						side of a book.
					</p>
					<p>
						Use <code>BigInt</code> for integer strings. Amounts, reserves and
						pool shares have seven decimal places; <code>trustlines</code> is a
						count. <code>amount</code> is the remaining selling amount. Price{' '}
						<code>n/d</code> gives buying units per selling unit. For example,
						an offer selling <code>25000000</code> native units at{' '}
						<code>3/2</code> sells 2.5 XLM for 3.75 units of the buying asset.
						Keep prices as ratios to avoid rounding.
					</p>
				</>
			)
		},
		{
			id: 'subscribe',
			title: 'Replay from the snapshot, then follow live closes',
			content: (
				<>
					<p>
						Connect to <code>wss://api.stellaratlas.io/v1/stream/markets</code>{' '}
						with subprotocol <code>atlas.market.v1</code>. Send one JSON
						subscription when the socket opens. Substitute the sequence and hash
						from the snapshot you actually loaded.
					</p>
					<Code language="javascript">{`ws.send(JSON.stringify({
  type: "subscribe",
  channel: "market",
  after: { sequence: header.sequence, hash: header.hash }
}));`}</Code>
					<p>
						The first update follows <code>after</code>, not the time you
						connected. Replayed updates have <code>replay: true</code>. The same
						socket switches to <code>replay: false</code> for live data. Use{' '}
						<code>after: null</code> only to observe future changes without
						initializing an index. It skips changes that occurred during a
						download.
					</p>
					<Code language="typescript">{`type Change<T> = { id: string; before: T | null; after: T | null }

// Fields needed to update the two Classic indexes
type Market = {
  type: "market"; sequence: number; hash: string; previousHash: string
  replay: boolean; offers: Change<Offer>[]; pools: Change<Pool>[]
}`}</Code>
					<p>
						Each applied ledger produces one <code>market</code> message, even
						when both lists are empty. Check that <code>sequence</code> advances
						by one and <code>previousHash</code> matches the last committed
						hash. Apply changes in list order, including repeated IDs. A null{' '}
						<code>before</code> means creation; a null <code>after</code> means
						deletion. Otherwise replace the entire value. Commit both indexes
						and the new cursor together.
					</p>
				</>
			)
		},
		{
			id: 'reconnect',
			title: 'Reconnect without losing changes',
			content: (
				<>
					<p>
						On disconnect, resubscribe with the last fully committed sequence
						and hash. Atlas retains up to 256 closes or 128 MiB of replay data,
						whichever is reached first. An expired cursor, a conflicting hash or
						a synchronizing reader can return a gap. For example:
					</p>
					<Code language="json">{`{"type":"gap","earliest":66294313,"latest":66294328}`}</Code>
					<p>
						On <code>gap</code>, broken hash continuity or an unexpected{' '}
						<code>before</code> value, stop applying changes. Load a fresh
						snapshot and reconnect from its cursor. Never jump directly to{' '}
						<code>latest</code>: a skipped ledger could have removed an offer.
					</p>
				</>
			)
		},
		{
			id: 'example',
			title: 'Run a snapshot-to-live example',
			content: (
				<>
					<p>
						Save as <code>markets.mjs</code> and run{' '}
						<code>node markets.mjs</code> with Node.js 26. This single-session
						example keeps both indexes in memory, checks each prior value and
						stops after the first live update. It exits on inconsistent data
						rather than reconnecting automatically.
					</p>
					<Code language="javascript">{marketDataExample}</Code>
				</>
			)
		},
		{
			id: 'metadata',
			title: 'Distinguish market state from notifications',
			content: (
				<>
					<p>
						Only <code>market</code> changes the book. Match JSON-RPC
						notifications by <code>params.sequence</code> and{' '}
						<code>params.id</code> to the ledger sequence and hash.{' '}
						<code>ledgerTip</code> announces a ledger;{' '}
						<code>simulationReady</code> reports readiness with{' '}
						<code>simulationReadyAtMs</code>. Do not wait for either notice
						during replay.
					</p>
					<p>
						Times are Unix milliseconds. <code>closeTimeMs</code> is the ledger
						timestamp, <code>gatewayReceivedAtMs</code> is receipt of the
						upstream ledger, <code>projectedMs</code> marks projection of its
						market data and <code>gatewayQueuedAtMs</code> is stamped separately
						on each outgoing message. <code>coreAppliedMs</code> and{' '}
						<code>gatewayReceivedAtMs</code> can be null. A replay message has a
						new queue time, not a new close time.
					</p>
					<p>
						Updates also include <code>baseFee</code>, <code>baseReserve</code>,
						a <code>transactions</code> count, <code>bids</code> (one fee sample
						per envelope, including failures) and <code>trades</code>{' '}
						(successful Classic path payments). Fill amounts are integer
						strings. A null <code>poolId</code> means an order-book fill.
					</p>
					<p>
						<code>touchedContracts</code> lists affected contract IDs.{' '}
						<code>contracts</code> entries with <code>unsupported</code>,{' '}
						<code>remove</code> or <code>evict</code> are invalidation signals.
						A null <code>pool</code> is not a zero balance. Use{' '}
						<a href="/docs/contract-events">contract events</a> for historical
						contract activity.
					</p>
				</>
			)
		}
	]
};

export const marketDataSearch = [
	{ method: 'GET', path: '/v1/markets/offers/snapshot' },
	{ method: 'WebSocket', path: '/v1/stream/markets atlas.market.v1' }
].map((endpoint) => ({
	...endpoint,
	url: '/docs/' + marketDataGuide.slug,
	description: marketDataGuide.description
}));
