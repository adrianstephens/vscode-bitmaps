// The pixel and geometry work of the bitmap editor: rectangles of pixels, the tiles an edit keeps for undo, and new images
// made from old (flipped, turned, warped), and the page's GL canvas (canvas3d) and the programs made on it (shader) which that
// work is done with. Everything else in the editor imports this; it imports none of them, so it can be used before bitmap.ts has run.

import { createElement, RPC, vscode } from '@isopodlabs/vscode_utils/webview/shared.js';
import { float2, float3, float4, float2x3, float3x3, float4x4 } from '@isopodlabs/maths/vector';
import type { ShaderProgram } from '../common/opengl.js';
import type { PixelStorage } from '../common/pixels.js';
import { Canvas3D, rectGeometry, type Geometry, Offscreen, TextureOptions } from '../common/opengl.ts';
import { Pixels, resizePixels, writeRect, createPixels, imageType, imageRect, sampleMax, dupPixels } from '../common/pixels.ts';
import { clamp01, srgbEncode } from '../common/colour.ts';
import { Warp, MeshWarp, type Carry, carriedBounds } from '../common/transformbox.ts';


// the image encoded as a file of the given type (PNG or JPEG: what a canvas can write)
export async function getImageData(image: Pixels<4, Uint8ClampedArray<ArrayBuffer>>, type: string) {
	const offscreen = new OffscreenCanvas(image.width, image.height)
	const ctx = offscreen.getContext('2d');
	if (!ctx)
		return;

	ctx.putImageData(new ImageData(image.data, image.width, image.height), 0, 0);

	if (type === 'image/jpeg') {
		// no alpha in a JPEG: what is transparent becomes white rather than black
		const flat = new OffscreenCanvas(image.width, image.height);
		const flatCtx = flat.getContext('2d')!;
		flatCtx.fillStyle = '#fff';
		flatCtx.fillRect(0, 0, image.width, image.height);
		flatCtx.drawImage(offscreen, 0, 0);
		return flat.convertToBlob({type, quality: 0.92});
	}
	return offscreen.convertToBlob({type});
}

export function bitmapToImage(bitmap: ImageBitmap): Pixels<4, Uint8ClampedArray<ArrayBuffer>> {
	const offscreen = new OffscreenCanvas(bitmap.width, bitmap.height);
	const ctx = offscreen.getContext('2d');
	if (!ctx)
		throw new Error('Unable to create offscreen context');
	ctx.drawImage(bitmap, 0, 0);
	return ctx.getImageData(0, 0, bitmap.width, bitmap.height);
}

// the image as bytes (a picture of floats, 0..1, scaled to 0..255; made sRGB first if `linear`, its alpha as it is): itself if it is
// bytes already, else a converted copy
export function bytePixels(p: Pixels<4>, linear = false): Pixels<4, Uint8ClampedArray<ArrayBuffer>> {
	return p.data instanceof Uint8ClampedArray ? p as Pixels<4, Uint8ClampedArray<ArrayBuffer>>
		: Pixels(Uint8ClampedArray.from(p.data, linear ? (v, i) => ((i & 3) === 3 ? v : srgbEncode(v)) * 255 : v => v * 255), p.width, p.height, 4);
}
// pixels as colour: grey made colour (see greyToColour; grey in bytes is black at 0 and white at 255 unless told otherwise)
export function colourPixels(p: Pixels, ends?: [number, number]): Pixels<4> {
	return p.channels === 1 ? greyToColour(p, ends ?? (p.data instanceof Uint8ClampedArray ? [0, 255] : undefined)) : p;
}
// A picture of grey made colour: black at `ends[0]`, white at `ends[1]` (by default its least and most)
export function greyToColour(p: Pixels<1>, ends?: [number, number]): Pixels<4, Uint8ClampedArray<ArrayBuffer>> {
	const {data, width, height} = p, out = createPixels(Uint8ClampedArray, width, height);
	let [black, white] = ends ?? [Infinity, -Infinity];
	for (const v of ends ? [] : data)
		[black, white] = [Math.min(black, v), Math.max(white, v)];
	const scale = 255 / (white - black || 1);
	for (let i = 0, j = 0; i < data.length; i++, j += 4) {
		out.data[j] = out.data[j + 1] = out.data[j + 2] = (data[i] - black) * scale;	// (clamped and rounded)
		out.data[j + 3] = 255;
	}
	return out;
}

// the page's GL canvas, which the picture is shown on and which every picture is worked on by (so that textures are shared)
export const canvas3d = new Canvas3D(document.getElementById('viewport') as HTMLCanvasElement, {
	onError:	message => vscode.postMessage({command: 'error', message}),
});

export function createTextureFromImage(image: Pixels, options?: TextureOptions) {
	return canvas3d.createTexture(image.width, image.height, image.data, options);
}


// (made once: a program is for the page, where a mode is for one picture)
const assets: Record<string, Promise<string>> = {};
const shaders: Record<string, Promise<ShaderProgram>> = {};
const sources = new WeakMap<ShaderProgram, {vert: string, frag: string, geometry: Geometry}>();

/** One draw of a filter's fragment shader. A pass reads what the one before drew (the first, the image), and `u_origin` is where its own
 *  (0, 0) is in that; the image itself is always `u_original`, with `u_originalAt` the place in it of the pass's first pixel. */
export interface ShadePass {
	uniforms:	Record<string, any>;
	grow?:		[number, number];	// it draws this many pixels more than the area all round (as many as the image has), for a later pass to look at
	float?:		boolean;			// into a float target, to keep more than a byte a channel (bytes where there is no such thing); (always, for an image of floats)
	weights?:	Float32Array;		// a kernel's weights, given to the shader as `u_weights`: a float texture, 256 a row (blur.frag)
}

const shaderDefs = {
	'bg':		{ vert: 'bitmap.vert',	frag: 'background.frag'	},
	'2d':		{ vert: 'bitmap.vert',	frag: 'bitmap.frag'		},
	'array2d':	{ vert: 'bitmap.vert',	frag: 'array2d.frag'	},
	'cube':		{ vert: 'cube.vert',	frag: 'cube.frag'		},
	'cube2d':	{ vert: 'bitmap.vert',	frag: 'cube2d.frag'		},
	'3d':		{ vert: 'volume.vert',	frag: 'volume.frag'		},
	'3d2d':		{ vert: 'bitmap.vert',	frag: 'volume2d.frag'	},
	'layer':	{ vert: 'layer.vert',	frag: 'layer.frag'		},
	'depth':	{ vert: 'depth.vert',	frag: 'depth.frag'		},
	'composite':{ vert: 'bitmap.vert',	frag: 'composite.frag'	},
	'planes':	{ vert: 'planes.vert',	frag: 'planes.frag'		},
	'warp':		{ vert: 'bitmap.vert',	frag: 'warp.frag'		},
	'blur':		{ vert: 'bitmap.vert',	frag: 'blur.frag'		},
	'levels':	{ vert: 'bitmap.vert',	frag: 'levels.frag'		},
	'gradient':	{ vert: 'bitmap.vert',	frag: 'gradient.frag'	},
	'mix':		{ vert: 'bitmap.vert',	frag: 'mix.frag'		},
	'lensblur':	{ vert: 'bitmap.vert',	frag: 'lensblur.frag'	},
	'glass':	{ vert: 'glass.vert',	frag: 'glass.frag'		},
	'convolve':	{ vert: 'bitmap.vert',	frag: 'convolve.frag'	},
	'flatten':	{ vert: 'bitmap.vert',	frag: 'flatten.frag'	},
	'ink':		{ vert: 'bitmap.vert',	frag: 'ink.frag'		},
	'effect':	{ vert: 'bitmap.vert',	frag: 'effect.frag'		},
	'textwarp':	{ vert: 'layer.vert',	frag: 'textwarp.frag'	},
	'bcdecode':	{ vert: 'bitmap.vert',	frag: 'bcdecode.frag'	},
	'bcencode':	{ vert: 'bitmap.vert',	frag: 'bcencode.frag'	},
	'mipmap':	{ vert: 'bitmap.vert',	frag: 'mipmap.frag'		},
	'planar':	{ vert: 'bitmap.vert',	frag: 'planar.frag'		},
};

export function makeShader(vert: string, frag: string, geometry = rectGeometry) {
	const program = canvas3d.createProgram(vert, frag, geometry);
	sources.set(program, {vert, frag, geometry});
	return program;
}

export function loadShader(name: string) {
	return assets[name] ??= RPC<{asset: string}>({command: 'getShader', name: name}).then(b => b.asset);
}

export function loadShaders(vert: string, frag: string, geometry = rectGeometry) {
	return Promise.all([
		loadShader(vert),
		loadShader(frag),
	]).then(code => makeShader(code[0], code[1], geometry));
}

