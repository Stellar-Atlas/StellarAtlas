import { mock, type MockProxy } from 'jest-mock-extended';
import type { HistoryArchiveCheckpointProofRepository } from '../../../domain/history-archive-checkpoint-proof/HistoryArchiveCheckpointProofRepository.js';
import { HistoryArchiveObject } from '../../../domain/history-archive-object/HistoryArchiveObject.js';
import type { HistoryArchiveObjectRepository } from '../../../domain/history-archive-object/HistoryArchiveObjectRepository.js';
import type { HistoryArchiveStateRepository } from '../../../domain/history-archive-state/HistoryArchiveStateRepository.js';
import type { HistoryArchiveObjectEventRecorder } from '../../record-history-archive-object-event/HistoryArchiveObjectEventRecorder.js';
import { FailHistoryArchiveObject } from '../FailHistoryArchiveObject.js';

describe('FailHistoryArchiveObject', () => {
	let eventRecorder: MockProxy<HistoryArchiveObjectEventRecorder>;
	let checkpointProofRepository: MockProxy<HistoryArchiveCheckpointProofRepository>;
	let objectRepository: MockProxy<HistoryArchiveObjectRepository>;
	let stateRepository: MockProxy<HistoryArchiveStateRepository>;

	beforeEach(() => {
		jest.useFakeTimers().setSystemTime(new Date('2026-07-06T14:00:00.000Z'));
		eventRecorder = mock<HistoryArchiveObjectEventRecorder>();
		checkpointProofRepository = mock<HistoryArchiveCheckpointProofRepository>();
		objectRepository = mock<HistoryArchiveObjectRepository>();
		stateRepository = mock<HistoryArchiveStateRepository>();
		objectRepository.markObjectFailed.mockImplementation(
			async (remoteId, failure) => {
				const object = await objectRepository.findByRemoteId(remoteId);
				if (object === null) return false;
				object.status = 'failed';
				object.errorMessage = failure.errorMessage;
				object.errorType = failure.errorType;
				object.failureChannel = failure.failureChannel;
				object.httpStatus = failure.httpStatus ?? null;
				object.transitionEffectsRequiredAt = new Date();
				return true;
			}
		);
	});

	afterEach(() => {
		jest.useRealTimers();
	});

	it('acknowledges failure only after durable transition effects finish', async () => {
		const archiveObject = createRootObject();
		archiveObject.attempts = 1;
		objectRepository.findByRemoteId.mockResolvedValue(archiveObject);
		objectRepository.withTransitionEffectsLock.mockImplementation(
			async (_remoteId, _claimAttempt, work) => await work()
		);
		const useCase = new FailHistoryArchiveObject(
			objectRepository,
			eventRecorder,
			checkpointProofRepository,
			stateRepository
		);

		const result = await useCase.executeAndReconcile(archiveObject.remoteId, {
			claimAttempt: 1,
			errorMessage: 'History archive state is malformed',
			errorType: 'invalid_history_archive_state',
			failureChannel: 'archive_evidence',
			httpStatus: 200
		});

		expect(result._unsafeUnwrap()).toBe(true);
		expect(objectRepository.withTransitionEffectsLock).toHaveBeenCalledWith(
			archiveObject.remoteId,
			1,
			expect.any(Function)
		);
		expect(eventRecorder.recordDurably).toHaveBeenCalledWith(archiveObject, {
			claimAttempt: 1,
			eventType: 'failed',
			evidenceClass: 'archive-object'
		});
		expect(
			objectRepository.markTransitionEffectsCompleted
		).toHaveBeenCalledWith(archiveObject.remoteId, 1, 'failed');
	});

	it('finishes broker failures after durable transition effects', async () => {
		const archiveObject = createRootObject();
		archiveObject.attempts = 1;
		objectRepository.findByRemoteId.mockResolvedValue(archiveObject);
		objectRepository.withTransitionEffectsLock.mockImplementation(
			async (_remoteId, _claimAttempt, work) => await work()
		);
		const useCase = new FailHistoryArchiveObject(
			objectRepository,
			eventRecorder,
			checkpointProofRepository,
			stateRepository
		);

		const result = await useCase.executeAndReconcile(archiveObject.remoteId, {
			claimAttempt: 1,
			errorMessage: 'HTTP 503 Service Unavailable',
			errorType: 'archive_http_error',
			executionId: 'execution-1',
			failureChannel: 'archive_availability',
			httpStatus: 503,
			scheduler: 'broker'
		});

		expect(result._unsafeUnwrap()).toBe(true);
		expect(
			objectRepository.markTransitionEffectsCompleted
		).toHaveBeenCalledWith(archiveObject.remoteId, 1, 'failed');
	});

	it('stores permanent archive evidence for manual recheck without automatic retry', async () => {
		const archiveObject = new HistoryArchiveObject({
			archiveUrl: 'https://history.example.com',
			archiveUrlIdentity: 'https://history.example.com',
			bucketHash:
				'abcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcd',
			objectKey: 'bucket:abc',
			objectOrder: 50,
			objectType: 'bucket',
			objectUrl:
				'https://history.example.com/bucket/ab/cd/ef/bucket-abc.xdr.gz',
			remoteId: '11111111-1111-4111-8111-111111111111',
			status: 'scanning'
		});
		archiveObject.attempts = 1;
		objectRepository.findByRemoteId.mockResolvedValue(archiveObject);

		const useCase = new FailHistoryArchiveObject(
			objectRepository,
			eventRecorder,
			checkpointProofRepository,
			stateRepository
		);
		const result = await useCase.execute(archiveObject.remoteId, {
			claimAttempt: 1,
			errorMessage: 'HTTP 403 Forbidden',
			errorType: 'archive_http_error',
			failureChannel: 'archive_availability',
			httpStatus: 403
		});

		expect(result._unsafeUnwrap()).toBe(true);
		expect(eventRecorder.recordDurably).not.toHaveBeenCalled();
		expect(checkpointProofRepository.refreshForObject).not.toHaveBeenCalled();
		await useCase.reconcilePersisted(archiveObject);
		expect(objectRepository.markObjectFailed).toHaveBeenCalledWith(
			archiveObject.remoteId,
			{
				claimAttempt: 1,
				errorMessage: 'HTTP 403 Forbidden',
				errorType: 'archive_http_error',
				failureChannel: 'archive_availability',
				httpStatus: 403,
				nextAttemptAt: null
			},
			undefined
		);
		expect(eventRecorder.recordDurably).toHaveBeenCalledWith(archiveObject, {
			claimAttempt: 1,
			eventType: 'failed',
			evidenceClass: 'archive-object'
		});
		expect(
			objectRepository.enqueueCheckpointProofRefreshes
		).toHaveBeenCalledWith([archiveObject.remoteId]);
	});

	it('reconciles failed non-root transitions with set-based writes', async () => {
		const first = failedCategoryObject(
			'11111111-1111-4111-8111-111111111111',
			'ledger',
			'ledger:0000007f'
		);
		const second = failedCategoryObject(
			'22222222-2222-4222-8222-222222222222',
			'results',
			'results:0000007f'
		);
		objectRepository.markTransitionEffectsCompletedBatch.mockResolvedValue(
			new Set([first.remoteId, second.remoteId])
		);
		const useCase = new FailHistoryArchiveObject(
			objectRepository,
			eventRecorder,
			checkpointProofRepository,
			stateRepository
		);

		await useCase.reconcileFailedTransitionBatch([first, second, first]);

		expect(eventRecorder.recordDurablyBatch).toHaveBeenCalledTimes(1);
		expect(eventRecorder.recordDurablyBatch).toHaveBeenCalledWith([
			expect.objectContaining({ object: first }),
			expect.objectContaining({ object: second })
		]);
		expect(
			objectRepository.markTransitionEffectsCompletedBatch
		).toHaveBeenCalledWith([
			{
				claimAttempt: first.attempts,
				remoteId: first.remoteId,
				status: 'failed'
			},
			{
				claimAttempt: second.attempts,
				remoteId: second.remoteId,
				status: 'failed'
			}
		]);
		expect(
			objectRepository.enqueueCheckpointProofRefreshes
		).toHaveBeenCalledWith([first.remoteId, second.remoteId]);
		expect(objectRepository.withTransitionEffectsLock).not.toHaveBeenCalled();
	});

	it('does not mutate a missing object row', async () => {
		objectRepository.findByRemoteId.mockResolvedValue(null);

		const result = await new FailHistoryArchiveObject(
			objectRepository,
			eventRecorder,
			checkpointProofRepository,
			stateRepository
		).execute('11111111-1111-4111-8111-111111111111', {
			claimAttempt: 1,
			errorMessage: 'missing row',
			errorType: 'worker_error',
			failureChannel: 'scanner_issue'
		});

		expect(result._unsafeUnwrap()).toBe(false);
		expect(objectRepository.markObjectFailed).not.toHaveBeenCalled();
		expect(eventRecorder.recordDurably).not.toHaveBeenCalled();
	});

	it.each([
		['wrong hash', 'category_verification_failed', null, 'archive_evidence'],
		['worker failure', 'worker_setup_failed', null, 'scanner_issue'],
		['coordinator failure', 'coordinator_claim_failed', null, 'scanner_issue']
	] as const)(
		'does not throttle the host for %s',
		async (_label, errorType, httpStatus, failureChannel) => {
			const archiveObject = new HistoryArchiveObject({
				archiveUrl: 'https://history.example.com',
				archiveUrlIdentity: 'https://history.example.com',
				objectKey: 'root',
				objectOrder: 0,
				objectType: 'history-archive-state',
				objectUrl:
					'https://history.example.com/.well-known/stellar-history.json',
				remoteId: '11111111-1111-4111-8111-111111111111',
				status: 'scanning'
			});
			archiveObject.attempts = 1;
			objectRepository.findByRemoteId.mockResolvedValue(archiveObject);

			const result = await new FailHistoryArchiveObject(
				objectRepository,
				eventRecorder,
				checkpointProofRepository,
				stateRepository
			).execute(archiveObject.remoteId, {
				claimAttempt: 1,
				errorMessage: String(_label),
				errorType,
				failureChannel,
				httpStatus
			});

			expect(result._unsafeUnwrap()).toBe(true);
			expect(objectRepository.markObjectFailed).toHaveBeenCalledWith(
				archiveObject.remoteId,
				expect.objectContaining({ errorType, httpStatus }),
				undefined
			);
		}
	);

	it('records a remote root-state failure without replacing retained state', async () => {
		const archiveObject = createRootObject();
		archiveObject.status = 'failed';
		archiveObject.attempts = 1;
		archiveObject.errorMessage = 'History archive state is malformed';
		archiveObject.errorType = 'invalid_history_archive_state';
		archiveObject.failureChannel = 'archive_evidence';
		archiveObject.httpStatus = 200;

		await new FailHistoryArchiveObject(
			objectRepository,
			eventRecorder,
			checkpointProofRepository,
			stateRepository
		).reconcilePersisted(archiveObject);

		expect(stateRepository.saveFailure).toHaveBeenCalledWith({
			archiveUrl: archiveObject.archiveUrl,
			errorMessage: 'History archive state is malformed',
			errorType: 'invalid_history_archive_state',
			httpStatus: 200,
			observedAt: new Date('2026-07-06T14:00:00.000Z'),
			source: 'history-scanner',
			stateUrl: archiveObject.objectUrl,
			status: 'invalid'
		});
	});

	it.each([
		[
			'worker_setup_failure',
			'scanner_issue',
			'Worker could not create a local file'
		],
		['archive_transport_error', 'archive_availability', 'connect ENETUNREACH'],
		['archive_transport_error', 'archive_evidence', 'getaddrinfo ENOTFOUND'],
		['archive_transport_error', 'archive_evidence', 'write ENOSPC']
	] as const)(
		'does not change the root state on %s: %s %s',
		async (type, channel, detail) => {
			const archiveObject = createRootObject();
			archiveObject.status = 'failed';
			archiveObject.attempts = 1;
			archiveObject.errorMessage = detail;
			archiveObject.errorType = type;
			archiveObject.failureChannel = channel;

			await new FailHistoryArchiveObject(
				objectRepository,
				eventRecorder,
				checkpointProofRepository,
				stateRepository
			).reconcilePersisted(archiveObject);

			expect(stateRepository.saveFailure).not.toHaveBeenCalled();
		}
	);

	it('surfaces a batched proof-refresh enqueue failure after recording durable evidence', async () => {
		const archiveObject = new HistoryArchiveObject({
			archiveUrl: 'https://history.example.com',
			archiveUrlIdentity: 'https://history.example.com',
			checkpointLedger: 127,
			objectKey: 'ledger:0000007f',
			objectOrder: 20,
			objectType: 'ledger',
			objectUrl:
				'https://history.example.com/ledger/00/00/00/ledger-0000007f.xdr.gz',
			remoteId: '11111111-1111-4111-8111-111111111111',
			status: 'scanning'
		});
		archiveObject.attempts = 1;
		objectRepository.findByRemoteId.mockResolvedValue(archiveObject);
		objectRepository.enqueueCheckpointProofRefreshes.mockRejectedValue(
			new Error('proof refresh failed')
		);

		const useCase = new FailHistoryArchiveObject(
			objectRepository,
			eventRecorder,
			checkpointProofRepository,
			stateRepository
		);
		const result = await useCase.execute(archiveObject.remoteId, {
			claimAttempt: 1,
			errorMessage: 'Wrong ledger hash',
			errorType: 'category_verification_failed',
			failureChannel: 'archive_evidence'
		});

		expect(result._unsafeUnwrap()).toBe(true);
		await expect(useCase.reconcilePersisted(archiveObject)).rejects.toThrow(
			'proof refresh failed'
		);
		expect(eventRecorder.recordDurably).toHaveBeenCalledWith(archiveObject, {
			claimAttempt: 1,
			eventType: 'failed',
			evidenceClass: 'archive-object'
		});
	});

	it('retries durable proof refresh for an exact failed-attempt replay', async () => {
		const archiveObject = new HistoryArchiveObject({
			archiveUrl: 'https://history.example.com',
			archiveUrlIdentity: 'https://history.example.com',
			checkpointLedger: 127,
			objectKey: 'ledger:0000007f',
			objectOrder: 20,
			objectType: 'ledger',
			objectUrl:
				'https://history.example.com/ledger/00/00/00/ledger-0000007f.xdr.gz',
			remoteId: '11111111-1111-4111-8111-111111111111',
			status: 'failed'
		});
		archiveObject.attempts = 1;
		archiveObject.errorMessage = 'Wrong ledger hash';
		archiveObject.errorType = 'category_verification_failed';
		archiveObject.failureChannel = 'archive_evidence';
		archiveObject.httpStatus = 200;
		objectRepository.findByRemoteId.mockResolvedValue(archiveObject);
		objectRepository.markObjectFailed.mockResolvedValue(false);

		const useCase = new FailHistoryArchiveObject(
			objectRepository,
			eventRecorder,
			checkpointProofRepository,
			stateRepository
		);
		const result = await useCase.execute(archiveObject.remoteId, {
			claimAttempt: 1,
			errorMessage: 'Wrong ledger hash',
			errorType: 'category_verification_failed',
			failureChannel: 'archive_evidence',
			httpStatus: 200
		});

		expect(result._unsafeUnwrap()).toBe(true);
		expect(
			objectRepository.enqueueCheckpointProofRefreshes
		).not.toHaveBeenCalled();
		await useCase.reconcilePersisted(archiveObject);
		expect(
			objectRepository.enqueueCheckpointProofRefreshes
		).toHaveBeenCalledWith([archiveObject.remoteId]);
		expect(eventRecorder.recordDurably).toHaveBeenCalled();
	});

	it('rejects a stale failure replay with different persisted evidence', async () => {
		const archiveObject = new HistoryArchiveObject({
			archiveUrl: 'https://history.example.com',
			archiveUrlIdentity: 'https://history.example.com',
			checkpointLedger: 127,
			objectKey: 'ledger:0000007f',
			objectOrder: 20,
			objectType: 'ledger',
			objectUrl:
				'https://history.example.com/ledger/00/00/00/ledger-0000007f.xdr.gz',
			status: 'failed'
		});
		archiveObject.attempts = 1;
		archiveObject.errorMessage = 'Persisted failure';
		archiveObject.errorType = 'archive_http_error';
		archiveObject.failureChannel = 'archive_evidence';
		archiveObject.httpStatus = 503;
		objectRepository.findByRemoteId.mockResolvedValue(archiveObject);
		objectRepository.markObjectFailed.mockResolvedValue(false);

		const result = await new FailHistoryArchiveObject(
			objectRepository,
			eventRecorder,
			checkpointProofRepository,
			stateRepository
		).execute(archiveObject.remoteId, {
			claimAttempt: 1,
			errorMessage: 'Different failure',
			errorType: 'category_verification_failed',
			failureChannel: 'archive_evidence',
			httpStatus: 200
		});

		expect(result._unsafeUnwrap()).toBe(false);
		expect(checkpointProofRepository.refreshForObject).not.toHaveBeenCalled();
	});
});

function failedCategoryObject(
	remoteId: string,
	objectType: 'ledger' | 'results',
	objectKey: string
): HistoryArchiveObject {
	const object = new HistoryArchiveObject({
		archiveUrl: 'https://history.example.com',
		archiveUrlIdentity: 'https://history.example.com',
		checkpointLedger: 127,
		objectKey,
		objectOrder: 20,
		objectType,
		objectUrl: 'https://history.example.com/' + objectKey + '.xdr.gz',
		remoteId,
		status: 'failed'
	});
	object.attempts = 1;
	object.errorMessage = 'HTTP 404 Not Found';
	object.errorType = 'archive_http_error';
	object.failureChannel = 'archive_availability';
	object.httpStatus = 404;
	object.transitionEffectsRequiredAt = new Date();
	return object;
}

function createRootObject(): HistoryArchiveObject {
	return new HistoryArchiveObject({
		archiveUrl: 'https://history.example.com',
		archiveUrlIdentity: 'https://history.example.com',
		objectKey: 'root',
		objectOrder: 0,
		objectType: 'history-archive-state',
		objectUrl: 'https://history.example.com/.well-known/stellar-history.json',
		remoteId: '11111111-1111-4111-8111-111111111111',
		status: 'scanning'
	});
}
