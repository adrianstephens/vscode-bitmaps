const {openPage, pause, serveFile} = require('./pagehost');
import * as fs from 'fs';
import * as path from 'path';
import { installedFonts, fontStylesheets, fontData, makeFont, setFontStore } from '../src/fonts';
import { load, Font } from '@isopodlabs/binary_fonts';
import * as items from './menuitems';

// A font made from a text layer's pixels, in headless Chrome (npx tsc -b first, then TS_NODE_TRANSPILE_ONLY=1 npx ts-node test/fontmake.ts,
// with `letters` or `making` for one half of it). First the letters: text drawn in a face the machine has, said to be in another (as a file whose font is not here is laid out), gives glyphs with the
// proportions of the face's own. Then all of it, if the stroke model's networks are there (assistant/glyphs/out/stroke19): asked for in the
// font list, it is made with the characters that were not there, kept, listed, and tried on the text.

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

interface Case { font: string, said?: string, text: string, size?: number, transform?: number[], perspective?: [number, number], box?: number, tracking?: number, warp?: [string, number, number?, number?, boolean?], align?: number, least: number }
const cases: Case[] = [
	{font: 'Georgia',			text: 'Handgloves', least: 10},
	{font: 'TimesNewRomanPSMT',	text: 'Quick Jumps: "ij" 100%!', least: 16},
	{font: 'Verdana',			text: 'Sphinx of black quartz', said: 'TimesNewRomanPSMT', least: 18},
	{font: 'Impact',			text: 'BIG Sale today', said: 'Courier', least: 11},
	{font: 'Georgia-Italic',	text: 'Slanted jolly fig', least: 9},
	{font: 'Georgia',			text: 'Small letters here', size: 22, least: 7},
	{font: 'Georgia',			text: 'Turned about', transform: [0.8, 0.6, -0.6, 0.8, 60, 60], least: 8},
	{font: 'Georgia',			text: 'Far away', transform: [1, 0, 0, 1, 20, 80], perspective: [0.001, 0.0005], least: 5},
	{font: 'Georgia',			text: 'Spread out', tracking: 150, least: 8},
	{font: 'Impact',			text: 'Wide or narrow it is', said: 'Verdana', least: 11},
	{font: 'Georgia-Bold',		text: 'First line\rsecond gypsy\rTHIRD', least: 15},
	{font: 'Verdana',			text: 'the quick brown fox jumps over the lazy dog and runs', said: 'TimesNewRomanPSMT', box: 420, least: 24},
	// warped, and laid out in the right font and in others wider and narrower
	{font: 'Georgia',			text: 'Handgloves', warp: ['warpArc', 50], said: 'Georgia', least: 10},
	{font: 'Georgia',			text: 'Handgloves', warp: ['warpArc', 50], least: 10},
	{font: 'Georgia',			text: 'Handgloves', warp: ['warpArc', -100], said: 'Impact', least: 9},
	{font: 'Georgia',			text: 'Handgloves', warp: ['warpArc', 40], said: 'Courier', transform: [0.9, 0.3, -0.3, 0.9, 60, 200], least: 10},
	{font: 'Georgia',			text: 'Handgloves', warp: ['warpFlag', 60], said: 'Verdana', least: 10},
	{font: 'Georgia',			text: 'Handgloves', warp: ['warpBulge', 50], said: 'Impact', least: 9},
	{font: 'Georgia',			text: 'Handgloves', warp: ['warpRise', 50], said: 'Verdana', least: 9},
	{font: 'Georgia',			text: 'Handgloves', warp: ['warpFisheye', 40], least: 9},
	{font: 'Georgia',			text: 'Handgloves', warp: ['warpTwist', 30], least: 9},
	{font: 'Georgia',			text: 'Handgloves', warp: ['warpArch', 40, 30, 20], least: 9},
	{font: 'Verdana',			text: 'Grand opening sale', warp: ['warpArc', 80], said: 'TimesNewRomanPSMT', align: 2, least: 11},
	{font: 'Georgia',			text: 'Round\rthe bend', warp: ['warpArcUpper', 40], said: 'Verdana', align: 1, least: 9},
	{font: 'Georgia',			text: 'Quick waves', warp: ['warpWave', -50], said: 'Impact', least: 9},
	{font: 'Georgia',			text: 'Sideways', warp: ['warpArc', 8, 0, 0, true], least: 6},
	// (bent so far that the arc's middle is in the text: the letters there are squeezed to nothing, and not to be read)
	{font: 'Georgia',			text: 'Sideways', warp: ['warpArc', 16, 0, 0, true], least: 5},
	{font: 'Georgia',			text: 'Sideways', warp: ['warpArc', 20, 0, 0, true], least: 4},
	{font: 'Georgia',			text: 'Sideways', warp: ['warpArc', -20, 0, 0, true], least: 4},
];

