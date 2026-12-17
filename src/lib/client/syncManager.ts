/**
 * Pengelola Sinkronisasi Offline & Unggah Foto Latar Belakang (/m/*)
 * ------------------------------------------------------------------
 * Sesuai Bagian 10.1 & 10.2 PROJECT_SPEC.md:
 * 1. Setiap aksi lapangan ditulis ke antrean lokal (`OfflineQueueStorage`) dengan `clientOpId` (UUID v4).
 * 2. Pengunggahan foto bukti (`POST /api/v1/evidence`) dilakukan di latar belakang sebelum mengirim
 *    operasi ke `POST /api/v1/sync`, semua wajib melalui `mobileApi` (0 direct fetch).
 * 3. Jika foto bukti sudah berhasil terunggah (`uploadedEvidenceId` tercatat), percobaan ulang berikutnya
 *    tidak mengunggah ulang foto yang sama (mencegah duplikasi foto & error single-use evidence).
 * 4. Jika koneksi terputus atau server merespons 5xx, operasi dijadwalkan ulang dengan exponential backoff.
 * 5. Jika server merespons `CONFLICT` atau `REJECTED`, operasi ditandai dan diberi penjelasan bahasa
 *    Indonesia yang mudah dipahami pengguna awam untuk diselesaikan di layar `/m/sync`.
 */

import { mobileApi, type MobileApiClient } from '$lib/client/api';
import {
	clearAllMobileSessionCaches,
	computeOfflineQueueSummary,
	getOfflineQueueStorage,
	isQueueItemOwnedByUser,
	type OfflineOpType,
	type OfflineQueueItem,
	type OfflineQueueStorage,
	type PendingEvidencePayload
} from '$lib/client/offlineQueue';
import { resolveCurrentOfflineUserId } from '$lib/client/tokenStorage';
import { formatFriendlyErrorMessage, type ApiErrorShape } from '$lib/shared/mobile/watermark';

export interface EnqueueOperationInput {
	clientOpId?: string;
	userId?: string | null;
	type: OfflineOpType;
	label: string;
	assetCode?: string | null;
	assetName?: string | null;
	clientCreatedAt?: string;
	payload: Record<string, unknown>;
	pendingEvidence?: PendingEvidencePayload | null;
	pendingEvidences?: PendingEvidencePayload[] | null;
}

export interface SyncRunOutcome {
	processed: number;
	accepted: number;
	conflicts: number;
	rejected: number;
	stillPending: number;
	items: OfflineQueueItem[];
}

export interface SyncPendingOptions {
	/** Abaikan jadwal backoff `nextRetryAt` (digunakan saat pengguna menekan "Sinkronkan Sekarang") */
	force?: boolean;
	/** Injeksi klien API (default `mobileApi`) untuk kemudahan pengujian */
	apiClient?: MobileApiClient;
	/** Injeksi storage antrean (default `getOfflineQueueStorage()`) */
	storage?: OfflineQueueStorage;
	/** Waktu saat ini dalam epoch ms (untuk pengujian backoff deterministik) */
	nowMs?: number;
	/** Filter eksplisit berdasarkan userId yang sedang login (#1) */
	userId?: string | null;
}

const BASE_BACKOFF_MS = 2_000;
const MAX_BACKOFF_MS = 60_000;
export const STUCK_OPERATION_RETRY_THRESHOLD = 5;

class AppUpdateRequiredSyncError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'AppUpdateRequiredSyncError';
	}
}

export function computeBackoffDelayMs(retryCount: number): number {
	const exponent = Math.max(0, Math.min(retryCount - 1, 6));
	return Math.min(BASE_BACKOFF_MS * Math.pow(2, exponent), MAX_BACKOFF_MS);
}

/**
 * Menentukan apakah sebuah operasi PENDING di antrean sudah mengalami kegagalan berulang
 * melampaui ambang batas wajar sehingga perlu peringatan "Operasi Macet" di /m/sync.
 */
export function isOperationStuck(
	item: OfflineQueueItem,
	threshold = STUCK_OPERATION_RETRY_THRESHOLD
): boolean {
	return item.syncState === 'PENDING' && item.retryCount >= threshold;
}

