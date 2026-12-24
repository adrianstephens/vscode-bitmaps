// Filling in the glyphs a font lacks, in its style (the font editor's Fill missing characters offers both). With the stroke model
// (strokemodel.ts), from the strokes of the glyphs it has. Or with DeepVecFont-v2 (Wang & Liu, CVPR 2023), cut down to the part that draws
// pictures: from four glyphs of the font, both as pictures and as the sequences of commands the network reads outlines as, an encoder makes
// one latent vector for the font, and a decoder turns it and a letter into that letter's picture, 64 x 64. The pictures are traced into
// outlines, which are in the font's units, quadratic, and set in the glyph's own advance. The network's own outline decoder is not used: it is worse than
// tracing its pictures, and it is the part that is hard to run.
//
// Its data is in a frame of its own, which is what the dataset was made in: an em 24 units wide with the baseline at 24 and then everything
// moved up 4/3 (so descenders show), each glyph centred in the em by its advance, y down. Each contour starts at its topmost (then leftmost)
// point, the first contour goes clockwise (all of them do if it does), and contours are in order of their start points; lines and cubics only,
// each contour closed by a line of its own where it needs one. The network is given the commands with each one's start as well as its
// points, and every coordinate as a step of 30/128 (the network quantises them to 128 levels itself: the dataset's own 64 are its loader's).

import { float2, lerp } from '@isopodlabs/maths/vector';
import { circle } from '@isopodlabs/maths/geometry';
import { Pixels } from '../common/pixels.ts';
import { clamp } from '../common/colour.ts';
import { onnx, onnx_run, onnx_gpu } from '@isopodlabs/binary_ml/browser';
import { RPC } from '@isopodlabs/vscode_utils/webview/shared.js';
import { curveSimplify, curveVertex, parseCurve, ON_BEGIN, ON_CURVE, Curve, curveFlatten, reverseCurve, medialAxis, centreLines, traceOutline, polygonArea } from '@isopodlabs/planar';
import { traceEdges } from './vectorise2.js';

export const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const EM = 24, ZOOM = (24 - 22) / 24 * 64 / 4, MAX_COMMANDS = 50, SIZE = 64;

// A command of a path: its kind (a move, a line or a cubic, as the network numbers them) and its numbers (x y, or x1 y1 x2 y2 x y)
export const MOVE = 1, LINE = 2, CUBIC = 3;
export type Command = number[];

/** The points of an outline (y down, in font units) as the commands of the network's frame, given the font's em and the glyph's advance. */
export function framed(points: curveVertex[], advance: number, upm: number): Command[] {
	const k = EM / upm, dx = (upm - advance) / 2;
	const to = (v: curveVertex) => curveVertex((v.x + dx) * k, EM + v.y * k - ZOOM, v.flags);
	const commands: Command[] = [];
	let at = [NaN, NaN];
	const line = (x: number, y: number) => {
		// (a line that ends where the pen is adds nothing)
		if (x !== at[0] || y !== at[1])
			commands.push([LINE, x, y]);
		at = [x, y];
	};
	parseCurve(points.map(to)).run({
		Begin:		a => { commands.push([MOVE, a.x, a.y]); at = [a.x, a.y]; },
		Line:		(_a, b) => line(b.x, b.y),
		Bezier2:	(a, b, c) => { commands.push([CUBIC, a.x + 2 / 3 * (b.x - a.x), a.y + 2 / 3 * (b.y - a.y), c.x + 2 / 3 * (b.x - c.x), c.y + 2 / 3 * (b.y - c.y), c.x, c.y]); at = [c.x, c.y]; },
		Bezier3:	(_a, b, c, e) => { commands.push([CUBIC, b.x, b.y, c.x, c.y, e.x, e.y]); at = [e.x, e.y]; },
		End:		() => {},
	});
	return commands;
}

// the end of a command
const end = (c: Command) => [c[c.length - 2], c[c.length - 1]];

// (data_utils/svg_utils.py's _is_to_left_of, as it is: the higher of two points, or the one further left where the distances from the origin are the same.
// A tie between two as high is left to the order of the contour; the dataset's fonts went through FontForge, which kept a TrueType font's contours as they
// were, as these are, and turned a CFF font's the other way round.)
const above = (p: number[], q: number[]) => p[1] < q[1] || (p[0] ** 2 + p[1] ** 2 === q[0] ** 2 + q[1] ** 2 && p[0] < q[0]);

