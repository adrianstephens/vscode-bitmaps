// The retouching tools through the bitmap viewer's page, in headless Chrome (pagehost.js): smudge drags colour across an edge, liquify
// pushes pixels along, the healing brush copies texture but keeps the target's tone, and the patch fills a selection from where it is dragged.
// Run: npx tsc -b, then TS_NODE_TRANSPILE_ONLY=1 npx ts-node test/retouch.ts
const {openPage, pause} = require('./pagehost');
import * as items from './menuitems';

let bad = 0;
const check = (ok: boolean, msg: string) => { if (!ok) { console.log(`   FAIL: ${msg}`); bad++; } };
const W = 700, H = 500;

(async () => {
	const edits: string[] = [], waiting = new Map<number, (r: any) => void>();
	let ready: () => void;
	const readyP = new Promise<void>(r => ready = r);
	const view = await openPage({
		script: 'bitmap/bitmap.js', width: W, height: H, bitmap: true,
		problems: (m: string) => { if (!m.includes('HALF_FLOAT') && !m.includes('willReadFrequently') && !m.includes('texImage3D') && !m.includes('Level of detail') && !m.includes('GPU stall')) { console.log('   page:', m); bad++; } },
		host: (m: any) => {
			if ('resultId' in m) waiting.get(m.resultId)?.(m.result);
			else if (m.command === 'ready') ready();
			else if (m.command === 'edited') edits.push(m.label);
		},
	});
	await readyP;
	const {page, send} = view;
	let rid = 100;
	const raw = async () => {
		const id = ++rid;
		const got = new Promise<any>(r => waiting.set(id, r));
		await send({command: 'getTexture', type: 'image/x-rgba', requestId: id});
		return got;
	};
	const px = (r: any, x: number, y: number) => Array.from(new Uint8ClampedArray(r.data).subarray((y * r.width + x) * 4, (y * r.width + x) * 4 + 4));
	const where = (w: number, h: number) => { const s = Math.min(W / w, H / h, 16); return (x: number, y: number): [number, number] => [(W - w * s) / 2 + (x + 0.5) * s, (H - h * s) / 2 + (y + 0.5) * s]; };
	const drag = async (at: (x: number, y: number) => [number, number], x0: number, y0: number, x1: number, y1: number) => {
		await page.mouse.move(...at(x0, y0));
		await page.mouse.down();
		await page.mouse.move(...at(x1, y1), {steps: 8});
		await page.mouse.up();
		await pause(200);
	};
	const tool = (name: string) => items.choose(page, ['Retouch', name]);
	const load = async (w: number, h: number, f: (x: number, y: number) => number[]) => {
		const data = new Uint8ClampedArray(w * h * 4);
		for (let y = 0; y < h; y++)
			for (let x = 0; x < w; x++)
				data.set(f(x, y), (y * w + x) * 4);
		await send({command: 'load', image: {data, width: w, height: h}});
		await pause(500);
	};

	const w = 100, h = 80, at = where(w, h);

	// smudge: a red/blue edge at x = 50, dragged across from the red side: red is carried into the blue
	await load(w, h, x => x < 50 ? [255, 0, 0, 255] : [0, 0, 255, 255]);
	await tool('Smudge');
	await drag(at, 40, 40, 70, 40);
	let r = await raw(), p = px(r, 60, 40);
	check(edits.at(-1) === 'Smudge', `it is an edit called Smudge (${edits.at(-1)})`);
	check(p[0] > 60 && p[2] < 250, `red was carried into the blue (${p})`);
	check(px(r, 60, 70)[0] === 0, `away from the stroke the picture is as it was (${px(r, 60, 70)})`);
	await send({command: 'undo'});
	await pause(300);
	r = await raw();
	check(px(r, 60, 40)[0] === 0, `undone (${px(r, 60, 40)})`);

	// liquify: a vertical white line at x = 30 on black, pushed right
	await load(w, h, x => Math.abs(x - 30) < 2 ? [255, 255, 255, 255] : [0, 0, 0, 255]);
	await tool('Liquify');
	await drag(at, 30, 40, 45, 40);
	r = await raw();
	check(edits.at(-1) === 'Liquify', `it is an edit called Liquify (${edits.at(-1)})`);
	let right = 0, left = 0;
	for (let x = 33; x < 70; x++) right += px(r, x, 40)[0];
	for (let x = 0; x < 28; x++) left += px(r, x, 40)[0];
	check(right > 200, `the line was pushed to the right (${right})`);
	check(left === 0, `nothing was left behind to the left (${left})`);

	// heal: a dark region and a bright region with the same texture (a +-20 checker); healing the dark one from the bright
	// copies the checker but keeps the dark tone
	await load(w, h, (x, y) => { const t = (x + y) % 2 ? 20 : -20, base = x < 50 ? 60 : 180; return [base + t, base + t, base + t, 255]; });
	await tool('Healing Brush');
	await page.keyboard.down('Alt');
	await page.mouse.click(...at(75, 40));
	await page.keyboard.up('Alt');
	await drag(at, 20, 40, 30, 40);
	r = await raw();
	check(edits.at(-1) === 'Healing Brush', `it is an edit called Healing Brush (${edits.at(-1)})`);
	let sum = 0, n = 0;
	for (let x = 22; x < 28; x++, n++) sum += px(r, x, 40)[0];
	check(Math.abs(sum / n - 60) < 25, `the tone stays the dark target's (${sum / n})`);
	check(Math.abs(px(r, 24, 40)[0] - px(r, 25, 40)[0]) > 10, `the texture was copied (${px(r, 24, 40)} ${px(r, 25, 40)})`);

	// patch: a selection over a left-hand square, dragged onto the right-hand plain colour
	await load(w, h, (x, y) => x >= 10 && x < 30 && y >= 20 && y < 40 ? [255, 0, 0, 255] : [0, 255, 0, 255]);
	await items.choose(page, ['Select', 'Rectangular Marquee']);
	await drag(at, 10, 20, 30, 40);
	await tool('Patch');
	await drag(at, 20, 30, 60, 30);
	r = await raw();
	check(edits.at(-1) === 'Patch', `it is an edit called Patch (${edits.at(-1)})`);
	p = px(r, 20, 30);
	check(p[0] < 60 && p[1] > 150, `the selection was filled from where it was dragged to (${p})`);
	check(px(r, 70, 30)[1] > 200, `the source is as it was (${px(r, 70, 30)})`);

	console.log(bad ? `${bad} problems` : 'retouch tools ok');
	process.exit(bad ? 1 : 0);
})();
