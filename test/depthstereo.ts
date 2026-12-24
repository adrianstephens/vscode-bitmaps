const {openPage, pause} = require('./pagehost');
import * as items from './menuitems';

// A stereo pair from a picture's depth, in the bitmap viewer's page, in headless Chrome (npx tsc -b first, then npx ts-node test/depthstereo.ts):
// a picture of a red left half and a blue right half with a green disc in the middle, whose depth has the disc near and all else far. With the
// eyes no distance apart each eye sees the picture; apart, the farthest is seen `separation` of the width further apart than the nearest, and
// the depth in focus not apart at all; what the disc hides from one eye is filled (the picture stretched); and each output is a picture of its
// own: an anaglyph, a magic eye (its dots repeated closer together on the disc, or a pattern taken from the clipboard, tiled), and the pair
// side by side (crossed, the right eye's first).
// View > Depth view > Stereo, and its settings, show it in place of the picture until the pointer leaves them (the eyes in turn, or the anaglyph or
// magic eye where that output is pointed at); only an output makes it, and the picture itself is left as it was.

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

const W = 200, H = 160;
const GREEN = (p: ArrayLike<number>) => p[1] > 150 && p[0] < 80 && p[2] < 80;
const RED = (p: ArrayLike<number>) => p[0] > 150 && p[1] < 80 && p[2] < 80;