export function shader(type: string, geometry = rectGeometry) {
//	return shaders[type] ??= RPC<{vert: string, frag: string}>({command: 'getShaders', type})
//		.then(code => makeShader(code.vert, code.frag, geometry));
	const def = shaderDefs[type as keyof typeof shaderDefs];
	if (def)
		return shaders[type] ??= loadShaders(def.vert, def.frag, geometry);
	throw new Error(`shader ${type} not found`);
}


/** A program (one `shader` made) as it is with a kind of warp's carry() in its vertex shader: put in at the line `// carry` there, with
 *  CARRIED defined. Made the first time, and kept. (A grid for the warp to bend is drawn as instances of the program's quad, a cell each:
 *  layer.vert's u_cells.) */
const carriers = new WeakMap<ShaderProgram, Map<string, ShaderProgram>>();
export function carrying(program: ShaderProgram, warp: MeshWarp) {
	let made = carriers.get(program);
	if (!made)
		carriers.set(program, made = new Map());
	let carried = made.get(warp.vs);
	if (!carried) {
		const {vert, frag, geometry} = sources.get(program)!;
		if (!/^\/\/ carry$/m.test(vert))
			throw new Error('a vertex shader with nowhere for a warp');
		carried = canvas3d.createProgram(vert.replace(/^\/\/ carry$/m, () => `#define CARRIED\n${warp.vs}`), frag, geometry);
		made.set(warp.vs, carried);
	}
	return carried;
}
export const shadeWith = (program: string) => async (image: Pixels<4>, passes: ShadePass[], reach: number) => shade(canvas3d, await shader(program), image, imageRect(image), passes, reach) as Pixels<4> | undefined;

export const roundOut	= (a: float2.extent, e = 0) => new float2.extent(
	float2(Math.floor(a.min.x + e), Math.floor(a.min.y + e)),
	float2(Math.ceil(a.max.x - e), Math.ceil(a.max.y - e))
);

export function alphaExtent(image: Pixels<4>) {
	const {data: data, width, height} = image;
	if (!width || !height)
		return;

	const filled = (y: number) => {
		for (let x = 0; x < width; x++)
			if (data[(y * width + x) * 4 + 3])
				return true;
		return false;
	};

	// the first row with something in it, and the last (which there is, once there is a first)
	let y0 = 0;
	while (y0 < height && !filled(y0))
		++y0;
	if (y0 === height)
		return;
	let y1 = height - 1;
	while (!filled(y1))
		--y1;

	// the columns of the rows between: how far in from each side the first of them is
	let x0 = width, x1 = -1;
	for (let y = y0; y <= y1; y++) {
		let x = 0;
		while (x < x0 && !data[(y * width + x) * 4 + 3])
			++x;
		x0 = x;

		x = width - 1;
		while (x > x1 && !data[(y * width + x) * 4 + 3])
			--x;
		x1 = x;
	}
	return new float2.extent(float2(x0, y0), float2(x1 + 1, y1 + 1));
}

export function maskExtent(width: number, height: number, data: PixelStorage) {
	if (!width || !height)
		return;

	const filled = (y: number) => {
		for (let x = 0; x < width; x++)
			if (data[y * width + x])
				return true;
		return false;
	};

	// the first row with something in it, and the last (which there is, once there is a first)
	let y0 = 0;
	while (y0 < height && !filled(y0))
		++y0;
	if (y0 === height)
		return;
	let y1 = height - 1;
	while (!filled(y1))
		--y1;

	// the columns of the rows between: how far in from each side the first of them is
	let x0 = width, x1 = -1;
	for (let y = y0; y <= y1; y++) {
		let x = 0;
		while (x < x0 && !data[y * width + x])
			++x;
		x0 = x;

		x = width - 1;
		while (x > x1 && !data[y * width + x])
			--x;
		x1 = x;
	}
	return new float2.extent(float2(x0, y0), float2(x1 + 1, y1 + 1));
}

export class Shape extends float2.extent {
	constructor(area: float2.extent, readonly mask?: Uint8ClampedArray<ArrayBuffer>) {
		super(area.min, area.max);
	}
	get width()		{ return this.max.x - this.min.x; }
	get height()	{ return this.max.y - this.min.y; }

	maskImage()		{ return this.mask && Pixels(this.mask, this.width, this.height, 1); }

	// how much of a pixel is selected, 0..255 (the pixels are those of the box without its far edges, which `contains` has)
	at(x: number, y: number) {
		if (x >= this.min.x && y >= this.min.y && x < this.max.x && y < this.max.y)
			return this.mask ? this.mask[(y - this.min.y) * this.width + (x - this.min.x)] : 255;
		return 0;
	}
	offset(x: number, y: number) {
		if (x >= this.min.x && y >= this.min.y && x < this.max.x && y < this.max.y)
			return (y - this.min.y) * this.width + (x - this.min.x);
		throw new Error("bad offset");
	}
	// the coverage of each pixel of `box`, row by row (0 outside this)
	maskIn(box: float2.extent) {
		const {x: w, y: h} = box.size(), l = this.min.x - box.min.x, t = this.min.y - box.min.y;
		if (this.mask)
			return resizePixels(this.maskImage()!, l, t, w, h).data;
		const out = new Uint8ClampedArray(w * h);
		const x0 = Math.max(0, l), x1 = Math.min(w, l + this.width);
		if (x1 > x0) {
			for (let y = Math.max(0, t), y1 = Math.min(h, t + this.height); y < y1; y++)
				out.fill(255, y * w + x0, y * w + x1);
		}
		return out;
	}
	// grown by so much each way (its coverage with it)
	expand(by: float2) {
		const area = this.grow(by);
		return new Shape(area, this.mask && this.maskIn(area));
	}
	padded(pad: number, size: float2) {
		const area = this.grow(float2(pad, pad)).intersect(float2.extent.fromSize(float2(0, 0), size));
		return new Shape(area, this.maskIn(area));
	}

}

// The alpha of an image within its extent, as a shape placed at (left, top)
export function alphaShape(image: Pixels<4>, left: number, top: number): Shape | undefined {
	const ext = alphaExtent(image);
	if (!ext)
		return;

	const {x: x0, y: y0} = ext.min, {x: w, y: h} = ext.size();
	const alpha = new Uint8ClampedArray(w * h);
	for (let y = 0; y < h; y++) {
		let s = ((y + y0) * image.width + x0) * 4 + 3;
		for (let x = 0, d = y * w; x < w; x++, s += 4)
			alpha[d + x] = image.data[s];
	}
	return new Shape(float2.extent.fromSize(float2(left + x0, top + y0), float2(w, h)), alpha);
}

//-----------------------------------------------------------------------------
// new images from old
//-----------------------------------------------------------------------------

// a picture shrunk onto a w x h canvas, with its corner at (x, y) and its size (sw, sh) there (by the canvas's own smoothing, which is
// all an icon wants and which needs no shader to have been fetched)
export function shrunk(image: Pixels<4>, x: number, y: number, sw: number, sh: number, w: number, h: number) {
	const canvas = createElement('canvas', {width: w, height: h});
	if (image.width && image.height) {
		const from	= createElement('canvas', {width: image.width, height: image.height});
		from.getContext('2d')!.putImageData(new ImageData(bytePixels(image).data, image.width, image.height), 0, 0);
		const ctx	= canvas.getContext('2d')!;
		ctx.imageSmoothingQuality = 'high';
		ctx.drawImage(from, x, y, sw, sh);
	}
	return canvas;
}

// the size of a thumbnail of the canvas, `size` across its longer side
export function thumbSize(width: number, height: number, size: number) {
	const k = size / Math.max(width, height);
	return {w: Math.max(1, Math.round(width * k)), h: Math.max(1, Math.round(height * k))};
}

// a picture made `size` across (its longer side) on a canvas, for an icon: keeping its transparency
export function thumbnail(image: Pixels<4>, size: number) {
	const {w, h} = thumbSize(image.width, image.height, size);
	return shrunk(image, 0, 0, w, h, w, h);
}

// the quad of the layer drawing shader (which covers 0 to 1 across and down) put where a rectangle of the picture is, at a depth, and
// seen as `mvp` has it (from the picture's pixels)
export function placed(mvp: float4x4, ext: float2.extent, depth = 0) {
	const {x: w, y: h} = ext.size();
	return mvp.matmul(float4x4(float4(w, 0, 0, 0), float4(0, h, 0, 0), float4(0, 0, 1, 0), float4(ext.min.x, ext.min.y, depth, 1)));
}

// A mask something is drawn through: the texture of its pixels (made soft already, if it is feathered), where they are on the canvas,
// what it is outside them (0..255), whether it is inverted, and how much it hides of what it hides (0..255)
export interface QuadMask {
	texture:	WebGLTexture;
	area:		float2.extent;
	outside:	number;
	inverted:	boolean;
	density:	number;
}

