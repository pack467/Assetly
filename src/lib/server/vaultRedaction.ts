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
