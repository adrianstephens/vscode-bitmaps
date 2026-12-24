// Draws a model with the mesh viewer's real raymarcher (assets/sdf.frag with its includes, and the generated map() spliced in)
// in headless Chrome, and reports what it cost: the time to compile and link the shader and draw the first frame, and
// then the time per frame. Only the model is drawn (the floor is the floor pass's), from straight above, framed the way
// the mesh viewer frames a .scad file. Shared by the tests that need a picture or a cost rather than a value. PAGEHOST_GPU=1
// draws on the machine's GPU instead of SwiftShader, as test/pagehost.js does, for timings that mean something.
const { emitGlsl, SDF } = require('../out/src/scad/sdf.js');
const bounds3 = s => new SDF(s).bounds();

const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const { asset, cameraUniforms, lightUniforms } = require('./pagehost.js');	// (includes expanded, as the extension's readShader does)

let browserPromise;
function getBrowser() {
	browserPromise ??= require('puppeteer-core').launch({executablePath: CHROME, headless: true, args: [process.env.PAGEHOST_GPU ? '--use-angle=metal' : '--enable-unsafe-swiftshader', '--enable-webgl', '--ignore-gpu-blocklist']});
	return browserPromise;
}
async function close() {
	if (browserPromise)
		await (await browserPromise).close();
	browserPromise = undefined;
}

// runs in the page
function IN_PAGE({vert, frag, width, height, uniforms, frames, batch, room}) {
	const canvas = document.createElement('canvas');
	canvas.width = width; canvas.height = height;
	const gl = canvas.getContext('webgl2', {preserveDrawingBuffer: true});
	const one = new Uint8Array(4);
	const t0 = performance.now();
	const compile = (type, src) => {
		const s = gl.createShader(type);
		gl.shaderSource(s, src); gl.compileShader(s);
		return s;
	};
	const program = gl.createProgram();
	const vs = compile(gl.VERTEX_SHADER, vert), fs = compile(gl.FRAGMENT_SHADER, frag);
	gl.attachShader(program, vs); gl.attachShader(program, fs);
	gl.linkProgram(program);
	if (!gl.getProgramParameter(program, gl.LINK_STATUS))
		return {error: gl.getShaderInfoLog(fs) || gl.getProgramInfoLog(program)};
	gl.useProgram(program);
	const buffer = gl.createBuffer();
	gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
	gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]), gl.STATIC_DRAW);
	const loc = gl.getAttribLocation(program, 'a_position');
	gl.enableVertexAttribArray(loc);
	gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
	gl.viewport(0, 0, width, height);
	if (batch.length) {
		// the leaves of a big union, which sdBatch() walks (see sdf.ts's emitBatch): RGBA32F, 1024 texels to a row
		const rows = Math.ceil(batch.length / 4 / 1024), padded = new Float32Array(rows * 1024 * 4);
		padded.set(batch);
		gl.activeTexture(gl.TEXTURE1);
		gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 1024, rows, 0, gl.RGBA, gl.FLOAT, padded);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
		gl.uniform1i(gl.getUniformLocation(program, 'u_batch'), 1);
		gl.activeTexture(gl.TEXTURE0);
	}
	// every other sampler on a unit of its own, with nothing bound: samplers of different types left on unit 0 together make every draw fail
	['u_glyphs', 'u_room', 'u_roomScan', 'u_environment', 'u_envDistance'].forEach((name, i) => {
		const l = gl.getUniformLocation(program, name);
		if (l)
			gl.uniform1i(l, 2 + i);
	});
	// the room's picture, as the native viewer gives it (environment.glsl): its light levels, each level of its mips given, all seen,
	// and the room's distance everywhere
	if (room) {
		const faces = [gl.TEXTURE_CUBE_MAP_POSITIVE_X, gl.TEXTURE_CUBE_MAP_NEGATIVE_X, gl.TEXTURE_CUBE_MAP_POSITIVE_Y, gl.TEXTURE_CUBE_MAP_NEGATIVE_Y, gl.TEXTURE_CUBE_MAP_POSITIVE_Z, gl.TEXTURE_CUBE_MAP_NEGATIVE_Z];
		gl.activeTexture(gl.TEXTURE5);
		gl.bindTexture(gl.TEXTURE_CUBE_MAP, gl.createTexture());
		room.levels.forEach((level, m) => level.forEach((texels, f) => {
			const size = room.size >> m;
			gl.texImage2D(faces[f], m, gl.RGBA16F, size, size, 0, gl.RGBA, gl.FLOAT, new Float32Array(texels));
		}));
		gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
		gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
		gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MAX_LEVEL, room.levels.length - 1);
		gl.activeTexture(gl.TEXTURE6);
		gl.bindTexture(gl.TEXTURE_CUBE_MAP, gl.createTexture());
		const far = new Float32Array(room.size * room.size).fill(room.distance);
		faces.forEach(face => gl.texImage2D(face, 0, gl.R16F, room.size, room.size, 0, gl.RED, gl.FLOAT, far));
		gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
		gl.activeTexture(gl.TEXTURE0);
	}
	for (const name in uniforms) {
		const l = gl.getUniformLocation(program, name), v = uniforms[name];
		if (!l) continue;
		if (name === 'u_basis') gl.uniformMatrix3fv(l, false, v);
		else if (Array.isArray(v) && v.length === 16) gl.uniformMatrix4fv(l, false, v);
		else if (Array.isArray(v)) (v.length === 3 ? gl.uniform3fv : gl.uniform4fv).call(gl, l, v);
		else gl.uniform1f(l, v);
	}
	const draw = () => { gl.drawArrays(gl.TRIANGLES, 0, 6); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, one); };
	draw();
	const compileMs = performance.now() - t0;
	let frameMs = Infinity;
	for (let round = 0; round < 3; round++) {
		const t = performance.now();
		for (let i = 0; i < frames; i++) draw();
		frameMs = Math.min(frameMs, (performance.now() - t) / frames);
	}
	return {compileMs, frameMs, glError: gl.getError(), png: canvas.toDataURL("image/png")};
}