/**
 * Menerjemahkan alasan konflik/penolakan dari server menjadi panduan bahasa Indonesia
 * yang jelas bagi pengguna awam di lapangan.
 */
export function formatLaymanConflictGuidance(
	type: OfflineOpType,
	errorCode: string | null | undefined,
	serverMessage: string | null | undefined
): string {
	const baseMsg = (serverMessage ?? '').trim();

	if (errorCode === 'ALREADY_BORROWED_CONFLICT' || errorCode === 'ASSET_NOT_AVAILABLE') {
		return `${baseMsg || 'Barang ini sudah dipinjam atau tidak tersedia di gudang.'} Saat HP Anda sedang offline, pengguna lain telah meminjam atau mengubah status barang ini lebih dulu. Silakan batalkan catatan ini lalu scan/pilih barang lain yang tersedia.`;
	}

	if (errorCode === 'INVALID_STATUS_TRANSITION') {
		if (type === 'LOAN_RETURN') {
			return `${baseMsg || 'Barang ini sudah tercatat dikembalikan sebelumnya.'} Anda tidak perlu mengembalikan ulang barang ini.`;
		}
		if (type === 'HANDOVER_CREATE' || type === 'HANDOVER_CONFIRM') {
			return `${baseMsg || 'Status serah terima sudah berubah.'} Barang mungkin sudah diserahterimakan ke pihak lain atau sudah dikembalikan ke gudang.`;
		}
		if (type === 'SHIFT_CLOSE') {
			return `${baseMsg || 'Shift ini sudah ditutup sebelumnya.'} Silakan tekan tombol "Saya Mengerti, Hapus dari Antrean" di bawah untuk membersihkan antrean HP Anda.`;
		}
		return `${baseMsg || 'Status barang atau transaksi sudah berubah di server.'} Silakan periksa kembali kondisi terbaru barang dengan melakukan Scan ulang.`;
	}

	if (errorCode === 'MOCK_LOCATION_BLOCKED') {
		return 'Transaksi ditolak karena terdeteksi aplikasi lokasi palsu (Fake GPS / Mock Location). Matikan aplikasi Fake GPS di HP Anda lalu ulangi pengambilan foto.';
	}

	if (errorCode === 'ASSET_REQUIRES_APPROVAL') {
		return 'Barang ini memerlukan persetujuan Admin/Petugas sebelum dapat dibawa keluar.';
	}

	return baseMsg || 'Operasi ini tidak dapat diproses oleh server karena terjadi bentrokan data.';
}

/**
 * Menyimpan operasi baru ke dalam antrean lokal HP (`PENDING`).
 */
export async function enqueueOfflineOperation(
	input: EnqueueOperationInput,
	storage: OfflineQueueStorage = getOfflineQueueStorage()
): Promise<OfflineQueueItem> {
	const clientOpId = input.clientOpId ?? crypto.randomUUID();
	const clientCreatedAt = input.clientCreatedAt ?? new Date().toISOString();
	const resolvedUserId =
		input.userId !== undefined ? input.userId : await resolveCurrentOfflineUserId();

	const newItem: OfflineQueueItem = {
		clientOpId,
		userId: resolvedUserId ?? null,
		type: input.type,
		label: input.label,
		assetCode: input.assetCode ?? null,
		assetName: input.assetName ?? null,
		clientCreatedAt,
		payload: { ...input.payload },
		pendingEvidence: input.pendingEvidence ? { ...input.pendingEvidence } : null,
		pendingEvidences: input.pendingEvidences
			? input.pendingEvidences.map((ev) => ({ ...ev }))
			: null,
		syncState: 'PENDING',
		retryCount: 0,
		nextRetryAt: null,
		lastError: null,
		conflictReason: null,
		errorCode: null,
		syncedAt: null,
		resultData: null
	};

	return storage.put(newItem);
}

/**
 * Memasukkan `evidenceId` yang baru selesai diunggah di latar belakang
 * ke dalam struktur `payload` operasi sesuai tipe operasinya.
 */
