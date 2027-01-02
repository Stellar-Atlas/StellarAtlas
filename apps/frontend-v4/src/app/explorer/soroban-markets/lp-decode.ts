import {
	isClassicAccount,
	isContractAccount
} from '../../../domain/classic-account';

type Row = Record<string, unknown>;
function obj(value: unknown): Row {
	return value && typeof value === 'object' && !Array.isArray(value)
		? (value as Row)
		: {};
}

function decoded(value: unknown): Row {
	if (typeof value !== 'string') return obj(value);
	try {
		return obj(JSON.parse(value));
	} catch {
		return {};
	}
}

// Input: latest Hubble contract_data row for each (contract_id, ledger_key_hash).
// Order by (ledger_sequence, ledger_entry_change != 4, _row_number) DESC.
// A restore can precede a write/remove in the same close. Removal rows carry
// the old value, so never filter tombstones before picking the latest row.
export function decodeBalance(
	input: unknown
): { owner: string; raw: string } | null {
	const row = obj(input);
	if (
		row.contract_durability !== undefined &&
		row.contract_durability !== 'ContractDataDurabilityPersistent'
	)
		return null;
	if (
		row.deleted !== undefined &&
		!['false', '0'].includes(String(row.deleted))
	)
		return null;
	if (
		row.ledger_entry_change !== undefined &&
		!['0', '1', '4'].includes(String(row.ledger_entry_change))
	)
		return null;
	const { vec } = decoded(row.key_decoded);
	if (
		!Array.isArray(vec) ||
		vec.length !== 2 ||
		obj(vec[0]).symbol !== 'Balance'
	)
		return null;
	const owner = obj(vec[1]).address;
	if (
		typeof owner !== 'string' ||
		(!isClassicAccount(owner) && !isContractAccount(owner))
	)
		return null;
	const raw = decoded(row.val_decoded).i128;
	if (
		typeof raw !== 'string' ||
		!/^[1-9]\d{0,38}$/.test(raw) ||
		BigInt(raw) >= 1n << 127n
	)
		return null;
	return { owner, raw };
}
