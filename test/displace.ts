// texture() and displace(): an image looked up as a function of (u, v), and a shape's surface moved along its normal by a
// function. What is checked: the lookup (pixel centres, between them, repeating and held edges, the rows' order, its slope)
// here and in the shader; displace()'s field (where the surface goes, a step that never passes through it, the body's
// colour kept, the normal it is given) here and in the shader; that it meshes closed; and what is reported.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import { float3 } from '@isopodlabs/maths/vector';
import { mesher, checkMesh } from '@isopodlabs/binary_meshes';
import { parse } from '../src/scad/parser';
import { evaluate } from '../src/scad/field';
import { FileReader } from '../src/filereader';
import { SDF, emitGlsl, type Sdf } from '../src/scad/sdf';
import type { ColorFn, DisplaceFn } from '../src/scad/fnsurface';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { makeShader, close } = require('./webgl.js');

let bad = 0;
const check = (ok: boolean, what: string) => { if (!ok) { console.log('FAIL:', what); bad++; } };
const near = (a: ArrayLike<number>, b: ArrayLike<number>, tol: number) => Array.from(a).every((v, i) => Math.abs(v - b[i]) <= tol);

let seed = 7;
const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;

// a PNG of 8-bit rgba, its rows top down
function png(width: number, height: number, rgba: number[]): Buffer {
	const chunk = (type: string, data: Buffer) => {
		const body = Buffer.concat([Buffer.from(type, 'ascii'), data]), out = Buffer.alloc(body.length + 8);
		out.writeUInt32BE(data.length, 0);
		body.copy(out, 4);
		out.writeUInt32BE(zlib.crc32(body), body.length + 4);
		return out;
	};
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header.set([8, 6, 0, 0, 0], 8);
	const raw = Buffer.alloc(height * (width * 4 + 1));
	for (let j = 0; j < height; j++)
		raw.set(rgba.slice(j * width * 4, (j + 1) * width * 4), j * (width * 4 + 1) + 1);
	return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'displace-'));
// top row white then half-transparent blue, bottom row red then green: (u, v) = (0.25, 0.25) is the red
fs.writeFileSync(path.join(dir, 't.png'), png(2, 2, [255, 255, 255, 255, 0, 0, 255, 128, 255, 0, 0, 255, 0, 255, 0, 255]));
// a ramp across, for slopes: 8 wide, 1 high, red 0, 32, 64 ...
fs.writeFileSync(path.join(dir, 'ramp.png'), png(8, 1, Array.from({length: 8}, (_, i) => [i * 32, 0, 0, 255]).flat()));
// small noise, 5 by 4, for reading between pixels with a cubic
const small = Array.from({length: 5 * 4}, () => [Math.floor(rand() * 256), Math.floor(rand() * 256), Math.floor(rand() * 256), 255]).flat();
fs.writeFileSync(path.join(dir, 'small.png'), png(5, 4, small));
// noise, 256 square, red from 64 to 191: steep between pixels, as a photo is
const noise = Array.from({length: 256 * 256}, () => [64 + Math.floor(rand() * 128), 0, 0, 255]).flat();
fs.writeFileSync(path.join(dir, 'noise.png'), png(256, 256, noise));

const files = new FileReader();
const run = (source: string) => files.with(() => {
	const r = evaluate(parse(source, path.join(dir, 'main.scad'), files), path.join(dir, 'main.scad'), files, {$preview: false});
	return {sdf: r.sdf, warnings: r.warnings.filter((w: string) => !w.startsWith('$vp'))};
});

function find<K extends Sdf['k']>(s: Sdf, k: K, out: (Sdf & {k: K})[] = []): (Sdf & {k: K})[] {
	if (s.k === k)
		out.push(s as Sdf & {k: K});
	for (const c of (s as {children?: Sdf[]}).children ?? [])
		find(c, k, out);
	const body = (s as {body?: Sdf}).body;
	if (body)
		find(body, k, out);
	return out;
}
const colorFn = (s: Sdf) => find(s, 'material').map(m => m.mat.colorFn).find(f => f) as ColorFn;