function clockwise(contour: Command[]) {
	const pts = contour.map(end);
	let det = 0;
	for (let i = 0; i < pts.length - 1; i++)
		det += pts[i][0] * pts[i + 1][1] - pts[i + 1][0] * pts[i][1];
	return det > 0;
}

// a contour the other way round
function reversed(contour: Command[]): Command[] {
	const others = contour.slice(1).reverse(), out: Command[] = [contour[0]];
	others.forEach((c, i) => {
		const was = i + 1 === others.length ? end(contour[0]) : end(others[i + 1]);
		out.push(c.length > 3 ? [CUBIC, c[3], c[4], c[1], c[2], was[0], was[1]] : [c[0], was[0], was[1]]);
	});
	return out;
}

/** What the dataset does to a path before making a sequence of it: each contour starts at its top, they are in the order of their starts, and they
 *  all go clockwise if the first does. */
export function canonical(path: Command[]): Command[] {
	const contours: Command[][] = [];
	for (const c of path) {
		if (c[0] === MOVE)
			contours.push([]);
		contours[contours.length - 1].push(c);
	}
	const starts = contours.map(contour => {
		let top = [Infinity, Infinity], at = -1;
		contour.forEach((c, i) => {
			if (above(end(c), top)) {
				top = end(c);
				at = i;
			}
		});
		return {top, contour: [[MOVE, top[0], top[1]], ...contour.slice(at + 1), ...contour.slice(1, at + 1)]};
	}).sort((a, b) => a.top[1] - b.top[1] || a.top[0] - b.top[0]);
	const flip = starts.length > 0 && !clockwise(starts[0].contour);
	return starts.flatMap(s => flip ? reversed(s.contour) : s.contour);
}

// numpy's (and torch's) rounding goes to the even one of two neighbours
const roundEven = (v: number) => {
	const r = Math.round(v);
	return Math.abs(v % 1) === 0.5 && r % 2 ? r - 1 : r;
};
const step = (v: number) => Math.max(0, Math.min(127, roundEven(v / 30 * 128)));

/** A glyph's commands as the network reads them: [command, 8 numbers] for each, the command 1 for a move, 2 a line, 3 a cubic; then 0s. The 8 are
 *  where the command begins, and then its x1 y1 x2 y2 x y (a move and a line only have the last two). Undefined where the glyph is too long for it. */
export function sequence(path: Command[]): {rows: number[][], length: number} | undefined {
	const cmds = canonical(path);
	if (cmds.length > MAX_COMMANDS)
		return undefined;
	const rows = cmds.map((c, i) => {
		const own = c[0] === CUBIC ? c.slice(1) : [0, 0, 0, 0, c[1], c[2]], from = c[0] === MOVE ? end(c) : end(cmds[i - 1]);
		return [c[0], ...[...from, ...own].map(step)];
	});
	return {rows, length: rows.length + 1};		// (one more for the end, which is a row of 0s)
}

/** A glyph as the network is given it: its commands, and its picture, 64 x 64 of how much ink there is. An outline of more commands than the network
 *  takes is simplified (more and more) until it fits. */
export function reference(points: curveVertex[], advance: number, upm: number, draw: (path: Command[]) => Float32Array) {
	for (const tol of [0, 0.003, 0.006, 0.01, 0.015, 0.025]) {
		let simpler = points;
		for (let pass = 0; tol && pass < 3; pass++)
			simpler = curveSimplify(simpler, tol * upm, {corner: Math.PI / 3});
		const path = framed(simpler, advance, upm), seq = sequence(path);
		if (seq)
			return {...seq, image: draw(path)};
	}
}

/** A path drawn in a 64 x 64 picture of how much ink there is (nonzero winding, as a font is filled), in the browser */
export function draw(path: Command[]): Float32Array {
	const canvas = document.createElement('canvas');
	canvas.width = canvas.height = SIZE;
	const ctx = canvas.getContext('2d', {willReadFrequently: true})!;
	ctx.scale(SIZE / EM, SIZE / EM);
	ctx.fill(new Path2D(path.map(c => 'MLC'[c[0] - 1] + c.slice(1).join(' ')).join(' ') + ' Z'));
	const px = ctx.getImageData(0, 0, SIZE, SIZE).data;
	return Float32Array.from({length: SIZE * SIZE}, (_, i) => px[i * 4 + 3] / 255);
}

// ------- the networks

type Session = InstanceType<typeof onnx_gpu.GpuSession>;
export type FontNetwork = 'glyph-reader' | 'glyph-writer' | 'deepvecfont-encoder' | 'deepvecfont-decoder';
let device: Promise<Awaited<ReturnType<typeof onnx_gpu.createDevice>>> | undefined;
const sessions = new Map<string, Promise<Session>>();

