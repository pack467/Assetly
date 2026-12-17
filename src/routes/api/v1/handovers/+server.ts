import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { mapHandoverListResponseDto, mapHandoverSingleResponseDto } from '$lib/server/dto';
import { createHandover, listHandovers } from '$lib/server/services/handoverService';
import { createHandoverSchema, listHandoversQuerySchema } from '$lib/shared/schemas/handoverShift';
import { toErrorResponse } from '$lib/shared/errors';

export const GET: RequestHandler = async (event) => {
	try {
		const url = event.url;
		const parsed = listHandoversQuerySchema.parse({
			page: url.searchParams.get('page') ?? undefined,
			pageSize: url.searchParams.get('pageSize') ?? undefined,
			loanId: url.searchParams.get('loanId') || undefined,
			unconfirmedOnly: url.searchParams.get('unconfirmedOnly') || undefined,
			participantSearch: url.searchParams.get('participantSearch') || undefined
		});

		const result = await listHandovers(event.locals.user, {
			page: parsed.page,
			pageSize: parsed.pageSize,
			loanId: parsed.loanId,
			unconfirmedOnly: parsed.unconfirmedOnly === 'true',
			participantSearch: parsed.participantSearch
		});
		return json(mapHandoverListResponseDto(event.locals.user, result));
	} catch (err) {
		return toErrorResponse(err);
	}
};

export const POST: RequestHandler = async (event) => {
	try {
		const body = await event.request.json();
		const parsed = createHandoverSchema.parse(body);
		const ip = getSafeClientIp(event);
		const result = await createHandover(event.locals.user, parsed, ip);
		return json(mapHandoverSingleResponseDto(event.locals.user, result), { status: 201 });
	} catch (err) {
		return toErrorResponse(err);
	}
};
