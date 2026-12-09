import type { PolicyUser } from '$lib/server/policy';
import { sha256Hex } from '$lib/shared/sha256';

const NON_ADMIN_REDACTED_EVIDENCE_FIELDS = [
	'riskLevel',
	'riskReasons',
	'clockSkewSec',
	'rawClockSkewSec',
	'offlineDelaySec',
	'latitude',
	'longitude',
	'accuracyM',
	'distanceToLocationM',
	'isMockLocation',
	'imageKey'
] as const;

function isAdmin(actor: PolicyUser | null | undefined): boolean {
	return actor?.role === 'ADMIN';
}

/**
 * Menyaring objek Evidence berdasarkan peran pemanggil (#9):
 * - ADMIN menerima seluruh sinyal risiko, clock skew, koordinat GPS presisi, dan imageKey.
 * - OFFICER & BORROWER hanya menerima metadata operasional aman tanpa sinyal deteksi anti-kecurangan maupun koordinat GPS.
 */
export function mapEvidenceDto<T extends Record<string, unknown> | null | undefined>(
	actor: PolicyUser | null | undefined,
	evidence: T
): T {
	if (!evidence || typeof evidence !== 'object') {
		return evidence;
	}

	if (isAdmin(actor)) {
		return evidence;
	}

	const clone: Record<string, unknown> = { ...evidence };
	for (const key of NON_ADMIN_REDACTED_EVIDENCE_FIELDS) {
		delete clone[key];
	}

	if (
		actor?.role === 'BORROWER' &&
		clone.user &&
		typeof clone.user === 'object' &&
		(clone.user as { id?: unknown }).id !== actor.id
	) {
		const userClone = { ...(clone.user as Record<string, unknown>) };
		delete userClone.email;
		clone.user = userClone;
	}

	return clone as T;
}

export function mapEvidenceResponseDto<
	T extends { evidence: Record<string, unknown> }
>(actor: PolicyUser | null | undefined, payload: T): T {
	return {
		...payload,
		evidence: mapEvidenceDto(actor, payload.evidence)
	};
}

/**
 * Menyaring objek Asset berdasarkan peran pemanggil (#9):
 * - Menyertakan qrTokenHash (SHA-256 satu arah dari qrToken 144-bit) untuk seluruh peran agar scan QR offline tetap jalan.
 * - Menghapus qrToken mentah, qrSvg cetak, dan daftar riwayat loanItems peminjam lain untuk non-ADMIN.
 */
export function mapAssetRecordDto<T extends Record<string, unknown> | null | undefined>(
	actor: PolicyUser | null | undefined,
	asset: T
): T {
	if (!asset || typeof asset !== 'object') {
		return asset;
	}

	const rawQrToken = typeof asset.qrToken === 'string' ? asset.qrToken : null;
	const existingHash = typeof asset.qrTokenHash === 'string' ? asset.qrTokenHash : null;
	const qrTokenHash = existingHash ?? (rawQrToken ? sha256Hex(rawQrToken) : undefined);

	if (isAdmin(actor)) {
		return {
			...asset,
			...(qrTokenHash ? { qrTokenHash } : {})
		} as T;
	}

	const clone: Record<string, unknown> = {
		...asset,
		...(qrTokenHash ? { qrTokenHash } : {})
	};
	delete clone.qrToken;
	delete clone.qrSvg;
	delete clone.loanItems;

	return clone as T;
}

export function mapAssetListResponseDto<
	T extends { items: Array<Record<string, unknown>> }
>(actor: PolicyUser | null | undefined, payload: T): T {
	return {
		...payload,
		items: payload.items.map((item) => mapAssetRecordDto(actor, item))
	};
}

export function mapAssetDetailResponseDto<
	T extends { asset: Record<string, unknown> }
>(actor: PolicyUser | null | undefined, payload: T): T {
	return {
		...payload,
		asset: mapAssetRecordDto(actor, payload.asset)
	};
}

