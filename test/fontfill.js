const fs = require('fs');
const path = require('path');
const http = require('http');
const Module = require('module');
const { load, Font } = require('@isopodlabs/binary_fonts');

// Fill missing letters in the font viewer's page, in headless Chrome on the GPU (npx tsc -b first, then node test/fontfill.js): the letters E, T and e of
// Arial are made empty, the command's panel offers those three, drawn by the cut-down DeepVecFont-v2 (assistant/dvf/onnx_out, made by
// assistant/dvf/export_onnx.py) from four letters that remain, and Set puts them in the font as edits that are outlines in the places Arial's own were.
// FONTVIEW_SHOT=x.png keeps a picture of the panel.

const ROOT = path.join(__dirname, '..');
const origLoad = Module._load;
Module._load = function (request, ...rest) {
	return request === 'vscode' || request === '@isopodlabs/vscode_utils/webview' || request === './extension' || request === './BitmapViewer'
		? {Panel: class {}, Assets: class {}, EventEmitter: class {}} : origLoad.call(this, request, ...rest);
};
const { fontInfo, glyphDetail, glyphMarkup, curveOf } = require('../out/src/fontmodel.js');

let bad = 0;
const check = (ok, msg) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };
const pause = ms => new Promise(r => setTimeout(r, ms));
const models = path.join(ROOT, 'assistant/dvf/onnx_out');

