const {openPage, pause} = require('./pagehost');
const {menu, strips} = require('./cascadehost');		// (for what is not the mode's: the transforms, and the tools' place in the menu)
import * as items from './menuitems';

// Text layers in the bitmap viewer's page, in headless Chrome (npx tsc -b first, then npx ts-node test/textlayer.ts): a new text layer
// from the layer menu has its text box out to be typed into; what is typed is the layer's text, as an edit that undoes; the text carried
// by the transform tool stays text, set again where it was carried; and rasterized, it is pixels with no text.

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

const W = 700, H = 500, at = 350, bt = 400;		// (the menu is brought up below the text)

(async () => {
	const problems: string[] = [], edits: string[] = [], waiting = new Map<number, (r: any) => void>();
	let ready!: () => void, listHere!: (r: unknown) => void, listAll!: (r: unknown) => void;
	const readyP = new Promise<void>(r => ready = r);
	const view = await openPage({
		script: 'bitmap/bitmap.js', width: W, height: H, bitmap: true,
		problems: (m: string) => m.includes('HALF_FLOAT') || m.includes('willReadFrequently') || problems.push(m),
		host: (m: any, reply: (r: unknown) => void) => {
			if ('resultId' in m)
				waiting.get(m.resultId)?.(m.result);
			else if (m.command === 'ready')
				ready();
			else if (m.command === 'installedFonts')
				m.local ? listHere = reply : listAll = reply;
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
	// the dark pixels of a layer: how many, and the middle of them across
	const ink = (l: any) => {
		const d = new Uint8Array(l.data);
		let n = 0, sx = 0;
		for (let i = 0; i < l.width * l.height; i++) {
			if (d[i * 4 + 3] > 128 && d[i * 4] < 128) {
				n++;
				sx += l.left + i % l.width;
			}
		}
		return {n, x: n ? sx / n : NaN};
	};
	const editor = () => page.$eval('.textedit-host', (e: HTMLElement) => ({
		shown: e.style.display !== 'none',
		focused: document.activeElement?.classList.contains('textedit-input') ?? false,
		text: (e.querySelector('.textedit-input') as HTMLTextAreaElement).value,
	}));

	const W0 = 200, H0 = 120;
	const white = new Uint8ClampedArray(W0 * H0 * 4).fill(255);
	await send({command: 'load', image: {data: white, width: W0, height: H0,
		layers: [{name: 'back', left: 0, top: 0, width: W0, height: H0, opacity: 1, visible: true, blend: 'norm', data: white}]}});
	await pause(700);

	// a new text layer, from the layer chooser's strip
	await items.choose(page, ['Layer', 'New text layer']);
	await pause(400);
	let r = await raw(), e = await editor();
	const made = r.layers?.[1];
	check(r.layers?.length === 2 && made?.name === 'Text 1' && !!made?.blocks?.TySh, `a text layer is made (${r.layers?.map((l: any) => l.name)})`);
	check(edits.at(-1) === 'New Layer', `as an edit (${edits.at(-1)})`);
	check(e.shown && e.focused && e.text === 'Text', `its text box is out, to be typed into (${JSON.stringify(e)})`);
	const first = ink(made);
	check(first.n > 0, `and the text is drawn (${first.n} pixels)`);

	// what is typed is the layer's text
	await page.keyboard.press('End');
	await page.keyboard.type(' typed in');
	await pause(300);
	r = await raw();
	const typed = ink(r.layers[1]);
	check(typed.n > first.n * 2, `what is typed is drawn (${first.n} -> ${typed.n} pixels)`);
	check(edits.at(-1) === 'Edit Text', `as an edit (${edits.slice(-3)})`);

	// and undoes, as one edit: the text box has the text again
	await page.keyboard.press('Escape');		// (the keys were the text box's)
	await send({command: 'undo'});
	await pause(300);
	r = await raw();
	e = await editor();
	check(ink(r.layers[1]).n === first.n && e.text === 'Text', `typing undoes as one edit (${ink(r.layers[1]).n} pixels, "${e.text}")`);

	// while it is the current layer, the text's settings are in the menu in place of the tools
	const top = (await strips(page, at, bt, []))[0];
	await page.keyboard.press('Escape');
	check(top.includes('text-colour') && !top.includes('paint'), `the menu has the text's settings, not the tools (${top})`);

	// bold, italic, underline and strikethrough together, in one strip whose item says which the text is; one of them is an edit, which undoes
	const styles = await items.captions(page, ['Style']);
	check(styles.join() === 'Bold: off,Italic: off,Underline: off,Strikethrough: off' && (await items.captions(page, [])).includes('Style: plain'), `the text's style is one item, with its strip (${styles})`);
	await items.choose(page, ['Style', 'Underline']);
	await pause(300);
	r = await raw();
	check(ink(r.layers[1]).n > first.n * 1.1 && (await items.captions(page, [])).includes('Style: underline') && edits.at(-1) === 'Text Underline', `underlined, it says so and the line is drawn (${first.n} -> ${ink(r.layers[1]).n} pixels, ${edits.at(-1)})`);
	await send({command: 'undo'});
	await pause(300);
	r = await raw();
	check(ink(r.layers[1]).n === first.n && (await items.captions(page, [])).includes('Style: plain'), 'which undoes');

	// the font chosen from a list, which can look for the font most like the text's pixels in place of a button of its own
	check(!(await items.captions(page, [])).some(c => /matching font/i.test(c)), 'there is no menu item to find a matching font');
	await items.choose(page, ['Font']);
	await pause(200);
	const picker = await page.evaluate(`({open: !!document.querySelector('.textedit-picker'), match: document.querySelector('.textedit-match')?.textContent})`);
	check(picker.open && picker.match === 'Find a matching font', `the font list has it (${JSON.stringify(picker)})`);

	// the fonts come after the list is out: it fills with those that are here, not waiting for the network's, then all, at the text's own
	const listed = () => page.evaluate(`(() => { const list = document.querySelector('.textedit-picker').lastElementChild, box = list.getBoundingClientRect(); return {
		rows: list.children.length,
		note: document.querySelector('.textedit-picker input').placeholder,
		seen: [...list.children].filter(r => { const b = r.getBoundingClientRect(); return b.top >= box.top - 1 && b.bottom <= box.bottom + 1; }).map(r => r.firstElementChild.textContent),
	}; })()`);
	const before = await listed();
	check(before.rows === 1 && /listing/i.test(before.note), `before the fonts are known it says so (${JSON.stringify(before)})`);
	const fonts = (families: string[]) => families.map(family => ({family, style: 'Regular', postscript: family === 'Arial' ? 'ArialMT' : family.replace(/ /g, '')}));
	await listHere(fonts(['Arial', 'Verdana']));
	await pause(200);
	const here = await listed();
	check(here.rows === 2 && /listing more/i.test(here.note), `those that are here are listed without the network's (${JSON.stringify(here)})`);
	await listAll(fonts([...Array.from({length: 200}, (_, i) => `AAA ${i}`), 'Arial', 'Verdana']));
	await pause(300);
	const after = await listed();
	check(after.rows === 202 && after.seen.includes('Arial') && !/listing/i.test(after.note), `and all of them when they are known, at the text's own (${after.rows} rows, ${after.note}, ${after.seen.slice(-2)})`);

	await page.evaluate(`document.querySelector('.textedit-match').dispatchEvent(new PointerEvent('pointerdown', {bubbles: true}))`);
	await pause(300);
	const looking = await page.evaluate(`({lists: document.querySelectorAll('.textedit-picker').length, match: !!document.querySelector('.textedit-match'), note: document.querySelector('.textedit-picker input')?.placeholder})`);
	check(looking.lists === 1 && !looking.match && /match|look/i.test(looking.note ?? ''), `which looks for the match in the same place (${JSON.stringify(looking)})`);
	await page.keyboard.press('Escape');
	await pause(200);
	check(!await page.evaluate(`!!document.querySelector('.textedit-picker')`), 'and Escape puts it away');

	// carried by the transform tool, it is still text, set again where it was carried
	const box = await page.$eval('.textedit-frame', (f: Element) => { const b = f.getBoundingClientRect(); return {x: b.x + b.width / 2, y: b.y + b.height / 2}; });
	await menu(page, at, bt, ['transform', 'transform-image']);
	await page.mouse.move(box.x, box.y);
	await page.mouse.down();
	for (let i = 1; i <= 5; i++) {
		await page.mouse.move(box.x + i * 14, box.y);
		await pause(20);
	}
	await page.mouse.up();
	await page.keyboard.press('Enter');
	await pause(400);
	r = await raw();
	const moved = ink(r.layers[1]), box2 = await page.$eval('.textedit-frame', (f: Element) => f.getBoundingClientRect().x + f.getBoundingClientRect().width / 2);
	check(!!r.layers[1].blocks?.TySh, 'carried, it is still text');
	check(moved.x - first.x > 5 && Math.abs(moved.n - first.n) < first.n * 0.1, `drawn again where it was carried (${first.x.toFixed(1)} -> ${moved.x.toFixed(1)}, ${first.n} -> ${moved.n} pixels)`);
	check(box2 - box.x > 40, `and its text box went with it (${box.x.toFixed(0)} -> ${box2.toFixed(0)})`);

	// its own transform offers a distort and a perspective (which it can carry), not a warp (which needs pixels)
	const modes = await strips(page, 100, 450, ['transform', 'transform-image']);
	await page.keyboard.press('Escape');
	check(modes[2].join() === 'free,skew,distort,perspective', `its own transform offers distort and perspective, not warp (${modes[2]})`);

	// rasterized from the layer's menu: no text, and no text box
	await items.choose(page, ['Layer', 'Text 1', 'Rasterize text']);
	await pause(400);
	r = await raw();
	e = await editor();
	check(!r.layers[1].blocks?.TySh && ink(r.layers[1]).n === moved.n, `rasterized, it is its pixels and no text (${edits.at(-1)})`);
	check(!e.shown, 'and the text box goes');
	await send({command: 'undo'});
	await pause(300);
	r = await raw();
	e = await editor();
	check(!!r.layers[1].blocks?.TySh && e.shown, 'undone, it is text again, with its box');

	check(problems.length === 0, `no page problems (${problems})`);
	await view.close();
	console.log(bad ? `${bad} failed` : 'all passed');
	process.exit(bad ? 1 : 0);
})();
