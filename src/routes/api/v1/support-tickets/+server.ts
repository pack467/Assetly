import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import {
	mapSupportTicketListResponseDto,
	mapSupportTicketSingleResponseDto
} from '$lib/server/dto';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { createSupportTicket, listSupportTickets } from '$lib/server/services/supportTicketService';
import { toErrorResponse } from '$lib/shared/errors';
import {
	createSupportTicketSchema,
	listSupportTicketsQuerySchema
} from '$lib/shared/schemas/helpdesk';

export const GET: RequestHandler = async (event) => {
	try {
		const rawQuery = Object.fromEntries(event.url.searchParams.entries());
		const parsed = listSupportTicketsQuerySchema.parse(rawQuery);
		const result = await listSupportTickets(event.locals.user, parsed);
		return json(mapSupportTicketListResponseDto(event.locals.user, result));
	} catch (err) {
		return toErrorResponse(err);
	}
};

export const POST: RequestHandler = async (event) => {
	try {
		const body = await event.request.json();
		const parsed = createSupportTicketSchema.parse(body);
		const ip = getSafeClientIp(event);
		const result = await createSupportTicket(event.locals.user, parsed, ip);
		return json(mapSupportTicketSingleResponseDto(event.locals.user, result), {
			status: result.idempotentReplay ? 200 : 201
		});
	} catch (err) {
		return toErrorResponse(err);
	}
};
