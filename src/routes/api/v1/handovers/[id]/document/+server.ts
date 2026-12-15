import type { RequestHandler } from './$types';
import { generateHandoverBeritaAcaraPdf } from '$lib/server/pdf';
import { toErrorResponse } from '$lib/shared/errors';

export const GET: RequestHandler = async (event) => {
	try {
		const { documentNo, pdfBuffer } = await generateHandoverBeritaAcaraPdf(
			event.locals.user,
			event.params.id
		);
		const forceDownload = event.url.searchParams.get('download') === '1';
		const disposition = forceDownload ? 'attachment' : 'inline';

		return new Response(new Uint8Array(pdfBuffer), {
			status: 200,
			headers: {
				'content-type': 'application/pdf',
				'content-disposition': `${disposition}; filename="${documentNo}.pdf"`,
				'cache-control': 'private, no-store',
				'x-content-type-options': 'nosniff'
			}
		});
	} catch (err) {
		return toErrorResponse(err);
	}
};
