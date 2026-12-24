import * as path from 'path';
import * as http from 'http';
import * as fs from 'fs';
const {menu, strips} = require('./cascadehost');
import { lines, runs, GUIDE, RULER } from './guideink';

// Guides in the path editor (pathedit.ts), on the SVG editor's page, in headless Chrome: with the grid on, the view has rulers along its
// top and left; a right click on one brings up the guides' menu (a guide there, dividing the drawing, the guide whose mark it is on);
// guides are dragged out of a ruler, moved by dragging them on empty ground, and dragged back onto their ruler to go; each is an edit
// of the drawing, which keeps them as Inkscape does (<sodipodi:guide>s, y up, one at an angle left as it is); a point dragged, and an
// element moved, snap to them; and a drawing loaded again (an undo) brings its own.
// (npx tsc -b first, then: TS_NODE_TRANSPILE_ONLY=1 npx ts-node test/pathguides.ts)

const ROOT = path.join(__dirname, '..');
const { parseSVGshape } = require('@isopodlabs/binary_fonts');
const { makeCurve, bezier3Curve } = require('@isopodlabs/planar');
const shapePoints = (name: string, attributes: any) => bezier3Curve(makeCurve(parseSVGshape({name, attributes}, true) ?? {run() {}}), 1e-6);
let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));

