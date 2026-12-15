import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { triggerTestNotification } from '$lib/server/notify';
import { toErrorResponse } from '$lib/shared/errors';
import { sendTestNotificationSchema } from '$lib/shared/schemas/m5b';

export const POST: RequestHandler = async (event) => {
	try {
		const body = await event.request.json();
		const parsed = sendTestNotificationSchema.parse(body);
		const ip = getSafeClientIp(event);
		const result = await triggerTestNotification(event.locals.user, parsed, ip);
		return json(result, { status: 201 });
	} catch (err) {
		return toErrorResponse(err);
	}
};
