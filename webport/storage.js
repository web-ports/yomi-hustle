// Keeps the player's game file in this browser (IndexedDB), so it only has
// to be picked once.
'use strict';

const WebportStorage = (() => {
	const DB = 'yomi-webport';
	const STORE = 'files';

	function open() {
		return new Promise((resolve, reject) => {
			const req = indexedDB.open(DB, 1);
			req.onupgradeneeded = () => req.result.createObjectStore(STORE);
			req.onsuccess = () => resolve(req.result);
			req.onerror = () => reject(req.error);
		});
	}

	async function tx(mode, fn) {
		const db = await open();
		return new Promise((resolve, reject) => {
			const t = db.transaction(STORE, mode);
			const store = t.objectStore(STORE);
			let result;
			Promise.resolve(fn(store)).then((r) => { result = r; });
			t.oncomplete = () => { db.close(); resolve(result); };
			t.onerror = () => { db.close(); reject(t.error); };
			t.onabort = () => { db.close(); reject(t.error || new Error('Browser storage refused the file (it may be full).')); };
		});
	}

	const req = (r) => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });

	return {
		async saveGame(file) {
			if (navigator.storage && navigator.storage.persist) {
				try { await navigator.storage.persist(); } catch (e) { /* optional */ }
			}
			// Store as a Blob copy so it survives the file picker going away.
			const blob = new Blob([await file.arrayBuffer()]);
			await tx('readwrite', (s) => {
				s.put(blob, 'game');
				s.put({ name: file.name, size: file.size, saved: Date.now() }, 'game-meta');
			});
		},
		async getGame() {
			return tx('readonly', (s) => req(s.get('game')));
		},
		async getGameMeta() {
			return tx('readonly', (s) => req(s.get('game-meta')));
		},
		async clearGame() {
			await tx('readwrite', (s) => { s.delete('game'); s.delete('game-meta'); });
		},
	};
})();
