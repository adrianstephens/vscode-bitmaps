import { float2 } from '@isopodlabs/maths/vector';

export type PixelStorage = Uint8ClampedArray<ArrayBuffer> | Float32Array<ArrayBuffer>;

// N is the number of values a pixel holds, checked statically: Pixels<4> is a picture (rgba, the default
// when channels is absent, so an ImageData or a bare {data, width, height} fits), Pixels<1> is a mask or a field.
// A mask is told from a picture by channels: 1 or, where that is left off (it is only needed where a mask meets a
// picture at runtime), by a type-only brand that no runtime object has: the constructors give it. Pixels<1 | 4>
// is read by its channels, so it takes only a picture or a mask that says channels: 1.
type PixelBase<T>	= {data: T; width: number; height: number};
type TaggedMask<T>	= PixelBase<T> & {channels: 1};
type Mask<T>		= PixelBase<T> & ({channels: 1} | {channels?: 1; readonly __channels: 1});
type Colour<T>		= PixelBase<T> & ({channels: 4} | {channels?: 4; readonly __channels?: 4});

export type Pixels<N extends number = 1 | 4, T = PixelStorage> =
	0 extends 1 & N ? PixelBase<T> & {channels?: N} :	// any: either kind
	[N] extends [4] ? Colour<T> :
	[N] extends [1] ? Mask<T> :
	Colour<T> | TaggedMask<T>;

// what the constructors give: a mask says channels: 1, so it fits Pixels<1> and Pixels<1 | 4> alike
export type TaggedPixels<N extends number, T = PixelStorage> = N extends 1 ? TaggedMask<T> : Colour<T>;

export type PixelsN<N extends number, T = PixelStorage> = Pixels<N, T>;

// channels left off is read from the data: one value a pixel is a mask (so Pixels<1>(data, width, height) says channels: 1)
export function Pixels<N extends 1 | 4 = 4, T = PixelStorage>(data: T, width: number, height: number, channels?: N): TaggedPixels<N, T>;
export function Pixels(data: PixelStorage, width: number, height: number, channels?: 1 | 4) {
	return {data, width, height, channels: channels ?? (data.length && data.length === width * height ? 1 : undefined)};
}

export function createPixels<N extends 4 = 4, T=PixelStorage>(type: new (n: number) => T, width: number, height: number, channels?: N): TaggedPixels<N, T>;
export function createPixels<N extends 1 | 4, T=PixelStorage>(type: new (n: number) => T, width: number, height: number, channels: N): TaggedPixels<N, T>;
export function createPixels<T extends PixelStorage>(type: new (n: number) => T, width: number, height: number, channels?: 1 | 4): TaggedPixels<1 | 4, T>;
export function createPixels(type: new (n: number) => any, width: number, height: number, channels?: 1 | 4): any {
	return {data: new type(width * height * (channels ?? 4)), width, height, channels}; 
}

export function dupPixels<T extends PixelStorage>(p: Pixels<4, T>): TaggedPixels<4, T>;
export function dupPixels<T extends PixelStorage>(p: Pixels<1, T>): TaggedPixels<1, T>;
export function dupPixels<T extends PixelStorage>(p: Pixels<1 | 4, T>): TaggedPixels<1 | 4, T>;
export function dupPixels(p: Pixels<any>): any {
	return Pixels(p.data.slice(0), p.width, p.height, p.channels);	// (not spread: an ImageData's are getters)
}

// what full is in an image's samples: 255 in bytes, 1 in floats (which may go beyond it, for HDR)
export const sampleMax		= (p: {data: PixelStorage}) => p.data instanceof Float32Array ? 1 : 255;
export const imageType		= <T extends PixelStorage>(p: {data: T}) => p.data.constructor as new (n: number) => T;
export const imageChannels	= (i: Pixels) => i.channels ?? 4;
export const imageStride	= (i: Pixels) => i.width * imageChannels(i);

// the size of an image (or anything with a width and a height), and the rectangle it covers from the origin
export const imageSize = (p: {width: number, height: number}) => float2(p.width, p.height);
export const imageRect = (p: {width: number, height: number}) => float2.extent.fromSize(float2(0, 0), imageSize(p));
export const unionRect = (a: float2.extent | undefined, b: float2.extent | undefined) => !a ? b : !b ? a : a.union(b);

