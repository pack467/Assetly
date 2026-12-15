import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { listRiskEvidencesForAdmin } from '$lib/server/services/reportService';
import { toErrorResponse } from '$lib/shared/errors';
import { listRiskEvidencesQuerySchema } from '$lib/shared/schemas/m5b';

export const GET: RequestHandler = async (event) => {
	try {
		const rawQuery = Object.fromEntries(event.url.searchParams.entries());
		const parsed = listRiskEvidencesQuerySchema.parse(rawQuery);
		const result = await listRiskEvidencesForAdmin(event.locals.user, parsed);
		return json(result);
	} catch (err) {
		return toErrorResponse(err);
	}
};
