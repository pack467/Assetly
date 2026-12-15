import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { updateTicketCategory } from '$lib/server/services/supportTicketService';
import { toErrorResponse } from '$lib/shared/errors';
import { updateTicketCategorySchema } from '$lib/shared/schemas/helpdesk';

export const PATCH: RequestHandler = async (event) => {
	try {
		const body = await event.request.json();
		const parsed = updateTicketCategorySchema.parse(body);
		const ip = getSafeClientIp(event);
		const result = await updateTicketCategory(event.locals.user, event.params.id, parsed, ip);
		return json(result);
	} catch (err) {
		return toErrorResponse(err);
	}
};
