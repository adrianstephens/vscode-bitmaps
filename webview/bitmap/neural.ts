// The neural networks the editor uses, run on the GPU through binary_ml's ONNX interpreter; their files come from the extension, which
// fetches them the first time. Object selection is MobileSAM (Segment Anything): its encoder turns the picture into an embedding once,
// and its decoder turns the embedding and a click into a mask, quickly enough to do for every click. Removing an object is LaMa, which
// fills a masked area of a 512 x 512 picture from what is round it. Upscaling is Real-ESRGAN (a compact general model), which makes a picture
// four times the size with sharper edges than any resampling gives, by supplying the detail it expects to have been there. Styles are the
// fast style transfer networks, each of which paints pictures in the manner of one painting; and AdaIN, which paints them in the manner of
// any picture.
import { onnx, onnx_run, onnx_gpu, torch } from '@isopodlabs/binary_ml/browser';
import { RPC } from '@isopodlabs/vscode_utils/webview/shared.js';
import { float2, float3, float3x3 } from '@isopodlabs/maths/vector';
import { Selection } from './bitmapSelection.js';
import { part, type Progress, JobQueue } from '../common/work.js';
import { Pixels, createPixels, dupPixels, readRect, writeRect, imageSize, imageRect, pixelsFrom } from '../common/pixels.js';
import { roundOut, warpPixels, bytePixels } from './raster.js';
import { clamp } from '../common/colour.js';
import { svgFace, valueFace, type CascadeItem } from '../common/cascade.js';
import { depthReach, cellCorners, gridCells, CUT, type DepthPixels } from './view3d.js';

export const styles = {
	mosaic:				'Mosaic',
	candy:				'Candy',
	'rain-princess':	'Rain Princess',
	udnie:				'Udnie',
	pointilism:			'Pointillism'
}  as const;

export type Style = keyof typeof styles;

// A part of a picture (x, y, w, h) carried to be toW x toH, by the same warp as any other scaling: bilinear, and filtered where it is shrunk
async function scaled(image: Pixels<4>, x: number, y: number, w: number, h: number, toW: number, toH: number) {
	const sx = toW / w, sy = toH / h;
	return warpPixels(bytePixels(image), float3x3(float3(sx, 0, 0), float3(0, sy, 0), float3(-x * sx, -y * sy, 1)), new float2.extent(float2(0, 0), float2(toW, toH)));
}

const SIZE = 1024;	// the longest side of the picture the encoder takes

type GpuSession = InstanceType<typeof onnx_gpu.GpuSession>;
type GpuTensor	= InstanceType<typeof onnx_gpu.GpuTensor>;
type ModelName	= 'sam-encoder' | 'sam-decoder' | 'lama' | 'esrgan' | 'depth' | `style-${Style}` | 'adain-vgg' | 'adain-decoder';

// what the encoder last saw, so that more clicks on the same picture do not encode it again
interface Encoded {
	image:		Pixels<4>;			// the picture it was made from (a different one, or this one changed (imageChanged), makes it stale)
	stale:		boolean;
	embedding:	GpuTensor;
	width:		number;				// its size once resized
	height:		number;
}

const sessions	= new Map<ModelName, Promise<GpuSession>>();

let device:		Promise<Awaited<ReturnType<typeof onnx_gpu.createDevice>>> | undefined;
let encoded:	Encoded | undefined;
// (after each job the networks give back what they kept of the GPU for their next run: on a GPU that shares the machine's memory, that is the
// machine's memory, which a big network's run keeps gigabytes of)
const queue	= new JobQueue(async () => {
	for (const s of sessions.values())
		(await s.catch(() => undefined))?.trim();
});

function gpuDevice() {
	return device ??= (async () => {
		const gpu = (navigator as Navigator & {gpu?: Parameters<typeof onnx_gpu.createDevice>[0]}).gpu;
		if (!gpu)
			throw new Error('This needs WebGPU, which this editor does not have.');
		return onnx_gpu.createDevice(gpu);
	})().catch(e => { device = undefined; throw e; });
}

// a network, from its file: an ONNX model's graph, unless `graph` makes it of another kind of file
function session(name: ModelName, graph = (data: Uint8Array) => onnx.readOnnxModel(data).graph!) {
	let s = sessions.get(name);
	if (!s) {
		s = (async () => {
			const data = await RPC<ArrayBuffer | undefined>({command: 'model', name});
			if (!data?.byteLength)
				throw new Error(`The network ${name} could not be fetched (see the console for why).`);
			return new onnx_gpu.GpuSession(await gpuDevice(), graph(new Uint8Array(data)));
		})();
		sessions.set(name, s);
		s.catch(() => sessions.delete(name));
	}
	return s;
}

/** The colour channels of RGBA values as three planes of floats, one plane after another (as the networks take pictures), each value
 *  times `scale`. The `w` x `h` pixels go in the corner of planes `stride` across and `rows` down (their own size, by default), which
 *  are made (and left zero beyond the pixels) if no `into` is given. */
export function toPlanes(rgba: ArrayLike<number>, w: number, h: number, scale = 1, stride = w, rows = h, into = new Float32Array(3 * stride * rows)) {
	const plane = stride * rows;
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			const i = (y * w + x) * 4, o = y * stride + x;
			into[o]				= rgba[i] * scale;
			into[plane + o]		= rgba[i + 1] * scale;
			into[2 * plane + o]	= rgba[i + 2] * scale;
		}
	}
	return into;
}

/** Planes of colour (as toPlanes makes them) of `w` x `h` as bytes of opaque RGBA, of the part of them in `area` (all, by default): each
 *  value times `scale` and then `add`ed to (the bytes take the nearest whole value) */
export function fromPlanes(planes: ArrayLike<number>, w: number, h: number, scale = 1, add = 0, area = new float2.extent(float2(0, 0), float2(w, h))) {
	const plane = w * h, {x: x0, y: y0} = area.min, {x: aw, y: ah} = area.size(), out = new Uint8ClampedArray(aw * ah * 4);
	for (let y = 0; y < ah; y++) {
		for (let x = 0; x < aw; x++) {
			const o = (y0 + y) * w + x0 + x, i = (y * aw + x) * 4;
			out[i]		= planes[o] * scale + add;
			out[i + 1]	= planes[plane + o] * scale + add;
			out[i + 2]	= planes[2 * plane + o] * scale + add;
			out[i + 3]	= 255;
		}
	}
	return out;
}

// the picture with its longest side SIZE, as the encoder's HWC rgb
async function resized(image: Pixels<4>, size: number) {
	const {width, height} = image;
	const scale	= size / Math.max(width, height);
	const w		= Math.round(width * scale), h = Math.round(height * scale);
	const rgba	= (await scaled(image, 0, 0, width, height, w, h)).data;

	const rgb = new Uint8ClampedArray(w * h * 3);
	for (let i = 0, n = w * h; i < n; i++) {
		rgb[i * 3]		= rgba[i * 4];
		rgb[i * 3 + 1]	= rgba[i * 4 + 1];
		rgb[i * 3 + 2]	= rgba[i * 4 + 2];
	}
	return {rgb, w, h};
}

// pixels of an image have changed: an embedding made from it is no good (a picture composited anew is another object, so is not found by this)
export function imageChanged(image: Pixels) {
	if (encoded?.image === image)
		encoded.stale = true;
}

async function encode(progress: Progress, encoder: GpuSession, image: Pixels<4>): Promise<Encoded> {
	if (encoded && !encoded.stale && encoded.image === image)
		return encoded;
	const {rgb, w, h} = await resized(image, SIZE);

	encoded?.embedding.free();
	encoded = undefined;
	const out = await encoder.run({input_image: new onnx_run.Tensor('f32', [h, w, 3], Float32Array.from(rgb))}, ['image_embeddings'], progress);
	return encoded = {image, stale: false, embedding: out.image_embeddings as GpuTensor, width: w, height: h};
}

