const {openPage, pause} = require('./pagehost');
import * as items from './menuitems';

// Merging layers in the bitmap viewer's page, in headless Chrome (npx tsc -b first, then npx ts-node test/mergepage.ts): a layer merged down
// into the one below (named after it, with its opacity and blend mode), with a layer clipped to it; a group merged into one layer (a normal
// one looks the same, a pass-through one is made on its own as Photoshop does); merge visible, which keeps hidden layers and the groups they
// are in; and flatten image. Each is one edit that undoes, and the picture is what it was.

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

(async () => {
	const problems: string[] = [], edits: string[] = [], waiting = new Map<number, (r: any) => void>();
	let ready!: () => void;
	const readyP = new Promise<void>(r => ready = r);
	const view = await openPage({
		script: 'bitmap/bitmap.js', width: 500, height: 500, bitmap: true,
		problems: (m: string) => m.includes('HALF_FLOAT') || m.includes('willReadFrequently') || problems.push(m),
		host: (m: any) => {
			if ('resultId' in m)
				waiting.get(m.resultId)?.(m.result);
			else if (m.command === 'ready')
				ready();
			else if (m.command === 'edited')
				edits.push(m.label);
		},
	});
	await readyP;
	const {send, page} = view;

	let rid = 100, r: any;
	const raw = async (): Promise<any> => {
		const id = ++rid;
		const got = new Promise(res => waiting.set(id, res));
		await send({command: 'getTexture', type: 'image/x-rgba', requestId: id});
		return got;
	};
	const settle = async () => { await pause(300); r = await raw(); };
	const choose = async (ids: string[]) => { await items.choose(page, ids); await settle(); };
	const run = async (op: string) => { await items.run(page, op); await settle(); };
	const undo = async () => { await send({command: 'undo'}); await settle(); };
	const redo = async () => { await send({command: 'redo'}); await settle(); };
	const last = () => edits[edits.length - 1];

	const px = (x: number, y: number) => Array.from(r.data.subarray((y * r.width + x) * 4, (y * r.width + x) * 4 + 3)) as number[];
	const near = (x: number, y: number, c: number[]) => px(x, y).every((v, i) => Math.abs(v - c[i]) <= 2);
	const at = (x: number, y: number) => px(x, y).join();
	// the picture at some points, to compare before and after
	const POINTS = [[5, 5], [10, 10], [30, 30], [35, 60], [60, 40], [70, 70], [90, 10]];
	const picture = () => POINTS.map(([x, y]) => at(x, y)).join(' ');
	const same = (was: string) => { const now = picture(); return now.split(' ').every((p, i) => p.split(',').every((v, c) => Math.abs(+v - +was.split(' ')[i].split(',')[c]) <= 2)); };
	const records = () => (r.layers as any[]).map(l => l.blocks?.lsct ? `${l.name}:${l.blocks.lsct.type}` : l.name).join(' ');

	const filled = (w: number, h: number, c: number[]) => { const d = new Uint8ClampedArray(w * h * 4); for (let i = 0; i < w * h; i++) d.set(c, i * 4); return d; };
	const lay = (name: string, left: number, top: number, w: number, h: number, c: number[], more = {}) => ({name, left, top, width: w, height: h, opacity: 1, visible: true, blend: 'norm', data: filled(w, h, c), ...more});
	const empty = (name: string, blocks: any, more = {}) => ({...lay(name, 0, 0, 0, 0, [0, 0, 0, 0]), blocks, ...more});
	const end = () => empty('</Layer group>', {lsct: {key: 'lsct', type: 3}});
	const group = (name: string, blend: string, more = {}) => empty(name, {lsct: {key: 'lsct', type: 1, blend: {key: blend}}}, more);
	const load = async (layers: any[]) => {
		await send({command: 'load', image: {data: filled(100, 80, [255, 255, 255, 255]), width: 100, height: 80, layers}});
		await pause(700);
		r = await raw();
	};

	const RED = [255, 0, 0], CYAN = [0, 255, 255], YELLOW = [255, 255, 0], GREEN = [0, 255, 0], WHITE = [255, 255, 255];

	//-------------------------------------------------------------------------
	// merge down: blue multiplied over red, over white
	//-------------------------------------------------------------------------

	const docD = (low = {}) => [lay('back', 0, 0, 100, 80, [255, 255, 255, 255]), lay('low', 0, 0, 50, 80, [255, 0, 0, 255], low), lay('up', 25, 0, 50, 80, [0, 0, 255, 255], {blend: 'mul'})];
	await load(docD());
	let was = picture();
	check((await items.captions(page, ['Layer', 'up'])).some(c => c.startsWith('Merge down')), 'the top layer can be merged down');
	check(!(await items.captions(page, ['Layer', 'back'])).some(c => c.startsWith('Merge down')), 'the bottom one cannot');
	await choose(['Layer', 'up', 'Merge down']);
	check(records() === 'back low' && same(was) && last() === 'Merge Down', `merged down, the picture is as it was (${records()}; ${picture()}; ${last()})`);
	check(r.layers[1].blend === 'norm' && !r.layers[1].blocks, `the merged layer is plain pixels (${r.layers[1].blend})`);
	await undo();
	check(records() === 'back low up' && same(was), `undone (${records()})`);
	await redo();
	check(records() === 'back low', `redone (${records()})`);

	// (the merged layer has the lower one's opacity, which it is drawn at)
	await load(docD({opacity: 0.5, blend: 'scrn'}));
	await run('mergeDown');
	check(records() === 'back low' && Math.abs(r.layers[1].opacity - 0.5) < 0.01 && r.layers[1].blend === 'scrn', `the merged layer has the lower one's opacity and mode (${r.layers[1].opacity} ${r.layers[1].blend})`);

	// a layer clipped to the one below shows only on it, merged or not
	await load([lay('back', 0, 0, 100, 80, [255, 255, 255, 255]), lay('base', 20, 20, 20, 20, [0, 0, 255, 255]), lay('over', 0, 0, 100, 80, [0, 255, 0, 255], {clipped: true})]);
	was = picture();
	await run('mergeDown');
	check(records() === 'back base' && same(was) && near(10, 10, WHITE) && near(30, 30, GREEN) && !r.layers[1].clipped, `a clipped layer merged into its base (${records()}; ${at(10, 10)} / ${at(30, 30)})`);

	//-------------------------------------------------------------------------
	// merge group: a blue square with an invert over it, over red
	//-------------------------------------------------------------------------

	const docG = (blend: string, opacity = 0.8) => [lay('back', 0, 0, 100, 80, [255, 0, 0, 255]), end(), lay('square', 20, 20, 20, 20, [0, 0, 255, 255]), empty('inv', {nvrt: {key: 'nvrt'}}), lay('gone', 60, 40, 20, 20, [0, 255, 0, 255], {visible: false}), group('G', blend, {opacity})];
	await load(docG('norm'));
	was = picture();
	await choose(['Layer', 'G', 'Merge group']);
	check(records() === 'back G' && same(was) && last() === 'Merge Group', `a normal group merged looks the same (${records()}; ${picture()})`);
	check(Math.abs(r.layers[1].opacity - 0.8) < 0.01, `with the group's opacity (${r.layers[1].opacity})`);
	await undo();
	check(records() === 'back </Layer group>:3 square inv gone G:1' && same(was), `undone (${records()})`);

	await load(docG('pass', 1));
	check(near(10, 10, CYAN), `passing through, the invert reaches what is below (${at(10, 10)})`);
	await choose(['Layer', 'G']);		// (the group current: merge down on a group merges it)
	await run('mergeDown');
	check(records() === 'back G' && near(10, 10, RED) && near(30, 30, YELLOW) && r.layers[1].blend === 'norm', `merged, a pass-through group is made on its own (${records()}; ${at(10, 10)} / ${at(30, 30)}; ${r.layers[1].blend})`);

	//-------------------------------------------------------------------------
	// merge visible and flatten
	//-------------------------------------------------------------------------

	const docV = () => [
		lay('back', 0, 0, 100, 80, [255, 255, 255, 255]),
		lay('a', 0, 0, 50, 80, [255, 0, 0, 255], {visible: false}),
		end(), lay('b', 20, 20, 20, 20, [0, 0, 255, 255]), lay('c', 0, 0, 100, 80, [0, 255, 0, 255], {visible: false}), group('G', 'pass'),
		lay('d', 60, 30, 20, 20, [255, 255, 0, 255]),
		lay('e', 0, 0, 100, 80, [255, 0, 255, 255], {clipped: true, visible: true}),		// (clipped to d)
		lay('f', 0, 0, 10, 10, [0, 0, 0, 255], {visible: false}),
		lay('g', 0, 0, 100, 80, [0, 255, 255, 255], {clipped: true}),		// (clipped to f, which is hidden: it does not show)
	];
	await load(docV());
	was = picture();
	await choose(['Layer', 'Merge the layers', 'Merge visible']);
	check(records() === 'a </Layer group>:3 c G:1 e f g', `merge visible keeps the hidden layers, and the group with its hidden one; the merged layer is where e was, and named after it (${records()})`);
	check(same(was) && last() === 'Merge Visible', `the picture is as it was (${picture()}; ${last()})`);
	await undo();
	check(records() === 'back a </Layer group>:3 b c G:1 d e f g' && same(was), `undone (${records()})`);

	await choose(['Layer', 'Merge the layers', 'Flatten image']);
	check(records() === 'Background' && same(was) && last() === 'Flatten Image', `flattened to one layer (${records()}; ${picture()})`);
	await undo();
	check(records() === 'back a </Layer group>:3 b c G:1 d e f g', `undone (${records()})`);

	check(!problems.length, `no problems (${problems.join('; ')})`);
	await view.close();
	console.log(bad ? `${bad} FAILED` : 'all ok');
	process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
