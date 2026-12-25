import type { MigrationInterface, QueryRunner } from 'typeorm';

export class ContractBuildLookup1798232200000 implements MigrationInterface {
	async up(runner: QueryRunner): Promise<void> {
		await runner.query(`
			CREATE INDEX contract_verification_wasm_idx
			ON contract_verification_catalogue (network_key, wasm_sha256, contract_id)
		`);
		await runner.query(`
			CREATE INDEX contract_verification_commit_idx
			ON contract_verification_catalogue (network_key, (build_record ->> 'commit'), contract_id)
		`);
	}

	async down(runner: QueryRunner): Promise<void> {
		await runner.query('DROP INDEX contract_verification_commit_idx');
		await runner.query('DROP INDEX contract_verification_wasm_idx');
	}
}
