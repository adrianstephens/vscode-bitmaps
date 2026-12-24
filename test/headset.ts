// The mesh viewer shown in a headset, for real but for the headset: src/headset.ts's server (HTTPS with its own certificate, the page
// and its files, the WebSocket) started as MeshViewerProvider starts it, and the page it serves opened in headless Chrome, which is
// given a stand-in for WebXR (a session whose frames the test steps, two eyes side by side on the canvas, hands at given places).
// Checked: the certificate (parsed and verified by Node), what is served and what is refused, the model arriving through the binary
// messages and drawn, placements and simplification following VS Code's page, the stereo pair (each eye from its own place), the model
// put in front of the eyes at its true size, held and moved by one hand and scaled by two, put back by A, and AR leaving out the floor.
// Run: npx tsc -b, then npx ts-node -T test/headset.ts   (MESHVIEW_SHOTS=dir keeps the pictures)
const path = require('path');
const fs = require('fs');
const os = require('os');
const https = require('https');
const crypto = require('crypto');
const Module = require('module');
const loadModule = Module._load;
class CancellationError extends Error {}
const anything: any = new Proxy(function () {}, {get: (_, k) => k === '__esModule' ? true : k === 'CancellationError' ? CancellationError : anything, apply: () => anything, construct: () => anything});
Module._load = function (request: string, ...rest: any[]) { return request === 'vscode' ? anything : loadModule.call(this, request, ...rest); };
const { Headset, selfSigned } = require('../out/src/headset.js');
const { renderData } = require('../out/src/meshmodel.js');
const meshes = require('@isopodlabs/binary_meshes');
const bitmaps = require('@isopodlabs/binary_bitmaps');
const { asset, pause } = require('./pagehost.js');

const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const ROOT = path.join(__dirname, '..');
const W = 800, H = 300;			// each eye a half: 400 x 300
let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

// what https.get fetches from the server, its certificate not checked (it is self-signed)
const get = (url: string) => new Promise<{status: number, body: string}>((resolve, reject) => https.get(url, {rejectUnauthorized: false}, (res: any) => {
	let body = '';
	res.on('data', (d: Buffer) => body += d);
	res.on('end', () => resolve({status: res.statusCode, body}));
}).on('error', reject));