function gpuDevice() {
	return device ??= (async () => {
		const gpu = (navigator as Navigator & {gpu?: Parameters<typeof onnx_gpu.createDevice>[0]}).gpu;
		if (!gpu)
			throw new Error('This needs WebGPU, which this editor does not have.');
		return onnx_gpu.createDevice(gpu);
	})().catch(e => { device = undefined; throw e; });
}

// a network, from the file the extension fetches (the first time, after asking) and keeps
function network(name: FontNetwork) {
	let s = sessions.get(name);
	if (!s) {
		s = (async () => {
			const data = await RPC<ArrayBuffer | undefined>({command: 'model', name});
			if (!data?.byteLength)
				throw new Error(`The network ${name} could not be fetched.`);
			return new onnx_gpu.GpuSession(await gpuDevice(), onnx.readOnnxModel(new Uint8Array(data)).graph!);
		})();
		sessions.set(name, s);
		s.catch(() => sessions.delete(name));
	}
	return s;
}

// a normal random number each time (the network adds noise to what it sees of the font, which is part of what it was trained with)
function normal(seed: number) {
	let a = seed >>> 0;
	const uniform = () => {		// (mulberry32)
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ t >>> 15, t | 1);
		t ^= t + Math.imul(t ^ t >>> 7, t | 61);
		return ((t ^ t >>> 14) >>> 0) / 4294967296;
	};
	return () => Math.sqrt(-2 * Math.log(1 - uniform())) * Math.cos(2 * Math.PI * uniform());
}

// ------- the stroke model

const tensor	= (f: Feed) => new onnx_run.Tensor(f.type, f.shape, f.data);
const onCpu		= async (v: any) => (v.read ? await v.read() : v) as InstanceType<typeof onnx_run.Tensor>;

/** What the reader makes of the glyphs it reads of a font (strokemodel.ts laid them out): the memory the writer writes from */
export async function readFont(glyphs: Read[], upm: number) {
	const reader = await network('glyph-reader');
	const memory = await onCpu((await reader.run(Object.fromEntries(Object.entries(readerFeeds(glyphs, upm)).map(([k, f]) => [k, tensor(f)])))).mem);
	reader.trim();
	return memory;
}

/** Characters (by the model's numbers) written from a font's memory, sixteen at a time, each made an outline (y up, in font units) and told to
 *  `made` with its advance as it is; `signal` aborting ends it, with its AbortError */
export async function writeChars(memory: InstanceType<typeof onnx_run.Tensor>, chars: number[], upm: number, made: (k: number, outline: curveVertex[], advance: number) => void, signal?: AbortSignal) {
	const writer = await network('glyph-writer');
	for (let k = 0; k < chars.length; k += 16) {
		if (signal?.aborted) {
			writer.trim();
			throw signal.reason;
		}
		const batch	= chars.slice(k, k + 16);
		const out	= await writer.run({mem: memory, char: new onnx_run.Tensor('i64', [batch.length], Float64Array.from(batch)), upm: new onnx_run.Tensor('f32', [batch.length], new Float32Array(batch.length).fill(upm))});
		const got	= {points: (await onCpu(out.points)).data, shut: (await onCpu(out.shut)).data, adv: (await onCpu(out.adv)).data, count: (await onCpu(out.count)).data};
		batch.forEach((_, b) => {
			const w = written(got, b);
			made(k + b, strokeOutline(w.strokes, upm), Math.round(w.advance));
		});
	}
	writer.trim();
}

export interface Reference { rows: number[][]; length: number; image: Float32Array }

