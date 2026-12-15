import PDFDocument from 'pdfkit';
import { prisma } from '$lib/server/db';
import { assertCan, type PolicyUser } from '$lib/server/policy';
import { readPrivateEvidenceFile } from '$lib/server/storage';
import { AssetStatusLabels, RoleLabels } from '$lib/shared/enums';
import { AppError } from '$lib/shared/errors';

const SUPERSEDED_PREFIX = 'SUPERSEDED-';

function formatIdDateTime(date: Date | null | undefined): string {
	if (!date) return '-';
	return (
		new Intl.DateTimeFormat('id-ID', {
			timeZone: 'Asia/Jakarta',
			dateStyle: 'medium',
			timeStyle: 'medium'
		}).format(date) + ' WIB'
	);
}

function collectPdfBuffer(buildFn: (doc: PDFKit.PDFDocument) => void): Promise<Buffer> {
	return new Promise((resolvePromise, rejectPromise) => {
		const doc = new PDFDocument({
			size: 'A4',
			margin: 45,
			compress: false,
			info: {
				Creator: 'Assetly ITAM',
				Producer: 'Assetly ITAM PDF Service'
			}
		});

		const chunks: Buffer[] = [];
		doc.on('data', (chunk: Buffer | Uint8Array) => {
			chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		});
		doc.on('end', () => {
			resolvePromise(Buffer.concat(chunks));
		});
		doc.on('error', (err: Error) => {
			rejectPromise(err);
		});

		try {
			buildFn(doc);
			doc.end();
		} catch (err) {
			rejectPromise(err);
		}
	});
}

/**
 * Menghasilkan dokumen PDF Berita Acara Serah Terima (Bagian 11.2 & 13 PROJECT_SPEC.md):
 * - Memeriksa otorisasi `handover:document` (ADMIN, OFFICER yang menangani, atau pihak giver/receiver/borrower).
 * - Menolak dengan HTTP 409 bila serah terima belum terkonfirmasi penuh oleh kedua pihak atau telah SUPERSEDED.
 */
