const {openPage, pause} = require('./pagehost');
import * as items from './menuitems';

// Colour deeper than bytes, drawn on in the headless Chrome page (npx tsc -b first, then npx ts-node test/hdrpaint.ts). Linear light
// (HDR): the eyedropper takes twice-white as white two stops brighter, and the brush paints it back exactly; a blur and a flip keep values
// beyond 1; Exposure is only how it is seen. 16-bit colour (floats, not linear): painted red is exactly 1, 0, 0.

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

const W = 700, H = 500, w = 100, h = 80;

(async () => {
	const problems: string[] = [];
	let ready!: () => void;
	const readyP = new Promise<void>(r => ready = r);
	const view = await openPage({
		script: 'bitmap/bitmap.js', width: W, height: H, bitmap: true,
		problems: (m: string) => m.includes('willReadFrequently') || m.includes('GPU stall') || problems.push(m),
		host: (m: any) => m.command === 'ready' && ready(),
	});
	await readyP;
	const {page, send} = view;
	const inPage = (fn: string) => page.evaluate(`(async () => { const {mode, Mode} = await import('/out/webview/bitmap/modes.js'); ${fn} })()` as any);
	const pixel = (x: number, y: number): Promise<number[]> => inPage(`const r = mode.raw(); return Array.from(r.data.subarray(${(y * w + x) * 4}, ${(y * w + x) * 4 + 4}))`);
	const at = (x: number, y: number): Promise<[number, number]> => inPage(`const p = mode.toScreen({x: ${x + 0.5}, y: ${y + 0.5}}); return [p.x, p.y]`);
	const click = async (x: number, y: number) => { await page.mouse.click(...await at(x, y)); await pause(100); };
	const stroke = async (x0: number, y0: number, x1: number, y1: number) => {
		await page.mouse.move(...await at(x0, y0));
		await page.mouse.down();
		await page.mouse.move(...await at(x1, y1), {steps: 6});
		await page.mouse.up();
		await pause(200);
	};
	const near = (a: number[], b: number[], e = 1e-5) => a.every((v, i) => Math.abs(v - b[i]) <= e * Math.max(1, Math.abs(b[i])));

	// linear light: grey at a quarter, a square of twice white (2) in the middle, and a band of 8 along the top
	const data = new Float32Array(w * h * 4);
	for (let y = 0; y < h; y++)
		for (let x = 0; x < w; x++) {
			const v = y < 20 ? 8 : x >= 40 && x < 60 && y >= 30 && y < 50 ? 2 : 0.25;
			data.set([v, v, v, 1], (y * w + x) * 4);
		}
	await send({command: 'load', image: {data, width: w, height: h, values: {linear: true}}});
	await pause(500);
	check(await inPage(`return mode.target() === mode.image`), 'the tools draw on linear light');

	await page.keyboard.press('i');
	await click(50, 40);
	await page.keyboard.press('b');
	await stroke(10, 60, 20, 60);
	let p = await pixel(15, 60);
	check(near(p, [2, 2, 2, 1]), `twice white, taken by the eyedropper, is painted back as twice white (${p})`);
	const tip = await inPage(`const q = mode.toScreen({x: 15.5, y: 60.5}); return mode.tooltip(q.x, q.y)`);
	check(/R:2 G:2 B:2 A:1/.test(tip), `the tooltip gives the values (${tip})`);

	await items.run(page, 'blur', {radius: 2});
	await pause(500);
	p = await pixel(50, 40);
	const top = await pixel(50, 8);
	check(near(p, [2, 2, 2, 1], 1e-3) && near(top, [8, 8, 8, 1], 1e-3), `a blur keeps values beyond 1 (${p}; ${top} in the band)`);

	await items.run(page, 'flipHorizontal');
	await pause(500);
	p = await pixel(w - 1 - 50, 40);
	check(near(p, [2, 2, 2, 1], 1e-3), `a flip keeps them too (${p})`);

	await inPage(`mode.values.exposure = -3; mode.redraw();`);
	p = await pixel(w - 1 - 50, 40);
	check(near(p, [2, 2, 2, 1], 1e-3), `exposure changes only how it is seen (${p})`);

	// 16-bit colour: floats that are not linear, painted with plain red
	const deep = new Float32Array(w * h * 4).map((_, i) => (i & 3) === 3 ? 1 : (i & 3) === 0 && i < w * 4 * 10 ? 0.75 : 0.5);
	await send({command: 'load', image: {data: deep, width: w, height: h}});
	await pause(500);
	await page.keyboard.press('i');
	await click(5, 5);
	await page.keyboard.press('b');
	await stroke(10, 60, 20, 60);
	p = await pixel(15, 60);
	check(near(p, [0.75, 0.5, 0.5, 1]), `16-bit colour is painted with the colour taken (${p})`);
	check(!(await items.captions(page, ['View'])).some(c => c.startsWith('Exposure')), 'and is not linear light, so has no Exposure');

	// layers of linear light: the bottom at a quarter, over it a square of 4 (half opaque) and a band of 8; composed in floats
	const layer = (f: (x: number, y: number) => number[]) => Float32Array.from({length: w * h * 4}, (_, i) => f((i >> 2) % w, Math.floor((i >> 2) / w))[i & 3]);
	const bottom = layer(() => [0.25, 0.25, 0.25, 1]), over = layer((x, y) => y < 10 ? [8, 8, 8, 1] : x >= 40 && x < 60 && y >= 30 && y < 50 ? [4, 4, 4, 0.5] : [0, 0, 0, 0]);
	const record = (name: string, data: Float32Array) => ({name, left: 0, top: 0, width: w, height: h, opacity: 1, visible: true, blend: 'norm', data, values: {linear: true}});
	await send({command: 'load', image: {data: bottom.slice(), width: w, height: h, values: {linear: true}, layers: [record('bottom', bottom), record('over', over)]}});
	await pause(800);
	const composed = await inPage(`const r = mode.raw(); const at = i => Array.from(r.data.subarray(i * 4, i * 4 + 4)); return {type: r.data.constructor.name, linear: r.values?.linear, band: at(5 * ${w} + 50), square: at(40 * ${w} + 50), layers: r.layers.map(l => l.data.constructor.name + (l.values?.linear ? ' linear' : ''))}`);
	check(composed.type === 'Float32Array' && composed.linear && near(composed.band, [8, 8, 8, 1], 1e-3) && near(composed.square, [2.125, 2.125, 2.125, 1], 1e-3),
		`layers of linear light compose in floats (${JSON.stringify(composed)})`);
	check(composed.layers.every((l: string) => l === 'Float32Array linear'), `and are given back as floats, linear (${composed.layers})`);
	await page.keyboard.press('d');
	await page.keyboard.press('i');
	await click(50, 40);
	const own = await inPage(`return Array.from(mode.target().data.subarray(${(40 * w + 50) * 4}, ${(40 * w + 50) * 4 + 4}))`);
	await page.keyboard.press('b');
	await stroke(10, 60, 20, 60);
	p = await inPage(`return Array.from(mode.target().data.subarray(${(60 * w + 15) * 4}, ${(60 * w + 15) * 4 + 4}))`);
	check(near(p, own, 1e-4), `the brush paints on the layer what the eyedropper took from it (${p} for ${own})`);

	check(problems.length === 0, `no page problems${problems.length ? ': ' + problems.join('; ') : ''}`);
	await view.close();
	console.log(bad ? `${bad} failed` : 'all ok');
	process.exit(bad ? 1 : 0);
})();
