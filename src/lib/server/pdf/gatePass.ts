import PDFDocument from 'pdfkit';

export type GatePassSnapshot = {
	companyName: string;
	documentNo: string;
	direction: 'OUT' | 'IN';
	issuedAt: string;
	timeZone: string;
	ticketId: string;
	rmaNumber: string | null;
	outDocumentNo: string | null;
	returnedFromVendorAt: string | null;
	origin: string;
	destination: string;
	vendorName: string;
	carrierName: string;
	carrierCompany: string | null;
	assetCode: string;
	assetName: string;
	serialNumber: string;
	quantity: 1;
	purpose: string;
};

export function renderGatePass(s: GatePassSnapshot, version: number) {
	if (version !== 1) throw new Error('Versi surat jalan belum didukung.');
	return new Promise<Buffer>((resolve, reject) => {
		const doc = new PDFDocument({
			size: 'A4',
			margin: 40,
			compress: false,
			info: { Title: s.documentNo, CreationDate: new Date(s.issuedAt) }
		});
		const chunks: Buffer[] = [];
		doc.on('data', (chunk) => chunks.push(chunk));
		doc.on('end', () => resolve(Buffer.concat(chunks)));
		doc.on('error', reject);
		const ink = '#162d46',
			muted = '#465e76',
			line = '#aabaca',
			teal = '#00685e';
		const width = 515;
		const date = (iso: string) =>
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
		const rule = (y: number) => doc.moveTo(40, y).lineTo(555, y).lineWidth(0.7).stroke(line);
		let y = 40;
		function header() {
			font(12, true, teal).text(s.companyName, 40, 40, { width: 330 });
			y = Math.max(75, doc.y + 18);
			font(12, true).text(s.documentNo, 375, 40, { width: 180, align: 'right' });
			rule(y - 10);
			font(19, true).text(
				'SURAT JALAN BARANG ' + (s.direction === 'OUT' ? 'KELUAR' : 'MASUK'),
				40,
				y
			);
			y += 28;
			font(10, false, muted).text('Diterbitkan ' + date(s.issuedAt), 40, y);
			y += 32;
		}
		function reserve(height: number) {
			if (y + height > 795) {
				doc.addPage();
				header();
			}
		}
		header();
		const rows = [
			['Tiket servis', s.ticketId],
			['Nomor RMA', s.rmaNumber ?? '-']
		];
		if (s.outDocumentNo) rows.push(['Surat keluar', s.outDocumentNo]);
		if (s.returnedFromVendorAt) rows.push(['Diterima', date(s.returnedFromVendorAt)]);
		rows.push(
			['Vendor', s.vendorName],
			['Asal', s.origin],
			['Tujuan', s.destination],
			['Pembawa', s.carrierName],
			['Perusahaan / kurir', s.carrierCompany ?? '-']
		);
		for (const [key, value] of rows) {
			const h = font(10).heightOfString(value, { width: 395 }) + 9;
			reserve(h);
			font(9, true, muted).text(key, 40, y, { width: 115 });
			font(10).text(value, 160, y, { width: 395 });
			y += h;
		}
		y += 15;
		const columns = [27, 85, 110, 135, 48, 110];
		const values = ['1', s.assetCode, s.assetName, s.serialNumber, String(s.quantity), s.purpose];
		const h = Math.max(
			54,
			...values.map((v, i) => font(9).heightOfString(v, { width: columns[i] - 12 }) + 20)
		);
		reserve(30 + h);
		doc.rect(40, y, width, 26).fill(ink);
		let x = 40;
		columns.forEach((w, i) => {
			const options = {
				width: w - 12,
				align: i === 0 || i === 4 ? ('center' as const) : ('left' as const)
			};
			font(9, true, 'white').text(
				['No', 'Kode Aset', 'Nama', 'Nomor Seri', 'Jumlah', 'Keperluan'][i],
				x + 6,
				y + 9,
				options
			);
			font(9).text(values[i], x + 6, y + 36, options);
			doc
				.rect(x, y + 26, w, h)
				.lineWidth(0.5)
				.stroke(line);
			x += w;
		});
		y += h + 56;
		reserve(176);
		font(11, true, teal).text('VERIFIKASI SERAH TERIMA', 40, y);
		y += 20;
		font(9, false, muted).text(
			'Cocokkan nomor seri dan jumlah barang sebelum menandatangani surat ini.',
			40,
			y
		);
		y += 24;
		['IT', 'Pembawa / Kurir', 'Security / Satpam'].forEach((role, i) => {
			const left = 40 + i * 175;
			doc.roundedRect(left, y, 165, 125, 4).lineWidth(0.7).stroke(line);
			font(10, true).text(role, left, y + 12, { width: 165, align: 'center' });
			doc
				.moveTo(left + 12, y + 80)
				.lineTo(left + 153, y + 80)
				.stroke(line);
			font(8, false, muted).text('Nama dan tanda tangan', left, y + 85, {
				width: 165,
				align: 'center'
			});
			font(9).text('Waktu  ....................... WIB', left + 12, y + 104, { width: 141 });
		});
		doc.end();
	});
}