function attachEvidenceIdToPayload(
	type: OfflineOpType,
	payload: Record<string, unknown>,
	evidenceId: string,
	options: {
		targetItemIndex?: number | null;
		targetField?: 'evidenceId' | 'damageEvidenceId' | 'checkoutEvidenceId' | null;
	} = {}
): Record<string, unknown> {
	const nextPayload = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>;

	if (options.targetField === 'damageEvidenceId') {
		nextPayload.damageEvidenceId = evidenceId;
		return nextPayload;
	}

	if (type === 'LOAN_CREATE') {
		if (Array.isArray(nextPayload.items) && nextPayload.items.length > 0) {
			const targetIdx =
				typeof options.targetItemIndex === 'number' && options.targetItemIndex >= 0
					? options.targetItemIndex
					: 0;
			nextPayload.items = nextPayload.items.map((rawItem, idx) => {
				const item = { ...(rawItem as Record<string, unknown>) };
				// S-11: Hanya pasang checkoutEvidenceId ke item yang bersesuaian (satu foto unik per LoanItem)
				if (idx === targetIdx) {
					item.checkoutEvidenceId = evidenceId;
				}
				return item;
			});
		} else {
			nextPayload.evidenceId = evidenceId;
		}
		return nextPayload;
	}

	// LOAN_RETURN, HANDOVER_CREATE, HANDOVER_CONFIRM memakai field `evidenceId`
	nextPayload.evidenceId = evidenceId;
	return nextPayload;
}

async function uploadSinglePendingEvidence(
	api: MobileApiClient,
	ev: PendingEvidencePayload,
	clientEvidenceKey?: string
): Promise<
	| { ok: true; uploadedEvidenceId: string }
	| { ok: false; permanentReject: true; errorCode: string | null; friendlyMsg: string }
> {
	const cleanedBase64 = ev.imageBase64.trim().replace(/^data:[^;]+;base64,/i, '');
	let photoBytes: Uint8Array<ArrayBuffer>;
	if (typeof Buffer !== 'undefined') {
		const decoded = Buffer.from(cleanedBase64, 'base64');
		photoBytes = new Uint8Array(decoded.byteLength);
		photoBytes.set(decoded);
	} else {
		const binaryStr = atob(cleanedBase64);
		photoBytes = new Uint8Array(binaryStr.length);
		for (let i = 0; i < binaryStr.length; i++) {
			photoBytes[i] = binaryStr.charCodeAt(i);
		}
	}

	const mimeType = ev.mimeType || 'image/jpeg';
	const formData = new FormData();
	const photoBlob =
		typeof File !== 'undefined'
			? new File([photoBytes], 'evidence.jpg', { type: mimeType })
			: new Blob([photoBytes], { type: mimeType });
	formData.set('file', photoBlob, 'evidence.jpg');
	formData.set('purpose', ev.purpose);
	formData.set('captureSource', ev.captureSource);
	formData.set('takenAtDevice', ev.takenAtDevice);
	formData.set('uploadedAtDevice', new Date().toISOString());
	formData.set('gpsAvailable', String(ev.gpsAvailable));
	if (ev.latitude !== null && ev.latitude !== undefined) {
		formData.set('latitude', String(ev.latitude));
	}
	if (ev.longitude !== null && ev.longitude !== undefined) {
		formData.set('longitude', String(ev.longitude));
	}
	if (ev.accuracyM !== null && ev.accuracyM !== undefined) {
		formData.set('accuracyM', String(ev.accuracyM));
	}
	formData.set('isMockLocation', String(ev.isMockLocation));
	if (ev.locationId) {
		formData.set('locationId', ev.locationId);
	}
	if (clientEvidenceKey) {
		formData.set('clientEvidenceKey', clientEvidenceKey);
	}

	const evRes = await api.post('/api/v1/evidence', formData);

	if (!evRes.ok) {
		let evErrorBody: ApiErrorShape | null = null;
		try {
			evErrorBody = (await evRes.json()) as ApiErrorShape;
		} catch {
			// Abaikan jika bukan JSON
		}

		const errObj = evErrorBody?.error;
		const errCode = errObj?.code ?? null;

		if (evRes.status === 426 || errCode === 'APP_UPDATE_REQUIRED') {
			throw new AppUpdateRequiredSyncError(
				formatFriendlyErrorMessage(
					evErrorBody,
					'Aplikasi ITAM perlu diperbarui ke versi terbaru sebelum sinkronisasi dapat dilanjutkan.'
				)
			);
		}

		if (
			evRes.status >= 400 &&
			evRes.status < 500 &&
			evRes.status !== 401 &&
			evRes.status !== 408 &&
			evRes.status !== 413 &&
			evRes.status !== 429
		) {
			const friendlyMsg = formatFriendlyErrorMessage(
				evErrorBody,
				'Foto bukti ditolak oleh server.'
			);
			return {
				ok: false,
				permanentReject: true,
				errorCode: errCode,
				friendlyMsg
			};
		}

		throw new Error(
			formatFriendlyErrorMessage(evErrorBody, `Gagal mengunggah foto bukti (HTTP ${evRes.status}).`)
		);
	}

	const evData = (await evRes.json()) as { evidence: { id: string } };
	return { ok: true, uploadedEvidenceId: evData.evidence.id };
}

