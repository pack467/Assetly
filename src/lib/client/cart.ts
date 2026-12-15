import {
	getOfflineQueueStorage,
	type OfflineQueueItem,
	type OfflineQueueStorage,
	type PendingEvidencePayload
} from '$lib/client/offlineQueue';
import { enqueueOfflineOperation } from '$lib/client/syncManager';

export const CART_SESSION_KEY = 'itam_borrow_cart_v1';

export interface CartAccessoryCheck {
	name: string;
	quantity: number;
	outOk: boolean;
}

export interface BorrowCartItem {
	assetId: string;
	code: string;
	name: string;
	requiresApproval: boolean;
	accessoryChecks: CartAccessoryCheck[];
	photoBase64: string | null;
	photoTakenAt: string | null;
}

export interface AddCartItemInput {
	assetId: string;
	code: string;
	name: string;
	requiresApproval: boolean;
	accessories?: Array<{ name: string; quantity: number }>;
	photoBase64?: string | null;
	photoTakenAt?: string | null;
}

export interface CartCheckoutInput {
	userId?: string | null;
	purpose: string;
	purposeNote?: string | null;
	expectedReturnAt: string;
	gpsAvailable: boolean;
	latitude: number | null;
	longitude: number | null;
	accuracyM: number | null;
	isMockLocation: boolean;
	locationId: string | null;
}

type CartListener = () => void;
const cartListeners = new Set<CartListener>();
let memoryCart: BorrowCartItem[] = [];

function notifyCartChanged(): void {
	for (const listener of cartListeners) {
		try {
			listener();
		} catch {
			// Abaikan error listener UI
		}
	}
}

export function subscribeCart(listener: CartListener): () => void {
	cartListeners.add(listener);
	return () => {
		cartListeners.delete(listener);
	};
}

function readPersistedCart(): BorrowCartItem[] {
	if (typeof window !== 'undefined' && window.sessionStorage) {
		try {
			const raw = window.sessionStorage.getItem(CART_SESSION_KEY);
			if (raw) {
				const parsed = JSON.parse(raw);
				if (Array.isArray(parsed)) {
					memoryCart = parsed as BorrowCartItem[];
					return JSON.parse(JSON.stringify(memoryCart)) as BorrowCartItem[];
				}
			}
		} catch {
			// Fallback ke memori
		}
	}
	return JSON.parse(JSON.stringify(memoryCart)) as BorrowCartItem[];
}

function writePersistedCart(items: BorrowCartItem[]): void {
	const cloned = JSON.parse(JSON.stringify(items)) as BorrowCartItem[];
	memoryCart = cloned;
	if (typeof window !== 'undefined' && window.sessionStorage) {
		try {
			window.sessionStorage.setItem(CART_SESSION_KEY, JSON.stringify(cloned));
		} catch {
			// Abaikan bila sessionStorage penuh
		}
	}
	notifyCartChanged();
}

export function getCartItems(): BorrowCartItem[] {
	return readPersistedCart();
}

export function addCartItem(input: AddCartItemInput): {
	added: boolean;
	reason?: string;
	items: BorrowCartItem[];
} {
	const current = readPersistedCart();
	if (current.some((item) => item.assetId === input.assetId)) {
		return {
			added: false,
			reason: `Barang ${input.code} sudah ada di dalam keranjang.`,
			items: current
		};
	}

	const nextItem: BorrowCartItem = {
		assetId: input.assetId,
		code: input.code,
		name: input.name,
		requiresApproval: Boolean(input.requiresApproval),
		accessoryChecks: (input.accessories ?? []).map((acc) => ({
			name: acc.name,
			quantity: acc.quantity ?? 1,
			outOk: true
		})),
		photoBase64: input.photoBase64 ?? null,
		photoTakenAt: input.photoTakenAt ?? null
	};

	const next = [...current, nextItem];
	writePersistedCart(next);
	return { added: true, items: next };
}