export function mapAssetScanResponseDto<
	T extends {
		asset: Record<string, unknown>;
		activeLoanItem: { borrowerId: string } | null;
	}
>(actor: PolicyUser | null | undefined, payload: T): T {
	const hideOtherBorrowerActiveLoan =
		actor?.role === 'BORROWER' &&
		payload.activeLoanItem !== null &&
		payload.activeLoanItem.borrowerId !== actor.id;

	return {
		...payload,
		asset: mapAssetRecordDto(actor, payload.asset),
		activeLoanItem: hideOtherBorrowerActiveLoan ? null : payload.activeLoanItem
	};
}

export function mapLoanRecordDto<T extends Record<string, unknown> | null | undefined>(
	actor: PolicyUser | null | undefined,
	loan: T
): T {
	if (!loan || typeof loan !== 'object') {
		return loan;
	}

	const clone: Record<string, unknown> = { ...loan };
	if (Array.isArray(clone.items)) {
		clone.items = clone.items.map((rawItem) => {
			if (!rawItem || typeof rawItem !== 'object') return rawItem;
			const itemClone: Record<string, unknown> = { ...(rawItem as Record<string, unknown>) };
			if (itemClone.asset && typeof itemClone.asset === 'object') {
				itemClone.asset = mapAssetRecordDto(actor, itemClone.asset as Record<string, unknown>);
			}
			if (itemClone.checkoutEvidence && typeof itemClone.checkoutEvidence === 'object') {
				itemClone.checkoutEvidence = mapEvidenceDto(
					actor,
					itemClone.checkoutEvidence as Record<string, unknown>
				);
			}
			if (itemClone.returnEvidence && typeof itemClone.returnEvidence === 'object') {
				itemClone.returnEvidence = mapEvidenceDto(
					actor,
					itemClone.returnEvidence as Record<string, unknown>
				);
			}
			return itemClone;
		});
	}

	return clone as T;
}

export function mapLoanListResponseDto<
	T extends { items: Array<Record<string, unknown>> }
>(actor: PolicyUser | null | undefined, payload: T): T {
	return {
		...payload,
		items: payload.items.map((item) => mapLoanRecordDto(actor, item))
	};
}

export function mapLoanSingleResponseDto<
	T extends { loan: Record<string, unknown> }
>(actor: PolicyUser | null | undefined, payload: T): T {
	return {
		...payload,
		loan: mapLoanRecordDto(actor, payload.loan)
	};
}

export function mapReturnLoanItemResponseDto<
	T extends {
		asset: Record<string, unknown>;
		loan: Record<string, unknown>;
	}
>(actor: PolicyUser | null | undefined, payload: T): T {
	return {
		...payload,
		asset: mapAssetRecordDto(actor, payload.asset),
		loan: mapLoanRecordDto(actor, payload.loan)
	};
}

export function mapHandoverRecordDto<T extends Record<string, unknown> | null | undefined>(
	actor: PolicyUser | null | undefined,
	handover: T
): T {
	if (!handover || typeof handover !== 'object') {
		return handover;
	}

	const clone: Record<string, unknown> = { ...handover };
	if (clone.evidence && typeof clone.evidence === 'object') {
		clone.evidence = mapEvidenceDto(actor, clone.evidence as Record<string, unknown>);
	}
	if (clone.loan && typeof clone.loan === 'object') {
		clone.loan = mapLoanRecordDto(actor, clone.loan as Record<string, unknown>);
	}

	return clone as T;
}

export function mapHandoverListResponseDto<
	T extends { items: Array<Record<string, unknown>> }
>(actor: PolicyUser | null | undefined, payload: T): T {
	return {
		...payload,
		items: payload.items.map((item) => mapHandoverRecordDto(actor, item))
	};
}

export function mapHandoverSingleResponseDto<
	T extends { handover: Record<string, unknown> }
>(actor: PolicyUser | null | undefined, payload: T): T {
	return {
		...payload,
		handover: mapHandoverRecordDto(actor, payload.handover)
	};
}