// the decoder's logits (at the encoder's size, w x h) for the points given, which are in the picture's pixels and all in the object
async function decode(decoder: GpuSession, embedding: GpuTensor, w: number, h: number, scale: number, points: [number, number][], progress: Progress) {
	const f32	= (shape: number[], values: ArrayLike<number>) => new onnx_run.Tensor('f32', shape, Float32Array.from(values));
	const n		= points.length + 1;	// (and the padding point the model wants)
	const out	= await decoder.run({
		image_embeddings:	embedding,
		point_coords:		f32([1, n, 2], [...points.flatMap(([x, y]) => [(x + 0.5) * scale, (y + 0.5) * scale]), 0, 0]),
		point_labels:		f32([1, n], [...points.map(() => 1), -1]),
		mask_input:			f32([1, 1, 256, 256], new Float32Array(256 * 256)),
		has_mask_input:		f32([1], [0]),
		orig_im_size:		f32([2], [h, w]),
	}, ['masks', 'iou_predictions'], progress);
	const [logits, iou] = await Promise.all([onnx_gpu.readFree(out.masks), onnx_gpu.readFree(out.iou_predictions)]);	// (each is freed, whichever fails)
	return {logits, iou: iou[0]};
}


// A field of scores (w x h of them, over the whole of a picture of `size`), sampled at each pixel of the picture: a pixel is selected where
// its score is above `level`, fully by `soft` above it (and not at all by `soft` below it), the coverage between going with the score. (The
// scores of a segmentation network, which are logits, are positive in the object: level 0, and soft 4 which is 98% sure.) The selection is of
// the box that holds it; undefined if there is none

function score(data: ArrayLike<number>, w: number, h: number, size: float2, level = 0, soft = 4) {
	const {x: width, y: height} = size, sx = w / width, sy = h / height, gain = 128 / soft;
	return Selection.fromFunc(new float2.extent(float2(0, 0), float2(width, height)), i => {
		const px	= i % width, py = Math.floor(i / width);

		const fy	= clamp((py + 0.5) * sy - 0.5, 0, h - 1);
		const y0	= Math.floor(fy);
		const y1	= Math.min(h - 1, y0 + 1);
		const ty	= fy - y0;

		const fx	= clamp((px + 0.5) * sx - 0.5, 0, w - 1);
		const x0	= Math.floor(fx);
		const x1	= Math.min(w - 1, x0 + 1);
		const tx	= fx - x0;

		const v		= (data[y0 * w + x0] * (1 - tx) + data[y0 * w + x1] * tx) * (1 - ty)
					+ (data[y1 * w + x0] * (1 - tx)	+ data[y1 * w + x1] * tx) * ty;
		const c		= Math.round(clamp(128 + (v - level) * gain, 0, 255));
		return c;
	});
}


// The object at a point of the picture as a selection.
export async function segment(image: Pixels<4>, x: number, y: number): Promise<Selection | undefined> {
	if (x < 0 || y < 0 || x >= image.width || y >= image.height)
		return undefined;		// (a click off the picture is on no object)
	return queue.add('Finding the object', async progress => {
		const [encoder, decoder]	= await Promise.all([session('sam-encoder'), session('sam-decoder')]);
		const {embedding, width: w, height: h} = await encode(part(progress, 0, 0.9), encoder, image);
		const {logits}				= await decode(decoder, embedding, w, h, w / image.width, [[x, y]], part(progress, 0.9, 1));
		return score(logits, w, h, imageSize(image));
	});
}

// The picture's subject as a selection (undefined if nothing in it looks like one).
export function selectSubject(image: Pixels<4>): Promise<Selection | undefined> {
	return queue.add('Finding the subject', async progress => {
	// The subject of the picture: the decoder is asked for the object at each point of a grid, and the mask that looks most like a subject is
	// kept: a good one by the model's own measure, big (all of the subject, not a part), near the middle, and not the background (which
	// reaches the picture's edges, as a subject mostly does not).
		const [encoder, decoder] 				= await Promise.all([session('sam-encoder'), session('sam-decoder')]);
		const {embedding, width: w, height: h}	= await encode(part(progress, 0, 0.9), encoder, image);
		const scale = w / image.width, steps = [0.15, 0.325, 0.5, 0.675, 0.85], total = steps.length * steps.length;

		let best: Float32Array | undefined, bestScore = 0, n = 0;
		for (const fy of steps) {
			for (const fx of steps) {
				const {logits, iou} = await decode(decoder, embedding, w, h, scale, [[fx * image.width, fy * image.height]], async () => {});
				await progress(0.9 + 0.1 * ++n / total);

				let area = 0, edge = 0, sx = 0, sy = 0;
				for (let py = 0; py < h; py++) {
					for (let px = 0; px < w; px++) {
						if (logits[py * w + px] > 0) {
							area++;
							sx += px;
							sy += py;
							if (px === 0 || py === 0 || px === w - 1 || py === h - 1)
								edge++;
						}
					}
				}
				const frac = area / (w * h);
				if (frac < 0.02 || frac > 0.85)
					continue;
				const off	= Math.hypot(sx / area / w - 0.5, sy / area / h - 0.5) * 2;	// (0 at the middle, about 1 at a corner)
				const score	= iou * Math.sqrt(frac) * (1 - Math.min(1, edge / (w + h))) * (1 - 0.5 * Math.min(1, off));
				if (score > bestScore) {
					bestScore	= score;
					best		= logits;
				}
			}
		}
		return best && score(best, w, h, imageSize(image));
	});
}

//-----------------------------------------------------------------------------
// removing an object
//-----------------------------------------------------------------------------

const LAMA = 512;	// the size of the picture LaMa takes

// The pixels with which to fill the selection, for the selection's bounds (the picture's size there), taken from the network's picture of the
// selection and what is round it: undefined if there is no selection.
// With `core` (an area of the picture), only what the selection has there is filled, from a window of the picture at the network's own size
// (not scaled down) round it, the rest of the selection in it being given as the picture has it; or, with `open`, what of the selection in
// the window it says (the network sees the rest as the picture has it).
async function filled(progress: Progress, image: Pixels<4>, selection: Selection, core?: float2.extent, open?: (x: number, y: number) => boolean) {
	const net = await session('lama');
	const {width: W, height: H} = image;
	const area = selectedArea(image, selection, core);
	const {x: bx0, y: by0} = area.min, {x: bx1, y: by1} = area.max, {x: bw, y: bh} = area.size();
	if (bw <= 0 || bh <= 0)
		return undefined;

	// the part of the picture the network sees: the selection and room round it to take from, square where the picture is big enough
	const room = Math.max(32, Math.max(bw, bh) / 2);
	let cw = Math.min(W, bw + 2 * room), ch = Math.min(H, bh + 2 * room);
	const side = Math.min(Math.max(cw, ch), Math.min(W, H));
	if (Math.max(cw, ch) <= Math.min(W, H))
		cw = ch = side;
	if (core)
		cw = ch = Math.min(LAMA, W, H);
	cw = Math.round(cw);
	ch = Math.round(ch);
	const cx = Math.round(clamp((bx0 + bx1 - cw) / 2, 0, W - cw)), cy = Math.round(clamp((by0 + by1 - ch) / 2, 0, H - ch));
	const scale = LAMA / Math.max(cw, ch), w = Math.max(1, Math.round(cw * scale)), h = Math.max(1, Math.round(ch * scale));

	// the picture and mask as planes of the 512 x 512 the network takes (the part which the crop does not fill is left empty)
	const rgba	= (await scaled(image, cx, cy, cw, ch, w, h)).data;
	const img	= toPlanes(rgba, w, h, 1 / 255, LAMA, LAMA);
	// the selection as the network sees it (carried by the same scaling as the picture), a pixel more for the scaling's rounding (the
	// selection is already grown past the object's edge: see grownOver)
	const toNet = float3x3(float3(scale, 0, 0), float3(0, scale, 0), float3(-cx * scale, -cy * scale, 1));
	const near = (await selection.transform(toNet))?.reshape(1, float2(LAMA, LAMA), s => 1.5 - s), msk = new Float32Array(LAMA * LAMA);
	for (let y = 0; y < h; y++)
		for (let x = 0; x < w; x++) {
			const ix = Math.min(W - 1, cx + Math.floor((x + 0.5) / scale)), iy = Math.min(H - 1, cy + Math.floor((y + 0.5) / scale));
			if (near?.at(x, y) && (open ? open(ix, iy) : !core || core.contains(float2(ix, iy)))) {
				msk[y * LAMA + x] = 1;
				for (let c = 0; c < 3; c++)
					img[c * LAMA * LAMA + y * LAMA + x] = 0;	// (the network does not look at what the mask covers)
			}
		}

	const out = await net.run({
		image:	new onnx_run.Tensor('f32', [1, 3, LAMA, LAMA], img),
		mask:	new onnx_run.Tensor('f32', [1, 1, LAMA, LAMA], msk),
	}, ['output'], progress).then(r => r.output);
	const plane = await onnx_gpu.readFree(out);

	// its picture (the colours come out 0..255), carried back by the inverse of the scaling and laid on the selection's bounds
	const back = fromPlanes(plane, LAMA, LAMA);
	for (let i = 0; i < LAMA * LAMA; i++)
		back[i * 4 + 3] = i % LAMA < w && i / LAMA < h ? 255 : 0;	// (the network's picture is empty where the crop did not fill it)
	const pixels = await warpPixels(Pixels(back, LAMA, LAMA, 4), toNet.inverse(), area), src = image.data;
	for (let y = 0; y < bh; y++)
		for (let x = 0; x < bw; x++)
			pixels.data[(y * bw + x) * 4 + 3] = src[((by0 + y) * W + bx0 + x) * 4 + 3];	// (the picture's own transparency stays)
	return {area, pixels};
}

