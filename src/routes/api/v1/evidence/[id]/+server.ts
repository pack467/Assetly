import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { mapEvidenceResponseDto } from '$lib/server/dto';
import { getEvidenceDetail } from '$lib/server/services/evidenceService';
import { toErrorResponse } from '$lib/shared/errors';

export const GET: RequestHandler = async (event) => {
	try {
		const result = await getEvidenceDetail(event.locals.user, event.params.id);
		return json(mapEvidenceResponseDto(event.locals.user, result), {
			headers: { 'cache-control': 'private, no-store' }
		});
	} catch (err) {
		return toErrorResponse(err);
	}
};
