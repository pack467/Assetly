import { json } from '@sveltejs/kit';
import { z } from 'zod';
import type { RequestHandler } from './$types';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { issueOrRotateLocationQuickQr } from '$lib/server/services/locationService';
import { toErrorResponse } from '$lib/shared/errors';

const locationQuickQrBodySchema = z
	.object({
		rotate: z.boolean().optional()
	})
	.optional();

export const POST: RequestHandler = async (event) => {
	try {
		let rotate: boolean | undefined;
		const contentType = (event.request.headers.get('content-type') || '').toLowerCase();
		if (contentType.includes('application/json')) {
			const raw = await event.request.text();
			if (raw.trim().length > 0) {
				const parsed = locationQuickQrBodySchema.parse(JSON.parse(raw));
				rotate = parsed?.rotate;
			}
		}

		const ip = getSafeClientIp(event);
		const result = await issueOrRotateLocationQuickQr(event.locals.user, event.params.id, {
			baseOrigin: event.url.origin,
			rotate,
			ip
		});
		return json(result);
	} catch (err) {
		return toErrorResponse(err);
	}
};
