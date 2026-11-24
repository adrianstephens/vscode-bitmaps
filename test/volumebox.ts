const {openPage, pause} = require('./pagehost');

// A volume that is not a cube (a scan's: slices further apart than its pixels) is a box of its voxels' proportions in 3D, in the
// headless Chrome page (npx tsc -b first, then npx ts-node test/volumebox.ts): seen face on its silhouette is as wide as the slices
// are across and down, seen from the side as deep as the slices are far apart; the 3D tooltip names the voxel under the pointer;
// and nearly unfolded, the 3D view's slices land where the 2D view draws them.

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

const W = 700, H = 500;
const X = 32, Y = 16, Z = 4, SPACING = 4;		// 32 x 16 x (4 slices 4 apart): a box twice as wide as it is high and deep

(async () => {
	const problems: string[] = [];
	let ready!: () => void;
	const readyP = new Promise<void>(r => ready = r);
	const view = await openPage({
		script: 'bitmap/bitmap.js', width: W, height: H, bitmap: true,
		problems: (m: string) => m.includes('HALF_FLOAT') || m.includes('willReadFrequently') || problems.push(m),
		host: (m: any) => m.command === 'ready' && ready(),
	});
	await readyP;
	const {page, send, shot} = view;
	const inPage = (fn: string) => page.evaluate(`(async () => { const {mode} = await import('/out/webview/bitmap/modes.js'); const {float2, float3, float3x3} = await import('@isopodlabs/maths/vector'); ${fn} })()` as any);

	const sliceColour = (i: number) => [220 - 50 * i, 40 + 50 * i, 60, 255];
	const data = new Uint8ClampedArray(X * Y * Z * 4);
	for (let i = 0; i < X * Y * Z; i++)
		data.set(sliceColour(Math.floor(i / (X * Y))), i * 4);
	await send({command: 'load', image: {data, width: X, height: Y * Z, depth: Z, spacing: [1, 1, SPACING], type: '3d'}});
	await pause(800);

	// the bounding box of what is not the grey checked background (nor the gizmo, top right)
	const extent = async (name: string) => {
		const s = await shot(name);
		let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
		for (let y = 0; y < s.height; y++)
			for (let x = 0; x < s.width - 100; x++) {
				const [r, g, b] = s.at(x, y);
				if (Math.max(r, g, b) - Math.min(r, g, b) > 20) {
					x0 = Math.min(x0, x); x1 = Math.max(x1, x);
					y0 = Math.min(y0, y); y1 = Math.max(y1, y);
				}
			}
		return {w: x1 - x0 + 1, h: y1 - y0 + 1, x: (x0 + x1) / 2, y: (y0 + y1) / 2};
	};
	const ratio = (e: {w: number, h: number}) => e.w / e.h;

	const front = await extent('front');
	check(Math.abs(ratio(front) - 2) < 0.1, `face on, it is twice as wide as high (${front.w} x ${front.h})`);
	const tip = await inPage(`return mode.tooltip(${front.x + front.w / 4}, ${front.y - front.h / 4})`);
	check(/Pixel 2[34],[34],0 /.test(tip), `the tooltip names the voxel of the front slice under the pointer (${tip})`);

	// from the side (turned a quarter about y): 16 deep (4 slices 4 apart) and 16 high
	await inPage(`mode.setView(float3x3(float3(0, 0, 1), float3(0, -1, 0), float3(1, 0, 0)), float3(0, 0, -3)); mode.redraw();`);
	await pause(300);
	const side = await extent('side');
	check(Math.abs(ratio(side) - 1) < 0.1, `from the side it is as deep as it is high (${side.w} x ${side.h})`);

	// unfolded, the 2D view; nearly unfolded, the 3D view, from where the unfolding leaves the camera: the slices where the 2D view has them
	// (at a voxel's middle: between them the spheres show what is behind)
	await inPage(`mode.pan.reset(); mode.unfold(true);`);
	await pause(1200);
	const flat = await shot('flat');
	const cells = await inPage(`return Array.from({length: ${Z}}, (_, i) => { const c = mode.cell(i), p = mode.pan.toScreen(float2(c.x + ${X / 2 + 0.5}, c.y + ${Y / 2 + 0.5})); return [p.x, p.y]; })`) as number[][];
	await inPage(`mode.flatten = 0.9999; mode.redraw();`);
	await pause(300);
	const solid = await shot('solid');
	const near = (a: number[], b: number[]) => a.every((v, i) => Math.abs(v - b[i]) < 12);
	cells.forEach(([x, y], i) => {
		const a = flat.at(Math.round(x), Math.round(y)), b = solid.at(Math.round(x), Math.round(y));
		check(near(a, sliceColour(i).slice(0, 3)) && near(b, a), `slice ${i} is at the same place unfolded in 2D (${a}) and in 3D (${b})`);
	});

	check(problems.length === 0, `no page problems${problems.length ? ': ' + problems.join('; ') : ''}`);
	await view.close();
	console.log(bad ? `${bad} failed` : 'all ok');
	process.exit(bad ? 1 : 0);
})();
