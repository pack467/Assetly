import { stage2cPrivateErrorKeys, stripVaultFields, vaultKeys } from '$lib/server/vaultRedaction';
import { Prisma } from '@prisma/client';
import { assertCan, can, type PolicyUser } from '$lib/server/policy';
import { sha256Hex } from '$lib/shared/sha256';

// Kolom kontrak M0–2A. Kolom Prisma baru harus diizinkan secara eksplisit.
export const ordinaryAssetSelect = {
	id: true,
	code: true,
	qrToken: true,
	name: true,
	categoryId: true,
	serialNumber: true,
	status: true,
	homeLocationId: true,
	photoUrl: true,
	purchasedAt: true,
	notes: true,
	lastMaintenanceAt: true,
	nextMaintenanceAt: true,
	version: true,
	createdAt: true,
	updatedAt: true
} as const;

export const technicalFields = [
	'cpu',
	'ramGb',
	'ramType',
	'storageGb',
	'storageType',
	'os',
	'osEdition',
	'hostname',
	'macAddress',
	'warrantyStartsAt',
	'warrantyExpiresAt'
] as const;
export const purchaseFields = [
	'supplierId',
	'poNumber',
	'purchasePrice',
	'purchasedAt',
	'remoteProvider',
	'remoteId'
] as const;
const internalKeys = new Set<string>([
	...vaultKeys,
	'stockTransactions',
	'receivedStockTransactions',
	'consumableStockTx',
	'consumableItem',
	'consumables',
	'stock',
	'minStock',
	'sku',
	'balanceAfter',
	'reversalOfId',
	'lowStockVersion',
	'lowStock',
	'consumableItems',
	'stockTransaction',
	'stockTransactionId',
	'consumableStockTransactions',
	'ipam',
	'deviceType',
	'ipAllocations',
	'networkAllocations',
	'networkAllocation',
	'networkSubnet',
	'networkSubnets',
	'allocations',
	'subnet',
	'subnetId',
	'ipAddress',
	'cidr',
	'vlanId',
	'gateway',
	'ssid',
	'portNote',
	'nvrRef',
	...technicalFields,
	...purchaseFields.filter((k) => k !== 'purchasedAt'),
	'department',
	'departmentId',
	'supplier',
	'vendor',
	'serviceContact',
	'profile',
	...stage2cPrivateErrorKeys,
	'accountMatrix',
	'activeAccounts',
	'clearanceSummary',
	'clearanceChecklist',
	'licenseAssignments',
	'licenseSeatHistory',
	'contractKind',
	'assignment',
	'assignmentId',
	'custodyAssignment',
	'activeAssignment',
	'decisionRef',
	'seatLimit',
	'renewalVersion',
	'pmTemplates',
	'pmSchedules',
	'pmOccurrences',
	'pmExecutions',
	'pmResults',
	'pmEscalations',
	'knowledgeCategories',
	'knowledgeArticles',
	'knowledgeAttachments'
]);

export function pickFields(value: Record<string, unknown>, keys: readonly string[]) {
	return Object.fromEntries(keys.filter((k) => Object.hasOwn(value, k)).map((k) => [k, value[k]]));
}

export function mapProfileDto(actor: PolicyUser, row: Record<string, unknown>) {
	assertCan(actor, 'cmdb:read');
	return stripVaultFields({
		...pickFields(row, ['id', 'version', 'departmentId', ...technicalFields]),
		...(can(actor, 'master:manage') ? pickFields(row, purchaseFields) : {})
	});
}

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

const NON_ADMIN_FORBIDDEN_KEYS_DEEP = new Set<string>([
	'qrToken',
	'qrSvg',
	'quickReportToken',
	'quickQrSvg',
	...NON_ADMIN_REDACTED_EVIDENCE_FIELDS
]);

function isAdmin(actor: PolicyUser | null | undefined): boolean {
	return actor?.role === 'ADMIN';
}

