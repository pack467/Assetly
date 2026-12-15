import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { mapSupportTicketSingleResponseDto } from '$lib/server/dto';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import {
	getSupportTicketDetail,
	updateSupportTicket
} from '$lib/server/services/supportTicketService';
import { toErrorResponse } from '$lib/shared/errors';
import { updateSupportTicketSchema } from '$lib/shared/schemas/helpdesk';

export const GET: RequestHandler = async (event) => {
	try {
		const result = await getSupportTicketDetail(event.locals.user, event.params.id);
		return json(mapSupportTicketSingleResponseDto(event.locals.user, result));
	} catch (err) {
		return toErrorResponse(err);
	}
};

export const PATCH: RequestHandler = async (event) => {
	try {
		const body = await event.request.json();
		const parsed = updateSupportTicketSchema.parse(body);
		const ip = getSafeClientIp(event);
		const result = await updateSupportTicket(event.locals.user, event.params.id, parsed, ip);
		return json(mapSupportTicketSingleResponseDto(event.locals.user, result));
	} catch (err) {
		return toErrorResponse(err);
	}
};