// the layer drawing shader's uniforms for a layer's mask ('mask') or vector mask ('vmask'), which is bound to this texture unit
export function maskUniforms(name: 'mask' | 'vmask', unit: number, mask: QuadMask | undefined) {
	const area = mask?.area;
	return {
		[`u_${name}`]:			unit,
		[`u_${name}Rect`]:		area ? [area.min.x, area.min.y, area.max.x, area.max.y] : [0, 0, 0, 0],
		[`u_${name}Params`]:	[(mask?.outside ?? 255) / 255, mask?.inverted ? 1 : 0, mask ? 1 : 0, (mask?.density ?? 255) / 255],
	};
}

// the cells a side of the grid a layer drawn through a warp is bent by
const WARP_CELLS = 32;

// A texture (through its mask and vector mask, if it has them) drawn where it is on the canvas (which is `rect`) as it is carried by
// the matrix, from canvas coordinates. It is the layer's, if it is one. With a warp, the part of it in the warp's box is carried by that
// first, in the vertex shader (the program made with the warp's carry()), and the mvp is from where the warp puts it. With `view`, what is drawn is the masks themselves: what they hide
// under a veil ('over': of `colour`, premultiplied, half red if none), or the masks alone, in grey.
export function drawQuad(canvas3d: Canvas3D, program: ShaderProgram, texture: WebGLTexture, area: float2.extent, masks: {mask?: QuadMask, vmask?: QuadMask, view?: 'over' | 'alone', colour?: [number, number, number, number]}, opacity: number, mvp: float4x4, clip?: {matrix: float3x3, size: float2}, warp?: MeshWarp) {
	const size	= area.size(), box = warp?.box;
	const at	= warp?.box.min.sub(area.min).div(size), span = warp?.box.size().div(size);

	canvas3d.bindTexture2D(texture, 0);
	if (masks.mask)
		canvas3d.bindTexture2D(masks.mask.texture, 1);
	if (masks.vmask)
		canvas3d.bindTexture2D(masks.vmask.texture, 3);
	(warp ? carrying(program, warp) : program).draw({
		u_mvp:			new Float32Array((warp ? mvp : placed(mvp, area)).flat()),
		u_span:			at && span ? [at.x, at.y, span.x, span.y] : [0, 0, 1, 1],
		...(box && {u_part: [box.min.x, box.min.y, box.max.x, box.max.y], u_cells: [WARP_CELLS, WARP_CELLS], ...warp!.uniforms()}),
		u_floor:		0,
		u_texture:		0,
		u_base:			2,
		u_rect:			[area.min.x, area.min.y, area.max.x, area.max.y],
		...maskUniforms('mask', 1, masks.mask),
		...maskUniforms('vmask', 3, masks.vmask),
		u_view:			masks.view === 'over' ? 1 : masks.view === 'alone' ? 2 : 0,
		u_viewColour:	masks.colour ?? [0.5, 0, 0, 0.5],
		u_baseRect:		[0, 0, 0, 0],
		u_opacity:		opacity,
		u_edge:			0,
		u_veil:			0,
		u_outline:		[0, 0, 0, 0],
		// what lands outside `size`, once `matrix` has carried it, is not drawn
		u_clip:			clip ? new Float32Array(clip.matrix.matmul(float3x3(float3(size.x, 0, 0), float3(0, size.y, 0), float3(area.min.x, area.min.y, 1))).flat()) : new Float32Array(float3x3.identity().flat()),
		u_clipSize:		clip ? [clip.size.x, clip.size.y] : [0, 0],
	}, warp && WARP_CELLS * WARP_CELLS);
}

// The pixels of the rectangle `rect` of the plane an image is carried onto by a homography (which takes the image's
// pixel coordinates, the first pixel from 0 to 1, to the plane's). Each pixel is the image where the inverse takes it,
// bilinearly, from colours weighted by their alpha so that transparent pixels lend none of their colour; where it is
// shrunk, from several such samples a pixel. Outside the image is transparent, or for a mask (one channel) `outside`.
export function warpCPU<P extends Pixels>(image: P, m: float3x3, area: float2.extent, outside = 0): P {
	const {data: data, width, height} = image, channels = image.channels ?? 4;
	const {x: rx, y: ry} = area.min, {x: rw, y: rh} = area.size();
	const out = newData(data instanceof Float32Array, rw * rh * channels);
	const inv = m.inverse();

	// how many samples a side a pixel: by how far apart its neighbours' samples are in the image, the most of that anywhere
	let spread = 1;
	for (let j = 0; j <= 4; j++) {
		const y = ry + rh * j / 4;
		for (let i = 0; i <= 4; i++) {
			const x = rx + rw * i / 4;
			const p = inv.project(float2(x, y));
			if (p.z > 0) {
				const px = inv.project(float2(x + 1, y)), py = inv.project(float2(x, y + 1));
				if (px.z > 0 && py.z > 0)
					spread = Math.max(spread, px.xy.sub(p.xy).len(), py.xy.sub(p.xy).len());
			}
		}
	}
	const n = Math.min(4, Math.ceil(spread - 1e-6));

	const value = new Float64Array(channels), sum = new Float64Array(channels);
	// the image at a point, premultiplied, into `value`
	const sample = (sx: number, sy: number) => {
		value.fill(0);
		const fx = sx - 0.5, fy = sy - 0.5;
		const x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0;
		for (let k = 0; k < 4; k++) {
			const x = x0 + (k & 1), y = y0 + (k >> 1);
			const weight = (k & 1 ? tx : 1 - tx) * (k & 2 ? ty : 1 - ty);
			if (!weight)
				continue;
			if (x < 0 || y < 0 || x >= width || y >= height) {
				if (channels === 1)
					value[0] += outside * weight;
				continue;
			}
			const o = (y * width + x) * channels;
			if (channels === 4) {
				const a = data[o + 3] * weight;
				value[0] += data[o] * a;
				value[1] += data[o + 1] * a;
				value[2] += data[o + 2] * a;
				value[3] += a;
			} else {
				for (let c = 0; c < channels; c++)
					value[c] += data[o + c] * weight;
			}
		}
	};

	for (let j = 0; j < rh; j++) {
		for (let i = 0; i < rw; i++) {
			sum.fill(0);
			for (let sj = 0; sj < n; sj++) {
				for (let si = 0; si < n; si++) {
					const p = inv.project(float2(rx + i + (si + 0.5) / n, ry + j + (sj + 0.5) / n));
					if (p.z > 0) {
						sample(p.x, p.y);
						for (let c = 0; c < channels; c++)
							sum[c] += value[c];
					} else if (channels === 1) {
						sum[0] += outside;		// (behind the horizon)
					}
				}
			}
			const o = (j * rw + i) * channels, nn = n * n;
			if (channels === 4) {
				const a = sum[3];
				if (a > 0) {
					out[o]		= sum[0] / a;
					out[o + 1]	= sum[1] / a;
					out[o + 2]	= sum[2] / a;
					out[o + 3]	= a / nn;
				}
			} else {
				for (let c = 0; c < channels; c++)
					out[o + c] = sum[c] / nn;
			}
		}
	}
	return {...image, data: out, width: rw, height: rh};
}

//-----------------------------------------------------------------------------
// the GPU's limits, and drawing in pieces
//-----------------------------------------------------------------------------

/** The biggest image the GPU can hold as one texture and draw into whole */
export const textureLimit = (canvas3d: Canvas3D) => {
	const gl = canvas3d.gl;
	return Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE) as number, ...(gl.getParameter(gl.MAX_VIEWPORT_DIMS) as Int32Array));
};

/** The biggest piece of an image the GPU is given at once either way, as a texture or as a target: what it can take, and no more than
 *  will not strain its memory */
const tileLimit = (canvas3d: Canvas3D) => Math.min(4096, textureLimit(canvas3d));

// a new array for pixels, of floats or of bytes
const newData = (floats: boolean, n: number) => (floats ? new Float32Array(n) : new Uint8ClampedArray(n)) as Pixels['data'];

// whether a rectangle has nothing in it (either way)
const none = (r: float2.extent) => r.max.x <= r.min.x || r.max.y <= r.min.y;

/** `f` run with blending off, and the GL left as it was after it: blending, the canvas's viewport, and nothing bound to the texture
 *  `units` */
export function unblended<T>(canvas3d: Canvas3D, f: () => T, units = [0]): T {
	const gl = canvas3d.gl, blend = gl.isEnabled(gl.BLEND);
	gl.disable(gl.BLEND);
	try {
		return f();
	} finally {
		for (const unit of units)
			canvas3d.bindTexture2D(null, unit);
		if (blend)
			gl.enable(gl.BLEND);
		canvas3d.initViewport();
	}
}

/** What is drawn in the corner of the target being drawn into, `w` by `h`, read back (as rgba, which is how a target is read) into `out`
 *  at (x, y), which is `ow` pixels across and has `channels` a pixel (of one, the red); through `scratch`, where it is big enough, if it
 *  cannot be read straight in. */