function mapParticipantSummaryDto(
	actor: PolicyUser | null | undefined,
	participant: unknown
): unknown {
	if (!participant || typeof participant !== 'object' || actor?.role !== 'BORROWER') {
		return participant;
	}
	const userObj = participant as Record<string, unknown>;
	if (userObj.id === actor.id || !('email' in userObj)) {
		return participant;
	}
	const clone = { ...userObj };
	delete clone.email;
	return clone;
}

function mapNestedLocationSummaryDto(
	actor: PolicyUser | null | undefined,
	location: unknown
): unknown {
	if (!location || typeof location !== 'object' || isAdmin(actor)) {
		return location;
	}
	const loc = location as Record<string, unknown>;
	return {
		id: loc.id,
		name: loc.name
	};
}

function stripForbiddenKeysDeep<T>(actor: PolicyUser | null | undefined, value: T): T {
	if (value === null || typeof value !== 'object') {
		return value;
	}
	if (value instanceof Date || Prisma.Decimal.isDecimal(value)) return value;
	if (Array.isArray(value)) {
		return value.map((item) => stripForbiddenKeysDeep(actor, item)) as unknown as T;
	}
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
		if (internalKeys.has(k) || (!isAdmin(actor) && NON_ADMIN_FORBIDDEN_KEYS_DEEP.has(k))) {
			continue;
		}
		out[k] = stripForbiddenKeysDeep(actor, v);
	}
	return out as T;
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
		return stripForbiddenKeysDeep(actor, evidence);
	}

	const clone: Record<string, unknown> = { ...evidence };
	for (const key of NON_ADMIN_REDACTED_EVIDENCE_FIELDS) {
		delete clone[key];
	}
	if ('location' in clone) {
		clone.location = mapNestedLocationSummaryDto(actor, clone.location);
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

	return stripForbiddenKeysDeep(actor, clone) as T;
}

export function mapEvidenceResponseDto<T extends { evidence: Record<string, unknown> }>(
	actor: PolicyUser | null | undefined,
	payload: T
): T {
	return stripForbiddenKeysDeep(actor, {
		...payload,
		evidence: mapEvidenceDto(actor, payload.evidence)
	});
}

const operationalFields = [
	'id',
	'assetId',
	'status',
	'kind',
	'handler',
	'vendorName',
	'sentToVendorAt',
	'expectedDoneAt',
	'returnedFromVendorAt',
	'serviceWarrantyExpiresAt',
	'problem',
	'outcome',
	'result'
] as const;

function maintenanceSummary(actor: PolicyUser | null | undefined, value: unknown) {
	if (!value || typeof value !== 'object') return null;
	return pickFields(
		value as Record<string, unknown>,
		isHelpdeskStaff(actor) && actor?.isActive !== false
			? operationalFields
			: ['kind', 'status', 'expectedDoneAt']
	);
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

	const clone = pickFields(asset, [
		...Object.keys(ordinaryAssetSelect),
		'category',
		'homeLocation',
		'accessories',
		'currentHolder',
		'activeMaintenance',
		'activeLoanItem',
		'qrSvg',
		'loanItems',
		'allowedActions',
		'requiresApproval'
	]);
	if ('activeMaintenance' in clone)
		clone.activeMaintenance = maintenanceSummary(actor, clone.activeMaintenance);
	if (qrTokenHash) clone.qrTokenHash = qrTokenHash;
	if (isAdmin(actor)) return stripForbiddenKeysDeep(actor, clone) as T;
	delete clone.qrToken;
	delete clone.qrSvg;
	delete clone.loanItems;
	if ('homeLocation' in clone) {
		clone.homeLocation = mapNestedLocationSummaryDto(actor, clone.homeLocation);
	}
	if (
		actor?.role === 'BORROWER' &&
		clone.activeLoanItem &&
		typeof clone.activeLoanItem === 'object' &&
		(clone.activeLoanItem as { borrowerId?: unknown }).borrowerId !== actor.id
	) {
		clone.activeLoanItem = null;
	}

	return stripForbiddenKeysDeep(actor, clone) as T;
}

