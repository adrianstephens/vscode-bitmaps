// Fingers on a view (navigate.ts), in headless Chrome with real touches: a tap is a click, a drag a drag, one held still a right click, and two
// a pinch, which leaves nothing of the press the first would have been, and ends a drag it had begun; and with the views themselves, one
// finger turns a 3D view about what is under it, and two hold what is between them there as they move and part, in 3D and in 2D.
// Run: npx tsc -b, then npx ts-node -T test/touch.ts
const {openPage, pause} = require('./pagehost');
let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

(async () => {
	const view = await openPage({modules: {n: 'common/navigate.js', o: 'common/orbit.js', p: 'common/pan.js', v: '@isopodlabs/maths/vector'}}), {page} = view;
	const cdp = await page.createCDPSession();
	// fingers put down or moved to these points (each the finger numbered by its place, or by a third number), or all lifted, or those given;
	// and the frame the page hears of a move in
	const touch = async (type: 'touchStart' | 'touchMove' | 'touchEnd', ...points: number[][]) => {
		await cdp.send('Input.dispatchTouchEvent', {type, touchPoints: points.map(([x, y, id], i) => ({x, y, id: id ?? i}))});
		await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
	};
	const log = () => page.evaluate(() => { const w = window as any, l = w.log; w.log = []; return l; });

	await page.evaluate(() => {
		const w = window as any, {Input, Place} = w.n;
		w.element = (tag: string) => {
			const el = document.createElement(tag);
			Object.assign(el.style, {position: 'absolute', left: '0', top: '0', width: '400px', height: '300px', touchAction: 'none'});
			document.body.append(el);
			return el;
		};
		w.log = [];
		const el = w.stage = w.element('div'), say = (s: string) => w.log.push(s);
		Input.on(el).add({
			press:	(e: PointerEvent) => (say(`press ${e.clientX}`), {move: (m: PointerEvent) => say(`move ${m.clientX}`), end: (_: PointerEvent, moved: boolean) => say(moved ? 'end drag' : 'end click')}),
		}, Place.tools);
		Input.on(el).add({
			menu:	(e: MouseEvent) => (say(`menu ${e.clientX}`), true),
			pinch:	(p: any) => (say(`pinch ${p.clientX} ${p.apart}`), {move: (p: any) => say(`to ${p.clientX} ${p.apart}`), end: () => say('pinch end')}),
		}, Place.view);
	});

	await touch('touchStart', [50, 50]);
	check((await log()).length === 0, 'a finger down does nothing yet');
	await touch('touchMove', [53, 50]);
	await touch('touchEnd');
	let l = await log();
	check(l.join() === 'press 50,end click', `let go, it was a tap: a click (${l})`);

	await touch('touchStart', [50, 50]);
	await touch('touchMove', [80, 50]);
	await touch('touchMove', [120, 50]);
	await touch('touchEnd');
	l = await log();
	check(l[0] === 'press 50' && l.includes('move 120') && l.at(-1) === 'end drag', `moved, it is a drag from where it went down (${l})`);

	await touch('touchStart', [60, 50]);
	await pause(700);
	await touch('touchMove', [100, 50]);
	await touch('touchEnd');
	l = await log();
	check(l.join() === 'menu 60', `held still, it is a right click, and nothing after (${l})`);

	await touch('touchStart', [100, 100]);
	await touch('touchStart', [100, 100], [200, 100]);
	await touch('touchMove', [80, 100], [240, 100]);
	await touch('touchEnd', [80, 100]);
	await touch('touchMove', [300, 100, 1]);
	await touch('touchEnd');
	l = await log();
	check(l[0] === 'pinch 150 100' && l.at(-2) === 'to 160 160' && l.at(-1) === 'pinch end', `two fingers are a pinch, with no press before it or after it (${l})`);

	await touch('touchStart', [100, 100]);
	await touch('touchMove', [140, 100]);
	await touch('touchMove', [150, 100]);
	await touch('touchStart', [150, 100], [250, 100]);
	await touch('touchEnd');
	l = await log();
	check(l[0] === 'press 100' && l.indexOf('end drag') === l.indexOf('pinch 200 100') - 1 && l.filter((s: string) => s.startsWith('end')).length === 1 && l.at(-1) === 'pinch end', `a second finger ends the drag the first had begun (${l})`);

	await page.mouse.click(70, 70);
	l = await log();
	check(l.join() === 'press 70,end click', `and the mouse is as it was (${l})`);

	// the 3D camera, over a plane through the origin that faces it: where points of the plane are on the screen
	await page.evaluate(() => {
		const w = window as any, {float3} = w.v;
		w.stage.remove();
		const canvas = w.element('canvas');
		canvas.width = 400, canvas.height = 300;
		const orbit = w.orbit = new w.o.Orbit(canvas, {size: () => 2, redraw() {}, contextMenu: (x: number, y: number) => w.log.push(`menu ${x} ${y}`),
			anchor: (x: number, y: number) => { const r = orbit.basis.mul(orbit.ray(x, y)); return w.anchor = orbit.eye.add(r.scale(-orbit.eye.z / r.z)); }});
		w.n.Input.on(canvas).add(orbit);
		w.where = () => { const p = orbit.pixelProjection().mul(w.v.float4(w.anchor.x, w.anchor.y, w.anchor.z, 1)); return [p.x / p.w, p.y / p.w]; };
		w.camera = () => ({eye: [orbit.eye.x, orbit.eye.y, orbit.eye.z], back: [orbit.basis.z.x, orbit.basis.z.y, orbit.basis.z.z], far: orbit.eye.sub(w.anchor).dot(orbit.basis.z)});
	});
	const near = (a: number[], b: number[], by = 0.5) => a.every((v, i) => Math.abs(v - b[i]) < by), told = (a: number[]) => a.map(v => +v.toFixed(2)).join(' ');
	await touch('touchStart', [250, 180]);
	await touch('touchMove', [270, 180]);
	await touch('touchMove', [310, 180]);
	await touch('touchEnd');
	let cam = await page.evaluate('camera()'), at = await page.evaluate('where()');
	check(Math.abs(cam.back[0]) > 0.4 && near(at, [250, 180]), `one finger turns the view about what is under it: looking back along ${told(cam.back)}, that at ${told(at)}`);

	await page.evaluate(() => { const w = window as any; w.orbit.look(w.v.float3(0, 0, 0), 6); });
	await touch('touchStart', [150, 100]);
	await touch('touchStart', [150, 100], [250, 100]);
	await touch('touchMove', [120, 140], [300, 160]);
	await touch('touchMove', [110, 160], [310, 180]);
	cam = await page.evaluate('camera()'), at = await page.evaluate('where()');
	await touch('touchEnd');
	const parted = Math.hypot(200, 20) / 100;
	check(near(at, [210, 170]) && near(cam.back, [0, 0, 1], 1e-6) && Math.abs(cam.far - 6 / parted) < 0.02, `two hold what was between them there, ${parted.toFixed(2)} times nearer: at ${told(at)}, ${cam.far.toFixed(2)} away (from 6)`);
	// far apart enough to go to the surface, never past it
	await touch('touchStart', [195, 150]);
	await touch('touchStart', [195, 150], [205, 150]);
	for (let i = 1; i <= 10; i++)
		await touch('touchMove', [195 - i * 19, 150], [205 + i * 19, 150]);
	cam = await page.evaluate('camera()'), at = await page.evaluate('where()');
	await touch('touchEnd');
	check(cam.far > 0 && near(at, [200, 150]), `however far they part the camera stays in front of it: ${cam.far.toFixed(3)} away, at ${told(at)}`);
	await page.evaluate('log.length = 0');
	await touch('touchStart', [90, 80]);
	await pause(700);
	await touch('touchEnd');
	l = await log();
	check(l.join() === 'menu 90 80', `held still, it brings up the view's menu (${l})`);

	// the 2D view
	await page.evaluate(() => {
		const w = window as any, canvas = w.element('canvas');
		canvas.width = 400, canvas.height = 300;
		const pan = w.pan = new w.p.Pan(canvas, {redraw() {}});
		pan.width = pan.height = 1000;
		pan.scale = 0.5;
		pan.offset = w.v.float2(-50, -50);
		w.n.Input.on(canvas).add(pan);
	});
	const image = (x: number, y: number) => page.evaluate((x: number, y: number) => { const p = (window as any).pan.toImage(x, y); return [p.x, p.y]; }, x, y);
	const from = await image(200, 100);
	await touch('touchStart', [150, 100]);
	await touch('touchStart', [150, 100], [250, 100]);
	await touch('touchMove', [100, 130], [300, 130]);
	await touch('touchEnd');
	const to = await image(200, 130), scale = await page.evaluate('pan.scale');
	check(near(from, to) && Math.abs(scale - 1) < 0.01, `in 2D too: ${told(from)} still between them, twice as large (${scale.toFixed(2)})`);

	await view.close();
	console.log(bad ? `${bad} FAILED` : 'all passed');
	process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
