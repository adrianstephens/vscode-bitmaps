import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
const Module = require('module');

// (spacing) FontDocument's steps (a nudge held down, sent by the page as edits that continue the one before): over a copy of a font, with the
// parts of the vscode API it uses stood in for. Steps in a row are one edit, which undoes to before the first and redoes to the last;
// a step that arrives after an undo is dropped (the page has been shown the glyph again); and one after an edit made elsewhere (a
// glyph's bitmap) is an edit of its own. (npx tsc -b first, then: TS_NODE_TRANSPILE_ONLY=1 node -r <packages>/node_modules/ts-node/register test/fonthistory.ts)

class EventEmitter<T> {
	private listeners: ((e: T) => void)[] = [];
	event = (f: (e: T) => void) => { this.listeners.push(f); return {dispose() {}}; };
	fire(e: T) { this.listeners.forEach(f => f(e)); }
	dispose() {}
}
const vscode = {EventEmitter, workspace: {fs: {readFile: async (u: {fsPath: string}) => new Uint8Array(fs.readFileSync(u.fsPath)), writeFile: async (u: {fsPath: string}, d: Uint8Array) => fs.writeFileSync(u.fsPath, d)}}, Uri: {file: (p: string) => ({fsPath: p, toString: () => p})}};
const origLoad = Module._load;
Module._load = function (r: string, ...a: unknown[]) {
	return r === 'vscode' ? vscode : r === '@isopodlabs/vscode_utils/webview' ? {Panel: class {}, Assets: class {}} : r === './extension' || r === './BitmapViewer' ? {} : origLoad.call(this, r, ...a);
};
const { FontDocument } = require('../out/src/FontViewer.js');

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

(async () => {
	const file = path.join(os.tmpdir(), `fontspacing-${process.pid}.ttf`);
	fs.copyFileSync('/System/Library/Fonts/Supplemental/Georgia.ttf', file);
	const doc = new FontDocument(vscode.Uri.file(file));
	await doc.load();
	const events: {label: string, undo(): void, redo(): void}[] = [];
	doc.edited.event((e: any) => events.push(e));
	const font = doc.fonts[0], id = font.getGlyphMapping()['E'.codePointAt(0)!];
	const adv = () => doc.advanceOf(id), lsb = () => Math.min(...font.getGlyphCurves(id).map((v: any) => v.x));
	const a0 = adv(), l0 = lsb(), n = events.length;

	doc.editSpacing(id, a0 + 10, undefined, 'Change advance');
	doc.editSpacing(id, a0 + 20, undefined, 'Change advance', true);
	check(events.length === n + 1 && adv() === a0 + 20, `advance steps are one edit (${adv() - a0})`);
	events[n].undo();
	check(adv() === a0, 'undone');
	events[n].redo();
	check(adv() === a0 + 20, 'redone');

	doc.editSpacing(id, a0 + 50, l0 + 30, 'Change left side bearing');
	check(lsb() === l0 + 30 && adv() === a0 + 50, `left bearing moves the outline (${lsb() - l0}, ${adv() - a0})`);
	events[n + 1].undo();
	check(lsb() === l0 && adv() === a0 + 20, 'undone: outline and advance');

	const all = font.hmtx.metrics.map((m: any) => m.advance);
	doc.editTracking(5);
	check(doc.advanceOf(id) === a0 + 25, 'tracking adds to every advance');
	events[events.length - 1].undo();
	check(font.hmtx.metrics.every((m: any, i: number) => m.advance === (i === id ? a0 + 20 : all[i])), 'tracking undone');

	// survives a save
	events[n + 1].redo();
	await doc.write(vscode.Uri.file(file));
	const back = new FontDocument(vscode.Uri.file(file));
	await back.load();
	check(back.advanceOf(id) === a0 + 50, 'saved and read again');
	fs.unlinkSync(file);
	console.log(bad ? `${bad} failed` : 'all passed');
	process.exit(bad ? 1 : 0);
})();
