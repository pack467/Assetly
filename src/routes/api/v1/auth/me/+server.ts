import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { AppError, toErrorResponse } from '$lib/shared/errors';

export const GET: RequestHandler = async (event) => {
	try {
		if (!event.locals.user) {
			throw new AppError('UNAUTHENTICATED', 'Sesi login tidak ditemukan.');
		}
		const { id, name, email, role, isActive } = event.locals.user;
		return json({
			user: { id, name, email, role, isActive },
			sessionId: event.locals.sessionId
		});
	} catch (err) {
		return toErrorResponse(err);
	}
};