export function mapAssetListResponseDto<T extends { items: Array<Record<string, unknown>> }>(
	actor: PolicyUser | null | undefined,
	payload: T
): T {
	return {
		...stripForbiddenKeysDeep(actor, pickFields(payload, ['pagination'])),
		items: payload.items.map((item) => mapAssetRecordDto(actor, item))
	} as T;
}

export function mapAssetDetailResponseDto<T extends { asset: Record<string, unknown> }>(
	actor: PolicyUser | null | undefined,
	payload: T
): T {
	return {
		...stripForbiddenKeysDeep(actor, pickFields(payload, ['allowedActions'])),
		asset: mapAssetRecordDto(actor, payload.asset)
	} as T;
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
		...stripForbiddenKeysDeep(
			actor,
			pickFields(payload, ['allowedActions', 'currentHolder', 'requiresApproval'])
		),
		...('activeMaintenance' in payload
			? { activeMaintenance: maintenanceSummary(actor, payload.activeMaintenance) }
			: {}),
		asset: mapAssetRecordDto(actor, payload.asset),
		activeLoanItem: hideOtherBorrowerActiveLoan
			? null
			: stripForbiddenKeysDeep(actor, payload.activeLoanItem)
	} as unknown as T;
}

export function mapLoanRecordDto<T extends Record<string, unknown> | null | undefined>(
	actor: PolicyUser | null | undefined,
	loan: T
): T {
	if (!loan || typeof loan !== 'object') {
		return loan;
	}

	const clone: Record<string, unknown> = { ...loan };
	if ('borrower' in clone) {
		clone.borrower = mapParticipantSummaryDto(actor, clone.borrower);
	}
	if ('createdBy' in clone) {
		clone.createdBy = mapParticipantSummaryDto(actor, clone.createdBy);
	}
	if ('approvedBy' in clone) {
		clone.approvedBy = mapParticipantSummaryDto(actor, clone.approvedBy);
	}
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
			if (itemClone.damageEvidence && typeof itemClone.damageEvidence === 'object') {
				itemClone.damageEvidence = mapEvidenceDto(
					actor,
					itemClone.damageEvidence as Record<string, unknown>
				);
			}
			return itemClone;
		});
	}

	return stripForbiddenKeysDeep(actor, clone) as T;
}

export function mapLoanListResponseDto<T extends { items: Array<Record<string, unknown>> }>(
	actor: PolicyUser | null | undefined,
	payload: T
): T {
	return stripForbiddenKeysDeep(actor, {
		...payload,
		items: payload.items.map((item) => mapLoanRecordDto(actor, item))
	});
}

export function mapLoanSingleResponseDto<T extends { loan: Record<string, unknown> }>(
	actor: PolicyUser | null | undefined,
	payload: T
): T {
	return stripForbiddenKeysDeep(actor, {
		...payload,
		loan: mapLoanRecordDto(actor, payload.loan)
	});
}

export function mapReturnLoanItemResponseDto<
	T extends {
		loanItem?: Record<string, unknown>;
		asset: Record<string, unknown>;
		loan: Record<string, unknown>;
	}
