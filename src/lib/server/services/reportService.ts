import { ordinaryAssetSelect } from '$lib/server/dto';
import ExcelJS from 'exceljs';
import type { Prisma } from '@prisma/client';
import type { z } from 'zod';
import { prisma } from '$lib/server/db';
import { renderTabularReportPdfBuffer } from '$lib/server/pdf';
import { assertCan, type PolicyUser } from '$lib/server/policy';
import { createEvidenceSignedUrl } from '$lib/server/storage';
import {
	AssetStatusLabels,
	LoanStatusLabels,
	MaintenanceKindLabels,
	MaintenanceOutcomeLabels,
	MaintenanceStatusLabels,
	RiskLevelLabels
} from '$lib/shared/enums';
import { AppError } from '$lib/shared/errors';
import type {
	listRiskEvidencesQuerySchema,
	reportKindSchema,
	reportQuerySchema
} from '$lib/shared/schemas/m5b';

function parseDateBoundary(raw: string | undefined, endOfDayIfDateOnly: boolean): Date | undefined {
	if (!raw) return undefined;
	const trimmed = raw.trim();
	if (!trimmed) return undefined;

	if (endOfDayIfDateOnly && /^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
		const d = new Date(`${trimmed}T23:59:59.999Z`);
		return Number.isNaN(d.getTime()) ? undefined : d;
	}
	const d = new Date(trimmed);
	return Number.isNaN(d.getTime()) ? undefined : d;
}

function formatWib(d: Date | null | undefined): string {
	if (!d) return '-';
	return (
		new Intl.DateTimeFormat('id-ID', {
			timeZone: 'Asia/Jakarta',
			dateStyle: 'short',
			timeStyle: 'short'
		}).format(d) + ' WIB'
	);
}

function sanitizeSpreadsheetCell(raw: string): string {
	const text = raw ?? '';
	if (/^[=+\-@]/.test(text) && !/^-[0-9]+(\.[0-9]+)?$/.test(text)) {
		return `'${text}`;
	}
	return text;
}