// The part of the picture a selection covers (whole pixels), within `core` if there is one
function selectedArea(image: Pixels<4>, selection: Selection, core?: float2.extent) {
	const area = roundOut(selection).intersect(imageRect(image));
	return core ? area.intersect(roundOut(core)) : area;
}

// The selection grown past its edge: one that just touches an object leaves a fringe of it (hair, a halo of its colour), which the network
// takes for what is round the hole and spreads over the fill.
function grownOver(image: Pixels<4>, selection: Selection) {
	const by = Math.max(4, Math.round(Math.max(image.width, image.height) / 80));
	return selection.reshape(by, imageSize(image), s => by - s + 0.5);
}

// What to put in the selection's place so that the object in it is gone: the pixels for the area they cover (the bounds of the selection,
// which is grown over the object's edge: the selection returned, which is what they are for)
export function removeObject(image: Pixels<4>, selection: Selection) {
	return queue.add('Removing the object', async progress => {
		const grown = grownOver(image, selection);
		const found = grown && await fillIn(progress, image, grown);
		return found && {...found, selection: grown};
	});
}

const BIG = 384, CORE = 320;	// a selection bigger than BIG is filled CORE pixels at a time, each from a window the network's own size (LAMA)
const KNOWN = 0.5;				// how much of a tile's window must be known (the picture, or what is filled) for all of the tile to be kept
const BAND = 64;				// otherwise, how far into what is not known what is kept reaches

// The pixels that fill the selection, for its bounds. One too big for the network at once is filled a tile at a time, from a window of the
// picture at its own size (not scaled down: a scaled-down fill of a big hole that runs to the picture's edges comes out black there), each
// seeing only what is known (the picture and what is filled: all else of the selection in its window is filled with it), from the outside
// in: the tile done next is the one with most known round it, and if that is too little, only what of it lies within BAND of the known is
// kept (what is made deep in a hole is a guess, and a hazy one), so that what is round the hole carries into it a band at a time.
async function fillIn(progress: Progress, image: Pixels<4>, selection: Selection) {
	const area = selectedArea(image, selection);
	if (area.empty())
		return undefined;

	const {x: bx0, y: by0} = area.min, {x: bw, y: bh} = area.size(), {width: W, height: H} = image;
	if (Math.max(bw, bh) <= BIG || Math.min(W, H) < LAMA)
		return filled(progress, image, selection);

	const work	= dupPixels(bytePixels(image));
	const out	= new Uint8ClampedArray(bw * bh * 4);
	const hole	= new Uint8Array(bw * bh);		// what of the bounds is still to be filled
	let left	= 0;
	for (let y = 0; y < bh; y++)
		for (let x = 0; x < bw; x++)
			left += hole[y * bw + x] = selection.at(bx0 + x, by0 + y) ? 1 : 0;
	const total = left;

	// how far each pixel of the hole is from what is known (the picture beyond the bounds is known, where there is picture)
	const far = new Int32Array(bw * bh), todo = new Int32Array(bw * bh);
	const reach = () => {
		let tail = 0;
		far.fill(-1);
		for (let y = 0; y < bh; y++) {
			for (let x = 0; x < bw; x++) {
				const i = y * bw + x, gx = bx0 + x, gy = by0 + y;
				if (!hole[i])
					far[todo[tail++] = i] = 0;
				else if ((x === 0 && gx > 0) || (y === 0 && gy > 0) || (x === bw - 1 && gx < W - 1) || (y === bh - 1 && gy < H - 1))
					far[todo[tail++] = i] = 1;
			}
		}
		for (let head = 0; head < tail; head++) {
			const i = todo[head], x = i % bw, y = (i - x) / bw;
			for (let dy = -1; dy <= 1; dy++)
				for (let dx = -1; dx <= 1; dx++) {
					const nx = x + dx, ny = y + dy, j = ny * bw + nx;
					if (nx >= 0 && ny >= 0 && nx < bw && ny < bh && far[j] < 0)
						far[todo[tail++] = j] = far[i] + 1;
				}
		}
	};

	// the tiles, each with the window the network sees it in (as `filled` places it: round what of the selection is in the tile)
	const side	= Math.min(LAMA, W, H);
	const tiles: {core: float2.extent, window: float2.extent}[] = [];
	for (let ty = 0; ty < Math.ceil(bh / CORE); ty++) {
		for (let tx = 0; tx < Math.ceil(bw / CORE); tx++) {
			const core = float2.extent.fromSize(float2(bx0 + tx * CORE, by0 + ty * CORE), float2(CORE, CORE)).intersect(area);
			const held = selectedArea(image, selection, core);
			if (held.empty())
				continue;
			const wx = Math.round(clamp((held.min.x + held.max.x - side) / 2, 0, W - side)), wy = Math.round(clamp((held.min.y + held.max.y - side) / 2, 0, H - side));
			tiles.push({core, window: float2.extent.fromSize(float2(wx, wy), float2(side, side))});
		}
	}
	// (of an area of the picture: how much is still to be filled, and how much of that is within BAND of the known)
	const count = (r: float2.extent) => {
		const x0 = Math.max(r.min.x, bx0) - bx0, x1 = Math.min(r.max.x, bx0 + bw) - bx0, y0 = Math.max(r.min.y, by0) - by0, y1 = Math.min(r.max.y, by0 + bh) - by0;
		let holes = 0, edge = 0;
		for (let y = y0; y < y1; y++)
			for (let x = x0; x < x1; x++)
				if (hole[y * bw + x]) {
					holes++;
					if (far[y * bw + x] <= BAND)
						edge++;
				}
		return {holes, edge};
	};

	const open = (x: number, y: number) => x >= bx0 && y >= by0 && x < bx0 + bw && y < by0 + bh && !!hole[(y - by0) * bw + x - bx0];
	while (left) {
		reach();
		// the tile with most known round it, of those with some of the hole near the known
		// (or, if none has, as where nothing round it is known, the one with most to fill, all of it kept)
		let best: {core: float2.extent, known: number, near: boolean} | undefined;
		for (const {core, window} of tiles) {
			const {holes, edge} = count(core);
			if (!holes)
				continue;
			const known = 1 - count(window).holes / (side * side), near = edge > 0;
			if (!best || (near && !best.near) || (near === best.near && known > best.known))
				best = {core, known, near};
		}
		if (!best)
			break;
		const {core, known, near} = best, whole = known >= KNOWN || !near;
		const found = await filled(part(progress, 1 - left / total, 1 - left / total), work, selection, core, open);
		if (!found)
			return undefined;

		// what of it is kept, laid in the working picture and the result, and taken out of the hole
		const {area: at, pixels} = found;
		for (let y = 0; y < pixels.height; y++) {
			for (let x = 0; x < pixels.width; x++) {
				const gx = at.min.x + x, gy = at.min.y + y, i = (gy - by0) * bw + gx - bx0;
				if (!hole[i] || !(whole || far[i] <= BAND))
					continue;
				const o = (y * pixels.width + x) * 4, w = (gy * W + gx) * 4;
				for (let c = 0; c < 3; c++)
					out[i * 4 + c] = work.data[w + c] = pixels.data[o + c];
				out[i * 4 + 3] = work.data[w + 3];
				hole[i] = 0;
				left--;
			}
		}
		await progress(1 - left / total);
	}
	return {area, pixels: Pixels<4>(out, bw, bh)};
}

