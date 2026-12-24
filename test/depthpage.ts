const {openPage, pause, serveFile} = require('./pagehost');
import * as items from './menuitems';
import * as fs from 'fs';
import * as path from 'path';

// The picture seen in 3D from its depth layer, in the bitmap viewer's page, in headless Chrome (npx tsc -b first, then
// npx ts-node -O '{"lib":["es2022","dom"]}' test/depthpage.ts): a picture of a red left half and a blue right half, whose depth has a
// disc in the middle near and all else far (View > 3D view, which keeps a picture with a depth together). Seen from the front it shows the picture; seen from the side the disc stands out of it, and
// what lay behind the disc shows as a gap, until the layer's Depth > Fill behind fills it; and it is left, and the flat picture comes back.
// A plain picture's Add depth; Fill behind made again replaces the fill before.

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

(async () => {
	const problems: string[] = [];
	let ready!: () => void;
	const readyP = new Promise<void>(r => ready = r);
	serveFile('/lama.onnx', path.join(__dirname, '../../../packages/binary_ml/assistant/models/lama_fp32.onnx'));
	const view = await openPage({
		script: 'bitmap/bitmap.js', width: 700, height: 700, bitmap: true,
		problems: (m: string) => m.includes('HALF_FLOAT') || m.includes('willReadFrequently') || problems.push(m),
		host: (m: any, reply: (r: any) => void) => {
			if (m.command === 'model' && m.name === 'lama')
				view.page.evaluate(`fetch('/lama.onnx').then(r => r.arrayBuffer()).then(result => window.postMessage({resultId: ${m.requestId}, result}, '*'))`);
			else if (m.command === 'model')
				reply(new Uint8Array(fs.readFileSync(path.join(__dirname, '../../../packages/binary_ml/assistant/models/depth_anything_v2_small.onnx'))));
			else if (m.command === 'ready')
				ready();
			else if (m.command === 'error')
				problems.push(m.message);
		},
	});
	await readyP;
	const {send, page} = view;

	const W = 200, H = 200, colour = new Uint8ClampedArray(W * H * 4), near = new Float32Array(W * H);
	for (let y = 0; y < H; y++)
		for (let x = 0; x < W; x++) {
			colour.set(x < W / 2 ? [220, 30, 30, 255] : [30, 30, 220, 255], (y * W + x) * 4);
			near[y * W + x] = Math.hypot(x - 100, y - 100) < 40 ? 1 : 0;
		}
	const layer = (name: string, data: Uint8ClampedArray, visible: boolean, nearness?: Float32Array) => ({name, left: 0, top: 0, width: W, height: H, opacity: 1, visible, blend: 'norm', data, nearness});
	const load = async (layers: any[]) => {
		await send({command: 'load', image: {data: colour, width: W, height: H, layers}});
		await pause(600);
	};
	const background = (p: number[]) => !(p[0] > 150 && p[1] < 80 && p[2] < 80) && !(p[2] > 150 && p[0] < 80 && p[1] < 80);
	const seen = (shot: {count(test: (p: number[]) => boolean): number}) => ({
		red:	shot.count(p => p[0] > 150 && p[1] < 80 && p[2] < 80),
		blue:	shot.count(p => p[2] > 150 && p[0] < 80 && p[1] < 80),
	});

	// no depth: the 3D view still comes up, its layers spread apart (here the one), with nothing standing out of it
	const spreading = () => page.evaluate(`(async () => (await import('/out/webview/bitmap/modes.js')).mode.view3d.spreading)()`) as Promise<boolean>;
	await load([layer('Background', colour, true)]);
	await items.choose(page, ['View', '3D view']);
	await pause(600);
	const plain = seen(await view.shot('depth-none'));
	check(!problems.length && await items.active(page, ['View', '3D view']) && await spreading(), `without a depth it comes up spread, and says nothing (${problems})`);
	check(plain.red > 3000 && plain.blue > 3000, `and shows the picture (red ${plain.red}, blue ${plain.blue})`);
	problems.length = 0;

	await load([layer('Background', colour, true, near)]);
	const flat = seen(await view.shot('depth-flat'));
	await items.choose(page, ['View', '3D view']);
	await pause(600);
	check(await items.active(page, ['View', '3D view']) && !await spreading(), 'the 3D view is on, its layers together (the picture has a depth)');
	const frontShot = await view.shot('depth-front'), front = seen(frontShot);
	console.log(JSON.stringify({flat, front}));
	check(front.red > 5000 && front.blue > 5000, `seen from the front it shows the picture (red ${front.red}, blue ${front.blue})`);

	// the camera moved to the side (and turned back toward the middle): the disc stands out, and what is behind it shows
	await page.evaluate(`(async () => {
		const {mode} = await import('/out/webview/bitmap/modes.js'), {float3, float3x3} = await import('@isopodlabs/maths/vector');
		const o = mode.view3d.navigation, a = 0.6, c = Math.cos(a), s = Math.sin(a);
		const centre = float3(0.5, 0.5, 0.15), dist = o.eye.sub(centre).len();
		o.basis = float3x3(float3(c, 0, s), float3(0, -1, 0), float3(-s, 0, -c));
		o.eye = centre.add(o.basis.z.scale(dist));
		mode.redraw();
	})()`);
	await pause(400);
	const side = await view.shot('depth-side');
	const sideSeen = seen(side);
	console.log(JSON.stringify(sideSeen));
	check(sideSeen.red > 3000 && sideSeen.blue > 3000, `seen from the side it still shows the picture (red ${sideSeen.red}, blue ${sideSeen.blue})`);
	// along a line across the middle: the picture, then a gap where the disc stood in front of it, then the picture again
	const across = (shot: {at(x: number, y: number): number[], width: number}) => {
		// (runs of background a few pixels wide are the seams of the cut cells, not gaps)
		const runs: {k: string, n: number}[] = [];
		for (let x = 0; x < shot.width; x++) {
			const k = background(shot.at(x, 350)) ? 'gap' : 'picture';
			if (runs[runs.length - 1]?.k !== k)
				runs.push({k, n: 0});
			runs[runs.length - 1].n++;
		}
		const kept = runs.filter((r, i) => r.k !== 'gap' || r.n > 6 || i === 0 || i === runs.length - 1).map(r => r.k);
		return kept.filter((k, i) => k !== kept[i - 1]).join(' ');
	};
	check(/picture gap picture/.test(across(side).replace(/^gap /, '')) && !/picture gap picture/.test(across(frontShot)), `from the side the disc leaves a gap behind it (${across(side)}), from the front it does not (${across(frontShot)})`);

	// what the picture does not show behind the disc is made up, and shows in the gap
	// (the layer's Depth > Fill behind)
	const layerCount = () => page.evaluate(`(async () => (await import('/out/webview/bitmap/modes.js')).mode.stack?.layers.length ?? 0)()`) as Promise<number>;
	const until = async (ok: () => Promise<boolean>, ms = 60000) => { for (const end = Date.now() + ms; Date.now() < end && !await ok(); ) await pause(250); };
	await items.choose(page, ['Layer', 'Background', 'Depth', 'Fill behind']);
	await until(async () => await layerCount() === 2);
	await pause(300);
	const layers = await page.evaluate(`(async () => (await import('/out/webview/bitmap/modes.js')).mode.stack.layers.map(l => l.name + (l.visible ? '' : ' (hidden)')))()`);
	check(JSON.stringify(layers) === JSON.stringify(['Depth fill', 'Background']), `the fill is a layer below the picture (${layers})`);
	const filledShot = await view.shot('depth-filled');
	console.log(across(filledShot));
	check(!/gap/.test(across(filledShot).replace(/^gap /, '').replace(/ gap$/, '')), `and the gap behind the disc shows it (${across(filledShot)})`);

	await items.choose(page, ['View', '3D view']);
	await pause(400);
	check(!await items.active(page, ['View', '3D view']), 'it is turned off');
	const back = seen(await view.shot('depth-back'));
	check(Math.abs(back.red - flat.red) < 100 && Math.abs(back.blue - flat.blue) < 100, `and the flat picture is back (red ${back.red}, blue ${back.blue}; was ${flat.red}, ${flat.blue})`);

	// a plain picture's Add depth makes it a picture with layers, the background given a depth from the picture (a floor running away to a wall), which the view then shows
	const scene = new Uint8ClampedArray(W * H * 4);
	for (let y = 0; y < H; y++)
		for (let x = 0; x < W; x++) {
			const floor = y > 80, z = 1 / (y - 80 + 8), c = floor ? ((Math.floor((x - 100) * z * 40) + Math.floor(z * 400)) % 2 ? [190, 150, 110] : [120, 90, 60]) : [150, 160, 175];
			scene.set([...c, 255], (y * W + x) * 4);
		}
	await send({command: 'load', image: {data: scene, width: W, height: H}});
	await pause(600);
	await items.choose(page, ['Document', 'Add depth']);
	await until(async () => await layerCount() === 1);
	await pause(300);
	const made = await page.evaluate(`(async () => {
		const {mode} = await import('/out/webview/bitmap/modes.js');
		const layers = mode.stack?.layers ?? [];
		return layers.map(l => ({name: l.name, visible: l.visible, near: l.nearness?.data.length}));
	})()`);
	check(JSON.stringify(made) === JSON.stringify([{name: 'Background', visible: true, near: W * H}]), `Add depth gives the background a nearness, and no other layer (${JSON.stringify(made)})`);
	await items.choose(page, ['View', '3D view']);
	await pause(600);
	check(await items.active(page, ['View', '3D view']), 'and the depth view takes it');
	await view.shot('depth-made');

	// a nearness of floats (what Add depth makes), with a ramp finer than bytes hold (1/1000 steps): the view takes it as it does bytes
		const ramp = new Float32Array(W * H);
	for (let i = 0; i < W * H; i++)
		ramp[i] = 0.5 + (i % W) / 1000;
	await send({command: 'load', image: {data: colour, width: W, height: H, layers: [layer('Background', colour, true, ramp)]}});
	await pause(600);
	problems.length = 0;
	await items.choose(page, ['View', '3D view']);
	await pause(600);
	check(await items.active(page, ['View', '3D view']), 'the view takes a depth layer of floats');
	const fv = seen(await view.shot('depth-float'));
	check(fv.red > 3000 && fv.blue > 3000, `and shows the picture from it (red ${fv.red}, blue ${fv.blue})`);

	// Fill behind again: the fill made before is replaced, not added to; one edit, which undoes to the first
	const names = () => page.evaluate(`(async () => (await import('/out/webview/bitmap/modes.js')).mode.stack.layers.map(l => l.name).join(','))()`) as Promise<string>;
	await load([layer('Background', colour, true, near)]);
	await items.choose(page, ['Layer', 'Background', 'Depth', 'Fill behind']);
	await until(async () => await layerCount() === 2);
	await page.evaluate(`(async () => { const {mode} = await import('/out/webview/bitmap/modes.js'); window.firstFill = mode.stack.layers[0]; })()`);
	await items.choose(page, ['Layer', 'Background', 'Depth', 'Fill behind']);
	await until(async () => await page.evaluate(`(async () => (await import('/out/webview/bitmap/modes.js')).mode.stack.layers[0] !== window.firstFill)()`) as boolean);
	check(await names() === 'Depth fill,Background', `made again, the fill replaces the one before (${await names()})`);
	await send({command: 'undo'});
	await pause(300);
	check(await page.evaluate(`(async () => (await import('/out/webview/bitmap/modes.js')).mode.stack.layers[0] === window.firstFill)()`) as boolean, 'undone, the first fill is back');

	check(!problems.length, `nothing is reported${problems.length ? ': ' + problems.join('; ') : ''}`);
	await view.close();
	process.exit(bad ? 1 : 0);
})();