// WebXR for the page, before it loads: sessions whose frames come when the test calls __xrStep(), the viewer and the hands where
// window.__xr says (positions only: no turn), and a layer drawing each eye into its half of the canvas
const FAKE_XR = () => {
	const xr: any = (window as any).__xr = {viewer: [0, 1.6, 0], session: undefined, sources: []};
	const rigid = (p: number[]) => {
		const t = (x: number, y: number, z: number) => new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
		return {position: {x: p[0], y: p[1], z: p[2], w: 1}, matrix: t(p[0], p[1], p[2]), inverse: {matrix: t(-p[0], -p[1], -p[2])}};
	};
	const perspective = (aspect: number, near = 0.02, far = 200) => new Float32Array([1 / aspect, 0, 0, 0, 0, 1, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, 2 * far * near / (near - far), 0]);
	class Session extends EventTarget {
		environmentBlendMode: string;
		renderState: any = {};
		callbacks: any[] = [];
		enabledFeatures: string[] = [];
		depthUsage?: string;
		depthDataFormat?: string;
		get inputSources() { return xr.sources; }
		constructor(mode: string, options: any) {
			super();
			this.environmentBlendMode = mode === 'immersive-ar' ? 'alpha-blend' : 'opaque';
			// (the room's depth, if the test has given some and the page asks for it)
			if (mode === 'immersive-ar' && xr.depth && options?.optionalFeatures?.includes('depth-sensing') && options.depthSensing?.usagePreference?.includes('gpu-optimized')) {
				this.enabledFeatures.push('depth-sensing');
				this.depthUsage = 'gpu-optimized';
				this.depthDataFormat = xr.depth.format;
			}
		}
		requestReferenceSpace(type: string) { return Promise.resolve({type}); }
		requestAnimationFrame(f: any) { this.callbacks.push(f); return this.callbacks.length; }
		updateRenderState(s: any) { Object.assign(this.renderState, s); }
		end() { xr.session = undefined; this.dispatchEvent(new Event('end')); return Promise.resolve(); }
	}
	(window as any).XRWebGLLayer = class {
		framebuffer = null;
		constructor(_session: any, private gl: WebGL2RenderingContext) {
			if (xr.failLayer) {		// (as a headset might refuse it: the session has begun, and must not be left open)
				xr.failLayer = false;
				throw new Error('no layer for you');
			}
		}
		getViewport(view: any) { const c = this.gl.canvas; return {x: view.eye === 'left' ? 0 : c.width / 2, y: 0, width: c.width / 2, height: c.height}; }
	};
	// (refused, as a Quest's browser has refused it: the page's context is made compatible from the start, and is not asked again)
	(WebGL2RenderingContext.prototype as any).makeXRCompatible = () => Promise.reject(new Error('makeXRCompatible refused'));
	Object.defineProperty(navigator, 'xr', {configurable: true, value: {
		isSessionSupported: () => Promise.resolve(true),
		requestSession: (mode: string, options: any) => Promise.resolve(xr.session = new Session(mode, options)),
	}});
	// The room's depth, as window.__xr.depth says: a wall `near` metres away over the left of each eye's view (to `split`, a fraction
	// across, each eye's), `far` over the right (0: unknown), 200 x 150 texels. As a Quest gives it (depth buffer values in a texture array), as the spec has it (luminance-alpha
	// millimetres), or integer millimetres in a texture said to be floats.
	(window as any).XRWebGLBinding = class {
		textures = new Map<string, WebGLTexture | null>();
		constructor(_session: any, private gl: WebGL2RenderingContext) {}
		getDepthInformation(view: any) {
			const gl = this.gl, d = xr.depth, w = 200, h = 150, n = 0.1, f = 100, layers = d.style === 'quest' ? 2 : 1;
			// (in an array, both eyes' layers; else a texture for each eye)
			const key = layers === 2 ? 'both' : view.eye;
			const at = (x: number, layer: number) => x < w * d.split[layers === 2 ? layer : view.eye === 'left' ? 0 : 1] ? d.near : d.far;
			if (!this.textures.has(key)) {
				this.textures.set(key, gl.createTexture());
				const target = layers === 2 ? gl.TEXTURE_2D_ARRAY : gl.TEXTURE_2D;
				gl.bindTexture(target, this.textures.get(key)!);
				gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
				gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
				const texels = (make: (m: number) => number[]) => Array.from({length: layers * h * w}, (_, i) => make(at(i % w, Math.floor(i / (w * h))))).flat();
				if (d.style === 'quest')
					gl.texImage3D(target, 0, gl.R32F, w, h, 2, 0, gl.RED, gl.FLOAT, new Float32Array(texels(m => [m ? (f - n * f / m) / (f - n) : 1])));
				else if (d.style === 'spec')
					gl.texImage2D(target, 0, gl.LUMINANCE_ALPHA, w, h, 0, gl.LUMINANCE_ALPHA, gl.UNSIGNED_BYTE, new Uint8Array(texels(m => [Math.round(m * 1000) & 255, Math.round(m * 1000) >> 8])));
				else
					gl.texImage2D(target, 0, gl.R16UI, w, h, 0, gl.RED_INTEGER, gl.UNSIGNED_SHORT, new Uint16Array(texels(m => [Math.round(m * 1000)])));
				gl.bindTexture(target, null);
			}
			return {
				texture: this.textures.get(key), width: w, height: h, rawValueToMeters: 0.001, isValid: true,
				normDepthBufferFromNormView: {matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])},
				...d.style === 'quest' ? {textureType: 'texture-array', imageIndex: view.eye === 'left' ? 0 : 1, depthNear: n, depthFar: f} : {textureType: 'texture'},
			};
		}
	};
	(window as any).__xrStep = () => {
		const s = xr.session, c = document.querySelector('canvas')!;
		if (!s)
			return false;
		const eye = (name: string, dx: number) => ({eye: name, transform: rigid([xr.viewer[0] + dx, xr.viewer[1], xr.viewer[2]]), projectionMatrix: perspective(c.width / 2 / c.height)});
		const frame = {
			getViewerPose: () => ({transform: rigid(xr.viewer), views: [eye('left', -0.032), eye('right', 0.032)]}),
			getPose: (space: any) => ({transform: rigid(space.at)}),
			// (a tracked hand's joints: where each is, its +z pointing down, so the forearm is taken to hang below the wrist)
			fillPoses: (spaces: Iterable<any>, _base: any, out: Float32Array) => {
				let i = 0;
				for (const {at} of spaces)
					out.set([1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, at[0], at[1], at[2], 1], 16 * i++);
				return true;
			},
			fillJointRadii: (spaces: Iterable<any>, out: Float32Array) => {
				let i = 0;
				for (const {radius} of spaces)
					out[i++] = radius;
				return true;
			},
		};
		const callbacks = s.callbacks;
		s.callbacks = [];
		for (const f of callbacks)
			f(performance.now(), frame);
		return true;
	};
	// a hand: its grip where `at` is (changed by the test as it moves), its buttons as given
	// a tracked hand (no controller): its 25 joints where `points` says, all of `radius`
	xr.trackedHand = (handedness: string, points: number[][], radius: number) => {
		const joints = points.map(at => ({at, radius}));
		const source = {handedness, hand: {values: () => joints.values()}, targetRaySpace: {at: points[0]}};
		xr.sources.push(source);
		return source;
	};
	xr.hand = (at: number[]) => {
		const source = {gripSpace: {at}, targetRaySpace: {at}, gamepad: {buttons: Array.from({length: 6}, () => ({pressed: false}))}};
		xr.sources.push(source);
		return source;
	};
	xr.event = (type: string, source: any) => xr.session.dispatchEvent(Object.assign(new Event(type), {inputSource: source}));
};

