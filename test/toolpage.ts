// The painting and selecting tools through the bitmap viewer's page, in headless Chrome (pagehost.js), each chosen by its menu item
// (menuitems.ts) and used with the pointer: brush, pencil and eraser strokes; a line, a rectangle and an ellipse dragged out; the bucket; the eyedropper's colour
// painted with; and the lasso, polygonal lasso and magic wand selecting what a fill then fills (Shift adding to the selection). Each
// edit is called what its tool is, and undoes. And the keys: Delete clears, Alt+Backspace and Cmd+Backspace fill with the foreground and
// the background, X and D swap and reset the colours, Shift+Cmd+I inverts the selection and Escape drops it (and with it the Select strip's Deselect and Modify), [ and ] change the brush's
// size, Backspace and Enter take back a polygonal lasso's corner and close it, and a tool's key chooses it (and the next that shares it).
// Run: npx tsc -b, then TS_NODE_TRANSPILE_ONLY=1 npx ts-node test/toolpage.ts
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
	const near = (a: number[], b: number[], d = 2) => a.every((v, i) => Math.abs(v - b[i]) <= d);
	const BLACK = [0, 0, 0, 255], WHITE = [255, 255, 255, 255], RED = [255, 0, 0, 255];

	// white, with a red square from (60, 20) to (80, 40)
	const w = 100, h = 80, s = Math.min(W / w, H / h, 16);
	const at = (x: number, y: number): [number, number] => [(W - w * s) / 2 + (x + 0.5) * s, (H - h * s) / 2 + (y + 0.5) * s];
	const picture = () => {
		const data = new Uint8ClampedArray(w * h * 4).fill(255);
		for (let y = 20; y < 40; y++)
			for (let x = 60; x < 80; x++)
				data.set(RED, (y * w + x) * 4);
		return data;
	};
	const load = async () => {
		await page.keyboard.press('Escape');
		await send({command: 'load', image: {data: picture(), width: w, height: h}});
		await pause(500);
		await page.keyboard.press('d');		// (black on white)
	};
	const drag = async (points: [number, number][], shift = false) => {
		if (shift)
			await page.keyboard.down('Shift');
		await page.mouse.move(...at(...points[0]));
		await page.mouse.down();
		for (const p of points.slice(1))
			await page.mouse.move(...at(...p), {steps: 4});
		await page.mouse.up();
		if (shift)
			await page.keyboard.up('Shift');
		await pause(200);
	};
	const click = async (x: number, y: number, shift = false) => drag([[x, y]], shift);
	// a tool chosen by its item: its group's id and its own (or its own, for one with a place of its own)
	const tool = (...ids: string[]) => items.choose(page, ids);
	// the last edit is called this, and one undo takes the picture back to how it was loaded
	const undoes = async (label: string) => {
		check(edits.at(-1) === label, `the edit is called ${label} (${edits.at(-1)})`);
		await send({command: 'undo'});
		await pause(300);
		const r = await raw();
		check(near(px(r, 10, 10), WHITE) && near(px(r, 70, 30), RED) && near(px(r, 30, 60), WHITE), `${label} undone (${px(r, 10, 10)} ${px(r, 70, 30)} ${px(r, 30, 60)})`);
	};

	await load();

	// strokes: brush, pencil, eraser along y = 60
	for (const [id, label] of [['Brush', 'Brush'], ['Pencil', 'Pencil'], ['Eraser', 'Eraser']] as const) {
		await tool('Paint', id);
		await drag([[10, 60], [50, 60]]);
		const r = await raw(), mid = px(r, 30, 60);
		check(label === 'Eraser' ? mid[3] === 0 : near(mid, BLACK), `${label} along the line (${mid})`);
		check(near(px(r, 30, 70), WHITE), `${label}: away from it as it was (${px(r, 30, 70)})`);
		await undoes(label);
	}

	// a line, a rectangle and an ellipse
	await tool('Draw', 'Line');
	await drag([[10, 10], [50, 10]]);
	let r = await raw();
	check(near(px(r, 30, 10), BLACK) && near(px(r, 30, 20), WHITE), `a line from (10, 10) to (50, 10) (${px(r, 30, 10)} ${px(r, 30, 20)})`);
	await undoes('Line');

	await tool('Draw', 'Rectangle');
	await drag([[10, 50], [40, 70]]);
	r = await raw();
	check(near(px(r, 12, 52), BLACK) && near(px(r, 38, 68), BLACK) && near(px(r, 45, 60), WHITE), `a filled rectangle (${px(r, 12, 52)} ${px(r, 38, 68)} ${px(r, 45, 60)})`);
	await undoes('Rectangle');

	await tool('Draw', 'Ellipse');
	await drag([[10, 50], [40, 70]]);
	r = await raw();
	check(near(px(r, 25, 60), BLACK) && near(px(r, 10, 50), WHITE), `a filled ellipse: black at its middle, white at its box's corner (${px(r, 25, 60)} ${px(r, 10, 50)})`);
	await undoes('Ellipse');

	// the bucket fills the red square, and nothing else
	await tool('Draw', 'Paint Bucket');
	await click(70, 30);
	r = await raw();
	check(near(px(r, 61, 21), BLACK) && near(px(r, 78, 38), BLACK) && near(px(r, 50, 30), WHITE), `the bucket fills the red square (${px(r, 61, 21)} ${px(r, 50, 30)})`);
	await undoes('Paint Bucket');

	// the eyedropper takes the red, which the brush then paints
	await tool('Colours', 'Eyedropper');
	await click(70, 30);
	await tool('Paint', 'Brush');
	await drag([[10, 60], [50, 60]]);
	r = await raw();
	check(near(px(r, 30, 60), RED), `the eyedropper's colour is painted (${px(r, 30, 60)})`);
	await undoes('Brush');
	await page.keyboard.press('d');

	// selected, then filled: inside black, outside as it was
	const filled = async (what: string, inside: [number, number][], outside: [number, number][]) => {
		await items.run(page, 'fill');
		await pause(300);
		const r = await raw();
		check(inside.every(p => near(px(r, ...p), BLACK)), `${what}: inside is filled (${inside.map(p => px(r, ...p)).join(' / ')})`);
		check(outside.every(p => !near(px(r, ...p), BLACK)), `${what}: outside is not (${outside.map(p => px(r, ...p)).join(' / ')})`);
		await undoes('Fill');
		await page.keyboard.press('Escape');
	};

	// the elliptical marquee: the ellipse in the box dragged out, its edge as much selected as the ellipse covers each pixel
	await tool('Select', 'Elliptical Marquee');
	const inked = () => page.$eval('#paint', (c: HTMLCanvasElement) => { const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i]) n++; return n; });
	await page.mouse.move(...at(10, 10));
	await page.mouse.down();
	await page.mouse.move(...at(50, 50), {steps: 4});
	const drafted = await inked();
	await page.mouse.up();
	await pause(200);
	check(drafted > 100, `while it is dragged its outline is drawn (${drafted} pixels of the overlay)`);
	await items.run(page, 'fill');
	await pause(300);
	r = await raw();
	const greys = Array.from({length: 40}, (_, i) => px(r, 10 + i, 18)[0]).filter(v => v > 10 && v < 245);
	check(near(px(r, 30, 30), BLACK) && near(px(r, 11, 30), BLACK) && near(px(r, 30, 48), BLACK) && near(px(r, 12, 12), WHITE),
		`the elliptical marquee fills the ellipse in its box, not the box's corner (${px(r, 30, 30)} ${px(r, 11, 30)} ${px(r, 12, 12)})`);
	check(greys.length >= 2, `and its edge is antialiased (${greys.length} pixels between, across y = 18: ${greys})`);
	await undoes('Fill');
	await page.keyboard.press('Escape');

	// the lasso: a triangle
	await tool('Select', 'Lasso');
	await drag([[10, 10], [50, 10], [10, 50], [10, 10]]);
	await filled('the lasso', [[15, 15], [25, 15]], [[45, 45], [70, 30]]);

	// the polygonal lasso: corners clicked, and the first again
	await tool('Select', 'Polygonal Lasso');
	for (const p of [[10, 10], [50, 10], [50, 50], [10, 50], [10, 10]] as [number, number][])
		await click(...p);
	await filled('the polygonal lasso', [[20, 20], [45, 45]], [[55, 30], [70, 30]]);

	// the magic wand on the red square; and with Shift, the white below it too
	await tool('Select', 'Magic Wand');
	await click(70, 30);
	await filled('the magic wand', [[61, 21], [78, 38]], [[50, 30], [30, 60]]);
	await click(70, 30);
	await click(30, 60, true);
	await filled('the magic wand with Shift', [[70, 30], [30, 60]], []);

	// the keys: on a marquee from (10, 10) to (40, 30)
	const marqueed = async () => {
		await page.keyboard.press('Escape');
		await tool('Select', 'Rectangular Marquee');
		await drag([[10, 10], [40, 30]]);
	};
	const key = async (k: string, ...mods: string[]) => {
		for (const m of mods) await page.keyboard.down(m);
		await page.keyboard.press(k);
		for (const m of mods.reverse()) await page.keyboard.up(m);
		await pause(300);
		return raw();
	};
	const inOut = (r: any) => `${px(r, 20, 20)} / ${px(r, 50, 50)}`;
	await marqueed();
	r = await key('Delete');
	check(px(r, 20, 20)[3] === 0 && near(px(r, 50, 50), WHITE), `Delete clears the selection (${inOut(r)})`);
	await undoes('Clear');
	r = await key('Backspace', 'Alt');
	check(near(px(r, 20, 20), BLACK) && near(px(r, 50, 50), WHITE), `Alt+Backspace fills it with the foreground (${inOut(r)})`);
	await undoes('Fill');
	await page.keyboard.press('x');
	r = await key('Backspace', 'Alt');
	check(near(px(r, 20, 20), WHITE) && near(px(r, 15, 15), WHITE), `X swaps the colours, so the foreground is white (${px(r, 20, 20)})`);
	await page.keyboard.press('d');
	r = await key('Backspace', 'Meta');
	check(near(px(r, 20, 20), WHITE), `D, and Cmd+Backspace fills with the background, white (${px(r, 20, 20)})`);
	r = await key('Backspace', 'Alt');
	check(near(px(r, 20, 20), BLACK), `and the foreground is black again (${px(r, 20, 20)})`);
	// (from the picture as it was loaded, and the marquee again)
	await load();
	await marqueed();
	// (what works on a selection is in the Select strip only while there is one)
	const onSelection = async () => (await items.captions(page, ['Select'])).filter(c => /^Modify the selection|^Deselect/.test(c)).length;
	check(await onSelection() === 2, `with a selection, Select has Deselect and Modify (${await onSelection()})`);
	const modify = await items.captions(page, ['Select', 'Modify']);
	check(['Grow', 'Shrink', 'Border', 'Smooth', 'Feather'].every(m => modify.some(c => c.startsWith(`${m} Selection`))), `and Modify has the five modifiers (${modify.length})`);
	r = await key('i', 'Shift', 'Meta');
	r = await key('Backspace', 'Alt');
	check(near(px(r, 50, 50), BLACK) && near(px(r, 20, 20), WHITE), `Shift+Cmd+I inverts the selection (${inOut(r)})`);
	await undoes('Fill');
	r = await key('Escape');
	r = await key('Backspace', 'Alt');
	check(near(px(r, 50, 50), BLACK) && near(px(r, 20, 20), BLACK), `Escape deselects, so a fill is of all of it (${inOut(r)})`);
	check(await onSelection() === 0, `without one, Select has neither Deselect nor Modify (${await onSelection()})`);
	await send({command: 'undo'});
	await pause(300);

	// [ and ] make the brush smaller and bigger: a stroke's width, across y = 60
	const width = async () => {
		await tool('Paint', 'Brush');
		await drag([[10, 60], [50, 60]]);
		const r = await raw();
		let n = 0;
		for (let y = 40; y < 80; y++)
			if (px(r, 30, y)[0] < 128)
				n++;
		await send({command: 'undo'});
		await pause(300);
		return n;
	};
	const was = await width();
	await page.keyboard.press(']');
	await page.keyboard.press(']');
	const bigger = await width();
	await page.keyboard.press('[');
	await page.keyboard.press('[');
	await page.keyboard.press('[');
	const smaller = await width();
	check(bigger > was && smaller < was, `] makes the brush bigger and [ smaller (${smaller}, ${was}, ${bigger} pixels across)`);

	// the polygonal lasso: Backspace takes the last corner back, Enter closes it
	await tool('Select', 'Polygonal Lasso');
	for (const p of [[10, 10], [50, 10], [70, 70], [50, 50]] as [number, number][])
		await click(...p);
	await page.keyboard.press('Backspace');		// (not (50, 50), but (70, 70) is taken back too after another)
	await page.keyboard.press('Backspace');
	await click(10, 50);
	await page.keyboard.press('Enter');
	await pause(200);
	await filled('the polygonal lasso closed by Enter, two corners taken back', [[20, 20], [12, 45]], [[60, 60], [45, 45]]);

	// a tool's key chooses it, and pressed again goes on to the next tool that shares it
	const chosen = async (key: string, path: string[]) => {
		await page.keyboard.press(key);
		check(await items.active(page, path), `${key} chooses ${path.join('/')}`);
	};
	await chosen('b', ['Paint', 'Brush']);
	await chosen('l', ['Select', 'Lasso']);
	await chosen('l', ['Select', 'Polygonal Lasso']);
	await chosen('l', ['Select', 'Lasso']);
	await chosen('u', ['Draw', 'Line']);
	await chosen('u', ['Draw', 'Rectangle']);
	await chosen('i', ['Colours', 'Eyedropper']);
	await chosen('h', ['View', 'Hand']);

	await view.close();
	console.log(bad ? `${bad} failed` : 'tools ok');
	process.exit(bad ? 1 : 0);
})();