export function removeCartItem(assetId: string): BorrowCartItem[] {
	const next = readPersistedCart().filter((item) => item.assetId !== assetId);
	writePersistedCart(next);
	return next;
}

export function setCartItemPhoto(
	assetId: string,
	photo: { imageBase64: string; takenAtDevice: string }
): BorrowCartItem[] {
	const next = readPersistedCart().map((item) =>
		item.assetId === assetId
			? {
					...item,
					photoBase64: photo.imageBase64,
					photoTakenAt: photo.takenAtDevice
				}
			: item
	);
	writePersistedCart(next);
	return next;
}

export function setCartItemAccessoryCheck(
	assetId: string,
	checkIndex: number,
	outOk: boolean
): BorrowCartItem[] {
	const next = readPersistedCart().map((item) => {
		if (item.assetId !== assetId) return item;
		const checks = item.accessoryChecks.map((c, idx) => (idx === checkIndex ? { ...c, outOk } : c));
		return { ...item, accessoryChecks: checks };
	});
	writePersistedCart(next);
	return next;
}

export function clearCart(): void {
	memoryCart = [];
	if (typeof window !== 'undefined' && window.sessionStorage) {
		try {
			window.sessionStorage.removeItem(CART_SESSION_KEY);
		} catch {
			// Abaikan
		}
	}
	notifyCartChanged();
}

/**
 * Mengantrekan peminjaman keranjang multi-barang ke antrean offline lokal HP (S-11 & Bagian 8.1):
 * Setiap barang di keranjang wajib memiliki foto bukti kamera tersendiri (1 foto unik per LoanItem).
 */
export async function enqueueCartCheckoutOperation(
	input: CartCheckoutInput,
	storage: OfflineQueueStorage = getOfflineQueueStorage()
): Promise<OfflineQueueItem> {
	const items = readPersistedCart();
	if (items.length === 0) {
		throw new Error('Keranjang peminjaman masih kosong. Tambahkan minimal satu barang.');
	}

	const missingPhoto = items.find((item) => !item.photoBase64 || !item.photoTakenAt);
	if (missingPhoto) {
		throw new Error(
			`Barang ${missingPhoto.code} (${missingPhoto.name}) belum memiliki foto bukti kamera.`
		);
	}

	if (!input.gpsAvailable && !input.locationId) {
		throw new Error(
			'Karena GPS tidak tersedia, Anda wajib memilih Lokasi Resmi dari daftar (BR-06).'
		);
	}

	const pendingEvidences: PendingEvidencePayload[] = items.map((item, idx) => ({
		purpose: 'CHECKOUT',
		captureSource: 'CAMERA',
		takenAtDevice: item.photoTakenAt!,
		gpsAvailable: input.gpsAvailable,
		latitude: input.gpsAvailable ? input.latitude : null,
		longitude: input.gpsAvailable ? input.longitude : null,
		accuracyM: input.gpsAvailable ? input.accuracyM : null,
		isMockLocation: input.isMockLocation,
		locationId: input.locationId || null,
		imageBase64: item.photoBase64!,
		mimeType: 'image/jpeg',
		targetItemIndex: idx,
		targetField: 'checkoutEvidenceId'
	}));

	const codesSummary = items.map((i) => i.code).join(', ');
	const queued = await enqueueOfflineOperation(
		{
			userId: input.userId,
			type: 'LOAN_CREATE',
			label: `Pinjam Keranjang (${items.length} barang: ${codesSummary})`,
			assetCode: items[0].code,
			assetName: `${items.length} barang (${codesSummary})`,
			payload: {
				purpose: input.purpose.trim(),
				purposeNote: input.purposeNote?.trim() || null,
				expectedReturnAt: new Date(input.expectedReturnAt).toISOString(),
				items: items.map((item) => ({
					assetId: item.assetId,
					accessoryChecks: item.accessoryChecks
				}))
			},
			pendingEvidence: null,
			pendingEvidences
		},
		storage
	);

	clearCart();
	return queued;
}