>(actor: PolicyUser | null | undefined, payload: T): T {
	return {
		...payload,
		...(payload.loanItem ? { loanItem: stripForbiddenKeysDeep(actor, payload.loanItem) } : {}),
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
	if ('giver' in clone) {
		clone.giver = mapParticipantSummaryDto(actor, clone.giver);
	}
	if ('receiver' in clone) {
		clone.receiver = mapParticipantSummaryDto(actor, clone.receiver);
	}
	if (clone.evidence && typeof clone.evidence === 'object') {
		clone.evidence = mapEvidenceDto(actor, clone.evidence as Record<string, unknown>);
	}
	if (clone.loan && typeof clone.loan === 'object') {
		clone.loan = mapLoanRecordDto(actor, clone.loan as Record<string, unknown>);
	}

	return stripForbiddenKeysDeep(actor, clone) as T;
}

export function mapHandoverListResponseDto<T extends { items: Array<Record<string, unknown>> }>(
	actor: PolicyUser | null | undefined,
	payload: T
): T {
	return stripForbiddenKeysDeep(actor, {
		...payload,
		items: payload.items.map((item) => mapHandoverRecordDto(actor, item))
	});
}

export function mapHandoverSingleResponseDto<T extends { handover: Record<string, unknown> }>(
	actor: PolicyUser | null | undefined,
	payload: T
): T {
	return stripForbiddenKeysDeep(actor, {
		...payload,
		handover: mapHandoverRecordDto(actor, payload.handover)
	});
}

export function mapShiftListResponseDto<T>(actor: PolicyUser | null | undefined, payload: T): T {
	return stripForbiddenKeysDeep(actor, payload);
}

export function mapShiftSingleResponseDto<T>(actor: PolicyUser | null | undefined, payload: T): T {
	return stripForbiddenKeysDeep(actor, payload);
}

export function mapShiftStateResponseDto<T>(actor: PolicyUser | null | undefined, payload: T): T {
	return stripForbiddenKeysDeep(actor, payload);
}

function syncEnvelope<T>(
	actor: PolicyUser | null | undefined,
	payload: T,
	key: 'items' | 'results',
	fields: string[]
) {
	const source = payload as Record<string, unknown>;
	const rows = source[key];
	const result = pickFields(source, [key === 'items' ? 'pagination' : 'summary']);
	result[key] = Array.isArray(rows) ? rows.map((row) => pickFields(row, fields)) : [];
	return stripForbiddenKeysDeep(actor, result) as T;
}
export function mapSyncListResponseDto<T>(actor: PolicyUser | null | undefined, payload: T): T {
	return syncEnvelope(actor, payload, 'items', [
		'id',
		'clientOpId',
		'userId',
		'type',
		'payload',
		'status',
		'conflictReason',
		'clientCreatedAt',
		'receivedAt'
	]);
}

export function mapSyncBatchResponseDto<T>(actor: PolicyUser | null | undefined, payload: T): T {
	return syncEnvelope(actor, payload, 'results', [
		'clientOpId',
		'type',
		'status',
		'idempotentReplay',
		'syncOperationId',
		'code',
		'conflictReason',
		'details',
		'data'
	]);
}

export function mapMaintenanceTicketRecordDto<T extends Record<string, unknown> | null | undefined>(
	actor: PolicyUser | null | undefined,
	ticket: T
): T {
	if (!ticket || typeof ticket !== 'object') {
		return ticket;
	}

	if (!isAdmin(actor) || actor?.isActive === false) return maintenanceSummary(actor, ticket) as T;
	const clone = pickFields(ticket, [
		...operationalFields,
		'priority',
		'sourceLoanItemId',
		'openedById',
		'openedAt',
		'completedAt',
		'asset',
		'openedBy',
		'sourceLoanItem',
		'supportTicket',
		'cost',
		'vendorId',
		'claimType',
		'rmaNumber',
		'carrierName',
		'carrierCompany',
		'trackingNumber',
		'costDetails',
		'receiptEvidenceId'
	]);
	if (clone.asset && typeof clone.asset === 'object') {
		clone.asset = mapAssetRecordDto(actor, clone.asset as Record<string, unknown>);
	}
	if ('openedBy' in clone) {
		clone.openedBy = mapParticipantSummaryDto(actor, clone.openedBy);
	}
	if (clone.sourceLoanItem && typeof clone.sourceLoanItem === 'object') {
		const itemClone: Record<string, unknown> = {
			...(clone.sourceLoanItem as Record<string, unknown>)
		};
		if (itemClone.returnEvidence && typeof itemClone.returnEvidence === 'object') {
			itemClone.returnEvidence = mapEvidenceDto(
				actor,
				itemClone.returnEvidence as Record<string, unknown>
			);
		}
		if (itemClone.damageEvidence && typeof itemClone.damageEvidence === 'object') {
			itemClone.damageEvidence = mapEvidenceDto(
				actor,
				itemClone.damageEvidence as Record<string, unknown>
			);
		}
		clone.sourceLoanItem = itemClone;
	}

	const cleaned = stripForbiddenKeysDeep(actor, clone) as Record<string, unknown>;
	if ('assignmentId' in ticket) {
		cleaned.assignmentId = typeof ticket.assignmentId === 'string' ? ticket.assignmentId : null;
	}
	if (ticket.assignment && typeof ticket.assignment === 'object') {
		const rawAsg = ticket.assignment as Record<string, unknown>;
		const rawEmp =
			rawAsg.employee && typeof rawAsg.employee === 'object'
				? (rawAsg.employee as Record<string, unknown>)
				: null;
		cleaned.custodySummary = stripVaultFields({
			id: rawAsg.id,
			state: rawAsg.state,
			assignedAt: rawAsg.assignedAt,
			employee: rawEmp
				? pickFields(rawEmp, ['id', 'name', 'email', 'employeeCode', 'jobTitle'])
				: null
		});
	}
	return cleaned as T;
}

export function mapMaintenanceTicketListResponseDto<
	T extends { items: Array<Record<string, unknown>> }
>(actor: PolicyUser | null | undefined, payload: T): T {
	return {
		...pickFields(payload, ['pagination']),
		items: payload.items.map((item) => mapMaintenanceTicketRecordDto(actor, item))
	} as T;
}

export function mapMaintenanceTicketSingleResponseDto<
	T extends { ticket: Record<string, unknown>; idempotentReplay?: boolean }
>(actor: PolicyUser | null | undefined, payload: T): T {
	return {
		ticket: mapMaintenanceTicketRecordDto(actor, payload.ticket),
		...(typeof payload.idempotentReplay === 'boolean'
			? { idempotentReplay: payload.idempotentReplay }
			: {})
	} as T;
}

function isHelpdeskStaff(actor: PolicyUser | null | undefined): boolean {
	return actor?.role === 'ADMIN' || actor?.role === 'OFFICER';
}

/**
 * Penjaga deny-by-default rekursif untuk Tahap 2A-1:
 * Memastikan tidak ada satu pun objek komentar/followup dengan `isPrivate === true`
 * (maupun `rootCauseNote` internal pada pengumuman gangguan) yang dapat bocor ke peran non-staf (`BORROWER` / publik)
 * di endpoint mana pun.
 */
export function stripPrivateHelpdeskDataDeep<T>(actor: PolicyUser | null | undefined, value: T): T {
	if (isHelpdeskStaff(actor) || value === null || typeof value !== 'object') {
		return value;
	}
	if (value instanceof Date) {
		return value;
	}
	if (Array.isArray(value)) {
		const filtered = value
			.filter(
				(item) =>
					!(
						item &&
						typeof item === 'object' &&
						(item as { isPrivate?: unknown }).isPrivate === true
					)
			)
			.map((item) => stripPrivateHelpdeskDataDeep(actor, item));
		return filtered as unknown as T;
	}

	const rec = value as Record<string, unknown>;
	if (rec.isPrivate === true) {
		return null as unknown as T;
	}

	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(rec)) {
		if (k === 'rootCauseNote') {
			continue;
		}
		out[k] = stripPrivateHelpdeskDataDeep(actor, v);
	}
	return out as T;
}

