const {openPage, serveFile} = require('./pagehost');
import * as fs from 'fs';
import * as path from 'path';

// The conversions behind filling in a font's glyphs (webview/common/fontsynth.ts), in headless Chrome (npx tsc -b first, then npx ts-node test/fontsynth.ts):
// outlines of glyphs of a TrueType font from DeepVecFont-v2's dataset (test/fontsynth.json, made by make_fontsynth_fixture.py) become the sequences its
// own tools made of the same glyphs, to within a step; a picture of a glyph made into an outline puts the ink where it was, in the glyph's advance,
// as quadratic curves. Then, if the cut-down networks are there (assistant/dvf/onnx_out, made by assistant/dvf/export_onnx.py), on the GPU: from four
// glyphs of that font the pictures of other letters come out like the letters' own.

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

(async () => {
	const problems: string[] = [];
	const models = path.join(__dirname, '../assistant/dvf/onnx_out'), haveModels = fs.existsSync(path.join(models, 'encoder.onnx'));
	if (haveModels)
		for (const name of ['encoder', 'decoder'])
			serveFile(`/deepvecfont-${name}.onnx`, path.join(models, `${name}.onnx`));
	let view: any;
	view = await openPage({
		modules: {F: 'common/fontsynth.js'}, problems: (m: string) => m.includes('willReadFrequently') || problems.push(m),
		host: (m: any) => {
			if (m.command === 'model')
				view.page.evaluate(`fetch('/${m.name}.onnx').then(r => r.arrayBuffer()).then(result => window.postMessage({resultId: ${m.requestId}, result}, '*'))`);
		},
	});
	const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fontsynth.json'), 'utf8')) as {upm: number, glyphs: Record<string, {advance: number, points: number[][], rows: number[][]}>};

	// the sequences
	for (const [ch, g] of Object.entries(fixture.glyphs)) {
		const got = await view.evaluate((points: number[][], advance: number, upm: number) => {
			const s = (window as any).F.sequence((window as any).F.framed(points.map(([x, y, flags]) => ({x, y, flags})), advance, upm));
			return s && s.rows;
		}, g.points, g.advance, fixture.upm) as number[][] | null;
		let same = 0, worst = 0, total = 0;
		got?.forEach((row, i) => row.forEach((v, k) => { total++; const d = Math.abs(v - (g.rows[i]?.[k] ?? -99)); worst = Math.max(worst, d); if (!d) same++; }));
		check(!!got && got.length === g.rows.length && worst <= 2 && same >= total * 0.9, `${ch}: ${got?.length} commands as the dataset has ${g.rows.length}; ${same}/${total} numbers equal, the largest difference ${worst}`);
	}

	// a picture to an outline: a rectangle of ink (and a hole in it) comes back as a rectangle of its place in the font, in the middle of its advance
	const out = await view.evaluate((upm: number) => {
		const image = new Float32Array(64 * 64);
		const ink = (x0: number, y0: number, x1: number, y1: number, v: number) => { for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) image[y * 64 + x] = v; };
		ink(20, 14, 40, 60, 1);
		ink(26, 24, 34, 40, 0);
		const o = (window as any).F.outline({data: image, width: 64, height: 64, channels: 1}, 64, upm, 1200);
		const contours = o.filter((v: any) => v.flags === 0).length;
		const xs = o.map((v: any) => v.x), ys = o.map((v: any) => v.y);
		return {contours, quadratic: o.every((v: any) => v.flags <= 2), x: [Math.min(...xs), Math.max(...xs)], y: [Math.min(...ys), Math.max(...ys)], n: o.length};
	}, 1000) as any;
	// ink that runs off the picture's left, right and bottom edges is still traced
	const edge = await view.evaluate((upm: number) => {
		const image = new Float32Array(64 * 64);
		for (let y = 20; y < 64; y++) for (let x = 0; x < 64; x++) image[y * 64 + x] = 1;
		const o = (window as any).F.outline({data: image, width: 64, height: 64, channels: 1}, 64, upm, 1200);
		const xs = o.map((v: any) => v.x);
		return {n: o.length, width: Math.max(...xs) - Math.min(...xs)};
	}, 1000) as any;
	check(edge.n >= 4 && Math.abs(edge.width - 1000) < 20, `ink to the picture's edges is one contour (${edge.n} points, ${edge.width} wide)`);
	// (ink 20..40 of 64 across is 0.3125..0.625 of the em; its middle goes to the middle of 1200; y: row 14..60 of 64 is, in the em of 24 with the baseline at 24 less 4/3, 5.25..22.5 of 24)
	check(out.contours === 2 && out.quadratic, `a rectangle with a hole is two quadratic contours (${out.contours}, ${out.n} points)`);
	check(Math.abs((out.x[0] + out.x[1]) / 2 - 600) <= 2 && Math.abs(out.x[1] - out.x[0] - 312) < 20, `centred in the advance, as wide as the ink (${out.x})`);
	check(Math.abs(out.y[0] - (14 / 64 * 24 + 4 / 3 - 24) / 24 * 1000) < 20 && Math.abs(out.y[1] - (60 / 64 * 24 + 4 / 3 - 24) / 24 * 1000) < 20, `at the height of the ink (${out.y})`);

	// the networks, on the GPU: four letters of the font given, the others' pictures made, against the letters as the font draws them
	if (!haveModels)
		console.log('skip the networks: no assistant/dvf/onnx_out');
	else {
		const r = await view.evaluate(async (glyphs: Record<string, any>, upm: number) => {
			const F = (window as any).F, box = (p: any[]) => p.map(([x, y, flags]: number[]) => ({x, y, flags}));
			const refs = ['A', 'H', 'a', 'R'].map(c => F.reference(box(glyphs[c].points), glyphs[c].advance, upm, F.draw));
			const images = await F.pictures(refs, 1), out: Record<string, any> = {};
			for (const c of ['E', 'T', 'Z', 'F', 'L', 'B', 'e', 'o']) {
				const i = F.LETTERS.indexOf(c), made = images.data.subarray(i * 4096, (i + 1) * 4096), truth = F.draw(F.framed(box(glyphs[c].points), glyphs[c].advance, upm));
				let both = 0, either = 0;
				for (let k = 0; k < 4096; k++) { const a = made[k] >= 0.5, b = truth[k] >= 0.5; both += +(a && b); either += +(a || b); }
				const o = F.outline({data: made, width: 64, height: 64, channels: 1}, 64, upm, glyphs[c].advance);
				out[c] = {iou: both / either, points: o.length, quadratic: o.every((v: any) => v.flags <= 2)};
			}
			return out;
		}, fixture.glyphs, fixture.upm) as Record<string, {iou: number, points: number, quadratic: boolean}>;
		const mean = Object.values(r).reduce((a, v) => a + v.iou, 0) / Object.keys(r).length;
		console.log('   ' + Object.entries(r).map(([c, v]) => `${c} ${v.iou.toFixed(2)}`).join('  '));
		check(mean > 0.7 && Object.values(r).every(v => v.iou > 0.5), `the pictures are the letters' (mean overlap ${mean.toFixed(2)})`);
		check(Object.values(r).every(v => v.points > 4 && v.quadratic), 'and trace to quadratic outlines');
	}

	check(problems.length === 0, `no page problems (${problems})`);
	await view.close();
	console.log(bad ? `${bad} failed` : 'all passed');
	process.exit(bad ? 1 : 0);
})();