// (letters that touch in the picture, as "gyp" in the bold, are not read)

const networks = path.join(__dirname, '../assistant/glyphs/out/stroke19');

(async () => {
	const [only, some] = process.argv.slice(2);		// (`letters 2/3`: the second third of the cases)
	if (only !== 'making')
		await readLetters(some?.split('/').map(Number) ?? [1, 1]);
	if (only !== 'letters') {
		if (fs.existsSync(path.join(networks, 'writer.onnx')))
			await wholeFlow();
		else
			console.log('skip making a font: no assistant/glyphs/out/stroke19');
	}
	process.exit(bad ? 1 : 0);
})();

async function readLetters([part, parts]: number[]) {
	const view = await openPage({modules: {t: 'bitmap/layers/layertext.js?internals', P: '@isopodlabs/planar'}, programs: true, host: () => {}});
	for (const c of cases.filter((_, i) => i % parts === part - 1)) {
		const got = await view.page.evaluate((c: Case) => {
			const {t, P} = globalThis as any;
			const spec = t.readText(t.newTextLayer('t', c.text, {x: 20, y: 80}, c.size ?? 64).blocks);
			Object.assign(spec.runs[0].style, {font: c.font, tracking: c.tracking ?? 0});
			if (c.transform)
				spec.transform = c.transform;
			if (c.perspective)
				spec.perspective = c.perspective;
			if (c.warp)
				spec.warp = {style: c.warp[0], bend: c.warp[1], horizontal: c.warp[2] ?? 0, vertical: c.warp[3] ?? 0, down: c.warp[4] ?? false};
			for (const p of spec.paras)
				p.justification = c.align ?? 0;
			if (c.box)
				spec.box = {width: c.box, height: 400};
			const target = t.renderText(spec, t.layoutText(spec));
			spec.runs[0].style.font = c.said ?? 'ArialMT';
			const t0 = performance.now();
			const glyphs = t.tracedGlyphs(spec, target), ms = performance.now() - t0;
			// beside the font's own: its extents, and its advance
			const ctx = document.createElement('canvas').getContext('2d')!;
			t.setFont(ctx, {...spec.runs[0].style, font: c.font, size: 1000, tracking: 0});
			return {ms, glyphs: [...glyphs].map(([ch, g]: any) => {
				const m = ctx.measureText(ch), pts = P.curveFlatten(g.curve, 1).flat(), xs = pts.map((v: any) => v.x), ys = pts.map((v: any) => v.y);
				return {ch, n: g.curve.length, advance: g.advance - m.width, box: g.curve.length ? [Math.min(...xs) + m.actualBoundingBoxLeft, Math.max(...xs) - m.actualBoundingBoxRight, Math.min(...ys) + m.actualBoundingBoxDescent, Math.max(...ys) - m.actualBoundingBoxAscent] : []};
			})};
		}, c) as {ms: number, glyphs: {ch: string, n: number, advance: number, box: number[]}[]};
		const letters = got.glyphs.filter(g => g.n);
		// (its size and height, which are the letter's; where it is across is only as its neighbours say)
		const size = letters.map(g => ({ch: g.ch, off: Math.max(Math.abs(g.box[1] - g.box[0]), Math.abs(g.box[2]), Math.abs(g.box[3]))}));
		const tol = c.size || c.perspective || c.warp ? 60 : 30, wrong = size.filter(s => s.off > tol);
		const advances = letters.map(g => Math.abs(g.advance)).sort((a, b) => a - b), space = got.glyphs.find(g => g.ch === ' ')!;
		check(letters.length >= c.least && !wrong.length, `${c.font} "${c.text}"${c.warp ? ` ${c.warp.join(' ')} said to be ${c.said ?? 'Arial'}` : ''}: ${letters.map(g => g.ch).join('')}, ${letters.length} of ${new Set(c.text.replace(/\s/g, '')).size}, within ${tol} of the em's 1000${wrong.length ? ` but ${wrong.map(w => `${w.ch} ${w.off.toFixed(0)}`)}` : ''} (${got.ms.toFixed(0)} ms)`);
		check(advances[advances.length >> 1] <= 45 && (!c.text.includes(' ') || Math.abs(space.advance) < 120), `  their advances out by ${advances[advances.length >> 1].toFixed(0)}, at the most ${advances[advances.length - 1].toFixed(0)}; a space by ${space.advance.toFixed(0)}`);
	}
	await view.close();
}

