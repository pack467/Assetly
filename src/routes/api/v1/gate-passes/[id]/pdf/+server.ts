import type { RequestHandler } from './$types';

import { getSafeClientIp } from '$lib/server/http/clientIp';
import { downloadGatePass } from '$lib/server/services/rmaService';
import { toErrorResponse } from '$lib/shared/errors';
export const GET: RequestHandler = async (event) => {
	try {
		const result = await downloadGatePass(
			event.locals.user,
			event.params.id,
			getSafeClientIp(event)
		);
		return new Response(new Uint8Array(result.pdf), {
			headers: {
				'Content-Type': 'application/pdf',
				'Cache-Control': 'private, no-store',
				'Content-Disposition': 'inline; filename="' + result.documentNo + '.pdf"'
			}
		});
	} catch (err) {
		return toErrorResponse(err);
	}
};
