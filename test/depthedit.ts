const {openPage, pause} = require('./pagehost');
import * as items from './menuitems';

// A layer's depth (its nearness) seen and painted, in the bitmap viewer's page, in headless Chrome (npx tsc -b first, then
// npx ts-node test/depthedit.ts): a layer with none can be given a blank one from its menu; choosing the depth makes it what the tools draw on (one channel of
// floats, as the page paints them), seen alone in grey; a white stroke makes it 1, a black one 0, each one edit that undoes; and choosing the layer again
// paints its pixels, with the values the picture had.

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

const W = 700, H = 500, w = 100, h = 80;

(async () => {
	const problems: string[] = [];
	let ready!: () => void;
	const readyP = new Promise<void>(r => ready = r);
	const view = await openPage({
		script: 'bitmap/bitmap.js', width: W, height: H, bitmap: true,
		problems: (m: string) => m.includes('HALF_FLOAT') || m.includes('willReadFrequently') || m.includes('GPU stall') || problems.push(m),
		host: (m: any) => m.command === 'ready' && ready(),
	});
	await readyP;
	const {page, send} = view;
	const inPage = (fn: string) => page.evaluate(`(async () => { const {mode} = await import('/out/webview/bitmap/modes.js'); ${fn} })()` as any);
	const near = (x: number, y: number): Promise<number> => inPage(`const l = mode.stack.layers[0]; return l.nearness && l.nearness.data[${y * w + x}]`);
	const at = (x: number, y: number): Promise<[number, number]> => inPage(`const p = mode.toScreen({x: ${x + 0.5}, y: ${y + 0.5}}); return [p.x, p.y]`);
	const stroke = async (x0: number, y0: number, x1: number, y1: number) => {
		await page.mouse.move(...await at(x0, y0));
		await page.mouse.down();
		await page.mouse.move(...await at(x1, y1), {steps: 6});
		await page.mouse.up();
		await pause(200);
	};
	const close = (a: number | undefined, b: number, e = 0.02) => a !== undefined && Math.abs(a - b) <= e;

	const data = new Uint8ClampedArray(w * h * 4);
	for (let i = 0; i < w * h; i++)
		data.set([200, 100, 50, 255], i * 4);
	await send({command: 'load', image: {data, width: w, height: h, layers: [{name: 'pic', left: 0, top: 0, width: w, height: h, opacity: 1, visible: true, blend: 'norm', data}]}});
	await pause(700);

	// no depth yet: one is added, blank
	check(await near(10, 10) === undefined, 'a layer starts without depth');
	await items.choose(page, ['Layer', 'pic', 'Add depth', 'Blank']);
	await pause(300);
	check(await near(10, 10) === 0, 'a blank depth is all far');
	check(await inPage(`return mode.target() === mode.stack.layers[0].nearness`), 'and it is what the tools draw on, being added to be painted');
	check(await inPage(`return mode.values.constructor.name`) !== 'ByteValues', 'with values of its own');

	// seen alone: all far is black
	const shot = await view.shot('depth-edit-0');
	const [sx, sy] = await at(50, 40);
	check(shot.at(Math.round(sx), Math.round(sy)).slice(0, 3).every((v: number) => v < 12), `it is seen in grey, black where it is farthest (${shot.at(Math.round(sx), Math.round(sy))})`);

	// a white stroke: 1; a black one after it: 0 again where it crosses
	await page.keyboard.press('x');
	await page.keyboard.press('b');
	await stroke(20, 40, 60, 40);
	check(close(await near(40, 40), 1), `a white stroke makes it near (${await near(40, 40)})`);
	check(close(await near(40, 10), 0), `and leaves the rest (${await near(40, 10)})`);
	const painted = await view.shot('depth-edit-1');
	const [px, py] = await at(40, 40);
	check(painted.at(Math.round(px), Math.round(py)).slice(0, 3).every((v: number) => v > 230), `it is seen white there (${painted.at(Math.round(px), Math.round(py))})`);
	await page.keyboard.press('x');
	await stroke(40, 20, 40, 60);
	check(close(await near(40, 40), 0) && close(await near(25, 40), 1), `a black stroke across makes it far where it crosses (${await near(40, 40)}, ${await near(25, 40)})`);

	await send({command: 'undo'});
	await pause(300);
	check(close(await near(40, 40), 1), `undone, it is as it was (${await near(40, 40)})`);

	// the layer chosen again: its pixels are drawn on
	await inPage(`mode.choose(0)`);
	await pause(200);
	check(await inPage(`return mode.target() === mode.stack.layers[0].image`), 'choosing the layer paints its pixels again');
	check(await inPage(`return mode.values.constructor.name`) === 'ByteValues', 'with the values it had');

	// the depth in what is saved
	const saved = await inPage(`const r = mode.raw(); return {n: r.layers[0].nearness?.length, v: r.layers[0].nearness?.[40 * ${w} + 40]}`);
	check(saved.n === w * h && close(saved.v, 1), `the depth goes out with the layer (${JSON.stringify(saved)})`);

	check(!problems.length, `nothing is reported${problems.length ? ': ' + problems.join('; ') : ''}`);
	await view.close();
	process.exit(bad ? 1 : 0);
})();
