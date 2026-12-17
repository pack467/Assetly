import { Prisma } from '@prisma/client';
export const vaultKeys = new Set<string>([
	'secrets',
	'assetSecret',
	'assetSecrets',
	'updatedAssetSecrets',
	'ciphertext',
	'iv',
	'authTag',
	'keyVersion',
	'secretValue',
	'secretMetadata',
	'vault',
	'vaultMetadata',
	'hasSecrets',
	'secretKinds',
	'revision',
	'totpCode',
	'ASSET_VAULT_MASTER_KEY'
]);

export const stage2cPrivateErrorKeys = new Set<string>([
	'employeeCode',
	'jobTitle',
	'assetAssignments',
	'assignmentsHeld',
	'assignmentsIssued',
	'assignmentsEnded',
	'custodyEvents',
	'custodyEvent',
	'custodyDocuments',
	'custodyDocument',
	'custodySnapshot',
	'contentSha256',
	'purgePendingAt',
	'operations2c',
	'operation2c',
	'accountAccesses',
	'accountAccess',
	'employeeAccountAccess',
	'accountsGranted',
	'accountsRevoked',
	'systemName',
	'grantedById',
	'grantedAt',
	'revokedById',
	'clearanceId',
	'clearance',
	'clearances',
	'clearancesOpened',
	'clearancesClosed',
	'clearanceDocuments',
	'cancelReason',
	'toDepartmentId',
	'fromDepartmentId',
	'incomingClearances',
	'outgoingClearances',
	'clearanceSnapshot',
	'itClearance',
	'employeeAccountAccesses',
	'accountIdentifier',
	'accessScope',
	'revocationRef',
	'itClearances',
	'clearanceDocument',
	'licenseContractId',
	'licenseSeatId',
	'licenseSeatAssignmentId',
	'contractName',
	'contractCode',
	'licenseSummary',
	'productKey',
	'licenseKey',
	'activationCode',
	'privateKey',
	'licenseContract',
	'licenseSeat',
	'licenseSeatAssignment',
	'activeLicenseSeats',
	'assignedLicenseSeats',
	'releasedLicenseSeats',
	'contract',
	'contractId',
	'seatLimit',
	'renewalVersion',
	'referenceNo',
	'releaseReason',
	'startsOn',
	'expiresOn',
	'releasedById',
	'licenseContracts',
	'licenseSeats',
	'licenseSeatAssignments'
]);

export function stripErrorDetailsFields<T>(value: T): T {
	if (
		value === null ||
		typeof value !== 'object' ||
		value instanceof Date ||
		Prisma.Decimal.isDecimal(value)
	)
		return value;
	if (Array.isArray(value)) return value.map(stripErrorDetailsFields) as T;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([k]) => !vaultKeys.has(k) && !stage2cPrivateErrorKeys.has(k))
			.map(([k, v]) => [k, stripErrorDetailsFields(v)])
	) as T;
}

export function stripVaultFields<T>(value: T): T {
	if (
		value === null ||
		typeof value !== 'object' ||
		value instanceof Date ||
		Prisma.Decimal.isDecimal(value)
	)
		return value;
	if (Array.isArray(value)) return value.map(stripVaultFields) as T;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([k]) => !vaultKeys.has(k))
			.map(([k, v]) => [k, stripVaultFields(v)])
	) as T;
}
