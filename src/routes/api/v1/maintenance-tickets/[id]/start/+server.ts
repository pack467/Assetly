import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { mapMaintenanceTicketSingleResponseDto } from '$lib/server/dto';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { startMaintenanceTicket } from '$lib/server/services/maintenanceService';
import { toErrorResponse } from '$lib/shared/errors';
import { startMaintenanceTicketSchema } from '$lib/shared/schemas/maintenance';

export const POST: RequestHandler = async (event) => {
	try {
		const body = await event.request.json();
		const parsed = startMaintenanceTicketSchema.parse(body);
		const ip = getSafeClientIp(event);
		const result = await startMaintenanceTicket(event.locals.user, event.params.id, parsed, ip);
		return json(mapMaintenanceTicketSingleResponseDto(event.locals.user, result));
	} catch (err) {
		return toErrorResponse(err);
	}
};
