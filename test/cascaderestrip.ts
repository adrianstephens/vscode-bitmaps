// The icon menu (cascade.ts) making its open strips again when what they should hold has changed, in headless Chrome with the real mouse:
// an icon chosen that adds a sibling (as Select All brings the selection's modifiers) shows it in the strip it is in, and taking it away
// again takes it out; an effect switched on shows its settings and switched off loses them; something changed from outside the menu
// (as a selection arriving later) shows on a refresh. A strip that changes keeps the buttons of the icons it still has (only those added or
// taken away come and go), and what was open in it stays open.
// Run: npx tsc -b, then npx ts-node -T test/cascaderestrip.ts
const {openPage, pause} = require('./pagehost');
const {strips, aim} = require('./cascadehost');
let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

(async () => {
	const view = await openPage({modules: {c: 'common/cascade.js'}}), {page} = view;

	await page.evaluate(() => {
		const w = window as any, {Cascade, svgFace} = w.c;
		const stage = document.createElement('div');
		Object.assign(stage.style, {position: 'absolute', left: '0', top: '0', width: '600px', height: '500px'});
		document.body.append(stage);
		stage.addEventListener('contextmenu', e => { e.preventDefault(); w.menu.open(e.clientX, e.clientY); });

		const face = () => svgFace('<rect x="2" y="2" width="12" height="12"/>');
		const item = (id: string, more = {}) => ({id, face, caption: () => id, ...more});
		w.state = {extra: false, fx: false};
		w.menu = new Cascade(stage, () => [
			item('p', {children: () => [
				item('toggle', {select: () => { w.state.extra = !w.state.extra; return true; }}),
				...(w.state.extra ? [item('extra')] : []),
				item('fx', {select: () => { w.state.fx = !w.state.fx; return true; }, children: () => w.state.fx ? [item('s1'), item('s2')] : []}),
			]}),
		]);
	});
	const shown = () => page.$$eval('.cascade:not(.hidden) .cascade-strip.shown', (ss: Element[]) => ss.map(s => [...s.querySelectorAll(':scope > .cascade-button:not(.leaving)')].map(b => (b as HTMLElement).dataset.id ?? '').join(',')));
	// the buttons marked, to tell whether they are the same ones afterwards
	const mark = () => page.$$eval('.cascade:not(.hidden) .cascade-button', (bs: Element[]) => bs.forEach(b => (b as any).marked = true));
	const marked = (id: string) => page.$eval(`.cascade:not(.hidden) .cascade-strip.shown [data-id="${id}"]`, (e: Element) => !!(e as any).marked);
	const isOpen = (id: string) => page.$eval(`.cascade:not(.hidden) .cascade-strip.shown [data-id="${id}"]`, (e: Element) => e.classList.contains('open'));
	const click = async (id: string) => {
		await aim(page, id);
		await page.mouse.down();
		await page.mouse.up();
		await pause(150);
	};

	let s = await strips(page, 60, 40, ['p']);
	check(s.join('|') === 'p|toggle,fx', `at first the strip has no extra (${s.join('|')})`);

	await mark();
	await click('toggle');
	s = await shown();
	check(s.join('|') === 'p|toggle,extra,fx', `choosing toggle shows the extra beside it (${s.join('|')})`);
	check(await isOpen('toggle'), 'and toggle is still the one open');
	check(await marked('toggle') && await marked('fx') && await marked('p'), 'the icons still there keep their buttons');
	check(!await marked('extra'), 'and the extra is a new one');
	const scale = await page.$eval('.cascade:not(.hidden) .cascade-strip.shown [data-id="toggle"]', (e: Element) => (e as HTMLElement).style.scale);
	check(Number(scale) > 1, `and toggle, under the pointer, is still magnified without the pointer moving (scale ${scale || 'none'})`);

	await click('toggle');
	s = await shown();
	check(s.join('|') === 'p|toggle,fx', `choosing it again takes the extra away (${s.join('|')})`);

	await click('fx');
	s = await shown();
	check(s.join('|') === 'p|toggle,fx|s1,s2', `switching fx on shows its settings (${s.join('|')})`);

	// changed from outside the menu while fx is open: the strip is made again, and fx opened again with its settings
	await page.evaluate(() => { const w = window as any; w.state.extra = true; w.menu.refresh(); });
	s = await shown();
	check(s.join('|') === 'p|toggle,extra,fx|s1,s2', `a change from outside shows on a refresh, fx still open with its settings (${s.join('|')})`);
	check(await isOpen('fx'), 'fx is open in the strip made again');

	// the open icon itself taken away from outside: it goes, and so does its strip
	await mark();
	await page.evaluate(() => { const w = window as any; w.state.extra = false; w.menu.refresh(); });
	s = await shown();
	check(s.join('|') === 'p|toggle,fx|s1,s2', `the extra taken away while fx is open leaves fx and its settings (${s.join('|')})`);
	check(await marked('s1') && await marked('fx'), 'their buttons kept');
	await pause(200);
	const left = await page.$$eval('.cascade-button.leaving', (bs: Element[]) => bs.length);
	check(left === 0, `the button taken away is gone once it has shrunk (${left} left)`);
	await page.evaluate(() => { const w = window as any; w.state.extra = true; w.menu.refresh(); });
	await aim(page, 'extra');
	await page.evaluate(() => { const w = window as any; w.state.extra = false; w.menu.refresh(); });
	s = await shown();
	check(s.join('|') === 'p|toggle,fx', `the open icon taken away goes, with nothing open after it (${s.join('|')})`);
	await aim(page, 'fx');

	await click('fx');
	s = await shown();
	check(s.join('|') === 'p|toggle,fx', `switching fx off takes its settings away (${s.join('|')})`);

	await view.close();
	console.log(bad ? `${bad} failed` : 'all ok');
	process.exit(bad ? 1 : 0);
})();
