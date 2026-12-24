import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
const Module = require('module');

// The bitmap editor's backups of unsaved edits, through BitmapViewerProvider's own backup and open, with the parts of the vscode API
// they use stood in for. A backup is the image as the page gives it, serialized: a texture (volume, cube or array) comes back with all
// its slices, and a scan's spacing with it; a scan's values come back as they were, with their window; a PSD whose layers cannot be edited comes back still not to be saved over. A picture with
// layers, groups, masks, vector masks and guides goes from a real page (in headless Chrome) to a backup and back to the page, which
// gives back the same. Saved as a DDS a volume is one too; as a BMP, its slices one above another.
// (npx tsc -b first, then: TS_NODE_TRANSPILE_ONLY=1 node -r <packages>/node_modules/ts-node/register test/bitmapbackup.ts)

class Uri {
	constructor(readonly scheme: string, readonly path: string, readonly fragment = '') {}
	get fsPath()	{ return this.path; }
	with(c: {fragment?: string})	{ return new Uri(this.scheme, this.path, c.fragment ?? this.fragment); }
	toString()		{ return `${this.scheme}://${this.path}${this.fragment ? '#' + encodeURIComponent(this.fragment) : ''}`; }
	static file(p: string)	{ return new Uri('file', p); }
	static parse(s: string) {
		const m = /^(\w+):\/\/([^#]*)(?:#(.*))?$/.exec(s)!;
		return new Uri(m[1], m[2], decodeURIComponent(m[3] ?? ''));
	}
}
const vscode = {
	Uri,
	RelativePattern: class {},
	workspace: {
		fs: {
			readFile:	async (u: Uri) => new Uint8Array(fs.readFileSync(u.fsPath)),
			writeFile:	async (u: Uri, data: Uint8Array) => fs.writeFileSync(u.fsPath, data),
		},
		createFileSystemWatcher: () => ({onDidChange() {}, onDidCreate() {}, dispose() {}}),
	},
};
const stubs: Record<string, unknown> = {
	'vscode': vscode, '@isopodlabs/vscode_utils/webview': {Panel: class {}}, '@isopodlabs/vscode_utils/jsx-runtime': {},
	'./extension': {editedFiles: {sources: new Set(), changed: {fire() {}}}}, './embedded': {SCHEME: 'embedded'}, './fonts': {}, './SvgViewer': {},
};
const origLoad = Module._load;
Module._load = function (r: string, ...a: unknown[]) {
	return r in stubs ? stubs[r] : origLoad.call(this, r, ...a);
};
const {BitmapViewerProvider} = require('../out/src/BitmapViewer.js');
const {openPage, pause} = require('./pagehost');

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };
const same = (a: ArrayBuffer | ArrayBufferView, b: ArrayBuffer | ArrayBufferView) => Buffer.compare(bytes(a), bytes(b)) === 0;
const bytes = (v: ArrayBuffer | ArrayBufferView) => ArrayBuffer.isView(v) ? Buffer.from(v.buffer, v.byteOffset, v.byteLength) : Buffer.from(v);

const W = 8, H = 4;
const texture = (type: string, depth: number) => {
	const data = new Uint8ClampedArray(W * H * depth * 4);
	data.forEach((_, i) => data[i] = (i * 7 + (i >> 7)) & 255);
	return {width: W, height: H * depth, depth, type, data};
};
const token = {isCancellationRequested: false, onCancellationRequested: () => ({dispose() {}})};

// backed up as the provider does it, from what the page gives, then opened from the backup
async function roundTrip(file: string, raw: object, more: {layersNotEditable?: boolean} = {}) {
	const destination = Uri.file(path.join(os.tmpdir(), `bitmapbackup-${process.pid}`));
	const document = {uri: Uri.file(file), layersNotEditable: false, ...more};
	const provider = {getEditor: () => ({RPC: async () => raw})};
	const backup = await BitmapViewerProvider.prototype.backupCustomDocument.call(provider, document, {destination}, token);
	const size = fs.statSync(destination.fsPath).size;
	const doc = await BitmapViewerProvider.prototype.openCustomDocument.call({pending: new Map(), reloadDocument() {}}, Uri.file(file), {backupId: backup.id});
	const pixels = await doc.image.getPixels({plane: 'RGBA'});
	fs.unlinkSync(destination.fsPath);
	return {doc, pixels, size};
}

(async () => {
	// a scan (whose document is its DICOMDIR): a volume of its slices, and its spacing
	{
		const raw = {...texture('3d', 3), spacing: [0.5, 0.5, 2]};
		const {doc, pixels} = await roundTrip('/scans/DICOMDIR', raw);
		check(doc.image.type === '3d' && doc.image.depth === 3 && doc.image.width === W && doc.image.height === H, `a volume comes back a volume of 3 slices of ${W} x ${H} (${doc.image.type}, ${doc.image.depth}, ${doc.image.width} x ${doc.image.height})`);
		check(same(pixels.pixels, raw.data), 'with the same pixels');
		check(doc.spacing?.join() === '0.5,0.5,2', `and the scan's spacing (${doc.spacing})`);

		BitmapViewerProvider.provider = {getEditor: () => ({RPC: async () => raw})};
		const bitmap = require('@isopodlabs/binary_bitmaps');
		const saved = (ext: string) => {
			const file = path.join(os.tmpdir(), `bitmapbackup-${process.pid}${ext}`);
			return doc.write(Uri.file(file), token).then(() => (data => (fs.unlinkSync(file), data))(new Uint8Array(fs.readFileSync(file))));
		};
		const dds = bitmap.DDS.load(await saved('.dds'));
		check(dds.type === '3d' && dds.depth === 3 && dds.height === H, `saved as a DDS it is a volume of 3 slices (${dds.type}, ${dds.depth}, ${dds.height} high)`);
		check(same((await dds.getPixels({plane: 'RGBA'})).pixels, raw.data), 'with the same pixels');
		const bmp = bitmap.BMP.load(await saved('.bmp'));
		check(bmp.width === W && bmp.height === H * 3, `saved as a BMP it is its slices one above another (${bmp.width} x ${bmp.height})`);
	}
	// a scan as values: they come back as they were, with the window they were seen through and their units; as colour, grey through it
	{
		const values = Float32Array.from({length: W * H * 3}, (_, i) => i * 10 - 500);
		const raw = {width: W, height: H * 3, depth: 3, type: '3d', channels: 1, data: values, values: {measured: true, window: {min: -200, max: 200}, units: 'HU'}, spacing: [0.5, 0.5, 2]};
		const {doc, pixels} = await roundTrip('/scans/DICOMDIR', raw);
		const V = doc.image.planes.V, back = (await doc.image.getPixels({plane: 'V', array: V?.array})).pixels;
		check(V?.units === 'HU' && V.window?.min === -200 && V.window.max === 200 && same(back, values), `values come back as they were, with their window and units (${V?.units}, ${JSON.stringify(V?.window)})`);
		const grey = (v: number) => Math.min(255, Math.max(0, Math.round((v + 200) * 255 / 400)));
		const at = [0, 30, 60, 90];
		check(at.every(i => pixels.pixels[i * 4] === grey(values[i])), `and as colour they are grey through it (${at.map(i => pixels.pixels[i * 4])})`);
	}
	// a cube and an array, the same
	for (const [type, depth] of [['cube', 6], ['2d-array', 4]] as const) {
		const raw = texture(type, depth);
		const {doc, pixels} = await roundTrip(`/textures/a.tga`, raw);
		check(doc.image.type === type && doc.image.depth === depth, `a ${type} comes back one (${doc.image.type}, ${doc.image.depth})`);
		check(same(pixels.pixels, raw.data), `with the same pixels`);
		check(doc.spacing === undefined, 'and no spacing');
	}
	// a plain picture
	{
		const raw = {...texture('2d', 1), type: undefined, depth: undefined};
		const {doc, pixels} = await roundTrip('/pictures/a.bmp', raw);
		check(doc.image.type === '2d' && !doc.layers && same(pixels.pixels, raw.data), `a picture comes back with the same pixels and no layers`);
		// (one big enough to be worth compressing: a gradient)
		const big = new Uint8ClampedArray(512 * 512 * 4).map((_, i) => i & 3 ? (i >> 2) & 255 : 255);
		const {size} = await roundTrip('/pictures/a.bmp', {width: 512, height: 512, data: big});
		check(size < big.byteLength / 10, `and a backup is compressed (${size} bytes for ${big.byteLength})`);
	}
	// a PSD shown flat because its layers cannot be edited is still not to be saved over
	{
		const {doc} = await roundTrip('/pictures/a.psd', {...texture('2d', 1), type: '2d', depth: undefined}, {layersNotEditable: true});
		check(doc.layersNotEditable === true, 'a PSD whose layers cannot be edited comes back still not to be saved over');
	}

	//-------------------------------------------------------------------------
	// a picture with layers, from the page and back to it
	//-------------------------------------------------------------------------

	const problems: string[] = [], waiting = new Map<number, (r: any) => void>();
	let ready!: () => void;
	const readyP = new Promise<void>(r => ready = r);
	const view = await openPage({
		script: 'bitmap/bitmap.js', width: 500, height: 400, bitmap: true,
		problems: (m: string) => m.includes('HALF_FLOAT') || m.includes('willReadFrequently') || problems.push(m),
		host: (m: any) => {
			if ('resultId' in m)
				waiting.get(m.resultId)?.(m.result);
			else if (m.command === 'ready')
				ready();
		},
	});
	try {
		await readyP;
		const {send} = view;
		let rid = 100;
		const getRaw = async (): Promise<any> => {
			const id = ++rid;
			const got = new Promise(r => waiting.set(id, r));
			await send({command: 'getTexture', type: 'image/x-rgba', requestId: id});
			return got;
		};
		// what VS Code would carry: the page's buffers (which the host gives as Buffers) as ArrayBuffers to the extension, and the
		// extension's ArrayBuffers as arrays to the page (which the host carries only as views)
		const deep = (v: any, f: (v: any) => any): any => { const w = f(v); return w !== v ? w : Array.isArray(v) ? v.map(x => deep(x, f)) : v && typeof v === 'object' && !ArrayBuffer.isView(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x, f)])) : v; };
		const toExtension	= (v: any) => deep(v, x => Buffer.isBuffer(x) ? new Uint8Array(x) : x);	// (VS Code carries typed arrays as they are)
		const toPage		= (v: any) => deep(v, x => x instanceof ArrayBuffer ? new Uint8Array(x) : x);
		// for comparing: every buffer as its bytes in hex
		const text = (v: any) => JSON.stringify(deep(v, x => x instanceof ArrayBuffer || ArrayBuffer.isView(x) ? bytes(x).toString('hex') : x));

