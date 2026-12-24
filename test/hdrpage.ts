const {openPage, pause} = require('./pagehost');
import * as items from './menuitems';

// Pictures deeper than bytes in the headless Chrome page (npx tsc -b first, then npx ts-node test/hdrpage.ts). Linear light (HDR, an
// EXR's) is seen sRGB, through View's Exposure and Tone, which change only how it is seen: the extension is given its values as they
// are; a volume of it, unfolded, and a cube of it are seen the same way. Colour of 16 bits (not linear) is seen as it is, with no Exposure.

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

const W = 600, H = 400;
// strips of grey in linear light, 0.5, 1 and 4 (twice white)
const LEVELS = [0.5, 1, 4], SW = 32, SH = 16;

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

	const data = new Float32Array(SW * LEVELS.length * SH * 4);
	for (let y = 0; y < SH; y++)
		for (let x = 0; x < SW * LEVELS.length; x++)
			data.set([LEVELS[Math.floor(x / SW)], LEVELS[Math.floor(x / SW)], LEVELS[Math.floor(x / SW)], 1], (y * SW * LEVELS.length + x) * 4);
	await send({command: 'load', image: {data, width: SW * LEVELS.length, height: SH, values: {linear: true}}});
	await pause(500);

	const at = (x: number) => inPage(`const {float2} = await import('@isopodlabs/maths/vector'); const p = mode.toScreen(float2(${x + 0.5}, ${SH / 2})); return [p.x, p.y]`) as Promise<[number, number]>;
	const seen = async () => {
		const screen = await shot();
		return (await Promise.all(LEVELS.map((_, i) => at(i * SW + SW / 2)))).map(([x, y]) => screen.at(Math.round(x), Math.round(y))[0]);
	};
	const srgb = (v: number) => Math.round(255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055));
	const near = (got: number[], want: number[]) => got.every((v, i) => Math.abs(v - want[i]) <= 2);

	const viewItems = await items.captions(page, ['View']);
	check(viewItems.some(c => c.startsWith('Exposure')) && viewItems.some(c => c.startsWith('Tone')), `linear light has Exposure and Tone (${viewItems})`);

	await items.choose(page, ['View', 'Tone', 'Clipped at white']);
	await pause(200);
	const clipped = await seen();
	check(near(clipped, [srgb(0.5), 255, 255]), `clipped, it is sRGB, and twice white is white (${clipped})`);

	await items.choose(page, ['View', 'Tone', 'Reinhard (by luminance)']);
	await pause(200);
	const reinhard = await seen();
	check(near(reinhard, LEVELS.map(v => srgb(v / (1 + v)))), `Reinhard brings it within white (${reinhard})`);

	await items.choose(page, ['View', 'Tone', 'Clipped at white']);
	await inPage(`mode.values.exposure = -2; mode.redraw();`);
	await pause(200);
	const darker = await seen();
	check(near(darker, LEVELS.map(v => srgb(Math.min(1, v / 4)))), `two stops darker, twice white is under white (${darker})`);

	const raw = await inPage(`const r = mode.raw(); return {type: r.data.constructor.name, values: r.values, px: [0, ${SW}, ${2 * SW}].map(x => r.data[(4 * ${SW * LEVELS.length} + x) * 4])}`);
	check(raw.type === 'Float32Array' && String(raw.px) === '0.5,1,4' && raw.values?.linear, `the extension is given the values as they are, and that they are linear (${JSON.stringify(raw)})`);

	// a volume of linear light (two slices of the same), unfolded, is seen through Exposure and Tone too
	const slices = new Float32Array(data.length * 2);
	slices.set(data);
	slices.set(data, data.length);
	await send({command: 'load', image: {data: slices, width: SW * LEVELS.length, height: SH * 2, depth: 2, type: '3d', values: {linear: true}}});
	await pause(500);
	await inPage(`mode.pan.reset(); mode.unfold(true);`);
	await pause(1200);
	await items.choose(page, ['View', 'Tone', 'Clipped at white']);
	await inPage(`mode.values.exposure = -2; mode.redraw();`);
	await pause(200);
	const volume = await seen();
	check(near(volume, LEVELS.map(v => srgb(Math.min(1, v / 4)))), `a volume of it is seen the same way (${volume})`);

	// a cube of linear light (each face twice white) goes up as floats, and is seen through Exposure too: three stops darker, a quarter
	const F = 16;
	await send({command: 'load', image: {data: Float32Array.from({length: F * F * 6 * 4}, (_, i) => (i & 3) === 3 ? 1 : 2), width: F, height: F * 6, depth: 6, type: 'cube', values: {linear: true}}});
	await pause(800);
	await items.choose(page, ['View', 'Tone', 'Clipped at white']);
	await inPage(`mode.values.exposure = -3; mode.redraw();`);
	await pause(300);
	const cube = (await shot()).at(W / 2, H / 2);
	check(near(cube, [srgb(0.25), srgb(0.25), srgb(0.25)]), `a cube of it is seen the same way (${cube})`);

	// a cube of one channel of values is seen as it is by one of colour (values are grey, as opaque as bright), and a strip of six faces of them is
	// cut into a cube of values
	const half = new Uint8Array(F * F * 6).fill(128);
	await send({command: 'load', image: {data: half, width: F, height: F * 6, channels: 1, depth: 6, type: 'cube'}});
	await pause(800);
	const grey = (await shot()).at(W / 2, H / 2);
	await send({command: 'load', image: {data: new Uint8Array(F * F * 6 * 4).fill(128), width: F, height: F * 6, depth: 6, type: 'cube'}});
	await pause(800);
	const colour = (await shot()).at(W / 2, H / 2);
	check(near(grey, colour), `a cube of one channel is seen as one of colour is (${grey} / ${colour})`);
	await send({command: 'load', image: {data: new Uint8Array(F * 6 * F).fill(128), width: F * 6, height: F, channels: 1}});
	await pause(500);
	await inPage(`return mode.run('toCubemap')`);
	await pause(800);
	check(await inPage(`return mode.image.channels === 1 && mode.image.height === mode.image.width * 6`), `and a strip of values is made into one`);

	// colour of 16 bits, as floats that are not linear: seen as it is, with no exposure
	await send({command: 'load', image: {data: Float32Array.from(data, (v, i) => (i & 3) === 3 ? 1 : v / 4), width: SW * LEVELS.length, height: SH}});
	await pause(500);
	const deep = await seen();
	check(near(deep, LEVELS.map(v => Math.round(v / 4 * 255))), `16-bit colour is seen as it is (${deep})`);
	const plain = await items.captions(page, ['View']);
	check(!plain.some(c => c.startsWith('Exposure')), `and has no Exposure (${plain})`);

	check(problems.length === 0, `no page problems${problems.length ? ': ' + problems.join('; ') : ''}`);
	await view.close();
	console.log(bad ? `${bad} failed` : 'all ok');
	process.exit(bad ? 1 : 0);
})();
