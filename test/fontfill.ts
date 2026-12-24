// Fill missing characters in the font viewer's page, in headless Chrome on the GPU (npx tsc -b first, then npx ts-node --transpile-only
// test/fontfill.ts): Arial's E, T and e made empty and its Ж and ß taken out of its characters, the panel offers those five (Greek Ε and Τ, and
// Cyrillic Е, Т and е, are composites of E, T and e, and are not offered: they are drawn when those are), written by the stroke
// model (assistant/glyphs/out/stroke19: reader.onnx and writer.onnx, made by assistant/glyphs/export_stroke.py) from the strokes of the
// characters Arial has, and Set puts them in the font: the empty glyphs given outlines (and advances) where Arial's own were, and the two
// characters new glyphs. Switched to DeepVecFont (if assistant/dvf/onnx_out is there), it draws E, T and e only, and back again.
// FONTVIEW_SHOT=x.png keeps a picture of the panel.
/* eslint-disable @typescript-eslint/no-require-imports */
import * as fs from 'fs';
import * as path from 'path';
import * as http from 'http';
import { load, Font } from '@isopodlabs/binary_fonts';
import { type curveVertex } from '@isopodlabs/planar';

const ROOT = path.join(__dirname, '..');
const Module = require('module');
const origLoad = Module._load;
Module._load = function (request: string, ...rest: unknown[]) {
	return request === 'vscode' || request === '@isopodlabs/vscode_utils/webview' || request === './extension' || request === './BitmapViewer'
		? {Panel: class {}, Assets: class {}, EventEmitter: class {}} : origLoad.call(this, request, ...rest);
};
const { fontInfo, glyphDetail, glyphMarkup, curveOf } = require('../out/src/fontmodel.js');

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));
const models = path.join(ROOT, 'assistant/glyphs/out/stroke19'), dvf = path.join(ROOT, 'assistant/dvf/onnx_out');
// the networks the page asks for, by name (DeepVecFont's only there if assistant/dvf/export_onnx.py has been run)
const networks: Record<string, string> = {'glyph-reader': path.join(models, 'reader.onnx'), 'glyph-writer': path.join(models, 'writer.onnx'), 'deepvecfont-encoder': path.join(dvf, 'encoder.onnx'), 'deepvecfont-decoder': path.join(dvf, 'decoder.onnx')};
const haveDvf = fs.existsSync(networks['deepvecfont-encoder']);
const box = (pts: {x: number, y: number}[]) => ({x: [Math.min(...pts.map(p => p.x)), Math.max(...pts.map(p => p.x))], y: [Math.min(...pts.map(p => p.y)), Math.max(...pts.map(p => p.y))]});