function readBack(gl: WebGL2RenderingContext, w: number, h: number, floats: boolean, out: Pixels['data'], ow: number, channels: number, x = 0, y = 0, scratch?: Pixels['data']) {
	const type = floats ? gl.FLOAT : gl.UNSIGNED_BYTE;
	if (channels === 4 && w === ow) {
		gl.readPixels(0, 0, w, h, gl.RGBA, type, out.subarray(y * ow * 4, (y + h) * ow * 4));
		return;
	}
	const rgba = scratch && scratch.length >= w * h * 4 ? scratch.subarray(0, w * h * 4) : newData(floats, w * h * 4);
	gl.readPixels(0, 0, w, h, gl.RGBA, type, rgba);
	for (let j = 0; j < h; j++) {
		const o = ((y + j) * ow + x) * channels;
		if (channels === 4) {
			out.set(rgba.subarray(j * w * 4, (j + 1) * w * 4), o);
		} else {
			for (let i = 0; i < w; i++)
				out[o + i] = rgba[(j * w + i) * 4];
		}
	}
}

/** An area `size` big drawn by `draw` a tile at a time (none bigger than the GPU is given at once) into one target, and read back as
 *  `channels` a pixel, of bytes or floats: each tile (from the area's corner) cleared first to `clear` (in the red; the rest nothing)
 *  and the viewport all of it. Nothing where `draw` fails. */
function drawTiled(canvas3d: Canvas3D, size: float2, channels: number, floats: boolean, clear: number, draw: (tile: float2.extent) => boolean | void): Pixels['data'] | undefined {
	const gl = canvas3d.gl, {x: rw, y: rh} = size, limit = tileLimit(canvas3d);
	const out = newData(floats, rw * rh * channels), scratch = newData(floats, Math.min(rw, limit) * Math.min(rh, limit) * 4);
	return unblended(canvas3d, () => {
		const target = canvas3d.createOffscreen(Math.min(rw, limit), Math.min(rh, limit), floats ? 'rgba32f' : 'rgba8');
		try {
			target.begin();
			gl.clearColor(clear, 0, 0, 0);
			for (let ty = 0; ty < rh; ty += limit) {
				for (let tx = 0; tx < rw; tx += limit) {
					const tw = Math.min(limit, rw - tx), th = Math.min(limit, rh - ty);
					gl.viewport(0, 0, tw, th);
					gl.clear(gl.COLOR_BUFFER_BIT);
					if (draw(float2.extent.fromSize(float2(tx, ty), float2(tw, th))) === false)
						return undefined;
					readBack(gl, tw, th, floats, out, rw, channels, tx, ty, scratch);
				}
			}
			return out;
		} finally {
			target.end();
			target.delete();
		}
	});
}

/** `region` cut into pieces none of which needs more of a source (what `need` says a rectangle needs of it) than `limit` either way, each
 *  given to `each` with what it needs (which is empty where it needs none). Cuts are across the way that needs too much, where `snap`
 *  moves them (to whole pixels, unless it is told otherwise), and a piece that still needs too much is cut again. False where it cannot be: a piece no more than `least` across still
 *  needs too much (or `need` cannot say what it needs), or `each` fails. */
function pieces(region: float2.extent, need: (r: float2.extent) => float2.extent | undefined, limit: number, each: (r: float2.extent, from: float2.extent) => boolean | void, least = 16, snap = (v: number, _axis: 'x' | 'y') => Math.round(v)): boolean {
	const from = need(region), wants = from?.size();
	if (from && wants!.x <= limit && wants!.y <= limit)
		return each(region, from) !== false;

	// (across the way that needs the most, which is too much; or where that cannot be said, the longer)
	const size = region.size(), over = wants ?? size, axis = over.x >= over.y ? 'x' : 'y';
	if (size[axis] <= least)
		return false;
	const lo = region.min[axis], hi = region.max[axis], n = Math.max(2, Math.ceil(over[axis] / limit));
	const cuts: number[] = [];
	for (let i = 1; i < n; i++) {
		const cut = snap(lo + (hi - lo) * i / n, axis);
		if (cut > (cuts.at(-1) ?? lo) && cut < hi)
			cuts.push(cut);
	}
	if (!cuts.length)
		return false;
	cuts.push(hi);
	let at = lo;
	for (const cut of cuts) {
		const piece = axis === 'x'
			? new float2.extent(float2(at, region.min.y), float2(cut, region.max.y))
			: new float2.extent(float2(region.min.x, at), float2(region.max.x, cut));
		if (!pieces(piece, need, limit, each, least, snap))
			return false;
		at = cut;
	}
	return true;
}

//-----------------------------------------------------------------------------
// warps
//-----------------------------------------------------------------------------

/** The image flipped and/or turned by quarter turns and moved by whole pixels (`offset`), as the part of that in `area`: a copy, with no
 *  sampling. With `swap` the image's x runs down the output and its y across; then `negx` and `negy` reverse the output's x and y. Without an
 *  offset it is moved to sit at (0, 0) (so a reversed axis starts at the far side of where it lands), and without an area it is all of it. */
export function simpleTransform<P extends Pixels>(image: P, swap: boolean, negx: boolean, negy: boolean, offset?: float2, area?: float2.extent): P {
	const {width: w, height: h, data} = image;
	if (!w || !h || (area && area.empty()))
		return image;

	const	[tw, th] = swap ? [h, w] : [w, h];
	offset	??= float2(negx ? tw : 0, negy ? th : 0);
	area	??= new float2.extent(float2(0, 0), float2(tw, th));
	const {x: rw, y: rh} = area.size();

	// Each pixel lands where its centre does: along an axis it moves by v + t, or by -v - 1 + t where that is reversed (v the pixel's
	// column or row), and the area's own corner is taken off. So pixel (x, y) lands at index base + x * px + y * py of the output.
	const ox	= offset.x - area.min.x - (negx ? 1 : 0);
	const oy	= offset.y - area.min.y - (negy ? 1 : 0);

	const sx	= negx ? -1 : 1, sy = negy ? -1 : 1;
	const px	= swap ? sy * rw : sx;
	const py	= swap ? sx : sy * rw;
	const base	= oy * rw + ox;

	if (px === 1 && py === w && !base && w === rw && h === rh)
		return image;

	// the image's columns (or rows) `o` (where its first lands, along an output axis `len` long) puts in it
	const span	= (o: number, neg: boolean, len: number, n: number) => neg
		? [Math.max(0, o - len + 1), Math.min(n, o + 1)]
		: [Math.max(0, -o), Math.min(n, len - o)];

	const channels	= image.channels ?? 4;
	const out		= newData(data instanceof Float32Array, rw * rh * channels);

	// a pixel as words where it is (four bytes, or floats), else as its channels
	const bytes	= data.BYTES_PER_ELEMENT * channels, words = bytes % 4 === 0 && data.byteOffset % 4 === 0;
	const k		= words ? bytes / 4 : channels;
	const src	= words ? new Uint32Array(data.buffer, data.byteOffset, w * h * k) : data;
	const dst	= words ? new Uint32Array(out.buffer, out.byteOffset, rw * rh * k) : out;

	const copy = (ya: number, yb: number, xa: number, xb: number) => {
		for (let y = ya; y < yb; y++) {
			const s = y * w + xa, d = base + y * py + xa * px;
			if (px === 1) {
				// the row stays a row, in the same direction: copied whole
				dst.set(src.subarray(s * k, (s + xb - xa) * k), d * k);
			} else {
				for (let x = xa, i = s * k, o = d * k, step = px * k; x < xb; x++, o += step)
					for (let c = 0; c < k; c++)
						dst[o + c] = src[i++];
			}
		}
	};

	if (swap) {
		// (a quarter turn writes down the output's columns: done in squares, to stay in the cache)
		const [x0, x1] = span(oy, negy, rh, w);
		const [y0, y1] = span(ox, negx, rw, h);
		const block = 64;
		for (let by = y0; by < y1; by += block)
			for (let bx = x0; bx < x1; bx += block)
				copy(by, Math.min(y1, by + block), bx, Math.min(x1, bx + block));
	} else {
		const [x0, x1] = span(ox, negx, rw, w);
		const [y0, y1] = span(oy, negy, rh, h);
		copy(y0, y1, x0, x1);
	}
	return {...image, data: out, width: rw, height: rh};
}

