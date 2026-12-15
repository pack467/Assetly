import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { mapOutageSingleResponseDto } from '$lib/server/dto';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { updateOutage } from '$lib/server/services/outageService';
import { toErrorResponse } from '$lib/shared/errors';
import { updateOutageSchema } from '$lib/shared/schemas/helpdesk';

export const PATCH: RequestHandler = async (event) => {
	try {
		const body = await event.request.json();
		const parsed = updateOutageSchema.parse(body);
		const ip = getSafeClientIp(event);
		const result = await updateOutage(event.locals.user, event.params.id, parsed, ip);
		return json(mapOutageSingleResponseDto(event.locals.user, result as never));
	} catch (err) {
		return toErrorResponse(err);
	}
};
