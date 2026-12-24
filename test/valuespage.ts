const {openPage, pause} = require('./pagehost');
import * as items from './menuitems';

// Pictures of one channel of values, as the extension sends what bytes of colour would lose (a scan's Hounsfield units, a 16-bit PNG's
// grey), in the headless Chrome page (npx tsc -b first, then npx ts-node test/valuespage.ts). A volume of air with a cube of bone in it:
// drawn smooth (sampled along the rays, not as spheres) through the bone colour map the cube is ivory and the air clear, with none it is
// grey through the window; the tooltip names the voxel that is seen (not the box's face), with its units; unfolded, the tools stay off and the guides are on.
// A 2D picture: grey through its window (its whole range, when its file gives none), which the menu moves; given to the extension as its
// values, with that window; of floats, the same; the tools draw values on them. Grey in bytes stays one channel (every grey kept), which
// the tools draw on; arrays and layers of grey are made colour. A volume of colour bytes has no colour maps or window.

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

const W = 700, H = 500, N = 16, LO = 5, HI = 11;		// N voxels each way, bone from LO to HI

(async () => {
	const problems: string[] = [];
	let ready!: () => void;
	const readyP = new Promise<void>(r => ready = r);
	const view = await openPage({
		script: 'bitmap/bitmap.js', width: W, height: H, bitmap: true,
		problems: (m: string) => m.includes('willReadFrequently') || problems.push(m),
		host: (m: any) => m.command === 'ready' && ready(),
	});
	await readyP;
	const {page, send, shot} = view;
	const inPage = (fn: string) => page.evaluate(`(async () => { const {mode, Mode} = await import('/out/webview/bitmap/modes.js'); ${fn} })()` as any);
	const grey = ([r, g, b]: number[]) => Math.max(r, g, b) - Math.min(r, g, b) < 6;

	// a volume of a CT scan's values
	const hounsfield = new Int16Array(N * N * N).fill(-1000);
	for (let z = LO; z < HI; z++)
		for (let y = LO; y < HI; y++)
			for (let x = LO; x < HI; x++)
				hounsfield[(z * N + y) * N + x] = 1000;
	await send({command: 'load', image: {data: hounsfield, width: N, height: N * N, channels: 1, values: {window: {min: -160, max: 240}, units: 'HU'}, depth: N, spacing: [1, 1, 1], type: '3d'}});
	await pause(800);

	const view_ = await items.captions(page, ['View']);
	check(view_.includes('Colours: Fat, soft tissue and bone'), `a CT scan starts coloured by what it is of (${view_.filter(c => c.startsWith('Colours'))})`);
	check(view_.includes('Window: Soft tissue (level 40, width 400)'), `through its file's window, which is a radiologist's (${view_.filter(c => c.startsWith('Window'))})`);
	await items.choose(page, ['View', 'Spheres']);
	await items.choose(page, ['View', 'Colours', 'Bone']);
	// (turned a little about y: face on, the headlight's highlight would whiten it)
	await inPage(`const {float3, float3x3} = await import('@isopodlabs/maths/vector'); mode.setView(float3x3(float3(0.866, 0, 0.5), float3(0, -1, 0), float3(0.5, 0, -0.866)), float3(0, 0, -3)); mode.redraw();`);
	await pause(300);

	// the cube is what is coloured; above it, still in the box, is air: clear, and nothing for the tooltip
	const bone = await shot('bone');
	let top = Infinity, bottom = -Infinity;
	for (let y = 0; y < H; y++)
		if (!grey(bone.at(W / 2, y))) {
			top = Math.min(top, y);
			bottom = Math.max(bottom, y);
		}
	const middle = bone.at(W / 2, Math.round((top + bottom) / 2)), voxel = (bottom - top) / (HI - LO);
	check(middle[0] > 180 && middle[0] - middle[2] > 15, `through the bone colour map the bone is ivory (${middle})`);
	check(Math.abs(bottom - top - (HI - LO) * voxel) < 2 && voxel > 10, `and it alone is coloured (${bottom - top + 1} px high)`);
	const tip = await inPage(`return mode.tooltip(${W / 2}, ${(top + bottom) / 2})`);
	check(/ 1000 HU$/.test(tip), `the tooltip gives its units (${tip})`);
	const above = Math.round(top - 2 * voxel), air = await inPage(`return mode.tooltip(${W / 2}, ${above})`);
	check(air === undefined && grey(bone.at(W / 2, above)), `the air about it is clear (${bone.at(W / 2, above)}: ${air})`);

	// grey through the window: bone is white through the soft tissue one, and not through the bone one
	await items.choose(page, ['View', 'Colours', 'Grey, as the slices are']);
	await pause(300);
	const soft = (await shot('grey')).at(W / 2, Math.round((top + bottom) / 2));
	await items.choose(page, ['View', 'Window', 'Bone (level 400, width 1800)']);
	await pause(300);
	const hard = (await shot('bonewindow')).at(W / 2, Math.round((top + bottom) / 2));
	check(grey(soft) && grey(hard) && hard[0] < soft[0] - 10, `with no colour map it is grey through the window, darker through a wider one (${soft} then ${hard})`);

	await inPage(`mode.pan.reset(); mode.unfold(true);`);
	await pause(1200);
	check(await inPage(`return mode.target() === undefined && !Mode.guideOverlay.classList.contains('hidden')`), 'unfolded, the tools stay off (there is nothing to draw on), the guides are on');

	// a 2D picture of 16-bit values, a ramp across, with no window of its own
	const ramp = new Uint16Array(256 * 64).map((_, i) => (i % 256) * 257);
	await send({command: 'load', image: {data: ramp, width: 256, height: 64, channels: 1, values: {measured: true}}});
	await pause(500);
	const at = (x: number) => inPage(`const p = mode.toScreen({x: ${x + 0.5}, y: 10.5}); return [p.x, p.y]`) as Promise<[number, number]>;
	const drawn = async () => (async (screen: Awaited<ReturnType<typeof shot>>) => (await Promise.all([0, 64, 255].map(at))).map(([x, y]) => screen.at(Math.round(x), Math.round(y))[0]))(await shot());
	check(String(await drawn()) === '0,64,255', `a picture with no window is seen through its whole range (${await drawn()})`);
	check(await inPage(`return mode.tooltip(...(p => [p.x, p.y])(mode.toScreen({x: 64.5, y: 10.5}))) `) === 'Pixel 64, 10 — 16448', 'the tooltip gives its value');
	await items.turn(page, ['View', 'Width'], -8);
	const narrower = await drawn();
	check(narrower[0] === 0 && narrower[1] < 64 && narrower[2] === 255, `the menu narrows the window (${narrower})`);
	// what the extension is given (to back it up, or write it) is the values as they are, and the window as it is now
	const raw = await inPage(`const r = mode.raw(); return {channels: r.channels, type: r.data.constructor.name, v: r.data[10 * 256 + 64], ...r.values}`);
	check(raw.channels === 1 && raw.type === 'Float32Array' && raw.v === 16448 && raw.window.max - raw.window.min < 65535, `and it is given the values, with the window as it is (${JSON.stringify(raw)})`);
	check(await inPage(`return mode.target() === mode.image && !Mode.guideOverlay.classList.contains('hidden')`), 'the tools draw on its values, the guides are on');

	// 16-bit grey as the extension sends a picture's (floats, 0 black and 1 white): the texels are floats, and it is seen the same
	await send({command: 'load', image: {data: new Float32Array(ramp).map(v => v / 65535), width: 256, height: 64, channels: 1}});
	await pause(500);
	check(String(await drawn()) === '0,64,255', `a picture of floats is drawn the same (${await drawn()})`);

	// grey in bytes stays one channel, every grey as it was, and can be drawn on
	const bytes = new Uint8Array(256 * 64).map((_, i) => i % 256);
	await send({command: 'load', image: {data: bytes, width: 256, height: 64, channels: 1}});
	await pause(500);
	const one = await inPage(`const r = mode.raw(); return {channels: r.channels ?? 4, type: r.data.constructor.name, px: [0, 64, 255].map(x => r.data[10 * 256 + x])}`);
	check(one.channels === 1 && one.type === 'Uint8ClampedArray' && String(one.px) === '0,64,255', `grey in bytes stays one channel, each grey as it was (${JSON.stringify(one)})`);
	check(String(await drawn()) === '0,64,255', `and is seen as it is (${await drawn()})`);
	check(await inPage(`return !Mode.guideOverlay.classList.contains('hidden') && mode.target() === mode.image`), 'and the tools draw on it');

	// an array of deeper grey, and a grey layer, are made colour: the array through all its values, the layer's bytes as they are
	await send({command: 'load', image: {data: new Uint16Array(4 * 4 * 2).map((_, i) => i * 1000), width: 4, height: 8, channels: 1, depth: 2, type: '2d-array'}});
	await pause(500);
	const array = await inPage(`const r = mode.raw(); return [0, 31].map(i => r.data[i * 4])`);
	check(String(array) === '0,255', `an array of 16-bit grey is colour, through all its values (${array})`);
	const background = new Uint8ClampedArray(8 * 8 * 4).fill(255);
	await send({command: 'load', image: {data: background, width: 8, height: 8, layers: [
		{name: 'Grey', left: 0, top: 0, width: 8, height: 8, opacity: 1, visible: true, blend: 'norm', data: new Uint8Array(64).fill(77), channels: 1},
	]}});
	await pause(500);
	const layered = await inPage(`const r = mode.raw(); return {layers: r.layers?.length, px: Array.from(r.data.subarray(0, 4))}`);
	check(layered.layers === 1 && String(layered.px) === '77,77,77,255', `a grey layer is colour, its greys as they were (${JSON.stringify(layered)})`);

	// a volume of bytes of colour has neither
	await send({command: 'load', image: {data: new Uint8ClampedArray(N * N * N * 4).fill(128), width: N, height: N * N, depth: N, type: '3d'}});
	await pause(500);
	const other = await items.captions(page, ['View']);
	check(!other.some(c => c.startsWith('Colours') || c.startsWith('Window') || c.startsWith('Level')), `a volume of colour has no colour maps or window (${other})`);

	check(problems.length === 0, `no page problems${problems.length ? ': ' + problems.join('; ') : ''}`);
	await view.close();
	console.log(bad ? `${bad} failed` : 'all ok');
	process.exit(bad ? 1 : 0);
})();
