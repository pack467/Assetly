import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { assertCan } from '$lib/server/policy';
import { getContract, patchContract } from '$lib/server/services/licenseService';
import { toErrorResponse, AppError } from '$lib/shared/errors';
import { getSafeClientIp } from '$lib/server/http/clientIp';
export const GET: RequestHandler = async (event) => {
	try {
		const actor = event.locals.user;
		assertCan(actor, 'license:read');

		const result = await getContract(actor, event.params.id);
		return json(result, { headers: { 'cache-control': 'private, no-store' } });
	} catch (e) {
		return toErrorResponse(e);
	}
};
export const PATCH: RequestHandler = async (event) => {
	try {
		const actor = event.locals.user;
		assertCan(actor, 'license:manage');
		const body = await event.request.json().catch(() => {
			throw new AppError('VALIDATION_ERROR', 'JSON tidak valid.');
		});
		const result = await patchContract(actor, event.params.id, body, getSafeClientIp(event));
		return json(result, { headers: { 'cache-control': 'private, no-store' } });
	} catch (e) {
		return toErrorResponse(e);
	}
};
