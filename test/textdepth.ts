const {openPage, pause} = require('./pagehost');
import * as items from './menuitems';
import * as bitmap from '@isopodlabs/binary_bitmaps';

// A text's depth (layertext.ts), in the bitmap viewer's page in headless Chrome (npx tsc -p webview/tsconfig.json first, then
// npx ts-node -O '{"lib":["es2022","dom"]}' test/textdepth.ts): a text layer over a picture whose depth is all far. Depth is off until it is turned on;
// on, the letters are as near as it says and the rest of the text's pixels carry nothing; the layer style's bevel makes the edges of the letters
// less near than their middles (round when it is smooth, by the drop among its settings); a bulge brings the middle of the text nearer than its
// ends, by the share Warp Text says; the depth view shows the text's depth over the picture's; the
// settings are kept in the layer's blocks (and a PSD keeps that block); and an undo takes the depth away again.

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

(async () => {
	const problems: string[] = [];
	const view = await openPage({
		script: 'bitmap/bitmap.js', width: 700, height: 700, bitmap: true,
		problems: (m: string) => m.includes('HALF_FLOAT') || m.includes('willReadFrequently') || problems.push(m),
		host: (m: any) => m.command === 'error' && problems.push(m.message),
	});
	const {send, page} = view;
	const W = 1500, H = 1000, colour = new Uint8ClampedArray(W * H * 4).fill(200), far = new Float32Array(W * H);
	await send({command: 'load', image: {data: colour, width: W, height: H, layers: [{name: 'Background', left: 0, top: 0, width: W, height: H, opacity: 1, visible: true, blend: 'norm', data: colour, nearness: far}]}});
	await pause(800);

	await items.choose(page, ['Layer', 'New text layer']);
	await pause(400);

	// what the current (text) layer's pixels and nearness are: the nearness of its letters (alpha over 200) at their most and least, how near the
	// letters are in the left, middle and right thirds, and how near the middles of the strokes (furthest in) are against their edges
	const measure = () => page.evaluate(`(async () => {
		const {mode} = await import('/out/webview/bitmap/modes.js');
		const layer = mode.layer, img = layer.image, near = layer.nearness;
		if (!near)
			return {kind: layer.kind, none: true};
		const {width: w, height: h} = img, a = i => img.data[i * 4 + 3];
		let lo = 1, hi = 0, thirds = [[0, 0], [0, 0], [0, 0]], edges = [0, 0], middles = [0, 0], clear = 0, clearN = 0;
		const solid = i => a(i) > 200;
		for (let y = 1; y < h - 1; y++)
			for (let x = 1; x < w - 1; x++) {
				const i = y * w + x, v = near.data[i];
				if (!solid(i)) {
					if (a(i) === 0) { clear += v; clearN++; }
					continue;
				}
				lo = Math.min(lo, v); hi = Math.max(hi, v);
				const t = thirds[Math.min(2, Math.floor(3 * x / w))]; t[0] += v; t[1]++;
				const all = [i - 1, i + 1, i - w, i + w].every(solid), any = [i - 1, i + 1, i - w, i + w].some(j => a(j) === 0);
				if (any) { edges[0] += v; edges[1]++; }
				else if (all && [i - 2, i + 2, i - 2 * w, i + 2 * w].every(j => j >= 0 && j < w * h && solid(j))) { middles[0] += v; middles[1]++; }
			}
		return {kind: layer.kind, same: near.width === w && near.height === h, lo, hi, thirds: thirds.map(([s, n]) => n ? s / n : NaN), edge: edges[0] / edges[1], middle: middles[0] / middles[1], left: layer.left, top: layer.top, w, h};
	})()`);

	const before = await measure();
	check(before.kind === 'text' && before.none, `a new text has no depth (${JSON.stringify(before)})`);
	check(!await items.active(page, ['Depth']), 'and its Depth is off');
	const textName = await page.evaluate(`(async () => (await import('/out/webview/bitmap/modes.js')).mode.layer.name)()`) as string;
	const strip = await items.captions(page, ['Layer', textName]);
	check(!strip.some(c => /^(Add depth|Depth \()/.test(c)), `its layer's own menu has no depth from the picture, the text's Depth being its depth (${strip.filter(c => /depth/i.test(c))})`);

	await items.choose(page, ['Depth']);
	await pause(300);
	check(await items.active(page, ['Depth']), 'Depth turned on');
	const flat = await measure();
	check(flat.same && Math.abs(flat.lo - 0.5) < 1e-6 && Math.abs(flat.hi - 0.5) < 1e-6, `its letters are as near as it says, 50% (${flat.lo}..${flat.hi})`);

	await items.turn(page, ['Depth'], 4);
	await pause(200);
	const nearer = await measure();
	check(Math.abs(nearer.hi - 0.7) < 1e-6, `turned up four steps they are at 70% (${nearer.hi})`);

	// the layer style's bevel: the edges of the strokes back from their middles, round while it is smooth, straight with a chisel; how much less
	// near, among its settings (which a layer with no depth does not have)
	const bevel = ['Layer', textName, 'Layer style', 'Bevel & emboss'];
	await items.choose(page, bevel);
	await pause(300);
	const round = await measure();
	check(round.middle > round.edge + 0.02 && round.hi <= 0.7 + 1e-6, `with a bevel the strokes' middles (${round.middle?.toFixed(3)}) are nearer than their edges (${round.edge?.toFixed(3)})`);
	await items.choose(page, [...bevel, 'Technique', 'Chisel hard']);
	await pause(300);
	const straight = await measure();
	check(round.edge > straight.edge, `a smooth bevel comes up from the edges faster than a chiselled one (${round.edge?.toFixed(3)} > ${straight.edge?.toFixed(3)})`);
	check((await items.captions(page, bevel)).some(c => c.startsWith('Depth drop')), 'the bevel has the depth\'s drop among its settings');
	await items.turn(page, [...bevel, 'Depth drop'], 2);
	await pause(300);
	const deeper = await measure();
	check(deeper.edge < straight.edge - 0.01 && deeper.hi <= 0.7 + 1e-6, `a bigger drop takes the edges further back (${deeper.edge?.toFixed(3)} < ${straight.edge?.toFixed(3)})`);

	// the warp: a bulge brings the middle out, and the depth's share of it can be turned down to nothing, or the other way
	await items.choose(page, ['Transform', 'Warp Text', 'Style', 'Bulge']);
	await pause(300);
	const bulge = await measure();
	check(bulge.thirds[1] > bulge.thirds[0] + 0.02 && bulge.thirds[1] > bulge.thirds[2] + 0.02, `bulged, the middle of the text is nearer than its ends (${bulge.thirds.map((v: number) => v.toFixed(3))})`);
	check((await items.captions(page, ['Transform', 'Warp Text'])).some(c => c.startsWith('Depth')), 'Warp Text says how much of its bend is depth');
	await items.turn(page, ['Transform', 'Warp Text', 'Depth'], -8);
	await pause(200);
	const back = await measure();
	check(back.thirds[1] < back.thirds[0] - 0.02, `turned the other way, the middle goes back (${back.thirds.map((v: number) => v.toFixed(3))})`);

	// the depth view: the text on a surface of its own depth over the picture's (which is all far), and nowhere it does not cover
	const composed = await page.evaluate(`(async () => {
		const {mode} = await import('/out/webview/bitmap/modes.js');
		const surfaces = mode.surfaces(), under = surfaces[0].depth, d = surfaces.at(-1).depth, layer = mode.layer, img = layer.image;
		let text = 0, textN = 0, none = 0;
		for (let y = 0; y < d.height; y++)
			for (let x = 0; x < d.width; x++) {
				const lx = x - layer.left, ly = y - layer.top, inside = lx >= 0 && ly >= 0 && lx < img.width && ly < img.height;
				const a = inside ? img.data[(ly * img.width + lx) * 4 + 3] : 0, v = d.data[y * d.width + x];
				if (a === 255) { text = Math.max(text, Math.abs(v - layer.nearness.data[ly * img.width + lx])); textN++; }
				else if (a === 0 && v < 0) none++;
			}
		return {surfaces: surfaces.length, w: d.width, h: d.height, text, textN, none, rest: under.data.reduce((m, v) => Math.max(m, v), 0)};
	})()`);
	check(composed.surfaces === 2 && composed.w === W && composed.h === H && composed.textN > 100 && composed.text < 1e-6 && composed.none > W * H / 2 && composed.rest === 0, `the view draws the text on its own depth over its letters, over the picture on the picture's (${JSON.stringify(composed)})`);
	// the depth view: the text is edited there by its menu (its box put away); a menu got before the view came up still works
	const faceNear = () => page.evaluate(`(async () => {
		const {mode} = await import('/out/webview/bitmap/modes.js');
		const l = mode.layer, img = l.image, d = mode.surfaces().at(-1).depth;
		let i = 0;
		while (img.data[i * 4 + 3] < 255) i++;
		const x = i % img.width + l.left, y = Math.floor(i / img.width) + l.top;
		return {layer: +l.nearness.data[i].toFixed(4), view: +d.data[y * d.width + x].toFixed(4), box: document.querySelector('.textedit-host')?.style.display};
	})()`);
	await page.evaluate(`(async () => {
		const {mode} = await import('/out/webview/bitmap/modes.js'), {mergeItems} = await import('/out/webview/common/cascade.js');
		window.heldNear = mergeItems(mode.menu()).find(i => i.caption?.().startsWith('Depth:'));
	})()`);
	const flatNear = await faceNear();
	await items.choose(page, ['View', '3D view']);
	await pause(400);
	check(await items.active(page, ['View', '3D view']), 'the depth view comes up');
	const inView = await faceNear();
	check(inView.box === 'none' && flatNear.box !== 'none', `and the text's box is put away there (${flatNear.box} → ${inView.box})`);
	check((await items.captions(page, [])).some((c: string) => c.startsWith('Depth:')), 'but its Depth is still in the menu');
	const transform = await items.captions(page, ['Transform']);
	check(transform.some((c: string) => c.startsWith('Warp Text')) && !transform.some((c: string) => c.startsWith('Free Transform')), `and Transform too, with Warp Text but no transform box (${transform})`);
	await page.evaluate(`window.heldNear.wheel(-2)`);
	await pause(200);
	const held = await faceNear();
	check(Math.abs(held.layer - (flatNear.layer - 0.1)) < 1e-3 && held.view === held.layer, `a menu got before the view came up still changes it, and the view's depth follows (${flatNear.layer} → ${held.layer}, view ${held.view})`);
	await items.turn(page, ['Depth'], 2);
	await pause(200);
	const turned = await faceNear();
	check(Math.abs(turned.layer - flatNear.layer) < 1e-3 && turned.view === turned.layer, `as does the menu in the view (${turned.layer}, view ${turned.view})`);

	// seen from the side, the text stands out over the picture, which is all still there behind it (the layers are drawn in their order, each
	// on its own depth): as much of the dark round the picture shows as with the text flat on it, where a hole behind the text would show more
	await page.evaluate(`(async () => {
		const {mode} = await import('/out/webview/bitmap/modes.js'), {float3, float3x3} = await import('@isopodlabs/maths/vector');
		const o = mode.view3d.navigation, a = 0.5, c = Math.cos(a), s = Math.sin(a);
		const centre = float3(0.5, 0.33, 0.15), dist = o.eye.sub(centre).len();
		o.basis = float3x3(float3(c, 0, s), float3(0, -1, 0), float3(-s, 0, -c));
		o.eye = centre.add(o.basis.z.scale(dist));
		mode.redraw();
	})()`);
	await pause(400);
	const dark = (p: number[]) => p[0] >= 25 && p[0] <= 75 && Math.abs(p[0] - p[1]) < 8 && Math.abs(p[1] - p[2]) < 8;
	const standing = await view.shot('textdepth-side'), letters = standing.count((p: number[]) => p[0] < 20 && p[1] < 20 && p[2] < 20);
	await items.choose(page, ['Depth']);
	await pause(400);
	const lying = await view.shot('textdepth-side-flat');
	const off = await page.evaluate(`(async () => {
		const {mode} = await import('/out/webview/bitmap/modes.js'), items = mode.layer.blocks.Dpth?.descriptor.items;
		return {near: !!mode.layer.nearness, enab: items?.enab?.value, face: items?.near?.value};
	})()`);
	check(!off.near && off.enab === false && Math.abs(off.face - 0.7) < 1e-6, `turned off, the text has no depth, but its settings are kept (${JSON.stringify(off)})`);
	check(standing.count(dark) <= lying.count(dark) + 200 && letters > 100, `from the side nothing behind the standing text is missing (${standing.count(dark)} dark pixels, ${lying.count(dark)} with it flat; ${letters} of the letters)`);
	await items.choose(page, ['Depth']);
	await pause(200);

	await items.choose(page, ['View', '3D view']);
	await pause(500);		// (it closes, back into the flat picture, first)
	check((await faceNear()).box !== 'none', 'out of the view, the box is back');

	// what is kept: the settings in the layer's blocks (read back as the text's), which a PSD keeps
	const kept = await page.evaluate(`(async () => {
		const {mode} = await import('/out/webview/bitmap/modes.js');
		const d = mode.layer.blocks.Dpth;
		return d && {classId: d.descriptor.classId, items: Object.fromEntries(Object.entries(d.descriptor.items).map(([k, v]) => [k, v.value]))};
	})()`);
	check(!!kept && Math.abs(kept.items.near - 0.7) < 1e-9 && Math.abs(kept.items.bvlD - 0.2) < 1e-9 && kept.items.bvlW === undefined, `the layer's blocks keep the depth (${JSON.stringify(kept)})`);
	if (kept) {
		const image = new bitmap.LayerImage('2d', 4, 4, {RGBA: {width: 4, height: 4, array: Uint8Array, getPixels: async () => new Uint8Array(64)} as any}) as any;
		const layer = new bitmap.LayerImage('2d', 4, 4, {RGBA: {width: 4, height: 4, array: Uint8Array, getPixels: async () => new Uint8Array(64)} as any}) as any;
		layer.name = 'text';
		layer.blocks = {Dpth: {key: 'Dpth', version: 16, descriptor: {name: '', classId: kept.classId, items: {near: {type: 'doub', value: kept.items.near}, bvlD: {type: 'doub', value: kept.items.bvlD}}}}};
		image.getLayer = (i: number) => i === 0 ? layer : undefined;
		image.depth = 1;
		const back = await bitmap.PSD.load(await bitmap.PSD.save(image));
		const items = (back.getLayer(0) as any)?.blocks?.Dpth?.descriptor?.items;
		check(items?.near?.value === kept.items.near && items?.bvlD?.value === kept.items.bvlD, `and a PSD keeps the block (${JSON.stringify(items)})`);
	}

	// undone, step by step, back to before Depth was turned on
	const undone = await page.evaluate(`(async () => {
		const {Mode} = await import('/out/webview/bitmap/modes.js');
		const {mode} = await import('/out/webview/bitmap/modes.js');
		let steps = 0;
		while (mode.layer.blocks.Dpth && steps < 30) {
			Mode.history.undo();
			steps++;
		}
		return {near: !!mode.layer.nearness, block: !!mode.layer.blocks.Dpth, steps};
	})()`);
	check(!undone.near && !undone.block, `undone, the text has no depth again (${JSON.stringify(undone)})`);

	check(!problems.length, `no problems (${problems})`);
	await view.close?.();
	process.exit(bad ? 1 : 0);
})();
