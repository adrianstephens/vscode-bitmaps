const {openPage, pause} = require('./pagehost');
const cascade = require('./cascadehost');
import { lines as across, runs, drawn, RULER } from './guideink';
import * as fs from 'fs';
import { load, Font } from '@isopodlabs/binary_fonts';

// A CFF font's stems and alignment zones in the glyph inspector, in headless Chrome over a FontModel (npx tsc -b first, then
// TS_NODE_TRANSPILE_ONLY=1 npx ts-node test/fonthints.ts): the H of Source Sans shows its stems (two of them ghosts) and the zones;
// a stem's edge dragged (with Cmd) is an edit of the glyph that undoes; the points nudged take the stems on them along; a zone's edge
// dragged is an edit of the font's zones; the left ruler's menu adds a stem of the standard width; and the edits are in the saved font.
const FILE = '/Volumes/DevSSD/dev/github/chromium/src/third_party/harfbuzz-ng/src/test/api/fonts/SourceSansPro-Regular.otf';
const { FontModel, fontInfo, glyphMarkup, glyphDetail } = require('../out/src/fontmodel.js');

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

type Step = {label: string, undo(): void, redo(): void};
const W = 900, H = 700;

(async () => {
	const queued: unknown[] = [];
	let view: any;
	const send = (m: unknown) => view ? view.send(m) : queued.push(m);
	const steps: Step[] = [];
	const model = new class extends FontModel {
		onEdit(step: Step) { steps.push(step); }
		onChange(c: any) { send(c.kind === 'glyph' ? {command: 'glyphChanged', id: c.id, own: c.own, advance: c.advance} : {command: 'font', info: info()}); }
	}('SourceSansPro-Regular.otf');
	await model.open(new Uint8Array(fs.readFileSync(FILE)));
	const font: Font = model.fonts[0];
	const info = () => ({...fontInfo(font, FILE, 0, ['Regular']), editable: model.editable, convertible: model.convertible});
	check(model.editable && info().cff, 'a CFF font is editable as it is');

	view = await openPage({
		script: 'fontEditor.js', width: W, height: H,
		styles: ['/node_modules/@isopodlabs/vscode_utils/assets/shared.css', '/node_modules/@isopodlabs/vscode_utils/assets/tree.css', 'bitmap.css', 'pathedit.css', 'font.css', 'svg.css', 'cascade.css'],
		body: `<script>document.body.className = 'tensors';</script>
			<div id="font-toolbar"><select id="font-face" class="hidden"></select><label>Size <input id="font-size" type="number" value="56"></label><label><input id="font-unicode" type="checkbox"> Mapped only</label></div>
			<div id="font-sample-box"><input id="font-sample" type="text" value="H"><div id="font-sample-out"></div></div>
			<div id="font-body"><div id="font-side"><div id="font-detail"></div><div id="font-layers" class="hidden"><div id="font-layer-tree"></div><div id="font-layer-props"></div></div><div id="font-meta"></div><div id="font-tables"></div></div><div id="font-splitter" class="splitter"></div><div id="font-grid"></div><div id="font-inspector" class="hidden"><div id="insp-view"></div></div></div>
			<pre id="scad-error" class="hidden"></pre>`,
		host: (m: any, reply: (r: unknown) => void) => {
			switch (m.command) {
				case 'ready':			send({command: 'font', info: info()}); break;
				case 'getGlyphs':		reply(Object.fromEntries(m.ids.map((i: number) => [i, glyphMarkup(font, i)]))); break;
				case 'getGlyphDetail':	reply(glyphDetail(font, m.id)); break;
				case 'getTable':		reply([]); break;
				case 'editGlyph':		model.edit(m.id, m.points, m.label, m.continues, m.stems); break;
				case 'editZones':		model.editZones(m.id, m.zones, m.label, m.continues); break;
			}
		},
	});
	queued.splice(0).forEach(m => view.send(m));
	const page = view.page;

	const id = font.getGlyphMapping()!['H'.codePointAt(0)!];
	const hints = () => font.getGlyph(id)!.hints!;
	const h0 = JSON.stringify(hints());
	await page.waitForSelector(`.glyph-cell[data-id="${id}"]`);
	await page.evaluate((id: number) => document.querySelector(`.glyph-cell[data-id="${id}"]`)!.dispatchEvent(new MouseEvent('dblclick', {bubbles: true})), id);
	await page.waitForSelector('#insp-view .insp-guides');
	await pause(300);

	// the screen y of each solid horizontal edge, and the view's scale from them (font y 0 to 656: the H's two ghosts)
	// (drawn on the canvas over the view, across it: found down a column clear of the rulers, in the stems' orange and the zones' purple)
	const canvas = '#insp-view .insp-guides', STEM = 'a > 200 && r > 180 && g > 100 && g < 170 && b < 80', ZONE = 'a > 200 && r > 150 && g < 150 && b > 180';
	const column = await page.$eval('#insp-view', (e: Element) => e.getBoundingClientRect().width - 40);
	const ys = (colour: string) => across(page, canvas, {x: column}, colour).then(v => v.sort((a, b) => a - b));
	const solid = await ys(STEM);
	check(solid.length === 4, `the H's horizontal stems drawn: edges at ${solid}`);
	check(await drawn(page, canvas, 'a > 100 && a < 200 && r > 180 && g > 100 && g < 170 && b < 80') > 0, 'its ghosts each have a faint edge');
	// (the edges are on whole device pixels: the scale and where font y 0 is come from all four, which are at 656, 381, 309 and 0)
	const known = [656, 381, 309, 0], mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length, kf = mean(known), ks = mean(solid);
	const s = -known.reduce((a, f, i) => a + (f - kf) * (solid[i] - ks), 0) / known.reduce((a, f) => a + (f - kf) ** 2, 0), base = ks + kf * s;
	const y = (fy: number) => base - fy * s, rect = await page.$eval('#insp-view', (e: Element) => { const r = e.getBoundingClientRect(); return {x: r.x, y: r.y, w: r.width, h: r.height}; });
	const x = rect.x + rect.w - 40;
	check(Math.abs(y(381) - solid[1]) < 1 && Math.abs(y(309) - solid[2]) < 1, `the crossbar's edges are at 309 and 381 (${solid})`);
	// (each zone's two edges, which are drawn where they are: some are too near another to be told apart)
	const zoneEdges = Object.values(font.hintZones(id)!).flatMap((v: any) => Array.isArray(v) ? v.flatMap((z: any) => typeof z?.x === 'number' ? [z.x, z.y] : []) : []);
	const zoneRuns = [...await runs(page, canvas, {x: column}, ZONE), ...await runs(page, canvas, {x: column}, STEM)];		// (a stem's edge is over the zone's, where they are one)
	const unseen = zoneEdges.filter(f => y(f) > 0 && y(f) < rect.h && !zoneRuns.some(([a, b]) => y(f) >= a - 1.5 && y(f) <= b + 1.5));
	check(zoneEdges.length === 16 && !unseen.length, `the 8 zones drawn (${zoneEdges.length} edges, ${zoneRuns.length} runs, not found: ${unseen.map(f => `${f}@${y(f).toFixed(1)}`)}; view ${rect.h})`);

	const drag = async (fy: number, dy: number) => {
		await page.keyboard.down('Meta');
		await page.mouse.move(x, rect.y + y(fy));
		await page.mouse.down();
		for (let i = 1; i <= 5; i++)
			await page.mouse.move(x, rect.y + y(fy) + dy * i / 5);
		await page.mouse.up();
		await page.keyboard.up('Meta');
		await pause(300);
	};

	// the crossbar's top edge, up 20 units
	const n0 = steps.length;
	await drag(381, -20 * s);
	const moved = hints().h.find(t => t.x === 309);
	check(steps.length === n0 + 1 && steps[n0].label === 'Move stem' && moved?.y === 401, `a stem edge dragged is an edit of the glyph: ${JSON.stringify(moved)} (${steps.at(-1)?.label})`);
	check(Math.abs((await ys(STEM))[1] - y(401)) < 1, 'and is shown where it went');
	steps[n0].undo();
	await pause(300);
	check(JSON.stringify(hints()) === h0 && Math.abs((await ys(STEM))[1] - y(381)) < 1, 'undone, in the font and the page');

	// every point up 1 unit: the stems on them go along (the vertical ones keep their x)
	await page.mouse.click(x, rect.y + 40);
	await page.keyboard.down('Meta');
	await page.keyboard.press('a');
	await page.keyboard.up('Meta');
	await page.keyboard.press('ArrowUp');
	await pause(400);
	const was = JSON.parse(h0), now = hints();
	check(JSON.stringify(now.h) === JSON.stringify(was.h.map((t: any) => ({x: t.x + 1, y: t.y + 1}))) && JSON.stringify(now.v) === JSON.stringify(was.v), `the stems follow the points: ${JSON.stringify(now)}`);
	steps.at(-1)!.undo();
	await pause(300);

	// the top zone's top edge, up 30 units
	const z0 = JSON.stringify(font.hintZones(id));
	await drag(724, -30 * s);
	const blues = font.hintZones(id)!.blues;
	check(steps.at(-1)?.label === 'Move zone' && blues.some(z => z.x === 712 && Math.abs(z.y - 754) <= 1), `a zone edge dragged is an edit of the zones: ${JSON.stringify(blues.slice(-2))}`);
	steps.at(-1)!.undo();
	check(JSON.stringify(font.hintZones(id)) === z0, 'undone');
	await pause(300);

	// the left ruler's menu at y = 200: a stem of the standard width (67) going up from there
	const [from, to] = (await runs(page, '#insp-view .insp-guides', {y: y(200)}, RULER))[0];		// (the left ruler, against the edge)
	const ruler = (await page.$eval('#insp-view .insp-guides', (c: Element) => c.getBoundingClientRect().x)) + (from + to) / 2;
	const ids = (await cascade.strips(page, ruler, rect.y + y(200), []))[0];
	check(ids.includes('stem-y') && ids.includes('zone-here') && ids.includes('guide-here'), `the ruler offers a stem and a zone there, and a guide: ${ids}`);
	await page.keyboard.press('Escape');
	await pause(200);
	await cascade.menu(page, ruler, rect.y + y(200), ['stem-y']);
	await pause(300);
	const added = hints().h.filter(t => !JSON.parse(h0).h.some((u: any) => u.x === t.x && u.y === t.y));
	check(added.length === 1 && added[0].y - added[0].x === 67 && Math.abs(added[0].x - 200) <= 2, `a stem made from the ruler: ${JSON.stringify(added)}`);

	// what is saved is what was edited
	const saved = await load(await model.encode('x.otf')) as Font;
	check(JSON.stringify(saved.getGlyph(id)!.hints) === JSON.stringify(hints()), 'the stems are in the saved font');

	await view.close();
	process.exit(bad ? 1 : 0);
})();
