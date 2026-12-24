// Trace in the bitmap viewer's page (npx tsc -b first, then npx ts-node -O '{"lib":["es2022","dom"]}' test/tracepage.ts): a picture of
// gradient and flat regions is traced, and the markup the page sends to be saved is drawn again and compared with the picture.
// Neighbouring shapes share their edges, so nothing shows between them. Traced to layers, the picture is the background of shape layers
// (a gradient or colour each, and the ink lines of each width), which make it again, and one undo takes them away.
const {openPage, pause} = require('./pagehost');
import * as items from './menuitems';

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

(async () => {
	const problems: string[] = [], edits: string[] = [];
	let ready: () => void, svg = '';
	const waiting = new Map<number, (r: any) => void>();
	const readyP = new Promise<void>(r => ready = r);
	const view = await openPage({
		script: 'bitmap/bitmap.js', width: 700, height: 500, bitmap: true, programs: true,
		problems: (m: string) => { if (!m.includes('HALF_FLOAT') && !m.includes('willReadFrequently') && !m.includes('texImage3D') && !m.includes('Level of detail')) problems.push(m); },
		host: (m: any, reply: (r: any) => void) => {
			if ('resultId' in m) waiting.get(m.resultId)?.(m.result);
			else if (m.command === 'ready') ready();
			else if (m.command === 'saveSvg') svg = m.text;
			else if (m.command === 'edited') edits.push(m.label);
			else if (m.command === 'error') problems.push(m.message);
		},
	});
	await readyP;
	const {send} = view;

	// a ramp on the left, a flat block and a disc on a grey ground on the right
	const w = 160, h = 120, pic = new Uint8ClampedArray(w * h * 4);
	for (let y = 0; y < h; y++)
		for (let x = 0; x < w; x++) {
			let c = [150, 150, 150];
			if (x < 70) c = [40 + x * 2.5, 60 + y * 0.5, 200 - x];
			else if (x > 100 && y < 40) c = [30, 60, 200];
			else if ((x - 115) ** 2 + (y - 80) ** 2 < 24 ** 2) c = [40, 170, 60];
			pic.set([...c, 255], (y * w + x) * 4);
		}
	await send({command: 'load', image: {data: pic, width: w, height: h}});
	await pause(500);
	await view.page.keyboard.press('Escape');

	// run without its settings (or with ones that are not numbers, or nowhere to go), it is refused
	check(await items.run(view.page, 'trace', {output: 'svg'}) === false && await items.run(view.page, 'trace', {output: 'layers', tolerance: 'big'}) === false
		&& await items.run(view.page, 'trace', {tolerance: 12}) === false, 'a trace run without its settings or output is refused');

	// Trace's settings (gradient regions, ink lines, each a value or off), turned on or off by clicking them, as the kind asks
	const strip = ['Filters', 'Trace'];
	const isOn = async (i: number) => !(await items.faces(view.page, strip))[i].includes('off');
	const settle = async (kind: string) => {
		const want = [kind !== 'lines', kind !== 'shapes'];
		for (const [i, id] of ['Gradient regions', 'Ink lines'].entries())
			if (await isOn(i) !== want[i])
				await items.choose(view.page, [...strip, id]);
	};
	// traced as one of shapes, lines or both, the SVG sent to be saved
	const trace = async (kind: string) => {
		svg = '';
		await settle(kind);
		await items.choose(view.page, [...strip, 'traced, and saved']);
		for (let i = 0; i < 100 && !svg; i++) await pause(100);
		return svg;
	};
	const trip = await items.captions(view.page, strip);
	check(trip.length === 5 && trip[0].startsWith('Gradient regions') && trip[1].startsWith('Ink lines') && trip[2].includes('made of the pixels') && trip[3].includes('traced, and saved') && trip[4].includes('traced, as shape layers'), `Trace's strip is its two settings and where it goes (${trip.join(' | ')})`);
	// drawn again, on nothing (so that a gap between shapes shows)
	const draw = (text: string, w: number, h: number): Promise<number[]> => view.page.evaluate(async (text: string, w: number, h: number) => {
		const img = new Image();
		await new Promise((ok, no) => { img.onload = ok; img.onerror = no; img.src = 'data:image/svg+xml;base64,' + btoa(text); });
		const c = document.createElement('canvas');
		c.width = w; c.height = h;
		const g = c.getContext('2d')!;
		g.drawImage(img, 0, 0);
		return Array.from(g.getImageData(0, 0, w, h).data);
	}, text, w, h);

	// what the busy indication over the picture says, each time it changes ('on Styling 40%', 'off ...')
	const watchBusy = () => view.page.evaluate(`window.busySeen = []; new MutationObserver(() => {
		const b = document.getElementById('busy');
		const seen = b && (b.classList.contains('on') ? 'on ' : 'off ') + b.querySelector('.busy-label').textContent;
		if (seen && seen !== window.busySeen[window.busySeen.length - 1])
			window.busySeen.push(seen);
	}).observe(document.body, {subtree: true, childList: true, characterData: true, attributes: true})` as any);
	const busySeen = (): Promise<string[]> => view.page.evaluate('window.busySeen' as any);
	await watchBusy();
	await trace('shapes');
	{
		const seen = await busySeen(), percents = seen.filter(t => t.startsWith('on Tracing ')).map(t => parseInt(t.slice(11)));
		// (how often it is shown is a slice of work at a time, so a quick trace shows few steps)
		check(seen.includes('on Tracing') && seen.at(-1)!.startsWith('off') && percents.length >= 1 && percents.every((p, i) => p <= 100 && (!i || p >= percents[i - 1])), `tracing is shown as it goes (${percents.join(' ')}), and taken away`);
	}
	check(!!svg, `an SVG is sent (${svg.length} characters)`);
	check(/<svg [^>]*width="160" height="120"/.test(svg), 'it is the size of the picture');
	check(/<linearGradient/.test(svg), `it has gradients (${(svg.match(/<linearGradient/g) || []).length})`);
	const paths = (svg.match(/<path /g) || []).length;
	check(paths >= 3 && paths < 40, `a few paths (${paths})`);
	check(/C[-\d.]+,[-\d.]+,/.test(svg), 'curves are used');

	check(!/stroke="#000"/.test(svg), 'shapes alone have no ink lines');

	// drawn again, how far it is from the picture
	const back = await draw(svg, w, h);
	let gaps = 0;
	for (let i = 3; i < back.length; i += 4)
		if (back[i] < 250)
			gaps++;
	check(gaps === 0, `the shapes leave no gaps between them (${gaps} pixels)`);
	let err = 0, worst = 0;
	for (let i = 0; i < pic.length; i += 4) {
		const e = (Math.abs(back[i] - pic[i]) + Math.abs(back[i + 1] - pic[i + 1]) + Math.abs(back[i + 2] - pic[i + 2])) / 3;
		err += e;
		worst = Math.max(worst, e);
	}
	err /= w * h;
	console.log(`mean error ${err.toFixed(2)} levels, worst ${worst.toFixed(0)}`);
	check(err < 6, `the drawing is close to the picture (${err.toFixed(2)})`);

	// the layers of the picture, and what they make
	const layers = (): Promise<{kind: string, name: string, left: number, top: number, width: number, height: number, blocks: string[]}[]> => view.page.evaluate(`(async () => {
		const {mode} = await import('/out/webview/bitmap/modes.js');
		return (mode.stack?.layers ?? []).map(l => ({kind: l.kind, name: l.name, left: l.left, top: l.top, width: l.image?.width, height: l.image?.height, blocks: Object.keys(l.blocks ?? {})}));
	})()` as any);
	let rid = 100;
	const picture = async (): Promise<number[]> => {
		const id = ++rid;
		const got = new Promise<any>(r => waiting.set(id, r));
		await send({command: 'getTexture', type: 'image/x-rgba', requestId: id});
		return Array.from(new Uint8ClampedArray((await got).data));
	};
	// chosen, and waited for until it is a new edit (undoing makes none)
	const choose = async (ids: string[], label: string) => {
		const before = edits.length;
		await items.choose(view.page, ids);
		for (let i = 0; i < 100 && !(edits.length > before && edits.at(-1) === label); i++) await pause(100);
	};
	const away = (a: number[], b: ArrayLike<number>) => { let e = 0; for (let i = 0; i < a.length; i += 4) e += (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2])) / 3; return e / (a.length / 4); };

	// traced to layers: the picture becomes the background of a shape layer for each region, which make it again
	await settle('shapes');
	await choose([...strip, 'traced, as shape layers'], 'Trace to Layers');
	let made = await layers();
	const shapes = made.filter(l => l.kind === 'shape');
	check(made.length === 5 && made[0].name === 'Background' && shapes.length === 4, `a shape layer for each region over the picture (${made.map(l => l.kind + ' ' + l.name).join(', ')})`);
	check(shapes.every(l => l.blocks.includes('vmsk') && (l.blocks.includes('SoCo') || l.blocks.includes('GdFl')) && l.blocks.includes('vstk')), `each has an outline, a fill and a seam line (${shapes.map(l => l.blocks.join('+')).join(', ')})`);
	check(shapes.filter(l => l.blocks.includes('GdFl')).length >= 2, 'regions with a slope have a gradient fill');
	check(shapes.slice(0, -1).some(l => l.width < w || l.height < h), `a layer's pixels are only of its box (${shapes.map(l => `${l.width}x${l.height}`).join(' ')})`);
	const layered = await picture();
	check(away(layered, pic) < 6, `the layers make the picture again (${away(layered, pic).toFixed(2)} levels)`);
	await send({command: 'undo'});
	await pause(300);
	made = await layers();
	check(made.length === 0 && away(await picture(), pic) === 0, `undone in one, the picture is as it was (${made.length} layers)`);

	// ink: a ring 3 wide and a bar 5 wide, black on white, traced as lines
	const ink = new Uint8ClampedArray(w * h * 4).fill(255);
	for (let y = 0; y < h; y++)
		for (let x = 0; x < w; x++) {
			const r = Math.hypot(x + 0.5 - 50, y + 0.5 - 50);
			if (Math.abs(r - 30) < 1.5 || (y >= 98 && y < 103 && x >= 20 && x < 140))
				ink.fill(0, (y * w + x) * 4, (y * w + x) * 4 + 3);
		}
	await send({command: 'load', image: {data: ink, width: w, height: h}});
	await pause(500);
	await view.page.keyboard.press('Escape');
	await trace('lines');
	const strokes = [...svg.matchAll(/<path d="([^"]*)" stroke-width="([\d.]+)"/g)].map(m => ({d: m[1], w: +m[2]}));
	check(/<g fill="none" stroke="#000"/.test(svg) && !/<linearGradient/.test(svg), 'lines alone are strokes, without shapes');
	check(strokes.length === 2, `a stroke each for the ring and the bar (${strokes.length})`);
	const ring = strokes.find(s => s.d.endsWith('Z')), bar = strokes.find(s => !s.d.endsWith('Z'));
	// (as wide as the ink it is traced from, which the ink filter makes of the 3 drawn: its area round the ring over the ring's length)
	check(await items.run(view.page, 'trace', {output: 'pixels', contrast: 10}), 'the ink made of the pixels');
	await pause(500);
	const filtered = await picture();
	await send({command: 'undo'});
	await pause(300);
	let area = 0;
	for (let y = 0; y < h; y++)
		for (let x = 0; x < w; x++)
			area += +(Math.abs(Math.hypot(x + 0.5 - 50, y + 0.5 - 50) - 30) < 6 && filtered[(y * w + x) * 4] < 128);
	const inkWide = area / (2 * Math.PI * 30);
	check(!!ring && Math.abs(ring.w - inkWide) <= 0.5, `the ring is a closed stroke as wide as its ink (${ring?.w}, the ink ${inkWide.toFixed(2)})`);
	check(!!bar && Math.abs(bar.w - 5) <= 1 && /^M[\d.,]+L[\d.,]+$/.test(bar.d), `the bar is one straight stroke 5 wide (${bar?.w} ${bar?.d})`);
	const drawn = await draw(svg, w, h);
	let both = 0, either = 0;
	for (let i = 0; i < ink.length; i += 4) {
		const a = ink[i] < 128, b = drawn[i + 3] > 128;
		both += +(a && b);
		either += +(a || b);
	}
	check(both / either > 0.75, `the strokes cover the ink (overlap ${(both / either).toFixed(2)})`);

	// to layers: the ink lines of each width are one layer of strokes
	await settle('lines');
	await choose([...strip, 'traced, as shape layers'], 'Trace to Layers');
	made = await layers();
	const inks = made.filter(l => l.name.startsWith('Ink'));
	check(inks.length === 2 && inks.every(l => l.kind === 'shape' && l.blocks.includes('vstk')), `a stroked layer for each width (${made.map(l => l.name).join(', ')})`);
	const inked = await picture();
	let dark = 0, darkInked = 0;
	for (let i = 0; i < ink.length; i += 4)
		if (ink[i] < 128) {
			dark++;
			darkInked += +(inked[i] < 128);
		}
	check(darkInked / dark > 0.8, `the strokes cover the ink (${(darkInked / dark).toFixed(2)})`);
	await send({command: 'undo'});
	await pause(300);

	await trace('both');
	check(/<linearGradient|fill="#/.test(svg) && /stroke="#000"/.test(svg), 'both is shapes and strokes');

	// a setting's wheel goes below its least to off, and from off back to its least; its presets start with off
	const inkItem = [...strip, 'Ink lines'], face = async () => (await items.faces(view.page, strip))[1];
	check((await items.captions(view.page, inkItem))[0].startsWith('Ink lines: how much darker'), 'off is the first preset');
	await items.choose(view.page, [...inkItem, 'in levels 4']);
	await items.turn(view.page, inkItem, -1);
	const least = await face();
	await items.turn(view.page, inkItem, -1);
	const off = await face();
	await items.turn(view.page, inkItem, -1);
	const still = await face();
	await items.turn(view.page, inkItem, 1);
	check(least.includes('>2<') && off.includes('off') && still.includes('off') && (await face()).includes('>2<'), `the wheel takes it 4 → 2 → off → off → 2 (${[least, off, still, await face()].map(f => f.replace(/<[^>]*>/g, ' ').trim()).join(', ')})`);
	check(problems.length === 0, `no problems ${problems.join('; ')}`);
	await view.close?.();
	process.exit(bad ? 1 : 0);
})();