//-----------------------------------------------------------------------------
// upscaling
//-----------------------------------------------------------------------------

const TILE = 160, MARGIN = 12;	// the network is given the picture a tile at a time (with some of what is round it, which the tile's edges need)
const MAX_PIXELS = 64e6;		// of the picture four times the size (which is made whatever the scale asked for), or of the one asked for if that is bigger

// The picture `factor` times the size. The network makes it four times the size, so other scales are that resampled smoothly (a second
// pass of the network is worse than resampling: it makes up detail where it had made some up already).

// The picture `factor` times the size, with detail the network supplies; nothing if it could not be done
export function upscale(image: Pixels<4>, factor: 2 | 4 | 8) {
	return queue.add(`Upscaling ${factor}\u00d7`, async progress => {
		const {width: W, height: H} = image;
		if (W * H * Math.max(16, factor * factor) > MAX_PIXELS)
			throw new Error(`A picture of ${W} x ${H} is too big to upscale.`);
		const net = await session('esrgan');
		const bytes = bytePixels(image), src = bytes.data, whole = imageRect(image);
		const BW = W * 4, big = createPixels(Uint8ClampedArray, BW, H * 4, 4);

		const tiles = Math.ceil(W / TILE) * Math.ceil(H / TILE);
		let tile = 0;
		for (let y0 = 0; y0 < H; y0 += TILE) {
			for (let x0 = 0; x0 < W; x0 += TILE, tile++) {
				const piece		= float2.extent.fromSize(float2(x0, y0), float2(TILE, TILE)).intersect(whole);
				const from		= piece.grow(float2(MARGIN, MARGIN)).intersect(whole);
				const {x: w, y: h} = from.size();
				const plane		= toPlanes(readRect(bytes, from), w, h, 1 / 255);	// (the tile with its margin)
				const out		= await net.run({input: new onnx_run.Tensor('f32', [1, 3, h, w], plane)}, ['output'], part(progress, tile / tiles, (tile + 1) / tiles)).then(r => r.output);
				const result	= await onnx_gpu.readFree(out);

				// the part of its picture which is the tile (the rest is the margin), into the picture
				const inner = piece.translate(from.min.scale(-1)).scale(4);
				writeRect(big, piece.scale(4), fromPlanes(result, w * 4, h * 4, 255, 0.5, inner));
			}
		}

		// the transparency, which the network does not see, is the picture's own made bigger
		if (src.some((v, i) => i % 4 === 3 && v < 255)) {
			const alpha = new Uint8ClampedArray(W * H * 4);
			for (let i = 0; i < W * H; i++)
				alpha.set([src[i * 4 + 3], src[i * 4 + 3], src[i * 4 + 3], 255], i * 4);
			const a = (await scaled(Pixels(alpha, W, H, 4), 0, 0, W, H, BW, H * 4)).data;
			for (let i = 0; i < BW * H * 4; i++)
				big.data[i * 4 + 3] = a[i * 4];
		}

		if (factor === 4)
			return big;
		return scaled(big, 0, 0, BW, H * 4, W * factor, H * factor);
	});
}

//-----------------------------------------------------------------------------
// depth
//-----------------------------------------------------------------------------

const DEPTH_SIZE = 518;		// the longest side the picture is given to Depth Anything at (its own size; its sides must be multiples of 14, the size of its patches)
const IMAGENET_MEAN = [0.485, 0.456, 0.406], IMAGENET_STD = [0.229, 0.224, 0.225];

/** How near each pixel of a picture looks, from the picture alone (Depth Anything V2): floats, 1 the nearest and 0 the farthest, as the
 *  network's relative depth is (it has no scale, so this is stretched to fill 0..1; nothing is rounded to bytes), one float a pixel: what a layer
 *  keeps as its `nearness`. Nothing if it could not be done. */
export function depthMap(image: Pixels<4>) {
	return queue.add('Finding depth', async progress => {
		const net	= await session('depth');
		const {width: W, height: H} = image, scale = DEPTH_SIZE / Math.max(W, H);
		const w		= Math.max(14, Math.round(W * scale / 14) * 14), h = Math.max(14, Math.round(H * scale / 14) * 14);
		const plane	= toPlanes((await scaled(image, 0, 0, W, H, w, h)).data, w, h, 1 / 255);
		for (let c = 0, n = w * h; c < 3; c++)
			for (let i = c * n; i < (c + 1) * n; i++)
				plane[i] = (plane[i] - IMAGENET_MEAN[c]) / IMAGENET_STD[c];

		const out	= await net.run({pixel_values: new onnx_run.Tensor('f32', [1, 3, h, w], plane)}, ['predicted_depth'], progress).then(r => r.predicted_depth);
		const depth	= await onnx_gpu.readFree(out);

		let lo = Infinity, hi = -Infinity;
		for (let i = 0; i < w * h; i++) {
			lo = Math.min(lo, depth[i]);
			hi = Math.max(hi, depth[i]);
		}
		const range = hi > lo ? 1 / (hi - lo) : 0;
		return Pixels(resizeFloat(depth.map(v => (v - lo) * range), w, h, W, H), W, H, 1);
	});
}

/** A picture of one float a sample, bilinear to another size (with the centres of the pixels on each other). */
function resizeFloat(from: ArrayLike<number>, w: number, h: number, W: number, H: number) {
	if (w === W && h === H)
		return Float32Array.from(from);
	return pixelsFrom(Float32Array, W, H, (x, y) => {
		const fy = clamp((y + 0.5) * h / H - 0.5, 0, h - 1), y0 = Math.floor(fy), y1 = Math.min(y0 + 1, h - 1), ty = fy - y0;
		const fx = clamp((x + 0.5) * w / W - 0.5, 0, w - 1), x0 = Math.floor(fx), x1 = Math.min(x0 + 1, w - 1), tx = fx - x0;
		return (from[y0 * w + x0] * (1 - tx) + from[y0 * w + x1] * tx) * (1 - ty) + (from[y1 * w + x0] * (1 - tx) + from[y1 * w + x1] * tx) * ty;
	}).data;
}

