export const kinds = ['BITLOCKER_RECOVERY_KEY', 'BIOS_UEFI_PASSWORD', 'LOCAL_ADMIN'] as const;
export const reasons = [
	'DEVICE_SETUP',
	'ACCOUNT_RECOVERY',
	'MAINTENANCE',
	'SECURITY_INCIDENT',
	'CREDENTIAL_CHANGE'
] as const;
export type VaultKind = (typeof kinds)[number];
export type VaultValue = string | { username: string; password: string };
