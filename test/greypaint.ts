const {openPage, pause} = require('./pagehost');
import * as items from './menuitems';

// Pictures of one channel, drawn on in the headless Chrome page (npx tsc -b first, then npx ts-node test/greypaint.ts): the tools put
// values in, exactly, as the eyedropper took them. 16-bit grey (as floats, 0 to 1): a brush stroke, undo, invert (about the middle of the
// window), flip, the wand's tolerance (a share of the window). A CT slice in Hounsfield units: painting a value, the eraser leaving the
// background's (white, through the window), the tooltip in units, tinted by its colour map; seen inverted, Levels and the wand. Grey in bytes: painted black.

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

const W = 700, H = 500, w = 100, h = 80;

(async () => {
	const edits: string[] = [], waiting = new Map<number, (r: any) => void>(), problems: string[] = [];
	let ready!: () => void;
	const readyP = new Promise<void>(r => ready = r);
	const view = await openPage({
		script: 'bitmap/bitmap.js', width: W, height: H, bitmap: true,
		problems: (m: string) => m.includes('willReadFrequently') || m.includes('GPU stall') || problems.push(m),
		host: (m: any) => {
			if ('resultId' in m) waiting.get(m.resultId)?.(m.result);
			else if (m.command === 'ready') ready();
			else if (m.command === 'edited') edits.push(m.label);
		},
	});
	await readyP;
	const {page, send, shot} = view;
	const inPage = (fn: string) => page.evaluate(`(async () => { const {mode, Mode} = await import('/out/webview/bitmap/modes.js'); ${fn} })()` as any);
	// what the extension would be given (its values, read in the page, where they keep their type)
	const raw = async () => {
		const r = await inPage(`const r = mode.raw(); return {channels: r.channels, width: r.width, values: r.values, type: r.data.constructor.name, data: Array.from(r.data)}`);
		return {...r, data: r.type === 'Float32Array' ? Float32Array.from(r.data) : r.data};
	};
	const at = (x: number, y: number): Promise<[number, number]> => inPage(`const p = mode.toScreen({x: ${x + 0.5}, y: ${y + 0.5}}); return [p.x, p.y]`);
	const click = async (x: number, y: number) => { await page.mouse.click(...await at(x, y)); await pause(100); };
	const stroke = async (x0: number, y0: number, x1: number, y1: number) => {
		await page.mouse.move(...await at(x0, y0));
		await page.mouse.down();
		await page.mouse.move(...await at(x1, y1), {steps: 6});
		await page.mouse.up();
		await pause(200);
	};

	// 16-bit grey, as the extension sends it: floats, 0 black and 1 white
	const ramp = (x: number, y: number) => Math.fround((x * 600 + y * 7) / 65535);
	const data = new Float32Array(w * h).map((_, i) => ramp(i % w, Math.floor(i / w)));
	await send({command: 'load', image: {data, width: w, height: h, channels: 1}});
	await pause(500);
	check(await inPage(`return mode.target() === mode.image`), 'the tools draw on a picture of one channel');

	await page.keyboard.press('i');
	await click(10, 10);
	await page.keyboard.press('b');
	await stroke(60, 40, 70, 40);
	let r = await raw();
	check(r.channels === 1 && r.data[40 * w + 65] === ramp(10, 10), `the brush paints the value the eyedropper took (${r.data[40 * w + 65]} for ${ramp(10, 10)})`);
	check(r.data[20 * w + 65] === ramp(65, 20), `away from it the values are as they were (${r.data[20 * w + 65]})`);
	check(edits.at(-1) === 'Brush', `it is an edit (${edits.at(-1)})`);
	await send({command: 'undo'});
	await pause(200);
	r = await raw();
	check(r.data[40 * w + 65] === ramp(65, 40), `undone, the value is as it was (${r.data[40 * w + 65]})`);

	// invert: about the middle of the window, which for a picture's grey is from black (0) to white (1)
	await items.run(page, 'invert');
	await pause(200);
	r = await raw();
	check(Math.abs(r.data[30 * w + 20] - (1 - ramp(20, 30))) < 1e-6, `invert turns a value about the middle of the window (${r.data[30 * w + 20]} for ${1 - ramp(20, 30)})`);
	await send({command: 'undo'});
	await pause(200);

	// flipped, the values are as they were, moved
	await items.run(page, 'flipHorizontal');
	await pause(500);
	r = await raw();
	check(r.data[30 * w + 20] === ramp(w - 1 - 20, 30) && r.data[0] === ramp(w - 1, 0), `flipped, every value is kept (${r.data[30 * w + 20]} for ${ramp(w - 1 - 20, 30)})`);
	await send({command: 'undo'});
	await pause(300);

	// the wand: its tolerance (32 of 255) is that share of the window's width (1), so it takes about 14 pixels either way along the ramp
	await page.keyboard.press('w');
	await click(50, 40);
	const box = await inPage(`const s = mode.selection(); return s && [s.min.x, s.max.x]`);
	check(box && box[1] - box[0] > 15 && box[1] - box[0] < 35, `the wand takes values within its tolerance of the window (${box})`);
	await page.keyboard.press('Escape');

	// a CT slice in Hounsfield units, through a soft-tissue window
	const hu = new Int16Array(w * h).map((_, i) => (i % w) * 20 - 1000);
	await send({command: 'load', image: {data: hu, width: w, height: h, channels: 1, values: {measured: true, window: {min: -160, max: 240}, units: 'HU'}}});
	await pause(500);
	await page.keyboard.press('i');
	await click(65, 10);		// 300 HU
	await page.keyboard.press('b');
	await stroke(20, 40, 30, 40);
	r = await raw();
	check(r.data[40 * w + 25] === 300 && r.values?.units === 'HU', `in Hounsfield units, it paints 300 HU (${r.data[40 * w + 25]} ${r.values?.units})`);
	const tip = await inPage(`const p = mode.toScreen({x: 25.5, y: 40.5}); return mode.tooltip(p.x, p.y)`);
	check(/ 300 HU$/.test(tip), `the tooltip gives it in its units (${tip})`);
	await page.keyboard.press('e');
	await stroke(20, 60, 30, 60);
	r = await raw();
	check(r.data[60 * w + 25] === 240, `the eraser leaves the background's value: white, through the window (${r.data[60 * w + 25]})`);

	// flat, it is tinted by its colour map where the map colours (200 HU: soft tissue, warm) and grey where it does not (air); with none, grey
	const seenAt = async (x: number) => (async ([sx, sy]) => (await shot()).at(Math.round(sx), Math.round(sy)))(await at(x, 20));
	const [tissue, air] = [await seenAt(60), await seenAt(10)];
	check(tissue[0] - tissue[2] > 20 && air[0] === air[2], `flat, its colour map tints the grey where it colours (${tissue} at 200 HU; ${air} for air)`);
	await items.choose(page, ['View', 'Colours', 'Grey, as the slices are']);
	await pause(200);
	const grey = await seenAt(60);
	check(grey[0] === grey[1] && grey[1] === grey[2] && grey[0] > 200, `with no colour map it is grey (${grey})`);

	// seen inverted (the window's min, black, above its max): Levels' black point takes what is seen dark to black, and the wand's tolerance
	// is still a share of the window's width
	await send({command: 'load', image: {data: hu, width: w, height: h, channels: 1, values: {measured: true, window: {min: 240, max: -160}, units: 'HU'}}});
	await pause(500);
	await page.keyboard.press('w');
	await click(30, 40);
	const wand = await inPage(`const s = mode.selection(); return s && [s.min.x, s.max.x]`);
	check(wand && wand[1] - wand[0] >= 3 && wand[1] - wand[0] <= 8, `inverted, the wand takes values within its tolerance of the window (${wand})`);
	await page.keyboard.press('Escape');
	await items.run(page, 'levels', {black: 64, white: 255, gamma: 1});
	await pause(300);
	r = await raw();
	check(Math.abs(r.data[10 * w + 60] - 240) < 1e-3 && Math.abs(r.data[10 * w + 42] + 160) < 1e-3,
		`and Levels' black point takes 200 HU (seen dark) to black, and white stays white (${r.data[10 * w + 60]}, ${r.data[10 * w + 42]})`);

	// grey in bytes, painted black
	await send({command: 'load', image: {data: new Uint8Array(w * h).fill(200), width: w, height: h, channels: 1}});
	await pause(500);
	await page.keyboard.press('d');
	await page.keyboard.press('b');
	await stroke(20, 40, 30, 40);
	r = await raw();
	check(r.channels === 1 && r.data[40 * w + 25] === 0 && r.data[10 * w + 25] === 200, `grey in bytes is painted black (${r.data[40 * w + 25]}, ${r.data[10 * w + 25]} elsewhere)`);

	check(problems.length === 0, `no page problems${problems.length ? ': ' + problems.join('; ') : ''}`);
	await view.close();
	console.log(bad ? `${bad} failed` : 'all ok');
	process.exit(bad ? 1 : 0);
})();