/** The pictures of every letter (A to Z, then a to z; each 64 x 64 of how much ink) the network makes of a font from four of its glyphs. */
export async function pictures(refs: Reference[], seed = 1): Promise<Pixels<1, Float32Array<ArrayBuffer>>> {
	if (refs.length !== 4)
		throw new Error('the network is given four glyphs of the font');
	const refImg = new Float32Array(4 * SIZE * SIZE), seq = new Float64Array(51 * 4 * 9), pad = new Float32Array(4 * 51);
	refs.forEach((r, g) => {
		refImg.set(r.image, g * SIZE * SIZE);
		r.rows.forEach((row, i) => seq.set(row, (i * 4 + g) * 9));
		pad.fill(1, g * 51, g * 51 + r.length);
	});
	const random = normal(seed), noise = Float32Array.from({length: 4 * 52 * 512}, random);
	const onehot = new Float64Array(52 * 52);
	for (let i = 0; i < 52; i++)
		onehot[i * 52 + i] = 1;

	const [enc, dec] = await Promise.all([network('deepvecfont-encoder'), network('deepvecfont-decoder')]);
	const z = (await enc.run({
		ref_img:	new onnx_run.Tensor('f32', [1, 4, SIZE, SIZE], refImg),
		ref_seq:	new onnx_run.Tensor('i64', [51, 4, 9], seq),
		ref_pad:	new onnx_run.Tensor('f32', [4, 1, 51], pad),
		noise:		new onnx_run.Tensor('f32', [4, 52, 512], noise),
	})).z;
	const out = (await dec.run({z, onehot: new onnx_run.Tensor('i64', [52, 52], onehot)})).image as any;
	return {width: 64, height: 64 * 52, channels:1, data: (out.read ? (await out.read()).data : out.data) as any};
}

// ------- from a picture to an outline

const cubic = (x: number) => { x = Math.abs(x); return x < 1 ? 1.5 * x ** 3 - 2.5 * x ** 2 + 1 : x < 2 ? -0.5 * x ** 3 + 2.5 * x ** 2 - 4 * x + 2 : 0; };

/** A picture made of another, `from` saying where in that each place of it is (NaN for nowhere), by bicubic interpolation (as PIL does: a = -0.5), which
 *  the edges are between the pixels of. Where is worked out every few pixels, and goes evenly between those; there is nothing outside the other. */
export function resampled(image: Pixels<1, Float32Array>, width: number, height: number, from: (x: number, y: number) => {x: number, y: number}): Pixels<1, Float32Array<ArrayBuffer>> {
	const STEP = 8, w = Math.ceil(width / STEP) + 1, h = Math.ceil(height / STEP) + 1, at = new Float64Array(w * h * 2);
	for (let j = 0, o = 0; j < h; j++)
		for (let i = 0; i < w; i++) {
			const p = from(i * STEP, j * STEP);
			at[o++] = p.x;
			at[o++] = p.y;
		}
	const out = new Float32Array(width * height), {data, width: W, height: H} = image, across = new Float64Array(4);
	for (let y = 0; y < height; y++) {
		const j = Math.floor(y / STEP), v = (y + 0.5) / STEP - j;
		for (let x = 0; x < width; x++) {
			const i = Math.floor(x / STEP), u = (x + 0.5) / STEP - i, o = (j * w + i) * 2, q = o + w * 2;
			const n0 = (1 - u) * (1 - v), n1 = u * (1 - v), n2 = (1 - u) * v, n3 = u * v;
			const sx = at[o] * n0 + at[o + 2] * n1 + at[q] * n2 + at[q + 2] * n3 - 0.5, sy = at[o + 1] * n0 + at[o + 3] * n1 + at[q + 1] * n2 + at[q + 3] * n3 - 0.5;
			if (!(sx > -2 && sy > -2 && sx < W + 1 && sy < H + 1))
				continue;
			const ix = Math.floor(sx), iy = Math.floor(sy);
			for (let d = 0; d < 4; d++)
				across[d] = ix + d - 1 >= 0 && ix + d - 1 < W ? cubic(sx - (ix + d - 1)) : 0;
			let sum = 0;
			for (let r = Math.max(0, iy - 1); r <= Math.min(H - 1, iy + 2); r++) {
				const row = r * W + ix - 1;
				let t = 0;
				for (let d = 0; d < 4; d++)
					if (across[d])
						t += data[row + d] * across[d];
				sum += t * cubic(sy - r);
			}
			out[y * width + x] = sum;
		}
	}
	return {width, height, data: out, channels: 1};
}

/** A picture's ink (where there is `level` of it or more) as an outline, in the picture's pixels: traced at `k` times the size, and fitted within `tol` of a
 *  pixel of that. Each contour goes clockwise (on the screen) round ink, the other way round a hole. */