let inFlightSyncPromise: Promise<SyncRunOutcome> | null = null;

/**
 * Menjalankan sinkronisasi antrean operasi offline secara berurutan (kronologis)
 * dengan proteksi single-flight agar dua pemicu bersamaan tidak mengirim operasi ganda.
 */
export async function syncPendingOperations(
	options: SyncPendingOptions = {}
): Promise<SyncRunOutcome> {
	if (inFlightSyncPromise) {
		return inFlightSyncPromise;
	}

	inFlightSyncPromise = executeSyncPendingOperations(options).finally(() => {
		inFlightSyncPromise = null;
	});

	return inFlightSyncPromise;
}

async function executeSyncPendingOperations(
	options: SyncPendingOptions = {}
): Promise<SyncRunOutcome> {
	const api = options.apiClient ?? mobileApi;
	const storage = options.storage ?? getOfflineQueueStorage();
	const nowMs = options.nowMs ?? Date.now();
	const force = options.force ?? false;
	const activeUserId =
		options.userId !== undefined
			? options.userId
			: api.getResolvedUserId
				? await api.getResolvedUserId()
				: await resolveCurrentOfflineUserId();

	const allItems = await storage.listAll();
	// #1: Hanya proses item antrean milik pengguna yang sedang login; item pengguna lain tetap utuh dan terlindungi
	const userItems = allItems.filter((item) => isQueueItemOwnedByUser(item, activeUserId));
	let processed = 0;
	let accepted = 0;
	let conflicts = 0;
	let rejected = 0;

	// Jika browser jelas melapor offline dan bukan mode force pada test, lewati pengiriman jaringan
	if (typeof navigator !== 'undefined' && navigator.onLine === false && !options.apiClient) {
		const pendingItems = userItems.filter((i) => i.syncState === 'PENDING').length;
		return {
			processed: 0,
			accepted: 0,
			conflicts: 0,
			rejected: 0,
			stillPending: pendingItems,
			items: userItems
		};
	}

	for (const rawItem of userItems) {
		if (rawItem.syncState !== 'PENDING' && rawItem.syncState !== 'SYNCING') {
			continue;
		}

		// Aturan FIFO ketat (#2): Jika operasi paling depan yang masih PENDING belum melewati jadwal backoff-nya,
		// hentikan perulangan (break) agar operasi berikutnya tidak menyalip operasi ini.
		if (!force && rawItem.nextRetryAt !== null && rawItem.nextRetryAt > nowMs) {
			break;
		}

		processed++;
		let item: OfflineQueueItem = {
			...rawItem,
			syncState: 'SYNCING'
		};
		await storage.put(item);

		try {
			// LANGKAH 1: Unggah foto bukti utama & daftar foto tambahan (keranjang multi-barang S-11 / detail kerusakan S-03) sebagai FormData biner
			let permanentEvidenceRejection: {
				errorCode: string | null;
				friendlyMsg: string;
			} | null = null;

			if (item.pendingEvidence && !item.pendingEvidence.uploadedEvidenceId) {
				const uploadRes = await uploadSinglePendingEvidence(
					api,
					item.pendingEvidence,
					`${item.clientOpId}:primary`
				);
				if (!uploadRes.ok) {
					permanentEvidenceRejection = uploadRes;
				} else {
					const uploadedEvidenceId = uploadRes.uploadedEvidenceId;
					item = {
						...item,
						pendingEvidence: {
							...item.pendingEvidence,
							uploadedEvidenceId
						},
						payload: attachEvidenceIdToPayload(item.type, item.payload, uploadedEvidenceId, {
							targetItemIndex: item.pendingEvidence.targetItemIndex,
							targetField: item.pendingEvidence.targetField
						})
					};
					await storage.put(item);
				}
			} else if (item.pendingEvidence?.uploadedEvidenceId) {
				item = {
					...item,
					payload: attachEvidenceIdToPayload(
						item.type,
						item.payload,
						item.pendingEvidence.uploadedEvidenceId,
						{
							targetItemIndex: item.pendingEvidence.targetItemIndex,
							targetField: item.pendingEvidence.targetField
						}
					)
				};
			}

			if (
				!permanentEvidenceRejection &&
				Array.isArray(item.pendingEvidences) &&
				item.pendingEvidences.length > 0
			) {
				const updatedList = item.pendingEvidences.map((ev) => ({ ...ev }));
				for (let evIdx = 0; evIdx < updatedList.length; evIdx++) {
					const currentEv = updatedList[evIdx];
					const resolvedTargetIdx =
						currentEv.targetItemIndex !== undefined && currentEv.targetItemIndex !== null
							? currentEv.targetItemIndex
							: evIdx;

					if (!currentEv.uploadedEvidenceId) {
						const uploadRes = await uploadSinglePendingEvidence(
							api,
							currentEv,
							`${item.clientOpId}:extra:${evIdx}`
						);
						if (!uploadRes.ok) {
							permanentEvidenceRejection = uploadRes;
							break;
						}
						updatedList[evIdx] = {
							...currentEv,
							uploadedEvidenceId: uploadRes.uploadedEvidenceId
						};
						item = {
							...item,
							pendingEvidences: updatedList,
							payload: attachEvidenceIdToPayload(
								item.type,
								item.payload,
								uploadRes.uploadedEvidenceId,
								{
									targetItemIndex: resolvedTargetIdx,
									targetField: currentEv.targetField
								}
							)
						};
						await storage.put(item);
					} else {
						item = {
							...item,
							payload: attachEvidenceIdToPayload(
								item.type,
								item.payload,
								currentEv.uploadedEvidenceId,
								{
									targetItemIndex: resolvedTargetIdx,
									targetField: currentEv.targetField
								}
							)
						};
					}
				}
			}

			if (permanentEvidenceRejection) {
				rejected++;
				item = {
					...item,
					syncState: 'REJECTED',
					errorCode: permanentEvidenceRejection.errorCode ?? 'VALIDATION_ERROR',
					conflictReason: formatLaymanConflictGuidance(
						item.type,
						permanentEvidenceRejection.errorCode,
						permanentEvidenceRejection.friendlyMsg
					),
					lastError: permanentEvidenceRejection.friendlyMsg,
					nextRetryAt: null
				};
				await storage.put(item);
				continue;
			}

			// LANGKAH 2: Kirim operasi ke POST /api/v1/sync lewat mobileApi
			const syncRes = await api.post('/api/v1/sync', {
				operations: [
					{
						clientOpId: item.clientOpId,
						type: item.type,
						clientCreatedAt: item.clientCreatedAt,
						payload: item.payload
					}
				]
			});

			if (!syncRes.ok) {
				let syncErrBody: ApiErrorShape | null = null;
				try {
					syncErrBody = (await syncRes.json()) as ApiErrorShape;
				} catch {
					// Abaikan
				}
				if (syncRes.status === 426 || syncErrBody?.error?.code === 'APP_UPDATE_REQUIRED') {
					throw new AppUpdateRequiredSyncError(
						formatFriendlyErrorMessage(
							syncErrBody,
							'Aplikasi ITAM perlu diperbarui ke versi terbaru sebelum sinkronisasi dapat dilanjutkan.'
						)
					);
				}
				throw new Error(
					formatFriendlyErrorMessage(
						syncErrBody,
						`Gagal menghubungi layanan sinkronisasi (HTTP ${syncRes.status}).`
					)
				);
			}

			const syncData = (await syncRes.json()) as {
				results?: Array<{
					clientOpId: string;
					status: 'ACCEPTED' | 'CONFLICT' | 'REJECTED';
					conflictReason?: string | null;
					code?: string | null;
					errorCode?: string | null;
					details?: Record<string, unknown> | null;
					data?: Record<string, unknown> | null;
				}>;
			};

			const opResult = syncData.results?.[0];
			if (!opResult) {
				throw new Error('Respons sinkronisasi server tidak memuat hasil operasi.');
			}

			const resolvedCode = opResult.code ?? opResult.errorCode ?? null;

			if (opResult.status === 'ACCEPTED') {
				accepted++;
				// Hapus blob base64 foto dari penyimpanan lokal setelah server mengonfirmasi ACCEPTED (Bagian 10.2)
				item = {
					...item,
					syncState: 'ACCEPTED',
					pendingEvidence: item.pendingEvidence
						? {
								...item.pendingEvidence,
								imageBase64: ''
							}
						: null,
					pendingEvidences: item.pendingEvidences
						? item.pendingEvidences.map((ev) => ({
								...ev,
								imageBase64: ''
							}))
						: null,
					lastError: null,
					conflictReason: null,
					errorCode: null,
					nextRetryAt: null,
					syncedAt: new Date().toISOString(),
					resultData: opResult.data ?? null
				};
				await storage.put(item);
			} else if (opResult.status === 'CONFLICT') {
				conflicts++;
				const guidance = formatLaymanConflictGuidance(
					item.type,
					resolvedCode,
					opResult.conflictReason
				);
				item = {
					...item,
					syncState: 'CONFLICT',
					errorCode: resolvedCode ?? 'ALREADY_BORROWED_CONFLICT',
					conflictReason: guidance,
					lastError: opResult.conflictReason ?? guidance,
					nextRetryAt: null,
					resultData: opResult.details ?? opResult.data ?? null
				};
				await storage.put(item);
			} else {
				rejected++;
				const guidance = formatLaymanConflictGuidance(
					item.type,
					resolvedCode,
					opResult.conflictReason
				);
				item = {
					...item,
					syncState: 'REJECTED',
					errorCode: resolvedCode ?? 'VALIDATION_ERROR',
					conflictReason: guidance,
					lastError: opResult.conflictReason ?? guidance,
					nextRetryAt: null,
					resultData: opResult.details ?? opResult.data ?? null
				};
				await storage.put(item);
			}
		} catch (err) {
			if (err instanceof AppUpdateRequiredSyncError) {
				// S-06: Saat server meminta update aplikasi (426), tahan antrean tetap PENDING tanpa menaikkan retryCount
				// dan jangan pernah menandai REJECTED agar operasi + foto lokal tetap aman sampai aplikasi diperbarui.
				item = {
					...item,
					syncState: 'PENDING',
					errorCode: 'APP_UPDATE_REQUIRED',
					nextRetryAt: (options.nowMs ?? Date.now()) + MAX_BACKOFF_MS,
					lastError: err.message
				};
				await storage.put(item);
				break;
			}

			// Gangguan jaringan (offline / timeout) atau HTTP 5xx -> tetap PENDING dengan retry exponential backoff
			const nextRetryCount = item.retryCount + 1;
			const delayMs = computeBackoffDelayMs(nextRetryCount);
			const errMsg =
				err instanceof Error
					? err.message
					: 'Tidak dapat terhubung ke server. Akan dicoba otomatis saat sinyal kembali.';

			item = {
				...item,
				syncState: 'PENDING',
				retryCount: nextRetryCount,
				nextRetryAt: (options.nowMs ?? Date.now()) + delayMs,
				lastError: errMsg
			};
			await storage.put(item);

			// Aturan FIFO ketat (#2): Berhenti di operasi pertama yang gagal sementara (network / 5xx)
			// agar operasi dependen setelahnya (mis. LOAN_RETURN atau SHIFT_CLOSE) tidak menyalip operasi ini.
			break;
		}
	}

	const updatedAllItems = await storage.listAll();
	const updatedItems = updatedAllItems.filter((i) => isQueueItemOwnedByUser(i, activeUserId));
	const stillPending = updatedItems.filter(
		(i) => i.syncState === 'PENDING' || i.syncState === 'SYNCING'
	).length;

	return {
		processed,
		accepted,
		conflicts,
		rejected,
		stillPending,
		items: updatedItems
	};
}

