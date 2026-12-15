import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { mapMaintenanceTicketSingleResponseDto } from '$lib/server/dto';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { completeMaintenanceTicket } from '$lib/server/services/maintenanceService';
import { toErrorResponse } from '$lib/shared/errors';
import { completeMaintenanceTicketSchema } from '$lib/shared/schemas/maintenance';

export const POST: RequestHandler = async (event) => {
	try {
		const body = await event.request.json();
		const parsed = completeMaintenanceTicketSchema.parse(body);
		const ip = getSafeClientIp(event);
		const result = await completeMaintenanceTicket(event.locals.user, event.params.id, parsed, ip);
		return json(mapMaintenanceTicketSingleResponseDto(event.locals.user, result));
	} catch (err) {
		return toErrorResponse(err);
	}
};
