// Run: npx tsc -b, then node test/scadwatch.js
// a .scad in the mesh viewer host, field drawn: changes to a file it includes, a rename over it, a missing include appearing, and unsaved
// edits to an included file open in an editor (then saved, or closed unsaved) each remake it; and an image texture() reads, open in the
// bitmap editor (the real host, with a stand-in page answering for its pixels), remakes it as it is edited, undone, saved and closed
const fs = require('fs'), path = require('path'), os = require('os'), zlib = require('zlib'), Module = require('module');
const ROOT = path.resolve(__dirname, '..');
let failed = 0;
const check = (ok, what) => { console.log(ok ? 'ok  ' : 'FAIL', what); failed += !ok; };
const anything = new Proxy(function () {}, {get: (_, k) => k === '__esModule' ? true : k === 'then' ? undefined : anything, apply: () => anything, construct: () => anything});
class Uri {
	constructor(scheme, p) { this.scheme = scheme; this.path = p; }
	get fsPath() { return this.path; }
	toString() { return `${this.scheme}://${this.path}`; }
	static file(p) { return new Uri('file', p); }
	static parse(s) { const m = /^([\w-]+):\/\/(.*)$/.exec(s); return m ? new Uri(m[1], m[2]) : new Uri("file", s); }
	with() { return this; }
	static joinPath(u, ...p) { return new Uri(u.scheme, path.join(u.path, ...p)); }
}
class RelativePattern { constructor(base, pattern) { this.base = base; this.pattern = pattern; } }
let watchers = 0;
// the documents open in editors, and those listening for edits and closes
const textDocuments = [], changed = new Set(), closed = new Set(), bitmapEdits = [];
const listen = (set, f) => { set.add(f); return {dispose: () => set.delete(f)}; };
const createFileSystemWatcher = (pat) => {
	const dir = typeof pat.base === 'string' ? pat.base : pat.base.fsPath, name = pat.pattern, h = {change: [], create: [], delete: []};
	let there = fs.existsSync(path.join(dir, name));
	const w = fs.watch(dir, (_e, f) => { if (f !== name) return; const now = fs.existsSync(path.join(dir, name)); (now ? there ? h.change : h.create : h.delete).forEach(f => f()); there = now; });
	++watchers;
	return {onDidChange: f => h.change.push(f), onDidCreate: f => h.create.push(f), onDidDelete: f => h.delete.push(f), dispose: () => { --watchers; w.close(); }};
};
const vscode = new Proxy({
	Uri, RelativePattern, CancellationError: class extends Error {},
	// (an edit the bitmap editor tells VS Code of is kept, for its undo)
	EventEmitter: class { listeners = new Set(); event = f => listen(this.listeners, f); fire(e) { if (e?.undo) bitmapEdits.push(e); this.listeners.forEach(f => f(e)); } },
	CancellationTokenSource: class { token = {isCancellationRequested: false, onCancellationRequested: () => ({dispose() {}})}; },
	Disposable: {from: (...d) => ({dispose: () => d.forEach(x => x.dispose())})},
	workspace: new Proxy({
		openTextDocument: async u => ({version: 1, getText: () => fs.readFileSync(u.fsPath, 'utf8'), uri: u}),
		getConfiguration: () => ({get: (k, d) => d, inspect: () => ({})}),
		textDocuments, createFileSystemWatcher,
		onDidChangeTextDocument: f => listen(changed, f),
		onDidCloseTextDocument: f => listen(closed, f),
		fs: {readFile: async u => new Uint8Array(fs.readFileSync(u.fsPath)), writeFile: async (u, data) => fs.writeFileSync(u.fsPath, data), stat: async u => fs.statSync(u.fsPath)},
	}, {get: (t, k) => k in t ? t[k] : anything}),
}, {get: (t, k) => k in t ? t[k] : anything});
const loadModule = Module._load;
Module._load = function (request, ...rest) { return request === 'vscode' ? vscode : loadModule.call(this, request, ...rest); };
const { MeshViewerProvider } = require(ROOT + '/out/src/MeshViewer.js');
const { BitmapViewerProvider } = require(ROOT + '/out/src/BitmapViewer.js');

