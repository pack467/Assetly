import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { mapLoanListResponseDto, mapLoanSingleResponseDto } from '$lib/server/dto';
import { createLoan, listLoans } from '$lib/server/services/loanService';
import { createLoanSchema, listLoansQuerySchema } from '$lib/shared/schemas/loan';
import { toErrorResponse } from '$lib/shared/errors';

export const GET: RequestHandler = async (event) => {
	try {
		const url = event.url;
		const parsed = listLoansQuerySchema.parse({
			page: url.searchParams.get('page') ?? undefined,
			pageSize: url.searchParams.get('pageSize') ?? undefined,
			status: url.searchParams.get('status') || undefined,
			overdueOnly: url.searchParams.get('overdueOnly') || undefined,
			borrowerId: url.searchParams.get('borrowerId') || undefined
		});

		const result = await listLoans(event.locals.user, {
			page: parsed.page,
			pageSize: parsed.pageSize,
			status: parsed.status,
			overdueOnly: parsed.overdueOnly === 'true',
			borrowerId: parsed.borrowerId
		});
		return json(mapLoanListResponseDto(event.locals.user, result));
	} catch (err) {
		return toErrorResponse(err);
	}
};

export const POST: RequestHandler = async (event) => {
	try {
		const body = await event.request.json();
		const parsed = createLoanSchema.parse(body);
		const ip = getSafeClientIp(event);
		const result = await createLoan(event.locals.user, parsed, ip);
		return json(mapLoanSingleResponseDto(event.locals.user, result), {
			status: result.idempotentReplay ? 200 : 201
		});
	} catch (err) {
		return toErrorResponse(err);
	}
};
