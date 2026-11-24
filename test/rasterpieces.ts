// raster.ts on images too big for the GPU at once (more than 4096 across), which are cut into pieces: in the bitmap viewer's page on the
// real GPU. Run: npx tsc -p webview, then npx ts-node -O '{"lib":["es2022","dom"]}' test/rasterpieces.ts
//  - shade (a blur) of a wide image: across the cuts it is what the same blur of a window round them (which fits at once) is
//  - warp of a wide image (a turn and a shrink, so that the area is cut into tiles and each tile needs its own piece of the image) is the
//    CPU's warp, a mask's too, with `outside` where nothing lands
//  - meshWarp of a wide image by no warp at all is the image, across the cuts too, with no gaps
const {openPage} = require('./pagehost');

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

(async () => {
	const view = await openPage({programs: true, modules: {R: 'bitmap/raster.js', B: 'common/transformbox.js', V: '@isopodlabs/maths/vector'}, problems: (m: string) => m.includes('willReadFrequently') || check(false, m)});
	const r = await view.evaluate(async () => {
		const {R, B, V} = window as any, {float2, float3, float3x3} = V;
		const rect = (x: number, y: number, w: number, h: number) => float2.extent.fromSize(float2(x, y), float2(w, h));
		const out: any = {};

		// a wide picture of noise, every pixel opaque or partly so
		const W = 5000, H = 48, data = new Uint8ClampedArray(W * H * 4);
		let seed = 1;
		const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
		for (let i = 0; i < W * H; i++)
			data.set([rand() * 255, rand() * 255, rand() * 255, 128 + rand() * 127], i * 4);
		const image = {data, width: W, height: H};
		const diff = (a: ArrayLike<number>, b: ArrayLike<number>) => { let m = 0, sum = 0; for (let i = 0; i < a.length; i++) { const d = Math.abs(a[i] - b[i]); m = Math.max(m, d); sum += d; } return {max: m, mean: sum / a.length}; };

		// shade: the whole, against a window that fits at once (its own edges left out, which see less than the whole does)
		const blur = await R.shader('blur'), sigma = 3, reach = Math.ceil(sigma * 3);
		const whole = R.blur(R.canvas3d, blur, image, rect(0, 0, W, H), sigma);
		const x0 = 2000, ww = 1000;
		const crop = new Uint8ClampedArray(ww * H * 4);
		for (let y = 0; y < H; y++)
			crop.set(data.subarray((y * W + x0) * 4, (y * W + x0 + ww) * 4), y * ww * 4);
		const near = R.blur(R.canvas3d, blur, {data: crop, width: ww, height: H}, rect(0, 0, ww, H), sigma);
		let sd = {max: 0, mean: 0};
		if (whole && near) {
			const a: number[] = [], b: number[] = [];
			for (let y = 0; y < H; y++)
				for (let x = reach; x < ww - reach; x++)
					for (let c = 0; c < 4; c++) {
						a.push(whole.data[(y * W + x0 + x) * 4 + c]);
						b.push(near.data[(y * ww + x) * 4 + c]);
					}
			sd = diff(a, b);
		}
		out.shade = {made: !!whole, size: whole && [whole.width, whole.height], ...sd};

		// warp: a turn of 3 degrees and a shrink to 0.9, into an area wider than a tile (so that it is cut into tiles, and each tile into
		// pieces of the image it needs), against the CPU's warp
		const k = 0.9, t = 3 * Math.PI / 180;
		const m = float3x3(float3(k * Math.cos(t), k * Math.sin(t), 0), float3(-k * Math.sin(t), k * Math.cos(t), 0), float3(20, 10, 1));
		const area = R.roundOut(m.transformExtent(rect(0, 0, W, H)));
		const gpu = R.warp(R.canvas3d, await R.shader('warp'), image, m, area), cpu = R.warpCPU(image, m, area);
		out.warp = {size: [gpu.width, gpu.height], ...diff(gpu.data, cpu.data)};

		// a mask the same, and what lies outside it
		const mask = {data: new Uint8ClampedArray(W * H).map((_, i) => (i * 7) & 255), width: W, height: H, channels: 1};
		const mg = R.warp(R.canvas3d, await R.shader('warp'), mask, m, area, 40), mc = R.warpCPU(mask, m, area, 40);
		out.mask = {...diff(mg.data, mc.data), corner: mg.data[0]};

		// meshWarp by nothing at all: the image itself
		class Same extends B.MeshWarp {
			box = rect(0, 0, W, H);
			vs = 'vec3 carry(vec2 p) { return vec3(p, 1.0); }';
			at(p: any) { return p; }
			uniforms() { return {}; }
		}
		const same = R.meshWarp(R.canvas3d, await R.shader('textwarp'), image, new Same(), rect(0, 0, W, H));
		let gaps = 0;
		for (let i = 3; i < same.data.length; i += 4)
			if (!same.data[i])
				gaps++;
		// (colour where alpha is low is rounded through the premultiplied texture: alpha alone, and colour where it is opaque enough)
		const alpha: number[] = [], alpha0: number[] = [];
		for (let i = 3; i < data.length; i += 4) { alpha.push(same.data[i]); alpha0.push(data[i]); }
		out.mesh = {gaps, alpha: diff(alpha, alpha0), colour: diff(same.data, data)};
		return out;
	});
	console.log(JSON.stringify(r));
	check(r.shade.made && r.shade.size[0] === 5000, `a blur of a 5000-wide image is made, in pieces (${r.shade.size})`);
	check(r.shade.max <= 1, `and across the cuts it is the blur of a window round them (largest difference ${r.shade.max}, mean ${r.shade.mean.toFixed(4)})`);
	check(r.warp.size[0] > 4096, `a warp into an area ${r.warp.size} (more than a tile across) of a 5000-wide image`);
	check(r.warp.max <= 2, `is the CPU's warp (largest difference ${r.warp.max}, mean ${r.warp.mean.toFixed(4)})`);
	check(r.mask.max <= 2 && r.mask.corner === 40, `a mask so is the CPU's (largest difference ${r.mask.max}), with what is outside where nothing lands (${r.mask.corner})`);
	check(r.mesh.gaps === 0 && r.mesh.alpha.max <= 1, `a mesh warp of it by nothing is the image, with no gaps at the cuts (${r.mesh.gaps} gaps, alpha off by ${r.mesh.alpha.max})`);
	check(r.mesh.colour.max <= 2, `and its colours (largest difference ${r.mesh.colour.max})`);
	await view.close?.();
	console.log(bad ? `${bad} failed` : 'all passed');
	process.exit(bad ? 1 : 0);
})();
