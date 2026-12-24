import type { MigrationInterface, QueryRunner } from 'typeorm';

export class ContractDiscovery1798140000000 implements MigrationInterface {
	async up(runner: QueryRunner): Promise<void> {
		await runner.query(`
			CREATE TABLE contract_discovery (
				network_key varchar(64) COLLATE "C" PRIMARY KEY,
				revision bigint NOT NULL,
				resume_at timestamptz NOT NULL,
				state jsonb NOT NULL CHECK (
					jsonb_typeof(state) = 'object' AND octet_length(state::text) <= 65536
				)
			)
		`);
	}

	async down(runner: QueryRunner): Promise<void> {
		await runner.query('DROP TABLE contract_discovery');
	}
}
