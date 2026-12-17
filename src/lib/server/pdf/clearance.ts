import PDFDocument from 'pdfkit';
import { z } from 'zod';

const identity = z.object({ id: z.string(), name: z.string() }).strict();
export const clearanceSnapshot = z
	.object({
		documentNo: z.string().regex(/^CLR-\d{4}-\d{6}$/),
		companyName: z.string().min(1),
		employee: identity.extend({
			employeeCode: z.string().nullable(),
			jobTitle: z.string().nullable()
		}),
		officer: identity,
		reason: z.enum(['TRANSFER', 'RESIGN']),
		fromDepartment: identity.nullable(),
		toDepartment: identity.nullable(),
		checkedAt: z.string().datetime(),
		issuedAt: z.string().datetime(),
		counts: z
			.object({
				loans: z.literal(0),
				custody: z.literal(0),
				seats: z.literal(0),
				accounts: z.literal(0)
			})
			.strict(),
		references: z.array(z.string())
	})
	.strict()
	.refine((v) => (v.reason === 'TRANSFER') === !!v.toDepartment);
export type ClearanceSnapshot = z.infer<typeof clearanceSnapshot>;

export function renderClearancePdf(s: ClearanceSnapshot) {
	return new Promise<Buffer>((resolve, reject) => {
		const stamp = (time: string) =>
			new Date(time).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }) + ' WIB';
		const doc = new PDFDocument({
			size: 'A4',
			margin: 0,
			info: { Title: s.documentNo, CreationDate: new Date(s.issuedAt) }
		});
		const chunks: Buffer[] = [];
		doc
			.on('data', (chunk) => chunks.push(chunk))
			.on('end', () => resolve(Buffer.concat(chunks)))
			.on('error', reject);
		const ink = '#142F49',
			blue = '#146C77',
			muted = '#4C6277';
		function text(
			value: string,
			x: number,
			y: number,
			width: number,
			size = 10,
			bold = false,
			color = ink,
			align: 'left' | 'center' | 'right' = 'left'
		) {
			const clean = value.replace(/\s+/g, ' ').trim();
			doc
				.font(bold ? 'Helvetica-Bold' : 'Helvetica')
				.fontSize(size)
				.fillColor(color);
			while (size > 8 && doc.widthOfString(clean) > width) doc.fontSize(--size);
			doc.text(clean, x, y, { width, height: Math.max(19, size * 1.3), ellipsis: true, align });
		}
		doc.rect(40, 40, 515, 4).fill(blue);
		text('ITAM', 40, 58, 68, 19, true, blue);
		text(s.companyName, 110, 60, 445, 14, true);
		text('Bukti Bebas Tanggungan IT', 40, 103, 515, 23, true);
		text(s.documentNo, 40, 139, 320, 12, true, blue);
		text(
			s.reason === 'RESIGN' ? 'RESIGN' : 'TRANSFER / MUTASI',
			340,
			139,
			215,
			11,
			true,
			blue,
			'right'
		);
		const rows = [
			['Karyawan', s.employee.name],
			['NIK perusahaan', s.employee.employeeCode],
			['Jabatan', s.employee.jobTitle],
			['Departemen asal', s.fromDepartment?.name],
			['Departemen tujuan', s.toDepartment?.name],
			['Diperiksa', stamp(s.checkedAt)],
			['Diterbitkan', stamp(s.issuedAt)]
		];
		rows.forEach(([label, value], i) => {
			text(label!, 40, 180 + i * 21, 140, 10, false, muted);
			text(value || '-', 182, 180 + i * 21, 373, 10, true);
		});
		doc.rect(40, 341, 515, 30).fill(ink);
		text('KELOMPOK TANGGUNGAN', 54, 351, 300, 9, true, 'white');
		text('JUMLAH / STATUS', 365, 351, 176, 9, true, 'white', 'right');
		[
			'Pinjaman sementara',
			'Alokasi aset tetap',
			'Seat lisensi personal',
			'Akses akun sistem'
		].forEach((name, i) => {
			const y = 371 + i * 32;
			doc.rect(40, y, 515, 32).fill(i % 2 ? '#F4F7FA' : '#EAF1F6');
			text(name, 54, y + 10, 330);
			text('0 / BERSIH', 388, y + 10, 153, 10, true, blue, 'right');
		});
		text('Referensi BAST dan keputusan penyelesaian', 40, 522, 515, 11, true);
		const refs = s.references.join('  /  ') || '-';
		doc.font('Helvetica').fontSize(9).fillColor(muted);
		const overflow = doc.heightOfString(refs, { width: 515 }) > 48;
		doc.text(refs, 40, 544, { width: 515, height: 48, ellipsis: true });
		if (overflow)
			text('Daftar lengkap tersedia pada arsip ITAM untuk nomor CLR ini.', 40, 596, 515, 9, true);
		text(
			'Pemeriksaan berlaku sesuai data ITAM pada waktu penerbitan.',
			40,
			620,
			515,
			10,
			false,
			muted
		);
		['Petugas IT', 'Karyawan', 'HRD'].forEach((label, i) => {
			const x = 40 + 175 * i;
			text(label, x, 665, 165, 10, true, ink, 'center');
			doc
				.moveTo(x + 5, 756)
				.lineTo(x + 160, 756)
				.strokeColor(muted)
				.stroke();
			text(
				[s.officer.name, s.employee.name, 'Nama dan tanda tangan'][i],
				x,
				765,
				165,
				9,
				false,
				ink,
				'center'
			);
		});
		doc.end();
	});
}
