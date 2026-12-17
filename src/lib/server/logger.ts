import pino from 'pino';

export const logger = pino({
	level: process.env.LOG_LEVEL || 'info',
	redact: {
		paths: [
			'totpCode',
			...[
				'accountIdentifier',
				'systemName',
				'accessScope',
				'revocationRef',
				'otp',
				'pin',
				'totp',
				'fingerprintTemplate',
				'recoveryCode',
				'productKey',
				'licenseKey',
				'activationCode',
				'privateKey',
				'token',
				'secret',
				'referenceNo',
				'releaseReason'
			].flatMap((key) => [key, '*.' + key]),
			'secretValue',
			'ASSET_VAULT_MASTER_KEY',
			'ciphertext',
			'authTag',
			'iv',
			'req.body',
			'body',
			'*.secretValue',
			'*.totpCode',
			'*.password',
			'password',
			'passwordHash',
			'accessToken',
			'refreshToken',
			'refreshTokenHash',
			'mfaSecret',
			'req.headers.authorization',
			'req.headers.cookie'
		],
		censor: '[REDACTED]'
	}
});
