import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getAssetAssignmentDetail } from '$lib/server/services/custodyService';
import { toErrorResponse } from '$lib/shared/errors';

export const GET: RequestHandler = async (event) => {
	try {
		const result = await getAssetAssignmentDetail(event.locals.user, event.params.id);
		return json(result, {
			headers: { 'cache-control': 'private, no-store' }
		});
	} catch (err) {
		return toErrorResponse(err);
	}
};
