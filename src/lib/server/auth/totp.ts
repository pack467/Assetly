import * as OTPAuth from 'otpauth';

const ISSUER = 'ITAM';

export function generateTotpSecret(email: string): { secret: string; uri: string } {
	const secret = new OTPAuth.Secret({ size: 20 });
	const totp = new OTPAuth.TOTP({
		issuer: ISSUER,
		label: email,
		algorithm: 'SHA1',
		digits: 6,
		period: 30,
		secret
	});
	return {
		secret: secret.base32,
		uri: totp.toString()
	};
}

const TOTP_PERIOD_SEC = 30;

export function verifyTotpCodeWithStep(
	secretBase32: string,
	token: string,
	nowMs = Date.now()
): { valid: boolean; matchedStep: number | null } {
	try {
		const totp = new OTPAuth.TOTP({
			issuer: ISSUER,
			algorithm: 'SHA1',
			digits: 6,
			period: TOTP_PERIOD_SEC,
			secret: OTPAuth.Secret.fromBase32(secretBase32)
		});
		const delta = totp.validate({ token: token.trim(), window: 1, timestamp: nowMs });
		if (delta === null) {
			return { valid: false, matchedStep: null };
		}
		const currentStep = Math.floor(nowMs / 1000 / TOTP_PERIOD_SEC);
		return {
			valid: true,
			matchedStep: currentStep + delta
		};
	} catch {
		return { valid: false, matchedStep: null };
	}
}

export function verifyTotpCode(secretBase32: string, token: string, nowMs = Date.now()): boolean {
	return verifyTotpCodeWithStep(secretBase32, token, nowMs).valid;
}