// a 400 x 300 drawing with a square, and Inkscape's guides: a vertical one at x 300, and one at an angle
const SVG = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:sodipodi="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd" width="400" height="300" viewBox="0 0 400 300">
<sodipodi:namedview id="namedview1"><sodipodi:guide id="guide1" position="300,0" orientation="1,0"/><sodipodi:guide id="slant" position="10,10" orientation="0.7071,0.7071"/></sodipodi:namedview>
<path id="open" d="M100,100L200,100L200,200L100,200Z" fill="#ccc" stroke="black"/>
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
	const load = (t: string) => page.evaluate((t: string) => window.postMessage({command: 'svg', text: t, file: 'guides.svg'}, '*'), t);
	await page.exposeFunction('toHost', (m: any) => {
		if (m.command === 'ready')
			load(text);
		else if (m.command === 'edit') {
			text = m.text;
			edits.push(m.label);
		} else if (m.command === 'shapePoints')
			page.evaluate((id: number, result: unknown) => window.postMessage({resultId: id, result}, '*'), m.requestId, shapePoints(m.name, m.attributes));
	});
	await page.goto(`http://localhost:${(server.address() as any).port}/index.html`);
	await pause(800);

	// the drawing's guides as the file has them (x for a vertical one, y for a horizontal one, y down), and those at an angle
	const guides = () => [...text.matchAll(/<sodipodi:guide\b[^>]*>/g)].map(([e]) => {
		const [x, y] = /position="([^"]*)"/.exec(e)![1].split(',').map(Number), [nx, ny] = /orientation="([^"]*)"/.exec(e)![1].split(',').map(Number);
		return nx === 0 ? `y${300 - y}` : ny === 0 ? `x${x}` : 'slant';
	}).sort().join(' ');
	const lastEdit = () => edits.at(-1);
	const d = () => /\sd="([^"]*)"/.exec(text.slice(text.indexOf('id="open"') - 200))?.[1] ?? '';

	// where a place of the drawing is in the window (from the paper, which is its viewBox), and the rulers
	const paper = await page.$eval('.svg-paper', (e: Element) => { const r = e.getBoundingClientRect(); return {x: r.x, y: r.y, k: r.width / 400}; });
	const view = await page.$eval('#insp-view svg', (e: Element) => { const r = e.getBoundingClientRect(); return {x: r.x, y: r.y}; });
	const at = (x: number, y: number) => ({x: paper.x + x * paper.k, y: paper.y + y * paper.k});
	const top = (x: number) => ({x: at(x, 0).x, y: view.y + 7});
	const left = (y: number) => ({x: view.x + 5, y: at(0, y).y});
	const drag = async (from: {x: number, y: number}, to: {x: number, y: number}) => {
		await page.mouse.move(from.x, from.y);
		await page.mouse.down();
		await page.mouse.move(to.x, to.y, {steps: 8});
		await page.mouse.up();
		await pause(300);
	};
	// the guides drawn, as the places across the view of their lines (from the window's edge)
	// (vertical ones are found along a row, clear of the rulers, and horizontal ones down a column)
	const canvas = '#insp-view .insp-guides';
	const drawn = async () => [
		...(await lines(page, canvas, {y: 150}, GUIDE)).map(x => `x${Math.round(x)}`),
		...(await lines(page, canvas, {x: 200}, GUIDE)).map(y => `y${Math.round(y)}`),
	];

	check((await runs(page, canvas, {y: 150}, RULER)).length > 0 && (await runs(page, canvas, {x: 200}, RULER)).length > 0, 'with the grid on, the view has two rulers');
	const shown = await drawn();
	check(shown.length === 1 && Math.abs(+shown[0].slice(1) - (at(300, 0).x - view.x)) <= 1, `the file's vertical guide is drawn at x 300, the one at an angle is not (${shown}; ${at(300, 0).x - view.x})`);

	// the cursors: on a ruler, the new guide one (the line it makes, with a plus; the top ruler's are vertical), and on a mark the arrows
	// that move its guide
	const cursorAt = async (p: {x: number, y: number}) => { await page.mouse.move(p.x, p.y); await pause(100); return page.$eval('#insp-view svg', (e: SVGElement) => (e as unknown as HTMLElement).style.cursor); };
	const top0 = await cursorAt(top(150)), left0 = await cursorAt(left(150)), mark0 = await cursorAt(top(300));
	check(top0.includes('data:image/svg') && top0.endsWith('col-resize') && left0.includes('data:image/svg') && left0.endsWith('row-resize'), 'over a ruler, the cursor is for making a guide');
	check(mark0 === 'col-resize', `over a mark, it is for moving its guide (${mark0})`);

	// a right click on the top ruler: the guides' menu, with no guide's own item where there is no mark
	let ids = (await strips(page, top(150).x, top(150).y, []))[0] ?? [];
	await page.keyboard.press('Escape');
	await pause(150);
	check(['guide-here', 'guide-divide', 'guides-show', 'guides-lock', 'guides-snap', 'guides-clear'].every(id => ids.includes(id)) && !ids.includes('guide'), `the ruler's menu (${ids.join(' ')})`);

	// a guide where it was clicked, which the drawing keeps; the one at an angle is still there
	await menu(page, top(150).x, top(150).y, ['guide-here']);
	check(guides() === 'slant x150 x300' && lastEdit() === 'New guide', `a guide at x 150, in the file (${guides()}; ${lastEdit()})`);
	check(/xmlns:sodipodi=/.test(text) && (text.match(/<sodipodi:namedview/g) ?? []).length === 1, 'in the namedview it had');

	// dragged out of the left ruler: a horizontal one
	await drag(left(250), at(50, 120.3));
	check(guides() === 'slant x150 x300 y120' && lastEdit() === 'New guide', `a guide dragged out of the left ruler, at y 120 (${guides()}; ${lastEdit()})`);

	// dragged out and back onto it: nothing
	const n = edits.length;
	await drag(left(250), left(260));
	check(edits.length === n, 'one dragged back onto its ruler is not made');

	// moved, by itself, on empty ground
	await drag(at(150, 260), at(170, 260));
	check(guides() === 'slant x170 x300 y120' && lastEdit() === 'Move guide', `moved to x 170 (${guides()}; ${lastEdit()})`);

	// a point dragged near the guides lands on them: the square chosen, its first corner taken to near (170, 120)
	await page.mouse.click(at(133, 100).x, at(133, 100).y);
	await pause(300);
	await drag(at(100, 100), at(171.5, 121.5));
	check(/^M170,120/.test(d()) && lastEdit() === 'Move point', `the point snapped to the guides (d="${d()}"; ${lastEdit()})`);

	// a horizontal guide dragged back onto the top ruler goes
	await drag(at(50, 120), top(50));
	check(guides() === 'slant x170 x300' && lastEdit() === 'Delete guide', `dragged onto the top ruler, deleted (${guides()}; ${lastEdit()})`);

	// on a guide's mark, its own item comes first, and deletes it
	ids = (await strips(page, top(300).x, top(300).y, []))[0] ?? [];
	await page.keyboard.press('Escape');
	await pause(150);
	check(ids[0] === 'guide', `on a mark, the guide's own item comes first (${ids.join(' ')})`);
	await menu(page, top(300).x, top(300).y, ['guide', 'guide-delete']);
	check(guides() === 'slant x170' && lastEdit() === 'Delete guide', `deleted from its item (${guides()}; ${lastEdit()})`);

	// the height divided in four, from the left ruler
	await menu(page, left(10).x, left(10).y, ['guide-divide', 'divide-4']);
	check(guides() === 'slant x170 y150 y225 y75' && lastEdit() === 'New guides', `guides dividing the height in four (${guides()}; ${lastEdit()})`);

	// the drawing loaded again as it was (an undo): its guides are the editor's
	await load(SVG);
	await pause(400);
	check((await drawn()).length === 1, `loaded again, the drawing's own guides are shown (${await drawn()})`);

	// the square moved by its body, its right edge to the guide at 300 from a drag that would leave it at 298.5
	await page.mouse.click(at(150, 150).x, at(150, 150).y);
	await pause(300);
	await drag(at(150, 150), at(248.5, 150));
	const box = await page.$eval('.svg-doc #sd-open', (e: Element) => { const b = (e as SVGGraphicsElement).getBoundingClientRect(); return {x: b.x, w: b.width}; });
	const right = Math.round(((box.x + box.w) - paper.x) / paper.k * 10) / 10;
	check(Math.abs(right - 300) < 1.5 && lastEdit() === 'Move element', `the moved element's edge snapped to the guide (right edge ${right}; ${lastEdit()})`);

	// snapping off: a point lands where it is let go
	await load(SVG);
	await pause(400);
	await menu(page, top(30).x, top(30).y, ['guides-snap']);
	await page.keyboard.press('Escape');
	await pause(150);
	await page.mouse.click(at(133, 100).x, at(133, 100).y);
	await pause(300);
	await drag(at(100, 100), at(298, 100));
	check(!/^M300,/.test(d()) && lastEdit() === 'Move point', `with snapping off, the point does not go to the guide (d="${d()}")`);

	// a click on the top ruler makes a vertical guide where it is
	await page.mouse.click(top(250).x, top(250).y);
	await pause(300);
	check(guides() === 'slant x250 x300' && lastEdit() === 'New guide', `a click on the top ruler makes a guide at x 250 (${guides()}; ${lastEdit()})`);

	// guides hidden: the rulers stay, with a menu that only shows them again; none is drawn, and a click on a ruler makes none
	await menu(page, top(30).x, top(30).y, ['guides-show']);
	await page.keyboard.press('Escape');
	await pause(150);
	check((await runs(page, canvas, {y: 150}, RULER)).length > 0 && (await drawn()).length === 0, `hidden, the guides are not drawn but the rulers are (${await drawn()})`);
	ids = (await strips(page, top(150).x, top(150).y, []))[0] ?? [];
	await page.keyboard.press('Escape');
	await pause(150);
	check(ids.join(' ') === 'guides-show', `hidden, the ruler's menu only shows them again (${ids.join(' ')})`);
	await page.mouse.click(top(100).x, top(100).y);
	await pause(300);
	check(guides() === 'slant x250 x300', `hidden, a click on a ruler makes no guide (${guides()})`);
	await menu(page, top(30).x, top(30).y, ['guides-show']);
	await page.keyboard.press('Escape');
	await pause(150);
	check((await drawn()).length === 2, `shown again from the ruler's menu (${await drawn()})`);

	await browser.close();
	server.close();
	console.log(bad ? `${bad} failed` : 'all ok');
	process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
