import { json, type RequestHandler } from '@sveltejs/kit';
import { accessVault } from '$lib/server/services/vaultService';
import { getSafeClientIp } from './clientIp';
import { toErrorResponse } from '$lib/shared/errors';

export function vaultHandler(operation: Parameters<typeof accessVault>[1]): RequestHandler {
	return async (event) => {
		let response: Response;
		try {
			const result = await accessVault(
				{
					actor: event.locals.user,
					sessionId: event.locals.sessionId,
					assetId: event.params.id ?? '',
					kind: event.params.kind,
					ip: getSafeClientIp(event),
					url: event.url,
					request: event.request
				},
				operation
			);
			response = json(result);
		} catch (error) {
			response = toErrorResponse(error);
		}
		response.headers.set('Cache-Control', 'private, no-store');
		return response;
	};
}