export async function generateHandoverBeritaAcaraPdf(
	actor: PolicyUser | null | undefined,
	handoverId: string
): Promise<{ documentNo: string; pdfBuffer: Buffer }> {
	if (!actor || actor.isActive === false) {
		throw new AppError('UNAUTHENTICATED', 'Sesi login tidak valid.');
	}

	const handover = await prisma.handover.findUnique({
		where: { id: handoverId },
		include: {
			giver: {
				select: { id: true, name: true, email: true, role: true }
			},
			receiver: {
				select: { id: true, name: true, email: true, role: true }
			},
			evidence: {
				include: { location: true }
			},
			loan: {
				include: {
					borrower: {
						select: { id: true, name: true, email: true, role: true }
					},
					items: {
						include: {
							asset: {
								include: {
									category: true,
									homeLocation: true
								}
							},
							accessoryChecks: true,
							checkoutEvidence: {
								include: { location: true }
							}
						}
					}
				}
			}
		}
	});

	if (!handover) {
		throw new AppError('NOT_FOUND', 'Data serah terima tidak ditemukan.');
	}

	assertCan(actor, 'handover:document', {
		giverId: handover.giverId,
		receiverId: handover.receiverId,
		borrowerId: handover.loan.borrowerId,
		createdById: handover.loan.createdById
	});

	if (
		!handover.giverConfirmedAt ||
		!handover.receiverConfirmedAt ||
		!handover.documentNo ||
		handover.documentNo.startsWith(SUPERSEDED_PREFIX)
	) {
		throw new AppError(
			'INVALID_STATUS_TRANSITION',
			'Berita Acara PDF hanya tersedia untuk serah terima yang sudah dikonfirmasi penuh oleh kedua pihak.',
			{ handoverId: handover.id },
			409
		);
	}

	const documentNo = handover.documentNo;
	const targetEvidence = handover.evidence ?? handover.loan.items[0]?.checkoutEvidence ?? null;
	let embeddedPhotoBuffer: Buffer | null = null;

	if (targetEvidence && !targetEvidence.purgedAt) {
		try {
			embeddedPhotoBuffer = await readPrivateEvidenceFile(targetEvidence.imageKey);
		} catch {
			embeddedPhotoBuffer = null;
		}
	}

	const locationLabel =
		handover.evidence?.location?.name ??
		handover.loan.items[0]?.checkoutEvidence?.location?.name ??
		handover.loan.items[0]?.asset.homeLocation?.name ??
		'Lokasi tercatat sistem';

	const pdfBuffer = await collectPdfBuffer((doc) => {
		doc.info.Title = `Berita Acara Serah Terima ${documentNo}`;

		// Header Dokumen
		doc
			.font('Helvetica-Bold')
			.fontSize(15)
			.text('BERITA ACARA SERAH TERIMA PERANGKAT IT', { align: 'center' });
		doc
			.moveDown(0.25)
			.font('Helvetica-Bold')
			.fontSize(11)
			.text(`Nomor Dokumen: ${documentNo}`, { align: 'center' });
		doc
			.moveDown(0.2)
			.font('Helvetica')
			.fontSize(9)
			.fillColor('#475569')
			.text(`Dicetak pada: ${formatIdDateTime(new Date())}`, { align: 'center' })
			.fillColor('#0f172a');

		doc.moveDown(0.8);
		doc.moveTo(45, doc.y).lineTo(550, doc.y).stroke('#cbd5e1');
		doc.moveDown(0.8);

		// Informasi Pihak & Peminjaman
		doc.font('Helvetica-Bold').fontSize(11).text('1. Pihak yang Melakukan Serah Terima');
		doc.moveDown(0.35);
		doc.font('Helvetica').fontSize(10);
		doc.text(
			`Pihak Pemberi  : ${handover.giver.name} (${RoleLabels[handover.giver.role]}) — Dikonfirmasi: ${formatIdDateTime(handover.giverConfirmedAt)}`
		);
		doc.text(
			`Pihak Penerima : ${handover.receiver.name} (${RoleLabels[handover.receiver.role]}) — Dikonfirmasi: ${formatIdDateTime(handover.receiverConfirmedAt)}`
		);
		doc.text(`Peminjam Utama : ${handover.loan.borrower.name}`);
		doc.text(
			`Keperluan      : ${handover.loan.purpose}${handover.loan.purposeNote ? ` (${handover.loan.purposeNote})` : ''}`
		);
		doc.text(`Lokasi         : ${locationLabel}`);
		doc.text(`Rencana Kembali: ${formatIdDateTime(handover.loan.expectedReturnAt)}`);

		doc.moveDown(0.8);

		// Daftar Barang & Checklist Kelengkapan
		doc.font('Helvetica-Bold').fontSize(11).text('2. Daftar Perangkat & Checklist Kelengkapan');
		doc.moveDown(0.35);

		handover.loan.items.forEach((item, idx) => {
			const conditionText = item.returnCondition
				? item.returnCondition === 'DAMAGED'
					? `Rusak (${item.damageNote ?? '-'})`
					: 'Normal (Baik)'
				: 'Baik / Sesuai Foto Bukti';

			doc
				.font('Helvetica-Bold')
				.fontSize(10)
				.text(`${idx + 1}. ${item.asset.code} — ${item.asset.name} [${item.asset.category.name}]`);
			doc
				.font('Helvetica')
				.fontSize(9.5)
				.text(
					`    Nomor Seri: ${item.asset.serialNumber ?? '-'} | Status Saat Ini: ${AssetStatusLabels[item.asset.status]} | Kondisi: ${conditionText}`
				);

			if (item.accessoryChecks.length > 0) {
				const accLines = item.accessoryChecks
					.map((chk) => {
						const outMark = chk.outOk ? 'Lengkap saat keluar' : 'Tidak ikut';
						const retMark =
							chk.returnOk === null
								? ''
								: chk.returnOk
									? ', Kembali lengkap'
									: ', Belum lengkap kembali';
						return `${chk.name} (${chk.quantity}x: ${outMark}${retMark})`;
					})
					.join('; ');
				doc.font('Helvetica').fontSize(9).text(`    Kelengkapan: ${accLines}`);
			} else {
				doc.font('Helvetica').fontSize(9).text('    Kelengkapan: Tidak ada aksesori tambahan');
			}
			doc.moveDown(0.4);
		});

		doc.moveDown(0.4);

		// Bukti Foto Serah Terima
		doc.font('Helvetica-Bold').fontSize(11).text('3. Bukti Foto & Jejak Waktu');
		doc.moveDown(0.35);

		if (targetEvidence) {
			doc
				.font('Helvetica')
				.fontSize(9.5)
				.text(
					`ID Bukti: ${targetEvidence.id} | Waktu Perangkat: ${formatIdDateTime(targetEvidence.takenAtDevice)} | Diterima Server: ${formatIdDateTime(targetEvidence.receivedAtServer)}`
				);

			if (targetEvidence.purgedAt) {
				doc
					.moveDown(0.3)
					.font('Helvetica-Oblique')
					.fontSize(9)
					.text(
						`Catatan Retensi (BR-18): Berkas fisik JPEG telah dihapus pada ${formatIdDateTime(targetEvidence.purgedAt)} (${targetEvidence.purgeReason ?? 'RETENTION_EXPIRED'}); metadata tetap sah tercatat di database.`
					);
			} else if (embeddedPhotoBuffer) {
				doc.moveDown(0.4);
				try {
					doc.image(embeddedPhotoBuffer, {
						fit: [250, 165]
					});
					doc.moveDown(0.4);
				} catch {
					doc
						.font('Helvetica-Oblique')
						.fontSize(9)
						.text(
							'[Berkas foto bukti tersimpan di storage privat server; pratinjau gambar dilewati karena header dimensi JPEG ringkas]'
						);
				}
			}
		} else {
			doc
				.font('Helvetica')
				.fontSize(9.5)
				.text('Serah terima ini dikonfirmasi secara elektronik tanpa lampiran foto tambahan.');
		}

		doc.moveDown(1.2);
		doc.moveTo(45, doc.y).lineTo(550, doc.y).stroke('#cbd5e1');
		doc.moveDown(0.6);

		// Kolom Konfirmasi Kedua Pihak
		doc.font('Helvetica-Bold').fontSize(10).text('Konfirmasi Elektronik Dua Pihak:');
		doc.moveDown(0.3);
		doc
			.font('Helvetica')
			.fontSize(9.5)
			.text(
				`[TERKONFIRMASI] Pemberi: ${handover.giver.name} pada ${formatIdDateTime(handover.giverConfirmedAt)}`
			);
		doc
			.font('Helvetica')
			.fontSize(9.5)
			.text(
				`[TERKONFIRMASI] Penerima: ${handover.receiver.name} pada ${formatIdDateTime(handover.receiverConfirmedAt)}`
			);
	});

	return { documentNo, pdfBuffer };
}

