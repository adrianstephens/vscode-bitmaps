import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
const Module = require('module');

// A DDS of blocks (BC1-BC7) in the bitmap editor, through BitmapViewer.tsx's document with the parts of the vscode API it uses stood
// in for, and a real page (in headless Chrome). Opened, the document keeps the file's format and levels, and the page is sent its
// first level's blocks, which it shows decoded. Saved, the page makes the picture blocks of that format again, with as many levels;
// Save As offers the formats, the document's own first (BC1 chosen: all the levels; uncompressed: no blocks), and what is chosen is
// how it is saved from then on; a backup keeps it too.
// (npx tsc -b first, then: TS_NODE_TRANSPILE_ONLY=1 npx ts-node test/ddsblocks.ts)

class Uri {
	constructor(readonly scheme: string, readonly path: string, readonly fragment = '') {}
	get fsPath()	{ return this.path; }
	get query()		{ return ''; }
	toString()		{ return `${this.scheme}://${this.path}`; }
	static file(p: string)	{ return new Uri('file', p); }
	static parse(s: string)	{ return new Uri('file', s.replace(/^\w+:\/\//, '')); }
}
let pick: (items: {label: string, description: string}[]) => {label: string} | undefined = () => undefined;
let offered: {label: string, description: string}[] = [];
const vscode = {
	Uri,
	RelativePattern: class {},
	CancellationError: class extends Error {},
	window: {showQuickPick: async (items: {label: string, description: string}[]) => (offered = items, pick(items))},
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
const {DDS} = require('@isopodlabs/binary_bitmaps');
const {openPage, pause} = require('./pagehost');

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };
const token = {isCancellationRequested: false, onCancellationRequested: () => ({dispose() {}})};
const tmp = (name: string) => path.join(os.tmpdir(), `ddsblocks-${process.pid}-${name}`);

const S = 64;
// a picture of soft colour, with alpha across it
const picture = new Uint8ClampedArray(S * S * 4).map((_, i) => {
	const x = (i >> 2) % S, y = Math.floor((i >> 2) / S);
	return [x * 4, y * 4, (x + y) * 2, 128 + x * 2][i & 3];
});
const psnr = (a: ArrayLike<number>, b: ArrayLike<number>) => {
	let sum = 0;
	for (let i = 0; i < a.length; i++)
		sum += (a[i] - b[i]) ** 2;
	return 10 * Math.log10(255 * 255 / (sum / a.length));
};

(async () => {
	const problems: string[] = [], waiting = new Map<number, (r: any) => void>();
	let ready!: () => void;
	const readyP = new Promise<void>(r => ready = r);
	const view = await openPage({
		script: 'bitmap/bitmap.js', width: 400, height: 300, bitmap: true,
		problems: (m: string) => m.includes('willReadFrequently') || problems.push(m),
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
		// the page's buffers (which the host gives as Buffers) as VS Code gives them to the extension: as typed arrays
		const deep = (v: any): any => Buffer.isBuffer(v) ? new Uint8Array(v) : Array.isArray(v) ? v.map(deep) : v && typeof v === 'object' && !ArrayBuffer.isView(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)])) : v;
		const rpc = async (message: object): Promise<any> => {
			const id = ++rid, got = new Promise(r => waiting.set(id, r));
			await send({...message, requestId: id});
			return deep(await got);
		};
		BitmapViewerProvider.provider = {getEditor: () => ({RPC: rpc})};

		// a BC7 DDS with all its levels (made on the page, as its blocks.ts is tested to make them)
		await send({command: 'load', image: {data: picture, width: S, height: S}});
		await pause(300);
		const made = await rpc({command: 'getBlocks', format: 'BC7_UNORM', levels: 0});
		const file = tmp('a.dds');
		fs.writeFileSync(file, DDS.saveBlocks(made));

		const doc = await BitmapViewerProvider.prototype.openCustomDocument.call({pending: new Map(), reloadDocument() {}}, Uri.file(file), {});
		check(doc.blocks?.format === 'BC7_UNORM' && doc.blocks.levels === 7, `opened, the document keeps the file's format and levels (${JSON.stringify(doc.blocks)})`);

		// as the viewer's upload sends a DDS of blocks
		const blocks = doc.image.blocks;
		await send({command: 'load', image: {...blocks, mips: [blocks.mips[0].slice()]}});
		await pause(500);
		const shown = await rpc({command: 'getTexture', type: 'image/x-rgba'});
		const db = psnr(shown.data, picture);
		check(shown.width === S && shown.height === S && db > 40, `the page is sent its blocks, and shows them decoded (${db.toFixed(1)} dB from the picture)`);

		const saved = (data: Uint8Array) => DDS.load(data);
		// saved: blocks of the same format, as many levels
		await doc.write(Uri.file(file), token);
		const again = saved(new Uint8Array(fs.readFileSync(file)));
		check(again.blocks?.format === 'BC7_UNORM' && again.blocks.mips.length === 7, `saved, it is ${again.blocks?.format} again, of ${again.blocks?.mips.length} levels`);
		const level0 = await rpc({command: 'getBlocks', format: 'BC7_UNORM', levels: 1});
		check(Buffer.compare(Buffer.from(again.blocks.mips[0]), Buffer.from(level0.mips[0])) === 0, 'its first level what the page makes of the picture');

		// Save As: the formats offered, the document's own first; BC1 chosen
		const other = tmp('b.dds');
		pick = items => items.find(i => i.label.startsWith('BC1'));
		await doc.write(Uri.file(other), token, true);
		const bc1 = saved(new Uint8Array(fs.readFileSync(other)));
		check(offered[0]?.label === 'BC7' && offered.some(i => i.label === 'Uncompressed'), `Save As offers the formats, the document's own first (${offered.map(i => i.label).join(', ')})`);
		check(bc1.blocks?.format === 'BC1_UNORM' && bc1.blocks.mips.length === 7 && String.fromCharCode(...fs.readFileSync(other).subarray(84, 88)) === 'DXT1', `BC1 chosen, it is written as DXT1 with all its levels (${bc1.blocks?.format}, ${bc1.blocks?.mips.length})`);
		check(doc.blocks?.format === 'BC1_UNORM', `and is how the document is saved from then on (${doc.blocks?.format})`);

		// a backup keeps it
		const destination = Uri.file(tmp('backup'));
		const backup = await BitmapViewerProvider.prototype.backupCustomDocument.call({getEditor: () => ({RPC: rpc})}, doc, {destination}, token);
		const restored = await BitmapViewerProvider.prototype.openCustomDocument.call({pending: new Map(), reloadDocument() {}}, Uri.file(file), {backupId: backup.id});
		check(restored.blocks?.format === 'BC1_UNORM' && restored.blocks.levels === 0, `a backup keeps it (${JSON.stringify(restored.blocks)})`);

		// uncompressed chosen: no blocks
		pick = items => items.find(i => i.label === 'Uncompressed');
		await doc.write(Uri.file(other), token, true);
		const plain = saved(new Uint8Array(fs.readFileSync(other)));
		check(!plain.blocks && doc.blocks === undefined, `uncompressed chosen, it has no blocks (${plain.format ?? 'masks'})`);

		// none chosen: nothing written
		pick = () => undefined;
		const before = fs.statSync(other).mtimeMs;
		const refused = await doc.write(Uri.file(other), token, true).then(() => '', (e: Error) => e.constructor.name);
		check(refused === 'CancellationError' && fs.statSync(other).mtimeMs === before, `none chosen, nothing is written (${refused})`);

		for (const f of [file, other, destination.fsPath])
			fs.rmSync(f, {force: true});
		check(problems.length === 0, `with no problems on the page${problems.length ? ': ' + problems.join('; ') : ''}`);
	} finally {
		await view.close();
	}
	console.log(bad ? `${bad} failed` : 'all ok');
	process.exit(bad ? 1 : 0);
})();
