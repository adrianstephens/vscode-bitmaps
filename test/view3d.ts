const {openPage, pause} = require('./pagehost');
import * as items from './menuitems';

// The 3D view's two settings together, in the bitmap viewer's page, in headless Chrome (npx tsc -b first, then
// npx ts-node -O '{"lib":["es2022","dom"]}' test/view3d.ts): a picture of a red left half and a blue right half whose depth has a near disc
// in the middle, under a green square with no depth of its own. It opens together (it has a depth), front on; spread, the camera goes to
// the posed side view and each layer is a sheet of its own, the picture's sheet standing out by its depth; a press on the other sheet
// chooses it, and a stroke on the current one paints it, where it lies in the stack; put together again the camera comes back to the front,
// unless the user moved it. A picture without a depth opens spread, and an array's slices spread and come together, with no relief offered.

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

const W = 200, H = 200;
const RED = (p: number[]) => p[0] > 150 && p[1] < 80 && p[2] < 80, BLUE = (p: number[]) => p[2] > 150 && p[0] < 80 && p[1] < 80;
const GREEN = (p: number[]) => p[1] > 150 && p[0] < 80 && p[2] < 80;

(async () => {
	const problems: string[] = [];
	let ready!: () => void;
	const readyP = new Promise<void>(r => ready = r);
	const view = await openPage({
		script: 'bitmap/bitmap.js', width: 700, height: 700, bitmap: true,
		problems: (m: string) => m.includes('HALF_FLOAT') || m.includes('willReadFrequently') || m.includes('GPU stall') || problems.push(m),
		host: (m: any) => m.command === 'ready' ? ready() : m.command === 'error' && problems.push(m.message),
	});
	await readyP;
	const {page, send} = view;
	const inPage = (fn: string): Promise<any> => page.evaluate(`(async () => { const {mode} = await import('/out/webview/bitmap/modes.js'); ${fn} })()` as any);
	const whites = (layer: number): Promise<number> => inPage(`const d = mode.stack.layers[${layer}].image.data; let n = 0; for (let i = 0; i < d.length; i += 4) n += d[i] > 230 && d[i + 1] > 230 && d[i + 2] > 230 ? 1 : 0; return n`);
	const spreading = (): Promise<boolean> => inPage(`return mode.view3d.spreading`);
	const front = (): Promise<boolean> => inPage(`const b = mode.view3d.navigation.basis; return Math.abs(b.x.x - 1) < 1e-6 && Math.abs(b.y.y + 1) < 1e-6`);
	const current = (): Promise<string> => inPage(`return mode.layer.name`);
	const settle = () => pause(600);		// (it opens, or spreads, over a quarter of a second)
	// a point of the window (client pixels) where a test holds, on a grid over it: the one nearest the middle of where it does (away from the
	// sheets' corners, where the handle that moves them comes up)
	const findPoint = (test: string): Promise<[number, number] | undefined> => inPage(`
		const r = document.getElementById('viewport').getBoundingClientRect(), v = mode.view3d, found = [];
		for (let y = r.top + 10; y < r.bottom; y += 10)
			for (let x = r.left + 10; x < r.right; x += 10)
				if (${test})
					found.push([x, y]);
		if (!found.length)
			return undefined;
		const mx = found.reduce((a, p) => a + p[0], 0) / found.length, my = found.reduce((a, p) => a + p[1], 0) / found.length;
		return found.reduce((a, p) => Math.hypot(p[0] - mx, p[1] - my) < Math.hypot(a[0] - mx, a[1] - my) ? p : a);`);

	const colour = new Uint8ClampedArray(W * H * 4), near = new Float32Array(W * H), square = new Uint8ClampedArray(60 * 60 * 4);
	for (let y = 0; y < H; y++)
		for (let x = 0; x < W; x++) {
			colour.set(x < W / 2 ? [220, 30, 30, 255] : [30, 30, 220, 255], (y * W + x) * 4);
			near[y * W + x] = Math.hypot(x - 100, y - 100) < 40 ? 1 : 0;
		}
	for (let i = 0; i < 60 * 60; i++)
		square.set([30, 200, 30, 255], i * 4);
	await send({command: 'load', image: {data: colour, width: W, height: H, layers: [
		{name: 'Back', left: 0, top: 0, width: W, height: H, opacity: 1, visible: true, blend: 'norm', data: colour, nearness: near},
		{name: 'Top', left: 130, top: 10, width: 60, height: 60, opacity: 1, visible: true, blend: 'norm', data: square},
	]}});
	await settle();

	// together, front on: the picture with a depth, as the layers compose it
	await items.choose(page, ['View', '3D view']);
	await settle();
	check(await items.active(page, ['View', '3D view']) && !await spreading() && await front(), 'a picture with a depth opens together, front on');
	const captions = await items.captions(page, ['View', '3D view']);
	check(['spread', 'How far the nearest', 'Stereo'].every(c => captions.some(k => k.includes(c))), `its strip has the spread, the relief and stereo (${captions.map(c => c.split(/[:;(]/)[0]).join(' | ')})`);
	const together = await view.shot('view3d-together');
	check(together.count(RED) > 5000 && together.count(BLUE) > 5000 && together.count(GREEN) > 1000, 'it shows the picture, square and all');

	// spread: the camera goes to the side, the layers are sheets apart
	await items.choose(page, ['View', '3D view', 'spread']);
	await settle();
	check(await spreading() && !await front(), 'spread, the camera goes to the side');
	check(await inPage(`return mode.view3d.frames.filter(f => f?.length === 4).length`) === 2, 'and each layer is a sheet of its own');
	const spread = await view.shot('view3d-spread');
	check(spread.count(RED) > 2000 && spread.count(BLUE) > 2000 && spread.count(GREEN) > 300, 'the sheets show their layers');

	// the picture's sheet stands out by its depth: with almost no relief, what is seen moves
	await inPage(`mode.view3d.relief = 0.01; mode.redraw();`);
	await pause(200);
	const flat = await view.shot('view3d-spread-flat');
	let moved = 0;
	for (let y = 0; y < spread.height; y += 2)
		for (let x = 0; x < spread.width; x += 2)
			moved += spread.at(x, y).some((c: number, k: number) => Math.abs(c - flat.at(x, y)[k]) > 60) ? 1 : 0;
	check(moved > 500, `spread, a sheet still stands out by its depth (${moved} pixels of four change without it)`);
	await inPage(`mode.view3d.relief = 0.3; mode.redraw();`);
	await pause(200);

	// a stroke with the brush where the square's sheet is not but the picture's is chooses the picture's (the square's is current), and paints nothing
	check(await current() === 'Top', 'the top layer is the current one');
	await page.keyboard.press('x');		// (white to paint with)
	await page.keyboard.press('b');
	const other = await findPoint(`v.choosable({clientX: x, clientY: y})`);
	check(!!other, 'there is a place where only the picture\'s sheet is');
	if (other) {
		await page.mouse.click(...other);
		await pause(300);
		check(await current() === 'Back', `a click there chooses it (${await current()})`);
		check(await whites(0) === 0 && await whites(1) === 0, 'and paints nothing');
	}

	// on the current sheet, a stroke paints it, where it lies in the stack; and the window's points and the picture's go both ways there
	let worst = 0;
	for (const [x, y] of [[20, 20], [100, 100], [80, 110], [150, 30], [180, 170]]) {
		const s = await inPage(`const p = mode.toScreen({x: ${x + 0.5}, y: ${y + 0.5}}); return [p.x, p.y]`);
		const p = await inPage(`const c = document.getElementById('viewport'), r = c.getBoundingClientRect(), d = c.width / r.width; const p = mode.toImage(r.left + ${s[0]} / d, r.top + ${s[1]} / d); return [p.x, p.y]`);
		worst = Math.max(worst, Math.hypot(p[0] - x - 0.5, p[1] - y - 0.5));
	}
	check(worst < 1, `spread, a point of the current sheet is found again where it is seen (off by at most ${worst.toFixed(2)})`);
	const on = await findPoint(`!v.choosable({clientX: x, clientY: y}) && !!v.hit(x, y, mode.toolDepth())`);
	check(!!on, 'there is a place on the current sheet');
	if (on) {
		await page.mouse.move(...on);
		await page.mouse.down();
		await page.mouse.move(on[0] + 30, on[1], {steps: 6});
		await page.mouse.up();
		await pause(300);
		check(await whites(0) > 20 && await whites(1) === 0, `a stroke on it paints it (${await whites(0)} pixels), not the other layer`);
		check(await spreading() && await current() === 'Back', 'and the view stays as it was');
		await send({command: 'undo'});
		await pause(300);
	}

	// together again: the camera comes back to the front, the user not having moved it
	await items.choose(page, ['View', '3D view', 'spread']);
	await settle();
	check(!await spreading() && await front(), 'together again, the camera is back in front');
	// spread, then the camera moved (the wheel): together, it is left where it is
	await items.choose(page, ['View', '3D view', 'spread']);
	await settle();
	await page.mouse.move(350, 350);
	await page.mouse.wheel({deltaY: -120});
	await pause(200);
	await items.choose(page, ['View', '3D view', 'spread']);
	await settle();
	check(!await spreading() && !await front(), 'the camera moved, together it stays where the user put it');
	await page.keyboard.press('Escape');
	await settle();
	check(!await items.active(page, ['View', '3D view']), 'Escape puts it away');

	// no depth: it opens spread, with no relief to set
	await send({command: 'load', image: {data: colour, width: W, height: H, layers: [
		{name: 'Back', left: 0, top: 0, width: W, height: H, opacity: 1, visible: true, blend: 'norm', data: colour},
		{name: 'Top', left: 130, top: 10, width: 60, height: 60, opacity: 1, visible: true, blend: 'norm', data: square},
	]}});
	await settle();
	await items.choose(page, ['View', '3D view']);
	await settle();
	check(await spreading(), 'a picture without a depth opens spread');
	const plain = await items.captions(page, ['View', '3D view']);
	check(!plain.some(c => c.includes('How far the nearest') || c.includes('Stereo')), `with no relief or stereo to set (${plain.map(c => c.split(/[:;(]/)[0]).join(' | ')})`);
	await items.choose(page, ['View', '3D view', 'spread']);
	await settle();
	const composed = await view.shot('view3d-plain-together');
	check(!await spreading() && await front() && composed.count(GREEN) > 1000 && composed.count(RED) > 5000, 'together, it is the picture front on');

	// an array's slices spread and come together
	const slices = new Uint8ClampedArray(64 * 48 * 3 * 4);
	for (let i = 0; i < 64 * 48 * 3; i++)
		slices.set(i < 64 * 48 ? [220, 30, 30, 255] : i < 64 * 48 * 2 ? [30, 200, 30, 255] : [30, 30, 220, 255], i * 4);
	await send({command: 'load', image: {data: slices, width: 64, height: 48 * 3, depth: 3, type: '2d-array'}});
	await settle();
	await items.choose(page, ['View', '3D view']);
	await settle();
	const fanned = await view.shot('view3d-array');
	check(await spreading() && fanned.count(RED) > 200 && fanned.count(GREEN) > 200 && fanned.count(BLUE) > 200, 'an array opens spread, its slices each a sheet');
	check(!(await items.captions(page, ['View', '3D view'])).some(c => c.includes('How far the nearest')), 'with no relief to set');
	await items.choose(page, ['View', '3D view', 'spread']);
	await settle();
	check(!await spreading() && await front(), 'together, its slices lie in front');

	check(!problems.length, `nothing is reported${problems.length ? ': ' + problems.join('; ') : ''}`);
	await view.close();
	process.exit(bad ? 1 : 0);
})();
