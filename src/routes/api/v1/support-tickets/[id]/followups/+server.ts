import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { mapTicketFollowupResponseDto } from '$lib/server/dto';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { createTicketFollowup } from '$lib/server/services/supportTicketService';
import { toErrorResponse } from '$lib/shared/errors';
import { createTicketFollowupSchema } from '$lib/shared/schemas/helpdesk';

export const POST: RequestHandler = async (event) => {
	try {
		const body = await event.request.json();
		const parsed = createTicketFollowupSchema.parse(body);
		const ip = getSafeClientIp(event);
		const result = await createTicketFollowup(event.locals.user, event.params.id, parsed, ip);
		return json(mapTicketFollowupResponseDto(event.locals.user, result), { status: 201 });
	} catch (err) {
		return toErrorResponse(err);
	}
};