// an RGBA PNG of one grey
function png(width, height, grey) {
	const crc = b => { let c = ~0; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = c >>> 1 ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
	const chunk = (type, data) => { const b = Buffer.alloc(12 + data.length); b.writeUInt32BE(data.length); b.write(type, 4); data.copy(b, 8); b.writeUInt32BE(crc(b.subarray(4, 8 + data.length)), 8 + data.length); return b; };
	const head = Buffer.alloc(13); head.writeUInt32BE(width); head.writeUInt32BE(height, 4); head[8] = 8; head[9] = 6;
	const rows = Buffer.alloc((width * 4 + 1) * height);
	for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) rows.set([grey, grey, grey, 255], y * (width * 4 + 1) + 1 + x * 4);
	return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}
const pause = ms => new Promise(r => setTimeout(r, ms));

(async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scadwatch-'));
	const main = path.join(dir, 'main.scad'), part = path.join(dir, 'part.scad'), later = path.join(dir, 'later.scad');
	fs.writeFileSync(part, 'module thing() cube(10);\n');
	fs.writeFileSync(main, 'include <part.scad>\ninclude <later.scad>\nthing();\n');
	const state = new Map();
	const provider = new MeshViewerProvider({extensionUri: Uri.file(ROOT), subscriptions: [], workspaceState: {get: k => state.get(k), update: async (k, v) => state.set(k, v)}});
	const doc = await provider.openCustomDocument(Uri.file(main), {});
	const sent = [];
	const panel = {webview: {options: {}, html: '', cspSource: '', asWebviewUri: u => u, postMessage: async m => { sent.push(m); return true; }, onDidReceiveMessage: () => ({dispose() {}})},
		onDidDispose: () => ({dispose() {}}), onDidChangeViewState: () => ({dispose() {}}), reveal() {}, active: true, visible: true};
	await provider.resolveCustomEditor(doc, panel, {});
	const viewer = provider.editors.get(Uri.file(main).toString());
	await viewer.command({command: 'ready'});
	const size = () => doc.field?.data.half.x.toFixed(1), ysize = () => doc.field?.data.half.y.toFixed(1);
	const models = () => sent.splice(0).filter(m => m.command === 'model').length;
	check(size() === '5.0' && doc.warnings.length === 1 && watchers === 2 && models() === 1, `opened: half size ${size()}, both includes watched (${watchers}), later.scad missing (${doc.warnings})`);
	fs.writeFileSync(part, 'module thing() cube(20);\n');
	await pause(1500);
	check(size() === '10.0' && models() === 1, `part.scad written: made again once, half size ${size()}`);
	fs.writeFileSync(part + '.tmp', 'module thing() cube(30);\n'); fs.renameSync(part + '.tmp', part);
	await pause(1500);
	check(size() === '15.0' && models() === 1, `part.scad replaced by a rename: made again once, half size ${size()}`);
	fs.writeFileSync(later, 'translate([40,0,0]) cube(5);\n');
	await pause(1500);
	check(size() === '22.5' && models() === 1 && !doc.warnings.length, `later.scad made: made again once, half size ${size()}, warnings ${doc.warnings}`);
	// part.scad open in an editor and edited, unsaved: read as the editor has it
	const open = {uri: Uri.file(part), isDirty: true, version: 1, text: 'module thing() cube(50);\n', getText() { return this.text; }};
	textDocuments.push(open);
	changed.forEach(f => f({document: open, contentChanges: [{}]}));
	await pause(1000);
	check(ysize() === '25.0' && models() === 1, `part.scad edited, unsaved: made again once, half height ${ysize()}`);
	open.version = 2; open.text = 'module thing() cube(60);\n';
	changed.forEach(f => f({document: open, contentChanges: [{}]}));
	await pause(1000);
	check(ysize() === '30.0' && models() === 1, `edited again: made again once, half height ${ysize()}`);
	// closed without saving: the file on disk again
	textDocuments.splice(0);
	closed.forEach(f => f(open));
	await pause(1000);
	check(ysize() === '15.0' && models() === 1, `closed unsaved: made again from disk, half height ${ysize()}`);
	// opened, edited and saved: the file on disk (with what was saved)
	open.version = 3; open.text = 'module thing() cube(70);\n';
	textDocuments.push(open);
	changed.forEach(f => f({document: open, contentChanges: [{}]}));
	await pause(1000);
	fs.writeFileSync(part, open.text); open.isDirty = false;
	changed.forEach(f => f({document: open, contentChanges: []}));
	await pause(1500);
	check(ysize() === '35.0' && models() >= 2, `edited and saved: half height ${ysize()}`);
	fs.writeFileSync(main, 'cube(1);\n');
	await doc.load();
	check(watchers === 0, `main no longer includes them: watchers ${watchers}`);
	doc.dispose();
	check(watchers === 0, `disposed: watchers ${watchers}`);

	// an image texture() reads (asked for as PIC.png, which a case-blind disk takes for pic.png), open in the bitmap editor: its page (stood in for) holds the pixels, and says when it is edited
	const pic = path.join(dir, 'pic.png'), textured = path.join(dir, 'textured.scad');
	fs.writeFileSync(pic, png(4, 2, 100));
	fs.writeFileSync(textured, 'img = texture("PIC.png"); s = img.size; cube([s[0], s[1], 1]);\n');
	const bitmaps = new BitmapViewerProvider({extensionUri: Uri.file(ROOT), subscriptions: []});
	const image = await bitmaps.openCustomDocument(Uri.file(pic), {});
	let page = {width: 4, height: 2}, tellHost;
	const bitmapPanel = {webview: {options: {}, html: '', cspSource: '', asWebviewUri: u => u,
		onDidReceiveMessage: f => { tellHost = f; return {dispose() {}}; },
		// the page's answer to getTexture: its pixels, as it would give them to be saved as a PNG
		postMessage: async m => { if (m.command === 'getTexture') setTimeout(() => tellHost({resultId: m.requestId, result: {width: page.width, height: page.height, data: new Uint8ClampedArray(page.width * page.height * 4).fill(200)}})); return true; }},
		onDidDispose: () => ({dispose() {}}), onDidChangeViewState: () => ({dispose() {}}), reveal() {}, active: true, visible: true};
	await bitmaps.resolveCustomEditor(image, bitmapPanel);
	const tdoc = await provider.openCustomDocument(Uri.file(textured), {});
	await provider.resolveCustomEditor(tdoc, {...panel}, {});
	await provider.editors.get(Uri.file(textured).toString()).command({command: 'ready'});
	const tsize = () => tdoc.field ? `${tdoc.field.data.half.x.toFixed(0)}x${tdoc.field.data.half.y.toFixed(0)}` : `none (${tdoc.error})`;
	check(tsize() === '2x1', `texture() of pic.png, not edited: half size ${tsize()} (a 4 x 2 image)`);
	// edited in the page (cropped bigger, say): the page tells the host, which tells VS Code
	page = {width: 10, height: 6};
	tellHost({command: 'edited', label: 'Crop'});
	await pause(1000);
	check(tsize() === '5x3', `edited, unsaved: made again from the editor's image, half size ${tsize()}`);
	// undone (VS Code asks the host, which asks the page)
	page = {width: 4, height: 2};
	bitmapEdits.pop().undo();
	await pause(1000);
	check(tsize() === '2x1', `undone: half size ${tsize()}`);
	page = {width: 8, height: 4};
	tellHost({command: 'edited', label: 'Crop'});
	await pause(1000);
	check(tsize() === '4x2', `edited again: half size ${tsize()}`);
	// saved: read from disk, which has what was saved
	await bitmaps.saveCustomDocument(image, new vscode.CancellationTokenSource().token);
	await pause(1500);
	check(image.edit === undefined && fs.readFileSync(pic).readUInt32BE(16) === 8 && tsize() === '4x2', `saved: pic.png is 8 wide (${fs.readFileSync(pic).readUInt32BE(16)}), half size ${tsize()}`);
	// edited, then closed without saving: the file on disk again
	page = {width: 12, height: 2};
	tellHost({command: 'edited', label: 'Crop'});
	await pause(1000);
	check(tsize() === '6x1', `edited again, unsaved: half size ${tsize()}`);
	image.dispose();
	await pause(1000);
	check(tsize() === '4x2', `closed unsaved: made again from disk, half size ${tsize()}`);
	tdoc.dispose();
	fs.rmSync(dir, {recursive: true, force: true});
	console.log(failed ? `${failed} failed` : 'all passed');
	process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
