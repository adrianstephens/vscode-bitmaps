import { glyphOutlines } from '../src/fonts';

// Text carried by a perspective (layertext.ts carryText): the transform and the perspective that composeText finds put the corners of the text's
// extent where the map put them, widths foreshorten with the distance (not only the heights), what the layer's blocks keep comes back, and a
// text layer's outlines (from the fonts, by the extension) carried by textCurve come where the drawn text is.
// Run: npx tsc -p webview/tsconfig.json, then npx ts-node test/textdistort.ts
declare const window: any;
const {openPage} = require('./pagehost');
let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

(async () => {
	const view = await openPage({modules: {t: 'bitmap/layers/layertext.js?internals', s: 'bitmap/layers/layershape.js', v: '@isopodlabs/maths/vector'}, programs: true}), {page} = view;

	await page.evaluate(() => {
		const w = window as any;
		w.make = () => w.t.readText(w.t.newTextBlocks('Hello World', w.v.float2(30, 90), w.t.defaultStyle('ArialMT', 40, {r: 0, g: 0, b: 0}), 0));
		// a mild projective map: a keystone and a shear, a little perspective
		w.map = ({x, y}: any) => { const z = 1 + 0.0006 * x + 0.0004 * y; return w.v.float2((0.95 * x + 0.12 * y + 10) / z, (0.05 * x + 1.02 * y + 6) / z); };
		// the same as a matrix (a point as a row: x' = x m.x.x + y m.y.x + m.z.x, ...)
		w.matrix = () => w.v.float3x3(w.v.float3(0.95, 0.05, 0.0006), w.v.float3(0.12, 1.02, 0.0004), w.v.float3(10, 6, 1));
	});

	// 1: after carrying, the corners of the text's extent are where the map puts them
	const r1 = await page.evaluate(() => {
		const {t, v, make, map, matrix} = window as any, spec = make(), layout = t.layoutText(spec);
		const corners = [[1, 1], [1, -1], [-1, 1], [-1, -1]].map(([x, y]) => layout.area.centre().add(v.float2(x, y).mul(layout.area.size().scale(0.5))));
		const before = corners.map((p: any) => t.textMap(spec, layout.area)(p));
		const ok = t.composeText(spec, matrix(), layout.area);
		const after = corners.map((p: any) => t.textMap(spec, layout.area)(p));
		const err = Math.max(...after.map((p: any, i: number) => { const w = map(before[i]); return Math.hypot(p.x - w.x, p.y - w.y); }));
		return {ok, err, perspective: spec.perspective, warp: spec.warp};
	});
	check(r1.ok, 'a perspective is carried by the text');
	check(r1.err < 1e-6, `its corners are where the map put them (error ${r1.err})`);
	check(!!r1.perspective && !r1.warp, `the text keeps a perspective, not a warp ${JSON.stringify(r1.perspective)}`);

	// 2: it foreshortens widths: the same letter is narrower where the divisor is greater
	const r2 = await page.evaluate(() => {
		const {t, v} = window as any, spec = t.readText(t.newTextBlocks('II', v.float2(0, 50), t.defaultStyle('ArialMT', 40, {r: 0, g: 0, b: 0}), 0));
		spec.perspective = [0.004, 0];
		const map = t.textMap(spec, t.layoutText(spec).area), near = map(v.float2(10, 0)).x - map(v.float2(0, 0)).x, far = map(v.float2(110, 0)).x - map(v.float2(100, 0)).x;
		return {near, far};
	});
	check(r2.far < r2.near * 0.8, `a width is less far along the perspective (${r2.far.toFixed(2)} against ${r2.near.toFixed(2)})`);

	// 3: the blocks keep it, and a text without any has none
	const r3 = await page.evaluate(() => {
		const {t, make, matrix} = window as any, spec = make(), blocks = t.newTextBlocks('Hi', (window as any).v.float2(0, 0), t.defaultStyle('ArialMT', 20, {r: 0, g: 0, b: 0}), 0);
		t.composeText(spec, matrix(), t.layoutText(spec).area);
		const kept = t.readText(t.withText(blocks, spec)), plain = t.readText(blocks);
		return {kept: kept.perspective, want: spec.perspective, plain: plain.perspective, stripped: Object.keys(t.withoutText(t.withText(blocks, spec)))};
	});
	check(!!r3.kept && Math.abs(r3.kept[0] - r3.want[0]) < 1e-9 && Math.abs(r3.kept[1] - r3.want[1]) < 1e-9, `the blocks keep the perspective ${JSON.stringify(r3.kept)}`);
	check(!r3.plain && !r3.stripped.includes('Prsp'), 'a text without one has none, and it goes with the text');

	// 4: a move by the handle is a move on the canvas, with perspective
	const r4 = await page.evaluate(() => {
		const {t, v, make, matrix} = window as any, spec = make(), area = t.layoutText(spec).area;
		t.composeText(spec, matrix(), area);
		const p = area.centre(), at = t.textMap(spec, area)(p);
		t.shiftText(spec, 12, -7);
		const now = t.textMap(spec, area)(p);
		return {dx: now.x - at.x, dy: now.y - at.y};
	});
	check(Math.abs(r4.dx - 12) < 1e-6 && Math.abs(r4.dy + 7) < 1e-6, `moved (${r4.dx.toFixed(3)}, ${r4.dy.toFixed(3)})`);

	// 5: the outlines the extension draws come where the text is drawn
	const spec = await page.evaluate(() => JSON.stringify((() => { const t = window.t, spec = window.make(); return t.glyphRuns(spec, t.layoutText(spec).lines); })()));
	const {runs} = JSON.parse(spec);
	const outline = await glyphOutlines(runs);
	check(outline.missing === 0 && outline.curve.length > 0, `the fonts gave outlines (${outline.curve.length} points, ${outline.missing} missing)`);
	const near = (bend: number) => page.evaluate((curve: any[], bend: number) => {
		const {t, make, matrix} = window as any, spec = make();
		t.composeText(spec, matrix(), t.layoutText(spec).area);
		if (bend)
			spec.warp = {style: 'warpArc', bend, horizontal: 0, vertical: 0, down: false};
		const {left, top, image: img} = t.renderText(spec, t.layoutText(spec)), alpha = (x: number, y: number) => { let m = 0; for (let j = -2; j <= 2; j++) for (let i = -2; i <= 2; i++) { const X = Math.round(x) - left + i, Y = Math.round(y) - top + j; if (X >= 0 && Y >= 0 && X < img.width && Y < img.height) m = Math.max(m, img.data[(Y * img.width + X) * 4 + 3]); } return m; };
		const pts = t.textCurve(spec, t.layoutText(spec).area, curve).filter((v: any) => v.flags === 1);
		return {n: pts.length, near: pts.filter((v: any) => alpha(v.x, v.y) > 40).length};
	}, outline.curve, bend);
	for (const bend of [0, 40]) {
		const r = await near(bend);
		check(r.n > 0 && r.near >= r.n * 0.95, `the outlines' points are on the drawn text with perspective${bend ? ' and a bend' : ''} (${r.near}/${r.n})`);
	}

	// 6: the shape's vector mask has the contours back
	const r6 = await page.evaluate((curve: any[]) => {
		const {t, s, make, matrix} = window as any, spec = make();
		t.composeText(spec, matrix(), t.layoutText(spec).area);
		const carried = t.textCurve(spec, t.layoutText(spec).area, curve);
		const blocks = s.shapeBlocks(undefined, carried, {r: 255, g: 0, b: 0}, 400, 200), back = s.pathsToCurve(s.findVectorMask(blocks), 400, 200);
		const begins = (c: any[]) => c.filter((v: any) => v.flags === 0).length;
		return {begins: begins(carried), back: begins(back)};
	}, outline.curve);
	check(r6.begins > 0 && r6.back === r6.begins, `the shape's vector mask has the contours (${r6.back}/${r6.begins})`);
	await view.close();
	process.exit(bad ? 1 : 0);
})();
