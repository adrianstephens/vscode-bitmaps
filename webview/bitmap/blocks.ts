// Pictures as their files hold them made pixels on the GPU, so that they cross between the extension and the page so: textures of 4 x 4
// blocks of the block-compressed formats (BC1-BC7, as a DDS keeps them), and pixels made them (bcdecode.frag and bcencode.frag; mipmap.frag
// makes each level from the one before); and planes of Y, Cb and Cr made RGB (planar.frag: JPEG, lossy WebP, HEIC).

import type { dds } from '@isopodlabs/binary_bitmaps';
import type { ShaderProgram } from '../common/opengl.js';
import { Pixels } from '../common/pixels.js';
import type { RawImage, PlanesImage } from './bitmap.js';
import { canvas3d, shader, unblended, createTextureFromImage } from './raster.js';

// what a format's blocks hold: BC1-BC7 (`kind`), in blocks of 8 or 16 bytes; whether signed, premultiplied (DXT2, DXT4) or sRGB
function about(format: dds.BlockFormat) {
	const kind = +format[2];
	return {kind, bytes: kind === 1 || kind === 4 ? 8 : 16, signed: /SNORM|SF16/.test(format), premul: format.endsWith('PREMUL'), srgb: format.endsWith('SRGB')};
}
const blocksOf = (size: number) => (size + 3) >> 2;

/** What `program` draws from `sources` (on texture units 0, 1...) over `width` x `height`, a tile at a time (u_origin the tile's corner),
 *  into targets of `format`, read back into `out`: the first `channels` of each texel */
function render(program: ShaderProgram, sources: WebGLTexture[], width: number, height: number, format: 'rgba8' | 'rgba32f' | 'rgba32ui', uniforms: Record<string, unknown>, out: Uint8ClampedArray | Float32Array | Uint32Array, channels: number) {
	const gl = canvas3d.gl, limit = canvas3d.limits();
	const [readFormat, readType] = format === 'rgba32ui' ? [gl.RGBA_INTEGER, gl.UNSIGNED_INT] : [gl.RGBA, format === 'rgba32f' ? gl.FLOAT : gl.UNSIGNED_BYTE];
	if (format === 'rgba32f')
		gl.getExtension('EXT_color_buffer_float');
	unblended(canvas3d, () => {
		const tw = Math.min(width, limit), th = Math.min(height, limit);
		const target = canvas3d.createOffscreen(tw, th, format);
		let texels: typeof out | undefined;
		sources.forEach((t, unit) => canvas3d.bindTexture2D(t, unit));
		target.begin();
		for (let y = 0; y < height; y += limit) {
			for (let x = 0; x < width; x += limit) {
				const w = Math.min(limit, width - x), h = Math.min(limit, height - y);
				gl.viewport(0, 0, w, h);
				program.draw({...uniforms, u_origin: [x, y]});
				// (rows whole, of four channels, go straight in)
				if (channels === 4 && w === width) {
					gl.readPixels(0, 0, w, h, readFormat, readType, out.subarray(y * width * 4, (y + h) * width * 4));
				} else {
					texels ??= format === 'rgba32ui' ? new Uint32Array(tw * th * 4) : format === 'rgba32f' ? new Float32Array(tw * th * 4) : new Uint8ClampedArray(tw * th * 4);
					gl.readPixels(0, 0, w, h, readFormat, readType, texels);
					for (let j = 0; j < h; j++) {
						for (let i = 0; i < w; i++) {
							for (let c = 0; c < channels; c++)
								out[((y + j) * width + x + i) * channels + c] = texels[(j * w + i) * 4 + c];
						}
					}
				}
			}
		}
		target.end();
		target.delete();
	}, sources.map((_, unit) => unit));
}

/** A texture of blocks (its first level) as a picture, its faces, slices or layers one above another: of bytes, or for BC6H floats of
 *  linear light; BC4's of one channel, grey */
export async function fromBlocks(texture: dds.BlockTexture): Promise<RawImage> {
	const {format, type, width, height, depth} = texture, {kind, bytes, signed, premul} = about(format);
	const program	= await shader('bcdecode'), floats = kind === 6, channels = kind === 4 ? 1 : 4;
	const size		= width * height * channels, data = floats ? new Float32Array(size * depth) : new Uint8ClampedArray(size * depth);
	const layer		= blocksOf(width) * blocksOf(height) * bytes, level = texture.mips[0];
	for (let i = 0; i < depth; i++) {
		const blocks = canvas3d.createTexture(blocksOf(width), blocksOf(height), new Uint32Array(level.buffer, level.byteOffset + i * layer, layer / 4), {format: bytes === 8 ? 'rg32ui' : 'rgba32ui', min: 'nearest'});
		render(program, [blocks], width, height, floats ? 'rgba32f' : 'rgba8', {u_blocks: 0, u_kind: kind, u_signed: signed, u_premul: premul}, data.subarray(i * size, (i + 1) * size), channels);
		canvas3d.deleteTexture(blocks);
	}
	return {
		...channels === 1 ? {data, width, height: height * depth, channels: 1} as const : {data, width, height: height * depth},
		type, depth, ...floats ? {values: {linear: true}} : {},
	};
}

/** A picture's planes made RGBA as binary_bitmaps' readers make it: of bytes, or of floats (0..1) where they are deeper, scaled from
 *  their depth as the package scales them to 16 bits */
