import PDFDocument from 'pdfkit';
import { z } from 'zod';

export const bastAccessorySnapshotSchema = z
	.object({
		name: z.string().min(1),
		requiredQty: z.number().int().min(0),
		deliveredQty: z.number().int().min(0),
		returnedQty: z.number().int().min(0).nullable(),
		condition: z.enum(['NORMAL', 'DAMAGED'])
	})
	.strict();

export const bastEvidenceSnapshotSchema = z
	.object({
		id: z.string().uuid(),
		contentSha256: z.string().regex(/^[0-9a-f]{64}$/),
		takenAtDevice: z.string(),
		receivedAtServer: z.string()
	})
	.strict();

export const bastSnapshotV1Schema = z
	.object({
		companyName: z.string().min(1),
		documentNo: z.string().regex(/^BAST-(S|K)-\d{4}-\d{6}$/),
		kind: z.enum(['ISSUE', 'RETURN']),
		initialIssueDocumentNo: z.string().nullable(),
		issuedAt: z.string(),
		timeZone: z.string().min(1),
		locationName: z.string().min(1),
		assignmentId: z.string().uuid(),
		employee: z
			.object({
				id: z.string().uuid(),
				name: z.string().min(1),
				employeeCode: z.string().min(1),
				departmentCode: z.string().min(1),
				departmentName: z.string().min(1),
				jobTitle: z.string().min(1)
			})
			.strict(),
		officer: z
			.object({
				id: z.string().uuid(),
				name: z.string().min(1)
			})
			.strict(),
		asset: z
			.object({
				id: z.string().uuid(),
				code: z.string().min(1),
				name: z.string().min(1),
				categoryName: z.string().min(1),
				serialNumber: z.string().nullable(),
				cpu: z.string().nullable(),
				ramGb: z.number().int().nullable(),
				ramType: z.string().nullable(),
				storageGb: z.number().int().nullable(),
				storageType: z.string().nullable(),
				os: z.string().nullable(),
				osEdition: z.string().nullable(),
				hostname: z.string().nullable()
			})
			.strict(),
		condition: z.enum(['NORMAL', 'DAMAGED']),
		accessories: z.array(bastAccessorySnapshotSchema),
		note: z.string().nullable(),
		decisionRef: z.string().nullable(),
		evidence: bastEvidenceSnapshotSchema,
		damageEvidence: bastEvidenceSnapshotSchema.nullable()
	})
	.strict();

export type BastSnapshotV1 = z.infer<typeof bastSnapshotV1Schema>;

export interface BastPhotoRenderInput {
	photoBuffer: Buffer | null;
	purgedAtIso: string | null;
	purgeReason: string | null;
}

function formatBastSpecsSummary(asset: BastSnapshotV1['asset']): string {
	const parts: string[] = [];
	if (asset.cpu) parts.push(`CPU: ${asset.cpu}`);
	if (asset.ramGb) {
		parts.push(`RAM: ${asset.ramGb} GB${asset.ramType ? ` (${asset.ramType})` : ''}`);
	}
	if (asset.storageGb) {
		parts.push(
			`Storage: ${asset.storageGb} GB${asset.storageType ? ` (${asset.storageType})` : ''}`
		);
	}
	if (asset.os) {
		parts.push(`OS: ${asset.os}${asset.osEdition ? ` ${asset.osEdition}` : ''}`);
	}
	if (asset.hostname) {
		parts.push(`Host: ${asset.hostname}`);
	}
	return parts.length > 0 ? parts.join(' · ') : 'Spesifikasi standar belum diisi';
}

export function parseBastSnapshot(raw: unknown, templateVersion: number): BastSnapshotV1 {
	if (templateVersion !== 1) {
		throw new Error(`Versi template BAST (${templateVersion}) belum didukung.`);
	}
	return bastSnapshotV1Schema.parse(raw);
}