export function mapSupportTicketRecordDto<T extends Record<string, unknown> | null | undefined>(
	actor: PolicyUser | null | undefined,
	ticket: T
): T {
	if (!ticket || typeof ticket !== 'object') {
		return ticket;
	}

	const clone: Record<string, unknown> = { ...ticket };
	if ('requester' in clone) {
		clone.requester = mapParticipantSummaryDto(actor, clone.requester);
	}
	if ('createdBy' in clone) {
		clone.createdBy = mapParticipantSummaryDto(actor, clone.createdBy);
	}
	if ('assignedTo' in clone) {
		clone.assignedTo = mapParticipantSummaryDto(actor, clone.assignedTo);
	}
	if (clone.asset && typeof clone.asset === 'object') {
		clone.asset = mapAssetRecordDto(actor, clone.asset as Record<string, unknown>);
	}
	if ('location' in clone) {
		clone.location = mapNestedLocationSummaryDto(actor, clone.location);
	}
	if ('maintenanceTicket' in clone)
		clone.maintenanceTicket = maintenanceSummary(actor, clone.maintenanceTicket);
	if (Array.isArray(clone.tasks)) {
		clone.tasks = clone.tasks.map((rawTask) => {
			if (!rawTask || typeof rawTask !== 'object') return rawTask;
			const taskClone: Record<string, unknown> = { ...(rawTask as Record<string, unknown>) };
			if ('assignee' in taskClone) {
				taskClone.assignee = mapParticipantSummaryDto(actor, taskClone.assignee);
			}
			if ('createdBy' in taskClone) {
				taskClone.createdBy = mapParticipantSummaryDto(actor, taskClone.createdBy);
			}
			return taskClone;
		});
	}
	if (Array.isArray(clone.followups)) {
		const visibleFollowups = isHelpdeskStaff(actor)
			? clone.followups
			: clone.followups.filter(
					(f) => !(f && typeof f === 'object' && (f as { isPrivate?: unknown }).isPrivate === true)
				);
		clone.followups = visibleFollowups.map((rawFollowup) => {
			if (!rawFollowup || typeof rawFollowup !== 'object') return rawFollowup;
			const fClone: Record<string, unknown> = { ...(rawFollowup as Record<string, unknown>) };
			if ('author' in fClone) {
				fClone.author = mapParticipantSummaryDto(actor, fClone.author);
			}
			if (fClone.evidence && typeof fClone.evidence === 'object') {
				fClone.evidence = mapEvidenceDto(actor, fClone.evidence as Record<string, unknown>);
			}
			return fClone;
		});
	}
	if (Array.isArray(clone.evidences)) {
		clone.evidences = clone.evidences.map((rawAtt) => {
			if (!rawAtt || typeof rawAtt !== 'object') return rawAtt;
			const attClone: Record<string, unknown> = { ...(rawAtt as Record<string, unknown>) };
			if (attClone.evidence && typeof attClone.evidence === 'object') {
				attClone.evidence = mapEvidenceDto(actor, attClone.evidence as Record<string, unknown>);
			}
			return attClone;
		});
	}

	const withoutPrivate = stripPrivateHelpdeskDataDeep(actor, clone);
	return stripForbiddenKeysDeep(actor, withoutPrivate) as T;
}