export function warp<P extends Pixels>(canvas3d: Canvas3D, program: ShaderProgram, image: P, m: float3x3, area: float2.extent, outside = 0): P {
	const {width, height, data} = image, {x: rw, y: rh} = area.size();

	if (!width || !height || rw <= 0 || rh <= 0)
		return image;

	const floats	= data instanceof Float32Array;
	const channels 	= image.channels ?? 4;

	const w = m.z.z;
	if (w && m.x.z === 0 && m.y.z === 0) {
		const xx = m.x.x / w, xy = m.x.y / w, yx = m.y.x / w, yy = m.y.y / w, tx = m.z.x / w, ty = m.z.y / w;
		const unit = (v: number) => v === -1 || v === 1;
		// (a flip or quarter turn by whole pixels, which is a copy: each output axis from one input axis, so that centres land on centres)
		if ((unit(xx) && unit(yy) && !xy && !yx) || (unit(xy) && unit(yx) && !xx && !yy) && Number.isInteger(tx) && Number.isInteger(ty)) {
			const swap = xx === 0;
			const negx = (xx || yx) < 0, negy = (yy || xy) < 0, offset = float2(tx, ty);
			return simpleTransform(image, swap, negx, negy, offset, area);
		}

	}
	// (floats are kept as floats all the way, which needs a target they can be drawn into)
	const gl = canvas3d.gl;
	if (!program || !(data instanceof Uint8ClampedArray || data instanceof Uint8Array || floats && gl.getExtension('EXT_color_buffer_float')) || (channels !== 4 && channels !== 1))
		return warpCPU(image, m, area, outside);

	const limit = tileLimit(canvas3d), whole = imageRect(image), inv = m.inverse();
	// What of the image a rectangle of the area (from its corner) samples: the whole of it, where that can be had at once; otherwise where
	// the rectangle's corners are carried back to, and two pixels round that for the filtering (nothing can be said where it reaches
	// over the horizon).
	const fits = width <= limit && height <= limit;
	const need = (r: float2.extent) => {
		if (fits)
			return whole;
		const back = inv.transformExtent(r.translate(area.min));
		return back && roundOut(back).grow(float2(2, 2)).intersect(whole);
	};

	// (the texture of the piece of the image last drawn from, kept while the next piece is the same)
	let source: {from: float2.extent, texture: WebGLTexture} | undefined;
	const texture = (from: float2.extent) => {
		if (source?.from.min.eq(from.min) && source.from.max.eq(from.max))
			return source.texture;
		if (source)
			canvas3d.deleteTexture(source.texture);
		const {x: fw, y: fh} = from.size(), piece = resizePixels(image, -from.min.x, -from.min.y, fw, fh);
		source = {from, texture: channels === 4
			? canvas3d.createTexture(fw, fh, piece.data, {format: floats ? 'rgba32f' : 'rgba8', min: 'nearest', mag: 'nearest'})
			: canvas3d.createTexture(fw, fh, piece.data, {format: floats ? 'r32f' : 'r8', min: 'nearest', mag: 'nearest'})};
		return source.texture;
	};

	try {
		const out = drawTiled(canvas3d, area.size(), channels, floats, channels === 1 ? (floats ? outside : outside / 255) : 0, tile =>
			pieces(tile, need, limit, (r, from) => {
				if (none(from))
					return;		// (none of the image is there: what the tile is cleared to)
				canvas3d.bindTexture2D(texture(from), 0);
				gl.viewport(r.min.x - tile.min.x, r.min.y - tile.min.y, r.size().x, r.size().y);
				// from the tile's pixels to the piece's: the coordinates kept small, for the GPU's precision
				const t = float3x3(float3(1, 0, 0), float3(0, 1, 0), float3(-from.min.x, -from.min.y, 1))
					.matmul(inv).matmul(float3x3(float3(1, 0, 0), float3(0, 1, 0), float3(area.min.x + tile.min.x, area.min.y + tile.min.y, 1)));
				program.draw({
					u_image:	0,
					u_inverse:	[t.x.x, t.x.y, t.x.z, t.y.x, t.y.y, t.y.z, t.z.x, t.z.y, t.z.z],
					u_mask:		channels === 1 ? 1 : 0,
					u_outside:	floats ? outside : outside / 255,
				});
			})
		);
		return out ? {...image, data: out, width: rw, height: rh} : warpCPU(image, m, area, outside);
	} finally {
		if (source)
			canvas3d.deleteTexture(source.texture);
	}
}

// Part of an image (the warp's box) carried onto an area by a warp (from the image's pixels to the area's), on the GPU (`program` is
// textwarp's, whose vertex shader is the layers' (layer.vert), made with the warp's carry()): a mesh over the part (a cell for every few pixels, with a transparent pixel round it so that
// its edges are filtered as the rest is), each vertex carried in the vertex shader, and the image its texture, premultiplied and with
// mipmaps, so that what is shrunk is filtered down. A mask (one channel) is carried the same, with `outside` where nothing lands. A warp,
// or a text's warp style. A part too big for the GPU at once is cut into pieces along the mesh's lines, each with some of the image round
// it, so that its mipmaps are those of the whole, and each drawn only into the tiles of the area where (as the warp's `at` has it) it lands.
export function meshWarp<P extends Pixels>(canvas3d: Canvas3D, program: ShaderProgram, image: P, warp: MeshWarp, area: float2.extent, outside = 0): P {
	const gl = canvas3d.gl, channels = image.channels ?? 4, empty = channels === 1 ? outside : 0;
	const {x: rw, y: rh} = area.size();
	const box = roundOut(warp.box).intersect(imageRect(image));
	if (none(box) || rw <= 0 || rh <= 0)
		return {...image, data: new Uint8ClampedArray(Math.max(0, rw * rh * channels)).fill(empty), width: rw, height: rh};

	// the part of the image in the box, and a pixel round it (transparent, or for a mask `outside`); and the mesh over it, evenly, a cell
	// for every few pixels (`nx` across and `ny` down), whose lines a piece is cut along
	const pad		= box.grow(float2(1, 1)), {x: pw, y: ph} = pad.size(), src = image.data;
	const nx		= Math.min(256, Math.max(4, Math.ceil(pw / 8))), ny = Math.min(256, Math.max(4, Math.ceil(ph / 8)));
	const vertex	= (i: number, j: number) => pad.min.add(float2(pw * i / nx, ph * j / ny));

	// The pieces, each (a run of the mesh's cells) with as much of the image round it as its mipmaps look at. Mostly the whole part is
	// one piece; where there are more, each has where it lands on the area.
	const MARGIN	= 16, limit = tileLimit(canvas3d);
	const line		= (v: number, axis: 'x' | 'y') => axis === 'x' ? Math.round((v - pad.min.x) / pw * nx) : Math.round((v - pad.min.y) / ph * ny);
	const list: {from: float2.extent, i0: number, i1: number, j0: number, j1: number, lands?: float2.extent}[] = [];
	pieces(pad, r => roundOut(r.grow(float2(MARGIN, MARGIN))).intersect(pad), limit, (r, from) => {
		list.push({from, i0: line(r.min.x, 'x'), i1: line(r.max.x, 'x'), j0: line(r.min.y, 'y'), j1: line(r.max.y, 'y')});
	}, 16, (v, axis) => axis === 'x' ? vertex(line(v, 'x'), 0).x : vertex(0, line(v, 'y')).y);
	if (list.length > 1) {
		for (const piece of list) {
			const lands = piece.lands = new float2.extent();
			for (let j = piece.j0; j <= piece.j1; j++)
				for (let i = piece.i0; i <= piece.i1; i++)
					lands.add(warp.at(vertex(i, j)).sub(area.min));
		}
	}

	// a piece's texture (the last kept while it is drawn again)
	let source: {from: float2.extent, texture: WebGLTexture} | undefined;
	const texture = (from: float2.extent) => {
		if (source?.from === from)
			return source.texture;
		if (source)
			canvas3d.deleteTexture(source.texture);
		const {x: fw, y: fh} = from.size(), texels = new Uint8Array(fw * fh * channels).fill(empty);
		for (let y = Math.max(from.min.y, box.min.y); y < Math.min(from.max.y, box.max.y); y++) {
			for (let x = Math.max(from.min.x, box.min.x); x < Math.min(from.max.x, box.max.x); x++) {
				const o = (y * image.width + x) * channels, t = ((y - from.min.y) * fw + x - from.min.x) * channels;
				if (channels === 1) {
					texels[t] = src[o];
				} else {
					const a = src[o + 3];
					texels[t] = src[o] * a / 255; texels[t + 1] = src[o + 1] * a / 255; texels[t + 2] = src[o + 2] * a / 255; texels[t + 3] = a;
				}
			}
		}
		const texture = canvas3d.createTexture(fw, fh, texels, {format: channels === 1 ? 'r8' : 'rgba8', min: 'linear', mag: 'linear'});
		canvas3d.bindTexture2D(texture, 0);
		gl.generateMipmap(gl.TEXTURE_2D);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
		source = {from, texture};
		return texture;
	};

	// Each piece is drawn as a grid of its cells, which layer.vert carries from where they are in the image's pixels (u_part), and finds
	// in the piece's texture (u_span)
	const carried = carrying(program, warp), uniforms = warp.uniforms();

	try {
		const out = drawTiled(canvas3d, area.size(), channels, false, empty / 255, tile => {
			const {x: tw, y: th} = tile.size(), o = area.min.add(tile.min);
			for (const {from, i0, i1, j0, j1, lands} of list) {
				if (lands && (lands.max.x <= tile.min.x || lands.min.x >= tile.max.x || lands.max.y <= tile.min.y || lands.min.y >= tile.max.y))
					continue;
				const r = new float2.extent(vertex(i0, j0), vertex(i1, j1)), fs = from.size();
				canvas3d.bindTexture2D(texture(from), 0);
				carried.draw({
					...uniforms,
					u_text:		0,
					u_cells:	[i1 - i0, j1 - j0],
					u_part:		[r.min.x, r.min.y, r.max.x, r.max.y],
					u_span:		[(r.min.x - from.min.x) / fs.x, (r.min.y - from.min.y) / fs.y, (r.max.x - r.min.x) / fs.x, (r.max.y - r.min.y) / fs.y],
					// from where the warp puts things to this tile's clip space (the first row first, as what is read back has it)
					u_mvp:		new Float32Array([2 / tw, 0, 0, 0, 0, 2 / th, 0, 0, 0, 0, 1, 0, -o.x * 2 / tw - 1, -o.y * 2 / th - 1, 0, 1]),
				}, (i1 - i0) * (j1 - j0));
			}
		});
		return {...image, data: out!, width: rw, height: rh};
	} finally {
		if (source)
			canvas3d.deleteTexture(source.texture);
	}
}