export function traceInk(image: Pixels<1, Float32Array>, k = 4, tol = 0.75, level = 0.5): curveVertex[] {
	// (with a margin of background, so that ink reaching the picture's edge still has closed outlines)
	const big = k > 1 ? resampled(image, image.width * k, image.height * k, (x, y) => ({x: x / k, y: y / k})) : image, W = big.width + 2, H = big.height + 2, labels = new Int32Array(W * H).fill(-1);
	for (let y = 0; y < big.height; y++)
		for (let x = 0; x < big.width; x++)
			labels[(y + 1) * W + x + 1] = big.data[y * big.width + x] >= level ? 0 : -1;

	const {runs, closed} = traceEdges(labels, W, H);
	let points: curveVertex[] = [];
	runs.forEach((run, r) => {
		const n = run.length / 2;
		if (closed[r] && n > 2)
			for (let i = 0; i < n; i++)
				points.push(curveVertex(run[i * 2] - 1, run[i * 2 + 1] - 1, i === 0 ? ON_BEGIN : ON_CURVE));
	});
	if (!points.length)
		return [];
	// (fitting its own result again, a few times, takes the roughness out that a single pass leaves)
	for (let pass = 0; pass < 4; pass++)
		points = curveSimplify(points, tol, {corner: Math.PI / 3});
	return curveSimplify(points, tol, {corner: Math.PI / 3, quadratic: true}).map(v => curveVertex(v.x / k, v.y / k, v.flags));
}

/** A glyph's picture as an outline in font units (y down, quadratic, the baseline at 0): the picture's ink traced and fitted, and set in `advance`
 *  with the ink centred. Empty where the picture has no ink. */
export function outline(image: Pixels<1, Float32Array>, scale: number, upm: number, advance: number, tol = 0.75): curveVertex[] {
	const points = traceInk(image, 4, tol);
	if (!points.length)
		return [];
	// the frame's pixels to font units, the ink in the middle of the advance
	const x = (px: number) => px / image.width * upm, y = (py: number) => (py / image.height - 1 + ZOOM / EM) * upm;
	const xs = points.map(v => x(v.x)), shift = (advance || upm) / 2 - (Math.min(...xs) + Math.max(...xs)) / 2;
	return points.map(v => curveVertex(Math.round(x(v.x) + shift), Math.round(y(v.y)), v.flags));
}

// The stroke model (assistant/glyphs/train_stroke.py, made two networks by export_stroke.py): it reads some of a font's glyphs as strokes
// (centre lines with their half widths, binary_fonts' glyphStrokes) and writes the strokes of another character, the glyph being the union of
// discs along them. Here: the glyphs it reads, laid out as it was trained on them (prep4.py), the reader network's inputs made of them (as
// train_stroke.py's collate, its scatters made gathers: each token's points and their weights), and the writer's strokes made an outline.
// Plain arrays for the networks (the page makes them tensors).

export interface StrokeOptions {
	spacing?:	number;		// of the em: how close together the points round the outline are, and those along a stroke
	prune?:		number;		// a branch to an end is kept only if it is longer than this many times the half width where it leaves its junction
	straight?:	number;		// degrees: lines through a junction this near to straight on are one stroke
	corner?:	number;		// degrees: a stroke is cut where it turns more than this within `reach` (or twice its half width) either side
	reach?:		number;		// of the em
	spur?:		number;		// an open stroke hanging off another and shorter than this many of its half widths is dropped
}
const DEFAULTS: Required<StrokeOptions> = {spacing: 0.004, prune: 1.6, straight: 40, corner: 120, reach: 0.03, spur: 4};

const dist	= (a: float2, b: float2) => a.sub(b).len();

// points every `h` round a closed polygon from its start, each with the direction of the polygon there
function sampleRing(ring: float2[], h: number) {
	const	closed	= [...ring, ring[0]];
	const	at		= [0];
	for (let i = 1; i < closed.length; i++)
		at.push(at[i - 1] + dist(closed[i - 1], closed[i]));
	const	length	= at[at.length - 1], n = Math.max(8, Math.floor(length / h)), out: {p: float2, d: float2}[] = [];
	for (let k = 0, i = 1; k < n; k++) {
		const	s = k * length / n;
		while (at[i] < s)
			i++;
		const	t = (s - at[i - 1]) / ((at[i] - at[i - 1]) || 1), a = closed[i - 1], b = closed[i], e = b.sub(a);
		out.push({p: lerp(a, b, t), d: e.scale(1 / (e.len() || 1))});
	}
	return out;
}

/** A glyph's strokes: the centre lines of what its contours fill (by the non-zero rule, overlaps and all, in font units of an em of
 *  `upm`), each as discs along it, their radii its half widths */