async function wholeFlow() {
	const stored = new Map<string, Uint8Array>(), problems: string[] = [], waiting = new Map<number, (r: any) => void>();
	setFontStore({get: async (name: string) => stored.get(name), set: async (name: string, data: Uint8Array) => { stored.set(name, data); }} as any);
	for (const name of ['reader', 'writer'])
		serveFile(`/glyph-${name}.onnx`, path.join(networks, `${name}.onnx`));
	const TEXT = 'Handgloves', W0 = 1200, H0 = 600, georgia = {family: 'Georgia', style: 'Regular', postscript: 'Georgia', source: 'System'};

	let view: any, ready!: () => void, files = 0;
	const readyP = new Promise<void>(r => ready = r), edits: string[] = [];
	const buffer = (id: number, url: string) => view.page.evaluate(`fetch('${url}').then(r => r.arrayBuffer()).then(result => window.postMessage({resultId: ${id}, result}, '*'))`);
	view = await openPage({
		script: 'bitmap/bitmap.js', width: 800, height: 600, bitmap: true,
		problems: (m: string) => m.includes('HALF_FLOAT') || m.includes('willReadFrequently') || problems.push(m),
		host: async (m: any, reply: (r: unknown) => void) => {
			if ('resultId' in m)
				waiting.get(m.resultId)?.(m.result);
			else if (m.command === 'ready')
				ready();
			else if (m.command === 'edited')
				edits.push(m.label);
			else if (m.command === 'installedFonts')
				reply([georgia]);
			else if (m.command === 'model')
				buffer(m.requestId, `/${m.name}.onnx`);
			else if (m.command === 'makeFont')
				reply(await makeFont(m.font));
			else if (m.command === 'loadFonts')
				reply(await fontStylesheets(m.families));
			else if (m.command === 'fontData') {
				const data = await fontData(m.family, m.bold, m.italic, m.text);
				if (!data)
					return reply(undefined);
				serveFile(`/font-${++files}`, Buffer.from(data));
				buffer(m.requestId, `/font-${files}`);
			}
		},
	});
	await readyP;
	const {page, send} = view;
	let rid = 100;
	const textLayer = async () => {
		const id = ++rid, got = new Promise<any>(r => waiting.set(id, r));
		await send({command: 'getTexture', type: 'image/x-rgba', requestId: id});
		const l = (await got).layers[1];
		return {...l, data: new Uint8Array(l.data)};
	};
	const white = new Uint8ClampedArray(W0 * H0 * 4).fill(255);
	await send({command: 'load', image: {data: white, width: W0, height: H0, layers: [{name: 'back', left: 0, top: 0, width: W0, height: H0, opacity: 1, visible: true, blend: 'norm', data: white}]}});
	for (let i = 0; i < 100 && !(await items.captions(page, [])).some(c => c.startsWith('Layer')); i++)
		await pause(100);
	// text in Georgia
	await items.choose(page, ['Layer', 'New text layer']);
	await pause(300);
	await page.keyboard.down('Meta');
	await page.keyboard.press('a');
	await page.keyboard.up('Meta');
	await page.evaluate(`document.querySelector('.textedit-input').select()`);
	await page.keyboard.type(TEXT);
	await page.keyboard.press('Escape');
	const press = (selector: string) => page.evaluate(`document.querySelector('${selector}').dispatchEvent(new PointerEvent('pointerdown', {bubbles: true}))`);
	await items.choose(page, ['Font']);
	await pause(300);
	const rows = await page.evaluate(`[...document.querySelectorAll('.textedit-picker > div')].map(d => d.textContent)`);
	check(rows.includes('Make a font from these letters'), `the font list has it (${rows})`);
	await page.keyboard.type('Georgia');
	await page.keyboard.press('Enter');
	await pause(500);
	const before = await textLayer(), edited = edits.length;

	// left while it is being made, there is no font, and the text is as it was
	const state = () => page.evaluate(`({note: document.querySelector('.textedit-picker input')?.placeholder, rows: [...(document.querySelector('.textedit-picker')?.lastElementChild.children ?? [])].map(r => r.textContent)})`);
	await items.choose(page, ['Font']);
	await pause(300);
	await press('.textedit-make');
	for (let i = 0; i < 300 && !/Writing/.test((await state()).note ?? ''); i++)
		await pause(100);
	const leaving = (await state()).note;
	await page.keyboard.press('Escape');
	await pause(2500);
	check(/Writing/.test(leaving ?? '') && !(await state()).note && !stored.size && edits.length === edited, `left while it is written (${leaving}), nothing is kept (${stored.size} files, ${edits.slice(edited)})`);

	// made, and tried on the text
	await items.choose(page, ['Font']);
	await pause(300);
	const t0 = performance.now();
	await press('.textedit-make');
	let at = await state(), notes = new Set<string>();
	while (at.note && !at.rows.length && performance.now() - t0 < 100000 && !problems.length && /…/.test(at.note)) {
		notes.add(at.note);
		await pause(100);
		at = await state();
	}
	console.log(`   made in ${((performance.now() - t0) / 1000).toFixed(1)} s, saying ${[...notes].slice(0, 4).join(' | ')} (${notes.size})`);
	check(at.rows[0]?.startsWith('Georgia Made'), `it is listed, first (${JSON.stringify(at)}) ${problems.join('; ')}`);
	await pause(500);
	check(edits.length === edited, 'and is only being tried');
	if (process.env.FONTMAKE_SHOT)
		await page.screenshot({path: `${process.env.FONTMAKE_SHOT}-page.png`});
	await page.keyboard.press('Enter');
	await pause(500);
	const after = await textLayer();
	check(edits.length === edited + 1 && edits.at(-1) === 'Text Font', `kept, it is an edit (${edits.slice(edited)})`);

	// the text looks as it did, in the font made
	const alpha = (l: any, x: number, y: number) => x < l.left || y < l.top || x >= l.left + l.width || y >= l.top + l.height ? 0 : l.data[((y - l.top) * l.width + x - l.left) * 4 + 3] / 255;
	let same = 0, either = 0;
	for (let y = 0; y < H0; y++)
		for (let x = 0; x < W0; x++) {
			const a = alpha(before, x, y), b = alpha(after, x, y);
			same += Math.min(a, b);
			either += Math.max(a, b);
		}
	check(same / either > 0.8 && same / either < 0.9999, `the text is as it was, set in it (${(same / either * 100).toFixed(1)}% of the ink the same)`);

	// it is a font, kept, with the characters that were not in the text too, which the lists have from now on
	const file = [...stored].find(([name]) => name.endsWith('.ttf')), font = file && load(file[1]) as Font;
	const map = font?.getGlyphMapping() ?? {}, has = (text: string) => [...text].every(ch => font!.getGlyphCurves(map[ch.codePointAt(0)!] ?? 0).length > 0);
	check(!!font && has('HandglovesABCXYZabcxyz0123456789&éß€ДЖΩ') && map[32] > 0, `it is kept, with other characters (${file?.[0]}, ${file?.[1].length} bytes, ${Object.keys(map).length} characters)`);
	const listed = (await installedFonts(true)).filter(f => f.source === 'Made');
	check(listed.length === 1 && listed[0].family === 'Georgia Made' && listed[0].postscript === font?.postscriptName(), `and listed (${JSON.stringify(listed)})`);
	if (process.env.FONTMAKE_SHOT && file)
		fs.writeFileSync(`${process.env.FONTMAKE_SHOT}.ttf`, file[1]);
	check(!problems.length, `nothing went wrong in the page (${problems.join('; ')})`);
	await view.close();
}
