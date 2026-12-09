import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { mapShiftSingleResponseDto } from '$lib/server/dto';
import { openShift } from '$lib/server/services/shiftService';
import { openShiftSchema } from '$lib/shared/schemas/handoverShift';
import { toErrorResponse } from '$lib/shared/errors';

export const POST: RequestHandler = async (event) => {
	try {
		let body: Record<string, unknown> = {};
		try {
			body = await event.request.json();
		} catch {
			// body opsional
		}
		const parsed = openShiftSchema.parse(body);
		const ip = getSafeClientIp(event);
		const result = await openShift(event.locals.user, parsed, ip);
		return json(mapShiftSingleResponseDto(event.locals.user, result), { status: 201 });
	} catch (err) {
		return toErrorResponse(err);
	}
};
