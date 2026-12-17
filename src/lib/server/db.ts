import { PrismaClient } from '@prisma/client';

const globalForPrisma = globalThis as unknown as {
	prisma?: PrismaClient;
};

export const prisma =
	globalForPrisma.prisma ??
	new PrismaClient({
		// Jangan cetak argumen query atau baris gagal CHECK yang dapat memuat materi sensitif.
		log: process.env.NODE_ENV === 'development' ? ['warn'] : []
	});

if (process.env.NODE_ENV !== 'production') {
	globalForPrisma.prisma = prisma;
}
