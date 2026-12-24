import * as path from 'path';
import * as http from 'http';
import * as fs from 'fs';

// Selecting several points, contours or elements in the SVG editor's page (the path editor's selection is the shape and font editors'
// too), in headless Chrome. Points: Shift-click adds a point (or a contour, by its outline) or takes it out, Shift-drag on empty ground
// adds the points in the box, and what is selected is dragged, nudged and deleted together, each as one edit. A contour picked by its
// outline still gives up one of its points to a press on it. Elements: Shift-click (on the drawing or in the tree) and Shift-drag select
// several, which are dragged and deleted together.
// (npx tsc -b first, then: TS_NODE_TRANSPILE_ONLY=1 npx ts-node test/pathselect.ts)

const ROOT = path.join(__dirname, '..');
// (the points of a shape, which the page asks the extension for)
const { parseSVGshape } = require('@isopodlabs/binary_fonts');
const { makeCurve, bezier3Curve } = require('@isopodlabs/planar');
const shapePoints = (name: string, attributes: any) => bezier3Curve(makeCurve(parseSVGshape({name, attributes}, true) ?? {run() {}}), 1e-6);
let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300" viewBox="0 0 400 300">
<path id="two" d="M50,50L150,50L150,150L50,150ZM200,50L300,50L300,150L200,150Z" fill="#ccc" stroke="black"/>
<rect id="r" x="50" y="200" width="60" height="60" fill="red"/>
<circle id="c" cx="250" cy="230" r="30" fill="blue"/>
</svg>
`;

(async () => {
	const server = http.createServer((req, res) => {
		const url = decodeURIComponent((req.url ?? '').split('?')[0]);
		if (url === '/index.html') {
			res.writeHead(200, {'content-type': 'text/html'});
			res.end(`<!DOCTYPE html><html><head>
				<script type="importmap">${JSON.stringify({imports: {'@isopodlabs/vscode_utils/webview/': '/node_modules/@isopodlabs/vscode_utils/dist/webview/', '@isopodlabs/maths/vector': '/node_modules/@isopodlabs/maths/esm/vector.js', '@isopodlabs/maths/geometry': '/node_modules/@isopodlabs/maths/esm/geometry.js', '@isopodlabs/binary_fonts': '/node_modules/@isopodlabs/binary_fonts/esm/browser.js', '@isopodlabs/binary': '/node_modules/@isopodlabs/binary/esm/index.js', '@isopodlabs/xml': '/node_modules/@isopodlabs/xml/esm/xml.js', '@isopodlabs/maths/linear': '/node_modules/@isopodlabs/maths/esm/linear.js', '@isopodlabs/maths/polynomial': '/node_modules/@isopodlabs/maths/esm/polynomial.js', '@isopodlabs/maths/real': '/node_modules/@isopodlabs/maths/esm/real.js', '@isopodlabs/maths/quaternion': '/node_modules/@isopodlabs/maths/esm/quaternion.js', '@isopodlabs/planar': '/node_modules/@isopodlabs/planar/esm/index.js'}})}</script>
				<link rel="stylesheet" href="/node_modules/@isopodlabs/vscode_utils/assets/shared.css"><link rel="stylesheet" href="/node_modules/@isopodlabs/vscode_utils/assets/tree.css"><link rel="stylesheet" href="/assets/bitmap.css"><link rel="stylesheet" href="/assets/pathedit.css"><link rel="stylesheet" href="/assets/font.css"><link rel="stylesheet" href="/assets/svg.css"><link rel="stylesheet" href="/assets/cascade.css">
				<script>window.acquireVsCodeApi = () => ({postMessage: m => window.toHost(m)});</script>
			</head><body class="tensors">
				<div id="svg-body"><div id="svg-side"><div id="svg-tree" class="layer-tree"></div><div id="svg-props" class="layer-props"></div></div><div id="svg-splitter" class="splitter"></div>
				<div id="svg-main"><div id="insp-view"></div></div></div>
				<pre id="scad-error" class="hidden"></pre>
				<script type="module" src="/out/webview/svgEditor.js"></script></body></html>`);
			return;
		}
		const f = path.join(ROOT, url);
		if (!f.startsWith(ROOT) || !fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
		res.writeHead(200, {'content-type': ({'.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css'} as Record<string, string>)[path.extname(f)] ?? 'application/octet-stream'});
		res.end(fs.readFileSync(f));
	});
	await new Promise<void>(r => server.listen(0, () => r()));

	const browser = await require('puppeteer-core').launch({executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true});
	const page = await browser.newPage();
	await page.setViewport({width: 1100, height: 700});
	page.on('pageerror', (e: Error) => check(false, `page error: ${e.message}`));

	let text = SVG;
	const edits: string[] = [];
	const load = (t: string) => page.evaluate((t: string) => window.postMessage({command: 'svg', text: t, file: 'select.svg'}, '*'), t);
	await page.exposeFunction('toHost', (m: any) => {
		if (m.command === 'ready')
			load(text);
		else if (m.command === 'edit') {
			text = m.text;
			if (!m.continues)
				edits.push(m.label);
		} else if (m.command === 'shapePoints')
			page.evaluate((id: number, result: unknown) => window.postMessage({resultId: id, result}, '*'), m.requestId, shapePoints(m.name, m.attributes));
	});
	await page.goto(`http://localhost:${(server.address() as any).port}/index.html`);
	await pause(800);

	// where a place of the drawing is on the screen (from its paper, which is its view box)
	const paper = await page.$eval('.svg-paper', (e: Element) => { const r = e.getBoundingClientRect(); return {x: r.x, y: r.y, k: r.width / 400}; });
	const at = (x: number, y: number) => ({x: paper.x + x * paper.k, y: paper.y + y * paper.k});
	const click = async (x: number, y: number, shift = false) => {
		const p = at(x, y);
		if (shift)
			await page.keyboard.down('Shift');
		await page.mouse.click(p.x, p.y);
		if (shift)
			await page.keyboard.up('Shift');
		await pause(250);
	};
	const drag = async (from: [number, number], to: [number, number], shift = false) => {
		const a = at(...from), b = at(...to);
		if (shift)
			await page.keyboard.down('Shift');
		await page.mouse.move(a.x, a.y);
		await page.mouse.down();
		await page.mouse.move(b.x, b.y, {steps: 8});
		await page.mouse.up();
		if (shift)
			await page.keyboard.up('Shift');
		await pause(300);
	};
	const key = async (k: string) => { await page.keyboard.press(k); await pause(250); };
	const selectedPoints = () => page.$$eval('#insp-view .insp-pt.selected', (p: Element[]) => p.length);
	const boxes = () => page.$$eval('#insp-view .insp-selected', (p: Element[]) => p.length);
	const edited = (n: number) => edits.slice(n).join(', ');

	// the path's corners, each subpath's (the closing line back to its start not given twice), as rounded numbers
	const d = () => /id="two"[^>]*\sd="([^"]*)"/.exec(text)?.[1] ?? /\sd="([^"]*)"[^>]*id="two"/.exec(text)?.[1] ?? '';
	const corners = () => d().split(/(?=M)/i).map(sub => {
		const all = (sub.match(/-?[\d.]+,-?[\d.]+/g) ?? []).map(s => s.split(',').map(v => +v));
		return all.length > 1 && all.at(-1)!.join() === all[0].join() ? all.slice(0, -1) : all;
	});
	const show = () => corners().map(c => c.map(p => p.map(Math.round).join(',')).join(' ')).join(' | ');
	// whether the corners are those given, within a pixel's worth
	const near = (want: number[][][]) => {
		const got = corners();
		return got.length === want.length && got.every((c, i) => c.length === want[i].length && c.every((p, j) => Math.abs(p[0] - want[i][j][0]) < 1 && Math.abs(p[1] - want[i][j][1]) < 1));
	};

	//--- points ---------------------------------------------------------------------------------------

	await click(100, 100);
	check((await page.$$('#insp-view .insp-pt')).length === 8, `the path chosen, its 8 points shown`);

	// a point, then two more with Shift (one in the other contour)
	await click(50, 50);
	await click(150, 50, true);
	await click(200, 50, true);
	check(await selectedPoints() === 3, `Shift-click adds points to the selection (${await selectedPoints()})`);
	await click(200, 50, true);
	check(await selectedPoints() === 2, `and Shift-click on a selected one takes it out (${await selectedPoints()})`);
	await click(200, 50, true);

	// one of them dragged drags them all, as one edit
	let n = edits.length;
	await drag([150, 50], [160, 60]);
	check(edited(n) === 'Move points' && near([[[60, 60], [160, 60], [150, 150], [50, 150]], [[210, 60], [300, 50], [300, 150], [200, 150]]]),
		`dragging one of three selected moves all three (${edited(n)}; ${show()})`);

	// a click on one of them, not moving, selects it alone
	await click(60, 60);
	check(await selectedPoints() === 1, `a click on one of them selects it alone (${await selectedPoints()})`);

	// a box dragged out with Shift on empty ground adds the points in it: the first contour's lower two
	await click(60, 60);
	await drag([35, 140], [170, 170], true);
	check(await selectedPoints() === 3, `the box adds the two points in it to the one selected (${await selectedPoints()})`);
	const marquee = await page.$$('#insp-view .insp-marquee');
	check(marquee.length === 0, `the box is gone once let go`);

	// a nudge moves them all, as one edit for nudges in a row
	n = edits.length;
	await key('ArrowRight');
	await key('ArrowRight');
	check(edited(n) === 'Move points' && near([[[62, 60], [160, 60], [152, 150], [52, 150]], [[210, 60], [300, 50], [300, 150], [200, 150]]]),
		`arrows move the selected points, the steps one edit (${edited(n)}; ${show()})`);

	// the second contour added by its outline, and dragged by it with the rest
	await click(250, 150, true);
	check(await selectedPoints() === 7 && await boxes() === 1, `Shift-click on an outline adds its contour (${await selectedPoints()} points, ${await boxes()} contours marked)`);
	n = edits.length;
	await drag([250, 150], [250, 170]);
	check(edited(n) === 'Move points' && near([[[62, 80], [160, 60], [152, 170], [52, 170]], [[210, 80], [300, 70], [300, 170], [200, 170]]]),
		`a selected contour dragged by its outline takes the rest with it (${edited(n)}; ${show()})`);

	// deleted together: the whole contour goes, and the first loses what it can (three points are the least a closed contour has)
	n = edits.length;
	await key('Delete');
	check(edited(n) === 'Delete points' && corners().length === 1 && corners()[0].length === 3, `Delete takes the contour and what points it can, as one edit (${edited(n)}; ${show()})`);

	// a contour picked by its outline gives up a point to a press on it, which is dragged alone
	text = SVG;
	await load(text);
	await pause(400);
	await click(100, 50);
	check(await boxes() === 1 && await selectedPoints() === 4, `a click on an outline picks its contour`);
	n = edits.length;
	await drag([150, 50], [160, 40]);
	check(edited(n) === 'Move point' && near([[[50, 50], [160, 40], [150, 150], [50, 150]], [[200, 50], [300, 50], [300, 150], [200, 150]]]),
		`a point of a contour picked by its outline is dragged alone (${edited(n)}; ${show()})`);
	// and with Cmd (Ctrl) A, all the points
	await page.keyboard.down(process.platform === 'darwin' ? 'Meta' : 'Control');
	await page.keyboard.press('a');
	await page.keyboard.up(process.platform === 'darwin' ? 'Meta' : 'Control');
	await pause(200);
	check(await selectedPoints() === 8, `Cmd A selects all the points (${await selectedPoints()})`);

	//--- elements ------------------------------------------------------------------------------------

	await key('Escape');
	await click(80, 230, true);
	await click(250, 230, true);
	const rows = await page.$$eval('#svg-tree .select.cursor, #svg-tree .select.also', (r: Element[]) => r.map(e => e.className).join(' | '));
	check(await boxes() === 2 && /cursor/.test(rows) && /also/.test(rows), `Shift-click selects two elements, both boxed and marked in the tree (${await boxes()}; ${rows})`);
	n = edits.length;
	await drag([80, 230], [100, 240]);
	const translate = (id: string) => new RegExp(`id="${id}"[^>]*transform="translate\\(([-\\d.]+) ([-\\d.]+)\\)"`).exec(text)?.slice(1).map(Number);
	const tr = translate('r'), tc = translate('c');
	check(edited(n) === 'Move elements' && !!tr && !!tc && Math.abs(tr[0] - 20) < 1 && Math.abs(tr[1] - 10) < 1 && tr[0] === tc[0] && tr[1] === tc[1],
		`dragging one moves both, as one edit (${edited(n)}; ${tr} / ${tc})`);

	// a box over nothing selected selects the elements wholly in it (not the path, which is only partly in it)
	await key('Escape');
	await drag([30, 140], [320, 295], true);
	check(await boxes() === 2, `Shift-drag selects the elements in the box (${await boxes()})`);
	n = edits.length;
	await key('Delete');
	check(edited(n) === 'Delete elements' && !/id="r"/.test(text) && !/id="c"/.test(text) && /id="two"/.test(text), `Delete deletes both, as one edit (${edited(n)})`);

	// in the tree, Shift-click adds too
	await load(SVG);
	await pause(400);
	const treeRow = (label: string) => page.$$eval('#svg-tree .select', (r: Element[], label: string) => { const e = r.find(e => e.textContent?.includes(label)); const b = e!.getBoundingClientRect(); return {x: b.x + 5, y: b.y + b.height / 2}; }, label);
	let p = await treeRow('#r');
	await page.mouse.click(p.x, p.y);
	p = await treeRow('#c');
	await page.keyboard.down('Shift');
	await page.mouse.click(p.x, p.y);
	await page.keyboard.up('Shift');
	await pause(250);
	check(await boxes() === 2, `Shift-click in the tree adds an element (${await boxes()})`);

	console.log(bad ? `${bad} failed` : 'all passed');
	await browser.close();
	server.close();
	process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
