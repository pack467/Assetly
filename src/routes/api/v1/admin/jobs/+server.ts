import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { listScheduledJobRuns, triggerScheduledJobByAdmin } from '$lib/server/jobs';
import { toErrorResponse } from '$lib/shared/errors';
import { listScheduledJobsQuerySchema, triggerScheduledJobSchema } from '$lib/shared/schemas/m5b';

export const GET: RequestHandler = async (event) => {
	try {
		const rawQuery = Object.fromEntries(event.url.searchParams.entries());
		const parsed = listScheduledJobsQuerySchema.parse(rawQuery);
		const result = await listScheduledJobRuns(event.locals.user, parsed);
		return json(result);
	} catch (err) {
		return toErrorResponse(err);
	}
};

export const POST: RequestHandler = async (event) => {
	try {
		const rawText = await event.request.text();
		const rawBody = rawText.trim().length > 0 ? JSON.parse(rawText) : {};
		const parsed = triggerScheduledJobSchema.parse(rawBody ?? {});
		const ip = getSafeClientIp(event);
		const result = await triggerScheduledJobByAdmin(event.locals.user, parsed, ip);
		return json(result);
	} catch (err) {
		return toErrorResponse(err);
	}
};
