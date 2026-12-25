import type { OpenApiRecord } from './OpenApiDocumentProjection.js';

export const DATA_ACCESS_HISTORY_DATASETS = [
	'account-state-changes',
	'contract-events',
	'ledger-close-meta',
	'ledger-entry-changes',
	'ledgers',
	'operations',
	'transaction-meta',
	'transaction-results',
	'transactions',
	'trustline-state-changes'
] as const;

const tag = ['Data access'];
const publicAccess: readonly OpenApiRecord[] = [];
const datasetSchema: OpenApiRecord = {
	enum: DATA_ACCESS_HISTORY_DATASETS,
	type: 'string'
};
const batchIdParameter: OpenApiRecord = {
	description: 'Immutable batch UUID returned by the batch-list endpoint.',
	in: 'path',
	name: 'batchId',
	required: true,
	schema: { format: 'uuid', type: 'string' }
};
const datasetPathParameter: OpenApiRecord = {
	description: 'Typed dataset contained in the immutable batch.',
	in: 'path',
	name: 'dataset',
	required: true,
	schema: datasetSchema
};
const artifactHeaders: OpenApiRecord = {
	'Accept-Ranges': {
		description: 'The artifact supports HTTP byte ranges.',
		schema: { example: 'bytes', type: 'string' }
	},
	ETag: {
		description: 'Immutable SHA-256 entity tag.',
		schema: { type: 'string' }
	},
	'X-Content-SHA256': {
		description:
			'Lowercase hexadecimal SHA-256 digest of the complete artifact.',
		schema: { pattern: '^[0-9a-f]{64}$', type: 'string' }
	}
};
const artifactResponse: OpenApiRecord = {
	content: {
		'application/vnd.apache.parquet': {
			schema: { format: 'binary', type: 'string' }
		},
		'application/x-stellar-ledger-close-meta-batch+xdr+zstd': {
			schema: { format: 'binary', type: 'string' }
		}
	},
	description:
		'Immutable history artifact. Range requests may return HTTP 206.',
	headers: {
		...artifactHeaders,
		'X-Atlas-Artifact-Source': {
			description: 'Present on reconstructed GET bodies, including byte ranges. Not a catalogue availability flag.',
			schema: { type: 'string', enum: ['reconstructed'] }
		}
	}
};

const replacement = {
	description: 'Same-batch ledger-close-meta replay path. This compressed XDR artifact has its own length and SHA-256, distinct from the Parquet projection.',
	type: 'string'
};
const outputSchema = {
	type: 'object',
	additionalProperties: false,
	properties: {
		availability: {
			type: 'string',
			enum: ['retained', 'on-demand', 'retired'],
			description: 'retained: direct file route. on-demand: the same URL can serve an existing file or reconstruct the registered bytes. retired: no direct download. Listings do not probe file storage.'
		},
		byteCount: { type: 'string', description: 'Original output length in bytes, not current storage usage.' },
		dataset: datasetSchema,
		downloadPath: {
			type: 'string', nullable: true,
			description: 'Request this relative path for retained and on-demand outputs. Null for retired outputs.'
		},
		mediaType: { type: 'string' },
		recordCount: { type: 'string' },
		replacementPath: { ...replacement, nullable: true },
		representation: { enum: ['lossless-replay', 'typed-projection'], type: 'string' },
		schemaVersion: { type: 'string' },
		sha256: { pattern: '^[0-9a-f]{64}$', type: 'string' }
	},
	required: [
		'availability', 'byteCount', 'dataset', 'downloadPath', 'mediaType',
		'recordCount', 'replacementPath', 'representation', 'schemaVersion', 'sha256'
	]
};

function errorResponse(
	description: string,
	extra: OpenApiRecord = {},
	required: readonly string[] = []
): OpenApiRecord {
	const schema = {
		type: 'object', additionalProperties: false,
		properties: { error: { type: 'string' }, ...extra },
		required: ['error', ...required]
	};
	return { description, content: { 'application/json': { schema } } };
}