// the least of every run of 2r + 1 of `count` values `stride` apart, from `start` (the runs cut short at the ends)
function slideMin(from: Uint8Array, to: Uint8Array, start: number, stride: number, count: number, r: number) {
	const queue = new Int32Array(count);
	let head = 0, tail = 0, next = 0;
	for (let i = 0; i < count; i++) {
		for (const last = Math.min(count - 1, i + r); next <= last; next++) {
			while (tail > head && from[start + queue[tail - 1] * stride] >= from[start + next * stride])
				tail--;
			queue[tail++] = next;
		}
		while (queue[head] < i - r)
			head++;
		to[start + i * stride] = from[start + queue[head] * stride];
	}
}

// a mask (where it is not 0) grown by `by` pixels every way (a square), as 0 or 255
function grown(mask: ArrayLike<number>, W: number, H: number, by: number) {
	const n = W * H, spare = new Uint8Array(n), swap = new Uint8Array(n);
	for (let i = 0; i < n; i++)
		spare[i] = mask[i] ? 0 : 255;
	for (let y = 0; y < H; y++)
		slideMin(spare, swap, y * W, 1, W, by);
	for (let x = 0; x < W; x++)
		slideMin(swap, spare, x, W, H, by);
	return Uint8ClampedArray.from(spare, v => v ? 0 : 255);
}

/** The picture with what lies behind its near edges filled in, to be seen when the view moves and they uncover it, however far it turns. The near
 *  edges are where the view cuts the picture (see view3d.ts's cellCorners: the depth over its grid of `cells` changes by more than CUT across a
 *  cell). What is behind them is what LaMa fills, from what is round it: each part of the picture the cuts close round on their near side, and
 *  beyond the near side of a cut that closes round nothing, as far as that is nearer than what is carried in behind it. Nothing if there are no
 *  cuts, or it could not be done. */
async function fillBehind(image: Pixels<4>, depth: Float32Array, cells: number[]) {
	const {width: W, height: H} = image, n = W * H, r = depthReach(W, H), [cx, cy] = cells, half = CUT / 2, d = {width: W, height: H, data: depth};
	const NEAR = 2, FAR = 1;

	// the pixels of the cells the view cuts: on the near side of the cut (nearer than the cell's far corner by more than half of it), or the far
	const side = new Uint8Array(n);
	let cuts = 0;
	for (let cr = 0; cr < cy; cr++) {
		for (let cc = 0; cc < cx; cc++) {
			const corners = cellCorners(d, W, H, cx, cy, cc, cr), far = Math.min(...corners);
			if (Math.max(...corners) - far <= CUT)
				continue;
			cuts++;
			for (let y = Math.floor(cr * H / cy), y1 = Math.min(H, Math.ceil((cr + 1) * H / cy)); y < y1; y++)
				for (let x = Math.floor(cc * W / cx), x1 = Math.min(W, Math.ceil((cc + 1) * W / cx)); x < x1; x++)
					side[y * W + x] = depth[y * W + x] - far > half ? NEAR : FAR;
		}
	}
	if (!cuts)
		return undefined;

	// (each pixel's neighbours across and down, to `visit`)
	const around = (i: number, visit: (j: number) => void) => {
		const x = i % W;
		if (x > 0)		visit(i - 1);
		if (x < W - 1)	visit(i + 1);
		if (i >= W)		visit(i - W);
		if (i < n - W)	visit(i + W);
	};

	// The parts of the picture joined without crossing a cut: a part the cuts round it have on their near side (most of where it touches them:
	// there are cuts within a near thing too, hair in front of a neck) is what is near, all of it. The network is not then left a band of the near thing's own colours
	// beside what it fills, which it would carry on behind it. (The cuts are made thicker for this, each pixel within `CLOSE` of one taking the
	// side of the nearest: where hair thins into what is behind it the depth slopes, and is not cut, and a gap there would join the two.)
	const CLOSE = Math.ceil(r / 2), wall = side.slice(), todo = new Int32Array(n), step = new Uint16Array(n);
	{
		let head = 0, tail = 0;
		for (let i = 0; i < n; i++)
			if (side[i])
				todo[tail++] = i;
		while (head < tail) {
			const i = todo[head++];
			if (step[i] < CLOSE)
				around(i, j => {
					if (!wall[j]) {
						wall[j] = wall[i];
						step[j] = step[i] + 1;
						todo[tail++] = j;
					}
				});
		}
	}
	const near = new Uint8ClampedArray(n), part = new Int32Array(n).fill(-1);
	for (let start = 0, label = 0; start < n; start++) {
		if (wall[start] || part[start] >= 0)
			continue;
		let head = 0, tail = 0, nearSide = 0, farSide = 0;
		part[start] = label;
		todo[tail++] = start;
		while (head < tail) {
			around(todo[head++], j => {
				if (wall[j])
					wall[j] === NEAR ? nearSide++ : farSide++;
				else if (part[j] < 0) {
					part[j] = label;
					todo[tail++] = j;
				}
			});
		}
		if (nearSide >= 2 * farSide && nearSide)
			for (let k = 0; k < tail; k++)
				near[todo[k]] = 255;
		label++;
	}

	// From those, and from the near side of every cut (one that closes round nothing too: the edge of a railing that stands on the ground beyond
	// it), on as far as what is there is nearer than what is carried in behind it (see behindDepth), a few pixels at a time, until it meets what
	// is behind it.
	for (let i = 0; i < n; i++)
		if (side[i] === NEAR)
			near[i] = 255;
	// (what a pixel is held to is carried in from this far beyond what is taken: the depth is soft at some edges, as at the top of a post, which
	// ramps down to what is behind it over many pixels, and what is carried in from nearer is that ramp, which then never seems nearer)
	const STEP = Math.max(2, Math.ceil(r / 2));
	for (let pass = 0; pass < 256; pass++) {
		const behind = behindDepth(depth, grown(near, W, H, STEP), W, H);
		let head = 0, tail = 0;
		for (let i = 0; i < n; i++)
			if (near[i])
				todo[tail++] = i;
		const before = tail;
		while (head < tail) {
			around(todo[head++], j => {
				if (!near[j] && side[j] !== FAR && depth[j] - behind[j] > half) {
					near[j] = 255;
					todo[tail++] = j;
				}
			});
		}
		if (tail === before)
			break;
	}

	// and a little way out from it, where wisps of the near thing (hair) reach past the depth's edge
	near.set(grown(near, W, H, Math.ceil(r / 2)));

	// the box which holds it
	let x0 = W, y0 = H, x1 = 0, y1 = 0;
	for (let y = 0; y < H; y++) {
		for (let x = 0; x < W; x++) {
			if (near[y * W + x]) {
				x0 = Math.min(x0, x);
				y0 = Math.min(y0, y);
				x1 = Math.max(x1, x + 1);
				y1 = Math.max(y1, y + 1);
			}
		}
	}
	const held = new float2.extent(float2(x0, y0), float2(x1, y1)), box = readRect(Pixels(near, W, H, 1), held);

	const found = await queue.add('Filling behind', progress => fillIn(progress, image, new Selection(held, box)));
	if (!found)
		return undefined;

	// (the network's picture is only of use where the band is: elsewhere it is the scaled one)
	const out = dupPixels(bytePixels(image)), {area, pixels} = found;
	for (let y = 0; y < pixels.height; y++) {
		for (let x = 0; x < pixels.width; x++) {
			const gx = area.min.x + x, gy = area.min.y + y;
			if (near[gy * W + gx])
				out.data.set(pixels.data.subarray((y * pixels.width + x) * 4, (y * pixels.width + x) * 4 + 3), (gy * W + gx) * 4);
		}
	}
	// (what is behind is never nearer than what was there)
	const behind = behindDepth(depth, near, W, H);
	for (let i = 0; i < W * H; i++)
		behind[i] = Math.min(behind[i], depth[i]);
	return {pixels: out, depth: behind, mask: near};
}

