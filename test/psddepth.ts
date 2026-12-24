// A layer's nearness (how near each of its pixels looks) as a PSD keeps it: a channel of the layer, at the file's depth. Written and read back at 8 bits, 16
// bits and as floats (a ramp finer than 8 bits holds comes back to within what the file's depth allows), and a layer without one has none.
// (npx ts-node test/psddepth.ts)
import * as bitmap from '@isopodlabs/binary_bitmaps';

let bad = 0;
const check = (ok: boolean, what: string) => { console.log(ok ? 'ok  ' : 'FAIL', what); bad += +!ok; };

const W = 16, H = 8;
const layerOf = (name: string, rgba: Uint8Array | Uint16Array | Float32Array, near?: Float32Array) => {
	const layer = new bitmap.LayerImage('2d', W, H, {RGBA: {width: W, height: H, array: rgba.constructor as any, linear: rgba instanceof Float32Array, getPixels: async () => rgba} as any});
	layer.name = name;
	if (near)
		layer.nearness = {getPixels: async () => near};
	return layer;
};

(async () => {
	for (const [depth, array, tolerance] of [[8, Uint8Array, 1 / 255], [16, Uint16Array, 1 / 65535], [32, Float32Array, 1e-7]] as const) {
		const rgba = new array(W * H * 4).fill(array === Float32Array ? 0.5 : array === Uint16Array ? 30000 : 120);
		const near = Float32Array.from({length: W * H}, (_, i) => i / (W * H - 1));
		const image = new bitmap.LayerImage('2d', W, H, {RGBA: {width: W, height: H, array, linear: array === Float32Array, getPixels: async () => rgba} as any}) as any;
		const layers = [layerOf('with', rgba, near), layerOf('without', rgba)];
		image.getLayer = (i: number) => layers[i];
		image.depth = layers.length;
		const data = await bitmap.PSD.save(image);
		const back = await bitmap.PSD.load(data);
		const a = back.getLayer(0), b = back.getLayer(1);
		const got = await a?.nearness?.getPixels();
		let worst = 0;
		for (let i = 0; i < W * H && got; i++)
			worst = Math.max(worst, Math.abs(got[i] - near[i]));
		check(!!got && got.length === W * H && worst <= tolerance, `at ${depth} bits the nearness comes back (worst error ${worst.toExponential(2)}, allowed ${tolerance.toExponential(2)})`);
		check(!!a && !b?.nearness && b?.name === 'without', 'and the layer without one has none');
		check(!!a?.planes && !Object.keys(a.planes).includes('undefined'), 'and it is not taken for a plane');
	}
	process.exit(bad ? 1 : 0);
})();