// The generated field and colours in the real shader, at points: [map(p).x, map(p).y] or the colour packed in two
async function shaderAt(sdf: Sdf, points: number[][], probe: string): Promise<number[][]> {
	const g = emitGlsl(sdf);
	const code = ['vec3 g_hit;', 'vec3 g_normal;', ...g.helpers, 'vec2 map(vec3 p) {', ...g.body, '\treturn d;', '}', probe].join('\n');
	return (await makeShader(code, 'probe', g.data)).at(points);
}

(async () => {
	//--- the lookup, here --------------------------------------------------------------------------------------------
	{
		const r = await run(`img = texture("t.png"); held = texture("t.png", repeat = false);
			translate([0, 0, 0]) cube(img(0.25, 0.25)[0] + 1);
			translate([10, 0, 0]) cube(img([0.75, 0.25])[1] * 3 + 1);
			color(function(x, y, z) img(x, y)) sphere(1);`);
		check(r.warnings.length === 0, `${r.warnings}`);
		const b = r.sdf.bounds()!;
		check(Math.abs(b.max.y - 4) < 1e-6, `img(0.75, 0.25) is the green, so the second cube is 4: ${b.max.y}`);
		const parts = find(r.sdf.root, 'box');
		check(parts.some(p => Math.abs(p.size.x - 2) < 1e-6), 'img(0.25, 0.25) is the red, so the first cube is 2');
		const fn = colorFn(r.sdf.root);
		check(near(fn.at(0.25, 0.25, 0), [1, 0, 0], 1e-6), `the bottom left pixel is red: ${fn.at(0.25, 0.25, 0)}`);
		check(near(fn.at(0.25, 0.75, 0), [1, 1, 1], 1e-6), `the top left is white: ${fn.at(0.25, 0.75, 0)}`);
		check(near(fn.at(0.5, 0.5, 0), [0.5, 0.5, 0.5], 1e-6), `the middle is the four's mean: ${fn.at(0.5, 0.5, 0)}`);
		check(near(fn.at(1.25, -0.75, 0), [1, 0, 0], 1e-6), `it repeats: ${fn.at(1.25, -0.75, 0)}`);
		check(near(fn.at(0.375, 0.25, 0), [0.75, 0.25, 0], 1e-6), `a quarter of a pixel on is three quarters red: ${fn.at(0.375, 0.25, 0)}`);
		const h = await run(`held = texture("t.png", repeat = false); color(function(x, y, z) held(x, y)) sphere(1);`);
		const hf = colorFn(h.sdf.root);
		check(near(hf.at(-3, 0.25, 0), [1, 0, 0], 1e-6) && near(hf.at(5, 0.25, 0), [0, 1, 0], 1e-6), `held edges: ${hf.at(-3, 0.25, 0)} ${hf.at(5, 0.25, 0)}`);
		console.log('texture(): pixel centres, between them, the rows\' order, repeating and held');

		// and in the shader: colours that are functions of the point, the point anywhere and the image either way
		for (const [what, s, f] of [['repeating', r.sdf.root, fn], ['held', h.sdf.root, hf]] as const) {
			const pts = Array.from({length: 300}, () => [rand() * 4 - 2, rand() * 4 - 2, 0]);
			const got = await shaderAt(s, pts, 'vec2 probe(vec3 p) { g_hit = p; vec3 c = matColor(1.0); return vec2(c.x + 4.0 * c.y, c.z); }');
			let worst = 0;
			pts.forEach((p, i) => {
				const c = f.at(p[0], p[1], p[2]);
				worst = Math.max(worst, Math.abs(got[i][0] - (c[0] + 4 * c[1])), Math.abs(got[i][1] - c[2]));
			});
			check(worst < 1e-4, `${what}: the shader's lookup and the mirror's differ by ${worst}`);
			console.log(`texture() ${what}: shader agrees to ${worst.toExponential(1)}`);
		}
	}

	//--- its slope: what a displacement's step is bounded by --------------------------------------------------------
	{
		const r = await run(`ramp = texture("ramp.png"); displace(function(x, y, z) ramp(x / 8, y)[0] * 3 + 0.1 * x) cube(8);`);
		check(r.warnings.length === 0, `${r.warnings}`);
		const fn = find(r.sdf.root, 'displace')[0].fn as DisplaceFn;
		// inside a pixel the lookup is linear in x: 32/255 across a pixel, which is a unit of x, times 3, and the 0.1
		const want = Math.hypot(32 / 255 * 3 + 0.1, 0);
		let worst = 0;
		for (const x of [1.2, 2.7, 4.1, 5.9])
			worst = Math.max(worst, Math.abs(fn.slope(x, 0.5, 0) - want));
		check(worst < 1e-6, `the slope of a lookup is the pixel's: off by ${worst}`);
		console.log('a lookup\'s slope is the slope between its pixels');
	}

	//--- interpolate = "smooth" or "cubic": a cubic between the pixels ----------------------------------------------
	{
		// small.png's pixel (i, j) counted from the top left, as [r, g, b]
		const pixel = (i: number, j: number) => small.slice((j * 5 + i) * 4, (j * 5 + i) * 4 + 3).map(c => c / 255);
		// a colour of the image at (u, v), and h = its red, from the same texture()
		const read = async (how: string) => {
			const r = await run(`img = texture("small.png", ${how}); color(function(x, y, z) img(x, y)) sphere(1);
				translate([10, 0, 0]) displace(function(x, y, z) img(x, y)[0]) sphere(1);`);
			check(r.warnings.length === 0, `${how}: ${r.warnings}`);
			return {r, colour: colorFn(r.sdf.root), h: find(r.sdf.root, 'displace')[0].fn as DisplaceFn};
		};
		const linear = await read('interpolate = "linear"'), smooth = await read('interpolate = "smooth"'), cubic = await read('interpolate = "cubic"');
		const smoothHeld = await read('interpolate = "smooth", repeat = false'), cubicHeld = await read('interpolate = "cubic", repeat = false');

		// Catmull-Rom goes through the pixels; the B-spline does not (it is the mean of its neighbours, weighted 1 4 1)
		let off = 0;
		for (let i = 0; i < 5; i++)
			for (let j = 0; j < 4; j++)
				off = Math.max(off, ...cubic.colour.at((i + 0.5) / 5, 1 - (j + 0.5) / 4, 0).map((c, k) => Math.abs(c - pixel(i, j)[k])));
		check(off < 1e-6, `"cubic" goes through the pixels: off by ${off}`);
		const mean = (i: number, j: number) => [0, 1, 2].map(k => {
			let s = 0;
			for (let dj = -1; dj <= 1; dj++)
				for (let di = -1; di <= 1; di++)
					s += (di ? 1 : 4) * (dj ? 1 : 4) * pixel((i + di + 5) % 5, (j + dj + 4) % 4)[k];
			return s / 36;
		});
		check(near(smooth.colour.at(2.5 / 5, 1 - 1.5 / 4, 0), mean(2, 1), 1e-6), `"smooth" at a pixel is its neighbours' 1 4 1 mean: ${smooth.colour.at(2.5 / 5, 1 - 1.5 / 4, 0)} not ${mean(2, 1)}`);

		// the B-spline holds a straight ramp straight, away from the held edges
		const ramp = await run('ramp = texture("ramp.png", repeat = false, interpolate = "smooth"); color(function(x, y, z) ramp(x, y)) sphere(1);');
		const rf = colorFn(ramp.sdf.root);
		let bent = 0;
		for (const u of [0.19, 0.3, 0.45, 0.61, 0.68])
			bent = Math.max(bent, Math.abs(rf.at(u, 0.5, 0)[0] - (u * 8 - 0.5) * 32 / 255));
		check(bent < 1e-6, `"smooth" keeps a ramp straight: bent by ${bent}`);

		// the slope is the value's, and has no corner at the pixels' centres, where the pieces meet (bilinear's has)
		for (const [what, f] of [['smooth', smooth], ['cubic', cubic], ['smooth held', smoothHeld], ['cubic held', cubicHeld]] as const) {
			let worst = 0;
			for (let n = 0; n < 50; n++) {
				const x = rand() * 1.4 - 0.2, y = rand() * 1.4 - 0.2, e = 1e-6;
				const gx = (f.h.value(x + e, y, 0) - f.h.value(x - e, y, 0)) / (2 * e), gy = (f.h.value(x, y + e, 0) - f.h.value(x, y - e, 0)) / (2 * e);
				worst = Math.max(worst, Math.abs(f.h.slope(x, y, 0) - Math.hypot(gx, gy)) / (1 + Math.hypot(gx, gy)));
			}
			check(worst < 1e-4, `${what}: the slope and the value's differ by ${worst}`);
		}
		const jump = (f: typeof smooth) => Math.abs(f.h.slope(2.5 / 5 + 1e-9, 0.3, 0) - f.h.slope(2.5 / 5 - 1e-9, 0.3, 0));
		check(jump(linear) > 0.1, `bilinear's slope has a corner between pixels: ${jump(linear)}`);
		check(jump(smooth) < 1e-5 && jump(cubic) < 1e-5, `a cubic's has none: ${jump(smooth)}, ${jump(cubic)}`);

		// the B-spline stays within the pixels; Catmull-Rom can pass them, but no further than the box allows
		const reds = small.filter((_, k) => k % 4 === 0).map(c => c / 255), lo = Math.min(...reds), hi = Math.max(...reds);
		let below = Infinity, above = -Infinity, cubicLo = Infinity, cubicHi = -Infinity;
		for (let n = 0; n < 4000; n++) {
			const x = rand(), y = rand();
			const a = smooth.h.value(x, y, 0), b = cubic.h.value(x, y, 0);
			below = Math.min(below, a); above = Math.max(above, a);
			cubicLo = Math.min(cubicLo, b); cubicHi = Math.max(cubicHi, b);
		}
		check(below >= lo - 1e-9 && above <= hi + 1e-9, `"smooth" within the pixels: ${below}..${above} in ${lo}..${hi}`);
		const bound = cubic.h.range({min: {x: 0, y: 0, z: 0}, max: {x: 1, y: 1, z: 0}});
		check(bound[0] <= cubicLo && bound[1] >= cubicHi, `"cubic" within its bound: ${cubicLo}..${cubicHi} in ${bound}`);
		console.log('texture() interpolate: "cubic" through the pixels, "smooth" a B-spline, both smooth in slope, both bounded');

		// and in the shader, colour and field
		for (const [what, f] of [['smooth', smooth], ['cubic', cubic], ['smooth held', smoothHeld], ['cubic held', cubicHeld]] as const) {
			const pts = Array.from({length: 300}, () => [rand() * 4 - 2, rand() * 4 - 2, 0]);
			const got = await shaderAt(f.r.sdf.root, pts, 'vec2 probe(vec3 p) { g_hit = p; vec3 c = matColor(1.0); return vec2(c.x + 4.0 * c.y, c.z); }');
			let worst = 0;
			pts.forEach((p, i) => {
				const c = f.colour.at(p[0], p[1], p[2]);
				worst = Math.max(worst, Math.abs(got[i][0] - (c[0] + 4 * c[1])), Math.abs(got[i][1] - c[2]));
			});
			const near3 = Array.from({length: 500}, () => [10 + rand() * 4 - 2, rand() * 4 - 2, rand() * 4 - 2]);
			const field = await shaderAt(f.r.sdf.root, near3, 'vec2 probe(vec3 p) { return map(p); }');
			let worstField = 0;
			near3.forEach((p, i) => {
				const want = f.r.sdf.eval(float3(p[0], p[1], p[2]));
				worstField = Math.max(worstField, Math.abs(field[i][0] - want) / (1 + Math.abs(want)));
			});
			check(worst < 1e-4 && worstField < 2e-3, `${what}: the shader's lookup differs by ${worst}, its field by ${worstField}`);
			console.log(`texture() ${what}: shader agrees to ${worst.toExponential(1)}, field ${worstField.toExponential(1)}`);
		}
	}

	//--- size: the image resampled as it is read, only the smaller copy kept ------------------------------------------
	{
		const sized = async (size: string, file = 'noise.png') => {
			const r = await run(`img = texture("${file}", repeat = false, size = ${size}); s = img.size; translate([1000, 0, 0]) cube([s[0], s[1], 1]);
				color(function(x, y, z) img(x, y)) sphere(1);`);
			check(r.warnings.length === 0, `size = ${size}: ${r.warnings}`);
			const b = find(r.sdf.root, 'box')[0];
			return {r, size: [b.size.x, b.size.y], colour: colorFn(r.sdf.root)};
		};
		const quarter = await sized('64');
		check(near(quarter.size, [64, 64], 1e-9), `size = 64: img.size is ${quarter.size}`);
		// each new pixel is the mean of the 4 by 4 it covers (the file's rows are top down, the texture's bottom up)
		let off = 0;
		for (const [i, j] of [[0, 0], [5, 17], [63, 63], [30, 2]]) {
			let sum = 0;
			for (let dj = 0; dj < 4; dj++)
				for (let di = 0; di < 4; di++)
					sum += noise[((255 - (j * 4 + dj)) * 256 + i * 4 + di) * 4];
			off = Math.max(off, Math.abs(quarter.colour.at((i + 0.5) / 64, (j + 0.5) / 64, 0)[0] - sum / 16 / 255));
		}
		check(off < 1e-6, `a smaller pixel is the mean of those it covers: off by ${off}`);
		// at a size that does not divide it, every old pixel still counts once: the mean of the image is kept
		const odd = await sized('[3, 2]', 'small.png'), smallMean = [0, 1, 2].map(k => small.filter((_, n) => n % 4 === k).reduce((a, c) => a + c, 0) / 20 / 255);
		const oddMean = [0, 1, 2].map(k => [0, 1, 2].flatMap(i => [0, 1].map(j => odd.colour.at((i + 0.5) / 3, (j + 0.5) / 2, 0)[k])).reduce((a, c) => a + c, 0) / 6);
		check(near(oddMean, smallMean, 1e-6), `size = [3, 2] keeps the mean: ${oddMean} not ${smallMean}`);
		// a number never enlarges; undef keeps the proportion
		check(near((await sized('1000')).size, [256, 256], 1e-9), 'a longest side bigger than the image leaves it');
		check(near((await sized('[undef, 2]', 'small.png')).size, [3, 2], 1e-9) && near((await sized('[10, undef]', 'small.png')).size, [10, 8], 1e-9), 'undef keeps the proportion');
		// and only the smaller copy goes in the shader
		const full = await sized('undef');
		const floats = (r: typeof full.r) => emitGlsl(r.sdf.root).data.length;
		check(floats(quarter.r) < floats(full.r) / 10, `the shader's data shrinks with it: ${floats(quarter.r)} floats against ${floats(full.r)}`);
		console.log(`texture() size: resampled as it is read (shader data ${floats(full.r)} → ${floats(quarter.r)} floats)`);
	}

	//--- displace() --------------------------------------------------------------------------------------------------
	{
		const r = await run('displace(function(x, y, z) 0.5) sphere(5);');
		check(r.warnings.length === 0, `${r.warnings}`);
		const s = r.sdf;
		check(Math.abs(s.eval(float3(5.5, 0, 0))) < 1e-9 && Math.abs(s.eval(float3(0, 7, 0)) - 1.5) < 1e-9, 'a constant moves the surface out by it');
		const b = s.bounds()!;
		check(b.max.x >= 5.5 && b.max.x < 5.6, `the box grows with it: ${b.max.x}`);
		check(s.eval(float3(0, 0, 0)) < 0, 'and the middle is inside');

		// h read at the body's surface, as a mesh is displaced: (5, 0, 0) moves out by 0.5. Read where the moved point is,
		// the surface is where x - 5 = 0.1 x instead.
		const at = (await run('displace(function(x, y, z) 0.1 * x) sphere(5);')).sdf, there = (await run('displace(function(x, y, z) 0.1 * x, base = false) sphere(5);')).sdf;
		check(Math.abs(at.eval(float3(5.5, 0, 0))) < 1e-6, `h at the base: the surface at 5.5, not ${at.eval(float3(5.5, 0, 0))} from it`);
		check(Math.abs(there.eval(float3(5 / 0.9, 0, 0))) < 1e-6, `h at the point: the surface at 5.56, not ${there.eval(float3(5 / 0.9, 0, 0))} from it`);
		console.log('displace(): h read at the base point, or with base = false where the point is');
	}
	const wavy = 'displace(function(x, y, z) 0.4 * sin(x * 60) * sin(y * 60) * sin(z * 60)) sphere(5);';
	{
		const r = await run(wavy);
		check(r.warnings.length === 0, `${r.warnings}`);
		const s = r.sdf, body = new SDF({k: 'sphere', r: 5});
		const fn = find(s.root, 'displace')[0].fn as DisplaceFn;
		// the true field: the sphere's distance less h at the point of the sphere under p
		const field = (p: float3) => {
			const q = p.scale(5 / p.len());
			return body.eval(p) - fn.value(q.x, q.y, q.z);
		};
		// The step is a bound: from any point no surface is nearer than it says. Checked as a raymarcher uses it, stepping
		// in from outside on rays through the middle until it reaches the surface: the true field (the body's distance less
		// h) never changes sign on the way, and where it stops is on the surface.
		let crossed = 0, off = 0;
		for (let i = 0; i < 200; i++) {
			const r3 = float3(rand() - 0.5, rand() - 0.5, rand() - 0.5), d = r3.scale(1 / r3.len()), from = d.scale(12);
			let t = 0;
			for (let k = 0; k < 2000; k++) {
				const p = from.sub(d.scale(t)), step = s.eval(p);
				if (field(p) < -1e-6)
					crossed++;
				if (step < 1e-5)
					break;
				t += step;
			}
			off = Math.max(off, Math.abs(field(from.sub(d.scale(t)))));
		}
		check(crossed === 0, `${crossed} steps went through the surface`);
		check(off < 1e-4, `a march ends on the surface, to ${off}`);
		// and how fast the estimate changes is no more than a distance does
		let steep = 0;
		for (let i = 0; i < 20000; i++) {
			const p = float3(rand() * 12 - 6, rand() * 12 - 6, rand() * 12 - 6), q = p.add(float3(rand() - 0.5, rand() - 0.5, rand() - 0.5).scale(0.05));
			steep = Math.max(steep, Math.abs(s.eval(p) - s.eval(q)) / p.sub(q).len());
		}
		check(steep <= 1.0001, `the estimate changes ${steep} per unit`);
		console.log(`displace(): marches onto the surface (to ${off.toExponential(1)}) without passing it; changes ${steep.toFixed(3)} per unit`);

		const mesh = await mesher.meshAdaptive(s, {cells: 64});
		const stats = checkMesh(mesh);
		check(stats.open === 0 && stats.nonManifold === 0 && stats.inconsistent === 0, `the mesh: ${JSON.stringify(stats)}`);
		const ball = 4 / 3 * Math.PI * 125;
		check(Math.abs(stats.volume - ball) / ball < 0.05, `about a ball's volume: ${stats.volume} for ${ball}`);
		console.log(`displace() meshes closed: ${stats.triangles} triangles`);
	}

	//--- a steep texture: the box no bigger than its pixels let h be ----------------------------------------------------
	// h = -2 x the red, which is 64/255 to 191/255, a ball of 5 pressed in by 0.50 to 1.50: its box is the ball's, however steep
	// the noise (the lattice and the slope alone grew it 4 out), and the march still never passes through the surface
	for (const base of [true, false]) {
		const r = await run(`noise = texture("noise.png", repeat = false); displace(function(x, y, z) -2 * noise(x / 10 + 0.5, y / 10 + 0.5)[0], base = ${base}) sphere(5);`);
		check(r.warnings.length === 0, `${r.warnings}`);
		const s = r.sdf, d = find(s.root, 'displace')[0], b = s.bounds()!;
		check(Math.abs(b.max.x - 5) < 1e-9 && Math.abs(b.min.z + 5) < 1e-9, `base ${base}: the box of a ball pressed in by noise is the ball's: ${b.min.z}..${b.max.x}`);
		check(d.lo >= -2 * 191 / 255 - 1e-6 && d.hi === 0, `base ${base}: h from ${d.lo} to ${d.hi}, for -1.50..-0.50 (and 0)`);
		const fn = d.fn as DisplaceFn, body = new SDF({k: 'sphere', r: 5});
		const field = (p: float3) => {
			const q = base ? p.scale(5 / p.len()) : p;
			return body.eval(p) - fn.value(q.x, q.y, q.z);
		};
		let crossed = 0;
		for (let i = 0; i < 100; i++) {
			const r3 = float3(rand() - 0.5, rand() - 0.5, rand() - 0.5), dir = r3.scale(1 / r3.len()), from = dir.scale(12);
			let t = 0;
			for (let k = 0; k < 20000; k++) {
				const p = from.sub(dir.scale(t)), step = s.eval(p);
				if (field(p) < -1e-6)
					crossed++;
				if (step < 1e-5)
					break;
				t += step;
			}
		}
		check(crossed === 0, `base ${base}: ${crossed} steps went through the noisy surface`);
	}
	console.log('displace() of a steep texture: its box from the pixels, the march never through the surface');

	//--- functions as values: a texture or a function literal passed to a function and called through its parameter ----
	{
		const direct = await run(`noise = texture("noise.png"); displace(function(x, y, z) -noise(x / 10, y / 10)[0]) sphere(5);`);
		const want = find(direct.sdf.root, 'displace')[0].fn as DisplaceFn;
		const passed = [
			// a texture through a parameter, which shadows a texture of the same name outside
			`noise = texture("noise.png"); other = texture("t.png"); function pic(other, x, y) = -other(x / 10, y / 10)[0];
				displace(function(x, y, z) pic(noise, x, y)) sphere(5);`,
			// a function literal through a parameter, and one written inside the function, closing over a local
			`noise = texture("noise.png"); f = function(u, v) noise(u, v)[0]; function apply(g, x, y) = -g(x / 10, y / 10);
				displace(function(x, y, z) apply(f, x, y)) sphere(5);`,
			`noise = texture("noise.png");
				displace(function(x, y, z) let(k = 10, g = function(a, b) noise(a / k, b / k)) -g(x, y)[0]) sphere(5);`,
		];
		for (const src of passed) {
			const r = await run(src);
			check(r.warnings.length === 0, `${r.warnings}`);
			const got = find(r.sdf.root, 'displace')[0]?.fn as DisplaceFn | undefined;
			let worst = got ? 0 : Infinity;
			for (let i = 0; got && i < 200; i++) {
				const x = rand() * 12 - 6, y = rand() * 12 - 6, z = rand() * 12 - 6;
				worst = Math.max(worst, Math.abs(got.value(x, y, z) - want.value(x, y, z)));
			}
			check(worst < 1e-12, `a function passed as a value gives what calling it directly does (off by ${worst}): ${src}`);
		}
		const wrong = await run(`function f(g, x) = g(x); displace(function(x, y, z) f(1, x)) sphere(5);`);
		check(wrong.warnings.some(w => /not a function/.test(String(w))), `calling a number says so: ${wrong.warnings}`);
	}
	console.log('displace(): textures and function literals pass through parameters');

	//--- a texture's size in pixels: img.size, in plain scad and inside a compiled function --------------------------
	{
		// noise.png is 256 square: a ball of 256 / 64 = 4, pressed in by 256 / 128 = 2 everywhere (and .y of a vector)
		const r = await run(`noise = texture("noise.png"); s = noise.size; function pic(img, x) = -img.size[1] / 128;
			displace(function(x, y, z) pic(noise, x)) sphere(s.x / [32, 64].y);`);
		check(r.warnings.length === 0, `${r.warnings}`);
		const d = find(r.sdf.root, 'displace')[0], b = r.sdf.bounds()!;
		check(Math.abs(b.max.x - 4) < 1e-9, `the ball's radius from the texture's width: ${b.max.x}`);
		check(Math.abs((d.fn as DisplaceFn).value(1, 2, 3) + 2) < 1e-12, `h from the texture's height: ${(d.fn as DisplaceFn).value(1, 2, 3)}`);
	}
	console.log('texture size: img.size is [width, height] in pixels');

	//--- the wavy sphere both ways in the shader -------------------------------------------------------------------
	for (const base of [true, false]) {
		const s = (await run(wavy.replace(') sphere', `, base = ${base}) sphere`))).sdf;
		const pts = Array.from({length: 1000}, () => [rand() * 14 - 7, rand() * 14 - 7, rand() * 14 - 7]);
		const got = await shaderAt(s.root, pts, 'vec2 probe(vec3 p) { return map(p); }');
		let worst = 0;
		pts.forEach((p, i) => {
			const want = s.eval(float3(p[0], p[1], p[2]));
			worst = Math.max(worst, Math.abs(got[i][0] - want) / (1 + Math.abs(want)));
		});
		check(worst < 2e-3, `base = ${base}: the shader's field and the mirror's differ by ${worst}`);
		console.log(`displace(base = ${base}): shader agrees to ${worst.toExponential(1)}`);
	}

	//--- with the normal and a texture, coloured, moved: the shader and the mirror ------------------------------------
	{
		const r = await run(`img = texture("t.png");
			translate([3, 1, 0]) rotate([0, 0, 30])
			displace(function(x, y, z, nx, ny, nz) 0.3 * img(atan2(y, x) / 360, z / 10)[0] * (1 - abs(nz)))
			color("red") cylinder(r = 4, h = 10);`);
		check(r.warnings.length === 0, `${r.warnings}`);
		const s = r.sdf;
		const d = find(s.root, 'displace')[0];
		check(d.fn.normal, 'a function of six is given the normal');
		const b = s.bounds()!;
		const pts = Array.from({length: 2000}, () => [0, 1, 2].map(k => b.min[(['x', 'y', 'z'] as const)[k]] - 1 + rand() * (b.max[(['x', 'y', 'z'] as const)[k]] - b.min[(['x', 'y', 'z'] as const)[k]] + 2)));
		const got = await shaderAt(s.root, pts, 'vec2 probe(vec3 p) { return map(p); }');
		let worst = 0, wrongColour = 0;
		pts.forEach((p, i) => {
			const want = s.eval(float3(p[0], p[1], p[2]));
			worst = Math.max(worst, Math.abs(got[i][0] - want) / (1 + Math.abs(want)));
			if (Math.abs(want) < 0.5 && Math.round(got[i][1]) !== s.material(float3(p[0], p[1], p[2])))
				wrongColour++;
		});
		check(worst < 2e-3, `the shader's field and the mirror's differ by ${worst}`);
		check(wrongColour === 0, `${wrongColour} points near the surface have another colour`);
		check(s.material(float3(3, 1, 5)) === 1, 'the body\'s colour shows through');
		// the side of the cylinder moves by the red of the image there, its caps (nz = 1) not at all
		const capTop = s.eval(float3(3, 1, 10));
		check(Math.abs(capTop) < 1e-6, `the top cap does not move: ${capTop}`);
		console.log(`displace() with the normal and a texture: shader agrees to ${worst.toExponential(1)}`);
	}

	//--- what is reported --------------------------------------------------------------------------------------------
	for (const [source, what] of [
		['displace(3) cube(1);', 'not a function'],
		['displace(function(x, y, z) [x, y]) cube(1);', 'a vector'],
		['displace(function(x, y) x) cube(1);', 'too few parameters'],
		['displace(function(x, y, z) 1) square(1);', 'a 2-D shape'],
		['img = texture("nosuch.png"); color(function(x, y, z) img(x, y)) cube(1);', 'a missing image'],
		['img = texture("t.png"); color(img) cube(1);', 'a texture as a colour, which takes (u, v)'],
		['img = texture("t.png"); color(function(x, y, z) img(x)) cube(1);', 'a lookup without v'],
		['img = texture("t.png", interpolate = "bicubic"); color(function(x, y, z) img(x, y)) cube(1);', 'an interpolation there is not'],
		['img = texture("t.png", size = [0, 4]); color(function(x, y, z) img(x, y)) cube(1);', 'a size of no pixels'],
	]) {
		const r = await run(source);
		check(r.warnings.length > 0, `${what} should be reported`);
	}
	console.log('errors are reported');

	await close();
	fs.rmSync(dir, {recursive: true});
	console.log(bad ? `${bad} FAILED` : 'ok');
	process.exit(bad ? 1 : 0);
})();