export function renderBastPdf(
	snapshotInput: unknown,
	templateVersion: number,
	photo: BastPhotoRenderInput
): Promise<Buffer> {
	const s = parseBastSnapshot(snapshotInput, templateVersion);

	return new Promise<Buffer>((resolve, reject) => {
		const doc = new PDFDocument({
			size: 'A4',
			margin: 38,
			compress: false,
			info: {
				Title: s.documentNo,
				Creator: 'ITAM',
				Producer: 'ITAM BAST PDF Service',
				CreationDate: new Date(s.issuedAt)
			}
		});

		const chunks: Buffer[] = [];
		doc.on('data', (chunk: Buffer | Uint8Array) => {
			chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		});
		doc.on('end', () => resolve(Buffer.concat(chunks)));
		doc.on('error', reject);

		const ink = '#0f172a';
		const muted = '#475569';
		const line = '#cbd5e1';
		const teal = '#00685e';
		const leftMargin = 38;
		const contentWidth = 519;
		const maxPageY = 795;

		const formatWib = (iso: string) =>
			new Intl.DateTimeFormat('id-ID', {
				timeZone: s.timeZone,
				dateStyle: 'long',
				timeStyle: 'short'
			}).format(new Date(iso)) + ' WIB';

		const font = (size: number, bold = false, color = ink) =>
			doc
				.font(bold ? 'Helvetica-Bold' : 'Helvetica')
				.fontSize(size)
				.fillColor(color);

		const rule = (yPos: number) =>
			doc
				.moveTo(leftMargin, yPos)
				.lineTo(leftMargin + contentWidth, yPos)
				.lineWidth(0.7)
				.stroke(line);

		const isReturn = s.kind === 'RETURN';
		const titleText = isReturn
			? 'BERITA ACARA PENGEMBALIAN PERANGKAT IT (BAST-K)'
			: 'BERITA ACARA PENYERAHAN PERANGKAT IT (BAST-S)';

		// Pembalikan peran pihak saat pengembalian (§4.3)
		const giverParty = isReturn
			? {
					roleLabel: 'Pihak Pertama (Yang Mengembalikan — Karyawan)',
					name: s.employee.name,
					sub: `NIK: ${s.employee.employeeCode} · ${s.employee.departmentName} (${s.employee.departmentCode}) · ${s.employee.jobTitle}`
				}
			: {
					roleLabel: 'Pihak Pertama (Yang Menyerahkan — Petugas IT)',
					name: s.officer.name,
					sub: `Tim IT / Pengelola Inventaris (${s.companyName})`
				};

		const receiverParty = isReturn
			? {
					roleLabel: 'Pihak Kedua (Yang Menerima Kembali — Petugas IT)',
					name: s.officer.name,
					sub: `Tim IT / Pengelola Inventaris (${s.companyName})`
				}
			: {
					roleLabel: 'Pihak Kedua (Yang Menerima — Karyawan Pemegang)',
					name: s.employee.name,
					sub: `NIK: ${s.employee.employeeCode} · ${s.employee.departmentName} (${s.employee.departmentCode}) · ${s.employee.jobTitle}`
				};

		let y = 38;

		function drawHeader() {
			font(11, true, teal).text(s.companyName, leftMargin, 38, { width: 320 });
			font(11, true, ink).text(s.documentNo, leftMargin + 325, 38, {
				width: 194,
				align: 'right'
			});
			y = Math.max(58, doc.y + 8);
			rule(y);
			y += 8;
			font(13, true, ink).text(titleText, leftMargin, y, { width: contentWidth });
			y = doc.y + 3;
			const subMeta = [
				`Tempat & Waktu: ${s.locationName}, ${formatWib(s.issuedAt)}`,
				...(isReturn && s.initialIssueDocumentNo
					? [`Rujukan BAST Serah Awal: ${s.initialIssueDocumentNo}`]
					: [])
			].join('   |   ');
			font(8.5, false, muted).text(subMeta, leftMargin, y, { width: contentWidth });
			y = doc.y + 10;
		}

		function reserve(neededHeight: number, onNewPage?: () => void) {
			if (y + neededHeight > maxPageY) {
				doc.addPage();
				drawHeader();
				if (onNewPage) onNewPage();
			}
		}

		drawHeader();

		// 1. Identitas Para Pihak
		const partyRows: Array<[string, string]> = [
			[giverParty.roleLabel, `${giverParty.name} — ${giverParty.sub}`],
			[receiverParty.roleLabel, `${receiverParty.name} — ${receiverParty.sub}`]
		];

		doc.roundedRect(leftMargin, y, contentWidth, 56, 4).lineWidth(0.6).stroke(line);
		let partyY = y + 6;
		for (const [pLabel, pVal] of partyRows) {
			font(8, true, teal).text(pLabel, leftMargin + 8, partyY, { width: contentWidth - 16 });
			partyY = doc.y + 1;
			font(8.5, false, ink).text(pVal, leftMargin + 8, partyY, { width: contentWidth - 16 });
			partyY = doc.y + 4;
		}
		y = Math.max(y + 56, partyY + 2) + 8;

		// 2. Identitas & Spesifikasi Perangkat
		const conditionLabel =
			s.condition === 'DAMAGED' ? 'Rusak / Perlu Tindak Lanjut Perbaikan' : 'Normal / Baik';
		const specSummary = formatBastSpecsSummary(s.asset);
		const assetRows: Array<[string, string]> = [
			['Kode & Nama Aset', `${s.asset.code} — ${s.asset.name} (${s.asset.categoryName})`],
			['Nomor Seri (SN)', s.asset.serialNumber ?? '-'],
			['Spesifikasi Teknis', specSummary],
			['Kondisi Fisik', conditionLabel]
		];
		if (s.note) {
			assetRows.push(['Catatan', s.note]);
		}
		if (s.decisionRef) {
			assetRows.push(['Referensi Keputusan', s.decisionRef]);
		}

		font(9.5, true, teal).text('RINCIAN PERANGKAT INVENTARIS', leftMargin, y);
		y = doc.y + 4;

		for (const [k, v] of assetRows) {
			const rowH =
				Math.max(
					font(8.5, true).heightOfString(k, { width: 118 }),
					font(8.5, false).heightOfString(v, { width: contentWidth - 126 })
				) + 5;
			reserve(rowH);
			font(8.5, true, muted).text(k, leftMargin, y, { width: 118 });
			font(8.5, false, ink).text(v, leftMargin + 124, y, { width: contentWidth - 124 });
			y += rowH;
		}

		y += 6;

		// 3. Tabel Perbandingan Kelengkapan Aksesori (dengan pengulangan header bila pindah halaman)
		const accCols = [28, 221, 80, 90, 100];
		const accHeaders = [
			'No',
			'Nama Kelengkapan',
			'Standar',
			'Diserahkan',
			isReturn ? 'Dikembalikan' : 'Kondisi'
		];

		function drawAccessoriesTableHeader() {
			doc.rect(leftMargin, y, contentWidth, 20).fill(ink);
			let cx = leftMargin;
			accCols.forEach((w, idx) => {
				font(8, true, 'white').text(accHeaders[idx], cx + 5, y + 6, {
					width: w - 10,
					align: idx === 1 ? 'left' : 'center'
				});
				cx += w;
			});
			y += 20;
		}

		reserve(46);
		font(9.5, true, teal).text('DAFTAR & PERBANDINGAN KELENGKAPAN', leftMargin, y);
		y = doc.y + 4;
		drawAccessoriesTableHeader();

		if (s.accessories.length === 0) {
			reserve(22, drawAccessoriesTableHeader);
			doc.rect(leftMargin, y, contentWidth, 20).lineWidth(0.5).stroke(line);
			font(8.5, false, muted).text(
				'Tidak ada aksesori tambahan pada perangkat ini.',
				leftMargin + 8,
				y + 6,
				{ width: contentWidth - 16 }
			);
			y += 20;
		} else {
			s.accessories.forEach((acc, index) => {
				const condLabel = acc.condition === 'DAMAGED' ? 'Rusak' : 'Baik';
				const colValues = [
					String(index + 1),
					acc.name,
					String(acc.requiredQty),
					String(acc.deliveredQty),
					isReturn ? `${acc.returnedQty ?? 0} (${condLabel})` : condLabel
				];
				const rowH = Math.max(
					20,
					...colValues.map(
						(val, idx) => font(8.5).heightOfString(val, { width: accCols[idx] - 10 }) + 10
					)
				);
				reserve(rowH, drawAccessoriesTableHeader);
				let cx = leftMargin;
				colValues.forEach((val, idx) => {
					doc.rect(cx, y, accCols[idx], rowH).lineWidth(0.5).stroke(line);
					font(8.5, false, ink).text(val, cx + 5, y + 5, {
						width: accCols[idx] - 10,
						align: idx === 1 ? 'left' : 'center'
					});
					cx += accCols[idx];
				});
				y += rowH;
			});
		}

		y += 8;

		// 4. Bukti Foto Ber-Watermark atau Keterangan Retensi BR-18
		const photoSectionHeight = photo.purgedAtIso ? 56 : 128;
		reserve(photoSectionHeight);
		font(9.5, true, teal).text('BUKTI FOTO KAMERA BER-WATERMARK', leftMargin, y);
		y = doc.y + 3;
		font(8, false, muted).text(
			`Waktu Pengambilan: ${formatWib(s.evidence.takenAtDevice)} · Hash SHA-256: ${s.evidence.contentSha256.slice(0, 16)}...`,
			leftMargin,
			y,
			{ width: contentWidth }
		);
		y = doc.y + 4;

		if (photo.purgedAtIso) {
			doc.roundedRect(leftMargin, y, contentWidth, 34, 4).lineWidth(0.6).stroke(line);
			font(8.5, false, muted).text(
				`Keterangan Retensi (BR-18): Berkas fisik foto bukti telah dihapus otomatis sesuai kebijakan masa retensi pada ${formatWib(photo.purgedAtIso)} (${photo.purgeReason ?? 'RETENTION_EXPIRED'}). Riwayat transaksi dan hash verifikasi tetap sah tercatat.`,
				leftMargin + 8,
				y + 6,
				{ width: contentWidth - 16 }
			);
			y += 40;
		} else if (photo.photoBuffer) {
			doc.roundedRect(leftMargin, y, 190, 102, 4).lineWidth(0.6).stroke(line);
			try {
				doc.image(photo.photoBuffer, leftMargin + 5, y + 5, {
					fit: [180, 92]
				});
			} catch {
				font(8, false, muted).text(
					'Foto bukti JPEG terverifikasi SHA-256 tersimpan di storage privat server.',
					leftMargin + 10,
					y + 36,
					{ width: 170 }
				);
			}
			font(8, false, muted).text(
				'Pernyataan: Pihak penerima dan pihak penyerah telah memeriksa fisik perangkat, nomor seri, kondisi, serta kelengkapan sesuai rincian pada Berita Acara ini.',
				leftMargin + 202,
				y + 16,
				{ width: contentWidth - 204 }
			);
			y += 108;
		}

		y += 6;

		// 5. Blok Tanda Tangan Basah Utuh (2 Kolom)
		const sigBlockHeight = 118;
		reserve(sigBlockHeight);
		const boxWidth = 250;
		const partiesForSig = [
			{
				header: isReturn ? 'Yang Mengembalikan (Karyawan)' : 'Yang Menyerahkan (Petugas IT)',
				name: giverParty.name
			},
			{
				header: isReturn ? 'Yang Menerima (Petugas IT)' : 'Yang Menerima (Karyawan)',
				name: receiverParty.name
			}
		];

		partiesForSig.forEach((p, idx) => {
			const left = leftMargin + idx * (boxWidth + 19);
			doc.roundedRect(left, y, boxWidth, 108, 4).lineWidth(0.7).stroke(line);
			font(9, true, ink).text(p.header, left + 8, y + 8, {
				width: boxWidth - 16,
				align: 'center'
			});
			doc
				.moveTo(left + 18, y + 70)
				.lineTo(left + boxWidth - 18, y + 70)
				.lineWidth(0.6)
				.stroke(line);
			font(8.5, true, ink).text(p.name, left + 10, y + 74, {
				width: boxWidth - 20,
				align: 'center'
			});
			font(7.5, false, muted).text(
				'Tanda tangan basah & Waktu: .................... WIB',
				left + 10,
				y + 89,
				{
					width: boxWidth - 20,
					align: 'center'
				}
			);
		});

		doc.end();
	});
}
