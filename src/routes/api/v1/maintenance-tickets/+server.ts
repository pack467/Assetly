import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import {
	mapMaintenanceTicketListResponseDto,
	mapMaintenanceTicketSingleResponseDto
} from '$lib/server/dto';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import {
	createMaintenanceTicket,
	listMaintenanceTickets
} from '$lib/server/services/maintenanceService';
import { toErrorResponse } from '$lib/shared/errors';
import {
	createMaintenanceTicketSchema,
	listMaintenanceTicketsQuerySchema
} from '$lib/shared/schemas/maintenance';

export const GET: RequestHandler = async (event) => {
	try {
		const rawQuery = Object.fromEntries(event.url.searchParams.entries());
		const parsed = listMaintenanceTicketsQuerySchema.parse(rawQuery);
		const result = await listMaintenanceTickets(event.locals.user, parsed);
		return json(mapMaintenanceTicketListResponseDto(event.locals.user, result));
	} catch (err) {
		return toErrorResponse(err);
	}
};

export const POST: RequestHandler = async (event) => {
	try {
		const body = await event.request.json();
		const parsed = createMaintenanceTicketSchema.parse(body);
		const ip = getSafeClientIp(event);
		const result = await createMaintenanceTicket(event.locals.user, parsed, ip);
		return json(mapMaintenanceTicketSingleResponseDto(event.locals.user, result), { status: 201 });
	} catch (err) {
		return toErrorResponse(err);
	}
};