// The part of a picture a selection covers, lifted out (what is partly selected partly, and the rest not at all), and the picture
// with that part taken from it
// The selected pixels lifted off an image, colour with the selection's coverage as their alpha (of one channel, its value in r, g and
// b), and what is left: transparent where they were, or (one channel, which has no transparency) `background` there
export function liftSelection<P extends Pixels>(image: P, s: Shape, background = 0) {
	const {width, height, data: src} = image, grey = image.channels === 1, max = sampleMax(image);
	const floating	= Pixels<4>(newData(src instanceof Float32Array, width * height * 4), width, height);
	const rest		= dupPixels(image) as P;
	const f = floating.data, d = rest.data;
	for (let y = Math.max(0, s.min.y); y < Math.min(height, s.max.y); y++) {
		for (let x = Math.max(0, s.min.x); x < Math.min(width, s.max.x); x++) {
			const cover = s.at(x, y) / 255, i = y * width + x, o = i * 4;
			if (!cover)
				continue;
			if (grey) {
				f.fill(src[i], o, o + 3);
				f[o + 3]	= cover * max;
				d[i]		= src[i] + (background - src[i]) * cover;
			} else {
				f.set(src.subarray(o, o + 3), o);
				f[o + 3]	= src[o + 3] * cover;
				d[o + 3]	= src[o + 3] * (1 - cover);
			}
		}
	}
	return {floating, rest};
}

//-----------------------------------------------------------------------------
// distance from an edge: for the soft edges of a selection that is grown or shrunk, and the strokes of a layer style
//-----------------------------------------------------------------------------

const INF = 1e20;

// The squared distance to the nearest of the `on` places along one line (Felzenszwalb and Huttenlocher's parabolas)
function line(f: Float32Array, n: number, d: Float32Array, v: Int32Array, z: Float32Array) {
	let k = 0;
	v[0] = 0;
	z[0] = -INF;
	z[1] = INF;
	for (let q = 1; q < n; q++) {
		let s: number;
		while (true) {
			const p = v[k];
			s = ((f[q] + q * q) - (f[p] + p * p)) / (2 * q - 2 * p);
			if (s > z[k] || k === 0)
				break;
			k--;
		}
		if (s <= z[k]) {
			v[k] = q;
			z[k] = -INF;
			z[k + 1] = INF;
		} else {
			k++;
			v[k] = q;
			z[k] = s;
			z[k + 1] = INF;
		}
	}
	k = 0;
	for (let q = 0; q < n; q++) {
		while (z[k + 1] < q)
			k++;
		d[q] = (q - v[k]) * (q - v[k]) + f[v[k]];
	}
}

/** For each place, its distance in pixels to the nearest place where `on` is set (0 where it is itself). */
export function distanceTo(on: (i: number) => boolean, width: number, height: number): Float32Array {
	const out = new Float32Array(width * height);
	for (let i = 0; i < out.length; i++)
		out[i] = on(i) ? 0 : INF;
	const n = Math.max(width, height);
	const f = new Float32Array(n), d = new Float32Array(n), v = new Int32Array(n), z = new Float32Array(n + 1);
	for (let x = 0; x < width; x++) {
		for (let y = 0; y < height; y++)
			f[y] = out[y * width + x];
		line(f, height, d, v, z);
		for (let y = 0; y < height; y++)
			out[y * width + x] = d[y];
	}
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++)
			f[x] = out[y * width + x];
		line(f, width, d, v, z);
		for (let x = 0; x < width; x++)
			out[y * width + x] = Math.sqrt(d[x]);
	}
	return out;
}

/** For each place, how far its middle is from the edge of the shape that `inside` picks out: positive outside it, negative inside it,
 *  the edge being half a pixel from the middle of the places next to it. With `sides` only one side is worked out, and the places on
 *  the other are given an infinite distance (further from the edge than anything). */
export function signedDistance(inside: (i: number) => boolean, width: number, height: number, sides: 'both' | 'inside' | 'outside' = 'both'): Float32Array {
	const toInside	= sides === 'inside' ? undefined : distanceTo(inside, width, height);			// (the places outside look for the inside)
	const toOutside	= sides === 'outside' ? undefined : distanceTo(i => !inside(i), width, height);
	const out = new Float32Array(width * height);
	for (let i = 0; i < out.length; i++)
		out[i] = inside(i) ? (toOutside ? -(toOutside[i] - 0.5) : -Infinity) : (toInside ? toInside[i] - 0.5 : Infinity);
	return out;
}

/** The alpha of a stroke of `size` pixels along the edge of the shape that `alpha` (width by height, a pixel being in it from 128)
 *  gives: outside it, inside it, or half on each side. Its edges are softened over a pixel. */
export function strokeAlpha(alpha: ArrayLike<number>, width: number, height: number, size: number, align: 'inside' | 'center' | 'outside'): Uint8ClampedArray {
	const signed = signedDistance(i => alpha[i] >= 128, width, height, align === 'center' ? 'both' : align);
	const reach = align === 'center' ? size / 2 : size;
	const out = new Uint8ClampedArray(width * height);
	for (let i = 0; i < out.length; i++)
		out[i] = clamp01(reach - Math.abs(signed[i]) + 0.5) * 255;
	return out;
}

//-----------------------------------------------------------------------------
// kernels: blur.frag's separable passes (a gaussian, or any kernel that is a row times a column), convolve.frag's square ones
//-----------------------------------------------------------------------------

/** A square kernel, as the filters have them */
export interface Kernel {
	size:		number;			// odd
	weights:	number[];		// size by size, a row at a time
	bias?:		number;			// 0..1, added to the result of a kernel that is not smoothing
	grey?:		boolean;		// from the luminance, to grey
	smooth?:	boolean;		// a smoothing kernel, whose weights add to 1: it takes the alpha into account
}

export const boxKernel = (size: number): Kernel => ({size, weights: new Array(size * size).fill(1 / (size * size)), smooth: true});
export const embossKernel: Kernel	= {size: 3, weights: [-2, -1, 0, -1, 0, 1, 0, 1, 2], bias: 0.5, grey: true};
export const edgeKernel: Kernel		= {size: 3, weights: [-1, -1, -1, -1, 8, -1, -1, -1, -1], grey: true};

/** The weights of a gaussian of this sigma, out to three sigmas either side (at least one), adding to 1 */
export function gaussianWeights(sigma: number) {
	const rad = Math.max(1, Math.ceil(sigma * 3)), w = new Float64Array(rad * 2 + 1);
	let sum = 0;
	for (let i = -rad; i <= rad; i++)
		sum += w[i + rad] = Math.exp(-i * i / (2 * sigma * sigma));
	return Float32Array.from(w, v => v / sum);
}

/** A kernel as a column (`col`, down) times a row (`row`, across), where it is one: every row of it a multiple of one row (of rank one).
 *  The row's weights add up to 1 by size (so that what the first pass keeps is as big as the image's own), unless they add to nothing. */
