const archiveXdrErrorName = 'ArchiveXdrError';

export class ArchiveXdrError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = archiveXdrErrorName;
	}
}

// A worker's Error crosses a serialization boundary, so instanceof is not enough.
export function isArchiveXdrError(error: unknown): boolean {
	return (
		typeof error === 'object' &&
		error !== null &&
		'name' in error &&
		error.name === archiveXdrErrorName
	);
}