function encodeCsvBuffer(columns: string[], rows: string[][]): Buffer {
	const escapeCsvCell = (cell: string): string => {
		const safe = sanitizeSpreadsheetCell(cell);
		if (/[",\r\n]/.test(safe)) {
			return `"${safe.replace(/"/g, '""')}"`;
		}
		return safe;
	};

	const lines = [
		columns.map(escapeCsvCell).join(','),
		...rows.map((r) => r.map(escapeCsvCell).join(','))
	];
	// Sertakan UTF-8 BOM agar Microsoft Excel menampilkan tabel bahasa Indonesia secara rapi
	return Buffer.from(`\uFEFF${lines.join('\r\n')}\r\n`, 'utf8');
}

async function encodeXlsxBuffer(params: {
	sheetName: string;
	title: string;
	subtitle: string;
	columns: string[];
	rows: string[][];
}): Promise<Buffer> {
	const workbook = new ExcelJS.Workbook();
	workbook.creator = 'ITAM';
	workbook.created = new Date();

	const sheet = workbook.addWorksheet(params.sheetName.slice(0, 31));

	const titleRow = sheet.addRow([params.title]);
	titleRow.font = { bold: true, size: 13 };
	const subRow = sheet.addRow([params.subtitle]);
	subRow.font = { italic: true, size: 10 };
	sheet.addRow([]);

	const headerRow = sheet.addRow(params.columns);
	headerRow.font = { bold: true };
	headerRow.eachCell((cell) => {
		cell.fill = {
			type: 'pattern',
			pattern: 'solid',
			fgColor: { argb: 'FFE2E8F0' }
		};
	});

	for (const row of params.rows) {
		sheet.addRow(row.map(sanitizeSpreadsheetCell));
	}

	params.columns.forEach((col, idx) => {
		const maxRowLen = params.rows.reduce(
			(acc, r) => Math.max(acc, (r[idx] ?? '').length),
			col.length
		);
		sheet.getColumn(idx + 1).width = Math.min(48, Math.max(14, maxRowLen + 3));
	});

	const arrayBuf = await workbook.xlsx.writeBuffer();
	return Buffer.isBuffer(arrayBuf) ? arrayBuf : Buffer.from(arrayBuf);
}

export async function listRiskEvidencesForAdmin(
	actor: PolicyUser | null | undefined,
	params: z.infer<typeof listRiskEvidencesQuerySchema>
) {
	assertCan(actor, 'risk:read');

	const page = Math.max(1, params.page ?? 1);
	const pageSize = Math.min(100, Math.max(1, params.pageSize ?? 30));
	const skip = (page - 1) * pageSize;

	const fromDate = parseDateBoundary(params.from, false);
	const toDate = parseDateBoundary(params.to, true);

	const where: Prisma.EvidenceWhereInput = {
		...(params.riskLevel ? { riskLevel: params.riskLevel } : {}),
		...(params.purpose ? { purpose: params.purpose } : {}),
		...(params.userId ? { userId: params.userId } : {}),
		...(params.locationId ? { locationId: params.locationId } : {}),
		...(params.onlyWithCoords === 'true'
			? {
					gpsAvailable: true,
					latitude: { not: null },
					longitude: { not: null }
				}
			: {}),
		...(fromDate || toDate
			? {
					receivedAtServer: {
						...(fromDate ? { gte: fromDate } : {}),
						...(toDate ? { lte: toDate } : {})
					}
				}
			: {}),
		...(params.reason
			? {
					riskReasons: {
						array_contains: [params.reason.trim().toUpperCase()]
					}
				}
			: {})
	};

	const [total, evidences, officialLocations, groupedCounts] = await Promise.all([
		prisma.evidence.count({ where }),
		prisma.evidence.findMany({
			where,
			orderBy: { receivedAtServer: 'desc' },
			skip,
			take: pageSize,
			include: {
				user: {
					select: { id: true, name: true, email: true, role: true }
				},
				location: true,
				loanItemsCheckout: {
					take: 1,
					include: { asset: { select: { id: true, code: true, name: true } } }
				},
				loanItemsReturn: {
					take: 1,
					include: { asset: { select: { id: true, code: true, name: true } } }
				},
				loanItemsDamage: {
					take: 1,
					include: { asset: { select: { id: true, code: true, name: true } } }
				},
				handovers: {
					take: 1,
					include: {
						loan: {
							include: {
								items: {
									take: 1,
									include: { asset: { select: { id: true, code: true, name: true } } }
								}
							}
						}
					}
				}
			}
		}),
		prisma.location.findMany({
			where: { isActive: true },
			orderBy: { name: 'asc' }
		}),
		prisma.evidence.groupBy({
			by: ['riskLevel'],
			_count: { _all: true }
		})
	]);

	const counts = {
		SUSPICIOUS: 0,
		NEEDS_REVIEW: 0,
		NORMAL: 0
	};
	for (const g of groupedCounts) {
		counts[g.riskLevel] = g._count._all;
	}

	const items = evidences.map((ev) => {
		const linkedAsset =
			ev.loanItemsCheckout[0]?.asset ??
			ev.loanItemsReturn[0]?.asset ??
			ev.loanItemsDamage[0]?.asset ??
			ev.handovers[0]?.loan.items[0]?.asset ??
			null;

		return {
			id: ev.id,
			purpose: ev.purpose,
			userId: ev.userId,
			user: ev.user,
			linkedAsset,
			takenAtDevice: ev.takenAtDevice,
			uploadedAtDevice: ev.uploadedAtDevice,
			receivedAtServer: ev.receivedAtServer,
			clockSkewSec: ev.clockSkewSec,
			rawClockSkewSec: ev.rawClockSkewSec,
			offlineDelaySec: ev.offlineDelaySec,
			gpsAvailable: ev.gpsAvailable,
			latitude: ev.latitude,
			longitude: ev.longitude,
			accuracyM: ev.accuracyM,
			isMockLocation: ev.isMockLocation,
			locationId: ev.locationId,
			location: ev.location,
			locationNote: ev.locationNote,
			distanceToLocationM: ev.distanceToLocationM,
			riskLevel: ev.riskLevel,
			riskReasons: Array.isArray(ev.riskReasons) ? (ev.riskReasons as string[]) : [],
			purgedAt: ev.purgedAt,
			purgeReason: ev.purgeReason,
			signedUrl: !ev.purgedAt ? createEvidenceSignedUrl(ev.id, ev.imageKey).url : null
		};
	});

	return {
		items,
		officialLocations,
		counts,
		pagination: {
			page,
			pageSize,
			total,
			totalPages: Math.max(1, Math.ceil(total / pageSize))
		}
	};
}

export interface ReportDataset {
	kind: z.infer<typeof reportKindSchema>;
	title: string;
	subtitle: string;
	generatedAt: string;
	summary: Record<string, number | string>;
	columns: string[];
	rows: string[][];
}

export async function buildReportDataset(
	actor: PolicyUser | null | undefined,
	kind: z.infer<typeof reportKindSchema>,
	query: z.infer<typeof reportQuerySchema>
): Promise<ReportDataset> {
	assertCan(actor, 'report:read');

	const now = new Date();
	const fromDate = parseDateBoundary(query.from, false);
	const toDate = parseDateBoundary(query.to, true);
	const take = Math.min(500, Math.max(1, query.pageSize ?? 100));
	const skip = (Math.max(1, query.page ?? 1) - 1) * take;

	const filterLabelParts: string[] = [];
	if (query.from) filterLabelParts.push(`Dari: ${query.from}`);
	if (query.to) filterLabelParts.push(`Sampai: ${query.to}`);
	const subtitle =
		filterLabelParts.length > 0
			? `Filter: ${filterLabelParts.join(' · ')} | Dibuat: ${formatWib(now)}`
			: `Seluruh Periode | Dibuat: ${formatWib(now)}`;

	if (kind === 'loans') {
		const loans = await prisma.loan.findMany({
			where: {
				...(fromDate || toDate
					? {
							createdAt: {
								...(fromDate ? { gte: fromDate } : {}),
								...(toDate ? { lte: toDate } : {})
							}
						}
					: {}),
				...(query.userId ? { borrowerId: query.userId } : {}),
				...(query.locationId || query.categoryId
					? {
							items: {
								some: {
									asset: {
										...(query.locationId ? { homeLocationId: query.locationId } : {}),
										...(query.categoryId ? { categoryId: query.categoryId } : {})
									}
								}
							}
						}
					: {})
			},
			orderBy: { createdAt: 'desc' },
			skip,
			take,
			include: {
				borrower: { select: { name: true, email: true } },
				items: {
					include: {
						asset: { select: { code: true, name: true } }
					}
				}
			}
		});

		const columns = [
			'Tanggal Pinjam',
			'Peminjam',
			'Status',
			'Keperluan',
			'Daftar Barang',
			'Batas Kembali',
			'Tanggal Selesai'
		];
		const rows = loans.map((l) => [
			formatWib(l.createdAt),
			`${l.borrower.name} (${l.borrower.email})`,
			LoanStatusLabels[l.status],
			l.purpose,
			l.items.map((i) => `${i.asset.code} - ${i.asset.name}`).join('; '),
			formatWib(l.expectedReturnAt),
			formatWib(l.completedAt)
		]);

		return {
			kind,
			title: 'Laporan Riwayat Peminjaman Perangkat IT',
			subtitle,
			generatedAt: now.toISOString(),
			summary: { totalBaris: rows.length },
			columns,
			rows
		};
	}

	if (kind === 'overdue') {
		const items = await prisma.loanItem.findMany({
			where: {
				returnedAt: null,
				loan: {
					status: 'ACTIVE',
					expectedReturnAt: { lt: now },
					...(query.userId ? { borrowerId: query.userId } : {})
				},
				...(query.locationId || query.categoryId
					? {
							asset: {
								...(query.locationId ? { homeLocationId: query.locationId } : {}),
								...(query.categoryId ? { categoryId: query.categoryId } : {})
							}
						}
					: {})
			},
			orderBy: { loan: { expectedReturnAt: 'asc' } },
			skip,
			take,
			include: {
				asset: { select: { ...ordinaryAssetSelect, category: true, homeLocation: true } },
				loan: {
					include: { borrower: { select: { name: true, email: true } } }
				}
			}
		});

		const columns = [
			'Kode Barang',
			'Nama Barang',
			'Kategori',
			'Peminjam',
			'Keperluan',
			'Jatuh Tempo',
			'Durasi Terlambat (Jam)'
		];
		const rows = items.map((it) => {
			const hoursLate = Math.max(
				1,
				Math.round((now.getTime() - it.loan.expectedReturnAt.getTime()) / 3600_000)
			);
			return [
				it.asset.code,
				it.asset.name,
				it.asset.category.name,
				`${it.loan.borrower.name} (${it.loan.borrower.email})`,
				it.loan.purpose,
				formatWib(it.loan.expectedReturnAt),
				String(hoursLate)
			];
		});

		return {
			kind,
			title: 'Laporan Barang Terlambat Belum Kembali',
			subtitle,
			generatedAt: now.toISOString(),
			summary: { totalTerlambat: rows.length },
			columns,
			rows
		};
	}

	if (kind === 'maintenance') {
		const tickets = await prisma.maintenanceTicket.findMany({
			where: {
				...(fromDate || toDate
					? {
							openedAt: {
								...(fromDate ? { gte: fromDate } : {}),
								...(toDate ? { lte: toDate } : {})
							}
						}
					: {}),
				...(query.locationId || query.categoryId
					? {
							asset: {
								...(query.locationId ? { homeLocationId: query.locationId } : {}),
								...(query.categoryId ? { categoryId: query.categoryId } : {})
							}
						}
					: {})
			},
			orderBy: { openedAt: 'desc' },
			skip,
			take,
			include: {
				asset: { select: { ...ordinaryAssetSelect, category: true } },
				openedBy: { select: { name: true } }
			}
		});

		let totalCost = 0;
		const columns = [
			'Tanggal Buka',
			'Kode Barang',
			'Nama Barang',
			'Jenis',
			'Status',
			'Vendor / Pelaksana',
			'Biaya (Rp)',
			'Hasil Akhir'
		];
		const rows = tickets.map((t) => {
			const costNum = t.cost !== null ? Number(t.cost) : 0;
			totalCost += costNum;
			return [
				formatWib(t.openedAt),
				t.asset.code,
				t.asset.name,
				MaintenanceKindLabels[t.kind],
				MaintenanceStatusLabels[t.status],
				t.vendorName ?? t.handler ?? '-',
				t.cost !== null ? String(costNum) : '0',
				t.outcome ? MaintenanceOutcomeLabels[t.outcome] : '-'
			];
		});

		return {
			kind,
			title: 'Laporan Perbaikan, Perawatan Berkala, & Biaya Servis',
			subtitle,
			generatedAt: now.toISOString(),
			summary: {
				totalTiket: rows.length,
				totalBiayaRp: totalCost
			},
			columns,
			rows
		};
	}

	if (kind === 'shifts') {
		const shifts = await prisma.shift.findMany({
			where: {
				...(fromDate || toDate
					? {
							openedAt: {
								...(fromDate ? { gte: fromDate } : {}),
								...(toDate ? { lte: toDate } : {})
							}
						}
					: {}),
				...(query.userId ? { userId: query.userId } : {})
			},
			orderBy: { openedAt: 'desc' },
			skip,
			take,
			include: {
				user: { select: { name: true, email: true } },
				items: {
					include: {
						loanItem: {
							include: { asset: { select: { code: true, name: true } } }
						}
					}
				}
			}
		});

		const columns = [
			'Petugas',
			'Status Shift',
			'Waktu Buka',
			'Waktu Tutup',
			'Jumlah Barang Tertinggal',
			'Catatan Shift'
		];
		const rows = shifts.map((s) => [
			`${s.user.name} (${s.user.email})`,
			s.status,
			formatWib(s.openedAt),
			formatWib(s.closedAt),
			String(s.items.length),
			s.note ?? '-'
		]);

		return {
			kind,
			title: 'Laporan Serah Terima Antar Shift Petugas',
			subtitle,
			generatedAt: now.toISOString(),
			summary: { totalShift: rows.length },
			columns,
			rows
		};
	}

	if (kind === 'risk') {
		const evidences = await prisma.evidence.findMany({
			where: {
				...(fromDate || toDate
					? {
							receivedAtServer: {
								...(fromDate ? { gte: fromDate } : {}),
								...(toDate ? { lte: toDate } : {})
							}
						}
					: {}),
				...(query.locationId ? { locationId: query.locationId } : {}),
				...(query.userId ? { userId: query.userId } : {}),
				...(query.status && ['NORMAL', 'NEEDS_REVIEW', 'SUSPICIOUS'].includes(query.status)
					? { riskLevel: query.status as 'NORMAL' | 'NEEDS_REVIEW' | 'SUSPICIOUS' }
					: {})
			},
			orderBy: { receivedAtServer: 'desc' },
			skip,
			take,
			include: {
				user: { select: { name: true, email: true } },
				location: { select: { name: true } }
			}
		});

		const columns = [
			'Waktu Server',
			'Pengguna',
			'Aksi Bukti',
			'Level Risiko',
			'Alasan Risiko',
			'Lokasi Resmi',
			'Jarak (m)',
			'Selisih Jam (detik)',
			'Mock GPS'
		];
		const rows = evidences.map((ev) => [
			formatWib(ev.receivedAtServer),
			ev.user ? `${ev.user.name} (${ev.user.email})` : 'Pelapor QR Cepat (Tamu)',
			ev.purpose,
			RiskLevelLabels[ev.riskLevel],
			Array.isArray(ev.riskReasons) ? (ev.riskReasons as string[]).join('; ') : '-',
			ev.location?.name ?? '-',
			ev.distanceToLocationM !== null ? String(Math.round(ev.distanceToLocationM)) : '-',
			ev.clockSkewSec !== null ? String(ev.clockSkewSec) : '0',
			ev.isMockLocation ? 'YA' : 'TIDAK'
		]);

		return {
			kind,
			title: 'Laporan Tinjauan Risiko Bukti Foto & Lokasi GPS',
			subtitle,
			generatedAt: now.toISOString(),
			summary: { totalBukti: rows.length },
			columns,
			rows
		};
	}

	if (kind === 'assets') {
		const assets = await prisma.asset.findMany({
			where: {
				...(query.locationId ? { homeLocationId: query.locationId } : {}),
				...(query.categoryId ? { categoryId: query.categoryId } : {})
			},
			orderBy: { code: 'asc' },
			skip,
			take,
			select: { ...ordinaryAssetSelect, category: true, homeLocation: true }
		});

		const columns = [
			'Kode Barang',
			'Nama Barang',
			'Kategori',
			'Status',
			'Nomor Seri',
			'Lokasi Asal',
			'Servis Berikutnya'
		];
		const rows = assets.map((a) => [
			a.code,
			a.name,
			a.category.name,
			AssetStatusLabels[a.status],
			a.serialNumber ?? '-',
			a.homeLocation?.name ?? '-',
			formatWib(a.nextMaintenanceAt)
		]);

		return {
			kind,
			title: 'Laporan Inventaris Barang per Status & Lokasi',
			subtitle,
			generatedAt: now.toISOString(),
			summary: { totalBarang: rows.length },
			columns,
			rows
		};
	}

	throw new AppError('NOT_FOUND', `Jenis laporan "${kind}" tidak dikenal.`);
}

export async function buildExportHttpResponse(
	actor: PolicyUser | null | undefined,
	kind: z.infer<typeof reportKindSchema>,
	query: z.infer<typeof reportQuerySchema>
): Promise<Response> {
	const dataset = await buildReportDataset(actor, kind, query);
	const dateSlug = dataset.generatedAt.slice(0, 10);

	if (query.format === 'json') {
		return new Response(JSON.stringify(dataset), {
			status: 200,
			headers: {
				'content-type': 'application/json; charset=utf-8',
				'cache-control': 'private, no-store'
			}
		});
	}

	if (query.format === 'csv') {
		const csvBuf = encodeCsvBuffer(dataset.columns, dataset.rows);
		return new Response(new Uint8Array(csvBuf), {
			status: 200,
			headers: {
				'content-type': 'text/csv; charset=utf-8',
				'content-disposition': `attachment; filename="laporan-${kind}-${dateSlug}.csv"`,
				'cache-control': 'private, no-store',
				'x-content-type-options': 'nosniff'
			}
		});
	}

	if (query.format === 'xlsx') {
		const xlsxBuf = await encodeXlsxBuffer({
			sheetName: `Laporan_${kind}`,
			title: dataset.title,
			subtitle: dataset.subtitle,
			columns: dataset.columns,
			rows: dataset.rows
		});
		return new Response(new Uint8Array(xlsxBuf), {
			status: 200,
			headers: {
				'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
				'content-disposition': `attachment; filename="laporan-${kind}-${dateSlug}.xlsx"`,
				'cache-control': 'private, no-store',
				'x-content-type-options': 'nosniff'
			}
		});
	}

	const pdfBuf = await renderTabularReportPdfBuffer({
		title: dataset.title,
		subtitle: dataset.subtitle,
		headers: dataset.columns,
		rows: dataset.rows
	});
	return new Response(new Uint8Array(pdfBuf), {
		status: 200,
		headers: {
			'content-type': 'application/pdf',
			'content-disposition': `attachment; filename="laporan-${kind}-${dateSlug}.pdf"`,
			'cache-control': 'private, no-store',
			'x-content-type-options': 'nosniff'
		}
	});
}
