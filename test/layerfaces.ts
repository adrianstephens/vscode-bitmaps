const {openPage, pause} = require('./pagehost');
import * as items from './menuitems';

// The layers' icons in the layer strip of the bitmap viewer's page, in headless Chrome (npx tsc -b first, then
// TS_NODE_TRANSPILE_ONLY=1 npx ts-node test/layerfaces.ts): a layer is what it draws itself (a fill its colour or gradient) where its
// masks leave it, with its kind's icon at the corner and a mask badge. An adjustment draws nothing: it is its icon, until it has a
// colour (a colorizing hue/saturation) or a mask that hides some of it; then it is a picture of that colour (or of the mask's grey)
// where the mask leaves it, with its icon at the corner and no mask badge.

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

const W = 700, H = 700;

(async () => {
	const problems: string[] = [], waiting = new Map<number, (r: any) => void>();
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

	const w = 100, h = 80;
	const white = new Uint8ClampedArray(w * h * 4).fill(255);
	const back = {name: 'back', left: 0, top: 0, width: w, height: h, opacity: 1, visible: true, blend: 'norm', data: white};
	await send({command: 'load', image: {data: white, width: w, height: h, layers: [back]}});
	await pause(700);

	// the layers' faces by name (the strip has more than the layers: those are the layers' names)
	const faces = async () => {
		const [captions, all] = [await items.captions(page, ['Layer']), await items.faces(page, ['Layer'])];
		return Object.fromEntries(captions.map((c, i) => [c, all[i]]).filter(([c]) => !/^(New |Merge |Layer comps)/.test(c)));
	};
	const imgs = (face: string) => face.split('<img').length - 1;
	const kind = (face: string) => face.includes('<svg') && /<svg[^>]*left:-3px/.test(face);
	// the main picture's pixels a quarter and three quarters across, halfway down, as r,g,b,a
	const look = (face: string): Promise<string[]> => page.evaluate(`(async src => {
		const i = new Image();
		i.src = src;
		await i.decode();
		const c = document.createElement('canvas');
		c.width = i.width;
		c.height = i.height;
		const x = c.getContext('2d');
		x.drawImage(i, 0, 0);
		const at = u => Array.from(x.getImageData(Math.floor(u * i.width), i.height >> 1, 1, 1).data).join();
		return [at(0.25), at(0.75)];
	})(${JSON.stringify(/class="cascade-thumb"[^>]*src="([^"]+)"/.exec(face)?.[1] ?? '')})`);

	// made from the menu: a hue/saturation, a solid colour fill, an invert and a text layer
	for (const kind of ['Hue/Saturation', 'Solid Colour', 'Gradient', 'Invert']) {
		await items.choose(page, ['Layer', 'New adjustment layer', kind]);
		await pause(300);
	}
	await items.choose(page, ['Layer', 'New text layer']);
	await pause(400);
	await page.keyboard.press('Escape');
	await pause(200);

	let f = await faces();
	const made = (await raw()).layers;
	const named = (key: string) => made.find((l: any) => l.blocks?.[key]);
	const [hue, soco, gradient, nvrt, text] = ['hue2', 'SoCo', 'GdFl', 'nvrt', 'TySh'].map(named);
	check(!!hue && !!soco && !!gradient && !!nvrt && !!text, `the layers are made (${made.map((l: any) => l.name)})`);

	check(imgs(f[hue.name]) === 0 && f[hue.name].includes('<svg') && !kind(f[hue.name]), `a hue/saturation with no mask is its icon (${f[hue.name].slice(0, 60)})`);
	check(imgs(f[nvrt.name]) === 0 && !kind(f[nvrt.name]), 'and so is an invert');
	const solid = await look(f[soco.name]);
	check(imgs(f[soco.name]) === 1 && kind(f[soco.name]) && solid.every(p => p === '255,255,255,255'), `a solid fill with no mask is its colour all over, with its icon (${solid.join(' ')})`);
	const grad = await look(f[gradient.name]);
	check(f[gradient.name].includes('cascade-thumb') && kind(f[gradient.name]) && grad.every(p => p.endsWith(',255')),
		`a gradient fill with no mask is its gradient as it is drawn, with its icon (${grad.join(' ')})`);
	check(imgs(f[text.name]) === 1 && kind(f[text.name]) && f[text.name].includes('M3 4V3H13V4'), 'a text layer is its picture with a T at the corner');
	check(imgs(f.back) === 1 && !kind(f.back), 'a layer of pixels is its picture alone');

	// again, with colours and masks: the left half hidden
	const leftHidden = {left: 0, top: 0, width: w / 2, height: h, default: 255, disabled: false, inverted: false, data: new Uint8ClampedArray(w / 2 * h)};
	const colorized = {...hue.blocks, hue2: {...hue.blocks.hue2, colorize: true, colorization: {hue: 120, saturation: 100, lightness: 0}}};
	const adj = (name: string, blocks: any, more = {}) => ({name, left: 0, top: 0, width: 0, height: 0, opacity: 1, visible: true, blend: 'norm', data: new Uint8ClampedArray(0), blocks, ...more});
	await send({command: 'load', image: {data: white, width: w, height: h, layers: [
		back,
		adj('green', colorized),
		adj('green masked', colorized, {mask: leftHidden}),
		adj('invert masked', nvrt.blocks, {mask: leftHidden}),
		adj('invert off', nvrt.blocks, {mask: {...leftHidden, disabled: true}}),
		adj('fill masked', soco.blocks, {mask: leftHidden}),
		adj('gradient masked', gradient.blocks, {mask: leftHidden}),
	]}});
	await pause(700);
	f = await faces();

	const GREEN = '0,255,0,255', CLEAR = (s: string) => s.endsWith(',0');
	let p = await look(f.green);
	check(p.join(' ') === `${GREEN} ${GREEN}` && kind(f.green) && imgs(f.green) === 1, `a colorize with no mask is its colour all over, with its icon (${p.join(' ')})`);
	p = await look(f['green masked']);
	check(CLEAR(p[0]) && p[1] === GREEN && kind(f['green masked']) && imgs(f['green masked']) === 1,
		`masked, it is its colour where the mask leaves it and clear where it hides, with no mask badge (${p.join(' ')}, ${imgs(f['green masked'])} pictures)`);
	p = await look(f['invert masked']);
	check(p.join(' ') === '0,0,0,255 255,255,255,255' && kind(f['invert masked']) && imgs(f['invert masked']) === 1, `an invert with a mask is the mask's grey, with its icon (${p.join(' ')})`);
	check(imgs(f['invert off']) === 1 && !kind(f['invert off']) && !f['invert off'].includes('cascade-thumb'), 'with its mask off, it is its icon with the mask badge');
	p = await look(f['fill masked']);
	check(CLEAR(p[0]) && p[1] === '255,255,255,255' && kind(f['fill masked']) && imgs(f['fill masked']) === 2, `a fill with a mask is its fill where the mask leaves it, with its icon and the mask badge (${p.join(' ')})`);

	p = await look(f['gradient masked']);
	check(CLEAR(p[0]) && p[1].endsWith(',255') && kind(f['gradient masked']) && imgs(f['gradient masked']) === 2, `and so is a gradient fill (${p.join(' ')})`);

	check(!problems.length, `no problems in the page (${problems.slice(0, 3).join(' | ')})`);
	console.log(bad ? `${bad} failed` : 'all passed');
	await view.close();
	process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