export function getPixel<T extends PixelStorage>(image: Pixels<any, T>, x: number, y: number): T | undefined {
	if (x >= 0 && y >= 0 && x < image.width && y < image.height) {
		const channels	= imageChannels(image);
		const offset	= (y * image.width + x) * channels;
		return image.data.subarray(offset, offset + channels) as T;
	}
}

export function setPixel(image: Pixels<4>, x: number, y: number, colour: number[]) {
	image.data.set(colour, (y * image.width + x) * imageChannels(image));
}

// the pixels of a rectangle, packed
export function readRect<T extends PixelStorage>(image: Pixels<any, T>, r: float2.extent): T {
	const {x, y}	= r.min, {x: w, y: h} = r.size();
	const channels	= imageChannels(image);
	const out		= new (imageType(image))(w * h * channels);
	for (let j = 0; j < h; j++) {
		const s = (y + j) * image.width + x;
		out.set(image.data.subarray(s * channels, (s + w) * channels), j * w * channels);
	}
	return out;
}

export function writeRect<T extends PixelStorage>(image: Pixels<any, T>, r: float2.extent, src: T) {
	const {x, y}	= r.min, {x: w, y: h} = r.size();
	const channels	= imageChannels(image);
	for (let j = 0; j < h; j++)
		image.data.set(src.subarray(j * w * channels, (j + 1) * w * channels), ((y + j) * image.width + x) * channels);
}
export function fillRect<T extends PixelStorage>(image: Pixels<any, T>, r: float2.extent, fill: number) {
	const channels	= imageChannels(image);
	const x = r.min.x, w = r.max.x - x;
	for (let y = r.min.y; y < r.max.y; y++) {
		const s = y * image.width + x;
		image.data.fill(fill, s * channels, (s + w) * channels);
	}
}

// A mask (or field) of `type`, width by height, each pixel what `fn` gives at it
export function pixelsFrom<T extends PixelStorage>(type: new (n: number) => T, width: number, height: number, fn: (x: number, y: number) => number): Pixels<1, T> & {channels: 1} {
	const data = new type(width * height) as PixelStorage;
	for (let y = 0, i = 0; y < height; y++)
		for (let x = 0; x < width; x++)
			data[i++] = fn(x, y);		// (bytes are clamped to 0..255, and rounded)
	return Pixels(data as T, width, height, 1);
}

// Each pixel of a one-channel image inside `rect` (as much of it as is in the image) made what `fn` gives from its value and where it is
export function updateRect<T extends PixelStorage>(image: Pixels<1, T>, rect: float2.extent, fn: (v: number, x: number, y: number) => number) {
	const r = rect.intersect(imageRect(image)), {width} = image, data = image.data;
	for (let y = r.min.y; y < r.max.y; y++)
		for (let x = r.min.x, i = y * width + x; x < r.max.x; x++, i++)
			data[i] = fn(data[i], x, y);
}


export function resizePixels<P extends Pixels<any>>(image: P, left: number, top: number, width: number, height: number): P {
	if (left === 0 && top === 0 && image.width === width && image.height === height)
		return image;

	const channels	= imageChannels(image);
	const data		= new (imageType(image))(width * height * channels);
	const x0		= Math.max(0, left),	x1 = Math.min(width, left + image.width);
	const y0		= Math.max(0, top),		y1 = Math.min(height, top + image.height);
	for (let y = y0; y < y1; y++) {
		const s = ((y - top) * image.width + (x0 - left)) * channels;
		if (x1 > x0)
			data.set(image.data.subarray(s, s + (x1 - x0) * channels), (y * width + x0) * channels);
	}
	return Pixels(data, width, height, image.channels) as P;
}

export function cropPixels<P extends Pixels<any>>(image: P, r: float2.extent): P {
	const {x: width, y: height} = r.size();
	return {...image, data: readRect(image, r), width, height};
}

export function slicePixels<P extends Pixels<any>>(image: P, y: number, h: number): P {
	const scan = image.width * imageChannels(image);
	return {...image, data: image.data.subarray(y * scan, (y + h) * scan), height: h, channels: image.channels};
}