export interface MissingShiftAssetInfo {
	assetCode: string;
	assetId?: string;
	loanItemId?: string;
	assetName?: string;
}

/**
 * Mengekstrak daftar barang yang belum memiliki alasan dari operasi SHIFT_CLOSE yang REJECTED.
 */
export function extractMissingShiftCloseAssets(item: OfflineQueueItem): MissingShiftAssetInfo[] {
	if (item.type !== 'SHIFT_CLOSE') return [];

	const details = item.resultData;
	if (details && Array.isArray(details.missingAssets) && details.missingAssets.length > 0) {
		return (details.missingAssets as Array<Record<string, unknown>>).map((m) => ({
			assetCode: String(m.assetCode ?? ''),
			...(typeof m.assetId === 'string' ? { assetId: m.assetId } : {}),
			...(typeof m.loanItemId === 'string' ? { loanItemId: m.loanItemId } : {}),
			...(typeof m.assetName === 'string' ? { assetName: m.assetName } : {})
		}));
	}

	if (details && Array.isArray(details.missingAssetCodes) && details.missingAssetCodes.length > 0) {
		return (details.missingAssetCodes as unknown[]).map((code) => ({
			assetCode: String(code)
		}));
	}

	const msg = `${item.conflictReason ?? ''} ${item.lastError ?? ''}`;
	const parenMatch = /\(([A-Z0-9,\s-]+)\)\s*\(BR-12\)/i.exec(msg);
	if (parenMatch) {
		return parenMatch[1]
			.split(',')
			.map((s) => s.trim())
			.filter(Boolean)
			.map((assetCode) => ({ assetCode }));
	}

	return [];
}