export function mapSupportTicketListResponseDto<
	T extends { items: Array<Record<string, unknown>> }
>(actor: PolicyUser | null | undefined, payload: T): T {
	const mapped = {
		...payload,
		items: payload.items.map((item) => mapSupportTicketRecordDto(actor, item))
	};
	return stripForbiddenKeysDeep(actor, stripPrivateHelpdeskDataDeep(actor, mapped));
}

export function mapSupportTicketSingleResponseDto<T extends { ticket: Record<string, unknown> }>(
	actor: PolicyUser | null | undefined,
	payload: T
): T {
	const mapped = {
		...payload,
		ticket: mapSupportTicketRecordDto(actor, payload.ticket)
	};
	return stripForbiddenKeysDeep(actor, stripPrivateHelpdeskDataDeep(actor, mapped));
}

export function mapTicketTaskResponseDto<T>(actor: PolicyUser | null | undefined, payload: T): T {
	return stripForbiddenKeysDeep(actor, stripPrivateHelpdeskDataDeep(actor, payload));
}

export function mapTicketFollowupResponseDto<T>(
	actor: PolicyUser | null | undefined,
	payload: T
): T {
	return stripForbiddenKeysDeep(actor, stripPrivateHelpdeskDataDeep(actor, payload));
}

export interface PublicOutageBannerDto {
	id: string;
	title: string;
	message: string;
	serviceName: string;
	vendorName: string | null;
	severity: string;
	status: string;
	startedAt: Date | string;
	estimatedUpAt: Date | string | null;
}

/**
 * DTO ketat deny-by-default untuk Broadcast Banner publik & lintas peran (`/api/v1/outages/active` dan `/api/v1/quick-report/{token}`).
 * Hanya meneruskan field pengumuman publik yang diizinkan dan memaksa stripPrivateHelpdeskDataDeep(null, ...)
 * sehingga `rootCauseNote`, `createdById`, `resolvedById`, maupun email internal TIDAK PERNAH bocor ke siapa pun.
 */
