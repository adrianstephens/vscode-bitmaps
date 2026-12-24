import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { load, Font } from '@isopodlabs/binary_fonts';
const Module = require('module');

// FontDocument's addCharacters (what Fill missing characters sets for characters a font has no glyph for): over a copy of Georgia, two characters
// given new glyphs as one edit; undo takes the glyphs and their characters away, redo puts them back, and the font written reads back with them.
// (npx tsc -b first, then: npx ts-node --transpile-only test/fontadd.ts)

class EventEmitter<T> {
	private listeners: ((e: T) => void)[] = [];
	event = (f: (e: T) => void) => { this.listeners.push(f); return {dispose() {}}; };
	fire(e: T) { this.listeners.forEach(f => f(e)); }
	dispose() {}
}
const vscode = {EventEmitter, workspace: {fs: {readFile: async (u: {fsPath: string}) => new Uint8Array(fs.readFileSync(u.fsPath))}}, Uri: {file: (p: string) => ({fsPath: p, toString: () => p})}};
const origLoad = Module._load;
Module._load = function (r: string, ...a: unknown[]) {
	return r === 'vscode' ? vscode : r === '@isopodlabs/vscode_utils/webview' ? {Panel: class {}, Assets: class {}} : r === './extension' || r === './BitmapViewer' ? {} : origLoad.call(this, r, ...a);
};
const { FontDocument } = require('../out/src/FontViewer.js');

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

(async () => {
	const file = path.join(os.tmpdir(), `fontadd-${process.pid}.ttf`);
	fs.copyFileSync('/System/Library/Fonts/Supplemental/Georgia.ttf', file);
	const doc = new FontDocument(vscode.Uri.file(file));
	await doc.load();
	const events: {label: string, undo(): void, redo(): void}[] = [], changes: any[] = [];
	doc.edited.event((e: any) => events.push(e));
	doc.onDidChange((c: any) => changes.push(c));

	const font = doc.fonts[0] as Font, n = font.numGlyphs(), codes = [0xe000, 0xe001];
	check(codes.every(c => !font.getGlyphMapping()![c]), 'the characters are not in the font');
	// a square and a triangle, as the page has them (y down)
	const square = [{x: 100, y: -100, flags: 0}, {x: 100, y: -600, flags: 1}, {x: 600, y: -600, flags: 1}, {x: 600, y: -100, flags: 1}];
	const triangle = [{x: 100, y: 0, flags: 0}, {x: 350, y: -700, flags: 1}, {x: 600, y: 0, flags: 1}];
	doc.addCharacters([{code: codes[0], points: square, advance: 700}, {code: codes[1], points: triangle, advance: 700.4}], 'Add 2 characters');

	const mapped = () => codes.map(c => font.getGlyphMapping()![c]);
	check(events.length === 1 && events[0].label === 'Add 2 characters' && doc.dirty, 'one edit');
	check(changes.some(c => c.kind === 'reload'), 'the page is told to show the font again');
	check(font.numGlyphs() === n + 2 && mapped().join() === `${n},${n + 1}`, `two glyphs, each drawing its character (${mapped()})`);
	check(font.getGlyphCurves(n).length === 4 && font.getGlyphCurves(n)[1].y === 600 && font.hmtx!.metrics[n + 1].advance === 700, 'their outlines (y up) and advances');

	events[0].undo();
	check(font.numGlyphs() === n && mapped().every(id => !id), `undo: the glyphs and characters are gone (${font.numGlyphs()} glyphs, ${mapped()})`);
	events[0].redo();
	check(font.numGlyphs() === n + 2 && mapped().join() === `${n},${n + 1}` && font.getGlyphCurves(n + 1).length === 3, 'redo: back again');

	const again = await load(doc.bytes()) as Font, map = again.getGlyphMapping()!;
	check(again.numGlyphs() === n + 2 && map[codes[0]] === n && map[codes[1]] === n + 1 && again.getGlyphCurves(n + 1).length === 3, 'the font written reads back with them');
	check(codes.every(c => map[c] !== undefined) && Object.keys(font.getGlyphMapping()!).length === Object.keys(map).length, 'and with every other character');

	fs.unlinkSync(file);
	console.log(bad ? `${bad} failed` : 'all passed');
	process.exit(bad ? 1 : 0);
})();
