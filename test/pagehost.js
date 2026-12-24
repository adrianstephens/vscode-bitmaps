// A webview page of this extension, run for real in headless Chrome with a stand-in for the extension on the other
// side: the page's files served as the webview's resource roots would serve them, its messages to the extension handed
// to `host`, and what the extension would send it posted to it. The 3D viewers' page, or the bitmap viewer's (`bitmap`), whose
// shaders are served from BitmapViewer.tsx's own table; or, for a test of some of the bitmap viewer's modules, a page of just those.
const fs = require('fs');
const path = require('path');
const http = require('http');
const bitmaps = require('@isopodlabs/binary_bitmaps');

const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const ROOT = path.join(__dirname, '..');
// (with each #include "file" replaced by the file's, as the extension's readShader does)
const asset = name => fs.readFileSync(path.join(ROOT, 'assets', name), 'utf8').replace(/^[ \t]*#extension\s+GL_GOOGLE_include_directive\b.*$/gm, '').replace(/^[ \t]*#include\s+"([^"]+)"/gm, (_, file) => asset(file));

// the bitmap viewer's shaders by name, read from the table BitmapViewer.tsx serves its page from (so no test keeps a list of its own)
const shaderFiles = () => Object.fromEntries([...fs.readFileSync(path.join(ROOT, 'src', 'BitmapViewer.tsx'), 'utf8')
	.matchAll(/'([\w-]+)':\s*\{\s*vert:\s*'([^']+)',\s*frag:\s*'([^']+)'/g)].map(([, name, vert, frag]) => [name, {vert: asset(vert), frag: asset(frag)}]));

// The page's own script, or (for a test of some modules rather than the whole viewer) one that loads `modules` ({name: 'file.js'} of
// out/webview, or a package's '@...', each put on window as its name), the shaders first if `programs`, and then sets window.ready.
// 'file.js?internals' is the module with what it does not export exported too (see `internals`).
function entry(script, modules, programs) {
	if (!modules)
		return `<script type="module" src="/out/webview/${script}"></script>`;
	return `<script type="module">
		import {handleResult} from '@isopodlabs/vscode_utils/webview/shared.js';
		window.addEventListener('message', e => handleResult(e.data));
		${programs ? `await (await import('/out/webview/bitmap/modes.js')).loadPrograms();` : ''}
		${Object.entries(modules).map(([name, file]) => `window.${name} = await import('${file.startsWith('@') ? file : `/out/webview/${file}`}');`).join('\n')}
		window.ready = true;
	</script>`;
}

// A module of tsc's with everything it declares at its top level exported, for a test of what the module keeps to itself: the source
// says by not exporting it that nothing else uses it, and the test does not change that. (It is a module of its own, apart from the file
// as other modules import it, so its state is its own.)
const internals = js => js.replace(/^(?=(?:async function|function|const|let|class) )/gm, 'export ');

// `bitmap` serves the bitmap viewer's page (its stage, overlay and menu styles) in place of the 3D viewers'
function serve(script, width, height, bitmap, modules, programs, bodyStyle = '', body, styles = ['scad.css', 'cascade.css']) {
	const types = {'.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css'};
	return new Promise(resolve => {
		const server = http.createServer((req, res) => {
			const url = decodeURIComponent(req.url.split('?')[0]);
			if (url === '/index.html') {
				res.writeHead(200, {'content-type': 'text/html'});
				res.end(bitmap ? `<!DOCTYPE html><html><head>
					<script type="importmap">${JSON.stringify({imports: {
						'@isopodlabs/vscode_utils/webview/': '/node_modules/@isopodlabs/vscode_utils/dist/webview/',
						'@isopodlabs/maths/vector': '/node_modules/@isopodlabs/maths/esm/vector.js', '@isopodlabs/maths/geometry': '/node_modules/@isopodlabs/maths/esm/geometry.js', '@isopodlabs/binary_fonts': '/node_modules/@isopodlabs/binary_fonts/esm/browser.js', '@isopodlabs/binary': '/node_modules/@isopodlabs/binary/esm/index.js', '@isopodlabs/binary_ml/browser': '/node_modules/@isopodlabs/binary_ml/esm/browser.js', '@isopodlabs/xml': '/node_modules/@isopodlabs/xml/esm/xml.js', '@isopodlabs/maths/linear': '/node_modules/@isopodlabs/maths/esm/linear.js', '@isopodlabs/maths/polynomial': '/node_modules/@isopodlabs/maths/esm/polynomial.js', '@isopodlabs/maths/real': '/node_modules/@isopodlabs/maths/esm/real.js', '@isopodlabs/planar': '/node_modules/@isopodlabs/planar/esm/index.js',
						'@isopodlabs/maths/quaternion': '/node_modules/@isopodlabs/maths/esm/quaternion.js',
						'@isopodlabs/utilities/progress': '/node_modules/@isopodlabs/utilities/esm/progress.js',
					}})}</script>
					<link rel="stylesheet" href="/node_modules/@isopodlabs/vscode_utils/assets/shared.css">
					<link rel="stylesheet" href="/assets/bitmap.css">
					<link rel="stylesheet" href="/assets/pathedit.css">
					<link rel="stylesheet" href="/assets/cascade.css">
					<script>
						// what the page sends the extension, with its buffers as text (page.evaluate and exposeFunction carry only JSON)
						const b64 = buffer => { let s = ''; for (const b of new Uint8Array(buffer)) s += String.fromCharCode(b); return btoa(s); };
						const enc = v => v instanceof ArrayBuffer ? {__buffer: b64(v)} : ArrayBuffer.isView(v) ? {__buffer: b64(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength))} : Array.isArray(v) ? v.map(enc) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, enc(x)])) : v;
						window.acquireVsCodeApi = () => ({postMessage: m => window.toHost(enc(m))});
					</script>
				</head><body>
					<div id="bitmap-root"><div id="bitmap-main"><div id="bitmap-stage"><canvas id="viewport"></canvas></div></div></div>
					${entry(script, modules, programs)}</body></html>` : `<!DOCTYPE html><html><head>
					<script type="importmap">${JSON.stringify({imports: {
						'@isopodlabs/vscode_utils/webview/': '/node_modules/@isopodlabs/vscode_utils/dist/webview/',
						'@isopodlabs/maths/vector': '/node_modules/@isopodlabs/maths/esm/vector.js', '@isopodlabs/maths/geometry': '/node_modules/@isopodlabs/maths/esm/geometry.js', '@isopodlabs/binary_fonts': '/node_modules/@isopodlabs/binary_fonts/esm/browser.js', '@isopodlabs/binary': '/node_modules/@isopodlabs/binary/esm/index.js', '@isopodlabs/binary_ml/browser': '/node_modules/@isopodlabs/binary_ml/esm/browser.js', '@isopodlabs/xml': '/node_modules/@isopodlabs/xml/esm/xml.js', '@isopodlabs/maths/linear': '/node_modules/@isopodlabs/maths/esm/linear.js', '@isopodlabs/maths/polynomial': '/node_modules/@isopodlabs/maths/esm/polynomial.js', '@isopodlabs/maths/real': '/node_modules/@isopodlabs/maths/esm/real.js', '@isopodlabs/planar': '/node_modules/@isopodlabs/planar/esm/index.js',
						'@isopodlabs/maths/quaternion': '/node_modules/@isopodlabs/maths/esm/quaternion.js',
						'@isopodlabs/utilities/progress': '/node_modules/@isopodlabs/utilities/esm/progress.js',
					}})}</script>
					${styles.map(s => `<link rel="stylesheet" href="${s.startsWith('/') ? s : `/assets/${s}`}">`).join('')}
					${body ? '' : `<style>html, body, #main { margin: 0; width: ${width}px; height: ${height}px; overflow: hidden } canvas { width: 100%; height: 100%; display: block } .hidden { display: none }</style>`}
					<script>window.acquireVsCodeApi = () => ({postMessage: m => window.toHost(m)});</script>
				</head><body style="${bodyStyle}">${body ?? '<div id="main"><canvas id="viewport"></canvas><div id="scad-tooltip" class="hidden"></div><div id="scad-info"></div><pre id="scad-error" class="hidden"></pre></div>'}
				<script type="module" src="/out/webview/${script}"></script></body></html>`);
				return;
			}
			if (served.has(url)) {
				const what = served.get(url);
				res.writeHead(200, {'content-type': 'application/octet-stream'});
				if (Buffer.isBuffer(what)) {
					served.delete(url);		// (a message's array, fetched once)
					res.end(what);
				} else {
					fs.createReadStream(what).pipe(res);
				}
				return;
			}
			const file = path.join(ROOT, url);
			if (!file.startsWith(ROOT) || !fs.existsSync(file)) {
				res.writeHead(404);
				res.end();
				return;
			}
			res.writeHead(200, {'content-type': types[path.extname(file)] ?? 'application/octet-stream'});
			res.end(/[?&]internals\b/.test(req.url) && file.endsWith('.js') ? internals(fs.readFileSync(file, 'utf8')) : fs.readFileSync(file));
		});
		server.listen(0, () => resolve(server));
	});
}

// files too big to cross as the page's messages do (a neural network's weights), served at a path of their own: serveFile(path, file);
// and the big arrays of messages, each served once
const served = new Map();
const serveFile = (url, file) => served.set(url, file);
let servedArrays = 0;

// Typed arrays across page.evaluate, which only carries JSON: as base64, or (a big one, which as text in one message can be more than the
// page takes: a PSD's layers) served for the page to fetch. Unpacking is asynchronous for that.
const BIG = 1 << 20;
const pack = v => ArrayBuffer.isView(v) ? (v.byteLength > BIG
		? {__typed: v.constructor.name, url: (url => (served.set(url, Buffer.from(v.buffer, v.byteOffset, v.byteLength)), url))(`/__array/${++servedArrays}`)}
		: {__typed: v.constructor.name, data: Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64')})
	: Array.isArray(v) ? v.map(pack) : v && typeof v === 'object' && !(v instanceof Map) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, pack(x)])) : v;
function unpack(v) {
	const un = async v => v && v.__typed ? new globalThis[v.__typed](v.url ? await (await fetch(v.url)).arrayBuffer() : Uint8Array.from(atob(v.data), c => c.charCodeAt(0)).buffer)
		: Array.isArray(v) ? Promise.all(v.map(un)) : v && typeof v === 'object' ? Object.fromEntries(await Promise.all(Object.entries(v).map(async ([k, x]) => [k, await un(x)]))) : v;
	return un(v);
}
const unpackInPage = new Function('v', `return (${unpack})(v).then(m => window.postMessage(m, '*'));`);

const pause = ms => new Promise(r => setTimeout(r, ms));

// host(message, reply) answers what the page asks: reply(result) for a request, or nothing for a notice (the bitmap viewer's shaders
// are answered here). problems(msg) is told of anything the page reports or throws. With `modules` (a bitmap page), the page is
// those modules on window, and is ready when this returns. `bodyStyle` is the 3D viewers' page's body's style (the settings a webview's
// page has there, such as --cascade-glass). PAGEHOST_GPU=1 draws on the machine's GPU (Metal) instead of SwiftShader, for timings;
// PAGEHOST_STACK=1 tells problems() where in the page an error was thrown.
async function openPage({script, width = 400, height = 300, host = () => {}, problems = m => console.log(`   page: ${m}`), bitmap = false, modules, programs = false, bodyStyle, body, styles}) {
	const server = await serve(script, width, height, bitmap || !!modules, modules, programs, bodyStyle, body, styles);
	const shaders = bitmap || modules ? shaderFiles() : {};
	const browser = await require('puppeteer-core').launch({executablePath: CHROME, headless: true, args: [process.env.PAGEHOST_GPU ? '--use-angle=metal' : '--enable-unsafe-swiftshader', '--enable-webgl', '--ignore-gpu-blocklist']});
	const page = await browser.newPage();
	await page.setViewport({width, height});
	page.on('pageerror', e => problems(`page error: ${process.env.PAGEHOST_STACK ? e.stack : e.message}`));
	page.on('console', m => (m.type() === 'error' || m.type() === 'warn') && !m.text().includes('404') && problems(`page console: ${m.text()}`));
	// (buffers the page sent come as {__buffer: base64})
	const decode = v => v && v.__buffer !== undefined ? Buffer.from(v.__buffer, 'base64') : Array.isArray(v) ? v.map(decode) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decode(x)])) : v;
	const reply = m => result => page.evaluate(unpackInPage, pack({resultId: m.requestId, result}));
	await page.exposeFunction('toHost', m => m.command === 'getShader' && (bitmap || modules) ? reply(m)({asset: asset(m.name)})
		: m.command === 'getShaders' && shaders[m.type] ? reply(m)(shaders[m.type]) : host(decode(m), reply(m)));
	await page.goto(`http://localhost:${server.address().port}/index.html`);
	if (modules)
		await page.waitForFunction('window.ready === true');
	return {
		page,
		send:		message => page.evaluate(unpackInPage, pack(message)),
		// fn run in the page on args that may hold typed arrays (page.evaluate alone carries only JSON); what it gives back is JSON
		evaluate:	(fn, ...args) => page.evaluate(`(${unpack})(${JSON.stringify(pack(args))}).then(args => (${fn})(...args))`),
		// the picture as rgba, with a lookup by pixel; kept as name.png in MESHVIEW_SHOTS when that is set
		shot:		async name => {
			const png = await page.screenshot({type: 'png'});
			if (name && process.env.MESHVIEW_SHOTS)
				fs.writeFileSync(path.join(process.env.MESHVIEW_SHOTS, `${name}.png`), png);
			const image = await (await bitmaps.PNG.load(new Uint8Array(png))).getPixels({plane: 'RGBA'});
			const at = (x, y) => Array.from(image.pixels.subarray((y * image.width + x) * 4, (y * image.width + x) * 4 + 3));
			return {at, width: image.width, height: image.height, count: test => {
				let n = 0;
				for (let y = 0; y < image.height; y++)
					for (let x = 0; x < image.width; x++)
						n += test(at(x, y)) ? 1 : 0;
				return n;
			}};
		},
		tooltipAt:	async (x, y, wait = 200) => {
			await page.mouse.move(x, y);
			await pause(wait);
			return page.$eval('#scad-tooltip', e => e.classList.contains('hidden') ? '' : e.textContent);
		},
		info:		() => page.$eval('#scad-info', e => e.textContent),
		// a turn: a drag with the right button, as the viewers take one
		turn:		async (x, y, dx, dy) => {
			await page.mouse.move(x, y);
			await page.mouse.down({button: 'right'});
			for (let i = 1; i <= 5; i++)
				await page.mouse.move(x + dx * i / 5, y + dy * i / 5);
			await page.mouse.up({button: 'right'});
			await pause(300);
		},
		zoom:		async (x, y, deltaY) => {
			await page.mouse.move(x, y);
			await page.mouse.wheel({deltaY});
			await pause(300);
		},
		browser,
		close:		async () => {
			await browser.close();
			server.close();
		},
	};
}

// The view-projection matrix of a camera at `origin` whose right, up and back axes are `basis` (a mat3's 9 numbers, by columns), with
// fovy the cotangent of half the vertical field of view, and its inverse: u_viewProj and u_unproject as the mesh viewer gives them to
// its full-screen passes (the floor, a .scad file's field), each 16 numbers by columns
function cameraUniforms({origin, basis, fovy, aspect, near = 0.05, far = 1e4}) {
	const [r, u, b] = [basis.slice(0, 3), basis.slice(3, 6), basis.slice(6, 9)];
	const dot = (a, c) => a[0] * c[0] + a[1] * c[1] + a[2] * c[2];
	// world to camera, by rows
	const view = [[...r, -dot(r, origin)], [...u, -dot(u, origin)], [...b, -dot(b, origin)], [0, 0, 0, 1]];
	const proj = [[fovy / aspect, 0, 0, 0], [0, fovy, 0, 0], [0, 0, (far + near) / (near - far), 2 * far * near / (near - far)], [0, 0, -1, 0]];
	const m = proj.map(row => [0, 1, 2, 3].map(j => row.reduce((sum, v, k) => sum + v * view[k][j], 0)));
	const columns = a => [0, 1, 2, 3].flatMap(j => a.map(row => row[j]));
	return {u_viewProj: columns(m), u_unproject: columns(inverse4(m))};
}
// The lights as the mesh viewer gives them (webview/meshEditor.ts lightUniforms; assets/lights.glsl), `strength` times as strong:
// Backlit turns them down to 0.15 and puts a light box of 1.4 behind the model
function lightUniforms(strength = 1, lightBox = 0) {
	return {u_keyLight: [-0.4, 0.6, 0.7, strength], u_fillLight: [0.7, -0.2, 0.5, 0.35 * strength], u_ambient: 0.25 * strength, u_lightBox: lightBox};
}
// a 4x4 matrix's inverse, by rows, by Gauss-Jordan elimination
function inverse4(m) {
	const a = m.map((row, i) => [...row, ...[0, 1, 2, 3].map(j => i === j ? 1 : 0)]);
	for (let c = 0; c < 4; c++) {
		const p = [c, c + 1, c + 2, c + 3].filter(i => i < 4).reduce((best, i) => Math.abs(a[i][c]) > Math.abs(a[best][c]) ? i : best, c);
		[a[c], a[p]] = [a[p], a[c]];
		const d = a[c][c];
		a[c] = a[c].map(v => v / d);
		for (let i = 0; i < 4; i++)
			if (i !== c) {
				const f = a[i][c];
				a[i] = a[i].map((v, j) => v - f * a[c][j]);
			}
	}
	return a.map(row => row.slice(4));
}

module.exports = { openPage, asset, pause, serveFile, cameraUniforms, lightUniforms };
