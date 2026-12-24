const {openPage, serveFile} = require('./pagehost');
import * as fs from 'fs';
import * as path from 'path';

// Object Select and Remove Object in the bitmap viewer's page, in headless Chrome on the real GPU (npx tsc -b first, then npx ts-node test/segment.ts):
// MobileSAM's networks, which the stand-in for the extension answers from binary_ml's scratch copies of them, find the disc under a click
// in a picture of a disc and a square, and the square under another; the encoder is not run again for a second click on the same picture.
// LaMa then fills a disc selected from a textured picture with what the picture there would have been.

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

const models = path.join(__dirname, '../../../packages/binary_ml/assistant/models');
const files: Record<string, string> = {'sam-encoder': 'mobile_sam_image_encoder.onnx', 'sam-decoder': 'sam_mask_decoder_single.onnx', 'lama': 'lama_fp32.onnx', 'esrgan': 'realesr_x4v3.onnx', 'depth': 'depth_anything_v2_small.onnx'};
const file = (name: string) => name.startsWith('style-') ? `${name.slice(6)}-9.onnx` : files[name];

(async () => {
	const problems: string[] = [];
	serveFile('/lama.onnx', path.join(models, files.lama));
	const view = await openPage({
		programs: true, modules: {S: 'bitmap/neural.js', B: 'bitmap/bitmapSelection.js', V: '@isopodlabs/maths/vector', R: 'bitmap/raster.js'},
		problems: (m: string) => m.includes('willReadFrequently') || problems.push(m),
		host: (m: any, reply: (r: any) => void) => {
			if (m.command === 'model' && m.name === 'lama')
				view.page.evaluate(`fetch('/lama.onnx').then(r => r.arrayBuffer()).then(result => window.postMessage({resultId: ${m.requestId}, result}, '*'))`);
			else if (m.command === 'model')
				reply(new Uint8Array(fs.readFileSync(path.join(models, file(m.name)))));
			else if (m.command === 'error')
				problems.push(m.message);
		},
	});

	const result = await view.evaluate(async () => {
		const W = 480, H = 360, data = new Uint8ClampedArray(W * H * 4);
		for (let y = 0; y < H; y++)
			for (let x = 0; x < W; x++) {
				const inDisc = Math.hypot(x - 140, y - 180) < 80, inSquare = x > 300 && x < 420 && y > 120 && y < 240;
				data.set(inDisc ? [220, 30, 30, 255] : inSquare ? [30, 160, 40, 255] : [70, 90, 170, 255], (y * W + x) * 4);
			}
		const image = {data, width: W, height: H};
		const count = (s: any) => { let n = 0; if (s) for (const v of s.mask) n += v > 128 ? 1 : 0; return n; };
		const out: any = {};
		let t = performance.now();
		const disc = await (window as any).S.segment(image, 140, 180);
		out.first = performance.now() - t;
		t = performance.now();
		const square = await (window as any).S.segment(image, 360, 180);
		out.second = performance.now() - t;
		out.disc = {n: count(disc), min: disc && [disc.min.x, disc.min.y], max: disc && [disc.max.x, disc.max.y], centre: disc?.at(140, 180), outside: disc?.at(360, 180)};
		out.square = {n: count(square), min: square && [square.min.x, square.min.y], max: square && [square.max.x, square.max.y], centre: square?.at(360, 180), outside: square?.at(140, 180)};
		out.off = await (window as any).S.segment(image, -5, 10);
		return out;
	});
	console.log(JSON.stringify(result));

	const disc = Math.PI * 80 * 80, square = 119 * 119;
	check(Math.abs(result.disc.n - disc) < disc * 0.1, `the disc is about ${Math.round(disc)} pixels (${result.disc.n})`);
	check(result.disc.centre === 255 && result.disc.outside === 0, 'the disc holds its centre and not the square');
	check(Math.abs(result.square.n - square) < square * 0.1, `the square is about ${square} pixels (${result.square.n})`);
	check(result.square.centre === 255 && result.square.outside === 0, 'the square holds its centre and not the disc');
	check(result.off === undefined, 'a click outside the picture selects nothing');
	check(result.second < result.first / 2, `the second click is quicker than the first (${Math.round(result.second)} ms, ${Math.round(result.first)} ms)`);
	check(!problems.length, `nothing is reported${problems.length ? ': ' + problems.join('; ') : ''}`);

	// Select Subject: a disc in the middle of the picture, and a small square off to one side, on a plain ground; the subject is the disc
	const subject = await view.evaluate(async () => {
		const W = 480, H = 360, data = new Uint8ClampedArray(W * H * 4);
		for (let y = 0; y < H; y++)
			for (let x = 0; x < W; x++)
				data.set(Math.hypot(x - 240, y - 180) < 90 ? [220, 30, 30, 255] : x > 40 && x < 90 && y > 40 && y < 90 ? [30, 160, 40, 255] : [70, 90, 170, 255], (y * W + x) * 4);
		const t = performance.now();
		const found = await (window as any).S.selectSubject({data, width: W, height: H});
		let n = 0;
		if (found)
			for (const v of found.mask) n += v > 128 ? 1 : 0;
		return {ms: performance.now() - t, n, centre: found?.at(240, 180), square: found?.at(60, 60), corner: found?.at(5, 5)};
	});
	console.log(JSON.stringify(subject));
	const area = Math.PI * 90 * 90;
	check(Math.abs(subject.n - area) < area * 0.15, `the subject is the disc, about ${Math.round(area)} pixels (${subject.n})`);
	check(subject.centre === 255 && !subject.square && !subject.corner, 'it holds the disc\'s centre, not the square or the ground');

	const removed = await view.evaluate(async () => {
		const W = 600, H = 420, data = new Uint8ClampedArray(W * H * 4);
		const bg = (x: number, y: number) => [110 + 70 * Math.sin(x / 45), 120 + 60 * Math.cos(y / 35), 150 + 40 * Math.sin((x + y) / 60)];
		const cx = 300, cy = 210, R = 55;
		for (let y = 0; y < H; y++)
			for (let x = 0; x < W; x++)
				data.set(Math.hypot(x - cx, y - cy) < R ? [240, 20, 20, 255] : [...bg(x, y), 255], (y * W + x) * 4);
		const box = new Uint8Array(2 * R * 2 * R);
		for (let y = 0; y < 2 * R; y++)
			for (let x = 0; x < 2 * R; x++)
				box[y * 2 * R + x] = Math.hypot(x + 0.5 - R, y + 0.5 - R) < R ? 255 : 0;
		const {B: {Selection}, V: {float2}} = window as any;
		const selection = new Selection(new float2.extent(float2(cx - R, cy - R), float2(cx + R, cy + R)), box);
		const t = performance.now();
		const found = await (window as any).S.removeObject({data, width: W, height: H}, selection);
		if (!found)
			return undefined;
		// (the pixels are for the bounds of the selection grown over the object's edge)
		const at = (x: number, y: number) => ((cy - R + y - found.area.min.y) * found.pixels.width + cx - R + x - found.area.min.x) * 4;
		const s = found.selection, grown = [s.min.x, s.min.y, s.max.x, s.max.y].join() === [found.area.min.x, found.area.min.y, found.area.max.x, found.area.max.y].join()
			&& found.pixels.width === found.area.max.x - found.area.min.x && found.pixels.height === found.area.max.y - found.area.min.y
			&& found.area.min.x < cx - R && found.area.max.x > cx + R && s.at(cx - R - 2, cy) > 0 && !s.at(cx - R - 40, cy);
		const ms = performance.now() - t;
		let err = 0, red = 0, n = 0;
		for (let y = 0; y < 2 * R; y++)
			for (let x = 0; x < 2 * R; x++) {
				if (!box[y * 2 * R + x])
					continue;
				const o = at(x, y), b = bg(cx - R + x, cy - R + y);
				for (let c = 0; c < 3; c++) {
					err += Math.abs(found.pixels.data[o + c] - b[c]);
					red += Math.abs([240, 20, 20][c] - b[c]);
				}
				n += 3;
			}
		return {ms, err: err / n, red: red / n, grown, area: [found.area.min.x, found.area.min.y, found.area.max.x, found.area.max.y], alpha: found.pixels.data[3]};
	});
	console.log(JSON.stringify(removed), problems);
	if (!removed)
		throw new Error(problems.join('; '));
	check(removed.grown, 'the fill covers the selection grown a little past the object\'s edge');
	check(removed.err < 30 && removed.err < removed.red / 3, `the fill is near what the picture was (off by ${removed.err.toFixed(1)}, where the object was off by ${removed.red.toFixed(1)})`);

	// a selection too big for the network at its own size (a disc 560 across, in a picture 1100 x 800) is filled a tile at a time
	const big = await view.evaluate(async () => {
		const W = 1100, H = 800, data = new Uint8ClampedArray(W * H * 4);
		const bg = (x: number, y: number) => [110 + 70 * Math.sin(x / 45) + 25 * Math.sin(x * 1.3 + y * 0.4), 120 + 60 * Math.cos(y / 35) + 25 * Math.sin(y * 1.1 - x * 0.5), 150 + 40 * Math.sin((x + y) / 60) + 25 * Math.sin(x * 0.9 + y * 1.2)];
		const cx = 550, cy = 400, R = 280;
		for (let y = 0; y < H; y++)
			for (let x = 0; x < W; x++)
				data.set(Math.hypot(x - cx, y - cy) < R ? [240, 20, 20, 255] : [...bg(x, y), 255], (y * W + x) * 4);
		const box = new Uint8Array(2 * R * 2 * R);
		for (let y = 0; y < 2 * R; y++)
			for (let x = 0; x < 2 * R; x++)
				box[y * 2 * R + x] = Math.hypot(x + 0.5 - R, y + 0.5 - R) < R ? 255 : 0;
		const {B: {Selection}, V: {float2}} = window as any;
		const selection = new Selection(new float2.extent(float2(cx - R, cy - R), float2(cx + R, cy + R)), box);
		const t = performance.now();
		const found = await (window as any).S.removeObject({data, width: W, height: H}, selection);
		if (!found)
			return undefined;
		// (the pixels are for the bounds of the selection grown over the object's edge)
		const at = (x: number, y: number) => ((cy - R + y - found.area.min.y) * found.pixels.width + cx - R + x - found.area.min.x) * 4;
		const s = found.selection, grown = [s.min.x, s.min.y, s.max.x, s.max.y].join() === [found.area.min.x, found.area.min.y, found.area.max.x, found.area.max.y].join()
			&& found.pixels.width === found.area.max.x - found.area.min.x && found.pixels.height === found.area.max.y - found.area.min.y
			&& found.area.min.x < cx - R && found.area.max.x > cx + R && s.at(cx - R - 2, cy) > 0 && !s.at(cx - R - 40, cy);
		let err = 0, red = 0, n = 0, worst = 0;
		for (let y = 0; y < 2 * R; y++)
			for (let x = 0; x < 2 * R; x++) {
				if (!box[y * 2 * R + x])
					continue;
				const o = at(x, y), b = bg(cx - R + x, cy - R + y);
				let e = 0;
				for (let c = 0; c < 3; c++) {
					e += Math.abs(found.pixels.data[o + c] - b[c]);
					red += Math.abs([240, 20, 20][c] - b[c]);
				}
				err += e;
				worst = Math.max(worst, e / 3);
				n += 3;
			}
		// the detail the fill has: how much one pixel differs from the next, against what the picture has at the same places
		let fine = 0, real = 0, m = 0;
		for (let y = 0; y < 2 * R; y++)
			for (let x = 0; x < 2 * R - 1; x++) {
				if (!box[y * 2 * R + x] || !box[y * 2 * R + x + 1])
					continue;
				const o = at(x, y), b0 = bg(cx - R + x, cy - R + y), b1 = bg(cx - R + x + 1, cy - R + y);
				fine += Math.abs(found.pixels.data[o + 1] - found.pixels.data[o + 5]);
				real += Math.abs(b0[1] - b1[1]);
				m++;
			}
		return {ms: performance.now() - t, err: err / n, red: red / n, worst, detail: fine / real, grown};
	});
	console.log(JSON.stringify(big));
	check(!!big?.grown, 'the tiled fill covers the selection grown a little past the object\'s edge');
	check(!!big && big.err < 40 && big.err < big.red / 3, `the tiled fill is near what the picture was (off by ${big?.err.toFixed(1)}, where the object was off by ${big?.red.toFixed(1)})`);

	check(!!big && big.detail > 0.5, `and keeps the picture's detail (${big?.detail.toFixed(2)} of it; a single scaled-down pass keeps about 0.35)`);

	const up = await view.evaluate(async () => {
		const {S} = window as any;
		const make = (W: number, H: number, alpha = 255) => {
			const data = new Uint8ClampedArray(W * H * 4);
			for (let y = 0; y < H; y++)
				for (let x = 0; x < W; x++)
					data.set([128 + 100 * Math.sin(x / 23), 128 + 100 * Math.cos(y / 19), 128 + 90 * Math.sin((x + y) / 31), alpha], (y * W + x) * 4);
			return {data, width: W, height: H};
		};
		const out: any = {};
		const small = make(40, 30, 200);
		for (const f of [2, 4, 8]) {
			const r = await S.upscale(small, f);
			out['x' + f] = r && [r.width, r.height, r.data[3]];
		}
		// bigger than a tile, so that it is made in several: the seams between them must not show
		const big = await S.upscale(make(220, 170), 4);
		const W = big.width, d = big.data, jump = (x: number) => { let s = 0; for (let y = 0; y < big.height; y++) for (let c = 0; c < 3; c++) s += Math.abs(d[(y * W + x) * 4 + c] - d[(y * W + x - 1) * 4 + c]); return s / big.height; };
		const seams = [160 * 4, 160 * 4 + 1, 160 * 4 - 1].map(jump), typical = [100, 300, 500].map(jump);
		out.seam = Math.max(...seams); out.typical = Math.max(...typical); out.size = [big.width, big.height];
		return out;
	});
	console.log(JSON.stringify(up));
	check(up.x2.join() === '80,60,200' && up.x4.join() === '160,120,200' && up.x8.join() === '320,240,200', 'upscaling makes the picture 2, 4 and 8 times the size, and keeps its transparency');
	check(up.size.join() === '880,680' && up.seam < up.typical * 2 + 1, `the tiles join without a seam (a jump of ${up.seam.toFixed(2)} across it, ${up.typical.toFixed(2)} elsewhere)`);

	// depth: a floor running away to a wall, with a box standing on it near the camera: the floor's lower rows are nearer than the wall
	const depth = await view.evaluate(async () => {
		const {S} = window as any, W = 400, H = 300, horizon = 120, data = new Uint8ClampedArray(W * H * 4);
		for (let y = 0; y < H; y++)
			for (let x = 0; x < W; x++) {
				let c = [150, 160, 175];
				if (y >= horizon) {
					const z = 1 / (y - horizon + 8), u = (x - W / 2) * z * 40, v = z * 400;
					c = (Math.floor(u) + Math.floor(v)) % 2 ? [190, 150, 110] : [120, 90, 60];
				}
				if (x > 150 && x < 270 && y > 190 && y < 280)
					c = [60, 140, 70];
				data.set([...c, 255], (y * W + x) * 4);
			}
		const t = performance.now(), r = await S.depthMap({data, width: W, height: H});
		if (!r)
			return undefined;
		const mean = (x0: number, x1: number, y0: number, y1: number) => { let s = 0, n = 0; for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++, n++) s += r.data[y * r.width + x]; return s / n; };
		const isFloat = r.data instanceof Float32Array;
		let lo = 1, hi = 0;
		for (let i = 0; i < W * H; i++) { lo = Math.min(lo, r.data[i]); hi = Math.max(hi, r.data[i]); }
		const grey = r.channels === 1 && r.data.length === W * H, bad = grey ? 0 : 1;
		// the box taken away: where it stood, the depth of the floor round it carried in, going on as it does (falling away up the picture)
		const {B: {Selection}, V: {float2}} = window as any, picture = {data, width: W, height: H};
		const found = await S.removeObject(picture, new Selection(new float2.extent(float2(151, 191), float2(270, 280))));
		const made = found && S.depthTakenOut(r, found.selection);
		const after = (x0: number, x1: number, y0: number, y1: number) => { let s = 0, n = 0; for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++, n++) s += made.pixels.data[(y - made.area.min.y) * made.pixels.width + x - made.area.min.x]; return s / n; };
		const removed = made && {top: after(170, 250, 195, 215), bottom: after(170, 250, 255, 275), box: after(170, 250, 210, 270), beside: (mean(100, 140, 210, 270) + mean(280, 320, 210, 270)) / 2};
		return {isFloat, ms: performance.now() - t, size: [r.width, r.height], lo, hi, grey, bad, first: Array.from(r.data.slice(0, 8)), wall: mean(20, 380, 10, 100), floor: mean(20, 140, 250, 295), box: mean(170, 250, 210, 270), removed};
	});
	console.log(JSON.stringify(depth));
	check(!!depth && depth.isFloat && depth.size.join() === '400,300' && depth.grey, 'the depth map is one float a pixel, of the same size');
	check(!!depth && depth.lo < 0.02 && depth.hi > 0.98, `it fills the range (${depth?.lo}..${depth?.hi})`);
	check(!!depth && depth.floor > depth.wall + 0.12, `the floor at the bottom is nearer than the wall (${depth?.floor.toFixed(0)}, ${depth?.wall.toFixed(0)})`);
	const gone = depth?.removed;
	check(!!gone && Math.abs(gone.box - gone.beside) < 0.1 && gone.box < depth.box - 0.1, `with the box removed, its depth is the floor's beside it (${gone?.box.toFixed(2)}, ${gone?.beside.toFixed(2)}; the box ${depth?.box.toFixed(2)})`);
	check(!!gone && gone.bottom > gone.top + 0.03, `and falls away up the picture as the floor does (${gone?.bottom.toFixed(2)} below, ${gone?.top.toFixed(2)} above)`);

	const art = await view.evaluate(async () => {
		const {S} = window as any;
		const W = 101, H = 77, data = new Uint8ClampedArray(W * H * 4);
		for (let y = 0; y < H; y++)
			for (let x = 0; x < W; x++)
				data.set([128 + 100 * Math.sin(x / 9), 128 + 100 * Math.cos(y / 7), 90 + 5 * ((x * 7 + y * 13) % 7), x < 10 ? 100 : 255], (y * W + x) * 4);
		const image = {data, width: W, height: H};
		const diff = (r: any) => { let s = 0; for (let i = 0; i < W * H * 4; i++) if (i % 4 !== 3) s += Math.abs(r.data[i] - data[i]); return s / (W * H * 3); };
		const out: any = {};
		for (const style of Object.keys(S.styles)) {
			const t = performance.now(), r = await S.stylise(image, style);
			out[style] = r && {size: [r.width, r.height], alpha: [r.data[3], r.data[(10) * 4 + 3]], diff: diff(r), ms: Math.round(performance.now() - t)};
		}

		return out;
	});
	console.log(JSON.stringify(art));
	for (const style of ['mosaic', 'candy', 'rain-princess', 'udnie', 'pointilism'])
		check(art[style] && art[style].size.join() === '101,77' && art[style].alpha.join() === '100,255' && art[style].diff > 10, `${style} paints a picture of the same size, with its transparency, and changes it (by ${art[style]?.diff.toFixed(0)})`);

	await view.close();
	process.exit(bad ? 1 : 0);
})();
