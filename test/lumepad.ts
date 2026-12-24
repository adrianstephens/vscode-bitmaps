// The mesh viewer on a Lume Pad (LPD-10W), for real but for the tablet: src/headset.ts's server, and the page it serves opened in headless
// Chrome saying it is one. Checked: a 3D button in place of VR's; in 3D every fourth column of the screen is a view, each from further to
// the right, as far apart as the depth says; and that VS Code is told, to switch the backlight.
// Run: npx tsc -b, then npx ts-node -T test/lumepad.ts   (MESHVIEW_SHOTS=dir keeps the pictures)
const path = require('path');
const fs = require('fs');
const os = require('os');
const Module = require('module');
const loadModule = Module._load;
const anything: any = new Proxy(function () {}, {get: (_, k) => k === '__esModule' ? true : anything, apply: () => anything, construct: () => anything});
Module._load = function (request: string, ...rest: any[]) { return request === 'vscode' ? anything : loadModule.call(this, request, ...rest); };
const { Headset } = require('../out/src/headset.js');
const { renderData } = require('../out/src/meshmodel.js');
const meshes = require('@isopodlabs/binary_meshes');
const bitmaps = require('@isopodlabs/binary_bitmaps');
const { asset, pause } = require('./pagehost.js');

const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const ROOT = path.join(__dirname, '..');
const W = 800, H = 500;
let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