export function mapPublicOutageBannerDto(outage: Record<string, unknown>): PublicOutageBannerDto {
	const allowlisted: PublicOutageBannerDto = {
		id: String(outage.id ?? ''),
		title: String(outage.title ?? ''),
		message: String(outage.message ?? ''),
		serviceName: String(outage.serviceName ?? ''),
		vendorName: typeof outage.vendorName === 'string' ? outage.vendorName : null,
		severity: String(outage.severity ?? 'MAJOR_OUTAGE'),
		status: String(outage.status ?? 'ACTIVE'),
		startedAt: (outage.startedAt as Date | string) ?? new Date().toISOString(),
		estimatedUpAt: (outage.estimatedUpAt as Date | string | null) ?? null
	};
	return stripForbiddenKeysDeep(null, stripPrivateHelpdeskDataDeep(null, allowlisted));
}

export function mapActiveOutageBannersResponseDto(payload: {
	items: Array<Record<string, unknown>>;
}): { items: PublicOutageBannerDto[] } {
	const mapped = {
		items: payload.items.map((item) => mapPublicOutageBannerDto(item))
	};
	return stripForbiddenKeysDeep(null, stripPrivateHelpdeskDataDeep(null, mapped));
}

export function mapOutageRecordDto<T extends Record<string, unknown> | null | undefined>(
	actor: PolicyUser | null | undefined,
	outage: T
): T {
	if (!outage || typeof outage !== 'object') {
		return outage;
	}
	const clone: Record<string, unknown> = { ...outage };
	if ('createdBy' in clone) {
		clone.createdBy = mapParticipantSummaryDto(actor, clone.createdBy);
	}
	if ('resolvedBy' in clone) {
		clone.resolvedBy = mapParticipantSummaryDto(actor, clone.resolvedBy);
	}
	return stripForbiddenKeysDeep(actor, stripPrivateHelpdeskDataDeep(actor, clone)) as T;
}

export function mapOutageListResponseDto<T extends { items: Array<Record<string, unknown>> }>(
	actor: PolicyUser | null | undefined,
	payload: T
): T {
	const mapped = {
		...payload,
		items: payload.items.map((item) => mapOutageRecordDto(actor, item))
	};
	return stripForbiddenKeysDeep(actor, stripPrivateHelpdeskDataDeep(actor, mapped));
}

export function mapOutageSingleResponseDto<T extends { outage: Record<string, unknown> }>(
	actor: PolicyUser | null | undefined,
	payload: T
): T {
	const mapped = {
		...payload,
		outage: mapOutageRecordDto(actor, payload.outage)
	};
	return stripForbiddenKeysDeep(actor, stripPrivateHelpdeskDataDeep(actor, mapped));
}

export function mapEmployeeRecordDto(
	actor: PolicyUser | null | undefined,
	row: Record<string, unknown>
) {
	assertCan(actor, 'employee:read');
	const base = pickFields(row, [
		'id',
		'name',
		'email',
		'role',
		'isActive',
		'employeeCode',
		'jobTitle',
		'departmentId',
		'createdAt',
		'updatedAt',
		'activeCustodyCount'
	]);
	if (row.department && typeof row.department === 'object') {
		base.department = pickFields(row.department as Record<string, unknown>, [
			'id',
			'code',
			'name',
			'isActive'
		]);
	} else if ('department' in row) {
		base.department = null;
	}
	return stripVaultFields(base);
}

export function mapCustodyDocumentSummaryDto(
	actor: PolicyUser | null | undefined,
	doc: Record<string, unknown> | null | undefined
) {
	assertCan(actor, 'custody:read');
	if (!doc || typeof doc !== 'object') return null;
	return stripVaultFields(
		pickFields(doc, ['id', 'eventId', 'documentNo', 'issuedAt', 'issuedById', 'templateVersion'])
	);
}

