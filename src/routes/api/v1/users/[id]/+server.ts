import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { clearAuthCookies } from '$lib/server/auth/tokens';
import { updateUser } from '$lib/server/services/userService';
import { updateUserSchema } from '$lib/shared/schemas/master';
import { toErrorResponse } from '$lib/shared/errors';

export const PATCH: RequestHandler = async (event) => {
	try {
		const body = await event.request.json();
		const parsed = updateUserSchema.parse(body);
		const ip = event.getClientAddress?.() ?? undefined;
		const result = await updateUser(event.locals.user, event.params.id, parsed, ip);
		if (result.reauthRequired) {
			clearAuthCookies(event.cookies);
		}
		return json(result);
	} catch (err) {
		return toErrorResponse(err);
	}
};