(async () => {
	//--- the certificate ------------------------------------------------------------------------------------------------
	{
		const made = selfSigned('Mesh viewer (VS Code)', ['localhost'], 365);
		const x509 = new crypto.X509Certificate(made.cert);
		const key = crypto.createPrivateKey(made.key);
		check(x509.verify(crypto.createPublicKey(key)) && x509.checkPrivateKey(key), 'the certificate parses, is signed by its own key, and is that key\'s');
		const days = (Date.parse(x509.validTo) - Date.now()) / 86400000;
		check(x509.subject === 'CN=Mesh viewer (VS Code)' && x509.issuer === x509.subject && /DNS:localhost/.test(x509.subjectAltName) && /IP Address:127\.0\.0\.1/.test(x509.subjectAltName) && days > 364 && days < 366,
			`it names itself, localhost and this computer's addresses, for a year: ${x509.subject}; ${x509.subjectAltName}; ${days.toFixed(1)} days`);
	}

	//--- the server -----------------------------------------------------------------------------------------------------
	const store = new Map<string, any>();
	const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'headset-'));
	const context = {globalState: {get: (k: string) => store.get(k), update: (k: string, v: any) => store.set(k, v)}, globalStorageUri: {fsPath: storage}, extensionPath: ROOT};
	const told: any[] = [];		// what the page said of itself: its 'error' and 'xr' messages, as VS Code is told them
	const allowAsked: string[] = [];	// the native viewers VS Code was asked to let in over the network, and what it is told to answer
	let allowAnswer = false;
	const headset = new Headset(context, {title: 'Mesh viewer', body: '<div id="main"><canvas id="viewport"></canvas><div id="scad-tooltip" class="hidden"></div><div id="scad-info"></div><pre id="scad-error" class="hidden"></pre></div>', bodyClass: 'tensors', stylesheets: ['assets/scad.css']}, {
		error:		(message: string) => told.push({command: 'error', message}),
		session:	(mode?: string, drawing?: boolean, room?: string) => told.push(JSON.parse(JSON.stringify({command: 'xr', mode, drawing, room}))),
		allow:		async (name: string, address: string) => { allowAsked.push(`${name} at ${address}`); await pause(100); return allowAnswer; },
	});
	await headset.start();
	const address = headset.addresses().at(-1);			// https://localhost:port/code/
	const origin = address.replace(/\/[^/]+\/$/, '');
	check(/^https:\/\/localhost:\d+\/[0-9a-f]{8}\/$/.test(address) && headset.addresses().length >= 2, `its addresses: ${headset.addresses().join(', ')}`);

	const pageHtml = await get(address);
	check(pageHtml.status === 200 && pageHtml.body.includes('out/webview/headset.js') && pageHtml.body.includes(`"@isopodlabs/maths/vector":"/${store.get('headset.code')}/node_modules/@isopodlabs/maths/esm/vector.js"`), `the page, its import map under the code: ${pageHtml.status}`);
	const served = await Promise.all(['out/webview/headset.js', 'node_modules/@isopodlabs/maths/esm/vector.js', 'assets/mesh.frag'].map(f => get(address + f)));
	check(served.every(r => r.status === 200 && r.body.length > 100), `its scripts, the packages' and the assets are served: ${served.map(r => r.status)}`);
	const refused = await Promise.all([origin + '/', origin + '/out/webview/headset.js', address + 'src/headset.ts', address + 'package.json', address + 'out/src/headset.js', address + '..%2Fpackage.json', address + 'assets/..%2F..%2Fpackage.json'].map(get));
	check(refused.every(r => r.status === 404), `without the code, or outside the page's own files, nothing is: ${refused.map(r => r.status)}`);

	// what MeshViewer would answer: a 100 mm red cube, in millimetres
	const P = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]].map(p => p.map(v => v * 100));
	const F = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]];
	const off = `OFF\n8 6 0\n${P.map(p => p.join(' ')).join('\n')}\n${F.map(f => `4 ${f.join(' ')} 255 0 0`).join('\n')}\n`;
	const data = {...await renderData(meshes.OFF.read(new TextEncoder().encode(off)), '.off'), unit: 'mm'};
	const asked: string[] = [];		// every command the page sent
	const shown = {
		headset: async (message: any, post: (m: any) => void) => {
			asked.push(message.command);
			switch (message.command) {
				case 'ready':			post({command: 'model', ...data}); return;
				case 'getShaders':		return message.type === 'xrdepth' ? {frag: asset('xrdepth.frag')} : {vert: asset('mesh.vert'), frag: asset('mesh.frag'), beadVert: asset('bead.vert'), beadFrag: asset('bead.frag'), solidVert: asset('solid.vert'), solidFrag: asset('solid.frag'), floorVert: asset('sdf.vert'), floorFrag: asset('meshfloor.frag')};
				case 'getGlyphs':		return undefined;
				case 'getSlice':		return null;
				case 'simplify':		return data.meshes.map((m: any) => ({...m, faces: m.faces.subarray(0, 6), positions: m.positions.subarray(0, 18), colors: m.colors.subarray(0, 24), edges: m.edges.subarray(0, 6), normals: m.normals?.subarray(0, 18), runs: [{texture: -1, first: 0, count: 6}]}));
			}
		},
	};
	headset.show(shown);

	const browser = await require('puppeteer-core').launch({executablePath: CHROME, headless: true, args: ['--enable-unsafe-swiftshader', '--enable-webgl', '--ignore-gpu-blocklist', '--ignore-certificate-errors']});
	try {
		const page = await browser.newPage();
		await page.setViewport({width: W, height: H});
		page.on('pageerror', (e: Error) => check(false, `page error: ${e.message}`));
		// (but for the draw refused as the page learns which sampler reads the room's depth: integers, here, said to be floats)
		page.on('console', (m: any) => (m.type() === 'error' || m.type() === 'warn') && !/Mismatch between texture format and sampler type/.test(m.text()) && check(false, `page console: ${m.text()} ${m.location()?.url ?? ''}`));
		await page.evaluateOnNewDocument(FAKE_XR);
		await page.goto(address);
		await page.waitForFunction(() => /triangles|faces|12/.test(document.getElementById('scad-info')?.textContent ?? ''), {timeout: 20000}).catch(() => {});
		const info = await page.$eval('#scad-info', (e: HTMLElement) => e.textContent);
		check(asked.includes('ready') && asked.includes('getShaders') && !!info, `the page asked for its shaders and what to draw, and has the model: ${info}`);

		const shot = async (name: string) => {
			const png = await page.screenshot({type: 'png'});
			if (process.env.MESHVIEW_SHOTS)
				fs.writeFileSync(path.join(process.env.MESHVIEW_SHOTS, `headset-${name}.png`), png);
			const image = await (await bitmaps.PNG.load(new Uint8Array(png))).getPixels({plane: 'RGBA'});
			const at = (x: number, y: number) => Array.from(image.pixels.subarray((y * image.width + x) * 4, (y * image.width + x) * 4 + 3)) as number[];
			// the red pixels of each eye's half: how many, and their middle across the half
			const red = ([r, g, b]: number[]) => r > 90 && g < 60 && b < 60;
			// what is neither the cube nor the background below the horizon (VR's clear colour; in AR, the page's, through the canvas)
			const ground = ([r, g, b]: number[]) => !(Math.abs(r - 20) <= 3 && Math.abs(g - 23) <= 3 && Math.abs(b - 28) <= 3) && !(Math.abs(r - 30) <= 2 && Math.abs(g - 30) <= 2 && Math.abs(b - 30) <= 2);
			const halves = [0, 1].map(h => {
				let n = 0, sx = 0, sy = 0, floor = 0, x0 = Infinity, x1 = -Infinity;
				for (let y = 0; y < H; y++)
					for (let x = 0; x < W / 2; x++) {
						const p = at(h * W / 2 + x, y);
						if (red(p)) {
							n++;
							x0 = Math.min(x0, x);
							x1 = Math.max(x1, x);
							sx += x;
							sy += y;
						} else if (y > 160 && y < 265 && ground(p))		// (below the horizon, above the info line)
							floor++;
					}
				return {n, x: n ? sx / n : NaN, y: n ? sy / n : NaN, floor, width: x1 - x0 + 1};
			});
			return {halves, whole: halves[0].n + halves[1].n, at};
		};

		const flat = await shot('page');
		check(flat.whole > 2000, `in the page, before VR, the cube is drawn: ${flat.whole} red pixels`);

		// placements from VS Code's page move it; so does putting it back
		headset.post(shown, {command: 'placements', transforms: [[1, 0, 0, 0, 1, 0, 0, 0, 1, 150, 0, 0]]});
		await pause(300);
		const movedFlat = await shot('page-moved');
		check(Math.abs(movedFlat.halves[0].x + movedFlat.halves[1].x - flat.halves[0].x - flat.halves[1].x) > 10 || Math.abs(movedFlat.whole - flat.whole) > 200, `objects moved in VS Code move on the headset's page: red middle ${flat.halves.map(h => h.x.toFixed(0))} -> ${movedFlat.halves.map(h => h.x.toFixed(0))}`);
		headset.post({headset() {}}, {command: 'placements', transforms: [[1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]]});
		await pause(200);
		const notOurs = await shot('page-not-ours');
		check(Math.abs(notOurs.whole - movedFlat.whole) < 50, `what another viewer posts is not sent: ${movedFlat.whole} -> ${notOurs.whole} red pixels`);
		headset.post(shown, {command: 'placements', transforms: [[1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]]});
		await pause(200);

		// simplification in VS Code: the headset's page asks for it too
		const before = asked.length;
		headset.post(shown, {command: 'tolerance', maxError: 1});
		await pause(500);
		check(asked.slice(before).includes('simplify'), `a simplification set in VS Code is asked for by the headset's page: ${asked.slice(before)}`);
		headset.post(shown, {command: 'tolerance', maxError: 0});
		await pause(300);

		//--- in VR ------------------------------------------------------------------------------------------------------
		const buttons = await page.$$eval('#xr-enter button', (b: HTMLElement[]) => b.map(e => e.textContent));
		check(buttons.join() === 'Enter VR,Enter AR (passthrough)', `with WebXR, the buttons to enter: ${buttons}`);
		// a session that fails as it is entered is ended, and said in VS Code
		await page.evaluate(() => { (window as any).__xr.failLayer = true; });
		await page.click('#xr-enter button');
		await pause(300);
		const ended = await page.evaluate(() => !(window as any).__xr.session);
		const shownAgain = await page.$eval('#xr-enter', (e: HTMLElement) => e.style.display !== 'none');
		check(ended && shownAgain && told.some(m => m.command === 'error' && /no layer for you/.test(m.message)) && told.some(m => m.command === 'xr' && !m.mode),
			`a session that fails as it is entered is ended and said in VS Code: ${JSON.stringify(told)}`);
		told.length = 0;

		await page.click('#xr-enter button');
		await pause(200);
		const step = async (n = 1) => {
			for (let i = 0; i < n; i++)
				await page.evaluate(() => (window as any).__xrStep());
		};
		await step(2);
		await pause(100);
		check(JSON.stringify(told) === JSON.stringify([{command: 'xr', mode: 'immersive-vr'}, {command: 'xr', mode: 'immersive-vr', drawing: true}]),
			`VS Code is told the session has begun, and when its first frame is drawn: ${JSON.stringify(told)}`);
		const vr = await shot('vr');
		const [left, right] = vr.halves;
		check(left.n > 300 && right.n > 300, `in VR each eye sees the cube: ${left.n} and ${right.n} red pixels`);
		// 100 mm at about 0.54 m, below the eyes: its true size (a 90 degree view 300 high: about 0.1 / 0.54 * 150 = 28 pixels across)
		const across = Math.sqrt(left.n);
		check(across > 18 && across < 45, `at its true size, in front: about ${across.toFixed(0)} pixels across`);
		check(left.y > H / 2 + 20 && Math.abs(left.x - 200) < 30, `in front, below the eyes: its middle at (${left.x.toFixed(0)}, ${left.y.toFixed(0)}) of the 400 x 300 eye`);
		// the eyes see it from their own places: the left eye sees it further right
		check(left.x - right.x > 3, `the eyes see it from their own places: the left eye's middle ${left.x.toFixed(1)}, the right's ${right.x.toFixed(1)}`);
		check(left.floor > 1000, `the floor is drawn in VR: ${left.floor} floor pixels`);

		// one hand takes hold and moves 10 cm to the right: the cube goes with it
		const hand = await page.evaluateHandle(() => (window as any).__xr.hand([0.2, 1.2, -0.3]));
		await page.evaluate((h: any) => (window as any).__xr.event('selectstart', h), hand);
		await step(2);
		await page.evaluate((h: any) => { h.gripSpace.at = [0.3, 1.2, -0.3]; }, hand);
		await step(2);
		const held = await shot('vr-held');
		check(held.halves[0].x - left.x > 20 && Math.abs(held.halves[0].n - left.n) < left.n * 0.3, `held and moved right, it follows the hand: middle ${left.x.toFixed(0)} -> ${held.halves[0].x.toFixed(0)}, ${left.n} -> ${held.halves[0].n} pixels`);

		// a second hand: the two pulled twice as far apart make it twice the size, about their middle, so it is also pushed from 0.24 m
		// beyond them to 0.48 m (from 0.54 m in front of the eyes to 0.77 m): 2 x 0.54 / 0.77 = 1.39 times as wide
		const other = await page.evaluateHandle(() => (window as any).__xr.hand([-0.1, 1.2, -0.3]));
		await page.evaluate((h: any) => (window as any).__xr.event('squeezestart', h), other);
		await step(2);
		const twoBefore = (await shot('vr-two')).halves[0];
		await page.evaluate((a: any, b: any) => { a.gripSpace.at = [0.5, 1.2, -0.3]; b.gripSpace.at = [-0.3, 1.2, -0.3]; }, hand, other);
		await step(2);
		const scaled = (await shot('vr-scaled')).halves[0];
		const grew = scaled.width / twoBefore.width;
		check(grew > 1.3 && grew < 1.5, `both hands pulled apart scale it: ${twoBefore.width} -> ${scaled.width} pixels wide (${grew.toFixed(2)} times)`);

		// let go, and A puts it back in front at its true size
		await page.evaluate((a: any, b: any) => { (window as any).__xr.event('selectend', a); (window as any).__xr.event('squeezeend', b); }, hand, other);
		await step(2);
		const kept = (await shot('vr-let-go')).halves[0];
		check(Math.abs(kept.n - scaled.n) < scaled.n * 0.1, `let go, it stays: ${scaled.n} -> ${kept.n} red pixels`);
		await page.evaluate((a: any) => { a.gamepad.buttons[4].pressed = true; }, hand);
		await step(2);
		await page.evaluate((a: any) => { a.gamepad.buttons[4].pressed = false; }, hand);
		const back = (await shot('vr-back')).halves[0];
		check(Math.abs(back.n - left.n) < left.n * 0.15 && Math.abs(back.x - left.x) < 5, `A puts it back in front: ${back.n} red pixels at ${back.x.toFixed(0)} (first ${left.n} at ${left.x.toFixed(0)})`);

		// a new model from VS Code is drawn as it comes (here: moved by VS Code's undo)
		headset.post(shown, {command: 'placements', transforms: [[1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 100]]});
		await pause(200);
		await step(1);
		const raised = (await shot('vr-raised')).halves[0];
		check(left.y - raised.y > 15, `objects moved in VS Code move in VR: middle ${left.y.toFixed(0)} -> ${raised.y.toFixed(0)}`);
		headset.post(shown, {command: 'placements', transforms: [[1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]]});
		await pause(200);

		// AR: the room shows through, with no floor over it
		await page.evaluate(() => (window as any).__xr.session.end());
		await pause(100);
		await page.click('#xr-enter button:nth-child(2)');
		await pause(200);
		await step(2);
		const ar = await shot('ar');
		check(ar.halves[0].n > 300 && ar.halves[0].floor < 50, `in AR the cube is drawn without the floor: ${ar.halves[0].n} red, ${ar.halves[0].floor} floor pixels (VR ${left.floor})`);
		check(told.some(m => m.command === 'xr' && m.room === ''), `with no depth from the headset, VS Code is told so: ${JSON.stringify(told.filter(m => m.command === 'xr'))}`);
		await page.evaluate(() => (window as any).__xr.session.end());

		// The room's depth: a wall nearer than the cube over the left half of the view hides that half, and only that; the farther
		// one over the right half hides nothing. However the headset gives it; and B or Y shows it all again.
		const split = ar.halves.map(h => h.x / (W / 2));		// (each eye's wall up to the middle of the cube it sees)
		const inRoom = async (depth: object, name: string, about: RegExp) => {
			told.length = 0;
			await page.evaluate((d: object) => { (window as any).__xr.depth = d; }, {...depth, split});
			await page.click('#xr-enter button:nth-child(2)');
			await pause(300);
			await step(2);
			const seen = await shot(`ar-${name}`);
			const [l, r] = seen.halves, room = told.find(m => m.command === 'xr' && m.room !== undefined)?.room;
			check(seen.halves.every((h, i) => h.n < ar.halves[i].n * 0.65 && h.n > ar.halves[i].n * 0.35 && h.x - ar.halves[i].x > 5),
				`${name}: behind the wall, the cube's left half is hidden: ${ar.halves.map(h => h.n)} -> ${l.n}, ${r.n} red pixels, middle ${ar.halves[0].x.toFixed(0)} -> ${l.x.toFixed(0)}`);
			check(about.test(room ?? '') && !told.some(m => m.command === 'error'), `${name}: VS Code is told how the depth comes: ${room} ${JSON.stringify(told.filter(m => m.command === 'error'))}`);
			// the edge fades, over a few pixels (the texels are two pixels here), rather than stepping from the cube to the room
			const row = Math.round(l.y), across = Array.from({length: 40}, (_, i) => seen.at(Math.round(ar.halves[0].x) - 20 + i, row));
			const fading = across.filter(([r, g, b]) => r > 50 && r < 170 && g < 30 && b < 30).length;
			const ramp = across.slice(across.findIndex(([r]) => r > 32), across.findIndex(([r]) => r === 255) + 1).map(([r]) => r);
			check(fading >= 4 && ramp.every((r, i) => !i || r >= ramp[i - 1]), `${name}: the edge fades smoothly, over ${fading} pixels: ${across.map(p => p[0]).join(' ')}`);
			return seen;
		};
		const walled = await inRoom({style: 'quest', format: 'luminance-alpha', near: 0.3, far: 0}, 'quest', /texture-array 200×150, depth buffer values 0\.1–100 m.*read as floats/);
		await page.evaluate((a: any) => { a.gamepad.buttons[5].pressed = true; }, hand);
		await step(2);
		await page.evaluate((a: any) => { a.gamepad.buttons[5].pressed = false; }, hand);
		await step(1);
		const unhidden = await shot('ar-room-off');
		check(Math.abs(unhidden.halves[0].n - ar.halves[0].n) < ar.halves[0].n * 0.05, `B: the room no longer hides it: ${unhidden.halves[0].n} red pixels (${ar.halves[0].n} with no depth)`);

		// a thumbstick pressed: from AR to VR (the floor, over the room) and back, in the one session
		const press = async (button: number) => {
			await page.evaluate((a: any, b: number) => { a.gamepad.buttons[b].pressed = true; }, hand, button);
			await step(2);
			await page.evaluate((a: any, b: number) => { a.gamepad.buttons[b].pressed = false; }, hand, button);
			await step(1);
		};
		told.length = 0;
		await press(3);
		const toVr = await shot('ar-to-vr');
		check(toVr.halves[0].floor > 1000 && told.some(m => m.command === 'xr' && m.mode === 'immersive-vr' && m.drawing && m.room === undefined),
			`the thumbstick goes to VR: ${toVr.halves[0].floor} floor pixels; ${JSON.stringify(told)}`);
		told.length = 0;
		await press(3);
		const toAr = await shot('vr-to-ar');
		check(toAr.halves[0].floor < 50 && toAr.halves[0].n > 300 && told.some(m => m.command === 'xr' && m.mode === 'immersive-ar' && m.drawing && /depth buffer values/.test(m.room)),
			`and back to AR: ${toAr.halves[0].floor} floor pixels; ${JSON.stringify(told)}`);
		await page.evaluate(() => (window as any).__xr.session.end());
		await inRoom({style: 'spec', format: 'luminance-alpha', near: 0.3, far: 1}, 'spec', /luminance-alpha, texture 200×150, 0\.001 m a unit.*read as floats/);
		await page.evaluate(() => (window as any).__xr.session.end());
		await inRoom({style: 'ushort', format: 'float32', near: 0.3, far: 1}, 'integers', /float32, texture 200×150, 0\.001 m a unit.*read as integers/);
		await page.evaluate(() => { (window as any).__xr.session.end(); (window as any).__xr.depth = undefined; });

		// The hands, from hand tracking: a finger (a hand's joints in a line, upright, 0.3 m ahead and across the cube's sight lines) hides
		// a stripe of the cube in each eye, as it is this frame, with no depth from the headset at all
		const finger = (x: number) => Array.from({length: 25}, (_, j) => [x, 1.38 + j * 0.005, -0.3]);
		await page.click('#xr-enter button:nth-child(2)');
		await pause(300);
		const tracked = await page.evaluateHandle((p: number[][]) => (window as any).__xr.trackedHand('right', p, 0.008), finger(0));
		await step(2);
		const fingered = await shot('ar-finger');
		// (the left eye, 32 mm to its left, sees it 16 pixels right of the middle)
		const stripe = Array.from({length: 21}, (_, i) => fingered.at(216, Math.round(ar.halves[0].y) - 10 + i)).filter(([r, g]) => r > 90 && g < 60).length;
		check(fingered.halves.every((h, i) => h.n < ar.halves[i].n * 0.9 && h.n > ar.halves[i].n * 0.5) && stripe === 0,
			`a tracked finger in front hides a stripe of the cube: ${ar.halves.map(h => h.n)} -> ${fingered.halves.map(h => h.n)} red pixels, ${stripe} red down the finger`);
		await page.evaluate((h: any) => { const xr = (window as any).__xr; xr.sources.splice(xr.sources.indexOf(h), 1); xr.session.end(); }, tracked);

		// The room's depth near a hand is the hand's, as it was (it lags): left out. A hand in the wall beside the cube uncovers the wall's
		// depth around it, so more of the cube shows than with the wall alone (the finger itself is off the cube).
		await page.evaluate((d: object) => { (window as any).__xr.depth = d; }, {style: 'quest', format: 'luminance-alpha', near: 0.3, far: 0, split});
		await page.click('#xr-enter button:nth-child(2)');
		await pause(300);
		const inWall = await page.evaluateHandle((p: number[][]) => (window as any).__xr.trackedHand('left', p, 0.008), finger(-0.062));
		await step(2);
		const ghost = await shot('ar-hand-in-wall');
		check(ghost.halves[0].n > walled.halves[0].n + 40, `the room's depth around a hand is left out: ${walled.halves[0].n} red pixels with the wall alone, ${ghost.halves[0].n} with a hand in it`);
		await page.evaluate((h: any) => { const xr = (window as any).__xr; xr.sources.splice(xr.sources.indexOf(h), 1); xr.session.end(); xr.depth = undefined; }, inWall);

		// A .scad file's solids shine in VR as their materials say: a ball with a highlight, and the same ball with none
		{
			const { scadFileSolids } = require('../out/src/scad/solids.js');
			const { FileReader } = require('../out/src/filereader.js');
			const ball = async (name: string, material: string) => {
				const made = await scadFileSolids(`color([1, 0, 0], ${material}) sphere(50);`, path.join(ROOT, 'ball.scad'), new FileReader());
				headset.post(shown, {command: 'model', meshes: [], instances: [], textures: [], info: '', warnings: [], unit: 'mm', up: 'z', solids: made.solids});
				await pause(400);
				await page.click('#xr-enter button');
				await pause(300);
				await step(2);
				const seen = await shot(`vr-${name}`);
				let highlight = 0;
				// (the left eye's ball, white in it where the lights are)
				for (let y = 215; y < 255; y++)
					for (let x = 190; x < 230; x++) {
						const [r, g, b] = seen.at(x, y);
						highlight += r > 150 && g > 40 && b > 40 ? 1 : 0;
					}
				await page.evaluate(() => (window as any).__xr.session.end());
				await pause(100);
				return highlight;
			};
			const dull = await ball('dull', 'specular = 0'), shiny = await ball('shiny', 'specular = 1, roughness = 0.3');
			check(shiny > dull + 5, `a solid's material is drawn in VR: ${shiny} pixels of highlight, ${dull} with specular = 0`);
			headset.post(shown, {command: 'model', ...data});
			await pause(300);
		}

		// what goes wrong on the headset is said in VS Code even with nothing shown (the editor closed)
		headset.hidden(shown);
		told.length = 0;
		await page.evaluate(() => window.dispatchEvent(new ErrorEvent('error', {message: 'something broke', filename: 'x/meshEditor.js', lineno: 12})));
		await pause(300);
		check(told.some(m => m.command === 'error' && /something broke \(meshEditor\.js:12\)/.test(m.message)), `an error on the headset is said in VS Code, with nothing shown: ${JSON.stringify(told)}`);
		headset.show(shown);
		await pause(300);

		//--- the native viewer ------------------------------------------------------------------------------------------
		// as xrviewer/src/link.cpp talks to it: plain TCP on port 8440, each message a u32 length first, its own JSON (a hello first),
		// ours unpacked as link.cpp unpacks them (the JSON, then the arrays, each part on a multiple of 8)
		const native = async (host: string) => {
			const socket = require('net').connect(8440, host);
			const came: any[] = [];
			let pending = Buffer.alloc(0), ended = false;
			socket.on('data', (chunk: Buffer) => {
				pending = Buffer.concat([pending, chunk]);
				while (pending.length >= 4 && pending.length >= 4 + pending.readUInt32LE(0)) {
					const b = pending.subarray(4, 4 + pending.readUInt32LE(0));
					pending = pending.subarray(4 + b.length);
					const up8 = (n: number) => (n + 7) & ~7, jsonLength = b.readUInt32LE(0), count = b.readUInt32LE(4);
					let at = up8(8 + jsonLength);
					const lengths = Array.from({length: count}, (_, i) => b.readUInt32LE(at + i * 4));
					at = up8(at + count * 4);
					const arrays = lengths.map(n => { const a = b.subarray(at, at + n); at = up8(at + n); return a; });
					came.push({json: JSON.parse(b.toString('utf8', 8, 8 + jsonLength)), arrays, size: b.length, end: at});
				}
			});
			socket.on('close', () => ended = true);
			const say = (message: any) => { const text = Buffer.from(JSON.stringify(message)), head = Buffer.alloc(4); head.writeUInt32LE(text.length); socket.write(Buffer.concat([head, text])); };
			await new Promise(resolve => socket.once('connect', resolve));
			return {socket, came, say, ended: () => ended};
		};
		{
			const {socket, came, say} = await native('127.0.0.1');
			await pause(200);
			check(came.length === 0, `the native viewer is told nothing before its hello: ${came.map(m => m.json.command)}`);
			say({command: 'hello', id: 'usb', name: 'Quest 3'});
			await pause(200);
			check(came[0]?.json.command === 'build' && allowAsked.length === 0, `through adb reverse (from this computer) it is let in without asking: ${came.map(m => m.json.command)}`);
			say({command: 'ready'});
			say({command: 'getShaders', requestId: 1});
			await pause(500);
			const model = came.find(m => m.json.command === 'model'), positions = model?.json.meshes[0].positions;
			const sent = data.meshes[0].positions as Float32Array;
			const got = positions && new Float32Array(new Uint8Array(model.arrays[positions['\u0000']]).buffer);
			check(!!model && positions.t === 'Float32Array' && model.end === model.size && got?.length === sent.length && got.every((v: number, i: number) => v === sent[i]),
				`the native viewer, connected over TCP, is sent the model, its arrays where the JSON says: ${came.map(m => m.json.command ?? `result ${m.json.resultId}`)}`);
			const shaders = came.find(m => m.json.resultId === 1)?.json.result;
			check(/^#version 300 es/.test(shaders?.vert ?? '') && /fragColor/.test(shaders?.frag ?? ''), 'and answered its getShaders as the page is');
			headset.post(shown, {command: 'placements', transforms: [[1, 0, 0, 0, 1, 0, 0, 0, 1, 7, 0, 0]]});
			await pause(200);
			check(came.some(m => m.json.command === 'placements' && m.json.transforms[0][9] === 7), 'and follows VS Code\'s page: its placements');
			socket.destroy();
		}
		// over the network: found by its broadcast's answer, then let in once VS Code says so, which is remembered; refused if not
		const lan = Object.values(os.networkInterfaces()).flat().find(a => a?.family === 'IPv4' && !a.internal)?.address;
		if (!lan)
			console.log('(no network address: the native viewer over the network is not checked)');
		else {
			const finder = require('dgram').createSocket('udp4');
			const answer = await new Promise<string>(resolve => {
				finder.on('message', (m: Buffer) => resolve(m.toString()));
				finder.send('isopod-mesh?', 8440, lan);
				setTimeout(() => resolve(''), 1000);
			});
			finder.close();
			check(JSON.parse(answer || '{}').port === 8440 && JSON.parse(answer).name === os.hostname(), `asked where VS Code is, it says: ${answer}`);

			const refused = await native(lan);
			refused.say({command: 'hello', id: 'stranger', name: 'Quest 3'});
			await pause(400);
			check(allowAsked.at(-1) === `Quest 3 at ${lan}` && refused.came.map(m => m.json.command).join() === 'refused' && refused.ended(),
				`from the network, VS Code is asked (${allowAsked}); told to refuse, the headset is told so and let go: ${refused.came.map(m => m.json.command)}`);
			const again = await native(lan);
			again.say({command: 'hello', id: 'stranger', name: 'Quest 3'});
			await pause(300);
			check(allowAsked.length === 1 && again.came[0]?.json.command === 'refused', 'and refused again without asking');

			allowAnswer = true;
			const friend = await native(lan);
			friend.say({command: 'hello', id: 'friend', name: 'Quest 3'});
			await pause(400);
			check(allowAsked.length === 2 && friend.came[0]?.json.command === 'build' && (store.get('headset.allowed') ?? []).includes('friend'), `let in, it is sent what the page is, and remembered: ${friend.came.map(m => m.json.command)}`);
			friend.socket.destroy();
			allowAnswer = false;
			const back = await native(lan);
			back.say({command: 'hello', id: 'friend', name: 'Quest 3'});
			await pause(300);
			check(allowAsked.length === 2 && back.came[0]?.json.command === 'build', 'and let in again without asking');
			back.socket.destroy();

			const nameless = await native(lan);
			nameless.say({command: 'ready'});
			await pause(300);
			check(allowAsked.length === 2 && nameless.came[0]?.json.command === 'refused', 'one that does not say who it is is refused');
		}

		//--- the connection ---------------------------------------------------------------------------------------------
		// VS Code gone and back: the page asks again for what to draw
		const asks = asked.filter(c => c === 'ready').length;
		headset.stop();
		await pause(300);
		const status = await page.$eval('#headset-status', (e: HTMLElement) => e.textContent);
		check(/not answering/.test(status), `with VS Code gone, the page says so: "${status}"`);
		await headset.start();
		headset.show(shown);
		await pause(3000);
		check(asked.filter(c => c === 'ready').length > asks && await page.$eval('#headset-status', (e: HTMLElement) => e.textContent) === '', 'and once it is back, connects again and asks for what to draw');
		check(await page.evaluate(() => !!(window as any).__xr.viewer && !(window as any).__stale), 'the same build leaves the page as it is');

		// back with another build (here: the page made to say it is older), the page reloads itself
		await page.evaluate(() => {
			(window as any).__stale = true;
			document.querySelector<HTMLMetaElement>('meta[name=build]')!.content = 'older';
		});
		headset.stop();
		await pause(300);
		await headset.start();
		headset.show(shown);
		await pause(5000);
		check(await page.evaluate(() => !(window as any).__stale && document.querySelector<HTMLMetaElement>('meta[name=build]')?.content !== 'older'), 'back with another build, the page reloads itself');
	} finally {
		await browser.close();
		headset.stop();
		fs.rmSync(storage, {recursive: true, force: true});
	}
	console.log(bad ? `${bad} FAILED` : 'all passed');
	process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
