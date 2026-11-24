// Filling in the glyphs a font lacks, in its style, with DeepVecFont-v2 (Wang & Liu, CVPR 2023), cut down to the part that draws pictures: from
// four glyphs of the font, both as pictures and as the sequences of commands the network reads outlines as, an encoder makes one latent
// vector for the font, and a decoder turns it and a letter into that letter's picture, 64 x 64. The pictures are traced into outlines, which
// are in the font's units, quadratic, and set in the glyph's own advance. The network's own outline decoder is not used: it is worse than
// tracing its pictures, and it is the part that is hard to run.
//
// Its data is in a frame of its own, which is what the dataset was made in: an em 24 units wide with the baseline at 24 and then everything
// moved up 4/3 (so descenders show), each glyph centred in the em by its advance, y down. Each contour starts at its topmost (then leftmost)
// point, the first contour goes clockwise (all of them do if it does), and contours are in order of their start points; lines and cubics only,
// each contour closed by a line of its own where it needs one. The network is given the commands with each one's start as well as its
// points, and every coordinate as a step of 30/128 (the network quantises them to 128 levels itself: the dataset's own 64 are its loader's).

import { onnx, onnx_run, onnx_gpu } from '@isopodlabs/binary_ml/browser';
import { RPC } from '@isopodlabs/vscode_utils/webview/shared.js';
import { curveSimplify, curveVertex, parseCurve, ON_BEGIN, ON_CURVE } from '@isopodlabs/binary_fonts/curves';
import { traceEdges } from '../bitmap/vectorise.js';

export const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const EM = 24, ZOOM = (24 - 22) / 24 * 64 / 4, MAX_COMMANDS = 50, SIZE = 64, TRACE = 256;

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

// a network, from the file the extension reads (it has them in the folder its settings name)
function network(name: 'encoder' | 'decoder') {
	let s = sessions.get(name);
	if (!s) {
		s = (async () => {
			const data = await RPC<ArrayBuffer | undefined>({command: 'fontModel', name});
			if (!data)
				throw new Error(`The ${name} network is not available: set bitmaps.deepvecfont.modelFolder to the folder with encoder.onnx and decoder.onnx.`);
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

export interface Reference { rows: number[][]; length: number; image: Float32Array }

/** The pictures of every letter (A to Z, then a to z; each 64 x 64 of how much ink) the network makes of a font from four of its glyphs. */
export async function pictures(refs: Reference[], seed = 1): Promise<Float32Array> {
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

	const [enc, dec] = await Promise.all([network('encoder'), network('decoder')]);
	const z = (await enc.run({
		ref_img:	new onnx_run.Tensor('f32', [1, 4, SIZE, SIZE], refImg),
		ref_seq:	new onnx_run.Tensor('i64', [51, 4, 9], seq),
		ref_pad:	new onnx_run.Tensor('f32', [4, 1, 51], pad),
		noise:		new onnx_run.Tensor('f32', [4, 52, 512], noise),
	})).z;
	const out = (await dec.run({z, onehot: new onnx_run.Tensor('i64', [52, 52], onehot)})).image as any;
	return (out.read ? (await out.read()).data : out.data) as Float32Array;
}

// ------- from a picture to an outline

// the picture made TRACE / SIZE times the size by bicubic interpolation (as PIL does: a = -0.5), which the edges are between the pixels of
function enlarged(image: Float32Array): Float32Array {
	const cubic = (x: number) => { x = Math.abs(x); return x < 1 ? 1.5 * x ** 3 - 2.5 * x ** 2 + 1 : x < 2 ? -0.5 * x ** 3 + 2.5 * x ** 2 - 4 * x + 2 : 0; };
	const k = TRACE / SIZE, tmp = new Float32Array(TRACE * SIZE), out = new Float32Array(TRACE * TRACE);
	const at = (v: number) => Math.max(0, Math.min(SIZE - 1, v));
	for (let x = 0; x < TRACE; x++) {
		const s = (x + 0.5) / k - 0.5, i = Math.floor(s);
		for (let y = 0; y < SIZE; y++) {
			let t = 0;
			for (let d = -1; d <= 2; d++)
				t += image[y * SIZE + at(i + d)] * cubic(s - (i + d));
			tmp[y * TRACE + x] = t;
		}
	}
	for (let y = 0; y < TRACE; y++) {
		const s = (y + 0.5) / k - 0.5, i = Math.floor(s);
		for (let x = 0; x < TRACE; x++) {
			let t = 0;
			for (let d = -1; d <= 2; d++)
				t += tmp[at(i + d) * TRACE + x] * cubic(s - (i + d));
			out[y * TRACE + x] = t;
		}
	}
	return out;
}

/** A glyph's picture as an outline in font units (y down, quadratic, the baseline at 0): the picture's ink traced and fitted, and set in `advance`
 *  with the ink centred. Empty where the picture has no ink. */
export function outline(image: Float32Array, upm: number, advance: number, tol = 0.75): curveVertex[] {
	// (with a margin of background, so that ink reaching the picture's edge still has closed outlines)
	const big = enlarged(image), W = TRACE + 2, labels = new Int32Array(W * W).fill(-1);
	for (let y = 0; y < TRACE; y++)
		for (let x = 0; x < TRACE; x++)
			labels[(y + 1) * W + x + 1] = big[y * TRACE + x] >= 0.5 ? 0 : -1;
	const {runs, closed} = traceEdges(labels, W, W);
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
	points = curveSimplify(points, tol, {corner: Math.PI / 3, quadratic: true});

	// the frame's pixels to font units, the ink in the middle of the advance
	const x = (px: number) => px / TRACE * upm, y = (py: number) => (py / TRACE - 1 + ZOOM / EM) * upm;
	const xs = points.map(v => x(v.x)), shift = (advance || upm) / 2 - (Math.min(...xs) + Math.max(...xs)) / 2;
	return points.map(v => curveVertex(Math.round(x(v.x) + shift), Math.round(y(v.y)), v.flags));
}
