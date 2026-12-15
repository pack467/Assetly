import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import {
	createTicketCategory,
	listTicketCategories
} from '$lib/server/services/supportTicketService';
import { toErrorResponse } from '$lib/shared/errors';
import {
	createTicketCategorySchema,
	listTicketCategoriesQuerySchema
} from '$lib/shared/schemas/helpdesk';

export const GET: RequestHandler = async (event) => {
	try {
		const rawQuery = Object.fromEntries(event.url.searchParams.entries());
		const parsed = listTicketCategoriesQuerySchema.parse(rawQuery);
		const result = await listTicketCategories(event.locals.user, parsed);
		return json(result);
	} catch (err) {
		return toErrorResponse(err);
	}
};

export const POST: RequestHandler = async (event) => {
	try {
		const body = await event.request.json();
		const parsed = createTicketCategorySchema.parse(body);
		const ip = getSafeClientIp(event);
		const result = await createTicketCategory(event.locals.user, parsed, ip);
		return json(result, { status: 201 });
	} catch (err) {
		return toErrorResponse(err);
	}
};
