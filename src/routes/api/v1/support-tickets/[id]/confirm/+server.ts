import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { mapSupportTicketSingleResponseDto } from '$lib/server/dto';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { confirmSupportTicket } from '$lib/server/services/supportTicketService';
import { toErrorResponse } from '$lib/shared/errors';
import { confirmSupportTicketSchema } from '$lib/shared/schemas/helpdesk';

export const POST: RequestHandler = async (event) => {
	try {
		const body = await event.request.json();
		const parsed = confirmSupportTicketSchema.parse(body);
		const ip = getSafeClientIp(event);
		const result = await confirmSupportTicket(event.locals.user, event.params.id, parsed, ip);
		return json(mapSupportTicketSingleResponseDto(event.locals.user, result));
	} catch (err) {
		return toErrorResponse(err);
	}
};
