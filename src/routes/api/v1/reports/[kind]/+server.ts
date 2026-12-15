import type { RequestHandler } from './$types';
import { buildExportHttpResponse } from '$lib/server/services/reportService';
import { toErrorResponse } from '$lib/shared/errors';
import { reportKindSchema, reportQuerySchema } from '$lib/shared/schemas/m5b';

export const GET: RequestHandler = async (event) => {
	try {
		const parsedKind = reportKindSchema.parse(event.params.kind);
		const rawQuery = Object.fromEntries(event.url.searchParams.entries());
		const parsedQuery = reportQuerySchema.parse(rawQuery);
		return await buildExportHttpResponse(event.locals.user, parsedKind, parsedQuery);
	} catch (err) {
		return toErrorResponse(err);
	}
};