/** How near what lies behind a near thing is: where `mask` is, the depth carried in from the far side of its edge (what is beyond it, which is the
 *  background), going on as it does there: its slope is carried in, not only its depth, so a floor still falls away. What is known is pushed
 *  out to coarser sizes and pulled back (weighted by how much of it is known) as the planes it fits, each masked pixel taking the plane of
 *  what is round it where it is; elsewhere what the depth is. */
function behindDepth(depth: Float32Array, mask: Uint8ClampedArray, W: number, H: number) {
	// Each level has, at a pixel, how much of what is below it is known (k), and of that the means of x, y, x², xy, y², v, xv and yv (v the
	// depth, x and y in the longest side's units): from which the plane that fits it best. Level 0 is the depth itself (known where not
	// masked), and is not kept as moments.
	type Level = {w: number, h: number, k: Float32Array, m: Float64Array};
	const M = 8, S = Math.max(W, H), levels: Level[] = [];

	// push: each coarser level has, at a pixel, the means of the four below it, weighted by how much of them is known
	const coarser = (w: number, h: number, add: (sum: Float64Array, k: Float32Array) => void) => {
		const k = new Float32Array(w * h), m = new Float64Array(w * h * M);
		add(m, k);
		for (let j = 0; j < w * h; j++) {
			if (k[j]) {
				for (let c = 0; c < M; c++)
					m[j * M + c] /= k[j];
				k[j] = Math.min(1, k[j]);
			}
		}
		return {w, h, k, m};
	};
	const w1 = Math.max(1, W >> 1), h1 = Math.max(1, H >> 1);
	let level = coarser(w1, h1, (m, k) => {
		for (let y = 0; y < H; y++) {
			for (let x = 0; x < W; x++) {
				const i = y * W + x;
				if (mask[i])
					continue;
				const j = Math.min(h1 - 1, y >> 1) * w1 + Math.min(w1 - 1, x >> 1), o = j * M;
				const px = (x + 0.5) / S, py = (y + 0.5) / S, v = depth[i];
				m[o] += px; m[o + 1] += py; m[o + 2] += px * px; m[o + 3] += px * py; m[o + 4] += py * py;
				m[o + 5] += v; m[o + 6] += px * v; m[o + 7] += py * v;
				k[j]++;
			}
		}
	});
	levels.push(level);
	while (level.w > 1 || level.h > 1) {
		const from = level, w = Math.max(1, from.w >> 1), h = Math.max(1, from.h >> 1);
		levels.push(level = coarser(w, h, (m, k) => {
			for (let y = 0; y < from.h; y++) {
				for (let x = 0; x < from.w; x++) {
					const i = y * from.w + x, j = Math.min(h - 1, y >> 1) * w + Math.min(w - 1, x >> 1), f = from.k[i];
					if (!f)
						continue;
					for (let c = 0; c < M; c++)
						m[j * M + c] += from.m[i * M + c] * f;
					k[j] += f;
				}
			}
		}));
	}

	// pull: where a level has not what it needs, the coarser level's (bilinear) makes up the rest
	const up = (coarse: Level, w: number, h: number, x: number, y: number, to: Float64Array) => {
		const fy = clamp((y + 0.5) * coarse.h / h - 0.5, 0, coarse.h - 1), y0 = Math.floor(fy), y1 = Math.min(y0 + 1, coarse.h - 1), ty = fy - y0;
		const fx = clamp((x + 0.5) * coarse.w / w - 0.5, 0, coarse.w - 1), x0 = Math.floor(fx), x1 = Math.min(x0 + 1, coarse.w - 1), tx = fx - x0;
		const a = (y0 * coarse.w + x0) * M, b = (y0 * coarse.w + x1) * M, c = (y1 * coarse.w + x0) * M, d = (y1 * coarse.w + x1) * M, m = coarse.m;
		for (let n = 0; n < M; n++)
			to[n] = (m[a + n] * (1 - tx) + m[b + n] * tx) * (1 - ty) + (m[c + n] * (1 - tx) + m[d + n] * tx) * ty;
	};
	const there = new Float64Array(M);
	for (let l = levels.length - 2; l >= 0; l--) {
		const fine = levels[l], coarse = levels[l + 1];
		for (let y = 0; y < fine.h; y++) {
			for (let x = 0; x < fine.w; x++) {
				const i = y * fine.w + x, k = fine.k[i];
				if (k >= 1)
					continue;
				up(coarse, fine.w, fine.h, x, y, there);
				for (let n = 0; n < M; n++)
					fine.m[i * M + n] = fine.m[i * M + n] * k + there[n] * (1 - k);
				fine.k[i] = 1;
			}
		}
	}

	// each masked pixel: the plane its moments fit, where it is (a slope its points cannot show, as along a line of them, is taken as flat)
	const out = Float32Array.from(depth), EPS = (2 / S) ** 2;
	const first = levels[0];
	for (let y = 0; y < H; y++) {
		for (let x = 0; x < W; x++) {
			const i = y * W + x;
			if (!mask[i])
				continue;
			up(first, W, H, x, y, there);
			const [mx, my, xx, xy, yy, v, xv, yv] = there;
			const sxx = xx - mx * mx + EPS, sxy = xy - mx * my, syy = yy - my * my + EPS, sxv = xv - mx * v, syv = yv - my * v;
			const det = sxx * syy - sxy * sxy;
			const a = det > 0 ? (sxv * syy - syv * sxy) / det : 0, b = det > 0 ? (syv * sxx - sxv * sxy) / det : 0;
			out[i] = clamp(v + a * ((x + 0.5) / S - mx) + b * ((y + 0.5) / S - my), 0, 1);
		}
	}
	return out;
}

/** A depth with what a selection covers taken out of it (an object removed, cut or cleared): there, the depth of what is round it and not in
 *  front of it carried in (see behindDepth), never nearer than what was there. The depth the network makes is soft across an edge, so the band just
 *  outside the selection still has some of the near thing's in it: the depth carried in is from beyond that band, which is pushed back to it where it is nearer.
 *  The depth of an area (the selection's bounds and the band), or nothing if nothing is selected. */
export function depthTakenOut(depth: DepthPixels, selection: Selection) {
	const {width: W, height: H} = depth, whole = imageRect(depth);
	const band	= Math.max(2, Math.ceil(5 * Math.max(W, H) / DEPTH_SIZE));		// (five of the network's pixels: its edges are that soft)
	const area	= selection.grow(float2(band, band)).intersect(whole);
	if (area.empty())
		return undefined;
	// (what the depth is carried from: as far again round it as it is big)
	const {x: aw, y: ah} = area.size(), reach = Math.max(aw, ah, 16);
	const work	= area.grow(float2(reach, reach)).intersect(whole);
	const {x: w, y: h} = work.size(), {x: wx, y: wy} = work.min;

	// what is unknown: what is selected, and the band round it
	const unknown = grown(pixelsFrom(Uint8ClampedArray, w, h, (x, y) => selection.at(wx + x, wy + y)).data, w, h, band);

	// what is behind it is carried in from what is round it and farther than it, not from what is in front of it (as a person beside a post
	// is), nor from what stands with it (a railing behind the post): unless nothing else is round it
	const own = readRect(depth, work) as Float32Array, held: number[] = [];
	for (let y = 0; y < h; y++)
		for (let x = 0; x < w; x++)
			if (selection.at(wx + x, wy + y) >= 128)
				held.push(own[y * w + x]);
	held.sort((a, b) => a - b);
	const front = held[Math.floor(0.5 * (held.length - 1))] ?? 1;		// (what is behind it is farther than it: than the middle of it, as it may slope)
	const from = Uint8ClampedArray.from(unknown, (u, i) => u || own[i] > front ? 255 : 0);
	const behind = behindDepth(own, from.some(v => !v) ? from : unknown, w, h);
	const out = new Float32Array(aw * ah);
	for (let y = 0; y < ah; y++) {
		for (let x = 0; x < aw; x++) {
			// (what is behind is never nearer than what was there; in the band, only the near thing's soft edge is pushed back, not what is in
			// front of it)
			const gx = area.min.x + x, gy = area.min.y + y, i = (gy - wy) * w + gx - wx;
			out[y * aw + x] = unknown[i] && (selection.at(gx, gy) || own[i] <= front) ? Math.min(own[i], behind[i]) : own[i];
		}
	}
	return {area, pixels: Pixels(out, aw, ah, 1) as DepthPixels};
}