export const historyDataBatchPaths: Readonly<Record<string, OpenApiRecord>> = {
	'/v1/history-data/batches': {
		get: {
			description:
				'Lists batches in descending ledger order. Pass nextBeforeLedger as beforeLedger to continue. Check outputs[].availability before downloading. A replacementPath can be present even for retained files; it points to canonical replay, not the listed Parquet bytes.',
			operationId: 'listHistoryDataBatches',
			parameters: [
				{
					description: 'Return only this dataset in each selected batch.',
					in: 'query',
					name: 'dataset',
					required: false,
					schema: datasetSchema
				},
				{
					description: 'Maximum batches returned.',
					in: 'query',
					name: 'limit',
					required: false,
					schema: {
						default: 25,
						maximum: 100,
						minimum: 1,
						type: 'integer'
					}
				},
				{
					description:
						'Return batches beginning below this unsigned ledger sequence.',
					in: 'query',
					name: 'beforeLedger',
					required: false,
					schema: {
						maximum: 4_294_967_295,
						minimum: 1,
						type: 'integer'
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
									batches: {
										items: {
											additionalProperties: false,
											properties: {
												batchId: {
													format: 'uuid',
													type: 'string'
												},
												endLedger: { type: 'string' },
												ledgerCount: {
													minimum: 1,
													type: 'integer'
												},
												outputs: { type: 'array', items: outputSchema },
												processedAt: {
													format: 'date-time',
													type: 'string'
												},
												startLedger: { type: 'string' }
											},
											required: [
												'batchId',
												'endLedger',
												'ledgerCount',
												'outputs',
												'processedAt',
												'startLedger'
											],
											type: 'object'
										},
										type: 'array'
									},
									dataset: {
										anyOf: [datasetSchema, { type: 'null' }]
									},
									generatedAt: {
										format: 'date-time',
										type: 'string'
									},
									limit: { type: 'integer' },
									nextBeforeLedger: {
										anyOf: [{ type: 'string' }, { type: 'null' }]
									}
								},
								required: [
									'batches',
									'dataset',
									'generatedAt',
									'limit',
									'nextBeforeLedger'
								],
								type: 'object'
							}
						}
					},
					description: 'A page of immutable decoded-history batches.'
				},
				'400': errorResponse('One or more query parameters are invalid.'),
				'500': errorResponse('The batch catalog is unavailable.')
			},
			security: publicAccess,
			summary: 'List decoded-history batches',
			tags: tag
		}
	},
	'/v1/history-data/batches/{batchId}/{dataset}': {
		get: {
			description:
				'Use the listed downloadPath for retained or on-demand outputs. Reconstruction may delay even a Range request. Verify complete bytes against the listed sha256 and X-Content-SHA256. A replacementPath identifies a different artifact.',
			operationId: 'downloadHistoryDataBatchArtifact',
			parameters: [batchIdParameter, datasetPathParameter],
			responses: {
				'200': artifactResponse,
				'206': artifactResponse,
				'400': errorResponse('The batch UUID or dataset is invalid.'),
				'404': errorResponse('No matching immutable artifact exists.'),
				'410': errorResponse(
					'The derived export is retired. Use the canonical replay only if compatible.',
					{ replacementPath: replacement, explanation: { type: 'string' } },
					['replacementPath', 'explanation']
				),
				'503': errorResponse('The artifact is unavailable. Retry later; a canonical replay path may be included.', {
					replacementPath: replacement
				})
			},
			security: publicAccess,
			summary: 'Download an immutable history artifact',
			tags: tag
		},
		head: {
			description:
				'Returns artifact metadata without a body. HEAD does not trigger reconstruction or establish that an on-demand GET will succeed.',
			operationId: 'headHistoryDataBatchArtifact',
			parameters: [batchIdParameter, datasetPathParameter],
			responses: {
				'200': {
					description: 'Immutable artifact headers.',
					headers: artifactHeaders
				},
				'400': { description: 'The batch UUID or dataset is invalid.' },
				'404': { description: 'No matching immutable artifact exists.' },
				'410': { description: 'The derived export is retired. Consult the listing for replacementPath.' },
				'503': { description: 'The catalogued artifact is unavailable.' }
			},
			security: publicAccess,
			summary: 'Inspect an immutable history artifact',
			tags: tag
		}
	}
};
