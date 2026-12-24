const {openPage, pause} = require('./pagehost');
import * as items from './menuitems';

// Painting on the depth view, in the bitmap viewer's page, in headless Chrome (npx tsc -b first, then npx ts-node test/depthpaint.ts): a picture
// of a red left half and a blue right half whose depth has a near disc in the middle, over a layer of what is behind the disc (green, far).
// From the front a point of the window is the point of the picture the flat view would have there, and a stroke paints the picture; from the
// side the points are where the current layer's surface is seen (the round trip holds), with the layer behind chosen a stroke over the gap
// the disc leaves paints it, and a stroke sliding off the disc on to the background behind it is not drawn across what the disc hides.

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

const W = 200, H = 200;
const WHITE = (p: number[]) => p[0] > 230 && p[1] > 230 && p[2] > 230;

(async () => {
	const problems: string[] = [];
	let ready!: () => void;
	const readyP = new Promise<void>(r => ready = r);
	const view = await openPage({
		script: 'bitmap/bitmap.js', width: 700, height: 700, bitmap: true,
		problems: (m: string) => m.includes('HALF_FLOAT') || m.includes('willReadFrequently') || m.includes('GPU stall') || problems.push(m),
		host: (m: any) => m.command === 'ready' ? ready() : m.command === 'error' && problems.push(m.message),
	});
	await readyP;
	const {page, send} = view;
	const inPage = (fn: string): Promise<any> => page.evaluate(`(async () => { const {mode} = await import('/out/webview/bitmap/modes.js'); ${fn} })()` as any);
	const pixel = (layer: number, x: number, y: number): Promise<number[]> => inPage(`const l = mode.stack.layers[${layer}].image, i = (${y} * l.width + ${x}) * 4; return Array.from(l.data.slice(i, i + 4))`);
	const whites = (layer: number): Promise<number> => inPage(`const d = mode.stack.layers[${layer}].image.data; let n = 0; for (let i = 0; i < d.length; i += 4) n += d[i] > 230 && d[i + 1] > 230 && d[i + 2] > 230 ? 1 : 0; return n`);
	const screen = (x: number, y: number): Promise<[number, number]> => inPage(`const p = mode.toScreen({x: ${x}, y: ${y}}); return [p.x, p.y]`);
	const image = (x: number, y: number): Promise<{x: number, y: number, on: boolean}> => inPage(`const p = mode.toImage(${x}, ${y}); return {x: p.x, y: p.y, on: !!mode.view3d.hit(${x}, ${y}, mode.toolDepth())}`);
	const drag = async (points: [number, number][]) => {
		await page.mouse.move(...points[0]);
		await page.mouse.down();
		for (const p of points.slice(1))
			await page.mouse.move(...p, {steps: 4});
		await page.mouse.up();
		await pause(300);
	};

	const colour = new Uint8ClampedArray(W * H * 4), green = new Uint8ClampedArray(W * H * 4), near = new Float32Array(W * H), far = new Float32Array(W * H);
	for (let y = 0; y < H; y++)
		for (let x = 0; x < W; x++) {
			colour.set(x < W / 2 ? [220, 30, 30, 255] : [30, 30, 220, 255], (y * W + x) * 4);
			green.set([30, 200, 30, 255], (y * W + x) * 4);
			near[y * W + x] = Math.hypot(x - 100, y - 100) < 40 ? 1 : 0;
		}
	const layer = (name: string, data: Uint8ClampedArray, visible: boolean, nearness?: Float32Array) => ({name, left: 0, top: 0, width: W, height: H, opacity: 1, visible, blend: 'norm', data, nearness});
	let bg = 0;		// (the picture's layer: over the fill, when there is one)
	const load = async (fill: boolean) => {
		await send({command: 'load', image: {data: colour, width: W, height: H, layers: [...fill ? [layer('Depth fill', green, true, far)] : [], layer('Background', colour, true, near)]}});
		bg = fill ? 1 : 0;
		await pause(600);
		await inPage(`mode.choose(${bg})`);
		await items.choose(page, ['View', '3D view']);
		await pause(500);
	};
	const side = (back = 1) => inPage(`const {float3, float3x3} = await import('@isopodlabs/maths/vector');
		const o = mode.view3d.navigation, a = 0.6, c = Math.cos(a), s = Math.sin(a);
		const centre = float3(0.5, 0.5, 0.15), dist = o.eye.sub(centre).len() * ${back};
		o.basis = float3x3(float3(c, 0, s), float3(0, -1, 0), float3(-s, 0, -c));
		o.eye = centre.add(o.basis.z.scale(dist));
		mode.redraw();`);

	await load(true);
	check(await items.active(page, ['View', '3D view']), 'the depth view is on');
	check(await inPage(`return mode.target() === mode.stack.layers[${bg}].image`), 'and the tools draw on the layer');

	// from the front: the window's points and the picture's go both ways, on the disc and off it
	let worst = 0;
	for (const [x, y] of [[20, 20], [100, 100], [80, 110], [150, 30], [180, 170]]) {
		const s = await screen(x + 0.5, y + 0.5), p = await image(...s);
		worst = Math.max(worst, Math.hypot(p.x - x - 0.5, p.y - y - 0.5));
	}
	check(worst < 1, `from the front, a point of the picture is found again where it is seen (off by at most ${worst.toFixed(2)})`);

	// a white brush stroke from the front, across the disc: the layer is painted all along it, the hidden one not at all
	await page.keyboard.press('x');
	await page.keyboard.press('b');
	await drag([await screen(30, 100), await screen(170, 100)]);
	const along = [];
	for (const x of [35, 59, 60, 61, 100, 139, 140, 141, 165])
		along.push(WHITE(await pixel(bg, x, 100)));
	check(along.every(w => w), `a stroke from the front paints the picture all across the disc (${along})`);
	check(!WHITE(await pixel(bg, 100, 130)), 'and not off the stroke');
	check(await whites(0) === 0, 'nor what is behind the disc');
	await send({command: 'undo'});
	await pause(300);
	check(!WHITE(await pixel(bg, 100, 100)), 'undone, it is gone');

	// from the side: the round trip holds where the current layer's surface is seen
	await side();
	await pause(300);
	worst = 0;
	let hits = 0;
	const line: {sx: number, x: number, on: boolean}[] = [];
	for (let sx = 100; sx < 600; sx += 4) {
		const p = await image(sx, 350);
		line.push({sx, x: p.x, on: p.on});
		if (!p.on || p.x < 1 || p.x > W - 1)
			continue;
		const back = await inPage(`const p = mode.toScreen({x: ${p.x}, y: ${p.y}}); return [p.x, p.y]`);
		worst = Math.max(worst, Math.hypot(back[0] - sx, back[1] - 350));
		hits++;
	}
	check(hits > 50 && worst < 2, `from the side, a point of the window is found again from the picture's point (${hits} points, off by at most ${worst.toFixed(2)})`);
	// (the gap beside the disc: where the picture's surface is not met, but that of the layer behind it is, once that is chosen)
	await inPage(`mode.choose(0)`);
	const gap = [];
	for (const l of line.filter(l => !l.on))
		if (await inPage(`return !!mode.view3d.hit(${l.sx}, 350, mode.toolDepth())`))
			gap.push(l);
	check(gap.length > 3, `and the gap beside the disc is on the surface of the layer behind it (${gap.length} points across it)`);
	check(await inPage(`return mode.target() === mode.stack.layers[0].image`), 'which, chosen, is drawn on');

	// with the layer behind chosen, a stroke in the gap paints it, not the picture
	if (gap.length > 3) {
		const mid = gap[Math.floor(gap.length / 2)];
		const before = await whites(bg);
		await page.mouse.move(mid.sx, 330);
		await drag([[mid.sx, 330], [mid.sx, 370]]);
		const filled = await whites(0);
		check(filled > 50, `a stroke over the gap paints what is behind the disc (${filled} pixels)`);
		check(await whites(bg) === before, 'and not the picture');
		await inPage(`mode.choose(${bg})`);
		check(await inPage(`return mode.target() === mode.stack.layers[${bg}].image`), 'the picture chosen again, the tools draw on it again');
	}

	// with nothing behind the disc: a stroke sliding off its edge on to the background is not drawn across what the disc hides
	await load(false);
	await side(2.5);		// (further off, for all the disc to be seen)
	await pause(300);
	// (where the surface is seen along a line across the window: what is not, the gap the disc leaves, is left out)
	const run: {sx: number, x: number, y: number}[] = [];
	for (let sx = 0; sx < 700; sx += 2) {
		const p = await inPage(`const h = mode.view3d.hit(${sx}, 350, mode.toolDepth()); return h && {x: h.x, y: h.y}`);
		if (p)
			run.push({sx, x: p.x, y: p.y});
	}
	const jump = run.findIndex((r, i) => i > 0 && r.sx - run[i - 1].sx === 2 && Math.abs(r.x - run[i - 1].x) > 15);
	check(jump > 0, `from the side, the picture jumps where the disc's edge hides what is behind it (${jump > 0 ? `${run[jump - 1].x.toFixed(0)} to ${run[jump].x.toFixed(0)}` : 'no jump'})`);
	if (jump > 0) {
		const a = run[jump - 1], b = run[jump], lo = Math.min(a.x, b.x), hi = Math.max(a.x, b.x);
		await page.mouse.move(run[jump - 8].sx, 350);
		await drag([[run[jump - 8].sx, 350], [run[jump + 8].sx, 350]]);
		const row = Math.round(b.y), ends = [await pixel(bg, Math.round(run[jump - 4].x), Math.round(run[jump - 4].y)), await pixel(bg, Math.round(run[jump + 4].x), Math.round(run[jump + 4].y))];
		check(ends.every(WHITE), `the stroke paints both sides of the edge (${ends.map(p => p.join(',')).join(' ')})`);
		const hidden = [];
		for (let x = Math.ceil(lo + 8); x < hi - 8; x += 2)
			hidden.push(WHITE(await pixel(bg, x, row)));
		check(hidden.length > 0 && hidden.every(w => !w), `and not what the disc hides between them (${Math.round(lo)}..${Math.round(hi)}: ${hidden.filter(w => w).length} of ${hidden.length} painted)`);
	}
	await view.shot('depth-paint-side');

	await items.choose(page, ['View', '3D view']);
	await pause(300);
	check(await inPage(`const p = mode.toImage(350, 350), q = mode.pan.toImage(350, 350); return Math.abs(p.x - q.x) + Math.abs(p.y - q.y) < 1e-6`), 'with the view off, the tools are on the flat picture again');

	check(!problems.length, `nothing is reported${problems.length ? ': ' + problems.join('; ') : ''}`);
	await view.close();
	process.exit(bad ? 1 : 0);
})();