const DEPTH_FILL_SIZE = 1024;	// the longest side the fill is worked at (more costs time and memory: LaMa runs in tiles of 512 at this size)

/** What lies behind a picture's near edges: the picture with it filled in (at the picture's own size; the fill is made at no more than DEPTH_FILL_SIZE, and carried
 *  up to the picture where the depth says what is near, that being the band the fill is taken for), and its own nearness, which is the picture's with what lies behind
 *  carried in from the far side (see behindDepth). Nothing if there are no edges, or it could not be done. */
export async function depthFill(image: Pixels<4>, near: DepthPixels) {
	const {width: W, height: H} = image, k = Math.min(1, DEPTH_FILL_SIZE / Math.max(W, H)), cells = gridCells(W, H);
	if (k === 1) {
		const made = await fillBehind(image, near.data, cells);
		return made && {pixels: made.pixels, nearness: Pixels(made.depth as Float32Array<ArrayBuffer>, W, H, 1)};
	}
	const w = Math.round(W * k), h = Math.round(H * k);
	const small = await fillBehind(await scaled(image, 0, 0, W, H, w, h), resizeFloat(near.data, W, H, w, h), cells);
	if (!small)
		return undefined;
	const big = (await scaled(small.pixels, 0, 0, w, h, W, H)).data, out = dupPixels(bytePixels(image));
	const sm = await scaled(await scaled(image, 0, 0, W, H, w, h), 0, 0, w, h, W, H);	// (the picture as it comes back from the small size: where it differs, the fill changed it)
	for (let i = 0; i < W * H; i++) {
		let diff = 0;
		for (let c = 0; c < 3; c++)
			diff += Math.abs(big[i * 4 + c] - sm.data[i * 4 + c]);
		if (diff > 12)
			out.data.set(big.subarray(i * 4, i * 4 + 3), i * 4);
	}
	// its depth: the carried-in one (made larger) where the small picture's mask was, the picture's own elsewhere
	const behind = resizeFloat(small.depth, w, h, W, H), inside = resizeFloat(Float32Array.from(small.mask, v => v / 255), w, h, W, H), own = near.data;
	const depth = new Float32Array(W * H);
	for (let i = 0; i < W * H; i++)
		depth[i] = inside[i] > 0.5 ? behind[i] : own[i];
	return {pixels: out, nearness: Pixels(depth, W, H, 1)};
}

//-----------------------------------------------------------------------------
// styles
//-----------------------------------------------------------------------------

const STYLE_SIZE = 1024;	// the longest side the picture is given to the network at (its normalisation is over the whole picture, so it is not done in tiles)

// The picture painted in a style. The network takes colours 0..255, and sizes which are
// multiples of 4 (it halves twice and doubles twice), so the picture is resampled to that and back.

// The picture painted in a style (nothing if it could not be done)
export function stylise(image: Pixels<4>, style: Style) {
	return queue.add('Styling', async progress => {
		const net	= await session(`style-${style}`);
		const {width: W, height: H} = image, scale = Math.min(1, STYLE_SIZE / Math.max(W, H));
		const w		= Math.max(4, Math.round(W * scale / 4) * 4), h = Math.max(4, Math.round(H * scale / 4) * 4);
		const src	= bytePixels(image).data;
		const plane	= toPlanes((await scaled(image, 0, 0, W, H, w, h)).data, w, h);
		const out	= await net.run({input1: new onnx_run.Tensor('f32', [1, 3, h, w], plane)}, ['output1'], progress).then(r => r.output1);
		const result = await onnx_gpu.readFree(out);

		const art = fromPlanes(result, w, h, 1, 0.5);
		const big = w === W && h === H ? art : (await scaled(Pixels(art, w, h, 4), 0, 0, w, h, W, H)).data;
		for (let i = 0; i < W * H; i++)
			big[i * 4 + 3] = src[i * 4 + 3];	// (the picture's own transparency stays)
		return Pixels(big as Uint8ClampedArray<ArrayBuffer>, W, H, 4);
	});
}

//-----------------------------------------------------------------------------
// a style from any picture
//-----------------------------------------------------------------------------

// AdaIN (Huang and Belongie, 2017; the weights are github.com/naoto0804/pytorch-AdaIN's, PyTorch checkpoints made into graphs here). VGG-19,
// as far as relu4_1, makes a picture 512 features at an eighth of its size; the picture's features are given the mean and spread, feature by
// feature, of the style's; and the decoder makes a picture of them. Colours are 0..1 in and out.

// A checkpoint's Sequential of convolutions as a graph from 'in' to 'out': a 3x3 convolution is padded by reflection first, and what lies
// between one convolution and the next is what their indices leave room for: the pad alone, a ReLU and the pad, or a ReLU, a resampling
// and the pad. The convolutions are those numbered up to `last`, which is followed by a ReLU if `relu`.
function sequential(dict: Record<string, torch.TorchTensor>, last: number, resample: (x: string, out: string) => onnx.MadeNode, relu: boolean, extra: Record<string, {shape: number[], data: Float32Array}> = {}) {
	const convs = Object.keys(dict).filter(k => k.endsWith('.weight')).map(k => parseInt(k)).filter(k => k <= last).sort((a, b) => a - b);
	const nodes: onnx.MadeNode[] = [], weights = {...extra};
	let x = 'in';
	convs.forEach((k, i) => {
		const w = dict[`${k}.weight`], gap = i + 1 < convs.length ? convs[i + 1] - k : relu ? 3 : 0;
		weights[`w${k}`] = {shape: w.shape, data: w.data as Float32Array};
		weights[`b${k}`] = {shape: dict[`${k}.bias`].shape, data: dict[`${k}.bias`].data as Float32Array};
		if (w.shape[2] === 3)
			nodes.push({op: 'Pad', inputs: [x], outputs: [x = `p${k}`], attrs: {mode: 'reflect', pads: [0, 0, 1, 1, 0, 0, 1, 1]}});
		nodes.push({op: 'Conv', inputs: [x, `w${k}`, `b${k}`], outputs: [x = `c${k}`], attrs: {kernel_shape: [w.shape[2], w.shape[3]]}});
		if (gap >= 3)
			nodes.push({op: 'Relu', inputs: [x], outputs: [x = `r${k}`]});
		if (gap === 4)
			nodes.push(resample(x, x = `s${k}`));
	});
	nodes[nodes.length - 1].outputs = ['out'];
	return onnx.makeGraph(nodes, weights, ['in'], ['out']);
}


// a picture resized (its longest side `size`, each side a multiple of 8) as the networks' planes of 0..1, over white where it is transparent
async function planes(image: Pixels<4>, size: number) {
	const {width: W, height: H} = image, scale = size / Math.max(W, H);
	const w = Math.max(8, Math.round(W * scale / 8) * 8), h = Math.max(8, Math.round(H * scale / 8) * 8), wh = w * h;
	const rgba = (await scaled(image, 0, 0, W, H, w, h)).data, out = new Float32Array(3 * wh);
	for (let i = 0; i < wh; i++) {
		const a = rgba[i * 4 + 3] / 255;
		for (let c = 0; c < 3; c++)
			out[c * wh + i] = (rgba[i * 4 + c] * a + 255 * (1 - a)) / 255;
	}
	return {data: out, w, h};
}