(async () => {
	const store = new Map<string, any>([['headset.port', 8460]]);		// (not the ports the extension itself uses)
	const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'lumepad-'));
	const context = {globalState: {get: (k: string) => store.get(k), update: (k: string, v: any) => store.set(k, v)}, globalStorageUri: {fsPath: storage}, extensionPath: ROOT};
	const told: any[] = [];
	const headset = new Headset(context, {title: 'Mesh viewer', body: '<div id="main"><canvas id="viewport"></canvas><div id="scad-tooltip" class="hidden"></div><div id="scad-info"></div><pre id="scad-error" class="hidden"></pre></div>', bodyClass: 'tensors', stylesheets: ['assets/scad.css']}, {
		error:		(message: string) => told.push({command: 'error', message}),
		session:	(mode?: string, drawing?: boolean) => told.push(JSON.parse(JSON.stringify({command: 'xr', mode, drawing}))),
		allow:		async () => false,
	});
	await headset.start();
	const address = headset.addresses().at(-1);

	// a 100 mm red cube
	const P = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]].map(p => p.map(v => v * 100));
	const F = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]];
	const off = `OFF\n8 6 0\n${P.map(p => p.join(' ')).join('\n')}\n${F.map(f => `4 ${f.join(' ')} 255 0 0`).join('\n')}\n`;
	const data = {...await renderData(meshes.OFF.read(new TextEncoder().encode(off)), '.off'), unit: 'mm'};
	headset.show({
		headset: async (message: any, post: (m: any) => void) => {
			switch (message.command) {
				case 'ready':			post({command: 'model', ...data}); return;
				case 'getShaders':		return message.type === 'weave' ? {frag: asset('weave.frag')} : {vert: asset('mesh.vert'), frag: asset('mesh.frag'), beadVert: asset('bead.vert'), beadFrag: asset('bead.frag'), solidVert: asset('solid.vert'), solidFrag: asset('solid.frag'), floorVert: asset('sdf.vert'), floorFrag: asset('meshfloor.frag')};
				case 'getSlice':		return null;
			}
		},
	});

	const browser = await require('puppeteer-core').launch({executablePath: CHROME, headless: true, args: ['--enable-unsafe-swiftshader', '--enable-webgl', '--ignore-gpu-blocklist', '--ignore-certificate-errors']});
	try {
		const pad = await browser.newPage();
		await pad.setUserAgent('Mozilla/5.0 (Linux; Android 10; LPD-10W) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36');
		await pad.setViewport({width: W, height: H});
		pad.on('pageerror', (e: Error) => check(false, `Lume Pad page error: ${e.message}`));
		pad.on('console', (m: any) => (m.type() === 'error' || m.type() === 'warn') && check(false, `Lume Pad page console: ${m.text()}`));
		await pad.goto(address);
		await pad.waitForFunction(() => /triangles|faces|12/.test(document.getElementById('scad-info')?.textContent ?? '') && document.querySelector('#xr-enter button'), {timeout: 20000});
		const buttons = () => pad.$$eval('#xr-enter button', (b: HTMLElement[]) => b.map(e => e.textContent).join());
		check(await buttons() === '3D', 'on a Lume Pad there is a 3D button, and none for VR');
		// (asking for desktop sites, its browser does not say what it is: the address VS Code opens does)
		await pad.setUserAgent('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36');
		await pad.goto(`${address}?lume`);
		await pad.waitForFunction(() => /triangles|faces|12/.test(document.getElementById('scad-info')?.textContent ?? '') && document.querySelector('#xr-enter button'), {timeout: 20000});
		check(await buttons() === '3D', 'and as VS Code opens it, whatever the browser says it is');
		// where the red cube begins and ends across the screen, in each view (by its columns), over the rows of the cube's middle
		const views = async (name: string) => {
			await pause(400);
			const png = await pad.screenshot({type: 'png'});
			if (process.env.MESHVIEW_SHOTS)
				fs.writeFileSync(path.join(process.env.MESHVIEW_SHOTS, `lume-${name}.png`), png);
			const image = await (await bitmaps.PNG.load(new Uint8Array(png))).getPixels({plane: 'RGBA'});
			return [0, 1, 2, 3].map(v => {
				let from = Infinity, to = -Infinity, n = 0;
				for (let y = 100; y < H - 100; y++)
					for (let x = v; x < W; x += 4) {
						const [r, g, b] = image.pixels.subarray((y * image.width + x) * 4);
						if (r > 90 && g < 60 && b < 60) {
							from = Math.min(from, x);
							to = Math.max(to, x);
							n++;
						}
					}
				return {from, to, n};
			});
		};
		const depth = (v: number) => pad.$eval('#xr-enter input', (e: HTMLInputElement, v: number) => { e.value = String(v); e.dispatchEvent(new Event('input')); }, v);
		const tell = (vs: {from: number, to: number}[]) => vs.map(v => `${v.from}-${v.to}`).join(' ');
		const flat = await views('2d');
		told.length = 0;
		await pad.click('#xr-enter button');
		await depth(0);
		const none = await views('3d-none');
		check(told.some(m => m.command === 'xr' && m.mode === 'lume-pad' && m.drawing), `VS Code is told it is in 3D: ${JSON.stringify(told)}`);
		check(none.every((v, i) => v.n > 1000 && Math.abs(v.from - flat[i].from) <= 6 && Math.abs(v.to - flat[i].to) <= 6), `with no depth, each view is the flat picture: ${tell(flat)}, in 3D ${tell(none)}`);
		// the camera further right sees the cube's near edge, in the middle, further left
		await depth(1);
		const deep = await views('3d');
		const spread = (vs: {from: number}[]) => Math.max(...vs.map(v => v.from)) - Math.min(...vs.map(v => v.from));
		await depth(0.5);
		const half = await views('3d-half');
		// (a view's edges are on its own columns, of blocks of four: up to 7 pixels apart with no depth)
		check(spread(none) <= 7 && spread(half) > spread(none) * 4 && Math.abs(spread(deep) / spread(half) - 2) < 0.2, `the views differ as far as the depth says: ${tell(none)}; ${tell(half)}; ${tell(deep)}`);
		told.length = 0;
		await pad.click('#xr-enter button');
		const again = await views('2d-again');
		check(told.some(m => m.command === 'xr' && !m.mode) && tell(again) === tell(flat), `and 2D again, VS Code told so: ${tell(again)}, ${JSON.stringify(told)}`);
	} finally {
		await browser.close();
		headset.stop();
		fs.rmSync(storage, {recursive: true, force: true});
	}
	console.log(bad ? `${bad} FAILED` : 'all passed');
	process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
