// The icon menu (cascade.ts) drawn as glass (GlassBackdrop in glass.ts, assets/glass.frag) over a picture, in headless Chrome: the glass
// is where the icons are, also while they are magnified; what shows through it is the picture behind (red on one side, blue on the
// other); and nothing is drawn away from the icons. The picture is a WebGL canvas, taken by the glass when the page says it has drawn
// it (openBackdrop.draw(), as the viewers call it from their draw): here it keeps its buffer, so it can say so at any time.
// Run: npx tsc -b, then npx ts-node -T test/cascadeglass.ts
const fs = require('fs');
const {openPage, pause} = require('./pagehost');
let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };
const shaders = {vert: fs.readFileSync(__dirname + '/../assets/glass.vert', 'utf8'), frag: fs.readFileSync(__dirname + '/../assets/glass.frag', 'utf8')};

(async () => {
	const view = await openPage({modules: {c: 'common/cascade.js', g: 'common/glass.js'}}), {page} = view;

	await page.evaluate((shaders: any) => {
		const w = window as any;
		const stage = document.createElement('div');
		Object.assign(stage.style, {position: 'absolute', left: '0', top: '0', width: '400px', height: '300px'});
		const picture = document.createElement('canvas');
		picture.width = 400; picture.height = 300;
		Object.assign(picture.style, {position: 'absolute', inset: '0', width: '400px', height: '300px'});
		const gl = picture.getContext('webgl2', {preserveDrawingBuffer: true})!;
		gl.enable(gl.SCISSOR_TEST);
		gl.scissor(0, 0, 200, 300);		gl.clearColor(1, 0, 0, 1);	gl.clear(gl.COLOR_BUFFER_BIT);
		gl.scissor(200, 0, 200, 300);	gl.clearColor(0, 0, 1, 1);	gl.clear(gl.COLOR_BUFFER_BIT);
		stage.append(picture);
		document.body.append(stage);

		const icon = '<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>';
		const items = [0, 1, 2, 3, 4, 5].map(i => ({id: 'i' + i, face: () => w.c.svgFace(icon), caption: () => 'I' + i, select: () => {}}));
		w.menu = new w.c.Cascade(stage, () => items);
		w.menu.backdrop = new w.g.GlassBackdrop(picture, async () => shaders);
		w.menu.setOptions({size: 32, magnify: 1.6, glass: true});
		w.stage = stage;
	}, shaders);

	// What is on the screen with the picture and the icons' faces hidden, so only the glass is left, on black (its shadow is black): read
	// back from a screenshot, as the glass canvas does not keep its own buffer. The buttons are in the stage's CSS pixels.
	const snapshot = async () => {
		await page.evaluate(() => {
			if (!document.getElementById('hide')) {
				const st = document.createElement('style');
				st.id = 'hide';
				st.textContent = '.cascade-button svg, .cascade-caption { visibility: hidden !important } body { background: #000 }';
				document.head.append(st);
			}
			((window as any).stage.querySelector('canvas') as HTMLElement).style.visibility = 'hidden';
		});
		const png = await page.screenshot({encoding: 'base64', clip: {x: 0, y: 0, width: 400, height: 300}});
		const result = await page.evaluate(async (png: string) => {
			const img = new Image();
			img.src = 'data:image/png;base64,' + png;
			await img.decode();
			const copy = document.createElement('canvas');
			copy.width = img.width; copy.height = img.height;
			const ctx = copy.getContext('2d', {willReadFrequently: true})!;
			ctx.drawImage(img, 0, 0);
			const {data, width, height} = ctx.getImageData(0, 0, copy.width, copy.height);
			const k = width / 400;
			const at = (x: number, y: number) => { const i = (Math.round(y * k) * width + Math.round(x * k)) * 4; return [data[i], data[i + 1], data[i + 2]]; };
			const lit = (x: number, y: number) => { const i = (y * width + x) * 4; return data[i] + data[i + 1] + data[i + 2] > 120; };
			const stage = document.querySelector('.cascade')!.getBoundingClientRect();
			const boxes = Array.from(document.querySelectorAll('.cascade-button')).map(b => {
				const r = b.getBoundingClientRect(), x0 = r.left - stage.left, y0 = r.top - stage.top;
				let a = 1e9, c = -1, d = 1e9, e = -1;
				for (let y = Math.max(0, Math.floor((y0 - 2) * k)); y < Math.min(height, Math.ceil((y0 + r.height + 2) * k)); y++)
					for (let x = Math.max(0, Math.floor((x0 - 2) * k)); x < Math.min(width, Math.ceil((x0 + r.width + 2) * k)); x++)
						if (lit(x, y)) { a = Math.min(a, x); c = Math.max(c, x); d = Math.min(d, y); e = Math.max(e, y); }
				return {rect: {x: x0, y: y0, w: r.width, h: r.height}, glass: {x: a / k, y: d / k, w: (c + 1 - a) / k, h: (e + 1 - d) / k}, mid: at(x0 + r.width / 2, y0 + r.height / 2)};
			});
			return {boxes, corner: at(5, 5), cascadeClass: document.querySelector('.cascade')!.className};
		}, png);
		return result;
	};

	// the menu opened, and the picture drawn as the page draws it then
	const open = (x: number, y: number) => page.evaluate((x: number, y: number) => {
		const menu = (window as any).menu;
		menu.open(x, y);
		menu.openBackdrop?.draw();
	}, x, y);

	// open over the red half, near the left of the strip (once the glass is made: setOptions began it)
	await pause(300);
	await page.mouse.move(60, 40);
	await open(60, 40);
	await pause(500);
	let s: any = await snapshot();
	check(!!s && /glass/.test(s.cascadeClass), `the menu is drawn as glass (${s?.cascadeClass})`);
	check(s.corner.every((v: number) => v === 0), `nothing is drawn away from the icons (${s.corner})`);
	const worst = (s: any) => Math.max(...s.boxes.map((b: any) => Math.max(Math.abs(b.glass.x - b.rect.x), Math.abs(b.glass.y - b.rect.y), Math.abs(b.glass.w - b.rect.w), Math.abs(b.glass.h - b.rect.h))));
	check(worst(s) < 1.5, `the glass is where the icons are (worst edge ${worst(s).toFixed(2)}px)`);
	check(s.boxes.every((b: any) => b.mid[0] > b.mid[2] + 40), `over red the glass is red (${s.boxes.map((b: any) => b.mid.slice(0, 3)).join(' | ')})`);

	// magnified: the pointer along the strip
	await page.mouse.move(60, 40 + 32 * 2.5, {steps: 8});
	await pause(500);
	s = await snapshot();
	const grown = Math.max(...s.boxes.map((b: any) => b.rect.w));
	check(grown > 40, `an icon is magnified (${grown.toFixed(1)}px wide)`);
	check(worst(s) < 1.5, `the glass follows them as they grow (worst edge ${worst(s).toFixed(2)}px)`);

	// over the blue half
	await page.evaluate(() => (window as any).menu.close());
	await pause(100);
	await open(330, 40);
	await pause(500);
	s = await snapshot();
	check(s.boxes.every((b: any) => b.mid[2] > b.mid[0] + 40), `over blue the glass is blue (${s.boxes.map((b: any) => b.mid.slice(0, 3)).join(' | ')})`);

	await page.evaluate(() => (window as any).menu.close());
	await pause(100);
	s = await snapshot();
	check(!/glass/.test(s.cascadeClass) && s.boxes.length === 0, 'closing clears the glass');

	await view.close();
	console.log(bad ? `${bad} FAILED` : 'all ok');
	process.exit(bad ? 1 : 0);
})();
