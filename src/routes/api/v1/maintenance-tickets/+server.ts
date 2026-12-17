import { can } from '$lib/server/policy';
import { deviceSeats } from '$lib/server/services/licenseService';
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
		const dto = mapMaintenanceTicketListResponseDto(event.locals.user, result);
		if (!can(event.locals.user, 'license:read')) return json(dto);
		const seats = await deviceSeats(
			event.locals.user,
			result.items.map((t) => t.assetId)
		);
		return json(
			{
				...dto,
				items: dto.items.map((t) => ({
					...t,
					activeLicenseSeats: seats.filter((s) => s.assetId === t.assetId).map((s) => s.contract)
				}))
			},
			{ headers: { 'cache-control': 'private, no-store' } }
		);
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
