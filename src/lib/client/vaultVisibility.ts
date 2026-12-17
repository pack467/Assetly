// Respons lama tidak boleh membuka kembali dialog setelah kehilangan fokus atau navigasi.
export function vaultVisibility(clear: () => void) {
	let generation = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	function hide() {
		generation++;
		clearTimeout(timer);
		clear();
	}
	return {
		hide,
		begin() {
			hide();
			return generation;
		},
		show(ticket: number, display: () => void) {
			if (ticket !== generation) return;
			generation++;
			timer = setTimeout(hide, 30000);
			display();
		},
		listen(win: EventTarget, doc: EventTarget) {
			win.addEventListener('blur', hide);
			win.addEventListener('pagehide', hide);
			doc.addEventListener('visibilitychange', hide);
			return () => {
				win.removeEventListener('blur', hide);
				win.removeEventListener('pagehide', hide);
				doc.removeEventListener('visibilitychange', hide);
				hide();
			};
		}
	};
}
