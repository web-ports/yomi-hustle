// Reads a Godot 3.x resource pack (.pck, or a .exe with an embedded pack),
// and builds a new pack with extra files and project settings injected.
// Nothing here copies the player's game files anywhere except into memory.
'use strict';

const WebportPck = (() => {
	const MAGIC = 0x43504447; // "GDPC"
	const enc = new TextEncoder();
	const dec = new TextDecoder();

	// Returns the Blob holding just the pack: the file itself for a .pck,
	// or the embedded pack at the end of a .exe.
	async function locatePack(file) {
		const head = new DataView(await file.slice(0, 4).arrayBuffer());
		if (head.byteLength === 4 && head.getUint32(0, true) === MAGIC) {
			return file;
		}
		// Embedded: the executable ends with <u64 pack size><"GDPC">.
		if (file.size < 12) throw new Error('This file is not a Godot game file.');
		const tail = new DataView(await file.slice(file.size - 12).arrayBuffer());
		if (tail.getUint32(8, true) !== MAGIC) {
			throw new Error('No Godot game data was found in this file. Pick the game\'s .pck file (or its .exe if there is no .pck).');
		}
		const size = Number(tail.getBigUint64(0, true));
		const start = file.size - 12 - size;
		const pack = file.slice(start, file.size - 12);
		const check = new DataView(await pack.slice(0, 4).arrayBuffer());
		if (check.getUint32(0, true) !== MAGIC) throw new Error('The game data inside this .exe could not be read.');
		return pack;
	}

	// Parses the pack header and file index.
	async function readIndex(pack) {
		let want = Math.min(pack.size, 4 << 20);
		for (;;) {
			const buf = await pack.slice(0, want).arrayBuffer();
			try {
				return parseIndex(new DataView(buf));
			} catch (e) {
				if (!(e instanceof RangeError) || want >= pack.size) throw e;
				want = Math.min(pack.size, want * 4);
			}
		}
	}

	function parseIndex(dv) {
		let p = 0;
		const u32 = () => { const v = dv.getUint32(p, true); p += 4; return v; };
		const u64 = () => { const v = Number(dv.getBigUint64(p, true)); p += 8; return v; };
		if (u32() !== MAGIC) throw new Error('Not a Godot pack.');
		const header = { format: u32(), major: u32(), minor: u32(), patch: u32() };
		if (header.format !== 1) throw new Error(`Pack format ${header.format} is not supported (this loader runs Godot 3 games).`);
		p += 16 * 4;
		const count = u32();
		const files = [];
		for (let i = 0; i < count; i++) {
			const len = u32();
			const raw = new Uint8Array(dv.buffer, dv.byteOffset + p, len);
			p += len;
			let end = raw.indexOf(0);
			if (end < 0) end = len;
			const path = dec.decode(raw.subarray(0, end));
			const offset = u64();
			const size = u64();
			p += 16; // md5
			files.push({ path, offset, size });
		}
		return { header, files };
	}

	// ---- project.binary (ECFG) ----

	function parseEcfg(bytes) {
		const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		if (dec.decode(bytes.subarray(0, 4)) !== 'ECFG') throw new Error('project.binary is not readable.');
		const count = dv.getUint32(4, true);
		let p = 8;
		const entries = [];
		for (let i = 0; i < count; i++) {
			const kl = dv.getUint32(p, true); p += 4;
			const key = dec.decode(bytes.subarray(p, p + kl)); p += kl;
			const vl = dv.getUint32(p, true); p += 4;
			const value = bytes.slice(p, p + vl); p += vl;
			entries.push({ key, value });
		}
		return entries;
	}

	function writeEcfg(entries) {
		const parts = [enc.encode('ECFG'), u32le(entries.length)];
		for (const { key, value } of entries) {
			const k = enc.encode(key);
			parts.push(u32le(k.length), k, u32le(value.length), value);
		}
		return concat(parts);
	}

	// Variant-encodes a value the way Godot 3's encode_variant does.
	function encodeVariant(v) {
		if (typeof v === 'string') {
			const s = enc.encode(v);
			const pad = (4 - (s.length % 4)) % 4;
			return concat([u32le(4), u32le(s.length), s, new Uint8Array(pad)]);
		}
		if (typeof v === 'boolean') return concat([u32le(1), u32le(v ? 1 : 0)]);
		if (Number.isInteger(v)) return concat([u32le(2), i32le(v)]);
		if (typeof v === 'number') { const b = new Uint8Array(8); const d = new DataView(b.buffer); d.setUint32(0, 3, true); d.setFloat32(4, v, true); return b; }
		throw new Error('Unsupported setting value: ' + v);
	}

	function decodeStringVariant(bytes) {
		const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		if ((dv.getUint32(0, true) & 0xff) !== 4) return null;
		const len = dv.getUint32(4, true);
		return dec.decode(bytes.subarray(8, 8 + len));
	}

	// ---- building the patched pack ----

	// patch = {
	//   files: [{ path: 'res://...', data: Uint8Array }],
	//   settings: { 'section/key': value },          // set or replace
	//   prependSettings: { 'autoload/X': value },    // set, and move to the front (autoload order)
	// }
	async function buildPatchedPack(sourceFile, patch, onInfo) {
		const pack = await locatePack(sourceFile);
		const { header, files } = await readIndex(pack);
		if (onInfo) onInfo({ header, fileCount: files.length });

		const projEntry = files.find((f) => f.path === 'res://project.binary');
		if (!projEntry) throw new Error('This pack has no project.binary, so it is not an exported game.');
		const projBytes = new Uint8Array(await pack.slice(projEntry.offset, projEntry.offset + projEntry.size).arrayBuffer());
		let ecfg = parseEcfg(projBytes);

		const setOne = (key, value, front) => {
			const encoded = value instanceof Uint8Array ? value : encodeVariant(value);
			const i = ecfg.findIndex((e) => e.key === key);
			if (i >= 0) ecfg.splice(i, 1);
			if (front) {
				// Keep non-autoload keys where they are; put this before the first autoload.
				const firstAuto = ecfg.findIndex((e) => e.key.startsWith('autoload/'));
				ecfg.splice(firstAuto < 0 ? ecfg.length : firstAuto, 0, { key, value: encoded });
			} else {
				ecfg.push({ key, value: encoded });
			}
		};
		const pre = Object.entries(patch.prependSettings || {});
		for (let i = pre.length - 1; i >= 0; i--) setOne(pre[i][0], pre[i][1], true);
		for (const [k, v] of Object.entries(patch.settings || {})) setOne(k, v, false);

		const injected = [{ path: 'res://project.binary', data: writeEcfg(ecfg) }, ...(patch.files || [])];
		const replaced = new Set();
		for (const f of injected) {
			replaced.add(f.path);
			// A .remap next to a script wins over the script itself, so drop it
			// when we replace that script with source.
			replaced.add(f.path + '.remap');
		}
		const kept = files.filter((f) => !replaced.has(f.path));

		// Layout: [header+index][original pack bytes, untouched][injected files]
		const allPaths = [...kept.map((f) => f.path), ...injected.map((f) => f.path)];
		let indexSize = 4 + 16 + 64 + 4;
		const pathBytes = allPaths.map((p) => {
			const b = enc.encode(p);
			const padded = new Uint8Array(b.length + ((4 - (b.length % 4)) % 4));
			padded.set(b);
			return padded;
		});
		for (const b of pathBytes) indexSize += 4 + b.length + 8 + 8 + 16;

		const prefixLen = indexSize;
		const injectedStart = prefixLen + pack.size;
		const prefix = new Uint8Array(prefixLen);
		const dv = new DataView(prefix.buffer);
		let p = 0;
		const w32 = (v) => { dv.setUint32(p, v, true); p += 4; };
		const w64 = (v) => { dv.setBigUint64(p, BigInt(v), true); p += 8; };
		w32(MAGIC); w32(1); w32(header.major); w32(header.minor); w32(header.patch);
		p += 64;
		w32(allPaths.length);
		let injOffset = injectedStart;
		const entries = [
			...kept.map((f) => ({ offset: prefixLen + f.offset, size: f.size })),
			...injected.map((f) => { const e = { offset: injOffset, size: f.data.length }; injOffset += f.data.length; return e; }),
		];
		entries.forEach((e, i) => {
			w32(pathBytes[i].length);
			prefix.set(pathBytes[i], p); p += pathBytes[i].length;
			w64(e.offset); w64(e.size);
			p += 16; // md5 is not checked at load
		});

		const blob = new Blob([prefix, pack, ...injected.map((f) => f.data)]);
		return { blob, header, settings: ecfg };
	}

	function readSetting(ecfg, key) {
		const e = ecfg.find((x) => x.key === key);
		return e ? decodeStringVariant(e.value) : null;
	}

	function u32le(v) { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v, true); return b; }
	function i32le(v) { const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, v, true); return b; }
	function concat(parts) {
		const out = new Uint8Array(parts.reduce((n, a) => n + a.length, 0));
		let o = 0;
		for (const a of parts) { out.set(a, o); o += a.length; }
		return out;
	}

	return { locatePack, readIndex, buildPatchedPack, readSetting, parseEcfg };
})();

if (typeof module !== 'undefined') module.exports = WebportPck;
