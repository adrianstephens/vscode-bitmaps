import * as fs from 'fs';
import * as path from 'path';
const {openPage, pause} = require('./pagehost');
const {menu, strips} = require('./cascadehost');		// (only for the shape editor's own items)
import * as items from './menuitems';

// The layer style and adjustment layer menus (layerfx.ts) in the bitmap viewer's page, in headless Chrome (npx tsc -b first, then
// npx ts-node test/layerfxpage.ts): a drop shadow given to a layer from its menu darkens the picture where it falls, and is one edit
// that undoes and redoes; a new invert or threshold layer changes the picture below it, and a threshold's level turned by the wheel is
// one edit once it is left alone.

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

const W = 700, H = 500;

(async () => {
	const problems: string[] = [], edits: string[] = [], errors: string[] = [], waiting = new Map<number, (r: any) => void>();
	let ready!: () => void;
	const readyP = new Promise<void>(r => ready = r);
	const view = await openPage({
		script: 'bitmap/bitmap.js', width: W, height: H, bitmap: true,
		problems: (m: string) => m.includes('HALF_FLOAT') || m.includes('willReadFrequently') || problems.push(m),
		host: (m: any, reply: (r: unknown) => void) => {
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
	const {page, send} = view;

	let rid = 100;
	const raw = async (): Promise<any> => {
		const id = ++rid;
		const got = new Promise(r => waiting.set(id, r));
		await send({command: 'getTexture', type: 'image/x-rgba', requestId: id});
		return got;
	};
	const px = (r: any, x: number, y: number) => Array.from(r.data.subarray((y * r.width + x) * 4, (y * r.width + x) * 4 + 4)) as number[];
	const filled = (w: number, h: number, f: (x: number, y: number) => number[]) => { const d = new Uint8ClampedArray(w * h * 4); for (let i = 0; i < w * h; i++) d.set(f(i % w, Math.floor(i / w)), i * 4); return d; };
	const lay = (name: string, left: number, top: number, w: number, h: number, c: number[]) => ({name, left, top, width: w, height: h, opacity: 1, visible: true, blend: 'norm', data: filled(w, h, () => c)});
	const at = 350, bt = 250;		// where the menu is brought up

	// white, under a red square from (30, 25) to (70, 55)
	await send({command: 'load', image: {data: filled(100, 80, () => [255, 255, 255, 255]), width: 100, height: 80,
		layers: [lay('back', 0, 0, 100, 80, [255, 255, 255, 255]), lay('square', 30, 25, 40, 30, [255, 0, 0, 255])]}});
	await pause(700);

	let r = await raw();
	const shade = () => px(r, 72, 58);		// below and to the right of the square, where a light from 120 degrees casts its shadow
	check(shade()[0] === 255, `no shadow at first (${shade()})`);

	// a step of the menu (the layers' items are the mode's), and what it has made
	const choose = async (path: string[]) => {
		await items.choose(page, path);
		await pause(300);
		r = await raw();
	};
	const square = () => px(r, 50, 40).slice(0, 3).join();

	// the opacity turned is one edit; an undo straight after it undoes it, and nothing is recorded later
	for (let i = 0; i < 4; i++) {
		await items.turn(page, ['Layer', 'square', 'Opacity'], -2);
		await pause(30);
	}
	r = await raw();
	const turned = r.layers?.[1]?.opacity;
	check(turned < 1 && edits.length === 1 && edits[0] === 'Layer Opacity', `opacity turned down is one edit (${turned}; ${edits.join(', ')})`);
	await send({command: 'undo'});
	await pause(900);
	r = await raw();
	check(r.layers?.[1]?.opacity === 1 && edits.length === 1, `an undo straight after puts it back, and nothing more is recorded (${r.layers?.[1]?.opacity}; ${edits.join(', ')})`);
	await send({command: 'redo'});
	await pause(300);
	r = await raw();
	check(r.layers?.[1]?.opacity === turned, `redone, it is as turned (${r.layers?.[1]?.opacity})`);
	await send({command: 'undo'});
	await pause(300);

	// hidden, as an edit
	await choose(['Layer', 'square', 'Visible']);
	check(square() === '255,255,255' && edits[edits.length - 1] === 'Hide Layer', `the Visible toggle hides the layer (${square()}; ${edits[edits.length - 1]})`);
	await send({command: 'undo'});
	await pause(300);
	r = await raw();
	check(square() === '255,0,0', `undone, it shows (${square()})`);

	// a blend mode is seen while the pointer is on it, taken back when it moves to another, and an edit only when chosen
	edits.length = 0;
	const blend = (mode: string) => ['Layer', 'square', 'Blend mode', 'Comparative', mode];
	await items.hover(page, blend('Difference'), true);
	r = await raw();
	check(square() === '0,255,255', `difference is previewed (${square()})`);
	await items.hover(page, blend('Difference'), false);
	await items.hover(page, blend('Divide'), true);
	r = await raw();
	check(square() === '255,255,255', `then divide, in its place (${square()})`);
	check(!edits.length, `previews are not edits (${edits.join(', ')})`);
	await items.hover(page, blend('Divide'), false);
	await pause(300);
	r = await raw();
	check(square() === '255,0,0', `the pointer gone, the layer's own mode is back (${square()})`);
	await choose(blend('Difference'));
	check(square() === '0,255,255' && r.layers?.[1]?.blend === 'diff' && edits.join() === 'Layer Blend Mode', `chosen, it is one edit (${square()}; ${edits.join(', ')})`);
	await send({command: 'undo'});
	await pause(300);
	r = await raw();
	check(square() === '255,0,0' && r.layers?.[1]?.blend === 'norm', `undone, it is normal again (${square()})`);
	edits.length = 0;

	const fx = await items.captions(page, ['Layer', 'square', 'Layer style']);
	check(['Drop shadow', 'Inner shadow', 'Outer glow', 'Inner glow', 'Bevel & emboss', 'Colour overlay', 'Gradient overlay', 'Stroke'].every(c => fx.some(f => f.startsWith(c))), `the style lists its effects (${fx.join(' ')})`);

	await choose(['Layer', 'square', 'Layer style', 'Drop shadow']);
	check(shade()[0] < 240, `a drop shadow added from the menu falls beneath the square (${shade()})`);
	check(!!r.layers?.[1]?.blocks?.lfx2, 'and is kept in the layer\'s blocks, to be saved');
	check(edits.filter(e => e === 'Layer Style').length === 1, `as one edit (${edits.join(', ')})`);

	await send({command: 'undo'});
	await pause(300);
	r = await raw();
	check(shade()[0] === 255, `undone, it is gone (${shade()})`);
	await send({command: 'redo'});
	await pause(300);
	r = await raw();
	check(shade()[0] < 240, `redone, it is back (${shade()})`);

	await choose(['Layer', 'square', 'Layer style', 'Drop shadow']);
	check(shade()[0] === 255, `clicked again, it is turned off (${shade()})`);

	// a second drop shadow: once there is one, an item adds another, and the two are kept as a list
	await choose(['Layer', 'square', 'Layer style', 'Drop shadow']);
	check((await items.captions(page, ['Layer', 'square', 'Layer style'])).some(c => c.startsWith('Add another drop shadow')), 'with one drop shadow there is an item to add another');
	await choose(['Layer', 'square', 'Layer style', 'Add another drop shadow']);
	await pause(300);
	r = await raw();
	const fx2 = await items.captions(page, ['Layer', 'square', 'Layer style']);
	check(fx2.filter(c => c.startsWith('Drop shadow')).length === 2 && fx2.some(c => c.startsWith('Add another drop shadow')), `then there are two (${fx2.join(' ')})`);
	check(JSON.stringify(r.layers?.[1]?.blocks?.lfx2).includes('dropShadowMulti'), 'and they are kept as a list in the layer\'s blocks');
	await send({command: 'undo'});
	await send({command: 'undo'});
	await pause(300);

	// adjustment layers, above the current one
	edits.length = 0;
	await items.choose(page, ['Layer', 'New adjustment layer', 'Invert']);
	await pause(300);
	r = await raw();
	check(r.layers?.length === 3 && !!r.layers[2].blocks?.nvrt && r.layers[2].name === 'Invert 1', `a new invert layer (${r.layers?.map((l: any) => l.name)})`);
	check(px(r, 5, 5)[0] === 0 && px(r, 50, 40).slice(0, 3).join() === '0,255,255', `inverts what is below it (${px(r, 5, 5)} ${px(r, 50, 40)})`);
	await send({command: 'undo'});
	await pause(300);
	r = await raw();
	check(r.layers?.length === 2 && px(r, 5, 5)[0] === 255, 'undone, it is gone');

	// a solid colour fill layer covers what is below it, and has its colour and a layer style in its menu
	await items.choose(page, ['Layer', 'New adjustment layer', 'Solid Colour']);
	await pause(300);
	r = await raw();
	check(!!r.layers?.[2]?.blocks?.SoCo?.descriptor && px(r, 50, 40).slice(0, 3).join() === '255,255,255', `a new solid colour layer covers the square in white (${px(r, 50, 40)})`);
	const fill = await items.captions(page, ['Layer', 'Solid Colour']);
	check(fill.some(c => c.startsWith('Fill')) && !fill.some(c => c.startsWith('Adjustment')), `and its layer menu has the fill, and no second one (${fill.join(' ')})`);

	// the shape editor is over it, not the paint tools: with no contours it fills all, and drawing one gives it a vector mask
	const editing = () => page.$eval('.pathedit-host', (e: HTMLElement) => e.style.display !== 'none').catch(() => false);
	await pause(300);
	const top = (await strips(page, at, bt, []))[0] ?? [];
	await page.keyboard.press('Escape');
	await pause(200);
	check(top.includes('fill') && !top.includes('adjustment'), `its menu has the shape editor's fill, and no second fill (${top.join(' ')})`);
	// a stroke can be added to it, and taken away (a shape's own; one a file had is kept, turned off)
	const stroked = async () => ((await raw()).layers?.[2]?.blocks?.vstk?.descriptor?.items?.strokeEnabled?.value);
	await menu(page, at, bt, ['stroke-add']);
	await pause(400);
	check(await stroked() === true, `a stroke can be added (${await stroked()})`);
	await menu(page, at, bt, ['stroke', 'stroke-remove']);
	await pause(400);
	check(await stroked() !== true, `and removed (${await stroked()})`);
	await send({command: 'undo'});
	await pause(300);
	check(await stroked() === true, 'which undoes');
	await send({command: 'undo'});
	await pause(300);
	check(await stroked() === undefined, 'as does the addition');
	const points = () => page.$$eval('.pathedit-host svg .insp-pt', (es: Element[]) => es.length);
	check(await editing() && !r.layers?.[2]?.blocks?.vmsk && await points() === 0, 'which is edited with the shape editor, with no contours and no vector mask');
	await menu(page, at, bt, ['tool', 'rect']);
	await pause(200);
	const box = await page.$eval('.pathedit-host svg', (e: Element) => { const b = e.getBoundingClientRect(); return {x: b.x, y: b.y, w: b.width, h: b.height}; });
	await page.mouse.move(box.x + box.w * 0.3, box.y + box.h * 0.3);
	await page.mouse.down();
	await page.mouse.move(box.x + box.w * 0.6, box.y + box.h * 0.6, {steps: 4});
	await page.mouse.up();
	await pause(400);
	r = await raw();
	check(!!r.layers?.[2]?.blocks?.vmsk && await points() > 0, `a rectangle drawn gives the fill a vector mask (${!!r.layers?.[2]?.blocks?.vmsk}, ${await points()} points)`);
	await send({command: 'undo'});
	await pause(300);
	r = await raw();
	check(!r.layers?.[2]?.blocks?.vmsk && r.layers?.length === 3, 'and undone, it has none');
	// an ellipse is made of curves: knots with handles, not corners
	await menu(page, at, bt, ['tool', 'ellipse']);
	await pause(200);
	await page.mouse.move(box.x + box.w * 0.3, box.y + box.h * 0.3);
	await page.mouse.down();
	await page.mouse.move(box.x + box.w * 0.6, box.y + box.h * 0.6, {steps: 4});
	await page.mouse.up();
	await pause(400);
	r = await raw();
	const knots = ((r.layers?.[2]?.blocks?.vmsk?.paths ?? []) as any[]).filter(k => k.anchor);
	check(knots.length === 4 && knots.every(k => k.before.x !== k.anchor.x || k.before.y !== k.anchor.y), `an ellipse drawn has four knots with handles (${knots.length})`);
	await send({command: 'undo'});
	await pause(300);

	await menu(page, at, bt, ['tool', 'freehand']);
	await pause(200);
	await page.mouse.move(box.x + box.w * 0.3, box.y + box.h * 0.3);
	await page.mouse.down();
	await page.mouse.move(box.x + box.w * 0.5, box.y + box.h * 0.7, {steps: 6});
	await page.mouse.move(box.x + box.w * 0.7, box.y + box.h * 0.3, {steps: 6});
	await page.mouse.up();
	await pause(600);
	r = await raw();
	check(!!r.layers?.[2]?.blocks?.vmsk, `a stroke drawn freehand makes the fill a contour (${!!r.layers?.[2]?.blocks?.vmsk})`);
	await send({command: 'undo'});
	await pause(300);
	await send({command: 'undo'});
	await pause(300);

	// and so does a gradient one, which is made black to white and can be edited from its menu
	await items.choose(page, ['Layer', 'New adjustment layer', 'Gradient']);
	await pause(300);
	r = await raw();
	const grad = [px(r, 50, 2)[0], px(r, 50, r.height - 3)[0]];
	check(!!r.layers?.[2]?.blocks?.GdFl?.descriptor && grad[0] !== grad[1], `a new gradient layer shades across the picture (${grad})`);
	const gfill = [await items.captions(page, ['Layer', 'Gradient'])];
	await pause(200);
	check(gfill[gfill.length - 1].some(c => c.startsWith('Fill')) && !gfill[gfill.length - 1].some(c => c.startsWith('Adjustment')), `and its layer menu has the fill, and no second one (${gfill[gfill.length - 1].join(' ')})`);
	await send({command: 'undo'});
	await pause(300);

	await items.choose(page, ['Layer', 'New adjustment layer', 'Threshold']);
	await pause(300);
	r = await raw();
	check(px(r, 5, 5).slice(0, 3).join() === '255,255,255' && px(r, 50, 40).slice(0, 3).join() === '0,0,0', `a threshold at 128 makes white white and red black (${px(r, 5, 5)} ${px(r, 50, 40)})`);

	// its level turned down by the wheel, past red's luminance
	edits.length = 0;
	const thr = await items.captions(page, ['Layer', 'Threshold', 'Adjustment']);
	check(thr.some(c => c.startsWith('Threshold level')), `a threshold layer has its level (${thr})`);
	for (let i = 0; i < 12; i++) {
		await items.turn(page, ['Layer', 'Threshold', 'Adjustment', 'Threshold level'], -4);
		await pause(30);
	}
	await pause(800);
	r = await raw();
	const level = r.layers?.[2]?.blocks?.thrs?.level;
	check(level < 128, `the wheel lowers the level (${level})`);
	check(level < 70 ? px(r, 50, 40)[0] === 255 : true, `and red, brighter than it, turns white (${px(r, 50, 40)})`);
	check(edits.length === 1 && edits[0] === 'Adjustment', `the turning is one edit (${edits.join(', ')})`);

	// hue/saturation: its ranges and colorize (red square on white; a layer above it has the original colours below it)
	await send({command: 'undo'});
	await send({command: 'undo'});
	await pause(300);
	await items.choose(page, ['Layer', 'New adjustment layer', 'Hue/Saturation']);
	await pause(300);
	r = await raw();
	const hueIds = await items.captions(page, ['Layer', 'Hue/Saturation', 'Adjustment']);
	check(hueIds.some(i => i.startsWith('Reds')) && hueIds.length > 4, `hue/saturation has its ranges (${hueIds.join(' ')})`);
	check(px(r, 50, 40).slice(0, 3).join() === '255,0,0', `new, it changes nothing (${px(r, 50, 40)})`);
	// (the turning is shown as it is made, and is settled by the next whole edit: the toggle)
	for (let i = 0; i < 20; i++) {
		await items.turn(page, ['Layer', 'Hue/Saturation', 'Adjustment', 'Reds', 'Saturation'], -4);
		await pause(20);
	}
	await pause(800);
	await items.choose(page, ['Layer', 'Hue/Saturation', 'Adjustment', 'Colorize']);
	await pause(400);
	r = await raw();
	const col = px(r, 50, 40);
	check(col[0] > col[1] && col[0] > col[2] && col[1] === col[2] && col[1] > 0, `colorized, it is one hue at the picture's own lightness (${col})`);
	await items.choose(page, ['Layer', 'Hue/Saturation', 'Adjustment', 'Colorize']);
	await pause(400);
	r = await raw();
	const sat = px(r, 50, 40);
	check(sat[1] > 60 && sat[0] < 255, `not colorized, the reds range's saturation lowered greys the red square (${sat}); white is as it was (${px(r, 5, 5)})`);

	// black and white over it: grey, and tinted, the tint's colour at the grey's lightness (and the layer's icon is the tint)
	await items.choose(page, ['Layer', 'New adjustment layer', 'Black & White']);
	await pause(300);
	r = await raw();
	const grey = px(r, 50, 40);
	check(grey[0] === grey[1] && grey[1] === grey[2], `black and white makes it grey (${grey})`);
	await items.choose(page, ['Layer', 'Black & White', 'Adjustment', 'Tint']);
	await pause(400);
	r = await raw();
	const tinted = px(r, 50, 40), lum = (c: number[]) => 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2];
	check(tinted[0] > tinted[1] && tinted[1] > tinted[2] && Math.abs(lum(tinted) - grey[0]) <= 2, `tinted, it is sepia at the grey's lightness (${grey} -> ${tinted})`);
	check(px(r, 5, 5).slice(0, 3).join() === '255,255,255', `and white stays white (${px(r, 5, 5)})`);
	const face = (await items.faces(page, ['Layer']))[(await items.captions(page, ['Layer'])).findIndex(c => c.startsWith('Black & White'))];
	check(face.includes('cascade-thumb'), 'and its icon is the tint');
	await items.choose(page, ['Layer', 'Black & White', 'Adjustment', 'Tint']);
	await pause(400);
	r = await raw();
	check(px(r, 50, 40).join() === grey.join(), `the tint off, it is grey again (${px(r, 50, 40)})`);

	check(!problems.length, `no page problems (${problems.slice(0, 3).join(' | ')})`);
	check(!errors.length, `no errors (${errors.join(' | ')})`);
	await view.close();
	console.log(bad ? `${bad} failed` : 'all passed');
	process.exitCode = bad ? 1 : 0;
})();