// -> {compileMs, frameMs, png (a data URL)}, or {error} if the shader did not compile
// (`uniforms`: more, or others, as the near clip's u_near)
// The room's picture for `render`'s `room`: the light coming from each direction (light(x, y, z) -> [r, g, b], linear), as cube map faces
// of `size` texels with their mips (box filtered), the room `distance` metres away all round
function roomCube(light, size = 32, distance = 3) {
	const direction = [
		(s, t) => [1, -t, -s], (s, t) => [-1, -t, s], (s, t) => [s, 1, t], (s, t) => [s, -1, -t], (s, t) => [s, -t, 1], (s, t) => [-s, -t, -1],
	];
	let level = direction.map(dir => {
		const texels = [];
		for (let j = 0; j < size; j++)
			for (let i = 0; i < size; i++) {
				const [x, y, z] = dir((i + 0.5) / size * 2 - 1, (j + 0.5) / size * 2 - 1), l = Math.hypot(x, y, z);
				texels.push(...light(x / l, y / l, z / l), 1);
			}
		return texels;
	});
	const levels = [level];
	for (let n = size / 2; n >= 1; n /= 2) {
		level = level.map(face => {
			const out = [];
			for (let j = 0; j < n; j++)
				for (let i = 0; i < n; i++)
					for (let c = 0; c < 4; c++)
						out.push([0, 1].reduce((sum, dj) => sum + [0, 1].reduce((s2, di) => s2 + face[((2 * j + dj) * 2 * n + 2 * i + di) * 4 + c], 0), 0) / 4);
			return out;
		});
		levels.push(level);
	}
	return {size, distance, levels};
}

async function render(sdf, {width = 800, height = 600, frames = 3, basis = [1, 0, 0, 0, 1, 0, 0, 0, 1], zoom = 1, at, uniforms = {}, room} = {}) {
	const box = bounds3(sdf);
	const g = emitGlsl(sdf);
	const code = [...g.helpers, 'vec2 map(vec3 p) {', ...g.body, '\treturn d;', '}'].join('\n');
	const frag = asset('sdf.frag').replace('//@sdf', code);
	const middle = [(box.min.x + box.max.x) / 2, (box.min.y + box.max.y) / 2, (box.min.z + box.max.z) / 2];
	const half = [(box.max.x - box.min.x) / 2, (box.max.y - box.min.y) / 2, (box.max.z - box.min.z) / 2];
	const fovy = 1 / Math.tan(Math.PI / 6);
	const distance = Math.hypot(...half) / Math.sin(Math.atan(1 / fovy)) * 1.1 / zoom;
	// the camera looks at `at` (the model's middle unless told otherwise), from `distance` back along the basis' third axis
	const target = at ?? middle;
	const origin = [target[0] + basis[6] * distance, target[1] + basis[7] * distance, target[2] + basis[8] * distance];
	const page = await (await getBrowser()).newPage();
	try {
		return await page.evaluate(IN_PAGE, {
			vert: asset('sdf.vert'), frag, width, height, frames, batch: Array.from(g.data), room,
			uniforms: {
				u_floorOn: 1, u_pixel: 2 / (fovy * height), u_labelPixel: 2 / (fovy * height), u_debug: 0,
				u_center: middle, u_half: half, u_origin: origin,
				u_basis: basis, ...cameraUniforms({origin, basis, fovy, aspect: width / height}),
				u_glyphInfo: [0, 0, 0, 0],
				...lightUniforms(),
				...uniforms,
			},
		});
	} finally {
		await page.close();
	}
}

module.exports = { render, close, roomCube };
