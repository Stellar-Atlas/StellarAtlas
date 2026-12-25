import {
	api,
	Code,
	GraphqlExample,
	type DeveloperGuidePage
} from './developer-guide-elements';
import { publicHealthMetricsSection } from './public-health-metrics-guide';
import { graphqlExamples } from './graphql-request';
import { balanceObservationPath } from '../../api/explorer-balance-observations';

const savedBalanceExamplePath = balanceObservationPath(
	'balances',
	graphqlExamples.balances.variables.account,
	null
);

export const developerGuideReferencePages: readonly DeveloperGuidePage[] = [
	{
		slug: 'graphql-guide',
		title: 'Typed GraphQL',
		group: 'Querying data',
		description:
			'Request typed entities and relationships from the same parsed warehouse.',
		sections: [
			{
				id: 'graphql-endpoint',
				title: 'Send a GraphQL request',
				content: (
					<>
						<p>
							Send <code>POST {api}/graphql</code> with a JSON body containing{' '}
							<code>query</code> and <code>variables</code>. The{' '}
							<a href="/docs/graphql">GraphQL runner</a> provides schema
							exploration and executable examples. Start with{' '}
							<code>hubbleStatus</code> for coverage and{' '}
							<code>hubbleDatasets</code> for dataset schemas.
						</p>
						<p>
							Request <code>application/json</code> or{' '}
							<code>application/graphql-response+json</code> with{' '}
							<code>Accept</code>. Both can return HTTP 200 with GraphQL errors;
							inspect the response body as well as its status.
						</p>
						<p>
							To call these fields from your application, copy the{' '}
							<a href="/docs/querying#handle-errors">
								JavaScript request with a timeout and error handling
							</a>
							. It checks HTTP and GraphQL errors and keeps partial data
							separate from a complete result.
						</p>
						<p>
							Typed fields include <code>hubbleTransaction</code>, operations,
							assets, contracts, trades, offers, transfer activity, contract
							events, account balances and asset holders. Entity list/detail
							fields share the REST services and limits; changing interfaces
							does not change data coverage.
						</p>
					</>
				)
			},
			{
				id: 'graphql-operations',
				title: 'Read operations with typed fields',
				content: (
					<>
						<GraphqlExample example="operations" />
						<p>
							Set <code>input.offset</code> to the returned{' '}
							<code>nextOffset</code> with the other inputs unchanged; stop when
							it is null. This is offset pagination, not an{' '}
							<code>input.after</code> cursor. Operations link to their
							transaction by hash when the parsed relationship is available.
						</p>
					</>
				)
			},
			{
				id: 'graphql-events',
				title: 'Inspect event classification',
				content: (
					<>
						<GraphqlExample example="events" />
						<p>
							Keep <code>nextCursor</code> and the original event filters
							together. Topics and data are decoded JSON strings; classification
							explains the execution evidence and its provenance.
						</p>
					</>
				)
			},
			{
				id: 'graphql-balances',
				title: 'Read balance observations',
				content: (
					<>
						<GraphqlExample example="balances" />
						<p>
							<code>balanceScope</code> and <code>watermark</code> identify the
							latest-ingested interpretation. A missing raw value is not zero,
							and this response is not an arbitrary-ledger state witness.
						</p>
					</>
				)
			},
			{
				id: 'graphql-datasets',
				title: 'Use structured dataset queries for aggregation',
				content: (
					<>
						<p>
							<code>hubbleQuery</code> provides schema-driven dataset selection,
							filters and grouped metrics. Its dynamic <code>rows</code> use
							JSON because the selected dataset determines the columns; typed
							entity fields remain separate. Grouped metric functions use{' '}
							<code>COUNT</code>, <code>COUNT_DISTINCT</code>, <code>SUM</code>,{' '}
							<code>AVG</code>, <code>MIN</code> and <code>MAX</code>.
						</p>
						<p>
							Run the “Analytics: count operations by type” example in the query
							runner. Check metric precision metadata and coverage, and keep
							each request bounded rather than issuing many expensive aliases at
							once.
						</p>
					</>
				)
			}
		]
	},
	{
		slug: 'services',
		title: 'API families',
		group: 'Reference',
		description:
			'Analytics, immutable history downloads, Horizon and Stellar RPC serve different jobs and data boundaries.',
		sections: [
			publicHealthMetricsSection,
			{
				id: 'analytics',
				title: 'Parsed analytics: REST and GraphQL',
				content: (
					<>
						<p>
							<code>/v1/analytics</code> and <code>/graphql</code> query parsed
							ClickHouse data with completed-batch visibility and explicit
							coverage. Use them for historical analysis, entity relationships
							and aggregation.
						</p>
						<p>
							StellarAtlas uses Stellar ETL/Hubble table schemas, but the
							catalog does not promise full Hubble feature parity or complete
							chain history. Follow the published coverage and each response’s
							semantics.
						</p>
					</>
				)
			},
			{
				id: 'saved-api-responses',
				title: 'Recognize a saved API response',
				content: (
					<>
						<p>
							Some public REST reads can return saved data when the live
							service is unavailable. Check the HTTP status and headers before
							parsing the body. This balance request prints both:
						</p>
						<Code>{`curl --include --fail-with-body --connect-timeout 5 --max-time 30 '${api}${savedBalanceExamplePath}'`}</Code>
						<p>
							<code>X-StellarAtlas-Fallback: snapshot</code> identifies the
							saved response path, including errors. If present,{' '}
							<code>X-StellarAtlas-Snapshot</code> gives the capture time.
							Compare it with the current time to estimate the age of the
							capture. Treat the age as unknown if the timestamp is missing,
							invalid or in the future. Capture time does not tell you how
							recent the underlying ledger observations are. A missing
							fallback header does not establish freshness.
						</p>
						<p>
							Saved balance responses can include <code>capturedAt</code>,{' '}
							<code>semantics</code> and{' '}
							<code>watermark.snapshotPinned: true</code>. Check coverage and
							keep saved data separate from live results. A saved response does
							not provide current ledger state, complete history or live SCP
							observations.
						</p>
						<p>
							A saved <code>503</code> can mean the requested data or query
							was not captured; it is unavailable, not an empty result. A
							saved <code>404</code> means the record was not found in the
							saved data. It does not establish absence on the current chain.
							A <code>409</code> for a cursor from a different capture means
							you should restart from the first page. Keep cursors with their
							filters and data source; do not reuse them across live and saved
							responses or across captures.
						</p>
						<p>
							GraphQL POSTs, writes, requests with an Authorization header,
							WebSocket upgrades and live server-sent event streams still
							require the live service. A saved page or a successful saved
							REST read does not mean these operations are available.
						</p>
					</>
				)
			},
			{
				id: 'history-downloads',
				title: 'Immutable history downloads',
				content: (
					<>
						<p>
							For offline analysis, start with the{' '}
							<a href="/docs/api/getHistoryDataCatalog">history catalogue</a>{' '}
							for published coverage, then{' '}
							<a href="/docs/api/listHistoryDataBatches">list batches</a> for
							one dataset. These requests read metadata without downloading
							artifacts.
						</p>
						<Code>{`curl --fail-with-body --connect-timeout 5 --max-time 10 '${api}/v1/history-data/catalog'
curl --fail-with-body --connect-timeout 5 --max-time 10 '${api}/v1/history-data/batches?dataset=ledgers&limit=1'`}</Code>
						<p>
							Use the returned <code>nextBeforeLedger</code> as{' '}
							<code>beforeLedger</code> with the same dataset and limit to
							continue; stop when it is null. Read <code>availability</code>{' '}
							for each entry in <code>batches[].outputs[]</code>. The listing
							does not check files on disk. <code>byteCount</code> describes
							the original output, not current storage use.
						</p>
						<ul>
							<li>
								<code>retained</code>: request <code>downloadPath</code> for
								the stored file.
							</li>
							<li>
								<code>on-demand</code>: use <code>downloadPath</code> as well.
								The server may serve an existing file or reconstruct the
								registered bytes before sending even a small range. A reconstructed
								body carries <code>X-Atlas-Artifact-Source: reconstructed</code>.
							</li>
							<li>
								<code>retired</code>: <code>downloadPath</code> is null.
								An old URL can return HTTP 410. Do not retry it as a live export.
							</li>
						</ul>
						<p>
							A non-null <code>replacementPath</code> points to the same batch’s{' '}
							<code>ledger-close-meta</code> replay, even if a download is also
							listed. This is compressed XDR, not Parquet. Use the replay’s own
							descriptor and checksum, not the projection’s.
						</p>
						<p>
							Check <code>mediaType</code> and <code>schemaVersion</code>. The{' '}
							<a href="/docs/api/headHistoryDataBatchArtifact">HEAD endpoint</a>{' '}
							inspects headers without triggering reconstruction. A successful
							HEAD does not guarantee a subsequent GET. HTTP 503 means the file
							is unavailable; retry later. The error may include a replay path.
						</p>
						<p>
							When you{' '}
							<a href="/docs/api/downloadHistoryDataBatchArtifact">
								download an artifact
							</a>
							, compare the complete file’s SHA-256 with <code>sha256</code> or{' '}
							<code>X-Content-SHA256</code>. A byte range cannot validate that
							complete-file digest. Use the embedded Parquet schema with its
							version; published batch coverage does not establish complete
							chain history or an arbitrary-ledger state witness.
						</p>
						<h3 id="offline-parquet-inspection">
							Inspect one complete local file
						</h3>
						<p>
							Use Python 3.11+ with a maintained PyArrow release already
							available; the recipe was qualified with PyArrow 26.0.0. Versions
							below{' '}
							<a href="https://arrow.apache.org/blog/2023/11/09/14.0.1-release/">
								14.0.1 are rejected
							</a>
							. If the reader is missing, follow the{' '}
							<a href="https://arrow.apache.org/docs/python/install.html">
								PyArrow prerequisite instructions
							</a>{' '}
							deliberately before rerunning. The command installs nothing.
						</p>
						<p>
							From a repository checkout, run{' '}
							<a href="https://github.com/Stellar-Atlas/StellarAtlas/blob/main/scripts/inspect_history_parquet.py">
								the inspection script
							</a>{' '}
							with an already-downloaded complete Parquet file and a saved JSON
							object containing only its selected output descriptor, including{' '}
							<code>byteCount</code>, <code>sha256</code>,{' '}
							<code>recordCount</code>, <code>mediaType</code>,{' '}
							<code>dataset</code> and <code>schemaVersion</code>. Keep the
							local file unchanged throughout inspection.
						</p>
						<Code>{`python3 scripts/inspect_history_parquet.py \\
  /path/to/complete-ledgers.parquet /path/to/selected-output.json --preview 5`}</Code>
						<p>
							The script streams the complete SHA-256 and exact byte count
							before opening the footer. It compares the footer row count with
							the descriptor and reports physical/converted/logical types, Arrow
							schema and footer metadata. The descriptor’s schema-version label
							is separate from embedded metadata, which may be empty. Readers
							can normalize legacy converted annotations; inspect the logical
							types and Arrow schema as well.
						</p>
						<p>
							The ledger preview displays at most 5 rows (hard cap 10),
							selecting unsigned <code>ledger_sequence</code> and signed{' '}
							<code>total_coins</code>/ <code>fee_pool</code> as exact decimal
							strings, including values above <code>2^53</code>. No float,
							dataframe or JavaScript Number conversion is used. Reader
							page/column decoding can exceed the displayed rows; this is not a
							byte-I/O cap. Use <code>--preview 0</code> for metadata-only
							inspection of another dataset, then choose its columns
							deliberately.
						</p>
					</>
				)
			},
			{
				id: 'horizon',
				title: 'Horizon-compatible reads',
				content: (
					<>
						<p>
							<code>GET {api}/horizon/</code> is a read-only proxy to the
							configured Horizon service. Follow its HAL links for accounts and
							other Horizon resources. State-changing methods are rejected.
						</p>
						<p>
							Horizon uses its own upstream state and pagination. It is not an
							alternate URL for the ClickHouse analytics warehouse; its
							freshness and history limits can differ.
						</p>
					</>
				)
			},
			{
				id: 'rpc',
				title: 'Stellar RPC',
				content: (
					<>
						<p>
							<code>POST {api}/rpc</code> forwards JSON-RPC to the configured
							Stellar RPC service. Check the JSON-RPC <code>result</code> or{' '}
							<code>error</code>, not just HTTP 200.
						</p>
						<Code>{`curl --fail-with-body '${api}/rpc' \\
  -H 'Content-Type: application/json' \\
  --data '{"jsonrpc":"2.0","id":1,"method":"getHealth"}'`}</Code>
						<p>
							RPC availability and retained ledger history are independent of
							analytics coverage. A catching-up RPC service can return a health
							error even while parsed analytics reads work.
						</p>
					</>
				)
			},
			{
				id: 'network-and-archives',
				title: 'Network monitoring and archive evidence',
				content: (
					<>
						<p>
							The <a href="/nodes">node</a>,{' '}
							<a href="/organizations">organization</a> and{' '}
							<a href="/archives">archive</a> views describe observed network
							state and source-file evidence. Their archive scan/proof totals do
							not measure the size or completeness of the analytics warehouse.
						</p>
						<p>
							See the{' '}
							<a href="/docs/api/getKnownNodeArchiveEvidence">
								node archive-evidence reference
							</a>{' '}
							for source findings, the{' '}
							<a href="/docs/api">endpoint directory</a> for other APIs, and{' '}
							<a href="/status">status</a> for current service telemetry.
						</p>
					</>
				)
			}
		]
	}
];
