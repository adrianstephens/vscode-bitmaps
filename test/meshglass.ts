// The mesh viewer's menu drawn as glass (common/glass.ts) over the view, in headless Chrome: the page made with --cascade-glass on, as a
// webview's is with bitmaps.cascadeGlass, keeps its drawing buffer, fetches the glass's shaders, and the glass over a red cube shows it red.
// Run: npx tsc -b, then npx ts-node -T test/meshglass.ts
const fs = require('fs');
// (renderData is the mesh model's, src/meshmodel.ts; vscode, where something it loads asks for it, is only stood in for)
const Module = require('module');
const loadModule = Module._load;
const anything: any = new Proxy(function () {}, {get: (_, k) => k === '__esModule' ? true : anything, apply: () => anything, construct: () => anything});
Module._load = function (request: string, ...rest: any[]) { return request === 'vscode' ? anything : loadModule.call(this, request, ...rest); };
const { renderData } = require('../out/src/meshmodel.js');
const meshes = require('@isopodlabs/binary_meshes');
const { openPage, asset, pause } = require('./pagehost.js');

const W = 400, H = 300;
let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

(async () => {
	let ready!: () => void;
	const readyP = new Promise<void>(r => ready = r);
	const asked: string[] = [];
	const view = await openPage({script: 'meshEditor.js', width: W, height: H, bodyStyle: '--cascade-glass:1', problems: (m: string) => check(false, `page: ${m}`), host: (m: any, reply: (r: any) => void) => {
		if (m.command === 'getShaders') {
			asked.push(m.type ?? 'viewer');
			return reply(m.type === 'glass'
				? {vert: asset('glass.vert'), frag: asset('glass.frag')}
				: {vert: asset('mesh.vert'), frag: asset('mesh.frag'), beadVert: asset('bead.vert'), beadFrag: asset('bead.frag'), solidVert: asset('solid.vert'), solidFrag: asset('solid.frag'), floorVert: asset('sdf.vert'), floorFrag: asset('meshfloor.frag')});
		}
		if (m.command === 'getGlyphs')
			return reply(undefined);
		if (m.command === 'ready')
			ready();
	}});
	const {page} = view;
	await readyP;

	// a red cube filling the middle of the view
	const P = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]].map(p => p.map(v => v * 10));
	const F = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]];
	const off = `OFF\n8 6 0\n${P.map(p => p.join(' ')).join('\n')}\n${F.map(f => `4 ${f.join(' ')} 255 0 0`).join('\n')}\n`;
	await view.send({command: 'model', ...await renderData(meshes.OFF.read(new TextEncoder().encode(off)), '.off')});
	await view.send({command: 'fitToWindow'});
	await pause(400);


	// the menu opened (a right click) on the cube: glass, as asked for when it was wanted
	await page.mouse.click(W / 2, H / 2, {button: 'right'});
	await pause(800);
	const cls = await page.$eval('.cascade', (e: Element) => e.className);
	check(/\bglass\b/.test(cls), `the menu is drawn as glass (${cls})`);
	check(asked.includes('glass'), `the glass's shaders were fetched (${asked.join(' ')})`);

	// What is on the screen with the icons' faces and the view hidden, so only the glass is left (on black): read back from a screenshot, as
	// the glass canvas does not keep its own buffer. The glass over the cube is the cube's red, blurred.
	await page.evaluate(() => {
		const st = document.createElement('style');
		st.textContent = '.cascade-button svg, .cascade-caption { visibility: hidden !important } #viewport { visibility: hidden } body { background: #000 }';
		document.head.append(st);
	});
	await pause(100);
	const png = await page.screenshot({encoding: 'base64', clip: {x: 0, y: 0, width: W, height: H}});
	const mids = await page.evaluate(async (png: string, W: number) => {
		const img = new Image();
		img.src = 'data:image/png;base64,' + png;
		await img.decode();
		const copy = Object.assign(document.createElement('canvas'), {width: img.width, height: img.height});
		const ctx = copy.getContext('2d', {willReadFrequently: true})!;
		ctx.drawImage(img, 0, 0);
		const k = img.width / W;
		// the middle of each icon near where the menu was opened
		return Array.from(document.querySelectorAll('.cascade-button')).map(b => b.getBoundingClientRect())
			.filter(r => Math.hypot(r.left + r.width / 2 - W / 2, r.top + r.height / 2 - 150) < 50)
			.map(r => Array.from(ctx.getImageData(Math.round((r.left + r.width / 2) * k), Math.round((r.top + r.height / 2) * k), 1, 1).data.slice(0, 3)));
	}, png, W);
	check(mids.length > 0 && mids.every(([r, g, b]) => r > 80 && r > g + 40 && r > b + 40), `the glass over the cube is red (${mids.map(m => m.join(',')).join(' | ')})`);
	if (process.env.MESHGLASS_SHOT)
		fs.writeFileSync(process.env.MESHGLASS_SHOT, Buffer.from(png, 'base64'));

	await view.close?.();
	console.log(bad ? `${bad} failed` : 'all ok');
	process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
