const {openPage, pause} = require('./pagehost');
const {menu, strips} = require('./cascadehost');
import { choose } from './menuitems';
import { lines, GUIDE } from './guideink';

// Guides in the bitmap viewer (the grid and guides section of webview/bitmap/modes.ts, over common/guides.ts), in headless Chrome (npx tsc -b first, then TS_NODE_TRANSPILE_ONLY=1 npx ts-node
// test/guidespage.ts): with the grid on, a right click on its strips brings up the guides' menu (a guide there, dividing the picture, the
// one whose mark it is on); guides are dragged out of a strip, moved with the hand tool, and dragged back onto their strip to go; each is
// an edit that undoes; the marquee and a layer's transform snap to them; the picture's raw form (what a PSD is saved from) has them;
// and the strips are still the guides' with a text layer's editor open.

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

const W = 700, H = 500;

(async () => {
	const problems: string[] = [], edits: string[] = [], waiting = new Map<number, (r: any) => void>();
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
	const guides = async () => ((await raw()).guides ?? []).map((g: any) => `${g.horizontal ? 'y' : 'x'}${g.at}`).sort().join(' ');
	const cursorAt = async (x: number, y: number) => { await page.mouse.move(x, y); await pause(100); return page.$eval('#viewport', (e: HTMLElement) => e.style.cursor); };
	const drag = async (from: {x: number, y: number}, to: {x: number, y: number}) => {
		await page.mouse.move(from.x, from.y);
		await page.mouse.down();
		await page.mouse.move(to.x, to.y, {steps: 8});
		await page.mouse.up();
		await pause(200);
	};
	const lastEdit = () => edits[edits.length - 1];
	const filled = (w: number, h: number, c: number[]) => { const d = new Uint8ClampedArray(w * h * 4); for (let i = 0; i < w * h; i++) d.set(c, i * 4); return d; };
	const lay = (name: string, left: number, top: number, w: number, h: number, c: number[]) => ({name, left, top, width: w, height: h, opacity: 1, visible: true, blend: 'norm', data: filled(w, h, c)});

	// 100 x 80 with a small layer, fitted: 6.25 window pixels to one, the height filling the window; and a guide from the file
	await send({command: 'load', image: {data: filled(100, 80, [255, 255, 255, 255]), width: 100, height: 80,
		layers: [lay('back', 0, 0, 100, 80, [255, 255, 255, 255]), lay('small', 10, 8, 20, 16, [255, 0, 0, 255])],
		guides: [{at: 70, horizontal: false}]}});
	await pause(700);
	const S = 6.25, at = (x: number, y: number) => ({x: (W - 100 * S) / 2 + x * S, y: y * S});
	check(await guides() === 'x70', `the file's guide is there (${await guides()})`);

	// the grid on: its strips are at the picture's top and left edges
	await choose(page, ['View', 'Grid']);
	await pause(200);
	const top = (x: number) => ({x: at(x, 0).x, y: 7});				// (the top strip, against the window's top as the picture is)
	const left = (y: number) => ({x: at(0, 0).x - 6, y: at(0, y).y});
	// (the new guide cursor: the line it makes with a plus, falling back to the arrows across it)
	const newCursor = (c: string, fallback: string) => c.includes('data:image/svg') && c.endsWith(fallback);
	check(newCursor(await cursorAt(top(40).x, top(40).y), 'col-resize'), 'over the top strip, the cursor is for making a vertical guide');
	check(newCursor(await cursorAt(left(40).x, left(40).y), 'row-resize'), 'over the left strip, for a horizontal one');

	// a right click on the top strip: the guides' menu, with no guide's own item where there is no mark
	let ids = (await strips(page, top(40).x, top(40).y, []))[0] ?? [];
	await page.keyboard.press('Escape');
	await pause(150);
	check(['guide-here', 'guide-divide'].every(id => ids.includes(id)) && !ids.includes('guide'), `the strip's menu (${ids.join(' ')})`);

	// a guide where it was clicked: a vertical one, at the x along the top strip
	await menu(page, top(40).x, top(40).y, ['guide-here']);
	check(await guides() === 'x40 x70' && lastEdit() === 'New Guide', `a guide at x 40 (${await guides()}; ${lastEdit()})`);

	// dragged out of the left strip: a horizontal guide, to whole pixels
	await drag(left(50), at(50, 30.3));
	check(await guides() === 'x40 x70 y30' && lastEdit() === 'New Guide', `a guide dragged out of the left strip, at y 30 (${await guides()}; ${lastEdit()})`);

	// dragged out of a strip and back onto it: nothing
	const n = edits.length;
	await drag(left(60), left(62));
	check(await guides() === 'x40 x70 y30' && edits.length === n, `one dragged back onto its strip is not made (${await guides()})`);

	// moved with the hand tool (which is chosen), by the guide itself
	check(await cursorAt(at(40, 60).x, at(40, 60).y) === 'col-resize', 'over a vertical guide, with the hand tool, its cursor');
	await drag(at(40, 60), at(55, 60));
	check(await guides() === 'x55 x70 y30' && lastEdit() === 'Move Guide', `moved to x 55 (${await guides()}; ${lastEdit()})`);

	// undone and redone
	await send({command: 'undo'});
	await pause(100);
	check(await guides() === 'x40 x70 y30', `the move undone (${await guides()})`);
	await send({command: 'redo'});
	await pause(100);
	check(await guides() === 'x55 x70 y30', `and redone (${await guides()})`);

	// a right click on a guide's mark has that guide's item first; its strip deletes it
	ids = (await strips(page, top(70).x, top(70).y, []))[0] ?? [];
	await page.keyboard.press('Escape');
	await pause(150);
	check(ids[0] === 'guide', `on a mark, the guide's own item comes first (${ids.join(' ')})`);
	check(await cursorAt(top(70).x, top(70).y) === 'col-resize', 'and on a mark, the cursor is for moving that guide');
	await menu(page, top(70).x, top(70).y, ['guide', 'guide-delete']);
	check(await guides() === 'x55 y30' && lastEdit() === 'Delete Guide', `deleted from its item (${await guides()}; ${lastEdit()})`);

	// dividing the picture's height into four, from the left strip
	await menu(page, left(10).x, left(10).y, ['guide-divide', 'divide-4']);
	check(await guides() === 'x55 y20 y30 y40 y60', `guides dividing the height in four (${await guides()})`);

	// a horizontal guide dragged back up onto the top strip goes
	await drag(at(80, 60), top(80));
	check(await guides() === 'x55 y20 y30 y40' && lastEdit() === 'Delete Guide', `dragged onto the top strip, deleted (${await guides()}; ${lastEdit()})`);

	// the guides are drawn: a vertical line right down the view at x 55
	// (found along rows that horizontal guides are not on)
	const shown = [...await lines(page, '#guides', {y: H / 2 - 77}, GUIDE), ...await lines(page, '#guides', {y: H / 2 + 111}, GUIDE)];
	check(shown.some(x => Math.abs(x - at(55, 0).x) < 1), `the guide is drawn (${shown.join(' ')})`);

	// the marquee snaps to them: a drag from near (55, 20) to (70, near 30) selects from (55, 20) to (70, 30) (the snap reaches 6
	// window pixels, under a pixel of the picture at this zoom)
	await page.keyboard.press('m');
	await pause(100);
	await drag(at(54.4, 20.6), at(70, 30.5));
	const sel = await page.evaluate(`import('/out/webview/bitmap/modes.js').then(({mode}) => { const b = mode.selection()?.bounds(); return b && [b.min.x, b.min.y, b.max.x, b.max.y]; })` as any);
	check(JSON.stringify(sel) === '[55,20,70,30]', `the marquee snapped to the guides (${JSON.stringify(sel)})`);
	await page.keyboard.press('Escape');		// (deselect)
	await pause(100);

	// with the marquee, a guide on the picture is not taken without Cmd/Ctrl
	check(await cursorAt(at(55, 70).x, at(55, 70).y) !== 'col-resize', 'with another tool, a guide is not taken hold of');

	// a layer moved by its transform snaps: its left edge (from 10) goes to the guide at 55, from a drag that would leave it at 54.4
	await menu(page, 600, 450, ['transform', 'transform-image']);
	await pause(200);
	await drag(at(15, 15), at(59.4, 15));
	await page.keyboard.press('Enter');
	await pause(300);
	const small = (await raw()).layers?.[1];
	check(small?.left === 55, `the moved layer's edge snapped to the guide (left ${small?.left})`);

	// the snapping turned off (the toggle leaves the menu open): none
	await choose(page, ['View', 'Show guides', 'Snap to guides']);
	await page.keyboard.press('m');
	await pause(100);
	await drag(at(54.4, 20.6), at(70, 30.5));
	const sel2 = await page.evaluate(`import('/out/webview/bitmap/modes.js').then(({mode}) => { const b = mode.selection()?.bounds(); return b && [b.min.x, b.min.y, b.max.x, b.max.y]; })` as any);
	check(JSON.stringify(sel2) === '[54,20,70,31]', `with snapping off, the marquee does not snap (${JSON.stringify(sel2)})`);

	// a click on the top strip makes a vertical guide where it is
	const was2 = await guides();
	await page.mouse.click(top(33).x, top(33).y);
	await pause(200);
	check((await guides()).split(' ').includes('x33') && !was2.split(' ').includes('x33') && lastEdit() === 'New Guide', `a click on the top strip makes a guide at x 33 (${await guides()}; ${lastEdit()})`);

	// a new text layer, with its editor over the picture: the strips are still the guides' (their menu, and a guide dragged out)
	await choose(page, ['Layer', 'New text layer']);
	await pause(500);
	check(await page.$eval('.textedit-host', (e: HTMLElement) => e.style.display !== 'none'), 'the text editor is open');
	ids = (await strips(page, top(20).x, top(20).y, []))[0] ?? [];
	await page.keyboard.press('Escape');
	await pause(150);
	check(ids.includes('guide-here') && ids.includes('guide-divide'), `with the text editor, the strip's menu is the guides' (${ids.join(' ')})`);
	await menu(page, top(20).x, top(20).y, ['guide-here']);
	check((await guides()).includes('x20') && lastEdit() === 'New Guide', `and its guide here is made (${await guides()}; ${lastEdit()})`);
	await drag(top(85), at(85, 70));
	check((await guides()).includes('x85') && lastEdit() === 'New Guide', `a guide dragged out over the text editor (${await guides()}; ${lastEdit()})`);

	// with the text editor open the tools take no presses, so a guide on the picture is taken hold of without a key (whatever the tool)
	await drag(at(85, 70), at(90, 70));
	check((await guides()).includes('x90') && !(await guides()).includes('x85') && lastEdit() === 'Move Guide', `a guide moved on the picture, with the text editor open (${await guides()}; ${lastEdit()})`);

	// the view zoomed in on the text until its box is under the top strip (which keeps to the window's top): a guide is dragged out of the
	// strip over the box, which keeps its text, its selection and its focus as they were
	const box = () => page.$eval('.textedit-input', (e: HTMLElement) => { const r = e.getBoundingClientRect(); return {x: r.x, y: r.y, w: r.width, h: r.height}; });
	for (let i = 0; i < 40 && (await box()).y > 0; i++) {
		const b = await box();
		await page.mouse.move(Math.min(W - 20, Math.max(20, b.x + b.w / 2)), Math.min(H - 20, Math.max(20, b.y + b.h / 2)));
		await page.mouse.wheel({deltaY: -200});
		await pause(30);
	}
	const b = await box();
	check(b.y < 0 && b.y + b.h > 20, `the text's box is under the top strip (${Math.round(b.y)} to ${Math.round(b.y + b.h)})`);
	const field = () => page.$eval('.textedit-input', (e: HTMLTextAreaElement) => ({value: e.value, start: e.selectionStart, end: e.selectionEnd, focused: document.activeElement === e}));
	const was = await field(), under = {x: Math.min(W - 20, Math.max(b.x + 20, b.x + b.w / 2)), y: 7};
	check(await page.evaluate(({x, y}: {x: number, y: number}) => (document.elementFromPoint(x, y) as HTMLElement)?.className, under) === 'textedit-input', 'where it is pressed, the text box is what is under the pointer');
	const before = await guides();
	await drag(under, {x: under.x, y: H - 60});
	const now = await field();
	check(await guides() !== before && lastEdit() === 'New Guide', `a guide dragged out of the strip over the text box (${await guides()}; ${lastEdit()})`);
	check(now.value === was.value && now.start === was.start && now.end === was.end && now.focused === was.focused, `and the box is as it was (${JSON.stringify(was)} then ${JSON.stringify(now)})`);

	// a click in the box below the strip is the box's: it has the focus, and the view does not move
	const at0 = await box();
	await page.mouse.click(under.x, 60);
	await pause(150);
	check((await field()).focused && (await box()).x === at0.x && (await box()).y === at0.y, 'a click in the text box focuses it, and does not move the view');

	check(!problems.length, `no page errors${problems.length ? ': ' + problems.join(' | ') : ''}`);
	await view.close?.();
	console.log(bad ? `${bad} failed` : 'all ok');
	process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
