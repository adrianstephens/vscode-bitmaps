const {openPage, pause} = require('./pagehost');
const {menu} = require('./cascadehost');		// (only for what is not the mode's: the transforms, and the shape editor's tools)
import * as items from './menuitems';

// Deleting points of a shape's path (here a vector mask's) in the bitmap viewer's page, in headless Chrome (npx tsc -b first, then
// TS_NODE_TRANSPILE_ONLY=1 npx ts-node test/shapedelete.ts): a click on a corner whose handles are drawn in to it picks the corner (Alt
// picks a handle, to pull it out); deleted, the corner's handles go with it, and its neighbours are joined by their own handles; and what
// the editor shows is what the mask keeps.

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

const W = 700, H = 700;		// (tall enough for the menu's first strip, which is longer while a mask is edited)

(async () => {
	const problems: string[] = [], edits: string[] = [], errors: string[] = [], waiting = new Map<number, (r: any) => void>();
	let ready!: () => void;
	const readyP = new Promise<void>(r => ready = r);
	const view = await openPage({
		script: 'bitmap/bitmap.js', width: W, height: H, bitmap: true,
		problems: (m: string) => m.includes('HALF_FLOAT') || m.includes('willReadFrequently') || problems.push(m),
		host: (m: any) => {
			if ('resultId' in m)
				waiting.get(m.resultId)?.(m.result);
			else if (m.command === 'ready')
				ready();
			else if (m.command === 'edited')
				edits.push(m.label);
			else if (m.command === 'error')
				errors.push(m.message);
		},
	});
	await readyP;
	const {send} = view;
	const page = view.page;

	let rid = 100;
	const raw = async (): Promise<any> => {
		const id = ++rid;
		const got = new Promise(r => waiting.set(id, r));
		await send({command: 'getTexture', type: 'image/x-rgba', requestId: id});
		return got;
	};
	const filled = (w: number, h: number, c: number[]) => { const d = new Uint8ClampedArray(w * h * 4); for (let i = 0; i < w * h; i++) d.set(c, i * 4); return d; };
	const lay = (name: string, left: number, top: number, w: number, h: number, c: number[], more = {}) => ({name, left, top, width: w, height: h, opacity: 1, visible: true, blend: 'norm', data: filled(w, h, c), ...more});
	const back = lay('back', 0, 0, 100, 80, [255, 255, 255, 255]);
	let r: any;
	const step = async (ids: string[]) => { await items.choose(page, ['Layer', 'square', ...ids]); await pause(300); r = await raw(); };
	const scale = Math.min(W / 100, H / 80, 16);
	const screen = (x: number, y: number): [number, number] => [(W - 100 * scale) / 2 + (x + 0.5) * scale, (H - 80 * scale) / 2 + (y + 0.5) * scale];
	const P = (x: number, y: number) => ({y: y / 80, x: x / 100});
	const knot = (x: number, y: number, before = [x, y], after = [x, y]) => ({selector: 2, before: P(before[0], before[1]), anchor: P(x, y), after: P(after[0], after[1])});
	// a pentagon whose corner at (60, 40) is between two corners with handles out to the right
	const vmsk = {key: 'vmsk', version: 3, flags: 0, paths: [
		{selector: 6, reserved: new Uint8Array(24)},
		{selector: 8, initialFill: 0, reserved: new Uint8Array(22)},
		{selector: 0, count: 5, operation: 1, shape: 0, reserved: new Uint8Array(18)},
		knot(30, 25), knot(50, 25, [50, 25], [60, 25]), knot(60, 40), knot(50, 55, [60, 55]), knot(30, 55),
	]};
	await send({command: 'load', image: {data: filled(100, 80, [255, 255, 255, 255]), width: 100, height: 80, layers: [back, lay('square', 20, 20, 60, 40, [255, 0, 0, 255], {blocks: {vmsk}})]}});
	await pause(700);
	await step(['Vector mask']);

	const px = (x: number, y: number) => Array.from(r.data.subarray((y * r.width + x) * 4, (y * r.width + x) * 4 + 3)).join();
	const RED = '255,0,0', WHITE = '255,255,255';
	const editor = () => page.evaluate(() => ({
		points:		document.querySelectorAll('.insp-pt').length,
		picked:		document.querySelector('.insp-pt.picked')?.getAttribute('class') ?? '',
		outline:	[...document.querySelectorAll('.insp-outline')].map(e => e.getAttribute('d')).join(' '),
	}));
	const knots = () => (r.layers[1].blocks.vmsk.paths as any[]).filter(k => k.anchor).map(k => [k.anchor.x * 100, k.anchor.y * 80].map(Math.round).join(',')).join(' ');
	const on = (cls: string) => / k[0124](\s|$)/.test(cls);

	r = await raw();
	check(px(58, 40) === RED, `the mask shows the corner at (60, 40) (${px(58, 40)})`);
	await page.mouse.click(...screen(60, 40));
	await pause(300);
	let ed = await editor();
	check(on(ed.picked), `a click on the corner picks it, not a handle drawn in to it (${ed.picked})`);
	await page.keyboard.down('Alt');
	await page.mouse.click(...screen(60, 40));
	await page.keyboard.up('Alt');
	await pause(300);
	ed = await editor();
	check(/ k3/.test(ed.picked), `with Alt, a handle (${ed.picked})`);

	await page.mouse.click(...screen(60, 40));
	await pause(300);
	await page.keyboard.press('Delete');
	await pause(500);
	r = await raw();
	ed = await editor();
	check(edits.at(-1) === 'Delete point' && knots() === '30,25 50,25 50,55 30,55', `the corner is deleted from the mask (${edits.at(-1)}; ${knots()})`);
	check(ed.points === 12 && !/(^|[^\d])60,40/.test(ed.outline), `and from what the editor shows, its handles with it (${ed.points} points; ${ed.outline})`);
	check(/C60,25,60,55,50,55/.test(ed.outline), `its neighbours are joined by their handles (${ed.outline})`);
	check(px(56, 40) === RED && px(58, 40) === WHITE, `which the mask follows: a curve out to x = 57.5 (${px(56, 40)} ${px(58, 40)})`);

	check(!problems.length, `no problems (${problems.join('; ')})`);
	await view.close();
	console.log(bad ? `${bad} FAILED` : 'all ok');
	process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