(async () => {
	if (!fs.existsSync(path.join(models, 'encoder.onnx'))) { console.log('skip: no assistant/dvf/onnx_out'); return; }
	let font = await load(new Uint8Array(fs.readFileSync('/System/Library/Fonts/Supplemental/Arial.ttf')));
	if (!(font instanceof Font))
		font = font.fonts[0];
	const info = {...fontInfo(font, 'Arial.ttf', 0, ['Face']), editable: !!font.glyphdata};
	const glyphOf = c => +Object.entries(info.unicodes).find(([, cps]) => cps.includes(c.charCodeAt(0)))[0];
	// the letters made empty, and where their ink was
	const was = {};
	for (const c of 'ETe') {
		const id = glyphOf(c), pts = glyphDetail(font, id).points;
		was[c] = {id, x: [Math.min(...pts.map(p => p.x)), Math.max(...pts.map(p => p.x))], y: [Math.min(...pts.map(p => p.y)), Math.max(...pts.map(p => p.y))]};
		font.setGlyph(id, {curve: curveOf([])});
	}
	check(['E', 'T', 'e'].every(c => glyphDetail(font, was[c].id).points.length === 0), 'three letters are empty');
	const server = http.createServer((req, res) => {
		const url = decodeURIComponent(req.url.split('?')[0]);
		if (url === '/index.html') {
			res.writeHead(200, {'content-type': 'text/html'});
			res.end(`<!DOCTYPE html><html><head>
				<script type="importmap">${JSON.stringify({imports: {'@isopodlabs/vscode_utils/webview/': '/node_modules/@isopodlabs/vscode_utils/dist/webview/', '@isopodlabs/maths/vector': '/node_modules/@isopodlabs/maths/esm/vector.js', '@isopodlabs/maths/geometry': '/node_modules/@isopodlabs/maths/esm/geometry.js', '@isopodlabs/binary_fonts': '/node_modules/@isopodlabs/binary_fonts/esm/browser.js', '@isopodlabs/binary_fonts/curves': '/node_modules/@isopodlabs/binary_fonts/esm/curves.js', '@isopodlabs/binary_ml/browser': '/node_modules/@isopodlabs/binary_ml/esm/browser.js', '@isopodlabs/binary': '/node_modules/@isopodlabs/binary/esm/index.js', '@isopodlabs/xml': '/node_modules/@isopodlabs/xml/esm/xml.js', '@isopodlabs/maths/linear': '/node_modules/@isopodlabs/maths/esm/linear.js', '@isopodlabs/maths/quaternion': '/node_modules/@isopodlabs/maths/esm/quaternion.js'}})}</script>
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
		const f = url.startsWith('/models/') ? path.join(models, url.slice(8)) : path.join(ROOT, url);
		if (!(f.startsWith(ROOT) || f.startsWith(models)) || !fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
		res.writeHead(200, {'content-type': {'.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css'}[path.extname(f)] ?? 'application/octet-stream'});
		res.end(fs.readFileSync(f));
	});
	await new Promise(r => server.listen(0, r));
	const browser = await require('puppeteer-core').launch({executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--enable-unsafe-swiftshader', '--ignore-gpu-blocklist']});
	const page = await browser.newPage();
	await page.setViewport({width: 1000, height: 700});
	const problems = [];
	page.on('pageerror', e => problems.push(`page error: ${e.message}`));
	page.on('console', m => m.type() === 'error' && !m.text().includes('404') && !m.text().includes('willReadFrequently') && problems.push(m.text()));
	const edits = [];
	const reply = (id, result) => page.evaluate((i, r) => window.postMessage({resultId: i, result: r}, '*'), id, result);
	await page.exposeFunction('toHost', m => {
		if (m.command === 'ready')
			page.evaluate(i => window.postMessage({command: 'font', info: i}, '*'), info);
		else if (m.command === 'getGlyphs')
			reply(m.requestId, Object.fromEntries(m.ids.map(i => [i, glyphMarkup(font, i)])));
		else if (m.command === 'getGlyphDetail')
			reply(m.requestId, glyphDetail(font, m.id));
		else if (m.command === 'fontModel')
			page.evaluate(`fetch('/models/${m.name}.onnx').then(r => r.arrayBuffer()).then(result => window.postMessage({resultId: ${m.requestId}, result}, '*'))`);
		else if (m.command === 'editGlyph') {
			edits.push(m);
			font.setGlyph(m.id, {curve: curveOf(m.points)});
		} else if (m.command === 'error')
			problems.push(`the page reported: ${m.message}`);
	});
	await page.goto(`http://localhost:${server.address().port}/index.html`);
	await pause(1000);

	check(await page.$eval('#font-toolbar button', b => !b.classList.contains('hidden')), 'the command is there for a font that can be edited');
	await page.click('#font-toolbar button');
	await page.waitForSelector('#font-fill-panel .fill-cell', {timeout: 60000});
	await pause(500);
	const letters = await page.$$eval('#font-fill-panel .fill-cell span', s => s.map(e => e.textContent));
	check(letters.sort().join('') === 'ETe', `the letters offered are the empty ones (${letters})`);
	check(await page.$$eval('#font-fill-panel .fill-cell path', p => p.every(e => (e.getAttribute('d') ?? '').length > 40)), 'each is drawn');
	if (process.env.FONTVIEW_SHOT)
		await page.screenshot({path: process.env.FONTVIEW_SHOT});
	check((await page.$eval('#font-fill-panel button', b => b.textContent)) === 'Set 3 letters', 'all three are chosen');

	await page.click('#font-fill-panel .fill-buttons button');		// Set
	await pause(500);
	check(!(await page.$('#font-fill-panel')), 'the panel goes');
	check(edits.length === 3 && edits.every(e => e.points.length > 6), `three edits with outlines (${edits.map(e => `${e.id}:${e.points.length}`)})`);
	for (const c of 'ETe') {
		const pts = glyphDetail(font, was[c].id).points, w = was[c];
		const x = [Math.min(...pts.map(p => p.x)), Math.max(...pts.map(p => p.x))], y = [Math.min(...pts.map(p => p.y)), Math.max(...pts.map(p => p.y))];
		// the ink on the baseline and as high as Arial's own, in the middle of the advance, and as wide as the network could judge (it draws a letter narrower
		// than Arial's, not knowing more of Arial than four letters)
		const tol = info.unitsPerEm * 0.08, centre = (x[0] + x[1]) / 2, advance = info.advances[w.id];
		check(pts.length > 6 && Math.abs(y[0] - w.y[0]) < tol && Math.abs(y[1] - w.y[1]) < tol && Math.abs(centre - advance / 2) < tol && (x[1] - x[0]) / (w.x[1] - w.x[0]) > 0.5 && (x[1] - x[0]) / (w.x[1] - w.x[0]) < 1.5,
			`${c}: ink x ${x} y ${y}, Arial's own x ${w.x} y ${w.y} (advance ${advance})`);
	}

	check(problems.length === 0, `no page problems (${problems})`);
	await browser.close();
	server.close();
	console.log(bad ? `${bad} failed` : 'all passed');
	process.exit(bad ? 1 : 0);
})();
