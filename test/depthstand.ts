const {openPage, pause} = require('./pagehost');
import * as items from './menuitems';

// A layer with a depth (a person) moved by its Free Transform box stands where it goes, in the bitmap viewer's page, in headless Chrome
// (npx tsc -b first, then npx ts-node -T test/depthstand.ts). The floor below has a depth that comes nearer down the picture as a flat floor's
// does (as one over the distance: here in proportion to how far below the top, so the horizon is the top); the person stands on it at y 100.
// Dragged down 20, it is made 120/100 as big about its foot, and its depth is the floor's where its foot is now, its relief 1.2² as deep. With a
// horizontal guide above it, that is the horizon: 1.4 as big. With Nearer is bigger off, it only moves, its depth as it was.

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

const W = 800, H = 600, w = 200, h = 150;
const L = 90, T = 60, PW = 20, PH = 40;		// the person: its foot at (100, 100)
const floor = (y: number) => 0.8 * (y + 0.5) / h;
const close = (a: number | undefined, b: number, e: number) => a !== undefined && Math.abs(a - b) <= e;

(async () => {
	const problems: string[] = [], edits: string[] = [];
	let ready!: () => void;
	const readyP = new Promise<void>(r => ready = r);
	const view = await openPage({
		script: 'bitmap/bitmap.js', width: W, height: H, bitmap: true,
		problems: (m: string) => m.includes('HALF_FLOAT') || m.includes('willReadFrequently') || m.includes('GPU stall') || problems.push(m),
		host: (m: any) => m.command === 'ready' ? ready() : m.command === 'edited' && edits.push(m.label),
	});
	await readyP;
	const {page, send} = view;
	const inPage = (fn: string) => page.evaluate(`(async () => { const {mode} = await import('/out/webview/bitmap/modes.js'); ${fn} })()` as any);
	const at = (x: number, y: number): Promise<[number, number]> => inPage(`const p = mode.toScreen({x: ${x}, y: ${y}}); return [p.x, p.y]`);

	const contact = floor(T + PH - 1);	// (what the person's foot is as near as)
	const load = async (guides: {at: number, horizontal: boolean}[] = []) => {
		const lower = new Uint8ClampedArray(w * h * 4).fill(120), lowerNear = new Float32Array(w * h);
		for (let y = 0; y < h; y++)
			lowerNear.fill(floor(y), y * w, (y + 1) * w);
		// (the person: 0.05 nearer at its head than at its foot)
		const person = new Uint8ClampedArray(PW * PH * 4), personNear = new Float32Array(PW * PH);
		for (let y = 0; y < PH; y++)
			for (let x = 0; x < PW; x++) {
				person.set([220, 30, 30, 255], (y * PW + x) * 4);
				personNear[y * PW + x] = floor(T + PH - 1) + 0.05 * (PH - 1 - y) / (PH - 1);
			}
		const layer = (name: string, left: number, top: number, width: number, height: number, data: Uint8ClampedArray, nearness: Float32Array) => ({name, left, top, width, height, opacity: 1, visible: true, blend: 'norm', data, nearness});
		await send({command: 'load', image: {data: lower, width: w, height: h, guides, layers: [layer('floor', 0, 0, w, h, lower, lowerNear), layer('person', L, T, PW, PH, person, personNear)]}});
		await pause(700);
		await inPage(`mode.choose(1)`);
		await pause(100);
	};
	// the box dragged from the person's middle, down by dy, and applied
	const move = async (dy: number) => {
		await items.choose(page, ['Transform', 'Free Transform']);
		await pause(200);
		const [x0, y0] = await at(L + PW / 2, T + PH / 2), [, y1] = await at(L + PW / 2, T + PH / 2 + dy);
		await page.mouse.move(x0, y0);
		await page.mouse.down();
		await page.mouse.move(x0, y1, {steps: 8});
		await page.mouse.up();
		await pause(100);
		await page.keyboard.press('Enter');
		await pause(600);
	};
	// where the person is now (what of it is opaque), and its depth at its foot and its head
	const person = (): Promise<{x0: number, y0: number, x1: number, y1: number, foot: number, head: number}> => inPage(`
		const l = mode.stack.layers[1], {image, left, top} = l, n = l.nearness;
		let x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1;
		for (let y = 0; y < image.height; y++)
			for (let x = 0; x < image.width; x++)
				if (image.data[(y * image.width + x) * 4 + 3] > 127) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x + 1); y1 = Math.max(y1, y + 1); }
		const mid = (x0 + x1) >> 1, d = (y) => n.data[y * n.width + mid];
		return {x0: x0 + left, y0: y0 + top, x1: x1 + left, y1: y1 + top, foot: d(y1 - 2), head: d(y0 + 1)};`);
	const shown = (p: any) => `${p.x0}..${p.x1} across, ${p.y0}..${p.y1} down, depth ${p.foot?.toFixed(3)} at the foot, ${p.head?.toFixed(3)} at the head`;

	//-------------------------------------------------------------------------
	// by the floor's depth: 120 / 100 as big
	await load();
	check((await items.captions(page, ['Transform'])).some(c => c.startsWith('Nearer is bigger') && c.endsWith(': on')), 'the transform has Nearer is bigger, on');
	await move(20);
	let p = await person();
	check(edits.at(-1) === 'Free Transform', `moving it is one edit (${edits.slice(-1)})`);
	check(close(p.y1, 120, 1) && close(p.x1 - p.x0, PW * 1.2, 1.5) && close(p.y1 - p.y0, PH * 1.2, 1.5) && close((p.x0 + p.x1) / 2, 100, 1),
		`dragged down 20, it is 1.2 as big about its foot (${shown(p)})`);
	check(close(p.foot, floor(118), 0.02), `its depth is the floor's at its foot (${floor(118).toFixed(3)})`);
	check(close(p.head - p.foot, 0.05 * 1.44 * (p.y1 - p.y0 - 3) / (p.y1 - p.y0 - 1), 0.012), `and as much deeper as 1.2² (${(p.head - p.foot).toFixed(3)})`);

	//-------------------------------------------------------------------------
	// by a horizontal guide above it, the horizon: (120 - 50) / (100 - 50) = 1.4 as big
	await load([{at: 50, horizontal: true}]);
	await move(20);
	p = await person();
	check(close(p.y1, 120, 1) && close(p.x1 - p.x0, PW * 1.4, 1.5) && close(p.y1 - p.y0, PH * 1.4, 1.5), `with a guide at 50, it is 1.4 as big (${shown(p)})`);
	check(close(p.foot, floor(118), 0.02), `its depth still the floor's at its foot`);

	//-------------------------------------------------------------------------
	// off: moved only
	await load();
	await items.choose(page, ['Transform', 'Nearer is bigger']);
	await move(20);
	p = await person();
	check(close(p.y1, 120, 0.5) && p.x1 - p.x0 === PW && p.y1 - p.y0 === PH, `with it off, it only moves (${shown(p)})`);
	check(close(p.foot, contact, 0.01), `its depth as it was (${contact.toFixed(3)})`);
	await items.choose(page, ['Transform', 'Nearer is bigger']);

	check(!problems.length, `no problems in the page (${problems.join(' | ')})`);
	await view.close();
	console.log(bad ? `${bad} FAILED` : 'all passed');
	process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
