// The mesh viewer's Slice menu (meshEditor.ts) with settings that are Cura's unless set (cascade.ts's defaults), in headless Chrome with a
// host standing in for the extension: a setting not set shows Cura's value greyed, with Cura's icon first in its strip marked; one that is
// set shows its own, with Cura's icon showing Cura's value; choosing Cura's icon unsets it (setSlice with no value), and a preset sets it.
// Run: npx tsc -b, then npx ts-node -T test/meshslicemenu.ts
// (renderData is the mesh model's, src/meshmodel.ts; vscode, where something it loads asks for it, is only stood in for)
const Module = require('module');
const loadModule = Module._load;
const anything: any = new Proxy(function () {}, {get: (_, k) => k === '__esModule' ? true : anything, apply: () => anything, construct: () => anything});
Module._load = function (request: string, ...rest: any[]) { return request === 'vscode' ? anything : loadModule.call(this, request, ...rest); };
const { renderData } = require('../out/src/meshmodel.js');
const meshes = require('@isopodlabs/binary_meshes');
const { openPage, asset, pause } = require('./pagehost.js');
const { strips, aim } = require('./cascadehost');

const W = 500, H = 520;
let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

// Cura's settings, and over them the walls set (to 4)
const curaValues = {layerHeight: 0.2, walls: 3, infillDensity: 20, infillPattern: 'grid', topLayers: 4, bottomLayers: 4, adhesion: 'skirt', brimWidth: 8, skirtLines: 1, skirtGap: 3, raftMargin: 15, raftAirGap: 0.3,
	support: true, curvedTops: false, adaptiveLayers: true, seam: 'back', gapFill: true, pairWalls: false, scarf: 0};
const own: Record<string, any> = {walls: 4};
const ACCENT = 'rgb(0, 120, 212)';		// (the stylesheet's accent with no theme)
const values = () => ({...curaValues, ...own, own: Object.keys(own), cura: curaValues});