/**
 * Melengkapi alasan barang keluar yang kurang pada operasi SHIFT_CLOSE yang REJECTED,
 * menggantinya dengan clientOpId baru, lalu mengirim ulang ke server.
 */
export async function retryRejectedShiftCloseWithReasons(
	oldClientOpId: string,
	reasonsByAssetCodeOrId: Record<string, string>,
	options: SyncPendingOptions = {}
): Promise<{ newItem: OfflineQueueItem; outcome: SyncRunOutcome }> {
	const storage = options.storage ?? getOfflineQueueStorage();
	const existing = await storage.getById(oldClientOpId);
	if (!existing || existing.type !== 'SHIFT_CLOSE') {
		throw new Error('Operasi tutup shift yang akan dilengkapi tidak ditemukan.');
	}

	const missingList = extractMissingShiftCloseAssets(existing);
	const rawPrevItems = Array.isArray(existing.payload.items)
		? [...(existing.payload.items as Array<Record<string, unknown>>)]
		: [];

	// Upsert helper (#7): ganti entri lama yang cocok berdasarkan loanItemId, assetId, atau assetCode
	const prevItems = [...rawPrevItems];
	function upsertShiftCloseReasonItem(entry: {
		loanItemId?: string;
		assetId?: string;
		assetCode?: string;
		reason: string;
	}) {
		const normCode = entry.assetCode?.trim().toUpperCase();
		const idx = prevItems.findIndex((it) => {
			const itCode = typeof it.assetCode === 'string' ? it.assetCode.trim().toUpperCase() : '';
			return (
				(entry.loanItemId && it.loanItemId === entry.loanItemId) ||
				(entry.assetId && it.assetId === entry.assetId) ||
				(normCode && itCode === normCode)
			);
		});
		const nextObj: Record<string, unknown> = {
			...(idx >= 0 ? prevItems[idx] : {}),
			...(entry.loanItemId ? { loanItemId: entry.loanItemId } : {}),
			...(entry.assetId ? { assetId: entry.assetId } : {}),
			...(entry.assetCode ? { assetCode: entry.assetCode } : {}),
			reason: entry.reason
		};
		if (idx >= 0) {
			prevItems[idx] = nextObj;
		} else {
			prevItems.push(nextObj);
		}
	}

	for (const missing of missingList) {
		const reasonText = (
			reasonsByAssetCodeOrId[missing.assetCode] ??
			(missing.assetId ? reasonsByAssetCodeOrId[missing.assetId] : undefined) ??
			(missing.loanItemId ? reasonsByAssetCodeOrId[missing.loanItemId] : undefined) ??
			''
		).trim();

		if (reasonText.length >= 3) {
			upsertShiftCloseReasonItem({
				...(missing.loanItemId ? { loanItemId: missing.loanItemId } : {}),
				...(missing.assetId ? { assetId: missing.assetId } : {}),
				assetCode: missing.assetCode,
				reason: reasonText
			});
		}
	}

	// Tambahkan atau perbarui juga alasan dari map berdasarkan key
	for (const [key, val] of Object.entries(reasonsByAssetCodeOrId)) {
		const trimmed = val.trim();
		if (trimmed.length < 3) continue;
		const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key);
		upsertShiftCloseReasonItem({
			...(isUuid ? { assetId: key } : { assetCode: key }),
			reason: trimmed
		});
	}

	await storage.remove(oldClientOpId);

	const newItem = await enqueueOfflineOperation(
		{
			userId: existing.userId ?? null,
			type: 'SHIFT_CLOSE',
			label: existing.label,
			clientCreatedAt: existing.clientCreatedAt,
			payload: {
				...existing.payload,
				items: prevItems
			},
			pendingEvidence: existing.pendingEvidence
		},
		storage
	);

	const outcome = await syncPendingOperations({
		...options,
		userId: options.userId !== undefined ? options.userId : existing.userId,
		storage,
		force: true
	});

	const updatedNewItem = (await storage.getById(newItem.clientOpId)) ?? newItem;
	return {
		newItem: updatedNewItem,
		outcome
	};
}