export function glyphStrokes(curve: curveVertex[], upm: number, options: StrokeOptions = {}): circle[][] {
	const	o		= {...DEFAULTS, ...options}, h = o.spacing * upm;
	const	rings	= curveFlatten(curve, 1e-4 * upm);
	if (!rings.length)
		return [];
	// the points round the outline are those of the contours with the area on one side of them and not the other: so none where contours
	// overlap, or along a spike that goes out and back
	const	shape	= Curve.from(curve), inside = (p: float2) => shape.inside(p);
	const	off		= 1e-6 * upm;
	const	edge	= rings.flatMap(ring => sampleRing(ring, h)).filter(({p, d}) => {
		const	n = d.perp().scale(off);
		return inside(p.add(n)) !== inside(p.sub(n));
	}).map(s => s.p);
	return centreLines(medialAxis(edge, inside), {...o, spacing: h, reach: o.reach * upm});
}

const PITCH		= 0.01;			// of the em: how far apart the points of a stroke read are
const CLOSE		= 0.006;		// of the em: a stroke that ends this near where it began goes round (1.5 of glyphStrokes' spacing)
const MOST		= 1024, MANY = 32;	// the most points, and strokes, a glyph read may have
const TOK		= 8;			// points to a token of what is read
const SLOTS		= 16, K = 32;	// the strokes written: the most there are, and the points each has
export const BUDGET = 20000;	// the most points read, all glyphs together
const OFFS		= [-8, -4, -2, -1, 1, 2, 4, 8];

/** The characters the model knows, in the order it numbers them (train_stroke.py's, as its weights have them) */
export const CHARS = [..."!\"#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~¡¢£¤¥¦§¨©ª«¬®¯°±²³´µ¶·¸¹º»¼½¾¿ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖ×ØÙÚÛÜÝÞßàáâãäåæçèéêëìíîïðñòóôõö÷øùúûüýþÿĀāĂăĄąĆćĈĉĊċČčĎďĐđĒēĔĕĖėĘęĚěĜĝĞğĠġĢģĤĥĦħĨĩĪīĬĭĮįİıĲĳĴĵĶķĸĹĺĻļĽľĿŀŁłŃńŅņŇňŉŊŋŌōŎŏŐőŒœŔŕŖŗŘřŚśŜŝŞşŠšŢţŤťŦŧŨũŪūŬŭŮůŰűŲųŴŵŶŷŸŹźŻżŽžſˆˇ˘˙˚˛˜˝ΑΒΓΔΕΖΗΘΙΚΛΜΝΞΟΠΡΣΤΥΦΧΨΩαβγδεζηθικλμνξοπρςστυφχψωЀЁЂЃЄЅІЇЈЉЊЋЌЍЎЏАБВГДЕЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯабвгдежзийклмнопрстуфхцчшщъыьэюяѐёђѓєѕіїјљњћќѝўџ–—‘’‚“”„†‡•…‰‹›€™"];

/** A glyph as the model reads it: its character (index in the model's list), advance, and strokes, each as its discs (in font units at
 *  quarters) and how many (negative for one that goes round) */
export interface Read {
	char:		number;
	advance:	number;
	points:		circle[];
	sizes:		number[];
}

const cdist = (a: circle, b: circle) => a.centre.sub(b.centre).len();

// a stroke again at an even pitch along its centre line (round it, from its first point, if it goes round)
function stepped(s: circle[], pitch: number, closed: boolean) {
	const	p = closed ? [...s, s[0]] : s, at = [0];
	for (let i = 1; i < p.length; i++)
		at.push(at[i - 1] + cdist(p[i - 1], p[i]));
	const	length = at[at.length - 1], n = Math.max(2, Math.round(length / pitch) + (closed ? 0 : 1)), out: circle[] = [];
	for (let k = 0, i = 1; k < n; k++) {
		const	t = closed ? k * length / n : k * length / (n - 1);
		while (i < p.length - 1 && at[i] < t)
			i++;
		const	f = at[i] > at[i - 1] ? Math.min(1, Math.max(0, (t - at[i - 1]) / (at[i] - at[i - 1]))) : 0;
		out.push(circle.lerp(p[i - 1], p[i], f));
	}
	return out;
}

// a stroke begun where the model has them begin: one that goes round at its topmost (then leftmost) point, without its last (its first again);
// another at its higher end (then the one further left)
function ordered(s: circle[], near: number): [circle[], boolean] {
	const	above = (p: float2, q: float2) => p.y > q.y || (p.y === q.y && p.x < q.x);
	if (s.length > 3 && cdist(s[0], s[s.length - 1]) <= near) {
		const	r = s.slice(0, -1), i = r.reduce((b, p, k) => above(p.centre, r[b].centre) ? k : b, 0);
		return [[...r.slice(i), ...r.slice(0, i)], true];
	}
	return [above(s[s.length - 1].centre, s[0].centre) ? [...s].reverse() : s, false];
}