export function separate(kernel: Kernel): {row: Float32Array, col: Float32Array} | undefined {
	const {size, weights} = kernel;
	if (!Number.isInteger(size) || size % 2 !== 1 || weights.length !== size * size)
		return undefined;
	let p = 0;
	for (let i = 1; i < weights.length; i++)
		if (Math.abs(weights[i]) > Math.abs(weights[p]))
			p = i;
	const big = Math.abs(weights[p]), across = p % size, down = (p - across) / size;
	if (big === 0)
		return {row: new Float32Array(size), col: new Float32Array(size)};
	const row = weights.slice(down * size, down * size + size), col = Array.from({length: size}, (_, j) => weights[j * size + across] / weights[p]);
	for (let j = 0; j < size; j++)
		for (let i = 0; i < size; i++)
			if (Math.abs(weights[j * size + i] - col[j] * row[i]) > big * 1e-6)
				return undefined;
	const scale = row.reduce((a, w) => a + Math.abs(w), 0);
	return {row: Float32Array.from(row, w => w / scale), col: Float32Array.from(col, w => w * scale)};
}

/** How blur.frag takes what it reads: a smoothing kernel (by default) weights colours by their alpha (`plain`, values on their own: a mask),
 *  and sharpens by `sharpen`; any other takes the colours (`grey`: their luminance), adds `bias`, keeps within 0..1 (unless not `clamp`),
 *  and leaves the alpha. Beyond the edges (`edge`) is the edge's own, or nothing (`fill`, that value, for a mask). */
export interface SeparableOptions {
	smooth?:	boolean;
	plain?:		boolean;
	sharpen?:	number;
	grey?:		boolean;
	bias?:		number;
	clamp?:		boolean;
	edge?:		'zero' | 'clamp';
	fill?:		number;
}

function separableUniforms(o: SeparableOptions) {
	const fill = o.fill ?? 0;
	return {u_smooth: o.smooth === false ? 0 : 1, u_plain: o.plain ? 1 : 0, u_grey: o.grey ? 1 : 0, u_bias: o.bias ?? 0, u_clamp: o.clamp === false ? 0 : 1,
		u_zero: o.edge === 'zero' ? 1 : 0, u_fill: [fill, fill, fill, fill]};
}

/** The passes of blur.frag for a kernel of `row` across and `col` down (each an odd number of weights, the middle one at the pixel): the
 *  first along the rows into a float target, the second down the columns; and how far they look around a pixel. */
export function separablePasses(row: Float32Array, col: Float32Array, o: SeparableOptions = {}) {
	const common = separableUniforms(o), across = row.length >> 1, down = col.length >> 1;
	const passes: ShadePass[] = [
		{uniforms: {...common, u_radius: across, u_step: [1, 0], u_first: 1, u_amount: 0}, weights: row, grow: [0, down], float: true},
		{uniforms: {...common, u_radius: down, u_step: [0, 1], u_first: 0, u_amount: o.sharpen ?? 0}, weights: col},
	];
	return {passes, reach: Math.max(across, down)};
}

/** The passes of blur.frag for a gaussian of this sigma (and with a `sharpen` amount, the unsharp mask of that radius), and how far they
 *  look around a pixel. Colours are weighted by their alpha; `plain` is for a one-channel image (a mask), blurred value by value. */
export function blurPasses(plain: boolean, sigma: number, edge: 'zero' | 'clamp' = 'clamp', sharpen = 0) {
	const w = gaussianWeights(sigma);
	return separablePasses(w, w, {plain, edge, sharpen});
}

/** A kernel as a filter: blur.frag's two passes where it is separable, or convolve.frag's one (up to 7 by 7) where it is not, or where
 *  what the first pass keeps could be below 0 and there are no float targets to keep it in. `clamp` as in SeparableOptions. Undefined for a
 *  kernel that can be neither. */
export function kernelFilter(kernel: Kernel, clamp = true): {program: 'blur' | 'convolve', passes: ShadePass[] | Record<string, any>, reach: number} | undefined {
	const split = separate(kernel);
	if (split && (kernel.smooth || canvas3d.gl.getExtension('EXT_color_buffer_float')))
		return {program: 'blur', ...separablePasses(split.row, split.col, {smooth: !!kernel.smooth, grey: kernel.grey, bias: kernel.bias, clamp})};
	if (!(kernel.size <= 7 && kernel.size % 2 === 1) || kernel.weights.length !== kernel.size * kernel.size)
		return undefined;
	const weights = new Float32Array(49);
	weights.set(kernel.weights);
	return {program: 'convolve', reach: kernel.size >> 1,
		passes: {u_size: kernel.size, u_kernel: weights, u_bias: kernel.bias ?? 0, u_grey: kernel.grey ? 1 : 0, u_smooth: kernel.smooth ? 1 : 0, u_clamp: clamp ? 1 : 0}};
}

/** A kernel's weights as blur.frag reads them (u_weights): a one-channel float texture, 256 a row */
export function weightsTexture(canvas3d: Canvas3D, weights: Float32Array) {
	const across = Math.min(weights.length, 256), rows = Math.ceil(weights.length / 256), data = new Float32Array(across * rows);
	data.set(weights);
	return canvas3d.createTexture(across, rows, data, {format: 'r32f', min: 'nearest', mag: 'nearest'});
}

/** The pixels of `area` of an image blurred (see blurPasses), on the GPU */
export function blur(canvas3d: Canvas3D, program: ShaderProgram, image: Pixels, area: float2.extent, sigma: number, edge: 'zero' | 'clamp' = 'clamp', sharpen = 0): Pixels | undefined {
	const {passes, reach} = blurPasses(image.channels === 1, sigma, edge, sharpen);
	return shade(canvas3d, program, image, area, passes, reach);
}

/** How far a mask's feather reaches beyond its pixels: the blurred mask covers a rectangle this much bigger each way. */
export function featherReach(mask: {feather?: number, image: {width: number, height: number}}) {
	return mask.feather && mask.feather > 0 && mask.image.width && mask.image.height ? Math.max(1, Math.ceil(mask.feather * 3)) : 0;
}

/** A mask's pixels (a texture `width` by `height`, its values in the red) blurred on the GPU by a gaussian of this sigma, what lies beyond
 *  them taken to be `outside` (0..1): drawn into a target as much bigger each way as featherReach says, whose red is the blurred mask,
 *  which the caller deletes. Undefined where it cannot be made. */
export function blurMask(canvas3d: Canvas3D, program: ShaderProgram, source: WebGLTexture, width: number, height: number, sigma: number, outside: number): Offscreen | undefined {
	const gl = canvas3d.gl, weights = gaussianWeights(sigma), rad = weights.length >> 1;
	const common = {...separableUniforms({plain: true, edge: 'zero', fill: outside}), u_radius: rad, u_weights: 2, u_amount: 0, u_first: 1};
	const w = width + rad * 2, h = height + rad * 2, limit = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
	if (Math.max(w, h) > limit)
		return undefined;
	const targets: Offscreen[] = [];
	let kernel: WebGLTexture | undefined;
	// (each pass draws all of the bigger rectangle, the first from the mask's own (0, 0) less the reach)
	const pass = (read: WebGLTexture, origin: [number, number], step: [number, number], format: 'rgba16f' | 'rgba8') => {
		const target = canvas3d.createOffscreen(w, h, format);
		targets.push(target);
		target.begin();
		gl.viewport(0, 0, w, h);
		canvas3d.bindTexture2D(read, 0);
		program.draw({...common, u_image: 0, u_original: 0, u_origin: origin, u_originalAt: [0, 0], u_step: step});
		target.end();
		return target;
	};
	try {
		return unblended(canvas3d, () => {
			canvas3d.bindTexture2D(kernel = weightsTexture(canvas3d, weights), 2);
			const rows = pass(source, [-rad, -rad], [1, 0], gl.getExtension('EXT_color_buffer_float') ? 'rgba16f' : 'rgba8');
			const out = pass(rows.texture, [0, 0], [0, 1], 'rgba8');
			targets.pop();
			return out;
		}, [0, 2]);
	} catch {
		return undefined;
	} finally {
		for (const t of targets)
			t.delete();
		if (kernel)
			canvas3d.deleteTexture(kernel);
		program.use({u_fill: [0, 0, 0, 0]});		// (what else blurs with the program takes nothing beyond the edge)
	}
}

//-----------------------------------------------------------------------------
// shader
//-----------------------------------------------------------------------------


/** Where the last of a filter's passes is drawn: `rect` (of the image), into the target that `open` gives, and what `read` makes of it
 *  once drawn (before the target ends). `uniforms` are the last pass's alone (what the earlier ones' do not need). A target which is not
 *  `owned` is the caller's to delete. A `placed` target is the whole image's (its own texture), and `rect` is drawn at its place in it;
 *  otherwise at the target's corner. */
export interface ShadeSink<T> {
	rect:		float2.extent;
	placed?:	boolean;
	open(format: 'rgba8' | 'rgba16f' | 'rgba32f'): Offscreen;	// (the target the pass would be drawn into otherwise)
	read(width: number, height: number): T;
	owned?:		boolean;
	uniforms?:	Record<string, any>;
}