export interface AttemptLogoutOptions {
	/** Set true bila pengguna sudah menyetujui konfirmasi tegas untuk keluar meskipun masih ada operasi PENDING */
	confirmWithPending?: boolean;
	apiClient?: MobileApiClient;
	storage?: OfflineQueueStorage;
	userId?: string | null;
}

export interface AttemptLogoutResult {
	loggedOut: boolean;
	requiresConfirmation: boolean;
	pendingCount: number;
}

/**
 * Mengelola proses logout aplikasi lapangan (/m/*) dengan pengaman operasi PENDING (#1):
 * - Jika pengguna yang sedang login masih memiliki operasi PENDING/SYNCING dan `confirmWithPending` belum true,
 *   logout ditahan dan mengembalikan `requiresConfirmation: true`.
 * - Jika tidak ada operasi PENDING (atau pengguna sudah mengonfirmasi tegas), sesi dikeluarkan,
 *   seluruh cache sessionStorage sesi dibersihkan, sementara antrean offline di IndexedDB tetap utuh dan terlindungi.
 */
export async function attemptMobileLogout(
	options: AttemptLogoutOptions = {}
): Promise<AttemptLogoutResult> {
	const api = options.apiClient ?? mobileApi;
	const storage = options.storage ?? getOfflineQueueStorage();
	const activeUserId =
		options.userId !== undefined
			? options.userId
			: api.getResolvedUserId
				? await api.getResolvedUserId()
				: await resolveCurrentOfflineUserId();

	const summary = await computeOfflineQueueSummary(storage, activeUserId);
	const pendingCount = summary.pendingCount + summary.syncingCount;

	if (pendingCount > 0 && !options.confirmWithPending) {
		return {
			loggedOut: false,
			requiresConfirmation: true,
			pendingCount
		};
	}

	await api.logout();
	clearAllMobileSessionCaches();

	return {
		loggedOut: true,
		requiresConfirmation: false,
		pendingCount
	};
}
