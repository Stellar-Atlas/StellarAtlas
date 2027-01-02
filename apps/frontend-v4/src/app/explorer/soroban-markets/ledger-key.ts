import {
	isClassicAccount,
	isContractAccount
} from '../../../domain/classic-account';

// Contract data keys use the 32-byte payload, without the StrKey type or checksum.
function payload(id: string): number[] {
	if (!isContractAccount(id) && !isClassicAccount(id))
		throw new Error('Invalid address');
	let bits = 0,
		value = 0;
	const bytes: number[] = [];
	for (const char of id) {
		value = (value << 5) | 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(char);
		bits += 5;
		if (bits >= 8) {
			bits -= 8;
			bytes.push((value >>> bits) & 255);
		}
	}
	return bytes.slice(1, 33);
}

export function instanceKey(contract: string): string {
	return contractKey(contract, [0, 0, 0, 20]);
}

export function balanceKey(token: string, owner: string): string {
	// Persistent SEP-41 balance: [Symbol("Balance"), ScAddress(owner)].
	const address = owner.startsWith('G')
		? [0, 0, 0, 0, 0, 0, 0, 0]
		: [0, 0, 0, 1];
	return contractKey(token, [
		0,
		0,
		0,
		16,
		0,
		0,
		0,
		1,
		0,
		0,
		0,
		2,
		0,
		0,
		0,
		15,
		0,
		0,
		0,
		7,
		66,
		97,
		108,
		97,
		110,
		99,
		101,
		0,
		0,
		0,
		0,
		18,
		...address,
		...payload(owner)
	]);
}

export function contractKey(contract: string, key: number[]): string {
	if (!isContractAccount(contract)) throw new Error('Invalid contract');
	// CONTRACT_DATA / SC_ADDRESS_TYPE_CONTRACT / key / persistent.
	return btoa(
		String.fromCharCode(
			0,
			0,
			0,
			6,
			0,
			0,
			0,
			1,
			...payload(contract),
			...key,
			0,
			0,
			0,
			1
		)
	);
}