/** The passes of a filter's fragment shader run against the texture of an image (`whole` its rect), the earlier ones over `area` and
 *  what they grow by, the last into the sink. Units: 0 is what the pass reads, 1 the image itself (`u_original`), `extra`'s from 2, and
 *  after them a pass's weights (`u_weights`). Nothing where it cannot be done. */
export function drawPasses<T>(canvas3d: Canvas3D, program: ShaderProgram,
	source: WebGLTexture, whole: float2.extent, area: float2.extent,
	passes: ShadePass[], floats: boolean,
	sink: ShadeSink<T>, extra: WebGLTexture[] = []
): T | undefined {
	const gl = canvas3d.gl;
	// (a pass that wants a float target has bytes where there are none: less exact, but done)
	const halfFloat = !!gl.getExtension('EXT_color_buffer_float');
	const targets: Offscreen[] = [], weights: WebGLTexture[] = [], weightsUnit = extra.length + 2;
	try {
		return unblended(canvas3d, () => {
			let read = source, readAt = float2(0, 0);
			canvas3d.bindTexture2D(source, 1);
			extra.forEach((t, i) => canvas3d.bindTexture2D(t, i + 2));
			for (const [i, pass] of passes.entries()) {
				if (pass.weights) {
					weights.push(weightsTexture(canvas3d, pass.weights));
					canvas3d.bindTexture2D(weights.at(-1)!, weightsUnit);
				}
				const last		= i === passes.length - 1;
				const [gx, gy]	= pass.grow ?? [0, 0];
				const draws		= last ? sink.rect : new float2.extent(area.min.sub(float2(gx, gy)), area.max.add(float2(gx, gy))).intersect(whole);
				const {x: w, y: h} = draws.size();
				const format	= floats ? 'rgba32f' : pass.float && halfFloat ? 'rgba16f' : 'rgba8';
				const target	= last ? sink.open(format) : canvas3d.createOffscreen(w, h, format);
				if (!last || sink.owned)
					targets.push(target);
				target.begin();
				// (where the pass's first pixel is in its target: gl_FragCoord counts from there, so the origins are less by it)
				const at = last && sink.placed ? draws.min : float2(0, 0);
				gl.viewport(at.x, at.y, w, h);
				canvas3d.bindTexture2D(read, 0);
				program.draw({u_image: 0, u_original: 1, u_origin: [draws.min.x - readAt.x - at.x, draws.min.y - readAt.y - at.y], u_originalAt: [draws.min.x - at.x, draws.min.y - at.y], u_bounded: 0, ...(pass.weights ? {u_weights: weightsUnit} : undefined), ...pass.uniforms, ...(last ? sink.uniforms : undefined)});
				if (last) {
					const out = sink.read(w, h);
					target.end();
					return out;
				}
				target.end();
				read	= target.texture;
				readAt	= draws.min;
			}
			return undefined;
		}, [0, 1, ...extra.map((_, i) => i + 2), weightsUnit]);
	} catch {
		return undefined;
	} finally {
		for (const t of targets)
			t.delete();
		for (const t of weights)
			canvas3d.deleteTexture(t);
	}
}

//-----------------------------------------------------------------------------
// shading an image
//-----------------------------------------------------------------------------

/** An area of an image run through a filter's fragment shader, as passes (the last drawing the area itself), in one go: nothing where it
 *  cannot be. An image of floats is kept in floats all the way, and comes back so. An image of one channel (a mask) is sampled as its red,
 *  and a shader writes its result to the red. */
function shadeOnce(canvas3d: Canvas3D, program: ShaderProgram, image: Pixels, area: float2.extent, passes: ShadePass[], other?: Pixels): Pixels | undefined {
	const gl	= canvas3d.gl, {x: aw, y: ah} = area.size();
	const floats = image.data instanceof Float32Array, channels = image.channels ?? 4;
	const texture = (p: Pixels) => {
		const floats = p.data instanceof Float32Array, channels = p.channels ?? 4;
		return canvas3d.createTexture(p.width, p.height, p.data, {min: 'nearest', mag: 'nearest', format: floats ? (channels === 1 ? 'r32f' : 'rgba32f') : (channels === 1 ? 'r8' : 'rgba8')});
	};

	let source: WebGLTexture | undefined, none: WebGLTexture | undefined, second: WebGLTexture | undefined;
	try {
		source = texture(image);
		// (the other at unit 3, as the painter's preview has it, after its selection's coverage, which a pass of its own does not use)
		if (other) {
			none	= canvas3d.createTexture(1, 1, new Uint8ClampedArray(1), {format: 'r8', min: 'nearest', mag: 'nearest'});
			second	= texture(other);
		}
		return drawPasses<Pixels>(canvas3d, program, source, imageRect(image), area, passes, floats, {
			rect:	area,
			owned:	true,
			open:	format => canvas3d.createOffscreen(aw, ah, format),
			read:	(w, h) => {
				const data = newData(floats, w * h * channels);
				readBack(gl, w, h, floats, data, w, channels);
				return {data, width: w, height: h, channels: image.channels};
			},
		}, none && second ? [none, second] : []);
	} catch {
		return undefined;
	} finally {
		for (const t of [source, none, second]) {
			if (t)
				canvas3d.deleteTexture(t);
		}
	}
}

/** shadeOnce in pieces where the image is too big to do at once (more than the GPU is given at once either way), for a shader that looks
 *  `reach` pixels around each one: each piece is given that much around it (as much as the image has), so that the pieces join up as the
 *  whole would. Nothing where there is no GPU to do it (the caller has the CPU's way), or the reach leaves no room for a piece. A single
 *  pass can be given as just its uniforms. `other`, an image over the same pixels (a depth), is cut as the image is, and is at unit 3. */
export function shade(canvas3d: Canvas3D, program: ShaderProgram, image: Pixels, area: float2.extent, passes: ShadePass[] | Record<string, any>, reach = 0, other?: Pixels): Pixels | undefined {
	if (area.empty() || !program)
		return undefined;

	const type	= imageType(image);
	if (type === Float32Array && !canvas3d.gl.getExtension('EXT_color_buffer_float'))
		return undefined;

	const list	= Array.isArray(passes) ? passes : [{uniforms: passes}];
	const limit	= tileLimit(canvas3d), whole = imageRect(image), pad = float2(reach, reach);
	const fits	= image.width <= limit && image.height <= limit;
	let ret: Pixels | undefined;
	const done	= pieces(area, r => fits ? whole : r.grow(pad).intersect(whole), limit, (r, from) => {
		const {x: sw, y: sh} = from.size();
		const piece = (p: Pixels) => resizePixels(p, -from.min.x, -from.min.y, sw, sh);
		const got = shadeOnce(canvas3d, program, piece(image), r.translate(from.min.scale(-1)), list, other && piece(other));
		if (!got)
			return false;
		if (r.min.eq(area.min) && r.max.eq(area.max))
			ret = got;
		else
			writeRect(ret ??= createPixels(type, area.size().x, area.size().y, image.channels), r.translate(area.min.scale(-1)), got.data);
	}, 64);
	return done ? ret : undefined;
}


/** An image carried by `carry` (a matrix, or a warp), into `area` of the place it is carried to */
export async function warpPixels<P extends Pixels>(image: P, carry: Carry, area: float2.extent, outside = 0): Promise<P> {
	return carry instanceof Warp
		? meshWarp(canvas3d, await shader('textwarp'), image, carry, area, outside)
		: warp(canvas3d, await shader('warp'), image, carry, area, outside);
}

// An image with its selected pixels carried (see liftSelection), over what is left (or `under`, which is drawn on: one channel's in place of the
// background)
export async function warpSelected<P extends Pixels>(image: P, s: Shape, carry: Carry, background = 0, under?: P) {
	const lifted = liftSelection(image, s, background), floating = lifted.floating, rest = under ?? lifted.rest;
	const area = carriedBounds(carry, s)?.intersect(imageRect(image)), grey = image.channels === 1, max = sampleMax(image);
	if (area && !area.empty()) {
		const warped = (await warpPixels(floating, carry, area)).data, w = area.size().x, d = rest.data;
		for (let j = 0; j < area.size().y; j++) {
			for (let i = 0; i < w; i++) {
				const p = (area.min.y + j) * image.width + area.min.x + i, k = (j * w + i) * 4, sa = warped[k + 3] / max;
				if (grey) {
					d[p] += (warped[k] - d[p]) * sa;
					continue;
				}
				const o = p * 4, da = d[o + 3] / max, oa = sa + da * (1 - sa);
				if (oa > 0) {
					for (let c = 0; c < 3; c++)
						d[o + c] = (warped[k + c] * sa + d[o + c] * da * (1 - sa)) / oa;
					d[o + 3] = oa * max;
				}
			}
		}
	}
	return rest;
}