		const filled = (w: number, h: number, c: number[]) => { const d = new Uint8ClampedArray(w * h * 4); for (let i = 0; i < w * h; i++) d.set(c, i * 4); return d; };
		const lay = (name: string, left: number, top: number, w: number, h: number, c: number[], more = {}) => ({name, left, top, width: w, height: h, opacity: 1, visible: true, blend: 'norm', data: filled(w, h, c), ...more});
		const empty = (name: string, blocks: any) => ({...lay(name, 0, 0, 0, 0, [0, 0, 0, 0]), blocks});
		const knot = (x: number, y: number) => ({selector: 2, before: {y: y / 80, x: x / 100}, anchor: {y: y / 80, x: x / 100}, after: {y: y / 80, x: x / 100}});
		const vmsk = {key: 'vmsk', version: 3, flags: 0, paths: [
			{selector: 6, reserved: new Uint8Array(24)},
			{selector: 8, initialFill: 0, reserved: new Uint8Array(22)},
			{selector: 0, count: 4, operation: 1, shape: 0, reserved: new Uint8Array(18)},
			knot(55, 10), knot(90, 10), knot(90, 70), knot(55, 70),
		]};
		const leftHalf = {left: 30, top: 25, width: 20, height: 30, default: 0, disabled: false, inverted: false, data: new Uint8Array(20 * 30).fill(255)};

