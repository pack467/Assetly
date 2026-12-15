import { Capacitor } from '@capacitor/core';
import { Geolocation, type PositionOptions } from '@capacitor/geolocation';

export interface AcquiredGpsReading {
	gpsAvailable: boolean;
	latitude: number | null;
	longitude: number | null;
	accuracyM: number | null;
	isMockLocation: boolean;
	mockSignalAvailable: boolean;
}

interface NativeMockPositionPayload {
	coords?: {
		latitude?: unknown;
		longitude?: unknown;
		accuracy?: unknown;
		mocked?: unknown;
		isMockLocation?: unknown;
		isFromMockProvider?: unknown;
	};
	mocked?: unknown;
	isMockLocation?: unknown;
	isFromMockProvider?: unknown;
}

interface CustomNativeMockLocationBridge {
	getCurrentPosition?: (options?: PositionOptions) => Promise<NativeMockPositionPayload>;
	isLastLocationMocked?: () => boolean | Promise<boolean>;
}

function isNativeRuntime(): boolean {
	try {
		if (Capacitor.isNativePlatform()) return true;
	} catch {
		// Abaikan bila dipanggil di lingkungan SSR/Node tanpa window
	}
	if (typeof window !== 'undefined') {
		const winCap = (
			window as unknown as {
				Capacitor?: { isNativePlatform?: () => boolean };
			}
		).Capacitor;
		return Boolean(winCap?.isNativePlatform?.());
	}
	return false;
}

function getCustomMockBridge(): CustomNativeMockLocationBridge | null {
	if (typeof window === 'undefined') return null;
	const win = window as unknown as {
		ItamAndroidLocation?: CustomNativeMockLocationBridge;
		Capacitor?: {
			Plugins?: {
				ItamMockLocation?: CustomNativeMockLocationBridge;
			};
		};
	};
	return win.Capacitor?.Plugins?.ItamMockLocation ?? win.ItamAndroidLocation ?? null;
}

function extractMockFlag(
	rawPos: unknown,
	bridgeFlag?: boolean | null
): { isMockLocation: boolean; mockSignalAvailable: boolean } {
	if (typeof bridgeFlag === 'boolean') {
		return { isMockLocation: bridgeFlag, mockSignalAvailable: true };
	}
	if (rawPos && typeof rawPos === 'object') {
		const p = rawPos as NativeMockPositionPayload;
		const candidates: unknown[] = [
			p.isMockLocation,
			p.mocked,
			p.isFromMockProvider,
			p.coords?.isMockLocation,
			p.coords?.mocked,
			p.coords?.isFromMockProvider
		];
		for (const val of candidates) {
			if (typeof val === 'boolean') {
				return { isMockLocation: val, mockSignalAvailable: true };
			}
		}
	}
	return { isMockLocation: false, mockSignalAvailable: false };
}

/**
 * Mengambil satu pembacaan titik GPS (bukan pelacakan terus-menerus — Bagian 7.1 & 9.3):
 * - Di APK native Capacitor: memprioritaskan plugin bridge `ItamMockLocation` (bila tersedia di shell Android
 *   untuk meneruskan `Location.isMock()` / `isFromMockProvider()`), lalu `@capacitor/geolocation`.
 * - Di browser web: menggunakan W3C `navigator.geolocation.getCurrentPosition`.
 * - Keterbatasan `@capacitor/geolocation@7.0.0` dan browser web yang tidak meneruskan flag mock OS
 *   didokumentasikan secara resmi pada `docs/DEVIATIONS.md` Bagian 6 (T-02).
 */
export async function acquireSingleGpsPosition(
	options: PositionOptions = {
		enableHighAccuracy: true,
		timeout: 8000,
		maximumAge: 30000
	}
): Promise<AcquiredGpsReading | null> {
	const customBridge = getCustomMockBridge();

	if (isNativeRuntime()) {
		try {
			if (customBridge?.getCurrentPosition) {
				const bridgePos = await customBridge.getCurrentPosition(options);
				const lat = Number(bridgePos?.coords?.latitude);
				const lng = Number(bridgePos?.coords?.longitude);
				const acc = Number(bridgePos?.coords?.accuracy ?? 0);
				if (Number.isFinite(lat) && Number.isFinite(lng)) {
					const extraFlag =
						typeof customBridge.isLastLocationMocked === 'function'
							? await customBridge.isLastLocationMocked()
							: null;
					const mock = extractMockFlag(bridgePos, extraFlag);
					return {
						gpsAvailable: true,
						latitude: lat,
						longitude: lng,
						accuracyM: Number.isFinite(acc) ? acc : null,
						isMockLocation: mock.isMockLocation,
						mockSignalAvailable: mock.mockSignalAvailable
					};
				}
			}

			const capPos = await Geolocation.getCurrentPosition(options);
			const extraFlag =
				typeof customBridge?.isLastLocationMocked === 'function'
					? await customBridge.isLastLocationMocked()
					: null;
			const mock = extractMockFlag(capPos, extraFlag);
			return {
				gpsAvailable: true,
				latitude: capPos.coords.latitude,
				longitude: capPos.coords.longitude,
				accuracyM: capPos.coords.accuracy,
				isMockLocation: mock.isMockLocation,
				mockSignalAvailable: mock.mockSignalAvailable
			};
		} catch {
			return {
				gpsAvailable: false,
				latitude: null,
				longitude: null,
				accuracyM: null,
				isMockLocation: false,
				mockSignalAvailable: false
			};
		}
	}

	if (typeof navigator === 'undefined' || !navigator.geolocation) {
		return null;
	}

	return new Promise<AcquiredGpsReading>((resolve) => {
		navigator.geolocation.getCurrentPosition(
			async (pos) => {
				const extraFlag =
					typeof customBridge?.isLastLocationMocked === 'function'
						? await customBridge.isLastLocationMocked()
						: null;
				const mock = extractMockFlag(pos, extraFlag);
				resolve({
					gpsAvailable: true,
					latitude: pos.coords.latitude,
					longitude: pos.coords.longitude,
					accuracyM: pos.coords.accuracy,
					isMockLocation: mock.isMockLocation,
					mockSignalAvailable: mock.mockSignalAvailable
				});
			},
			() => {
				resolve({
					gpsAvailable: false,
					latitude: null,
					longitude: null,
					accuracyM: null,
					isMockLocation: false,
					mockSignalAvailable: false
				});
			},
			options
		);
	});
}
