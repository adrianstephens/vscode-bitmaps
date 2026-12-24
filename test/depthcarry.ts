const {openPage, pause} = require('./pagehost');
import * as items from './menuitems';

// A layer's depth (its nearness) going where its pixels go, in the bitmap viewer's page, in headless Chrome (npx tsc -b first, then
// npx ts-node test/depthcarry.ts). The picture: a floor whose depth comes nearer down the picture, and a near box on it, its depth soft for a
// couple of pixels round it (as the network makes an edge). Clearing the box: the depth there is the floor's, carried in from round it, the soft
// band pushed back, one edit with the pixels that undoes; with something nearer against it, that is not carried in, and keeps its depth. Cutting it and pasting it: a layer with the box's depth. That layer moved and made
// bigger: its depth with it. The box's selection moved within the layer: its depth with it, the floor's where it was. A layer merged down: its
// depth over the one below's where it is drawn.

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

const W = 700, H = 500, w = 100, h = 80;
const X0 = 40, X1 = 60, Y0 = 20, Y1 = 60;		// the box
const floor = (y: number) => 0.2 + 0.3 * y / h;
const close = (a: number | undefined, b: number, e = 0.03) => a !== undefined && Math.abs(a - b) <= e;

(async () => {
	const problems: string[] = [], edits: string[] = [];
	let ready!: () => void;
	const readyP = new Promise<void>(r => ready = r);
	const view = await openPage({
		script: 'bitmap/bitmap.js', width: W, height: H, bitmap: true,
		problems: (m: string) => m.includes('HALF_FLOAT') || m.includes('willReadFrequently') || m.includes('GPU stall') || problems.push(m),
		host: (m: any) => m.command === 'ready' ? ready() : m.command === 'edited' && edits.push(m.label),
	});
	await readyP;
	const {page, send} = view;
	const inPage = (fn: string) => page.evaluate(`(async () => {
		const {mode} = await import('/out/webview/bitmap/modes.js'), {Selection} = await import('/out/webview/bitmap/bitmapSelection.js');
		const {float2, float3, float3x3} = await import('@isopodlabs/maths/vector');
		const box = () => new Selection(new float2.extent(float2(${X0}, ${Y0}), float2(${X1}, ${Y1})));
		${fn}
	})()` as any);
	// the depth of layer k (the current one, without k) at a point of the canvas
	const near = (x: number, y: number, k?: number): Promise<number | undefined> => inPage(`
		const l = ${k === undefined ? 'mode.layer' : `mode.stack.layers[${k}]`}, n = l.nearness;
		const i = ${x} - l.left, j = ${y} - l.top;
		return n && n.width === l.image.width && i >= 0 && j >= 0 && i < n.width && j < n.height ? n.data[j * n.width + i] : undefined;`);
	const alpha = (x: number, y: number, k = 0): Promise<number> => inPage(`const l = mode.stack.layers[${k}]; return l.image.data[((${y} - l.top) * l.image.width + ${x} - l.left) * 4 + 3];`);

	// the picture: grey floor, red box; the box's depth 0.9, soft (0.6) for two pixels round it
	// (with `front`, something nearer still standing against the box's right side, which is not behind it)
	const FRONT = 8;
	const load = async (front = false) => {
		const data = new Uint8ClampedArray(w * h * 4), nearness = new Float32Array(w * h);
		for (let y = 0; y < h; y++) {
			for (let x = 0; x < w; x++) {
				const inside = x >= X0 && x < X1 && y >= Y0 && y < Y1, soft = x >= X0 - 2 && x < X1 + 2 && y >= Y0 - 2 && y < Y1 + 2;
				data.set(inside ? [220, 30, 30, 255] : [120, 120, 120, 255], (y * w + x) * 4);
				nearness[y * w + x] = inside ? 0.9 : front && x >= X1 && x < X1 + FRONT && y >= Y0 && y < Y1 ? 0.97 : soft ? 0.6 : floor(y);
			}
		}
		await send({command: 'load', image: {data, width: w, height: h, layers: [{name: 'pic', left: 0, top: 0, width: w, height: h, opacity: 1, visible: true, blend: 'norm', data, nearness}]}});
		await pause(700);
	};

	//-------------------------------------------------------------------------
	// cleared: the floor's depth there
	await load();
	await inPage(`mode.setSelection(box()); return mode.run('clear');`);
	await pause(200);
	check(edits.at(-1) === 'Clear', `clearing is one edit (${edits.slice(-2)})`);
	check(await alpha(50, 40) === 0, 'the box is cleared');
	check(close(await near(50, 40), floor(40)), `its depth is the floor's (${await near(50, 40)}, the floor ${floor(40).toFixed(3)} there)`);
	check(close(await near(X0 - 1, 40), floor(40), 0.06), `the soft band round it is pushed back (${await near(X0 - 1, 40)})`);
	check(close(await near(10, 40), floor(40), 1e-6), `the floor away from it is as it was (${await near(10, 40)})`);
	await send({command: 'undo'});
	await pause(300);
	check(await alpha(50, 40) === 255 && close(await near(50, 40), 0.9, 1e-6) && close(await near(X0 - 1, 40), 0.6, 1e-6), `undone, the pixels and depth are as they were (${await alpha(50, 40)}, ${await near(50, 40)}, ${await near(X0 - 1, 40)})`);

	//-------------------------------------------------------------------------
	// cut and pasted: a layer with the box's depth, over the floor's
	await inPage(`mode.setSelection(box()); return mode.run('cut');`);
	await pause(200);
	check(close(await near(50, 40), floor(40)), `cut, its depth is the floor's (${await near(50, 40)})`);
	await inPage(`mode.setSelection(undefined); return mode.run('paste');`);
	await pause(800);
	check(edits.at(-1) === 'Paste' && await inPage(`return mode.stack.layers.length`) === 2, `pasting makes a layer (${edits.at(-1)})`);
	check(close(await near(50, 40, 1), 0.9, 1e-6) && close(await near(X0, Y0, 1), 0.9, 1e-6), `with the box's depth (${await near(50, 40, 1)}, ${await near(X0, Y0, 1)})`);
	check(close(await near(50, 40, 0), floor(40)), `over the floor's (${await near(50, 40, 0)})`);

	//-------------------------------------------------------------------------
	// the pasted layer moved (10, 5) and made half as big again about the box's middle: its depth with it
	const moved = await inPage(`
		const m = float3x3(float3(1.5, 0, 0), float3(0, 1.5, 0), float3(50 * -0.5 + 10, 40 * -0.5 + 5, 1));
		window.undoWarp = (await mode.warp(mode.layer, m)).undo;		// (a transform's end records it)
		return {name: mode.layer.name, near: mode.layer.nearness?.width === mode.layer.image.width};`);
	await pause(300);
	check(moved.name === 'Pasted' && moved.near, `the layer moved keeps its depth (${JSON.stringify(moved)})`);
	// (the box is now 45..75 across, 15..75 down)
	check(close(await near(60, 45), 0.9, 0.01) && close(await near(46, 16), 0.9, 0.01) && close(await near(73, 73), 0.9, 0.01), `which is where its pixels went (${await near(60, 45)}, ${await near(46, 16)}, ${await near(73, 73)})`);
	check(!(await near(30, 45) as number) && !(await near(60, 78) as number), `and not beyond them (${await near(30, 45)}, ${await near(60, 78)})`);
	await inPage(`window.undoWarp()`);
	await pause(300);
	check(close(await near(50, 40, 1), 0.9, 1e-6) && !(await near(70, 70, 1) as number), `undone, it is where it was (${await near(50, 40, 1)}, ${await near(70, 70, 1)})`);

	//-------------------------------------------------------------------------
	// the box selected and moved 20 across, within its layer
	await load();
	await inPage(`const m = float3x3(float3(1, 0, 0), float3(0, 1, 0), float3(20, 0, 1)); await mode.warp(mode.layer, m, box());`);
	await pause(300);
	check(close(await near(70, 40), 0.9, 0.01) && await alpha(70, 40) === 255, `the selection moved takes its depth (${await near(70, 40)})`);
	check(close(await near(45, 40), floor(40)), `where it was, the floor's (${await near(45, 40)})`);
	check(close(await near(10, 40), floor(40), 1e-6), `the rest as it was (${await near(10, 40)})`);

	//-------------------------------------------------------------------------
	// merged down: the upper layer's depth where it draws (its first column is clear), the lower one's elsewhere
	{
		const lower = new Uint8ClampedArray(w * h * 4).fill(120), lowerNear = new Float32Array(w * h);
		for (let y = 0; y < h; y++)
			lowerNear.fill(floor(y), y * w, (y + 1) * w);
		const bw = X1 - X0, bh = Y1 - Y0, upper = new Uint8ClampedArray(bw * bh * 4), upperNear = new Float32Array(bw * bh).fill(0.9);
		for (let i = 0; i < bw * bh; i++)
			upper.set([220, 30, 30, i % bw ? 255 : 0], i * 4);
		const layer = (name: string, left: number, top: number, width: number, height: number, data: Uint8ClampedArray, nearness: Float32Array) => ({name, left, top, width, height, opacity: 1, visible: true, blend: 'norm', data, nearness});
		await send({command: 'load', image: {data: lower, width: w, height: h, layers: [layer('floor', 0, 0, w, h, lower, lowerNear), layer('box', X0, Y0, bw, bh, upper, upperNear)]}});
		await pause(700);
		await inPage(`mode.choose(1)`);
		await pause(100);
		await items.run(page, 'mergeDown');
		await pause(500);
		check(await inPage(`return mode.stack.layers.length`) === 1, 'merged down, there is one layer');
		check(close(await near(50, 40, 0), 0.9, 1e-6), `with the upper one's depth where it draws (${await near(50, 40, 0)})`);
		check(close(await near(X0, 40, 0), floor(40), 1e-6), `the lower one's where it is clear (${await near(X0, 40, 0)})`);
		check(close(await near(10, 40, 0), floor(40), 1e-6), `and beyond it (${await near(10, 40, 0)})`);
	}

	//-------------------------------------------------------------------------
	// cleared with something in front of it beside it: what is carried in is the floor, not that; and that keeps its depth
	await load(true);
	await inPage(`mode.setSelection(box()); return mode.run('clear');`);
	await pause(200);
	check(close(await near(50, 40), floor(40)) && close(await near(X1 - 2, 40), floor(40)), `with something nearer beside it, its depth is still the floor's (${await near(50, 40)}, ${await near(X1 - 2, 40)})`);
	check(close(await near(X1 + 1, 40), 0.97, 1e-6) && close(await near(X1 + FRONT - 1, 40), 0.97, 1e-6), `and what is in front keeps its depth (${await near(X1 + 1, 40)})`);

	check(!problems.length, `no problems in the page (${problems.join(' | ')})`);
	await view.close();
	console.log(bad ? `${bad} FAILED` : 'all passed');
	process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