/**
 * Helper pembuat PDF tabel laporan ringkas untuk `GET /api/v1/reports/{kind}?format=pdf`.
 */
export async function renderTabularReportPdfBuffer(params: {
	title: string;
	subtitle: string;
	headers: string[];
	rows: string[][];
}): Promise<Buffer> {
	return collectPdfBuffer((doc) => {
		doc.info.Title = params.title;

		doc.font('Helvetica-Bold').fontSize(14).text(params.title);
		doc.moveDown(0.2);
		doc
			.font('Helvetica')
			.fontSize(9)
			.fillColor('#475569')
			.text(params.subtitle)
			.fillColor('#0f172a');
		doc.moveDown(0.6);
		doc.moveTo(45, doc.y).lineTo(550, doc.y).stroke('#cbd5e1');
		doc.moveDown(0.6);

		doc.font('Helvetica-Bold').fontSize(9).text(params.headers.join('  |  '));
		doc.moveDown(0.3);
		doc.moveTo(45, doc.y).lineTo(550, doc.y).stroke('#e2e8f0');
		doc.moveDown(0.4);

		if (params.rows.length === 0) {
			doc.font('Helvetica-Oblique').fontSize(9.5).text('Tidak ada data untuk filter yang dipilih.');
			return;
		}

		doc.font('Helvetica').fontSize(8.5);
		params.rows.forEach((row, index) => {
			if (doc.y > 760) {
				doc.addPage();
			}
			doc.text(`${index + 1}. ${row.join('  |  ')}`);
			doc.moveDown(0.2);
		});
	});
}