(async () => {
	if (!fs.existsSync(path.join(models, 'reader.onnx'))) {
		console.log('skip: no assistant/glyphs/out/stroke19');
		return;
	}
	const loaded = await load(new Uint8Array(fs.readFileSync('/System/Library/Fonts/Supplemental/Arial.ttf')));
	const font = (loaded instanceof Font ? loaded : (loaded as any).fonts[0]) as Font;
	const upm = font.head!.units_per_em, map = font.getGlyphMapping()!;
	// the letters made empty, the characters taken out, and where the ink of each was (y down, as the page has it)
	const was: Record<string, {id: number, x: number[], y: number[]}> = {};
	for (const c of 'ETeЖß') {
		const id = map[c.codePointAt(0)!];
		was[c] = {id, ...box(glyphDetail(font, id).points)};
	}
	for (const c of 'ETe')
		font.setGlyph(was[c].id, {curve: curveOf([])});
	for (const c of 'Жß')
		font.mapCharacter(c.codePointAt(0)!, 0);
	const info = {...fontInfo(font, 'Arial.ttf', 0, ['Face']), editable: !!font.glyphdata};
	check([...'ETe'].every(c => glyphDetail(font, was[c].id).points.length === 0) && [...'Жß'].every(c => !Object.values(info.unicodes as Record<string, number[]>).some(cps => cps.includes(c.codePointAt(0)!))), 'three letters are empty and two characters gone');

	const server = http.createServer((req, res) => {
		const url = decodeURIComponent(req.url!.split('?')[0]);
		if (url === '/index.html') {
			res.writeHead(200, {'content-type': 'text/html'});
			res.end(`<!DOCTYPE html><html><head>
				<script type="importmap">${JSON.stringify({imports: {'@isopodlabs/vscode_utils/webview/': '/node_modules/@isopodlabs/vscode_utils/dist/webview/', '@isopodlabs/maths/vector': '/node_modules/@isopodlabs/maths/esm/vector.js', '@isopodlabs/maths/geometry': '/node_modules/@isopodlabs/maths/esm/geometry.js', '@isopodlabs/binary_fonts': '/node_modules/@isopodlabs/binary_fonts/esm/browser.js', '@isopodlabs/binary_ml/browser': '/node_modules/@isopodlabs/binary_ml/esm/browser.js', '@isopodlabs/binary': '/node_modules/@isopodlabs/binary/esm/index.js', '@isopodlabs/xml': '/node_modules/@isopodlabs/xml/esm/xml.js', '@isopodlabs/maths/linear': '/node_modules/@isopodlabs/maths/esm/linear.js', '@isopodlabs/maths/polynomial': '/node_modules/@isopodlabs/maths/esm/polynomial.js', '@isopodlabs/maths/real': '/node_modules/@isopodlabs/maths/esm/real.js', '@isopodlabs/maths/quaternion': '/node_modules/@isopodlabs/maths/esm/quaternion.js', '@isopodlabs/planar': '/node_modules/@isopodlabs/planar/esm/index.js'}})}</script>
				<link rel="stylesheet" href="/node_modules/@isopodlabs/vscode_utils/assets/shared.css"><link rel="stylesheet" href="/node_modules/@isopodlabs/vscode_utils/assets/tree.css"><link rel="stylesheet" href="/assets/bitmap.css"><link rel="stylesheet" href="/assets/pathedit.css"><link rel="stylesheet" href="/assets/font.css"><link rel="stylesheet" href="/assets/svg.css"><link rel="stylesheet" href="/assets/cascade.css">
				<script>window.acquireVsCodeApi = () => ({postMessage: m => window.toHost(m)});</script>
			</head><body class="tensors">
				<div id="font-toolbar"><select id="font-face" class="hidden"></select><label>Size <input id="font-size" type="number" min="6" max="1000" value="56"> px</label><label><input id="font-unicode" type="checkbox"> Mapped only</label></div>
				<div id="font-sample-box"><input id="font-sample" type="text" value="The quick brown fox"><div id="font-sample-out"></div></div>
				<div id="font-body"><div id="font-side"><div id="font-detail"></div><div id="font-layers" class="hidden"><div id="font-layer-tree" class="layer-tree"></div><div id="font-layer-props" class="layer-props"></div></div><div id="font-meta"></div><div id="font-tables"></div></div><div id="font-splitter" class="splitter"></div><div id="font-grid"></div><div id="font-inspector" class="hidden"><div id="insp-bar"><span id="insp-title"></span></div><div id="insp-view"></div></div></div>
				<pre id="scad-error" class="hidden"></pre>
				<script type="module" src="/out/webview/fontEditor.js"></script></body></html>`);
			return;
		}
		const f = url.startsWith('/models/') ? networks[url.slice(8)] ?? '' : path.join(ROOT, url);
		if (!f.startsWith(ROOT) || !fs.existsSync(f)) {
			res.writeHead(404);
			res.end();
			return;
		}
		res.writeHead(200, {'content-type': ({'.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css'} as Record<string, string>)[path.extname(f)] ?? 'application/octet-stream'});
		res.end(fs.readFileSync(f));
	});
	await new Promise<void>(r => server.listen(0, r));
	const browser = await require('puppeteer-core').launch({executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--enable-unsafe-swiftshader', '--ignore-gpu-blocklist']});
	const page = await browser.newPage();
	await page.setViewport({width: 1000, height: 700});
	const problems: string[] = [];
	page.on('pageerror', (e: Error) => problems.push(`page error: ${e.message}`));
	page.on('console', (m: any) => m.type() === 'error' && !m.text().includes('404') && !m.text().includes('willReadFrequently') && problems.push(m.text()));
	const edits: any[] = [], spacing: any[] = [], added: any[] = [];
	const reply = (id: number, result: unknown) => page.evaluate((i: number, r: unknown) => window.postMessage({resultId: i, result: r}, '*'), id, result);
	await page.exposeFunction('toHost', (m: any) => {
		if (m.command === 'ready')
			page.evaluate((i: unknown) => window.postMessage({command: 'font', info: i}, '*'), info);
		else if (m.command === 'getGlyphs')
			reply(m.requestId, Object.fromEntries(m.ids.map((i: number) => [i, glyphMarkup(font, i)])));
		else if (m.command === 'getGlyphDetail')
			reply(m.requestId, glyphDetail(font, m.id));
		else if (m.command === 'glyphCurves')
			reply(m.requestId, Object.fromEntries(m.ids.map((i: number) => [i, {curve: font.getGlyphCurves(i), composite: !!font.getGlyph(i)?.refs?.length}])));
		else if (m.command === 'model')
			page.evaluate(`fetch('/models/${m.name}').then(r => r.arrayBuffer()).then(result => window.postMessage({resultId: ${m.requestId}, result}, '*'))`);
		else if (m.command === 'editGlyph') {
			edits.push(m);
			font.setGlyph(m.id, {curve: curveOf(m.points)});
		} else if (m.command === 'editSpacing') {
			spacing.push(m);
		} else if (m.command === 'addCharacters') {
			added.push(...m.added);
		} else if (m.command === 'error') {
			problems.push(`the page reported: ${m.message}`);
		}
	});
	await page.goto(`http://localhost:${(server.address() as any).port}/index.html`);
	await pause(1000);

	check(await page.$eval('#font-toolbar button', (b: Element) => !b.classList.contains('hidden')), 'the command is there for a font that can be edited');
	await page.click('#font-toolbar button');
	const t0 = performance.now();
	const done = await page.waitForFunction(() => document.querySelectorAll('#font-fill-panel .fill-cell').length === 5, {timeout: 120000}).then(() => true, () => false);
	if (!done) {
		const state = await page.evaluate(() => [document.querySelector('#font-fill-panel .fill-status')?.textContent, document.querySelector('.fill-note')?.textContent, document.querySelectorAll('#font-fill-panel .fill-cell').length, [...document.querySelectorAll('#font-fill-panel .fill-cell')].map(e => (e as HTMLElement).title + ' ' + e.textContent).join(', ')]);
		check(false, `the panel writes them: status ${state[0]}, note ${state[1]}, ${state[2]} cells (${state[3]}); ${problems.join('; ')}`);
		await browser.close();
		server.close();
		process.exit(1);
	}
	await pause(500);
	console.log(`  written in ${((performance.now() - t0) / 1000).toFixed(1)}s: ${await page.$eval('#font-fill-panel .fill-status', (e: Element) => e.textContent)}`);
	const offered = await page.$$eval('#font-fill-panel .fill-cell span', (s: Element[]) => s.map(e => e.textContent));
	check([...offered].sort().join('') === [...'ETeßЖ'].sort().join(''), `the characters offered are the empty and missing ones (${offered})`);
	check(await page.$$eval('#font-fill-panel .fill-cell path', (p: Element[]) => p.every(e => (e.getAttribute('d') ?? '').length > 40)), 'each is drawn');
	if (process.env.FONTVIEW_SHOT)
		await page.screenshot({path: process.env.FONTVIEW_SHOT});
	check((await page.$eval('#font-fill-panel button', (b: Element) => b.textContent)) === 'Set 5 characters', 'all five are chosen');
	const cells = () => page.$$eval('#font-fill-panel .fill-cell span', (s: Element[]) => s.map(e => e.textContent).join(''));
	const again = () => page.$eval('#font-fill-panel .fill-buttons button:nth-child(2)', (b: Element) => !b.classList.contains('hidden'));
	check(!await again(), 'no Draw again for the stroke model');

	// DeepVecFont instead: only the letters it knows, and only those whose glyphs are there; and then the stroke model again
	if (!haveDvf)
		console.log('skip DeepVecFont: no assistant/dvf/onnx_out');
	else {
		await page.select('#font-fill-panel .fill-model', 'deepvecfont');
		const drew = await page.waitForFunction(() => /drawn in the style/.test(document.querySelector('#font-fill-panel .fill-status')?.textContent ?? ''), {timeout: 120000}).then(() => true, () => false);
		check(drew && [...await cells()].sort().join('') === 'ETe' && await again(), `DeepVecFont draws the empty letters, with Draw again (${await cells()}: ${await page.$eval('#font-fill-panel .fill-status', (e: Element) => e.textContent)})`);
		check(await page.$$eval('#font-fill-panel .fill-cell path', (p: Element[]) => p.every(e => (e.getAttribute('d') ?? '').length > 40)), 'each is drawn');
		await page.select('#font-fill-panel .fill-model', 'strokes');
		await page.waitForFunction(() => document.querySelectorAll('#font-fill-panel .fill-cell').length === 5, {timeout: 120000}).catch(() => {});
		check([...await cells()].sort().join('') === [...'ETeßЖ'].sort().join('') && !await again(), `and back to the stroke model (${await cells()})`);
	}

	await page.click('#font-fill-panel .fill-buttons button');		// Set
	await pause(500);
	check(!(await page.$('#font-fill-panel')), 'the panel goes');
	check(edits.length === 3 && edits.every(e => e.points.length > 6) && spacing.length === 3 && spacing.every(e => e.advance > 0), `three outlines and advances (${edits.map(e => `${e.id}:${e.points.length}`)}; ${spacing.map(e => e.advance)})`);
	check(added.length === 2 && [...'Жß'].every(c => added.some(a => a.code === c.codePointAt(0) && a.points.length > 6 && a.advance > 0)), `two characters added (${added.map(a => `${String.fromCodePoint(a.code)}:${a.points.length}`)})`);
	// the ink on the baseline and as high as Arial's own, and about as wide
	const ink = (c: string) => c in Object.fromEntries(edits.map(e => [Object.keys(was).find(k => was[k].id === e.id), 1])) ? glyphDetail(font, was[c].id).points : added.find(a => a.code === c.codePointAt(0))!.points;
	for (const c of 'ETeЖß') {
		const w = was[c], b = box(ink(c) as curveVertex[]), tol = upm * 0.05;
		check(Math.abs(b.y[0] - w.y[0]) < tol && Math.abs(b.y[1] - w.y[1]) < tol && (b.x[1] - b.x[0]) / (w.x[1] - w.x[0]) > 0.75 && (b.x[1] - b.x[0]) / (w.x[1] - w.x[0]) < 1.3,
			`${c}: ink x ${b.x} y ${b.y}, Arial's own x ${w.x} y ${w.y}`);
	}

	check(problems.length === 0, `no page problems (${problems})`);
	await browser.close();
	server.close();
	console.log(bad ? `${bad} failed` : 'all passed');
	process.exit(bad ? 1 : 0);
})();
