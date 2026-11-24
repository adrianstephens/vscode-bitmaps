const {openPage, pause} = require('./pagehost');
import * as items from './menuitems';

// An array of slices is shown all at once in a grid (the one with the least of the larger side of the whole), and a volume
// unfolded is drawn on, in the headless Chrome page (npx tsc -b first, then npx ts-node test/slicelayout.ts): the slices' colours
// are where the grid puts them, a press on one chooses it, and the tools see its own pixels; a volume's slices in a grid
// are drawn on only when unfolded, and what is drawn on one is in the volume's pixels.

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

const W = 700, H = 500;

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
	const sliceColour = (i: number) => [30 + 40 * i, 200 - 30 * i, 60 + 20 * i, 255];
	const stack = (w: number, h: number, n: number) => {
		const d = new Uint8ClampedArray(w * h * n * 4);
		for (let i = 0; i < w * h * n; i++)
			d.set(sliceColour(Math.floor(i / (w * h))), i * 4);
		return {data: d, width: w, height: h * n};
	};
	const inPage = (fn: string) => page.evaluate(`(async () => { const {mode} = await import('/out/webview/bitmap/modes.js'); const {float2} = await import('@isopodlabs/maths/vector'); ${fn} })()` as any);
	// the colour on the screen at a point of the 2D view
	const colourAt = async (x: number, y: number) => {
		const buf = await page.screenshot({type: 'png'}) as Uint8Array;
		const png = await page.evaluate(`(async () => { const b = await createImageBitmap(await (await fetch('data:image/png;base64,${Buffer.from(buf).toString('base64')}')).blob()); const c = new OffscreenCanvas(1, 1).getContext('2d'); c.drawImage(b, -${Math.round(x)}, -${Math.round(y)}); return Array.from(c.getImageData(0, 0, 1, 1).data); })()` as any) as number[];
		return png;
	};
	const near = (a: number[], b: number[]) => a.slice(0, 3).every((v, i) => Math.abs(v - b[i]) < 8);
	const screenOf = (x: number, y: number) => inPage(`const p = mode.pan.toScreen(float2(${x}, ${y})); return [p.x, p.y];`) as Promise<number[]>;

	// an array of six slices, 64 x 48, 4 apart: three across and two down is 204 wide, two across and three down is 152, one column is 308
	{
		await send({command: 'load', image: {...stack(64, 48, 6), depth: 6, type: '2d-array'}});
		await pause(700);
		check(await inPage(`return mode.columns`) === 2, `six slices of 64 x 48 are two across (${await inPage('return mode.columns')})`);
		check(await inPage(`return mode.pan.width + 'x' + mode.pan.height`) === '132x152', `the view is as big as the grid with its gaps (${await inPage('return mode.pan.width + "x" + mode.pan.height')})`);
		for (const i of [0, 3, 5]) {
			const [x, y] = await screenOf((i % 2) * 68 + 20, Math.floor(i / 2) * 52 + 20);
			check(near(await colourAt(x, y), sliceColour(i)), `slice ${i} is shown where the grid has it (${await colourAt(x, y)})`);
		}
		// the gaps are no slice, and show the background, not a slice's colour
		check(await inPage(`return mode.sliceAt(float2(66, 20))`) === undefined && await inPage(`return mode.sliceAt(float2(20, 50))`) === undefined, 'a gap is no slice');
		{
			const [x, y] = await screenOf(66, 20), c = await colourAt(x, y);
			check(!near(c, sliceColour(0)) && !near(c, sliceColour(1)), `a gap shows the background (${c})`);
		}
		const [x3, y3] = await screenOf(68 + 10, 52 + 10);
		await page.mouse.click(x3, y3);
		await pause(200);
		check(await inPage(`return mode.currentSlice()`) === 3, 'a press on a slice chooses it');
		const back = await inPage(`const p = mode.toImage(${x3}, ${y3}); return [p.x, p.y];`);
		check(Math.abs(back[0] - 10) < 1 && Math.abs(back[1] - 10) < 1, `the tools see its own pixels (${back})`);
		const there = await inPage(`const p = mode.toScreen(float2(10, 10)); return [p.x, p.y];`);
		check(Math.abs(there[0] - x3) < 1 && Math.abs(there[1] - y3) < 1, `and put them back (${there})`);
	}

	// a single slice is not a grid
	{
		await send({command: 'load', image: {...stack(64, 48, 1), depth: 1, type: '2d-array'}});
		await pause(500);
		check(await inPage(`return mode.columns`) === 1, 'one slice is one column');
	}

	// a volume: not drawn on in 3D, drawn on unfolded
	{
		await send({command: 'load', image: {...stack(32, 24, 4), depth: 4, type: '3d'}});
		await pause(700);
		const enabled = () => page.$eval('#paint', (e: any) => !e.classList.contains('hidden'));
		check(!await enabled(), 'a volume in 3D is not drawn on');
		await inPage(`mode.pan.reset(); mode.unfold(true);`);		// (as the menu does it)
		await pause(800);
		let was = '';
		for (let n = 0; n < 10; n++) {		// (the view's zoom is let to settle)
			const now = await inPage(`return mode.pan.scale + ' ' + mode.pan.offset.x + ' ' + mode.pan.offset.y`);
			if (now === was)
				break;
			was = now;
			await pause(300);
		}
		check(await enabled(), 'unfolded, it is');
		check(await inPage(`return mode.columns`) === 2, 'its slices are in a grid, like an array\'s');
		const [x, y] = await screenOf(10, 26 + 5);
		await page.mouse.click(x, y);
		await pause(200);
		check(await inPage(`return mode.currentSlice ? 0 : mode.layers.indexOf(mode.layer)`) === 2, 'a press chooses the slice it is on');
		const back = await inPage(`const p = mode.toImage(${x}, ${y}); return [p.x, p.y];`);
		check(Math.abs(back[0] - 10) < 1 && Math.abs(back[1] - 5) < 1, `the tools see the slice's pixels (${back})`);
		// what is drawn on a slice is in the volume's pixels, and on the screen
		await inPage(`const l = mode.layer; for (let i = 0; i < l.width * 3; i++) l.data.set([255, 0, 255, 255], i * 4); mode.changed(l);`);
		await pause(200);
		const [x2, y2] = await screenOf(5, 26 + 1.5);
		check(near(await colourAt(x2, y2), [255, 0, 255, 255]), `a change to a slice shows (${await colourAt(x2, y2)})`);
		const atlas = await inPage(`return Array.from(mode.image.data.subarray(32 * 24 * 2 * 4, 32 * 24 * 2 * 4 + 4));`);
		check(atlas.join() === '255,0,255,255', `and is in the volume's pixels (${atlas})`);
		await inPage(`mode.unfold(false);`);
		await pause(800);
		check(!await enabled(), 'folded again, it is not drawn on');
	}

	// a cubemap: the face drawn on is outlined, unfolded and in 3D, as an array's slice is
	{
		const S = 64, faceColour = (i: number) => [40 + 30 * i, 120 - 15 * i, 30, 255];
		const d = new Uint8ClampedArray(S * S * 6 * 4);
		for (let i = 0; i < S * S * 6; i++)
			d.set(faceColour(Math.floor(i / (S * S))), i * 4);
		await send({command: 'load', image: {data: d, width: S, height: S * 6, type: 'cube'}});
		await pause(800);
		const shot = process.env.SHOTS;
		if (shot)
			await page.screenshot({path: `${shot}/cube3d.png`});
		await inPage(`mode.unfold(true);`);
		await pause(1200);
		if (shot)
			await page.screenshot({path: `${shot}/cubeflat.png`});
		const blue = (c: number[]) => c[2] > 150;
		// just inside a face's left edge, and its middle (the faces' cells: +X at 2,1 and +Z at 1,1)
		const edgeOf = async (cx: number, cy: number) => { const [x, y] = await screenOf(cx * S, cy * S + S / 2); return colourAt(x + 0.4, y); };	// (the first pixel in: at a scale of 1 the outline is one pixel wide)
		const middleOf = async (cx: number, cy: number) => { const [x, y] = await screenOf(cx * S + S / 2, cy * S + S / 2); return colourAt(x, y); };
		check(await inPage(`return mode.face`) === 0, 'the first face is the one drawn on');
		check(blue(await edgeOf(2, 1)), `its edge is outlined (${await edgeOf(2, 1)})`);
		check(near(await middleOf(2, 1), faceColour(0)), `but not its middle (${await middleOf(2, 1)})`);
		check(!blue(await edgeOf(1, 1)), `another face is not outlined (${await edgeOf(1, 1)})`);
		const [x, y] = await screenOf(S * 1.5, S * 1.5);
		await page.mouse.click(x, y);
		await pause(200);
		check(await inPage(`return mode.face`) === 4, 'a press on +Z chooses it');
		check(blue(await edgeOf(1, 1)) && !blue(await edgeOf(2, 1)), `and the outline goes with it (${await edgeOf(1, 1)} / ${await edgeOf(2, 1)})`);

		// A stroke goes on to a face whose cell is beside its own, which is the face joined to it there; not to one it comes to across
		// a gap (+Y's right edge is joined to +X's top, which is not beside it unfolded): it would jump to where the pointer is on that one
		await items.choose(page, ['Paint', 'Pencil']);
		await page.keyboard.press('d');		// (black)
		const facePixel = (face: number, x: number, y: number) => inPage(`return Array.from(mode.layers[${face}].data.subarray(${(y * S + x) * 4}, ${(y * S + x) * 4 + 4}))`) as Promise<number[]>;
		const stroke = async (points: [number, number][]) => {
			const at = await Promise.all(points.map(([x, y]) => screenOf(x, y)));
			await page.mouse.move(at[0][0], at[0][1]);
			await page.mouse.down();
			for (const [x, y] of at.slice(1))
				await page.mouse.move(x, y, {steps: 12});
			await page.mouse.up();
			await pause(200);
		};
		// (a press on a face chooses it: the stroke begins there, whichever face was chosen before; here -Z, not beside +Y)
		await inPage(`mode.selectFace(5);`);
		await stroke([[S + 40, 20], [2 * S + 20, 20], [2 * S + 20, S + 40]]);	// on +Y, across the empty cell beside it, down into +X's
		check(await inPage(`return mode.face`) === 2, `across a gap, it stays on the face it was on (${await inPage('return mode.face')})`);
		check(near(await facePixel(2, 50, 20), [0, 0, 0, 255]), `which is the face it began on (${await facePixel(2, 50, 20)})`);
		check(near(await facePixel(0, 20, 40), faceColour(0)), `and does not jump to the pointer on the other (${await facePixel(0, 20, 40)})`);
		const inked = (face: number) => inPage(`const d = mode.layers[${face}].data; let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] < 30) n++; return n;`) as Promise<number>;
		check(await inked(0) === 0, `nor spill on to it, which is not drawn beside it (${await inked(0)} pixels)`);
		await stroke([[S + 40, S + 32], [2 * S + 30, S + 32]]);					// from +Z into +X, beside it
		check(await inPage(`return mode.face`) === 0, `beside it, it goes on to the next face (${await inPage('return mode.face')})`);
		check(near(await facePixel(4, 40, 32), [0, 0, 0, 255]) && near(await facePixel(0, 30, 32), [0, 0, 0, 255]),
			`and draws on both (${await facePixel(4, 40, 32)} / ${await facePixel(0, 30, 32)})`);

		// in 3D, a stroke begins where it is pressed, on the face there, whichever face was chosen
		await inPage(`mode.unfold(false);`);
		await pause(1500);
		const [cx, cy] = [W / 2 - 20, H / 2 - 20];
		const under = await inPage(`const h = mode.faceAt(${cx}, ${cy}); return h && [h.face, Math.floor(h.u * ${S}), Math.floor(h.v * ${S})];`) as number[];
		const other = (under[0] + 1) % 6;
		await inPage(`mode.face = ${other}; mode.setSlice(mode.layers[${other}]);`);
		const before = await inked(other);
		await page.mouse.move(cx, cy);
		await page.mouse.down();
		await page.mouse.move(cx + 6, cy, {steps: 4});
		await page.mouse.up();
		await pause(200);
		check(await inPage(`return mode.face`) === under[0], `in 3D, a press chooses the face under it (${await inPage('return mode.face')}, ${under[0]})`);
		check(near(await facePixel(under[0], under[1], under[2]), [0, 0, 0, 255]), `and the stroke begins there (${await facePixel(under[0], under[1], under[2])} at ${under})`);
		check(await inked(other) === before, `not on the face chosen before (${await inked(other) - before} more pixels)`);
	}

	check(problems.length === 0, `no problems (${problems.join('; ')})`);
	await view.close();
	console.log(bad ? `${bad} FAILED` : 'all ok');
	process.exit(bad ? 1 : 0);
})();