		// white; a group of a red square with a mask over its left half, at 0.6, multiplied; and a blue one with a vector mask
		await send({command: 'load', image: {data: filled(100, 80, [255, 255, 255, 255]), width: 100, height: 80, guides: [{at: 20, horizontal: true}, {at: 75, horizontal: false}], layers: [
			lay('back', 0, 0, 100, 80, [255, 255, 255, 255]),
			empty('</Layer group>', {lsct: {key: 'lsct', type: 3}}),
			lay('square', 30, 25, 40, 30, [255, 0, 0, 255], {mask: leftHalf, opacity: 0.6, blend: 'mul '}),
			empty('group', {lsct: {key: 'lsct', type: 1, blend: {key: 'norm'}}}),
			lay('blue', 50, 5, 45, 70, [0, 0, 255, 255], {blocks: {vmsk}}),
		]}});
		await pause(700);
		const before = toExtension(await getRaw());
		check(before.layers?.length === 5, `the page has the picture's layers (${before.layers?.map((l: any) => l.name).join(', ')})`);

		const {doc, size} = await roundTrip('/pictures/a.psd', before);
		check(doc.layers?.length === 5 && doc.guides?.length === 2, `they come back from the backup, with the guides (${doc.layers?.length} layers, ${doc.guides?.length} guides, ${size} bytes)`);
		check(same((await doc.image.getPixels({plane: 'RGBA'})).pixels, before.data), 'and the picture they make');

		// as the viewer's upload sends a picture to its page
		const result = await doc.image.getPixels({plane: 'RGBA'});
		await send(toPage({command: 'load', image: {width: result.width, height: result.height, data: new Uint8ClampedArray(result.pixels), channels: 4, layers: doc.layers, guides: doc.guides}}));
		await pause(700);
		const after = toExtension(await getRaw());
		check(text(after) === text(before), 'the page given it back has the same layers, masks, blocks, guides and pixels');
		check(problems.length === 0, `with no problems on the page${problems.length ? ': ' + problems.join('; ') : ''}`);
	} finally {
		await view.close();
	}

	console.log(bad ? `${bad} failed` : 'all ok');
	process.exit(bad ? 1 : 0);
})();
