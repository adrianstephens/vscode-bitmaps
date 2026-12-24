// The menu's items used from a page test without the pointer, so that a test is of what an item does and not of where the menu puts it.
// The page's own modules (as it has loaded them) give the current mode, whose menu's items (merged by id, as the page merges them) are found by their
// captions (what the user reads: an item is its caption, or a caption that begins with it and goes on with a value or a hint, or at least with a new word -- "Brush" is "Brush (B)", "Size" is "Size 10 (scroll or drag)", and a layer is its name), a strip at a time, and are chosen, turned or hovered as the menu would. The menu's own operations can also be run
// directly (see run), and what is not the mode's (the editors' items) is the pointer's (cascadehost.js).

type Page = {evaluate: (fn: string) => Promise<any>};
/** A step of a path: an item's caption, or its place in the strip (for several of the same caption). */
type Step = string | number;

// In the page (as text, so that it is not compiled for node): the item at the end of the ids, from the mode's menu and View item, and
// what is done with it
const inPage = `async (ids, what, arg) => {
	const {mode} = await import('/out/webview/bitmap/modes.js');
	const {mergeItems} = await import('/out/webview/common/cascade.js');
	let items = mergeItems(mode.menu()), item;		// (as the page's menu has them: items of the same id, as View, are one)
	const chain = [], at = [];
	for (const id of ids) {
		if (typeof id === 'number') {
			// (an item by its place in the strip, for those that have the same caption)
			item = items[id];
			at.push(id);
			if (!item)
				throw new Error('no item ' + id + ' in the menu, among ' + items.map(i => i.caption?.()).join(' | '));
			chain.push(item);
			items = item.children?.() ?? [];
			continue;
		}
		// (the caption itself, or the key then a value or a hint: "Layer" is "Layer: square (scroll)", not "Layer style: on"; then the key as whole words, then anywhere in it)
		const rest = i => { const c = i.caption?.() ?? ''; return c.startsWith(id) ? c.slice(id.length) : undefined; };
		item = items.find(i => rest(i) === '')
			?? items.find(i => /^(:| \\(| [\\d#+-])/.test(rest(i) ?? '!'))
			?? items.find(i => rest(i) !== undefined && !/^[\\p{L}\\p{N}]/u.test(rest(i)))
			?? items.find(i => i.caption?.().includes(id));		// (or what it says somewhere in it, where the start changes with the settings)
		if (!item)
			throw new Error('no ' + id + ' in the menu, among ' + items.map(i => i.caption?.()).join(' | '));
		at.push(items.indexOf(item));
		chain.push(item);
		items = item.children?.() ?? [];
	}
	// what the item above the one at i does when chosen, as the menu has it
	const up = i => () => i > 0 && chain[i - 1].select ? chain[i - 1].select(up(i - 1)) : true;
	switch (what) {
		case 'indexes':	return at;
		case 'captions':	return items.map(i => i.caption());
		case 'faces':	return items.map(i => i.face());
		case 'active':	return !!item.active?.();
		case 'hover':	return item.hover?.(arg);
		case 'wheel':	{
			// (or the nearest item above that takes it, as the menu passes it back)
			let i = chain.length - 1;
			while (i > 0 && !chain[i].wheel)
				--i;
			if (!chain[i].wheel)
				throw new Error(ids.join('/') + ' takes no wheel');
			return chain[i].wheel(arg);
		}
		case 'select':
			if (!item.select && item.click)		// (a click on the icon itself, as the font's, which brings up a list)
				return item.click();
			if (!item.select)
				throw new Error(ids.join('/') + ' cannot be chosen');
			return item.select(up(chain.length - 1));
	}
}`;

const call = (page: Page, ids: Step[], what: string, arg?: unknown) =>
	page.evaluate(`(${inPage})(${JSON.stringify(ids)}, ${JSON.stringify(what)}, ${JSON.stringify(arg ?? null)})` as any);

/** The item chosen, as a click on it would. */
export const choose	= (page: Page, ids: Step[]) => call(page, ids, 'select');
/** The captions of the items in the strip that comes out of the item (of the menu itself, with none). */
export const captions	= (page: Page, path: Step[] = []): Promise<string[]> => call(page, path, 'captions');
/** Their faces, as HTML. */
export const faces	= (page: Page, path: Step[] = []): Promise<string[]> => call(page, path, 'faces');
/** Whether the item is marked, as the one that is current. */
export const active	= (page: Page, path: Step[]): Promise<boolean> => call(page, path, 'active');
/** The pointer come to rest on the item, or gone from it. */
export const hover	= (page: Page, path: Step[], on: boolean) => call(page, path, 'hover', on);
/** The wheel turned over the item, by steps (up is positive). */
export const turn	= (page: Page, path: Step[], steps: number) => call(page, path, 'wheel', steps);
/** An operation of the tools or transforms, as the extension's commands run it: with the parameters it takes, which the host has to give
 * (the menu's settings are not used). */
export const run	= (page: Page, op: string, params?: Record<string, unknown>) =>
	page.evaluate(`(async () => (await import('/out/webview/bitmap/modes.js')).mode.run(${JSON.stringify(op)}, ${JSON.stringify(params ?? null)} ?? undefined))()` as any);

const pause = (ms: number) => new Promise(r => setTimeout(r, ms));

/** The item chosen with the pointer, for a test of the menu itself: the right button where given, then each item hovered (which brings out its strip)
 * by where the item comes in its strip, found from its caption as `choose` finds it, and the last clicked. */
export async function menu(page: Page & any, x: number, y: number, path: Step[]) {
	const places: number[] = await call(page, path, 'indexes');
	await page.mouse.click(x, y, {button: 'right'});
	for (const [depth, place] of places.entries()) {
		await pause(250);
		// (the icons grow about the pointer as it comes, which can leave it short of the one it was after: it is moved on until that is the one open)
		for (let tries = 0; tries < 4; tries++) {
			const c = await page.evaluate(`(() => {
				const e = [...document.querySelectorAll('.cascade:not(.hidden) .cascade-strip.shown')][${depth}]?.children[${place}];
				if (!e)
					throw new Error('no item ${place} in the strip ${depth}');
				const r = e.getBoundingClientRect();
				return {x: r.x + r.width / 2, y: r.y + r.height / 2, open: e.classList.contains('open')};
			})()`);
			if (c.open)
				break;
			await page.mouse.move(c.x, c.y);
			await pause(100);
		}
		if (depth === places.length - 1) {
			await page.mouse.down();
			await page.mouse.up();
		}
	}
	await pause(150);
}
