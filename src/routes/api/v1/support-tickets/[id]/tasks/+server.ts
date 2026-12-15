import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { mapTicketTaskResponseDto } from '$lib/server/dto';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { createTicketTask } from '$lib/server/services/supportTicketService';
import { toErrorResponse } from '$lib/shared/errors';
import { createTicketTaskSchema } from '$lib/shared/schemas/helpdesk';

export const POST: RequestHandler = async (event) => {
	try {
		const body = await event.request.json();
		const parsed = createTicketTaskSchema.parse(body);
		const ip = getSafeClientIp(event);
		const result = await createTicketTask(event.locals.user, event.params.id, parsed, ip);
		return json(mapTicketTaskResponseDto(event.locals.user, result), { status: 201 });
	} catch (err) {
		return toErrorResponse(err);
	}
};