// to the quarter unit, as the model was trained on them
const quarter = (v: number) => Math.round(v * 4) / 4;

/** A glyph's strokes as the model reads them (prep4.py's `laid`), or undefined if it has none, or more than the model takes */
function laid(strokes: circle[][], upm: number, advance: number, char: number): Read | undefined {
	const	out = strokes.map(s => {
		const	[o, closed] = ordered(s, CLOSE * upm);
		const	p = stepped(o, PITCH * upm, closed);
		return {p, size: closed ? -p.length : p.length};
	});
	if (!out.length || out.length > MANY || out.reduce((t, s) => t + Math.abs(s.size), 0) > MOST)
		return undefined;
	// in order of where they begin: top to bottom (in bands of a twentieth of the em), then left to right
	const	band = (s: {p: circle[]}) => -Math.round(s.p[0].centre.y / (0.05 * upm));
	out.sort((a, b) => band(a) - band(b) || a.p[0].centre.x - b.p[0].centre.x);
	return {char, advance, points: out.flatMap(s => s.p.map(q => new circle(float2(quarter(q.centre.x), quarter(q.centre.y)), quarter(q.radius)))), sizes: out.map(s => s.size)};
}

/** A glyph outline (y up, filled non-zero) read: its strokes laid out */
export function readGlyph(curve: curveVertex[], upm: number, advance: number, char: number) {
	return laid(glyphStrokes(curve, upm), upm, advance, char);
}

/** The glyphs to read, as many as BUDGET points hold, taken in order (the model was trained on those in character order) */
export const budgeted = (glyphs: Read[]) => {
	let		used = 0;
	return glyphs.filter(g => (used + g.points.length <= BUDGET) && (used += g.points.length, true));
};

export type Feed = {type: 'f32' | 'i64', shape: number[], data: Float32Array | Float64Array};

/** The reader network's inputs, for the glyphs it reads of one font */
export function readerFeeds(glyphs: Read[], upm: number): Record<string, Feed> {
	const	strokes = glyphs.flatMap(g => g.sizes.map((z, nth) => ({g, size: Math.abs(z), shut: z < 0, nth})));
	const	N = strokes.reduce((t, s) => t + s.size, 0), T = strokes.reduce((t, s) => t + Math.ceil(s.size / TOK), 0);
	const	P = new Float32Array(N * 3), nb = new Float64Array(N * OFFS.length), pshut = new Float32Array(N), palong = new Float32Array(N), pupm = new Float32Array(N).fill(upm);
	const	tokidx = new Float64Array(T * TOK).fill(N), tokw = new Float32Array(T * TOK), tchar = new Float64Array(T), tnth = new Float64Array(T), tnum = new Float32Array(T * 4);
	let		p = 0, t = 0;
	const	at = new Map<Read, number>();
	for (const {g, size, shut, nth} of strokes) {
		const	from = at.get(g) ?? 0, start = p, ntok = Math.ceil(size / TOK);
		at.set(g, from + size);
		for (let i = 0; i < size; i++, p++) {
			const	q = g.points[from + i];
			P.set([q.centre.x, q.centre.y, q.radius], p * 3);
			OFFS.forEach((o, k) => nb[p * OFFS.length + k] = start + (shut ? ((i + o) % size + size) % size : Math.min(size - 1, Math.max(0, i + o))));
			pshut[p]	= +shut;
			palong[p]	= i / Math.max(1, size - 1 + +shut);
			const	tok = t + Math.floor(i / TOK), inTok = Math.min(TOK, size - Math.floor(i / TOK) * TOK);
			tokidx[tok * TOK + i % TOK] = p;
			tokw[tok * TOK + i % TOK]	= 1 / inTok;
		}
		for (let k = 0; k < ntok; k++, t++) {
			tchar[t]	= g.char;
			tnth[t]		= Math.min(nth, SLOTS - 1);
			tnum.set([(k + 0.5) / ntok, size / 256, g.advance / upm, +shut], t * 4);
		}
	}
	return {
		P:		{type: 'f32', shape: [N, 3], data: P},
		nb:		{type: 'i64', shape: [N, OFFS.length], data: nb},
		pshut:	{type: 'f32', shape: [N], data: pshut},
		palong:	{type: 'f32', shape: [N], data: palong},
		pupm:	{type: 'f32', shape: [N], data: pupm},
		tokidx:	{type: 'i64', shape: [T, TOK], data: tokidx},
		tokw:	{type: 'f32', shape: [T, TOK], data: tokw},
		tchar:	{type: 'i64', shape: [T], data: tchar},
		tnth:	{type: 'i64', shape: [T], data: tnth},
		tnum:	{type: 'f32', shape: [T, 4], data: tnum},
	};
}