export async function fromPlanar({width, height, planes, colour}: PlanesImage): Promise<RawImage> {
	const program	= await shader('planar'), n = width * height;
	const heif		= colour.kind === 'heif' ? colour : undefined;
	const top		= heif ? (1 << heif.bitDepth) - 1 : 255, alphaTop = heif ? (1 << heif.alphaDepth) - 1 : 255, alpha = planes.length > 3;
	const textures	= planes.map(p => canvas3d.createTexture(p.width, p.height, p.samples, {format: p.samples instanceof Uint16Array ? 'r16ui' : 'r8ui', min: 'nearest'}));
	const uniforms	= {
		u_y: 0, u_cb: 1, u_cr: 2, u_a: 3, u_alpha: alpha, u_size: [width, height], u_kind: {jpeg: 1, vp8: 2, heif: 3}[colour.kind],
		...heif ? {u_matrix: heif.matrix, u_fullRange: heif.fullRange, u_bitDepth: heif.bitDepth, u_alphaDepth: heif.alphaDepth, u_shift: heif.shift,
			u_floats: heif.floats, u_fixed: !!heif.fixed, u_fixedK: heif.fixed ?? [0, 0, 0, 0], u_scales: [1.1689, 1.1429],
			u_scaled: planes[0].samples instanceof Uint16Array, u_alphaScaled: alpha && planes[3].samples instanceof Uint16Array} : {},
	};
	try {
		if (top === 255 && alphaTop === 255) {
			const data = new Uint8ClampedArray(n * 4);
			render(program, textures, width, height, 'rgba8', {...uniforms, u_bytes: true}, data, 4);
			return {data, width, height};
		}
		// (deeper: the integers, scaled as heif.ts scales them, then to 0..1 as the package's toArray does)
		const ints = new Float32Array(n * 4), deep = top > 255, data = deep ? new Float32Array(n * 4) : new Uint8ClampedArray(n * 4);
		render(program, textures, width, height, 'rgba32f', {...uniforms, u_bytes: false}, ints, 4);
		const scale = deep ? 65535 / top : 1, alphaScale = (deep ? 65535 : 255) / alphaTop, to = deep ? 65535 : 1;
		for (let i = 0; i < ints.length; i++)
			data[i] = Math.round(ints[i] * ((i & 3) === 3 && alpha ? alphaScale : scale)) / to;
		return {data, width, height};
	} finally {
		textures.forEach(t => canvas3d.deleteTexture(t));
	}
}

// a level of each layer (or of a volume's slices, each made from two) from the one before: floats, in linear light where `srgb`
function nextLevel(program: ShaderProgram, layers: Pixels[], volume: boolean, srgb: boolean): Pixels[] {
	const {width, height} = layers[0], w = Math.max(1, width >> 1), h = Math.max(1, height >> 1);
	return Array.from({length: volume ? Math.max(1, layers.length >> 1) : layers.length}, (_, i) => {
		const from	= volume ? [layers[2 * i], layers[Math.min(2 * i + 1, layers.length - 1)]] : [layers[i]];
		const made	= from.map(l => createTextureFromImage(l, {min: 'nearest'}));
		const data	= new Float32Array(w * h * 4);
		render(program, [made[0], made.at(-1)!], w, h, 'rgba32f', {u_image: 0, u_next: 1, u_grey: from[0].channels === 1, u_srgb: srgb}, data, 4);
		made.forEach(t => canvas3d.deleteTexture(t));
		return Pixels(data, w, h);
	});
}

/** A picture (as raw() gives it: faces, slices or layers one above another) made blocks of `format` on the GPU, with `levels` levels
 *  (no more than go down to 1 x 1; 0 for all of them), each from the one before (in linear light, for an sRGB format) */
export async function toBlocks(raw: RawImage, format: dds.BlockFormat, levels: number): Promise<dds.BlockTexture> {
	const {kind, bytes, signed, premul, srgb} = about(format), type = raw.type ?? '2d', depth = raw.depth ?? 1, data = raw.data;
	if (!(data instanceof Uint8ClampedArray || data instanceof Uint8Array || data instanceof Float32Array))
		throw new Error('Measured values cannot be written as blocks.');

	const [encode, mipmap]	= await Promise.all([shader('bcencode'), shader('mipmap')]);
	const width		= raw.width, height = raw.height / depth, channels = raw.channels ?? 4, size = width * height * channels;
	const all		= 1 + Math.floor(Math.log2(Math.max(width, height, type === '3d' ? depth : 1)));
	const pixels	= data instanceof Uint8Array ? new Uint8ClampedArray(data.buffer, data.byteOffset, data.length) : data;
	const uniforms	= {u_image: 0, u_kind: kind, u_signed: signed, u_premul: premul, u_linear: !!raw.values?.linear};

	let layers	= Array.from({length: depth}, (_, i) => Pixels(pixels.subarray(i * size, (i + 1) * size), width, height, channels));
	const mips: Uint8Array<ArrayBuffer>[] = [];
	for (let level = 0; level < Math.min(levels || all, all); level++) {
		if (level > 0)
			layers = nextLevel(mipmap, layers, type === '3d', srgb);
		const words = layers.map(l => {
			const texture = createTextureFromImage(l, {min: 'nearest'}), out = new Uint32Array(blocksOf(l.width) * blocksOf(l.height) * bytes / 4);
			render(encode, [texture], blocksOf(l.width), blocksOf(l.height), 'rgba32ui', {...uniforms, u_grey: l.channels === 1}, out, bytes / 4);
			canvas3d.deleteTexture(texture);
			return new Uint8Array(out.buffer);
		});
		const joined = new Uint8Array(words.reduce((n, w) => n + w.length, 0));
		words.reduce((at, w) => (joined.set(w, at), at + w.length), 0);
		mips.push(joined);
	}
	return {type, width, height, depth, format, mips};
}