(async () => {
	const problems: string[] = [];
	const opened: any[] = [];
	let ready!: () => void;
	const readyP = new Promise<void>(r => ready = r);
	const view = await openPage({
		script: 'bitmap/bitmap.js', width: 700, height: 600, bitmap: true,
		problems: (m: string) => m.includes('HALF_FLOAT') || m.includes('willReadFrequently') || m.includes('GPU stall') || problems.push(m),
		host: (m: any) => m.command === 'ready' ? ready() : m.command === 'error' ? problems.push(m.message) : m.command === 'openImage' && opened.push(m),
	});
	await readyP;
	const {page, send, browser} = view;
	await browser.defaultBrowserContext().overridePermissions(new URL(page.url()).origin, ['clipboard-read', 'clipboard-write', 'clipboard-sanitized-write']);
	await page.bringToFront();
	const inPage = (fn: string): Promise<any> => page.evaluate(`(async () => { const {mode} = await import('/out/webview/bitmap/modes.js'); ${fn} })()` as any);
	const names = (): Promise<string[]> => inPage(`return mode.stack.layers.map(l => l.name + (l.visible ? '' : ' (hidden)'))`);
	const at = (d: ArrayLike<number>, x: number, y: number, w = W) => Array.from({length: 4}, (_, c) => d[(y * w + x) * 4 + c]);
	// along a row, the first and last x of a colour; and where red turns to something else
	const span = (d: ArrayLike<number>, y: number, is: (p: number[]) => boolean) => {
		let first = -1, last = -1;
		for (let x = 0; x < W; x++)
			if (is(at(d, x, y)))
				(first < 0 && (first = x)), last = x;
		return [first, last];
	};
	const STEREO = ['View', '3D view', 'Stereo'];
	// a half of a picture opened side by side
	const half = (side: {data: ArrayLike<number>}, second: boolean) => {
		const d = new Uint8ClampedArray(W * H * 4);
		for (let y = 0; y < H; y++)
			for (let x = 0; x < W * 4; x++)
				d[(y * W) * 4 + x] = side.data[(y * W * 2 + (second ? W : 0)) * 4 + x];
		return d;
	};
	const stereo = async (separation: number, focus: number) => {
		await items.run(page, 'stereo', {separation: separation * 100, focus: focus * 100, output: 'side'});
		await pause(200);
		const side = opened.pop();
		return {left: half(side, false), right: half(side, true)};
	};

	const colour = new Uint8ClampedArray(W * H * 4), near = new Float32Array(W * H);
	for (let y = 0; y < H; y++)
		for (let x = 0; x < W; x++) {
			const disc = Math.hypot(x - 100, y - 80) < 30;
			colour.set(disc ? [30, 200, 30, 255] : x < W / 2 ? [220, 30, 30, 255] : [30, 30, 220, 255], (y * W + x) * 4);
			near[y * W + x] = disc ? 1 : 0;
		}
	const layer = (name: string, data: Uint8ClampedArray, nearness?: Float32Array) => ({name, left: 0, top: 0, width: W, height: H, opacity: 1, visible: true, blend: 'norm', data, nearness});

	// no depth: it says so
	await send({command: 'load', image: {data: colour, width: W, height: H, layers: [layer('Background', colour)]}});
	await pause(600);
	await items.run(page, 'stereo', {separation: 3, focus: 30, output: 'side'});
	check(problems.length === 1 && /no depth/.test(problems[0]), `without a depth it says so (${problems})`);
	problems.length = 0;

	await send({command: 'load', image: {data: colour, width: W, height: H, layers: [layer('Background', colour, near)]}});
	await pause(600);

	// the eyes no distance apart: each sees the picture
	const same = await stereo(0, 0.3);
	let differ = 0;
	for (let i = 0; i < W * H; i++)
		differ += Math.abs(same.left[i * 4] - colour[i * 4]) + Math.abs(same.left[i * 4 + 1] - colour[i * 4 + 1]) + Math.abs(same.left[i * 4 + 2] - colour[i * 4 + 2]) > 30 ? 1 : 0;
	check(differ < W * H * 0.01, `with the eyes together, an eye sees the picture (${differ} pixels differ)`);

	// focus on the nearest: the disc is where the picture has it for both eyes, and the background 3% of the width further apart (right of it
	// for the right eye: behind the picture)
	const disc = (d: ArrayLike<number>) => span(d, 80, GREEN), edge = (d: ArrayLike<number>) => span(d, 10, RED)[1];
	const f0 = await stereo(0.03, 0);
	const [dl, dr] = [disc(f0.left), disc(f0.right)], [el, er] = [edge(f0.left), edge(f0.right)];
	check(Math.abs(dl[0] - dr[0]) <= 1 && Math.abs(dl[1] - dr[1]) <= 1 && Math.abs(dl[0] - 70) <= 1, `in focus at the nearest, the disc is where it is for both eyes (left ${dl}, right ${dr})`);
	check(Math.abs(er - el - 0.03 * W) <= 1.5, `and the background is 3% of the width further apart, the right eye's to the right (${el} to ${er})`);
	let clear = 0;
	for (const d of [f0.left, f0.right])
		for (let y = 0; y < H; y++)
			for (let x = 10; x < W - 10; x++)
				clear += d[(y * W + x) * 4 + 3] < 128 ? 1 : 0;
	check(clear === 0, `what the disc hides from one eye is filled for it (${clear} pixels clear)`);

	// focus on the farthest: the background is where it is, and the disc the 3% apart the other way (in front of the picture)
	const f1 = await stereo(0.03, 1);
	const [gl, gr] = [disc(f1.left), disc(f1.right)], [hl, hr] = [edge(f1.left), edge(f1.right)];
	check(Math.abs(hl - hr) <= 1 && Math.abs(hl - 99) <= 1, `in focus at the farthest, the background is where it is (${hl}, ${hr})`);
	check(Math.abs(gl[0] - gr[0] - 0.03 * W) <= 1.5, `and the disc is 3% of the width apart, the right eye's to the left (${gl} and ${gr})`);

	// the anaglyph (the menu's settings are these): red from the left eye, green and blue from the right
	const pair = await stereo(0.03, 0.3);
	await items.choose(page, [...STEREO, 'Anaglyph']);
	await pause(300);
	const anaglyph = opened.pop(), ana = anaglyph?.data ?? [];
	check(anaglyph?.width === W && anaglyph.height === H && anaglyph.suffix === '-anaglyph', `the anaglyph is opened as a picture of its own (${anaglyph && `${anaglyph.width}x${anaglyph.height} ${anaglyph.suffix}`})`);
	let wrong = 0;
	for (let i = 0; i < W * H; i++)
		wrong += ana[i * 4] !== pair.left[i * 4] || ana[i * 4 + 1] !== pair.right[i * 4 + 1] || ana[i * 4 + 2] !== pair.right[i * 4 + 2] ? 1 : 0;
	check(wrong === 0, `with the left eye's red and the right's green and blue (${wrong} pixels not)`);

	// the magic eye: random dots, repeated a ninth of the width apart where it is far and 3% of the width closer on the disc, which is near
	await items.choose(page, [...STEREO, 'Magic eye']);
	await pause(300);
	const magic = opened.pop(), dots = magic?.data ?? [];
	check(magic?.width === W && magic.height === H && magic.suffix === '-magiceye', `the magic eye is opened as a picture of its own (${magic && `${magic.width}x${magic.height} ${magic.suffix}`})`);
	const FAR = Math.round(W / 9), NEAR = FAR - 0.03 * W;
	const repeats = (from: number, to: number, apart: number) => {
		let n = 0;
		for (let x = from; x < to; x++)
			n += at(dots, x, 80).join() === at(dots, x + apart, 80).join() ? 1 : 0;
		return n / (to - from);
	};
	const [farFar, farNear, nearNear, nearFar] = [repeats(2, 40, FAR), repeats(2, 40, NEAR), repeats(88, 104, NEAR), repeats(88, 104, FAR)];
	check(farFar > 0.9 && farNear < 0.2, `away from the disc, the dots repeat ${FAR} pixels apart (${farFar.toFixed(2)} of them, ${farNear.toFixed(2)} ${NEAR} apart)`);
	check(nearNear > 0.9 && nearFar < 0.2, `on the disc, ${NEAR} apart (${nearNear.toFixed(2)} of them, ${nearFar.toFixed(2)} ${FAR} apart)`);
	let grey = 0;
	for (let i = 0; i < W * H; i++)
		grey += dots[i * 4] === dots[i * 4 + 1] && dots[i * 4 + 1] === dots[i * 4 + 2] ? 1 : 0;
	check(grey < W * H * 0.05 && Array.from({length: W * H}, (_, i) => dots[i * 4 + 3]).every(a => a === 255), `in colour, and opaque (${grey} grey)`);

	// a pattern from the clipboard (twice as wide as the repeat: red rising across it, green down it, blue the same throughout), tiled as wide
	// as the repeat, and still closer together on the disc
	await page.evaluate(`(async () => {
		const c = new OffscreenCanvas(${FAR * 2}, 30), g = c.getContext('2d');
		for (let y = 0; y < 30; y++)
			for (let x = 0; x < ${FAR * 2}; x++) {
				g.fillStyle = 'rgb(' + Math.round(x * 255 / ${FAR * 2 - 1}) + ',' + y * 8 + ',100)';
				g.fillRect(x, y, 1, 1);
			}
		await navigator.clipboard.write([new ClipboardItem({'image/png': await c.convertToBlob({type: 'image/png'})})]);
	})()` as any);
	await items.choose(page, [...STEREO, 'Magic eye', 'Magic eye pattern']);
	await pause(300);
	const patterned = (await items.captions(page, [...STEREO, 'Magic eye'])).filter(c => c.startsWith('Magic eye of the pattern'));
	check(patterned.length === 1, `a pattern taken from the clipboard is an item of the magic eye's (${patterned.length})`);
	await items.choose(page, [...STEREO, 'Magic eye', 'Magic eye of the pattern']);
	await pause(300);
	const tiled = opened.pop(), tile = tiled?.data ?? [];
	let off = 0, rising = 0;
	for (let y = 0; y < H; y++)
		for (let x = 0; x < W; x++)
			off += Math.abs(at(tile, x, y)[2] - 100) > 3 ? 1 : 0;
	for (let x = 1; x < FAR - 1; x++)
		rising += at(tile, x + 1, 10)[0] > at(tile, x, 10)[0] ? 1 : 0;
	check(off === 0, `the magic eye is of the pattern (${off} pixels not its blue)`);
	check(rising >= FAR - 4 && at(tile, FAR, 10).join() === at(tile, 0, 10).join(), `all of it across a repeat, ${FAR} wide (red rising at ${rising} of ${FAR - 2})`);
	const tileRepeats = (from: number, to: number, apart: number) => {
		let n = 0;
		for (let x = from; x < to; x++)
			n += at(tile, x, 80).join() === at(tile, x + apart, 80).join() ? 1 : 0;
		return n / (to - from);
	};
	check(tileRepeats(2, 40, FAR) > 0.9 && tileRepeats(88, 104, NEAR) > 0.9, `repeated ${FAR} apart away from the disc, and ${NEAR} on it (${tileRepeats(2, 40, FAR).toFixed(2)}, ${tileRepeats(88, 104, NEAR).toFixed(2)})`);
	await items.hover(page, [...STEREO, 'Magic eye', 'Magic eye of the pattern'], true);
	await pause(300);
	const shownTile = await inPage(`const {canvas3d} = await import('/out/webview/bitmap/raster.js');
		const o = canvas3d.offscreenOn(mode.texture, ${W}, ${H}), d = o.readPixels(); o.delete(true); return Array.from(d)`);
	await items.hover(page, [...STEREO, 'Magic eye', 'Magic eye of the pattern'], false);
	check(Array.from(tile).every((v, i) => v === shownTile[i]), 'pointed at, the pattern shows the magic eye it makes');
	await items.run(page, 'stereo', {separation: 3, focus: 30, output: 'magic', pattern: -1});
	await pause(300);
	check(Array.from(opened.pop()?.data ?? []).every((v, i) => v === dots[i]), 'and random dots can still be had');

	// side by side, as a picture of its own: the left eye's first, or crossed the right's
	await items.choose(page, [...STEREO, 'Stereo pair side by side']);
	await pause(300);
	const side = opened.pop(), unlike = (a: ArrayLike<number>, b: ArrayLike<number>) => Array.from(a).filter((v, i) => v !== b[i]).length;
	check(side && side.width === W * 2 && side.height === H && side.suffix === '-stereo', `side by side is opened as a picture twice as wide (${side && `${side.width}x${side.height} ${side.suffix}`})`);
	check(side && unlike(half(side, false), pair.left) === 0 && unlike(half(side, true), pair.right) === 0, 'with the left eye\'s on the left');
	await items.choose(page, [...STEREO, 'Stereo pair side by side, crossed']);
	await pause(300);
	const crossed = opened.pop();
	check(crossed?.suffix === '-stereo-cross', `crossed, it is named so (${crossed?.suffix})`);
	if (crossed) {
		let n = 0;
		for (let y = 0; y < H; y++)
			for (let x = 0; x < W; x++)
				n += crossed.data[(y * W * 2 + x) * 4] !== pair.right[(y * W + x) * 4] || crossed.data[(y * W * 2 + W + x) * 4] !== pair.left[(y * W + x) * 4] ? 1 : 0;
		check(n === 0, `and the right eye's on the left (${n} pixels not)`);
	}
	check(JSON.stringify(await names()) === JSON.stringify(['Background']), `the picture itself is left as it was (${await names()})`);

	// shown while pointed at: the eyes in turn in place of the picture, and the picture again when the pointer leaves
	const shownNow = (): Promise<{texture: unknown, composed: boolean}> => inPage(`return {texture: mode.texture, composed: mode.texture === mode.compositor.texture}`);
	const shownOver = async (ms: number) => {
		const seen: unknown[] = [];
		let composed = false;
		for (let t = 0; t < ms; t += 25) {
			const now = await inPage(`globalThis.__shown ??= new Map(); const t = mode.texture; if (!__shown.has(t)) __shown.set(t, __shown.size); return {id: __shown.get(t), composed: t === mode.compositor.texture}`);
			if (!seen.includes(now.id))
				seen.push(now.id);
			composed ||= now.composed;
			await pause(25);
		}
		return {kinds: seen.length, composed};
	};
	// (the pair is what is shown once side by side was the last output pointed at)
	await items.hover(page, [...STEREO, 'Stereo pair side by side'], true);
	await items.hover(page, [...STEREO, 'Stereo pair side by side'], false);
	await items.hover(page, STEREO, true);
	await pause(100);
	let over = await shownOver(600);
	check(over.kinds === 2 && !over.composed, `pointed at, Stereo shows the eyes in turn in place of the picture (${over.kinds} pictures shown${over.composed ? ', the picture among them' : ''})`);
	await items.hover(page, STEREO, false);
	check((await shownNow()).composed, 'and the picture again when the pointer leaves');

	// a setting turned while pointed at shows what it makes: the eyes further apart
	const shownPixels = (): Promise<number[]> => inPage(`const {canvas3d} = await import('/out/webview/bitmap/raster.js');
		const o = canvas3d.offscreenOn(mode.texture, ${W}, ${H}), d = o.readPixels(); o.delete(true); return Array.from(d)`);
	const APART = [...STEREO, 'Stereo: how much further apart'];
	await items.hover(page, APART, true);
	await pause(100);
	const e3 = edge(await shownPixels());
	await items.turn(page, APART, 4);		// (3% and 4 steps of 0.5: 5%)
	await pause(100);
	const apart = (await items.captions(page, STEREO)).find(c => c.startsWith('Stereo: how much further apart'));
	check(!!apart?.includes(' 5.0 '), `the separation is turned to 5% (${apart})`);
	// (whichever eye is shown, the background's edge moves further from where the picture has it)
	const e5 = edge(await shownPixels());
	check(Math.abs(e5 - 99) > Math.abs(e3 - 99), `and what is shown is further apart (the background's edge ${Math.abs(e3 - 99)} pixels from where it is, then ${Math.abs(e5 - 99)})`);
	await items.turn(page, APART, -4);
	await items.hover(page, APART, false);

	// the anaglyph output pointed at shows the anaglyph, still, and nothing is made until it is chosen
	await items.hover(page, [...STEREO, 'Anaglyph'], true);
	await pause(100);
	over = await shownOver(400);
	const shownAna = await shownPixels();
	let differ2 = 0;
	for (let i = 0; i < W * H; i++)
		differ2 += shownAna[i * 4] !== ana[i * 4] || shownAna[i * 4 + 1] !== ana[i * 4 + 1] || shownAna[i * 4 + 2] !== ana[i * 4 + 2] ? 1 : 0;
	check(over.kinds === 1 && !over.composed && differ2 === 0, `pointed at, the anaglyph output shows the anaglyph (${over.kinds} pictures shown, ${differ2} pixels unlike the one made)`);
	await items.hover(page, [...STEREO, 'Anaglyph'], false);
	check((await shownNow()).composed && JSON.stringify(await names()) === JSON.stringify(['Background']), 'and leaves the picture as it was');

	// and the magic eye output the magic eye (of the pattern chosen last)
	await items.hover(page, [...STEREO, 'Magic eye'], true);
	await pause(100);
	over = await shownOver(400);
	const shownMagic = await shownPixels();
	check(over.kinds === 1 && !over.composed && unlike(shownMagic, tile) === 0, `pointed at, the magic eye output shows the magic eye (${over.kinds} pictures shown, ${unlike(shownMagic, tile)} values unlike the one made)`);
	await items.hover(page, [...STEREO, 'Magic eye'], false);
	check((await shownNow()).composed, 'and the picture again after');

	// in the depth view too, flat, in place of the view
	await items.choose(page, ['View', '3D view']);
	await pause(300);
	await items.hover(page, STEREO, true);
	await pause(100);
	check(!(await shownNow()).composed, 'from the depth view, it is shown too');
	await items.hover(page, STEREO, false);
	check((await shownNow()).composed, 'and the view again after');

	check(!problems.length, `nothing is reported${problems.length ? ': ' + problems.join('; ') : ''}`);
	await view.close();
	process.exit(bad ? 1 : 0);
})();
