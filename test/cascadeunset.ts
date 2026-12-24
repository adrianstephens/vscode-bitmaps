// The icon menu's value items (cascade.ts) with no value set (get giving undefined).
// With a default (as the slicer's settings have Cura's): its value shown greyed and captioned as the default's, an icon for it first in the
// strip that is marked while nothing is set and unsets when chosen or dragged onto, the wheel and a click going on from the default's value.
// With none, not known (as for things selected that differ): a toggle marked as neither (a dashed ring, not active), a choice showing the
// dash face with none of its choices marked, a value '–' with its gauge empty, a slider the same; and the wheel or a click from there
// setting a value, after which they show it as before.
// Run: npx tsc -b, then npx ts-node -T test/cascadeunset.ts
const {openPage, pause} = require('./pagehost');
const {strips} = require('./cascadehost');
let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

(async () => {
	const view = await openPage({modules: {c: 'common/cascade.js'}}), {page} = view;

	await page.evaluate(() => {
		const w = window as any, {Cascade, svgFace, toggleItem, choiceItem, valueItem, sliderItem} = w.c;
		const stage = document.createElement('div');
		Object.assign(stage.style, {position: 'absolute', left: '0', top: '0', width: '600px', height: '500px'});
		document.body.append(stage);
		stage.addEventListener('contextmenu', e => { e.preventDefault(); w.menu.open(e.clientX, e.clientY); });

		const face = svgFace('<rect x="2" y="2" width="12" height="12"/>');
		const s: Record<string, any> = w.state = {t: undefined, c: undefined, v: undefined, s: undefined};
		const bound = (k: string) => ({get: () => s[k], set: (v: any) => { s[k] = v; }});
		w.items = {
			t:	{...toggleItem({caption: 'Toggle', face, ...bound('t')}), id: 't'},
			c:	{...choiceItem({caption: 'Choice', ...bound('c')}, ['a', 'b', 'c'].map(v => ({value: v, face: svgFace(`<text x="4" y="12">${v}</text>`), caption: v}))), id: 'c'},
			v:	{...valueItem({caption: 'Value', label: 'V', min: 0, max: 10, presets: [1, 5, 10], ...bound('v')}), id: 'v'},
			s:	{...sliderItem({caption: 'Slider', label: 'S', min: 0, max: 100, ...bound('s')}), id: 's'},
		};
		// with defaults: on, 'b', 5
		const d: Record<string, any> = w.dstate = {t: undefined, c: undefined, v: undefined};
		const dbound = (k: string, value: any) => ({get: () => d[k], set: (v: any) => { d[k] = v; },
			default: {label: 'Base', caption: "Base's", get: () => value, unset: () => { d[k] = undefined; }}});
		w.ditems = {
			t:	{...toggleItem({caption: 'Toggle', face, ...dbound('t', true)}), id: 'dt'},
			c:	{...choiceItem({caption: 'Choice', ...dbound('c', 'b')}, ['a', 'b', 'c'].map(v => ({value: v, face: svgFace(`<text x="4" y="12">${v}</text>`), caption: v}))), id: 'dc'},
			v:	{...valueItem({caption: 'Value', label: 'V', min: 0, max: 10, presets: [1, 5, 10], ...dbound('v', 5)}), id: 'dv'},
		};
		w.menu = new Cascade(stage, () => [...Object.values(w.items), ...Object.values(w.ditems)]);
	});

	const cls = (id: string) => page.$eval(`.cascade:not(.hidden) [data-id="${id}"]`, (e: Element) => [...e.classList]);
	const gaugeFill = () => page.$eval('.cascade:not(.hidden) .cascade-strip.shown .cascade-gauge > div', (e: Element) => (e as HTMLElement).getBoundingClientRect().width);

	await strips(page, 60, 40, ['v']);
	let c = await cls('t');
	check(c.includes('unknown') && !c.includes('active'), `a toggle not known is marked unknown, not active (${c.join(' ')})`);
	const fill = await gaugeFill();
	check(fill === 0, `a value not known has its gauge empty (${fill}px)`);

	const shown = await page.evaluate(() => {
		const w = window as any, {t, c, v, s} = w.items;
		return {
			captions:	[t, c, v, s].map(i => i.caption()),
			choiceFace:	c.face() === w.c.unknownFace,
			marked:		c.children().filter((i: any) => i.active()).length,
			faces:		[v.face(), s.face()],
			gauges:		[v.gauge(), s.gauge()].map(g => g === undefined),
		};
	});
	check(shown.captions.every((t: string) => t.includes('–')), `captions say not known (${shown.captions.join('; ')})`);
	check(shown.choiceFace, 'a choice not known shows the dash face');
	check(shown.marked === 0, `none of its choices is marked (${shown.marked})`);
	check(shown.faces.every((f: string) => f.includes('–')), 'values not known show – on their faces');
	check(shown.gauges.every((g: boolean) => g), "and give no gauge");

	// from not known: the wheel down turns the toggle off, the choice to its last, the slider to its highest; up the value to its least
	const after = await page.evaluate(() => {
		const w = window as any, {t, c, v, s} = w.items;
		t.wheel(-1); c.wheel(-1); v.wheel(1); s.wheel(-1);
		const turned = {...w.state};
		w.state.t = undefined; w.state.c = undefined;
		t.select(() => {}); c.wheel(1);
		w.menu.refresh();
		return {turned, clicked: {...w.state}};
	});
	check(after.turned.t === false && after.turned.c === 'c' && after.turned.v === 0 && after.turned.s === 100,
		`the wheel sets values from not known (${JSON.stringify(after.turned)})`);
	check(after.clicked.t === true && after.clicked.c === 'a', `a click turns a toggle on, the wheel up a choice to its first (${JSON.stringify(after.clicked)})`);

	await pause(100);
	c = await cls('t');
	check(c.includes('active') && !c.includes('unknown'), `once set, the toggle is marked active again (${c.join(' ')})`);

	// with defaults, nothing set: the default's values, greyed
	await page.evaluate(() => (window as any).menu.close());
	let st = await strips(page, 60, 40, ['dv']);
	const ids = st[st.length - 1].filter((id: string) => id);	// (not the gauge)
	check(ids.join(',') === 'default,preset-1,preset-5,preset-10', `the default's icon comes first in the strip (${ids.join(',')})`);
	c = await cls('default');
	check(c.includes('active') && !(await cls('preset-5')).includes('active'), "it is marked while nothing is set, not the preset of the default's value");
	c = await cls('dt');
	check(c.includes('active'), `a toggle whose default is on is shown on (${c.join(' ')})`);
	const greyed = await page.$$eval('.cascade:not(.hidden) .cascade-default', (es: Element[]) => es.map(e => (e.parentElement as HTMLElement).dataset.id));
	check(['dt', 'dc', 'dv'].every(id => greyed.includes(id)), `their faces are greyed (${greyed.join(',')})`);
	const opacity = await page.$eval('.cascade:not(.hidden) [data-id="dv"] .cascade-default > *', (e: Element) => getComputedStyle(e).opacity);
	check(Number(opacity) < 1, `its face greyed by the stylesheet (opacity ${opacity})`);

	let dshown = await page.evaluate(() => {
		const {t, c, v} = (window as any).ditems;
		return {captions: [t, c, v].map(i => i.caption()), gauge: v.gauge(), face: v.face(), choice: c.face(), defaultFace: v.children()[0].face(), toggleStrip: t.children().map((i: any) => i.id)};
	});
	check(dshown.captions[0] === "Toggle: on (Base's)" && dshown.captions[1] === "Choice: b (Base's)" && /^Value 5 \(Base's\)/.test(dshown.captions[2]),
		`captions give the default's values as its (${dshown.captions.join('; ')})`);
	check(dshown.face.includes('>5<') && dshown.choice.includes('>b<'), 'faces show the default\'s values');
	check(dshown.gauge === 2, `the gauge is at the default's value, past the default's icon (${dshown.gauge})`);
	check(/Base/.test(dshown.defaultFace) && /5/.test(dshown.defaultFace), "the default's icon shows whose it is and its value");
	check(dshown.toggleStrip.length === 0, `a toggle on its default has no strip (${dshown.toggleStrip})`);

	// set from the default's values: the wheel up from 5, the toggle clicked off, the choice wheeled on from b
	const dset = await page.evaluate(() => {
		const w = window as any, {t, c, v} = w.ditems;
		v.wheel(1); t.select(() => {}); c.wheel(1);
		w.menu.refresh();
		return {state: {...w.dstate}, captions: [t, c, v].map(i => i.caption()), faces: [t, c, v].map(i => i.face()), toggleStrip: t.children().map((i: any) => i.id)};
	});
	check(dset.state.t === false && dset.state.c === 'c' && dset.state.v === 6, `the wheel and a click go on from the default's values (${JSON.stringify(dset.state)})`);
	check(dset.toggleStrip.join() === 'default', `a toggle set has a strip of just the default's icon (${dset.toggleStrip})`);
	check(dset.captions.every((t: string) => !t.includes('Base')) && dset.faces.every((f: string) => !f.includes('cascade-default')), 'once set, no longer the default\'s: not greyed');
	await pause(100);
	check(!(await cls('default')).includes('active'), "the default's icon is not marked once a value is set");

	// unset: the default's icon chosen, or dragged onto
	const unset = await page.evaluate(() => {
		const w = window as any, {v} = w.ditems;
		const chosen = (v.children()[0].select(() => true), w.dstate.v);
		w.dstate.v = 3;
		v.scrub(0);
		const dragged = w.dstate.v;
		v.scrub(2);
		return {chosen: chosen === undefined, dragged: dragged === undefined, preset: w.dstate.v};
	});
	check(unset.chosen, "choosing the default's icon unsets");
	check(unset.dragged, "dragging onto it unsets");
	check(unset.preset === 5, `dragging onto a preset past it sets that (${unset.preset})`);

	await view.close();
	console.log(bad ? `${bad} failed` : 'all ok');
	process.exit(bad ? 1 : 0);
})();