(async () => {
	let ready!: () => void;
	const readyP = new Promise<void>(r => ready = r);
	const told: any[] = [];
	const view = await openPage({script: 'meshEditor.js', width: W, height: H, problems: (m: string) => check(false, `page: ${m}`), host: (m: any, reply: (r: any) => void) => {
		if (m.command === 'getShaders')
			return reply(m.type === 'glass'
				? {vert: asset('glass.vert'), frag: asset('glass.frag')}
				: {vert: asset('mesh.vert'), frag: asset('mesh.frag'), beadVert: asset('bead.vert'), beadFrag: asset('bead.frag'), solidVert: asset('solid.vert'), solidFrag: asset('solid.frag'), floorVert: asset('sdf.vert'), floorFrag: asset('meshfloor.frag')});
		if (m.command === 'getGlyphs')
			return reply(undefined);
		if (m.command === 'getSlice')
			return reply(values());
		if (m.command === 'setSlice') {
			told.push(m);
			if (m.value === undefined)
				delete own[m.key];
			else
				own[m.key] = m.value;
			return reply(values());
		}
		if (m.command === 'ready')
			ready();
	}});
	const {page} = view;
	await readyP;

	const P = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]].map(p => p.map(v => v * 10));
	const F = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]];
	const off = `OFF\n8 6 0\n${P.map(p => p.join(' ')).join('\n')}\n${F.map(f => `4 ${f.join(' ')}`).join('\n')}\n`;
	await view.send({command: 'model', ...await renderData(meshes.OFF.read(new TextEncoder().encode(off)), '.off')});
	await pause(400);

	// a sliced print that hangs in air says where (as it does read back from its file)
	const hung = meshes.GCode.read(new TextEncoder().encode('G1 X0 Y0 Z0.2 F600\nG1 X10 Y0 E1\n; hangs in air = 8.00-8.20, 12.00-13.40\n'));
	check((await renderData(hung, '.gcode')).warnings.join() === 'hangs in air 8.00–8.20, 12.00–13.40 mm up, consider support', 'a print hanging in air says where');

	const button = (id: string) => page.$eval(`.cascade:not(.hidden) .cascade-strip.shown [data-id="${id}"]`, (e: Element) =>
		({cls: [...e.classList], greyed: !!e.querySelector(':scope > .cascade-default'), border: getComputedStyle(e).borderTopColor, text: (e.textContent ?? '').trim()}));
	// (aim leaves the pointer where it is when the icon's strip is out already, which may be over an icon of that strip: moved onto it first)
	const moveTo = async (id: string) => {
		const at = await page.$eval(`.cascade:not(.hidden) .cascade-strip.shown [data-id="${id}"]`, (e: Element) => { const r = e.getBoundingClientRect(); return {x: r.x + r.width / 2, y: r.y + r.height / 2}; });
		await page.mouse.move(at.x, at.y);
		await pause(150);
		await aim(page, id);
		await pause(150);
	};
	const click = async (id: string) => {
		await moveTo(id);
		await page.mouse.down();
		await page.mouse.up();
		await pause(300);
	};

	// the Slice strip short: the settings in Layers, Walls and Infill strips, each showing its main value
	let s = await strips(page, 40, 30, ['slice']);
	const top = s[s.length - 1].filter((id: string) => id);
	check(top.length <= 8 && ['layers', 'wallsGroup', 'infill'].every(id => top.includes(id)), `the Slice strip: ${top.join(',')}`);
	check((await button('wallsGroup')).text.includes('4') && (await button('infill')).text.includes('20%'), 'Walls and Infill show their values');
	s = await strips(page, 40, 30, ['slice', 'wallsGroup']);
	const walls = s[s.length - 1].filter((id: string) => id);
	check(['walls', 'seam', 'gapFill', 'pairWalls', 'scarf'].every(id => walls.includes(id)) && !walls.includes('overhangs'), `the Walls strip: ${walls.join(',')}`);
	await click('pairWalls');
	check(told.some(m => m.key === 'pairWalls' && m.value === true), 'walls in pairs set on');
	told.length = 0;

	// walls, set: its own value, not greyed, Cura's icon showing Cura's 3 and not marked
	s = await strips(page, 40, 30, ['slice', 'wallsGroup', 'walls']);
	const strip = s[s.length - 1].filter((id: string) => id);
	check(strip[0] === 'default' && strip.includes('preset-4'), `Cura's icon is first in the walls strip (${strip.slice(0, 4).join(',')}…)`);
	let b = await button('walls');
	check(!b.greyed && b.text.includes('4'), `walls, set, shows its own 4, not greyed (${b.text})`);
	b = await button('default');
	check(!b.cls.includes('active') && /Cura\s*3/.test(b.text), `Cura's icon shows Cura's 3, not marked (${b.text})`);
	check((await button('preset-4')).cls.includes('active'), 'the preset of the value set is marked');

	// Cura's chosen: unset
	await click('default');
	check(told.some(m => m.key === 'walls' && m.value === undefined), `choosing Cura's unsets walls (${JSON.stringify(told)})`);
	b = await button('walls');
	check(b.greyed && b.text.includes('3'), `walls then shows Cura's 3, greyed (${b.text})`);
	check((await button('default')).cls.includes('active'), "and Cura's icon is marked");

	// layer height, not set: Cura's, greyed; a preset sets it
	await strips(page, 40, 30, ['slice', 'layers', 'layerHeight']);
	b = await button('layerHeight');
	check(b.greyed && b.text.includes('0.2'), `layer height, not set, shows Cura's 0.2 greyed (${b.text})`);
	await click('preset-0.16');
	check(told.some(m => m.key === 'layerHeight' && m.value === 0.16), 'a preset sets the layer height');
	b = await button('layerHeight');
	check(!b.greyed && b.text.includes('0.16'), `and it then shows 0.16, not greyed (${b.text})`);

	// a brim chosen: its icon then shows its width, Cura's greyed, and has the widths; one chosen sets only that, as does Cura's again
	await strips(page, 40, 30, ['slice', 'adhesion']);
	await click('brim');
	check(told.some(m => m.key === 'adhesion' && m.value === 'brim'), 'a brim chosen');
	b = await button('brimWidth');
	check(b.greyed && b.cls.includes('active') && b.text.includes('8'), `the brim shows Cura's width, greyed (${b.text})`);
	told.length = 0;
	await moveTo('brimWidth');		// (the menu still open)
	await click('preset-4');
	check(told.length === 1 && told[0].key === 'brimWidth' && told[0].value === 4, `a width chosen sets it alone (${JSON.stringify(told)})`);
	b = await button('brimWidth');
	check(!b.greyed && b.text.includes('4'), `and the brim shows it (${b.text})`);
	if (process.env.BRIMSHOT)
		await page.screenshot({path: process.env.BRIMSHOT});
	told.length = 0;
	const curas = await page.$$eval('.cascade:not(.hidden) .cascade-strip.shown [data-id="default"]', (es: Element[]) => es.map(e => { const r = e.getBoundingClientRect(); return {x: r.x + r.width / 2, y: r.y + r.height / 2}; }));
	const last = curas[curas.length - 1];		// (the width's: the adhesion's own is in the strip before)
	await page.mouse.move(last.x, last.y, {steps: 4});
	await pause(150);
	await page.mouse.down();
	await page.mouse.up();
	await pause(300);
	check(told.length === 1 && told[0].key === 'brimWidth' && told[0].value === undefined, `Cura's width again unsets it alone (${JSON.stringify(told)})`);

	// a toggle not set: Cura's (support on) shown on, as one set is, but its face greyed, and no strip (no Cura's icon); clicked, set off,
	// and Cura's icon comes out of it without the menu closing
	await strips(page, 40, 30, ['slice']);
	b = await button('support');
	check(b.greyed && b.cls.includes('active') && b.border === ACCENT, `support, not set, shows Cura's on (the accent's ring), its face greyed (${b.cls.join(' ')}, ${b.border})`);
	const stripsOut = () => page.$$eval('.cascade:not(.hidden) .cascade-strip.shown', (ss: Element[]) => ss.length);
	await moveTo('support');
	const before = await stripsOut();
	check(!(await page.$('.cascade:not(.hidden) .cascade-strip.shown [data-id="default"]')), "no Cura's icon comes out of it while it is Cura's");
	await click('support');
	check(told.some(m => m.key === 'support' && m.value === false), 'clicking it sets it off');
	check(await stripsOut() === before + 1 && !!(await page.$('.cascade:not(.hidden) .cascade-strip.shown [data-id="default"]')), "and Cura's icon comes out of it at once");
	b = await button('support');
	check(!b.greyed && !b.cls.includes('active'), `and it then shows off, not greyed (${b.cls.join(' ')})`);

	// and Cura's chosen from its strip: unset, and nothing more (not the toggle's own click after it), so Cura's again, greyed
	told.length = 0;
	await click('default');
	check(told.length === 1 && told[0].key === 'support' && told[0].value === undefined, `choosing Cura's only unsets support (${JSON.stringify(told)})`);
	b = await button('support');
	check(b.greyed && b.cls.includes('active'), `and it shows Cura's on again, its face greyed (${b.cls.join(' ')})`);
	check(await stripsOut() === before, "and Cura's icon goes");

	// set on: the same mark, the face not greyed
	await click('support');
	await click('support');
	b = await button('support');
	check(!b.greyed && b.cls.includes('active') && b.border === ACCENT, `set on, the accent's ring and its face not greyed (${b.border})`);

	// adaptive layers, the slicer's own: on, not greyed, and set off
	told.length = 0;
	await strips(page, 40, 30, ['slice', 'layers']);
	b = await button('adaptiveLayers');
	check(!b.greyed && b.cls.includes('active'), `adaptive layers on, not greyed (${b.cls.join(' ')})`);
	await click('adaptiveLayers');
	check(told.length === 1 && told[0].key === 'adaptiveLayers' && told[0].value === false, `clicked, set off (${JSON.stringify(told)})`);
	await page.screenshot({path: process.env.SHOT ?? '/dev/null'});

	// a skirt and a raft the same, each with two sizes, chosen without the menu closing or the kind being set again
	for (const [kind, key, other, shown, preset] of [['skirt', 'skirtGap', 'skirtLines', '3', 5], ['raft', 'raftMargin', 'raftAirGap', '15', 8]] as const) {
		await strips(page, 40, 30, ['slice', 'adhesion']);
		await click(kind);
		check((await button(`${kind}Group`)).text.includes(shown), `the ${kind} chosen shows its size (${(await button(`${kind}Group`)).text})`);
		s = await strips(page, 40, 30, ['slice', 'adhesion', `${kind}Group`, key]);
		check(s[s.length - 2].includes(key) && s[s.length - 2].includes(other), `its strip: ${s[s.length - 2].filter((id: string) => id).join(',')}`);
		told.length = 0;
		await click(`preset-${preset}`);
		check(told.length === 1 && told[0].key === key && told[0].value === preset, `one chosen sets it alone (${JSON.stringify(told)})`);
		check((await button(`${kind}Group`)).text.includes(`${preset}`), `and the ${kind} shows it`);
		if (process.env.BRIMSHOT)
			await page.screenshot({path: process.env.BRIMSHOT.replace('.png', `-${kind}.png`)});
	}

	await view.close();
	console.log(bad ? `${bad} failed` : 'all ok');
	process.exit(bad ? 1 : 0);
})();
