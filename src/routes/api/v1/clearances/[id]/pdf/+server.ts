import type { RequestHandler } from './$types';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { downloadClearancePdf } from '$lib/server/services/clearanceService';
import { toErrorResponse } from '$lib/shared/errors';

export const GET: RequestHandler = async (event) => {
	try {
		const ip = getSafeClientIp(event);
		const { documentNo, pdfBuffer } = await downloadClearancePdf(
			event.locals.user,
			event.params.id,
			event.locals.sessionId,
			ip
		);
		return new Response(new Uint8Array(pdfBuffer), {
			status: 200,
			headers: {
				'content-type': 'application/pdf',
				'content-disposition': `inline; filename="${documentNo}.pdf"`,
				'cache-control': 'private, no-store',
				'x-content-type-options': 'nosniff'
			}
		});
	} catch (err) {
		return toErrorResponse(err);
	}
};
