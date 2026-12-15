import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { mapOutageListResponseDto, mapOutageSingleResponseDto } from '$lib/server/dto';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { createOutage, listOutages } from '$lib/server/services/outageService';
import { toErrorResponse } from '$lib/shared/errors';
import { createOutageSchema, listOutagesQuerySchema } from '$lib/shared/schemas/helpdesk';

export const GET: RequestHandler = async (event) => {
	try {
		const rawQuery = Object.fromEntries(event.url.searchParams.entries());
		const parsed = listOutagesQuerySchema.parse(rawQuery);
		const result = await listOutages(event.locals.user, parsed);
		return json(mapOutageListResponseDto(event.locals.user, result as never));
	} catch (err) {
		return toErrorResponse(err);
	}
};

export const POST: RequestHandler = async (event) => {
	try {
		const body = await event.request.json();
		const parsed = createOutageSchema.parse(body);
		const ip = getSafeClientIp(event);
		const result = await createOutage(event.locals.user, parsed, ip);
		return json(mapOutageSingleResponseDto(event.locals.user, result as never), { status: 201 });
	} catch (err) {
		return toErrorResponse(err);
	}
};
