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
import { scaledProgress, type Progress, JobQueue } from '../common/work.js';
import { Pixels, createPixels, dupPixels, readRect, writeRect, imageSize, imageRect } from '../common/opengl.js';
import { roundOut, warpPixels, bytePixels } from './raster.js';
import { clamp } from '../common/colour.js';
import { svgFace, type CascadeItem } from '../common/cascade.js';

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
type ModelName	= 'sam-encoder' | 'sam-decoder' | 'lama' | 'esrgan' | `style-${Style}` | 'adain-vgg' | 'adain-decoder';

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
const queue	= new JobQueue;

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
export function segment(image: Pixels<4>, x: number, y: number): Promise<Selection | undefined> {
	return queue.add('Finding the object', async progress => {
		const [encoder, decoder]	= await Promise.all([session('sam-encoder'), session('sam-decoder')]);
		const {embedding, width: w, height: h} = await encode(scaledProgress(progress, 0, 0.9), encoder, image);
		const {logits}				= await decode(decoder, embedding, w, h, w / image.width, [[x, y]], scaledProgress(progress, 0.9, 1));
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
		const {embedding, width: w, height: h}	= await encode(scaledProgress(progress, 0, 0.9), encoder, image);
		const scale = w / image.width, steps = [0.15, 0.325, 0.5, 0.675, 0.85], total = steps.length * steps.length;

		let best: Float32Array | undefined, bestScore = 0, n = 0;
		for (const fy of steps) {
			for (const fx of steps) {
				const {logits, iou} = await decode(decoder, embedding, w, h, scale, [[fx * image.width, fy * image.height]], async () => {});
				progress(0.9 + 0.1 * ++n / total);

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
// (not scaled down) round it, the rest of the selection in it being given as the picture has it.
async function filled(progress: Progress, image: Pixels<4>, selection: Selection, core?: float2.extent) {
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
	// the selection as the network sees it (carried by the same scaling as the picture), grown a little (a mask which just touches the object leaves its edge in the picture)
	const toNet = float3x3(float3(scale, 0, 0), float3(0, scale, 0), float3(-cx * scale, -cy * scale, 1));
	const near = (await selection.transform(toNet))?.reshape(4, float2(LAMA, LAMA), s => 4 - s + 0.5), msk = new Float32Array(LAMA * LAMA);
	for (let y = 0; y < h; y++)
		for (let x = 0; x < w; x++) {
			const ix = Math.min(W - 1, cx + Math.floor((x + 0.5) / scale)), iy = Math.min(H - 1, cy + Math.floor((y + 0.5) / scale));
			if (near?.at(x, y) && (!core || core.contains(float2(ix, iy)))) {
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

// What to put in the selection's place so that the object in it is gone: the pixels for the area they cover (the selection's bounds)
const BIG = 384, CORE = 320;	// a selection bigger than BIG is filled CORE pixels at a time, each from a window the network's own size (LAMA)

// A selection that would have to be scaled down to fit the network is filled twice: all of it at once, scaled down, which gets the tone and
// structure of the whole; then a tile at a time, each tile again from a window of the picture at its own size (with the first fill, and
// the tiles done, round it), which gives it the detail the scaling lost. The pixels are of the selection's bounds.
export function removeObject(image: Pixels<4>, selection: Selection) {
	return queue.add('Removing the object', async progress =>  {
		const area = selectedArea(image, selection);
		if (area.empty())
			return undefined;

		const {x: bx0, y: by0} = area.min, {x: bw, y: bh} = area.size(), {width: W, height: H} = image;
		if (Math.max(bw, bh) <= BIG || Math.min(W, H) < LAMA)
			return filled(progress, image, selection);

		const cols	= Math.ceil(bw / CORE), rows = Math.ceil(bh / CORE), share = 0.3;	// (of the work, the first fill)
		const first	= await filled(scaledProgress(progress, 0, share), image, selection, undefined);
		if (!first)
			return undefined;

		const work	= dupPixels(bytePixels(image));
		const out	= new Uint8ClampedArray(bw * bh * 4);

		// a fill laid in the working picture and the result, where the selection is
		const lay = (area: float2.extent, pixels: Pixels<4>) => {
			for (let y = 0; y < pixels.height; y++)
				for (let x = 0; x < pixels.width; x++) {
					const gx = area.min.x + x, gy = area.min.y + y;
					if (!selection.at(gx, gy))
						continue;
					const o = (y * pixels.width + x) * 4, w = (gy * W + gx) * 4, d = ((gy - by0) * bw + gx - bx0) * 4;
					for (let c = 0; c < 4; c++)
						out[d + c] = work.data[w + c] = c < 3 ? pixels.data[o + c] : work.data[w + c];
				}
		};
		lay(first.area, first.pixels);

		for (let ty = 0, n = 0; ty < rows; ty++) {
			for (let tx = 0; tx < cols; tx++, n++) {
				const core = float2.extent.fromSize(float2(bx0 + tx * CORE, by0 + ty * CORE), float2(CORE, CORE)).intersect(area);
				const {x: x0, y: y0} = core.min, {x: x1, y: y1} = core.max;
				let any = false;
				for (let y = y0; y < y1 && !any; y++)
					for (let x = x0; x < x1; x++)
						if (selection.at(x, y)) {
							any = true;
							break;
						}
				if (!any)
					continue;
				const found = await filled(scaledProgress(progress, share + (1 - share) * n / (rows * cols), share + (1 - share) * (n + 1) / (rows * cols)), work, selection, core, );
				if (found)
					lay(found.area, found.pixels);
			}
		}
		return {area, pixels: Pixels<4>(out, bw, bh)};
	});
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
				const part		= float2.extent.fromSize(float2(x0, y0), float2(TILE, TILE)).intersect(whole);
				const from		= part.grow(float2(MARGIN, MARGIN)).intersect(whole);
				const {x: w, y: h} = from.size();
				const plane		= toPlanes(readRect(bytes, from), w, h, 1 / 255);	// (the tile with its margin)
				const out		= await net.run({input: new onnx_run.Tensor('f32', [1, 3, h, w], plane)}, ['output'], scaledProgress(progress, tile / tiles, (tile + 1) / tiles)).then(r => r.output);
				const result	= await onnx_gpu.readFree(out);

				// the part of its picture which is the tile (the rest is the margin), into the picture
				const inner = part.translate(from.min.scale(-1)).scale(4);
				writeRect(big, part.scale(4), fromPlanes(result, w * 4, h * 4, 255, 0.5, inner));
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

// The menu item which upscales a picture (`run` is given 'upscale2', 'upscale4' or 'upscale8')
export function upscaleItem(run: (op: string) => unknown): CascadeItem {
	const icon = '<path d="M2.5 13.5v-4h4v4z M2.5 13.5l9-9M7.5 2.5h6v6"/>';
	const by = (factor: 2 | 4 | 8): CascadeItem => ({
		id:			`upscale${factor}`,
		face:		() => svgFace(icon),
		caption:	() => `Upscale ${factor}x (the first use fetches a neural network, and takes a moment)`,
		select:		() => (run(`upscale${factor}`), true),
	});
	return {
		id:			'upscale',
		face:		() => svgFace(icon),
		caption:	() => 'Upscale with a neural network: sharper than resampling, but it makes up detail',
		children:	() => [by(2), by(4), by(8)],
	};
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
			const out = await net.run({in: new onnx_run.Tensor('f32', [1, C, h, w], piece)}, ['out'], scaledProgress(progress, k / n, (k + 1) / n)).then(r => r.out);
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
			const f = (await features(scaledProgress(progress, 0, 0.45), p, into, true))!;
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
			await features(scaledProgress(progress, 0.45, 0.6), p, into, false);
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
		await tiled(scaledProgress(progress, 0.6, 1), decoder, t, CHANNELS, w / 8, h / 8, 8, (out, ow, oh, left, top, tw, th, x0, y0) => {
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
