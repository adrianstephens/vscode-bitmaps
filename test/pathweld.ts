import * as path from 'path';
import * as http from 'http';
import * as fs from 'fs';

// Welding points in the SVG editor's page (the path editor's, which the shape and font editors share), in headless Chrome: an on-curve
// point dragged onto one it can be welded to lands on it and, let go there, is welded to it, as one edit. The ends of an open contour
// close it ('Close contour'); neighbours along a contour, open or closed, become one ('Weld points'); and ends of two open contours
// join them into one ('Join contours'), each turned round if need be. A point let go short of another, or on one it cannot be welded
// to, is only moved.
// (npx tsc -b first, then: TS_NODE_TRANSPILE_ONLY=1 npx ts-node test/pathweld.ts)

const ROOT = path.join(__dirname, '..');
// (the points of a shape, which the page asks the extension for)
const { parseSVGshape } = require('@isopodlabs/binary_fonts');
const { makeCurve, bezier3Curve } = require('@isopodlabs/planar');
const shapePoints = (name: string, attributes: any) => bezier3Curve(makeCurve(parseSVGshape({name, attributes}, true) ?? {run() {}}), 1e-6);
let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));

const svg = (d: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300" viewBox="0 0 400 300">
<path id="open" d="${d}" fill="#ccc" stroke="black"/>
</svg>
`;
const SVG = svg('M100,100L200,100L200,200L100,200');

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
	const load = (t: string) => page.evaluate((t: string) => window.postMessage({command: 'svg', text: t, file: 'open.svg'}, '*'), t);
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

	const d = () => /id="open"[^>]*\sd="([^"]*)"/.exec(text)?.[1] ?? /\sd="([^"]*)"[^>]*id="open"/.exec(text)?.[1] ?? '';
	const points = () => page.$$eval('#insp-view .insp-pt', (p: Element[]) => p.map(e => { const r = e.getBoundingClientRect(); return {x: r.x + r.width / 2, y: r.y + r.height / 2}; }));
	// the path chosen by a click on its first line, a third of the way along it (where that is is had from the path's box, its corners
	// in the drawing given)
	const select = async (box = {x0: 100, y0: 100, x1: 200, y1: 200}, on = {x: 133, y: 100}) => {
		const r = await page.$eval('.svg-doc #sd-open', (e: Element) => { const r = e.getBoundingClientRect(); return {x: r.x, y: r.y, w: r.width, h: r.height}; });
		const k = r.w / (box.x1 - box.x0);
		await page.mouse.click(r.x + (on.x - box.x0) * k, r.y + (on.y - box.y0) * k);
		await pause(300);
	};
	const drag = async (from: {x: number, y: number}, to: {x: number, y: number}) => {
		await page.mouse.move(from.x, from.y);
		await page.mouse.down();
		await page.mouse.move(to.x, to.y, {steps: 8});
		await page.mouse.up();
		await pause(300);
	};
	// the corners of the path's data, each subpath's (which, closed, draws its line back to the start before its Z: the start is not
	// given twice), with | between subpaths
	const corners = () => d().split(/(?=M)/i).map(sub => {
		const all = (sub.match(/-?[\d.]+,-?[\d.]+/g) ?? []).map(s => s.split(',').map(v => Math.round(+v)).join(','));
		return (all.length > 1 && all.at(-1) === all[0] ? all.slice(0, -1) : all).join(' ');
	}).join(' | ');
	const reload = async (path: string, box?: {x0: number, y0: number, x1: number, y1: number}) => {
		text = svg(path);
		await load(text);
		await pause(500);
		await select(box);
		return points();
	};

	await select();
	let p = await points();
	check(p.length === 4 && !/Z/i.test(d()), `the open path shows its 4 points (${p.length}, d="${d()}")`);

	// an end let go short of the other end is only moved
	await drag(p[3], {x: p[0].x + 3, y: p[0].y + 40});
	check(edits.at(-1) === 'Move point' && !/Z/i.test(d()), `an end let go away from the other is moved, and the path stays open (${edits.at(-1)}, d="${d()}")`);

	// the last point onto the first, near it: it lands on it, and closes the contour
	p = await points();
	await drag(p[3], {x: p[0].x + 4, y: p[0].y + 3});
	check(edits.at(-1) === 'Close contour', `the last point let go on the first closes the contour (${edits.at(-1)})`);
	check(/Z\s*$/i.test(d()) && corners() === '100,100 200,100 200,200' && (await points()).length === 3, `the path is closed, the dragged end gone (d="${d()}")`);

	// and the first onto the last, on a path loaded open again
	p = await reload('M100,100L200,100L200,200L100,200');
	await drag(p[0], {x: p[3].x - 3, y: p[3].y + 2});
	check(edits.at(-1) === 'Close contour' && /Z\s*$/i.test(d()) && corners() === '100,200 200,100 200,200' && (await points()).length === 3,
		`the first point let go on the last closes it too, beginning where the last was (d="${d()}")`);

	// neighbours along an open contour become one, where the one let go on is
	p = await reload('M100,100L200,100L200,200L100,200');
	await drag(p[1], {x: p[2].x + 3, y: p[2].y - 4});
	check(edits.at(-1) === 'Weld points' && !/Z/i.test(d()) && corners() === '100,100 200,200 100,200' && (await points()).length === 3,
		`neighbours are welded into one (${edits.at(-1)}, d="${d()}")`);

	// and round the end of a closed one: the begin onto the last
	p = await reload('M100,100L200,100L200,200L100,200Z');
	await drag(p[0], {x: p[3].x + 2, y: p[3].y + 2});
	check(edits.at(-1) === 'Weld points' && /Z\s*$/i.test(d()) && corners() === '100,200 200,100 200,200' && (await points()).length === 3,
		`on a closed contour, the begin and the last are welded (${edits.at(-1)}, d="${d()}")`);

	// a point let go on one it cannot be welded to (not its neighbour, nor the end of an open contour) is only moved
	p = await reload('M100,100L200,100L200,200L100,200');
	await drag(p[0], {x: p[2].x + 2, y: p[2].y + 2});
	check(edits.at(-1) === 'Move point' && (await points()).length === 4, `a point on one it cannot be welded to is only moved (${edits.at(-1)}, d="${d()}")`);

	// ends of two open contours: joined into one, the end of the first onto the begin of the second (whose points are not shown until
	// one is the target: where they are on the screen is had from the first's)
	p = await reload('M100,100L200,100M300,100L300,200', {x0: 100, y0: 100, x1: 300, y1: 200});
	const k = (p[1].x - p[0].x) / 100, at = (x: number, y: number) => ({x: p[0].x + (x - 100) * k, y: p[0].y + (y - 100) * k});
	let to = at(300, 100);
	await page.mouse.move(p[1].x, p[1].y);
	await page.mouse.down();
	await page.mouse.move(to.x - 3, to.y + 3, {steps: 8});
	await pause(100);
	const target = await page.$$eval('#insp-view .insp-pt.hover', (h: Element[]) => h.map(e => { const r = e.getBoundingClientRect(); return {x: r.x + r.width / 2, y: r.y + r.height / 2}; }));
	check(target.length === 1 && Math.hypot(target[0].x - to.x, target[0].y - to.y) < 2, `the point it would be welded to is shown and marked, though in another contour (${JSON.stringify(target)})`);
	await page.mouse.up();
	await pause(300);
	check(edits.at(-1) === 'Join contours' && !/Z/i.test(d()) && corners() === '100,100 300,100 300,200' && (await points()).length === 3,
		`the end of one open contour on the begin of another joins them (${edits.at(-1)}, d="${d()}")`);
	// and begin onto end, each turned round
	p = await reload('M100,100L200,100M300,100L300,200', {x0: 100, y0: 100, x1: 300, y1: 200});
	to = at(300, 200);
	await drag(p[0], {x: to.x - 3, y: to.y + 3});
	check(edits.at(-1) === 'Join contours' && corners() === '200,100 300,200 300,100' && (await points()).length === 3,
		`a begin on an end joins them too, turned round to run on (${edits.at(-1)}, d="${d()}")`);

	console.log(bad ? `${bad} failed` : 'all passed');
	await browser.close();
	server.close();
	process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
