const {openPage, pause} = require('./pagehost');
import * as items from './menuitems';

// Filters > Lens Blur in the bitmap viewer's page, in headless Chrome (npx tsc -p webview/tsconfig.json first, then npx ts-node -T
// test/lensblur.ts): a picture of fine black and white stripes, its left half near and its right half far (a channel it keeps). With the
// near half in focus, it stays as it was, right up to the edge (what is far and blurred does not bleed over it), and the far half goes grey;
// with the far half in focus, the near half's blur spreads a little over the edge onto it. Without a depth it is not offered, and run
// without its settings it is refused; it is one edit that undoes, and a picture of layers can take the layer's own depth. The bokeh: a band
// of depth either side of the focus as sharp; a point spread round or by the aperture's blades; the light across a disc brighter at the rim
// or in the middle; and highlights brightened only above their threshold.

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

const W = 700, H = 500, w = 80, h = 40;
const stripes = new Uint8ClampedArray(w * h * 4);
for (let i = 0; i < w * h; i++)
	stripes.set(i % 2 ? [255, 255, 255, 255] : [0, 0, 0, 255], i * 4);
const near = Float32Array.from({length: w * h}, (_, i) => (i % w) < w / 2 ? 1 : 0);	// (the left half nearest, the right half farthest)

(async () => {
	const problems: string[] = [], edits: string[] = [], waiting = new Map<number, (r: any) => void>();
	let ready!: () => void;
	const readyP = new Promise<void>(r => ready = r);
	const view = await openPage({
		script: 'bitmap/bitmap.js', width: W, height: H, bitmap: true,
		problems: (m: string) => m.includes('HALF_FLOAT') || m.includes('willReadFrequently') || m.includes('GPU stall') || problems.push(m),
		host: (m: any) => {
			if ('resultId' in m)
				waiting.get(m.resultId)?.(m.result);
			else if (m.command === 'ready')
				ready();
			else if (m.command === 'edited')
				edits.push(m.label);
		},
	});
	await readyP;
	const {page, send} = view;
	const inPage = (fn: string) => page.evaluate(`(async () => { const {mode, Mode} = await import('/out/webview/bitmap/modes.js'); ${fn} })()` as any);
	const undo = async () => { await send({command: 'undo'}); await pause(200); };
	// (the red of a row of what the tools draw on, and how far apart neighbours are there: 255 for the stripes as they were)
	const row = (): Promise<number[]> => inPage(`const t = mode.target(); return Array.from({length: t.width}, (_, x) => t.data[(20 * t.width + x) * 4])`);
	const contrast = (r: number[], x: number) => Math.abs(r[x] - r[x + 1]);
	const lens = async () => (await items.captions(page, ['Filters'])).find(c => c.startsWith('Lens blur')) ?? '';

	// without a depth: offered, but saying what it needs, and refused
	await send({command: 'load', image: {data: stripes, width: w, height: h}});
	await pause(600);
	check((await lens()).includes('needs a depth'), `without a depth it says it needs one (${await lens()})`);
	check(await items.run(page, 'lensBlur', {radius: 4, focus: 1}) === false, 'and is refused');

	// the depth a channel the picture keeps
	await send({command: 'load', image: {data: stripes, width: w, height: h, keptChannels: [{name: 'Depth', data: near.slice()}]}});
	await pause(600);
	check((await lens()).includes("by Depth's depth"), `with a channel, it takes its depth from it (${await lens()})`);
	check(await items.run(page, 'lensBlur') === false && await items.run(page, 'lensBlur', {radius: 'big', focus: 1}) === false, 'run without its settings, it is refused');

	// the near half in focus
	check(await items.run(page, 'lensBlur', {radius: 6, focus: 1}) === true, 'run with them, it is done');
	await pause(300);
	let r = await row();
	check(edits.at(-1) === 'Lens Blur', `as one edit (${edits.at(-1)})`);
	check(contrast(r, 10) === 255 && contrast(r, 37) === 255 && contrast(r, 38) === 255, `what is in focus is as it was, to the edge (${r.slice(36, 40)})`);
	check(contrast(r, 60) < 40 && Math.abs(r[60] - 128) < 30, `what is far is blurred to grey (${r.slice(58, 63)})`);
	await undo();
	r = await row();
	check(contrast(r, 60) === 255, 'which undoes');

	// the far half in focus: the near half blurred, and over the edge a little
	await items.run(page, 'lensBlur', {radius: 6, focus: 0});
	await pause(300);
	r = await row();
	check(contrast(r, 20) < 40 && contrast(r, 70) === 255, `the far half sharp, the near half grey (${r.slice(19, 22)} | ${r.slice(69, 72)})`);
	check(contrast(r, 40) < 255 && contrast(r, 40) > 0, `the near half's blur spreads over the edge onto the far half (${r.slice(39, 43)})`);
	await undo();

	// a selection limits it
	await inPage(`const {Selection} = await import('/out/webview/bitmap/bitmapSelection.js'); const {float2} = await import('@isopodlabs/maths/vector');
		mode.setSelection(new Selection(new float2.extent(float2(50, 0), float2(80, 40))))`);
	await items.run(page, 'lensBlur', {radius: 6, focus: 1});
	await pause(300);
	r = await row();
	check(contrast(r, 45) === 255 && contrast(r, 60) < 40, `only what is selected is blurred (${r.slice(44, 47)} | ${r.slice(59, 62)})`);
	await undo();
	await inPage(`mode.setSelection(undefined)`);

	// shown while pointed at, and taken away again
	// (what the window shows of a pixel of the picture)
	const seen = async (x: number, y: number) => {
		const p = await inPage(`const {float2} = await import('@isopodlabs/maths/vector'); const p = mode.toScreen(float2(${x + 0.5}, ${y + 0.5})); return [p.x, p.y]`) as [number, number];
		return (await view.shot()).at(Math.round(p[0]), Math.round(p[1]))[0] as number;
	};
	await items.run(page, 'lensBlur', {radius: 6, focus: 1});		// (the menu's settings are another's: these, then pointed at)
	await undo();
	await items.hover(page, ['Filters', 'Lens blur'], true);
	await pause(500);
	const during = [await seen(60, 20), await seen(61, 20), await seen(10, 20), await seen(11, 20)];
	await items.hover(page, ['Filters', 'Lens blur'], false);
	await pause(300);
	const after = [await seen(60, 20), await seen(61, 20)];
	r = await row();
	check(Math.abs(during[0] - during[1]) < 60 && Math.abs(during[2] - during[3]) > 200, `shown while pointed at: the far half grey, the near half sharp (${during})`);
	check(Math.abs(after[0] - after[1]) > 200 && contrast(r, 60) === 255, `and taken away after, with nothing changed (${after})`);

	// the depth of field: with the depth rising across the picture, what is within the band of the focus as sharp as it is
	const across = Float32Array.from({length: w * h}, (_, i) => (i % w) / (w - 1));
	await send({command: 'load', image: {data: stripes, width: w, height: h, keptChannels: [{name: 'Across', data: across}]}});
	await pause(600);
	await items.run(page, 'lensBlur', {radius: 6, focus: 1});
	await pause(300);
	const without = await row();
	await undo();
	await items.run(page, 'lensBlur', {radius: 6, focus: 1, band: 0.3});
	await pause(300);
	r = await row();
	check(contrast(without, 64) < 255 && contrast(r, 64) === 255 && contrast(r, 58) === 255 && contrast(r, 20) < 60,
		`a band of depth either side of the focus is as sharp (${contrast(without, 64)} → ${contrast(r, 64)}; ${contrast(r, 20)} far off)`);
	await undo();

	// a point (3 by 3, white) on black, all of it far and blurred by 12: round, it reaches as far each way; by four blades, its corners are
	// along the axes and its sides nearer in between
	const point = new Uint8ClampedArray(w * h * 4);
	for (let i = 0; i < w * h; i++)
		point.set([0, 0, 0, 255], i * 4);
	for (let y = 19; y <= 21; y++)
		for (let x = 39; x <= 41; x++)
			point.set([255, 255, 255, 255], (y * w + x) * 4);
	await send({command: 'load', image: {data: point, width: w, height: h, keptChannels: [{name: 'Far', data: new Float32Array(w * h)}]}});
	await pause(600);
	const at = (x: number, y: number): Promise<number> => inPage(`const t = mode.target(); return t.data[(${y} * t.width + ${x}) * 4]`);
	// (the mean red over a ring round the point's middle)
	const ring = (r0: number, r1: number): Promise<number> => inPage(`const t = mode.target(); let sum = 0, n = 0;
		for (let y = 0; y < t.height; y++) for (let x = 0; x < t.width; x++) { const d = Math.hypot(x - 40, y - 20); if (d >= ${r0} && d < ${r1}) { sum += t.data[(y * t.width + x) * 4]; n++; } }
		return sum / n`);
	await items.run(page, 'lensBlur', {radius: 12, focus: 1});
	await pause(300);
	const round = [await at(51, 20), await at(48, 28)];
	await undo();
	await items.run(page, 'lensBlur', {radius: 12, focus: 1, blades: 4});
	await pause(300);
	const square = [await at(51, 20), await at(48, 28)];
	check(round[0] > 0 && round[1] > 0 && square[0] > 0 && square[1] === 0, `four blades: a corner along the axis, a side across the diagonal (round ${round}; four blades ${square})`);
	await undo();
	await items.run(page, 'lensBlur', {radius: 12, focus: 1, blades: 4, rotation: 45});
	await pause(300);
	const turned = [await at(51, 20), await at(48, 28)];
	check(turned[1] > 0, `turned 45°, a corner along the diagonal (${turned})`);
	await undo();
	await items.run(page, 'lensBlur', {radius: 12, focus: 1, blades: 4, curvature: 1});
	await pause(300);
	check(await at(48, 28) > 0, 'curved all the way, the blades are round');
	await undo();

	// however it is spread, the point's light is all there: 9 pixels of white
	const light = async (params: Record<string, number>) => {
		await items.run(page, 'lensBlur', {radius: 12, focus: 1, ...params});
		await pause(300);
		const sum = await inPage(`const t = mode.target(); let s = 0; for (let i = 0; i < t.width * t.height; i++) s += t.data[i * 4]; return s / 255`);
		await undo();
		return sum as number;
	};
	const sums = [await light({}), await light({blades: 5}), await light({blades: 6, curvature: 0.5}), await light({rim: 1}), await light({rim: -1})];
	check(sums.every(v => Math.abs(v - 9) < 9 * 0.2), `the point's light is kept, however it is spread (${sums.map(v => v.toFixed(1))} of 9)`);

	// the light across a disc: brighter toward the rim (a soap bubble), or in the middle (soft)
	await items.run(page, 'lensBlur', {radius: 12, focus: 1, rim: 1});
	await pause(300);
	const bubble = [await ring(0, 5), await ring(7, 10)];
	await undo();
	await items.run(page, 'lensBlur', {radius: 12, focus: 1, rim: -1});
	await pause(300);
	const soft = [await ring(0, 5), await ring(7, 10)];
	await undo();
	check(bubble[0] < bubble[1] && soft[0] > soft[1], `a bright rim, or a bright middle (${bubble.map(Math.round)}; ${soft.map(Math.round)})`);

	// highlights: brightened only above the threshold (a mid grey picture is not one, until the threshold is under it)
	const grey = new Uint8ClampedArray(w * h * 4).fill(128);
	await send({command: 'load', image: {data: grey, width: w, height: h, keptChannels: [{name: 'Far', data: new Float32Array(w * h)}]}});
	await pause(600);
	await items.run(page, 'lensBlur', {radius: 6, focus: 1, bright: 1, threshold: 0.8});
	await pause(300);
	const below = await at(40, 20);
	await undo();
	await items.run(page, 'lensBlur', {radius: 6, focus: 1, bright: 1, threshold: 0.3});
	await pause(300);
	const above = await at(40, 20);
	await undo();
	check(Math.abs(below - 128) <= 2 && above > 150, `a highlight is what is above the threshold (${below} under it; ${above} over it)`);
	// (and is brightened only as it is spread: one in focus is as it was)
	await send({command: 'load', image: {data: grey, width: w, height: h, keptChannels: [{name: 'Depth', data: near.slice()}]}});
	await pause(600);
	await items.run(page, 'lensBlur', {radius: 6, focus: 1, bright: 1, threshold: 0.3});
	await pause(300);
	const sharp = await at(10, 20), spread = await at(70, 20);
	await undo();
	check(Math.abs(sharp - 128) <= 2 && spread > 150, `a highlight in focus is not brightened, one blurred is (${sharp}; ${spread})`);

	// the menu's aperture, as it says
	check((await items.captions(page, ['Filters', 'Lens blur'])).some(c => c.startsWith('Aperture: round')), 'the menu has the aperture, round to begin with');
	await items.choose(page, ['Filters', 'Lens blur', 'Aperture', 'Blades', '6 blades']);
	check((await items.captions(page, ['Filters', 'Lens blur'])).some(c => c.startsWith('Aperture: 6 blades')), 'and six blades chosen');

	// a picture of layers: the layer's own depth comes first
	await send({command: 'load', image: {data: stripes, width: w, height: h, keptChannels: [{name: 'Depth', data: near.slice()}],
		layers: [{name: 'pic', left: 0, top: 0, width: w, height: h, opacity: 1, visible: true, blend: 'norm', data: stripes}]}});
	await pause(700);
	await items.choose(page, ['Layer', 'pic', 'Add depth', 'From a channel', 'Depth']);
	await pause(200);
	const sources = await inPage(`return mode.depths().map(d => d.name)`);
	check(JSON.stringify(sources) === '["pic","Depth"]', `the layer's depth, then the channels (${sources})`);
	await items.run(page, 'lensBlur', {radius: 6, focus: 1, depth: 'pic'});
	await pause(300);
	r = await row();
	check(contrast(r, 10) === 255 && contrast(r, 60) < 40, `a layer is blurred by its own depth (${r.slice(9, 12)} | ${r.slice(59, 62)})`);

	check(!problems.length, `no page errors${problems.length ? ': ' + problems.join(' / ') : ''}`);
	await view.close?.();
	process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