export function mapCustodyEventDto(
	actor: PolicyUser | null | undefined,
	ev: Record<string, unknown>
) {
	assertCan(actor, 'custody:read');
	const out = pickFields(ev, [
		'id',
		'assignmentId',
		'kind',
		'actorId',
		'occurredAt',
		'locationId',
		'ticketId',
		'condition',
		'note',
		'decisionRef',
		'accessories',
		'evidenceId',
		'damageEvidenceId',
		'evidenceSignedUrl',
		'damageSignedUrl'
	]);
	if (ev.actor && typeof ev.actor === 'object') {
		out.actor = pickFields(ev.actor as Record<string, unknown>, ['id', 'name', 'email', 'role']);
	}
	if (ev.location && typeof ev.location === 'object') {
		out.location = pickFields(ev.location as Record<string, unknown>, ['id', 'name']);
	}
	if ('document' in ev) {
		out.document = mapCustodyDocumentSummaryDto(
			actor,
			ev.document as Record<string, unknown> | null | undefined
		);
	}
	return stripVaultFields(out);
}

export function mapCustodyAssignmentDto(
	actor: PolicyUser | null | undefined,
	row: Record<string, unknown>
) {
	assertCan(actor, 'custody:read');
	const out = pickFields(row, [
		'id',
		'assetId',
		'employeeId',
		'assignedById',
		'assignedAt',
		'state',
		'endedAt',
		'endedById',
		'endReason',
		'version',
		'createdAt',
		'updatedAt'
	]);
	if (row.asset && typeof row.asset === 'object') {
		const rawAsset = row.asset as Record<string, unknown>;
		out.asset = {
			...pickFields(rawAsset, [
				'id',
				'code',
				'name',
				'serialNumber',
				'status',
				'version',
				'categoryId',
				'homeLocationId'
			]),
			...(rawAsset.category && typeof rawAsset.category === 'object'
				? {
						category: pickFields(rawAsset.category as Record<string, unknown>, ['id', 'name'])
					}
				: {}),
			...(rawAsset.homeLocation && typeof rawAsset.homeLocation === 'object'
				? {
						homeLocation: pickFields(rawAsset.homeLocation as Record<string, unknown>, [
							'id',
							'name'
						])
					}
				: {})
		};
	}
	if (row.employee && typeof row.employee === 'object') {
		const rawEmp = row.employee as Record<string, unknown>;
		out.employee = {
			...pickFields(rawEmp, [
				'id',
				'name',
				'email',
				'role',
				'isActive',
				'employeeCode',
				'jobTitle',
				'departmentId'
			]),
			...(rawEmp.department && typeof rawEmp.department === 'object'
				? {
						department: pickFields(rawEmp.department as Record<string, unknown>, [
							'id',
							'code',
							'name',
							'isActive'
						])
					}
				: {})
		};
	}
	if (row.assignedBy && typeof row.assignedBy === 'object') {
		out.assignedBy = pickFields(row.assignedBy as Record<string, unknown>, ['id', 'name', 'email']);
	}
	if (row.endedBy && typeof row.endedBy === 'object') {
		out.endedBy = pickFields(row.endedBy as Record<string, unknown>, ['id', 'name', 'email']);
	}
	if (Array.isArray(row.events)) {
		out.events = row.events.map((ev) => mapCustodyEventDto(actor, ev as Record<string, unknown>));
	}
	if (Array.isArray(row.maintenanceTickets)) {
		out.maintenanceTickets = row.maintenanceTickets.map((t) =>
			pickFields(t as Record<string, unknown>, [
				'id',
				'kind',
				'status',
				'handler',
				'vendorName',
				'problem',
				'outcome',
				'openedAt',
				'completedAt'
			])
		);
	}
	if ('issueDocument' in row) {
		out.issueDocument = mapCustodyDocumentSummaryDto(
			actor,
			row.issueDocument as Record<string, unknown> | null | undefined
		);
	}
	if ('returnDocument' in row) {
		out.returnDocument = mapCustodyDocumentSummaryDto(
			actor,
			row.returnDocument as Record<string, unknown> | null | undefined
		);
	}
	return stripVaultFields(out);
}
