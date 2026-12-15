import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { mapActiveOutageBannersResponseDto } from '$lib/server/dto';
import { listActiveOutageBanners } from '$lib/server/services/outageService';
import { toErrorResponse } from '$lib/shared/errors';

export const GET: RequestHandler = async () => {
	try {
		const raw = await listActiveOutageBanners();
		return json(mapActiveOutageBannersResponseDto(raw as never));
	} catch (err) {
		return toErrorResponse(err);
	}
};
