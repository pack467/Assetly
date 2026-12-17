import { tierNames } from '$lib/shared/schemas/license';
import { wibDay } from './cmdbService';

// PostgreSQL DATE is represented by Prisma as midnight UTC, not an instant in WIB.
export function licenseCalendar(now: Date) {
	const day = (offset: number) => {
		const d = new Date(wibDay(now) + 'T00:00:00Z');
		d.setUTCDate(d.getUTCDate() + offset);
		return d;
	};
	const today = day(0);
	const ranges = {
		'H-30': { gte: day(15), lte: day(30) },
		'H-14': { gte: day(8), lte: day(14) },
		'H-7': { gte: day(1), lte: day(7) },
		'H-0': { gte: today, lte: today },
		EXPIRED: { lt: today },
		UPCOMING: { gt: day(30) },
		PERPETUAL: null
	};
	return {
		today,
		ranges,
		tier: (expiry: Date | null) =>
			expiry && tierNames.find((k) => expiry >= ranges[k].gte && expiry <= ranges[k].lte)
	};
}
