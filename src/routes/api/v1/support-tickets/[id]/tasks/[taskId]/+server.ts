import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { mapTicketTaskResponseDto } from '$lib/server/dto';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { updateTicketTask } from '$lib/server/services/supportTicketService';
import { toErrorResponse } from '$lib/shared/errors';
import { updateTicketTaskSchema } from '$lib/shared/schemas/helpdesk';

export const PATCH: RequestHandler = async (event) => {
	try {
		const body = await event.request.json();
		const parsed = updateTicketTaskSchema.parse(body);
		const ip = getSafeClientIp(event);
		const result = await updateTicketTask(
			event.locals.user,
			event.params.id,
			event.params.taskId,
			parsed,
			ip
		);
		return json(mapTicketTaskResponseDto(event.locals.user, result));
	} catch (err) {
		return toErrorResponse(err);
	}
};
