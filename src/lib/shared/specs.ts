export const specs = {
	cpu: 'CPU',
	ramGb: 'RAM (GB)',
	ramType: 'Tipe RAM',
	storageGb: 'Penyimpanan (GB)',
	storageType: 'Tipe penyimpanan',
	os: 'Sistem operasi',
	osEdition: 'Edisi OS',
	hostname: 'Hostname',
	macAddress: 'Alamat MAC',
	warrantyStartsAt: 'Mulai garansi',
	warrantyExpiresAt: 'Akhir garansi'
};
export const wibDate = (value: string) =>
	new Date(new Date(value).getTime() + 7 * 3600000).toISOString().slice(0, 10);
