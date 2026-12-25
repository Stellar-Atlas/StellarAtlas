import {
	readOpenApiRecord,
	type OpenApiRecord
} from './OpenApiDocumentProjection.js';
import { historyDataBatchPaths } from './HistoryDataBatchOpenApi.js';

export { DATA_ACCESS_HISTORY_DATASETS } from './HistoryDataBatchOpenApi.js';

const tag = ['Data access'];
const publicAccess: readonly OpenApiRecord[] = [];
const errorResponse = (description: string): OpenApiRecord => ({
	content: {
		'application/json': {
			schema: {
				additionalProperties: false,
				properties: { error: { type: 'string' } },
				required: ['error'],
				type: 'object'
			}
		}
	},
	description
});

const dataAccessPaths: Readonly<Record<string, OpenApiRecord>> = {
	'/horizon/': {
		get: {
			description:
				'Read-only proxy to the configured public-network Horizon service. Links in JSON responses are rewritten under /horizon. The complete Horizon resource surface is available below this prefix; state-changing methods return 405.',
			externalDocs: {
				description: 'Official Horizon API reference',
				url: 'https://developers.stellar.org/docs/data/apis/horizon/api-reference'
			},
			operationId: 'getHorizonRoot',
			responses: {
				'200': {
					content: {
						'application/hal+json': {
							schema: { additionalProperties: true, type: 'object' }
						},
						'application/json': {
							schema: { additionalProperties: true, type: 'object' }
						}
					},
					description: 'Horizon root resource.'
				},
				'502': errorResponse('The configured Horizon upstream is unavailable.')
			},
			security: publicAccess,
			summary: 'Get the Horizon root resource',
			tags: tag
		}
	},
	'/rpc': {
		post: {
			description:
				'Fixed-upstream proxy to the Stellar RPC JSON-RPC service. The request destination cannot be selected by the client. While the owned service is catching up, methods such as getHealth can return a standard JSON-RPC health error.',
			externalDocs: {
				description: 'Official Stellar RPC API reference',
				url: 'https://developers.stellar.org/docs/data/apis/rpc/api-reference'
			},
			operationId: 'callStellarRpc',
			requestBody: {
				content: {
					'application/json': {
						schema: {
							additionalProperties: true,
							properties: {
								id: {},
								jsonrpc: { enum: ['2.0'], type: 'string' },
								method: { minLength: 1, type: 'string' },
								params: {}
							},
							required: ['jsonrpc', 'method'],
							type: 'object'
						}
					}
				},
				required: true
			},
			responses: {
				'200': {
					content: {
						'application/json': {
							schema: {
								additionalProperties: true,
								properties: {
									error: { type: 'object' },
									id: {},
									jsonrpc: { enum: ['2.0'], type: 'string' },
									result: {}
								},
								type: 'object'
							}
						}
					},
					description: 'Stellar RPC JSON-RPC response.'
				},
				'400': errorResponse('The JSON-RPC request is invalid.'),
				'405': errorResponse('Only HTTP POST is accepted.'),
				'413': errorResponse('The JSON-RPC request exceeds 2 MiB.'),
				'502': errorResponse(
					'The configured Stellar RPC upstream is unavailable.'
				),
				'503': errorResponse('Stellar RPC is not configured.')
			},
			security: publicAccess,
			summary: 'Call Stellar RPC',
			tags: tag
		}
	},
	'/galexie/.config.json': {
		get: {
			description:
				'Returns the upstream SEP-54 configuration used to derive Galexie LedgerCloseMeta object keys. Other immutable SEP-54 objects are available read-only below /galexie using paths described by this configuration.',
			externalDocs: {
				description: 'SEP-54: Unified Data Ingestion Scheme',
				url: 'https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0054.md'
			},
			operationId: 'getGalexieConfiguration',
			responses: {
				'200': {
					content: {
						'application/json': {
							schema: {
								additionalProperties: true,
								properties: {
									batchesPerPartition: {
										minimum: 1,
										type: 'integer'
									},
									compression: { type: 'string' },
									ledgersPerBatch: {
										minimum: 1,
										type: 'integer'
									},
									networkPassphrase: { type: 'string' },
									version: { type: 'string' }
								},
								type: 'object'
							}
						}
					},
					description: 'SEP-54 source configuration.'
				},
				'502': errorResponse('The configured Galexie upstream is unavailable.')
			},
			security: publicAccess,
			summary: 'Get Galexie SEP-54 configuration',
			tags: tag
		}
	},
	'/v1/analytics/assets/holders': {
		get: {
			description:
				'Returns current account balances for one issued asset from the owned Horizon state. This is a current-state query, not historical ever-held coverage.',
			operationId: 'listCurrentAssetHolders',
			parameters: [
				{
					description:
						'Issued asset identifier in CODE:ISSUER form. Native XLM enumeration requires the local account-state index.',
					in: 'query',
					name: 'asset',
					required: true,
					schema: { type: 'string' }
				},
				{
					description: 'Opaque Horizon paging token from nextCursor.',
					in: 'query',
					name: 'cursor',
					required: false,
					schema: { maxLength: 256, minLength: 1, type: 'string' }
				},
				{
					in: 'query',
					name: 'limit',
					required: false,
					schema: {
						default: 50,
						maximum: 200,
						minimum: 1,
						type: 'integer'
					}
				},
				{
					in: 'query',
					name: 'order',
					required: false,
					schema: {
						default: 'asc',
						enum: ['asc', 'desc'],
						type: 'string'
					}
				}
			],
			responses: {
				'200': {
					content: {
						'application/json': {
							schema: {
								additionalProperties: false,
								properties: {
									asset: {
										additionalProperties: false,
										properties: {
											code: {
												anyOf: [{ type: 'string' }, { type: 'null' }]
											},
											id: { type: 'string' },
											issuer: {
												anyOf: [{ type: 'string' }, { type: 'null' }]
											},
											type: {
												enum: [
													'credit_alphanum4',
													'credit_alphanum12',
													'native'
												],
												type: 'string'
											}
										},
										required: ['code', 'id', 'issuer', 'type'],
										type: 'object'
									},
									coverage: {
										additionalProperties: false,
										properties: {
											historyLatestLedger: {
												anyOf: [{ type: 'string' }, { type: 'null' }]
											},
											scope: {
												enum: ['current_state'],
												type: 'string'
											},
											source: {
												enum: ['owned_horizon'],
												type: 'string'
											}
										},
										required: ['historyLatestLedger', 'scope', 'source'],
										type: 'object'
									},
									generatedAt: {
										format: 'date-time',
										type: 'string'
									},
									limit: { type: 'integer' },
									nextCursor: {
										anyOf: [{ type: 'string' }, { type: 'null' }]
									},
									order: {
										enum: ['asc', 'desc'],
										type: 'string'
									},
									records: {
										items: {
											additionalProperties: true,
											properties: {
												accountId: { type: 'string' },
												balance: { type: 'string' },
												lastModifiedLedger: {
													anyOf: [{ type: 'string' }, { type: 'null' }]
												},
												pagingToken: { type: 'string' }
											},
											required: ['accountId', 'balance', 'pagingToken'],
											type: 'object'
										},
										type: 'array'
									}
								},
								required: [
									'asset',
									'coverage',
									'generatedAt',
									'limit',
									'nextCursor',
									'order',
									'records'
								],
								type: 'object'
							}
						}
					},
					description: 'Current account balances for the requested asset.'
				},
				'400': errorResponse('The asset or paging query is invalid.'),
				'501': errorResponse(
					'Native XLM holder enumeration is not available until the local account-state index is built.'
				),
				'502': errorResponse('The owned Horizon service is unavailable.')
			},
			security: publicAccess,
			summary: 'List current holders of an asset',
			tags: tag
		}
	},
	'/v1/history-data/catalog': {
		get: {
			description:
				'Describes the immutable decoded-history collection, its durable contiguous and supplemental coverage, and the exact genesis-to-ledger-2 origin of the LedgerCloseMeta stream.',
			operationId: 'getHistoryDataCatalog',
			responses: {
				'200': {
					content: {
						'application/json': {
							schema: {
								additionalProperties: false,
								properties: {
									batchListPath: { type: 'string' },
									byteCountMeaning: {
										description: 'Byte totals describe historical output, not current disk usage. See availability on each batch output.',
										type: 'string'
									},
									coverage: {
										additionalProperties: true,
										type: 'object'
									},
									format: {
										enum: ['stellar-atlas-decoded-history-v1'],
										type: 'string'
									},
									historyOrigin: {
										anyOf: [
											{
												additionalProperties: false,
												properties: {
													explanation: { type: 'string' },
													firstLedgerCloseMeta: {
														additionalProperties: false,
														properties: {
															hash: {
																pattern: '^[0-9a-f]{64}$',
																type: 'string'
															},
															previousLedgerHash: {
																pattern: '^[0-9a-f]{64}$',
																type: 'string'
															},
															sequence: { enum: ['2'], type: 'string' },
															transactionCount: { enum: [0], type: 'integer' }
														},
														required: [
															'hash',
															'previousLedgerHash',
															'sequence',
															'transactionCount'
														],
														type: 'object'
													},
													genesis: {
														additionalProperties: false,
														properties: {
															hash: {
																pattern: '^[0-9a-f]{64}$',
																type: 'string'
															},
															ledgerCloseMetaAvailable: {
																enum: [false],
																type: 'boolean'
															},
															sequence: { enum: ['1'], type: 'string' }
														},
														required: [
															'hash',
															'ledgerCloseMetaAvailable',
															'sequence'
														],
														type: 'object'
													}
												},
												required: [
													'explanation',
													'firstLedgerCloseMeta',
													'genesis'
												],
												type: 'object'
											},
											{ type: 'null' }
										]
									},
									galexie: {
										additionalProperties: false,
										properties: {
											compatible: { type: 'boolean' },
											endpoint: { type: 'string' },
											explanation: { type: 'string' }
										},
										required: ['compatible', 'endpoint', 'explanation'],
										type: 'object'
									},
									generatedAt: {
										format: 'date-time',
										type: 'string'
									},
									networkPassphrase: { type: 'string' },
									sourceFormat: { type: 'string' },
									storage: { type: 'string' }
								},
								required: [
									'batchListPath',
									'byteCountMeaning',
									'coverage',
									'format',
									'historyOrigin',
									'galexie',
									'generatedAt',
									'networkPassphrase',
									'sourceFormat',
									'storage'
								],
								type: 'object'
							}
						}
					},
					description: 'Decoded-history catalog and coverage.'
				},
				'500': errorResponse('The history-data catalog is unavailable.')
			},
			security: publicAccess,
			summary: 'Get decoded-history catalog',
			tags: tag
		}
	},
	...historyDataBatchPaths
};

export function withDataAccessOpenApiPaths(document: unknown): OpenApiRecord {
	const source = readOpenApiRecord(document);
	if (source === null)
		throw new TypeError('OpenAPI document must be an object');
	const paths = readOpenApiRecord(source.paths);
	if (paths === null) throw new TypeError('OpenAPI paths must be an object');
	for (const path of Object.keys(dataAccessPaths)) {
		if (path in paths) {
			throw new Error('OpenAPI data-access path already exists: ' + path);
		}
	}
	return {
		...source,
		paths: {
			...paths,
			...dataAccessPaths
		}
	};
}