/** What the writer network made of glyph `b` of its batch: the strokes it says there are (each K discs, in font units), whether each goes
 *  round, and the advance */
export function written(out: {points: ArrayLike<number>, shut: ArrayLike<number>, adv: ArrayLike<number>, count: ArrayLike<number>}, b: number) {
	const	count = Array.from({length: SLOTS}, (_, k) => out.count[b * SLOTS + k]);
	const	n = count.indexOf(Math.max(...count)) + 1;
	return {
		advance:	out.adv[b],
		strokes:	Array.from({length: n}, (_, k) => ({
			closed:	out.shut[b * SLOTS + k] > 0,
			points:	Array.from({length: K}, (_, i) => {
				const	at = ((b * SLOTS + k) * K + i) * 3;
				return new circle(float2(out.points[at], out.points[at + 1]), out.points[at + 2]);
			}),
		})),
	};
}

/** Strokes as an outline (y up, quadratic, at whole units, outer contours clockwise as TrueType has them): the union of discs along them, without
 *  specks and pinholes smaller than `speck` of the em across, traced and fitted to within `fit` of the em */
export function strokeOutline(strokes: {closed: boolean, points: circle[]}[], upm: number, fit = 0.002, speck = 0.015): curveVertex[] {
	const	discs = strokes.flatMap(s => s.points);
	if (!discs.length)
		return [];
	// how far outside the union each point of a grid is (or inside, negative), near its edge: the least of how far it is from what is swept between
	// two points of a stroke, looked for only round each
	const	h = 1.5 * fit * upm, near = 2 * h;
	const	box = float2.extent.from(discs.flatMap(({centre, radius}) => [centre.add(float2(radius, radius)), centre.sub(float2(radius, radius))])).grow(float2(near, near));
	const	W = Math.ceil(box.size().x / h) + 1, H = Math.ceil(box.size().y / h) + 1, far = new Float32Array(W * H).fill(near);
	const	sweep = (a: circle, b: circle) => {
		// the disc nearest a point is the one whose edge is seen square on: as far along from its foot as the radius grows with the way along
		const	d = b.centre.sub(a.centre), len = d.len(), ux = len ? d.x / len : 0, uy = len ? d.y / len : 0;
		const	grow = len ? (b.radius - a.radius) / len : 0, lean = Math.abs(grow) < 1 ? grow / Math.sqrt(1 - grow * grow) : grow * Infinity;
		const	r = Math.max(a.radius, b.radius) + near;
		const	x0 = Math.max(0, Math.floor((Math.min(a.centre.x, b.centre.x) - r - box.min.x) / h)), x1 = Math.min(W - 1, Math.ceil((Math.max(a.centre.x, b.centre.x) + r - box.min.x) / h));
		const	y0 = Math.max(0, Math.floor((Math.min(a.centre.y, b.centre.y) - r - box.min.y) / h)), y1 = Math.min(H - 1, Math.ceil((Math.max(a.centre.y, b.centre.y) + r - box.min.y) / h));
		for (let j = y0; j <= y1; j++)
			for (let i = x0; i <= x1; i++) {
				const	x = box.min.x + i * h - a.centre.x, y = box.min.y + j * h - a.centre.y;
				const	along = x * ux + y * uy, off = Math.abs(x * uy - y * ux), t = Math.min(len, Math.max(0, along + (off && off * lean)));
				const	dist = Math.sqrt((along - t) ** 2 + off * off) - a.radius - t * grow;
				if (dist < far[j * W + i])
					far[j * W + i] = dist;
			}
	};
	for (const {closed, points} of strokes)
		points.forEach((p, i) => (i || closed) && sweep(points[(i || points.length) - 1], p));

	const	rings = traceOutline((x, y) => far[Math.round((y - box.min.y) / h) * W + Math.round((x - box.min.x) / h)] ?? near, box, h).filter(r => Math.abs(polygonArea(r)) >= (speck * upm) ** 2);
	const	curve = rings.flatMap(r => r.map((p, i) => curveVertex(p.x, p.y, i ? ON_CURVE : ON_BEGIN)));
	const	fitted = curveSimplify(curve, fit * upm, {quadratic: true}).map(v => curveVertex(Math.round(v.x), Math.round(v.y), v.flags));
	return reverseCurve(fitted);
}