// Both networks are the same everywhere (what each makes depends only on what is near it, as far as the network reaches), so each is given
// a picture a tile at a time, with a margin of what is round it: what it needs at once is then the same, whatever the picture's size. The
// margin is more than either reaches (the encoder sees 34 pixels each way, the decoder 30), and is whole eighths, so that its pools and
// resamplings fall as they would for the picture.
const ADAIN_TILE = 256, ADAIN_MARGIN = 40;	// (a tile of 256 needs 0.7 GB of the GPU at once)

// A network run on C planes of W x H a tile at a time, its output `ratio` times the size (an eighth, or 8 times): `core` is given each tile's
// output (ow x oh) with where in it the tile is (left, top, w x h), and where in the whole output that goes (x0, y0).
async function tiled(progress: Progress, net: onnx_gpu.GpuSession, x: Float32Array, C: number, W: number, H: number, ratio: number,
	core: (out: Float32Array, ow: number, oh: number, left: number, top: number, w: number, h: number, x0: number, y0: number) => void) {
	const size = ADAIN_TILE * Math.min(1, 1 / ratio), margin = ADAIN_MARGIN * Math.min(1, 1 / ratio), span = size + 2 * margin;	// (in pixels of the picture)
	const n = Math.ceil(W / size) * Math.ceil(H / size);
	let k = 0;
	for (let y0 = 0; y0 < H; y0 += size) {
		for (let x0 = 0; x0 < W; x0 += size, k++) {
			await progress(k / n);	// (where a superseded job is stopped, and the busy box gets to be shown, between the tile's copying and its run)
			const x1 = Math.min(W, x0 + size), y1 = Math.min(H, y0 + size);
			const ex0 = Math.max(0, Math.min(x0 - margin, W - span)), ex1 = Math.min(W, ex0 + span), ey0 = Math.max(0, Math.min(y0 - margin, H - span)), ey1 = Math.min(H, ey0 + span);
			const w = ex1 - ex0, h = ey1 - ey0, piece = new Float32Array(C * w * h);
			for (let c = 0; c < C; c++)
				for (let y = 0; y < h; y++)
					piece.set(x.subarray(c * W * H + (ey0 + y) * W + ex0, c * W * H + (ey0 + y) * W + ex1), (c * h + y) * w);
			const out = await net.run({in: new onnx_run.Tensor('f32', [1, C, h, w], piece)}, ['out'], part(progress, k / n, (k + 1) / n)).then(r => r.out);
			const data = await onnx_gpu.readFree(out);
			await progress((k + 1) / n);
			core(data, w * ratio, h * ratio, (x0 - ex0) * ratio, (y0 - ey0) * ratio, (x1 - x0) * ratio, (y1 - y0) * ratio, x0 * ratio, y0 * ratio);
		}
	}
}

const CHANNELS = 512;

// each feature's mean and spread (with the 1e-5 the network was trained with), from its sums
type Sums = {s: Float64Array, ss: Float64Array, n: number};
const sums = (): Sums => ({s: new Float64Array(CHANNELS), ss: new Float64Array(CHANNELS), n: 0});

function moments({s, ss, n}: Sums) {
	const mean = new Float32Array(CHANNELS), std = new Float32Array(CHANNELS);
	for (let c = 0; c < CHANNELS; c++) {
		mean[c] = s[c] / n;
		std[c] = Math.sqrt(Math.max(0, ss[c] - s[c] * s[c] / n) / Math.max(1, n - 1) + 1e-5);
	}
	return {mean, std};
}

// a picture's features (512 planes at an eighth of its size), added to `into`'s sums, and kept if `keep`
async function features(progress: Progress, image: {data: Float32Array, w: number, h: number}, into: Sums, keep: boolean) {
	const fw = image.w / 8, fh = image.h / 8, f = keep ? new Float32Array(CHANNELS * fw * fh) : undefined;
	await progress(0);
	const encoder = await session('adain-vgg',
		data => sequential(
			torch.readStateDict(data), 29,
			(x, out) => ({op: 'MaxPool', inputs: [x], outputs: [out], attrs: {kernel_shape: [2, 2], strides: [2, 2], ceil_mode: 1}}),
			true
		)
	);

	await tiled(progress, encoder, image.data, 3, image.w, image.h, 1 / 8, (out, ow, oh, left, top, w, h, x0, y0) => {
		for (let c = 0; c < CHANNELS; c++) {
			let s = 0, ss = 0;
			for (let y = 0; y < h; y++) {
				const row = out.subarray((c * oh + top + y) * ow + left, (c * oh + top + y) * ow + left + w);
				for (const v of row) {
					s += v;
					ss += v * v;
				}
				f?.set(row, (c * fh + y0 + y) * fw + x0);
			}
			into.s[c] += s;
			into.ss[c] += ss;
		}
		into.n += w * h;
	});
	return f;
}

// what is kept of the last pictures encoded: a style's moments at each scale, and the features of the picture last painted
const styleMoments = new WeakMap<Pixels<4>, Map<number, ReturnType<typeof moments>>>();
let lastContent: {image: Pixels<4>, w: number, h: number, f: Float32Array, moments: ReturnType<typeof moments>} | undefined;
/** The picture painted in the manner of another (nothing if it could not be done). `scale` is how big the style's marks are: as they are in
 *  it when it is that many times the size of the picture (less for finer, more for bolder). */
export function styleFrom(image: Pixels<4>, style: Pixels<4>, scale: number) {
	return queue.add('Styling', async progress => {
		const {width: W, height: H} = image, size = Math.min(STYLE_SIZE, Math.max(W, H));
		if (lastContent?.image !== image) {
			await progress(0);
			const p = await planes(image, size), into = sums();
			const f = (await features(part(progress, 0, 0.45), p, into, true))!;
			lastContent = {image, w: p.w, h: p.h, f, moments: moments(into)};
		}
		const {w, h, f, moments: c} = lastContent;

		let byScale = styleMoments.get(style);
		if (!byScale)
			styleMoments.set(style, byScale = new Map());
		let s = byScale.get(scale);
		if (!s) {
			const into = sums();
			await progress(0.45);
			const p = await planes(style, Math.max(64, Math.min(2048, Math.round(size * scale))));
			await features(part(progress, 0.45, 0.6), p, into, false);
			byScale.set(scale, s = moments(into));
		}

		// the picture's features with the style's moments
		await progress(0.6);
		const n = f.length / CHANNELS, t = new Float32Array(f.length);
		for (let k = 0; k < CHANNELS; k++) {
			const a = s.std[k] / c.std[k], b = s.mean[k] - c.mean[k] * a;
			for (let i = k * n; i < (k + 1) * n; i++)
				t[i] = f[i] * a + b;
		}
		const decoder = await session('adain-decoder',
			data => sequential(
				torch.readStateDict(data), Infinity,
				(x, out) => ({op: 'Upsample', inputs: [x, 'scales'], outputs: [out], attrs: {mode: 'nearest'}}),
				false,
				{scales: {shape: [4], data: Float32Array.of(1, 1, 2, 2)}}
			)
		);

		await progress(0.6);
		const art = createPixels(Uint8ClampedArray, w, h, 4);
		await tiled(part(progress, 0.6, 1), decoder, t, CHANNELS, w / 8, h / 8, 8, (out, ow, oh, left, top, tw, th, x0, y0) => {
			const size = float2(tw, th);
			writeRect(art, float2.extent.fromSize(float2(x0, y0), size), fromPlanes(out, ow, oh, 255, 0.5, float2.extent.fromSize(float2(left, top), size)));
		});

		await progress(0.99);
		const src = image.data as Uint8ClampedArray;
		const big = w === W && h === H ? art.data : (await scaled(art, 0, 0, w, h, W, H)).data;
		for (let i = 0; i < W * H; i++)
			big[i * 4 + 3] = src[i * 4 + 3];	// (the picture's own transparency stays)
		return Pixels(big as Uint8ClampedArray<ArrayBuffer>, W, H, 4);
	}, 'custom style');
}
