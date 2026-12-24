import type { DataSource } from 'typeorm';
import { fullHistoryLedgerCloseMetaRange } from '../../../domain/full-history-ledger-close-meta/FullHistoryLedgerCloseMetaBatch.js';
import type { FullHistoryLedgerCloseMetaPriorityRangeOptions } from './TypeOrmFullHistoryLedgerCloseMetaPriorityRangeReader.js';

export interface CurrentRecoveryRange {
	readonly startLedger: number;
	readonly endLedger: number;
}

export function parseCurrentRecoveryRange(
	value: string | undefined,
	minimumLedger?: number
): CurrentRecoveryRange | undefined {
	if (value === undefined) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch {
		throw new Error('Invalid current recovery range');
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
		throw new Error('Invalid current recovery range');
	const row = parsed as Record<string, unknown>;
	if (
		Object.keys(row).length !== 2 ||
		!Object.hasOwn(row, 'startLedger') ||
		!Object.hasOwn(row, 'endLedger') ||
		!Number.isSafeInteger(row.startLedger) ||
		!Number.isSafeInteger(row.endLedger) ||
		typeof row.startLedger !== 'number' ||
		typeof row.endLedger !== 'number' ||
		minimumLedger === undefined ||
		row.startLedger < Math.max(2, minimumLedger) ||
		row.endLedger > 0xffff_ffff ||
		row.endLedger - row.startLedger + 1 < 64
	) {
		throw new Error(
			'Current recovery requires a fixed range within the standing current source'
		);
	}
	return Object.freeze({
		startLedger: row.startLedger,
		endLedger: row.endLedger
	});
}

// Committed source ranges are the durable progress record. The in-memory scan
// cursor only skips bounded pages of that immutable record after a restart.
export class FullHistoryCurrentRecoveryRangeReader {
	private cursor: number;
	private identity: string | undefined;
	constructor(
		private readonly db: Pick<DataSource, 'query'>,
		private readonly scope: CurrentRecoveryRange
	) {
		this.cursor = scope.startLedger;
	}

	async read(options: FullHistoryLedgerCloseMetaPriorityRangeOptions) {
		const { scope } = this;
		if (
			options.maximumLedgerCount > 128 ||
			options.maximumLedgerCount < 64 ||
			options.minimumPriorityLedger === undefined ||
			scope.startLedger < options.minimumPriorityLedger ||
			scope.startLedger < options.firstAvailableLedger ||
			(scope.startLedger - options.firstAvailableLedger) %
				options.sourceBatchLedgerCount !==
				0 ||
			(scope.endLedger + 1 - options.firstAvailableLedger) %
				options.sourceBatchLedgerCount !==
				0
		) {
			throw new Error(
				'Current recovery range does not match bounded current source geometry'
			);
		}
		const identity = JSON.stringify([
			options.networkPassphraseHash,
			options.firstAvailableLedger,
			options.sourceBatchLedgerCount
		]);
		if (this.identity !== undefined && this.identity !== identity)
			throw new Error(
				'Current recovery source changed; restart with the verified binding'
			);
		this.identity = identity;
		if (
			scope.endLedger > options.latestAvailableLedger ||
			this.cursor > scope.endLedger
		)
			return null;
		const rows = await this.db.query<
			{ startLedger: string; endLedger: string }[]
		>(
			`select start_ledger::text as "startLedger", end_ledger::text as "endLedger"
			 from full_history_ledger_close_meta_batch
			 where network_passphrase_hash=$1 and end_ledger >= $2 and start_ledger <= $3
			 order by start_ledger, end_ledger limit 128`,
			[
				Buffer.from(options.networkPassphraseHash, 'hex'),
				this.cursor,
				scope.endLedger
			]
		);
		if (!Array.isArray(rows) || rows.length > 128)
			throw new Error('Invalid bounded current recovery catalog');
		let previousStart = 0;
		for (const row of rows) {
			const start = Number(row.startLedger),
				end = Number(row.endLedger);
			if (
				!Number.isSafeInteger(start) ||
				!Number.isSafeInteger(end) ||
				start < 2 ||
				end < start ||
				end > 0xffff_ffff ||
				start < previousStart ||
				end < this.cursor ||
				start > scope.endLedger
			) {
				throw new Error('Invalid current recovery catalog range');
			}
			previousStart = start;
			if (start > this.cursor) return this.gap(start - 1, options);
			this.cursor = Math.max(this.cursor, end + 1);
			if (this.cursor > scope.endLedger) return null;
		}
		return rows.length === 128 ? null : this.gap(scope.endLedger, options);
	}

	private gap(
		end: number,
		options: FullHistoryLedgerCloseMetaPriorityRangeOptions
	) {
		const size = options.sourceBatchLedgerCount;
		const minimum =
			Math.ceil(Math.min(64, options.typedShardLedgerCount) / size) * size;
		const available = end - this.cursor + 1;
		let count =
			Math.floor(Math.min(available, options.maximumLedgerCount) / size) * size;
		const remainder = available - count;
		if (remainder > 0 && remainder < minimum) count -= minimum - remainder;
		if (count < minimum)
			throw new Error(
				'Current recovery gap is below the minimum shard size; exact repair required'
			);
		return fullHistoryLedgerCloseMetaRange(
			this.cursor,
			this.cursor + count - 1
		);
	}
}
