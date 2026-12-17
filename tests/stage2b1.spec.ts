import { describe, it, expect } from 'vitest';
import {
	mapAssetListResponseDto,
	mapAssetDetailResponseDto,
	mapAssetScanResponseDto,
	mapSyncBatchResponseDto,
	mapSyncListResponseDto,
	mapPublicOutageBannerDto
} from '../src/lib/server/dto';
import { sha256Hex } from '../src/lib/shared/sha256';
import { can } from '../src/lib/server/policy';

describe('2B-1 kontrak sebelum perluasan Asset', () => {
	for (const role of ['ADMIN', 'OFFICER', 'BORROWER'] as const) {
		it(role + ' mempertahankan scan, daftar, detail dan sync', () => {
			const actor = { id: 'me', role };
			const raw = {
				id: 'asset',
				code: 'AST',
				status: 'AVAILABLE',
				qrToken: 'token',
				homeLocation: { id: 'l', name: 'IT' },
				activeLoanItem: { borrowerId: 'other' },
				loanItems: []
			};
			const expected = {
				id: 'asset',
				code: 'AST',
				status: 'AVAILABLE',
				qrTokenHash: sha256Hex('token'),
				homeLocation: raw.homeLocation,
				activeLoanItem: role === 'BORROWER' ? null : raw.activeLoanItem,
				...(role === 'ADMIN' ? { qrToken: 'token', loanItems: [] } : {})
			};
			expect(mapAssetListResponseDto(actor, { items: [raw] })).toEqual({ items: [expected] });
			expect(mapAssetDetailResponseDto(actor, { asset: raw })).toEqual({ asset: expected });
			expect(
				mapAssetScanResponseDto(actor, {
					asset: raw,
					allowedActions: ['BORROW'],
					activeLoanItem: raw.activeLoanItem
				})
			).toEqual({
				asset: expected,
				allowedActions: ['BORROW'],
				activeLoanItem: expected.activeLoanItem
			});
			const result = { clientOpId: 'op', status: 'ACCEPTED', result: { loanId: 'loan' } };
			expect(mapSyncBatchResponseDto(actor, { results: [result] })).toEqual({ results: [result] });
			expect(mapSyncListResponseDto(actor, { items: [result] })).toEqual({ items: [result] });
		});
	}
	it('publik hanya menerima banner aman', () => {
		expect(can(null, 'asset:read')).toBe(false);
		const banner = {
			id: 'b',
			title: 'T',
			message: 'M',
			serviceName: 'IT',
			vendorName: null,
			severity: 'MAJOR_OUTAGE',
			status: 'ACTIVE',
			startedAt: '2026-01-01',
			estimatedUpAt: null
		};
		expect(
			mapPublicOutageBannerDto({ ...banner, asset: { id: 'a' }, rootCauseNote: 'private' })
		).toEqual(banner);
	});
});
