import { float2 } from '@isopodlabs/maths/vector';

export type PixelStorage = Uint8ClampedArray<ArrayBuffer> | Float32Array<ArrayBuffer>;

// N is the number of values a pixel holds, checked statically: Pixels<4> is a picture (rgba, the default
// when channels is absent, so an ImageData or a bare {data, width, height} fits), Pixels<1> is a mask or a field
export type Pixels<N extends number = 1 | 4, T = PixelStorage> = {
	data:	T;
	width:	number;
	height: number;
} & (N extends 4 ? {channels?: 4} : {channels: N});

export type PixelsN<N extends number, T = PixelStorage> = Pixels<N, T>;

export function Pixels<N extends 4 = 4, T=PixelStorage>(data: T, width: number, height: number, channels?: N): Pixels<N, T>;
export function Pixels<N extends 1 | 4, T=PixelStorage>(data: T, width: number, height: number, channels: N): Pixels<N, T>;
export function Pixels(data: PixelStorage, width: number, height: number, channels?: 1 | 4) {
	return {data, width, height, channels};
}

export function createPixelData<N extends 4 = 4, T=PixelStorage>(type: new (n: number) => T, width: number, height: number, channels?: N): T;
export function createPixelData<N extends 1 | 4, T=PixelStorage>(type: new (n: number) => T, width: number, height: number, channels: N): T;
export function createPixelData(type: new (n: number) => any, width: number, height: number, channels?: 1 | 4) {
	return new type(width * height * (channels ?? 4));
}

export function createPixels<N extends 4 = 4, T=PixelStorage>(type: new (n: number) => T, width: number, height: number, channels?: N): Pixels<N, T>;
export function createPixels<N extends 1 | 4, T=PixelStorage>(type: new (n: number) => T, width: number, height: number, channels: N): Pixels<N, T>;
export function createPixels<T extends PixelStorage>(type: new (n: number) => T, width: number, height: number, channels?: 1 | 4): Pixels<1|4, T>;
export function createPixels(type: new (n: number) => any, width: number, height: number, channels?: 1 | 4) {
	return {data: new type(width * height * (channels ?? 4)), width, height, channels}; 
}

export function dupPixels<T extends PixelStorage>(p: Pixels<4, T>): Pixels<4, T>;
export function dupPixels<T extends PixelStorage>(p: Pixels<1, T>): Pixels<1, T>;
export function dupPixels<T extends PixelStorage>(p: Pixels<1 | 4, T>): Pixels<1 | 4, T>;
export function dupPixels(p: Pixels) {
	return p.channels === 1 ? Pixels(p.data.slice(0), p.width, p.height, 1) : Pixels(p.data.slice(0), p.width, p.height);	// (not spread: an ImageData's are getters)
}

// what full is in an image's samples: 255 in bytes, 1 in floats (which may go beyond it, for HDR)
export const sampleMax = (p: {data: PixelStorage}) => p.data instanceof Float32Array ? 1 : 255;
export const imageType = <T extends PixelStorage>(p: {data: T}) => p.data.constructor as new (n: number) => T;

// the size of an image (or anything with a width and a height), and the rectangle it covers from the origin
export const imageSize = (p: {width: number, height: number}) => float2(p.width, p.height);
export const imageRect = (p: {width: number, height: number}) => float2.extent.fromSize(float2(0, 0), imageSize(p));
export const unionRect = (a: float2.extent | undefined, b: float2.extent | undefined) => !a ? b : !b ? a : a.union(b);

export function getPixel<T extends PixelStorage>(image: Pixels<any, T>, x: number, y: number): T | undefined {
	if (x < 0 || y < 0 || x >= image.width || y >= image.height)
		return;
	const channels	= image.channels ?? 4;
	const offset	= (y * image.width + x) * channels;
	return image.data.subarray(offset, offset + channels) as T;
}

export function setPixel(image: Pixels<4>, x: number, y: number, colour: number[]) {
	const channels	= image.channels ?? 4;
	image.data.set(colour, (y * image.width + x) * channels);
}

// the pixels of a rectangle, packed
export function readRect<T extends PixelStorage>(image: Pixels<any, T>, r: float2.extent): T {
	const {x, y} = r.min, {x: w, y: h} = r.size();
	const channels	= image.channels ?? 4;
	const out		= new (imageType(image))(w * h * channels);
	for (let j = 0; j < h; j++) {
		const s = ((y + j) * image.width + x) * channels;
		out.set(image.data.subarray(s, s + w * channels), j * w * channels);
	}
	return out;
}

export function writeRect<T extends PixelStorage>(image: Pixels<any, T>, r: float2.extent, src: T) {
	const {x, y} = r.min, {x: w, y: h} = r.size();
	const channels	= image.channels ?? 4;
	for (let j = 0; j < h; j++)
		image.data.set(src.subarray(j * w * channels, (j + 1) * w * channels), ((y + j) * image.width + x) * channels);
}


export function resizePixels<N extends 1 | 4, T extends PixelStorage>(image: Pixels<N, T>, left: number, top: number, width: number, height: number): Pixels<N, T> {
	if (left === 0 && top === 0 && image.width === width && image.height === height)
		return image;

	const channels = image.channels ?? 4;
	const data	= new (imageType(image))(width * height * channels);
	const x0 = Math.max(0, left),	x1 = Math.min(width, left + image.width);
	const y0 = Math.max(0, top),	y1 = Math.min(height, top + image.height);
	for (let y = y0; y < y1; y++) {
		const s = ((y - top) * image.width + (x0 - left)) * channels;
		if (x1 > x0)
			data.set(image.data.subarray(s, s + (x1 - x0) * channels), (y * width + x0) * channels);
	}
	return Pixels<N, T>(data, width, height, channels as N);
}

export function cropPixels<P extends Pixels>(image: P, r: float2.extent): P {
	const {x: width, y: height} = r.size();
	return {...image, data: readRect(image, r), width, height};
}


//-----------------------------------------------------------------------------
// shaders
//-----------------------------------------------------------------------------

/** One draw of a filter's fragment shader. A pass reads what the one before drew (the first, the image), and `u_origin` is where its own
 *  (0, 0) is in that; the image itself is always `u_original`, with `u_originalAt` the place in it of the pass's first pixel. */
export interface ShadePass {
	uniforms:	Record<string, any>;
	grow?:		[number, number];	// it draws this many pixels more than the area all round (as many as the image has), for a later pass to look at
	float?:		boolean;			// into a float target, to keep more than a byte a channel (bytes where there is no such thing); (always, for an image of floats)
}

type Uniforms<T extends string = string> = Record<T, (value: any) => void>;

function uniformSetter(gl: WebGL2RenderingContext, type: number, loc: WebGLUniformLocation, count = 1): (value: any) => void {
	switch (type) {
		case gl.FLOAT:       	return count > 1 ? value => gl.uniform1fv(loc, value) : value => gl.uniform1f(loc, value);
		case gl.FLOAT_VEC2:  	return count > 1 ? value => gl.uniform2fv(loc, value) : value => gl.uniform2f(loc, value[0], value[1]);
		case gl.FLOAT_VEC3:  	return count > 1 ? value => gl.uniform3fv(loc, value) : value => gl.uniform3f(loc, value[0], value[1], value[2]);
		case gl.FLOAT_VEC4:  	return count > 1 ? value => gl.uniform4fv(loc, value) : value => gl.uniform4f(loc, value[0], value[1], value[2], value[3]);

		case gl.FLOAT_MAT2:  	return value => gl.uniformMatrix2fv(loc, false, value);
		case gl.FLOAT_MAT3:  	return value => gl.uniformMatrix3fv(loc, false, value);
		case gl.FLOAT_MAT4:  	return value => gl.uniformMatrix4fv(loc, false, value);

    	case gl.FLOAT_MAT2x3:	return value => gl.uniformMatrix2x3fv(loc, false, value);
    	case gl.FLOAT_MAT2x4:	return value => gl.uniformMatrix2x4fv(loc, false, value);
    	case gl.FLOAT_MAT3x2:	return value => gl.uniformMatrix3x2fv(loc, false, value);
    	case gl.FLOAT_MAT3x4:	return value => gl.uniformMatrix3x4fv(loc, false, value);
    	case gl.FLOAT_MAT4x2:	return value => gl.uniformMatrix4x2fv(loc, false, value);
    	case gl.FLOAT_MAT4x3:	return value => gl.uniformMatrix4x3fv(loc, false, value);

		case gl.BOOL_VEC2:
		case gl.INT_VEC2:  		return value => gl.uniform2i(loc, value[0], value[1]);
		case gl.BOOL_VEC3:
		case gl.INT_VEC3:  		return value => gl.uniform3i(loc, value[0], value[1], value[2]);
		case gl.BOOL_VEC4:
		case gl.INT_VEC4:  		return value => gl.uniform4i(loc, value[0], value[1], value[2], value[3]);

		default:
		case gl.BOOL:
		case gl.INT:
		case gl.SAMPLER_2D:
		case gl.SAMPLER_3D:
		case gl.SAMPLER_CUBE:	return value => gl.uniform1i(loc, value);
	}
}

function getAllUniforms(gl: WebGL2RenderingContext, program: WebGLProgram) {
	const uniforms	= {} as Uniforms<string>;
	const count		= gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
	for (let i = 0; i < count; i++) {
		const info = gl.getActiveUniform(program, i);
		if (info) {
			const name		= info.name.replace(/\[0\]$/, ''); // normalize array names
			const location	= gl.getUniformLocation(program, name);
			uniforms[name]	= uniformSetter(gl, info.type, location!, info.size);
		}
	}
	return uniforms;
}

export class ShaderProgram {
	program:	WebGLProgram;
	uniforms:	Uniforms;
	vao:		WebGLVertexArrayObject|null = null;
	vertexCount = 0;

	constructor(public gl: WebGL2RenderingContext, vertSource: string, fragSource: string) {
		this.program = createProgram(gl, vertSource, fragSource);
		this.uniforms = getAllUniforms(gl, this.program);
	}
	setVao(attrib: string, componentCount: number, data: Float32Array) {
		this.vao = createVao(this.gl, this.program, attrib, componentCount, data);
		this.vertexCount = data.length / componentCount;
	}
	// a vertex array of several attributes (see createVertexArray), of which `count` vertices are drawn
	setAttributes(attributes: Record<string, Attribute | undefined>, count: number) {
		this.vao = createVertexArray(this.gl, this.program, attributes);
		this.vertexCount = count;
	}
	use(uniforms?: Record<string, any>) {
		this.gl.useProgram(this.program);
		if (uniforms) {
			for (const name in uniforms)
				this.uniforms[name]?.(uniforms[name]);
		}
		if (this.vao)
			this.gl.bindVertexArray(this.vao);
	}
	// draw the triangles of the vertex data given to setVao (or setAttributes), as many times over as `instances` says
	draw(uniforms?: Record<string, any>, instances?: number) {
		this.use(uniforms);
		if (instances === undefined)
			this.gl.drawArrays(this.gl.TRIANGLES, 0, this.vertexCount);
		else
			this.gl.drawArraysInstanced(this.gl.TRIANGLES, 0, this.vertexCount, instances);
	}
};

// vertex data for a shader program: `size` components per vertex
export interface Geometry {
	size: number;
	data: Float32Array;
}

// two triangles covering the canvas
export const rectGeometry: Geometry = {size: 2, data: new Float32Array([
	-1, -1,		1, -1,		-1, 1,
	-1, 1,		1, -1,		1, 1
])};

// the cube from -1 to 1
export const cubeGeometry: Geometry = {size: 3, data: new Float32Array([
	+1, -1, +1,		+1, -1, -1,		+1, +1, +1,		+1, +1, +1,		+1, -1, -1,		+1, +1, -1,	// +X
	-1, +1, -1,		-1, -1, -1,		-1, +1, +1,		-1, +1, +1,		-1, -1, -1,		-1, -1, +1,	// -X
	+1, +1, -1,		-1, +1, -1,		+1, +1, +1,		+1, +1, +1,		-1, +1, -1,		-1, +1, +1,	// +Y
	-1, -1, +1,		-1, -1, -1,		+1, -1, +1,		+1, -1, +1,		-1, -1, -1,		+1, -1, -1,	// -Y
	-1, +1, +1,		-1, -1, +1,		+1, +1, +1,		+1, +1, +1,		-1, -1, +1,		+1, -1, +1,	// +Z
	+1, -1, -1,		-1, -1, -1,		+1, +1, -1,		+1, +1, -1,		-1, -1, -1,		-1, +1, -1,	// -Z
])};


function createShader(gl: WebGL2RenderingContext, type: number, source: string) {
	const shader = gl.createShader(type);
	if (!shader)
		throw new Error('Failed to create shader');
	gl.shaderSource(shader, source);
	gl.compileShader(shader);
	if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS))
		throw new Error(gl.getShaderInfoLog(shader) || 'Unknown shader error');
	return shader;
}

function createProgram(gl: WebGL2RenderingContext, vertSource: string, fragSource: string) {
	const vertex = createShader(gl, gl.VERTEX_SHADER, vertSource);
	const fragment = createShader(gl, gl.FRAGMENT_SHADER, fragSource);
	const program = gl.createProgram();
	if (!program)
		throw new Error('Failed to create program');
	gl.attachShader(program, vertex);
	gl.attachShader(program, fragment);
	gl.linkProgram(program);
	if (!gl.getProgramParameter(program, gl.LINK_STATUS))
		throw new Error(gl.getProgramInfoLog(program) || 'Unable to link program');
	gl.deleteShader(vertex);
	gl.deleteShader(fragment);
	return program;
}

function createVao(gl: WebGL2RenderingContext, program: WebGLProgram, attrib: string, componentCount: number, data: Float32Array) {
	const vao = gl.createVertexArray();
	if (!vao)
		throw new Error('Unable to create VAO');

	const buffer = gl.createBuffer();
	if (!buffer)
		throw new Error('Unable to create buffer');

	gl.bindVertexArray(vao);
	gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
	gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);

	const location = gl.getAttribLocation(program, attrib);
	if (location < 0)
		throw new Error(`Shader attribute ${attrib} not found`);
	gl.enableVertexAttribArray(location);
	gl.vertexAttribPointer(location, componentCount, gl.FLOAT, false, 0, 0);
	gl.bindVertexArray(null);
	return vao;
}

// One attribute: `size` components a vertex (or, with `divisor`, an instance: the next is taken every `divisor` instances), from its own
// data (bytes normalised to 0..1), or floats from a buffer the caller fills (Canvas3D.updateBuffer), `stride` bytes apart, `offset` in.
export type Attribute = {size: number, divisor?: number} & (
	| {data: Float32Array | Uint8Array}
	| {buffer: WebGLBuffer, stride?: number, offset?: number}
);

// A vertex array of several attributes, by name. One the program does not use is left out; one it uses that is not
// given reads the constant the caller sets with vertexAttrib*, 0 by default.
export function createVertexArray(gl: WebGL2RenderingContext, program: WebGLProgram, attributes: Record<string, Attribute | undefined>) {
	const vao = gl.createVertexArray();
	if (!vao)
		throw new Error('Unable to create VAO');
	gl.bindVertexArray(vao);
	for (const [name, attribute] of Object.entries(attributes)) {
		const location = gl.getAttribLocation(program, name);
		if (location < 0 || !attribute)
			continue;
		gl.enableVertexAttribArray(location);
		if ('buffer' in attribute) {
			gl.bindBuffer(gl.ARRAY_BUFFER, attribute.buffer);
			gl.vertexAttribPointer(location, attribute.size, gl.FLOAT, false, attribute.stride ?? 0, attribute.offset ?? 0);
		} else {
			gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
			gl.bufferData(gl.ARRAY_BUFFER, attribute.data, gl.STATIC_DRAW);
			const bytes = attribute.data instanceof Uint8Array;
			gl.vertexAttribPointer(location, attribute.size, bytes ? gl.UNSIGNED_BYTE : gl.FLOAT, bytes, 0, 0);
		}
		if (attribute.divisor)
			gl.vertexAttribDivisor(location, attribute.divisor);
	}
	gl.bindVertexArray(null);
	return vao;
}

//-----------------------------------------------------------------------------
// textures
//-----------------------------------------------------------------------------

type Filter			= 'nearest' | 'linear';
type MinFilter		= Filter | 'mipmap';	// (mipmap: linear between the two nearest levels, each linear: for a texture updateTextureFrom gives levels)
type TextureFormat	= 'rgba8' | 'r8' | 'r8ui' | 'r16f' | 'r32f' | 'rgba16f' | 'rgba32f';

export interface TextureOptions {
	format?:	TextureFormat;
	min?:		MinFilter;	// minification filter (default linear)
	mag?:		Filter;	// magnification filter (default nearest)
	type?:		'cube' | 'volume';
	depth?:		number;	
}

function textureFormat(gl: WebGL2RenderingContext, format: TextureFormat) {
	return format === 'r16f'
		? {internal: gl.R16F, format: gl.RED, type: gl.HALF_FLOAT}
		: format === 'r32f'
		? {internal: gl.R32F, format: gl.RED, type: gl.FLOAT}
		: format === 'rgba16f'
		? {internal: gl.RGBA16F, format: gl.RGBA, type: gl.HALF_FLOAT}
		: format === 'rgba32f'
		? {internal: gl.RGBA32F, format: gl.RGBA, type: gl.FLOAT}
		: format === 'r8'
		? {internal: gl.R8, format: gl.RED, type: gl.UNSIGNED_BYTE}
		: format === 'r8ui'
		? {internal: gl.R8UI, format: gl.RED_INTEGER, type: gl.UNSIGNED_BYTE}
		: {internal: gl.RGBA, format: gl.RGBA, type: gl.UNSIGNED_BYTE};
}

// What pixels go up as when a texture is not told: bytes as they are, floats as floats (or half floats, where the GPU cannot
// filter floats: it can those, and they go up from floats), one channel or four
function formatOf(gl: WebGL2RenderingContext, data: ArrayLike<number>, channels: number): TextureFormat {
	const floats = data instanceof Float32Array, full = floats && !!gl.getExtension('OES_texture_float_linear');
	return channels === 1
		? (floats ? (full ? 'r32f' : 'r16f') : 'r8')
		: (floats ? (full ? 'rgba32f' : 'rgba16f') : 'rgba8');
}
const uploadType = (gl: WebGL2RenderingContext, data: ArrayLike<number>) => data instanceof Float32Array ? gl.FLOAT : gl.UNSIGNED_BYTE;

// a new texture, bound to target, with the filtering set up
function newTexture(gl: WebGL2RenderingContext, target: number, options: TextureOptions = {}) {
	const filter = (f: MinFilter) => f === 'nearest' ? gl.NEAREST : f === 'mipmap' ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR;
	const texture = gl.createTexture();
	gl.activeTexture(gl.TEXTURE0);
	gl.bindTexture(target, texture);
	gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
	gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, filter(options.min ?? 'linear'));
	gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, filter(options.mag ?? 'nearest'));
	gl.texParameteri(target, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
	gl.texParameteri(target, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
	if (target === gl.TEXTURE_CUBE_MAP || target === gl.TEXTURE_3D)
		gl.texParameteri(target, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
	return texture;
}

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

//-----------------------------------------------------------------------------
// Canvas3D
//-----------------------------------------------------------------------------

export function rectRelative(rect: DOMRect, x: number, y: number): float2 {
	const pixelRatio  = window.devicePixelRatio || 1;
	return float2((x - rect.left) * pixelRatio, (y - rect.top) * pixelRatio);
}
export function rectNormal(rect: DOMRect, x: number, y: number): float2 {
	return float2((x - rect.left) / rect.width, (y - rect.top) / rect.height);
}

export interface Canvas3DOptions {
	depth?: boolean;						// depth testing (default true)
	context?: WebGLContextAttributes;		// more of what the context is made with (no depth buffer, no antialiasing)
	onError?: (message: string) => void;	// called if there's no WebGL 2, before throwing
}

export interface Offscreen {
	texture:		WebGLTexture;
	framebuffer:	WebGLFramebuffer;
	begin(layer?: number): void;						// layer: the slice of a 3D texture the passes draw into
	end(): void;
	readPixels(rect?: float2.extent, layer?: number): PixelStorage;	// the colour attachment, in the format the offscreen was made with
	readPixelsTo(out: PixelStorage, rect?: float2.extent, layer?: number): void;	// the colour attachment, in the format the offscreen was made with
	delete(keepTexture?: boolean): void;				// keepTexture: the texture is the caller's now (it is the display texture)
}

// a framebuffer with a texture attached to it, drawing into which replaces the texture; shared by the 2D and 3D kinds.
// attach re-points the colour attachment at one slice of a 3D texture, which is how a reduction writes each slice of a
// volume: only one slice can be attached at a time, so the passes for a slice draw it while it is.
function makeOffscreen(gl: WebGL2RenderingContext, texture: WebGLTexture, framebuffer: WebGLFramebuffer, width: number, height: number, f: {format: number, type: number}, name: string, attach?: (layer: number) => void): Offscreen {
	if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
		gl.deleteFramebuffer(framebuffer);
		gl.deleteTexture(texture);
		gl.bindFramebuffer(gl.FRAMEBUFFER, null);
		throw new Error(`Unable to make a ${name} framebuffer`);
	}
	gl.bindFramebuffer(gl.FRAMEBUFFER, null);

	// (half floats are not read as such: WebGL has them come back as floats)
	const readType = f.type === gl.HALF_FLOAT ? gl.FLOAT : f.type;

	function readPixels(out: Float32Array | Uint8ClampedArray, x: number, y: number, w: number, h: number, layer: number) {
		gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
		attach?.(layer);
		gl.readPixels(x, y, w, h, f.format, readType, out);
		gl.bindFramebuffer(gl.FRAMEBUFFER, null);
	};

	return {
		texture,
		framebuffer,
		begin(layer = 0) {
			gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
			attach?.(layer);
			gl.viewport(0, 0, width, height);
		},
		end() {
			gl.bindFramebuffer(gl.FRAMEBUFFER, null);
		},
		readPixelsTo(out, rect, layer = 0) {
			const {x, y}	= rect?.min ?? {x: 0, y: 0}, {x: w, y: h} = rect?.size() ?? {x: width, y: height};
			readPixels(out, x, y, w, h, layer);
		},
		readPixels(rect, layer = 0) {
			const {x, y}	= rect?.min ?? {x: 0, y: 0}, {x: w, y: h} = rect?.size() ?? {x: width, y: height};
			const out 		= new (readType === gl.FLOAT ? Float32Array : Uint8ClampedArray)(w * h * 4);
			readPixels(out, x, y, w, h, layer);
			return out;
		},
		delete(keepTexture = false) {
			gl.deleteFramebuffer(framebuffer);
			if (!keepTexture)
				gl.deleteTexture(texture);
		},
	};
}

export class Canvas3D {
	gl;
	constructor(public canvas: HTMLCanvasElement, options: Canvas3DOptions = {}) {
		const gl = canvas.getContext('webgl2', options.context);
		if (!gl) {
			const message = 'WebGL 2 not supported';
			options.onError?.(message);
			throw new Error(message);
		}
		this.gl = gl;
		if (options.depth ?? true) {
			gl.enable(gl.DEPTH_TEST);
			gl.depthFunc(gl.LEQUAL);
		}
		gl.enable(gl.BLEND);
		gl.blendEquation(gl.FUNC_ADD);
		gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
		//	gl.enable(gl.CULL_FACE);
		this.resize();
	}
	// the drawing buffer as big as the canvas is on the screen, in device pixels (only made again if that has changed)
	resize() {
		const pixelRatio = window.devicePixelRatio || 1
		const rect = this.canvas.getBoundingClientRect();
		const size = float2(Math.max(1, Math.floor(rect.width * pixelRatio)), Math.max(1, Math.floor(rect.height * pixelRatio)));
		if (this.canvas.width !== size.x || this.canvas.height !== size.y) {
			this.canvas.width	= size.x;
			this.canvas.height	= size.y;
		}
		return size;
	}
	// the context given back (the canvas is no use after)
	dispose() {
		this.gl.getExtension('WEBGL_lose_context')?.loseContext();
	}
	toCanvas(x: number, y: number) {
		return rectRelative(this.canvas.getBoundingClientRect(), x, y);
	}
	bindTexture(target: number, texture: WebGLTexture | null, unit = 0) {
		this.gl.activeTexture(this.gl.TEXTURE0 + unit);
		this.gl.bindTexture(target, texture);
	}
	bindTexture2D(texture: WebGLTexture | null, unit = 0) 		{ this.bindTexture(this.gl.TEXTURE_2D, texture, unit); }
	bindTexture2DArray(texture: WebGLTexture | null, unit = 0)	{ this.bindTexture(this.gl.TEXTURE_2D_ARRAY, texture, unit); }
	bindTextureCube(texture: WebGLTexture | null, unit = 0)		{ this.bindTexture(this.gl.TEXTURE_CUBE_MAP, texture, unit); }
	bindTexture3D(texture: WebGLTexture | null, unit = 0)		{ this.bindTexture(this.gl.TEXTURE_3D, texture, unit); }

	// shaders as fetched from the extension ({vert, frag}), drawing the given geometry
	createProgram(shaders: {vert: string, frag: string}, geometry: Geometry, attrib = 'a_position') {
		const program = new ShaderProgram(this.gl, shaders.vert, shaders.frag);
		program.setVao(attrib, geometry.size, geometry.data);
		return program;
	}
	createShader(type: number, source: string) {
		return createShader(this.gl, type, source);
	}
	createVao(program: WebGLProgram, attrib: string, componentCount: number, data: Float32Array) {
		return createVao(this.gl, program, attrib, componentCount, data);
	}
	createTexture(width: number, height: number, data: Uint8Array<ArrayBuffer> | Uint8ClampedArray<ArrayBuffer> | Float32Array<ArrayBuffer> | null, options?: TextureOptions) {
		const gl		= this.gl;
		// (unless it is told, a texture is what its pixels are: as many channels as there are for each, bytes or floats; a cube's are rgba)
		const channels	= data && options?.type !== 'cube' ? data.length / (width * height * (options?.depth ?? 1)) : 4;
		const fmt		= textureFormat(gl, options?.format ?? (data ? formatOf(gl, data, channels) : 'rgba8'));
		// (a half float texture can be given floats: they are converted as they go up)
		const type		= fmt.type === gl.HALF_FLOAT && data instanceof Float32Array ? gl.FLOAT : fmt.type;
		if (options?.type === 'cube') {
			const texture = newTexture(gl, gl.TEXTURE_CUBE_MAP, options);
			const faces = [
				gl.TEXTURE_CUBE_MAP_POSITIVE_X,
				gl.TEXTURE_CUBE_MAP_NEGATIVE_X,
				gl.TEXTURE_CUBE_MAP_POSITIVE_Y,
				gl.TEXTURE_CUBE_MAP_NEGATIVE_Y,
				gl.TEXTURE_CUBE_MAP_POSITIVE_Z,
				gl.TEXTURE_CUBE_MAP_NEGATIVE_Z,
			];
			for (let i = 0; i < faces.length; i++)
				gl.texImage2D(faces[i], 0, fmt.internal, width, height, 0, fmt.format, gl.UNSIGNED_BYTE, data ? data.subarray(i * width * 4 * height, (i + 1) * width * 4 * height) : null);

			gl.bindTexture(gl.TEXTURE_CUBE_MAP, null);
			return texture;
		} else if (options?.depth){
			const target	= options?.type === 'volume' ? gl.TEXTURE_3D : gl.TEXTURE_2D_ARRAY;
			const texture	= newTexture(gl, target, options);
			gl.texImage3D(target, 0, fmt.internal, width, height, options.depth, 0, fmt.format, type, data);
			gl.bindTexture(target, null);
			return texture;
		} else {
			const texture	= newTexture(gl, gl.TEXTURE_2D, options);
			gl.texImage2D(gl.TEXTURE_2D, 0, fmt.internal, width, height, 0, fmt.format, type, data);
			gl.bindTexture(gl.TEXTURE_2D, null);
			return texture;
		}
	}
	createTextureFromImage(image: Pixels, options?: TextureOptions) {
		return this.createTexture(image.width, image.height, image.data, options);
	}
	// bring a texture up to date with the pixels of a rectangle of the image it was made from (all of it, without a rect)
	// (four channels a pixel, or one; bytes or floats)
	updateTexture(texture: WebGLTexture, image: Pixels, rect?: float2.extent) {
		const gl = this.gl, n = image.channels ?? 4;
		const {x, y} = rect?.min ?? float2(0, 0), {x: w, y: h} = rect?.size() ?? float2(image.width, image.height);
		gl.bindTexture(gl.TEXTURE_2D, texture);
		gl.pixelStorei(gl.UNPACK_ROW_LENGTH, image.width);
		gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, w, h, n === 1 ? gl.RED : gl.RGBA, uploadType(gl, image.data), image.data, (y * image.width + x) * n);
		gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
		gl.bindTexture(gl.TEXTURE_2D, null);
	}
	// one face of a cube texture, or a part of it
	updateCubeFace(texture: WebGLTexture, face: number, image: Pixels<4>, rect?: float2.extent) {
		const gl = this.gl;
		const {x, y} = rect?.min ?? float2(0, 0), {x: w, y: h} = rect?.size() ?? float2(image.width, image.height);
		gl.bindTexture(gl.TEXTURE_CUBE_MAP, texture);
		gl.pixelStorei(gl.UNPACK_ROW_LENGTH, image.width);
		gl.texSubImage2D(gl.TEXTURE_CUBE_MAP_POSITIVE_X + face, 0, x, y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, image.data, (y * image.width + x) * 4);
		gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
		gl.bindTexture(gl.TEXTURE_CUBE_MAP, null);
	}
	// one slice of an array texture, or of a volume, or a part of it
	updateTextureLayer(texture: WebGLTexture, layer: number, image: Pixels, rect?: float2.extent, volume = false) {
		const gl = this.gl, target = volume ? gl.TEXTURE_3D : gl.TEXTURE_2D_ARRAY, n = image.channels ?? 4;
		const {x, y} = rect?.min ?? float2(0, 0), {x: w, y: h} = rect?.size() ?? float2(image.width, image.height);
		gl.bindTexture(target, texture);
		gl.pixelStorei(gl.UNPACK_ROW_LENGTH, image.width);
		gl.texSubImage3D(target, 0, x, y, layer, w, h, 1, n === 1 ? gl.RED : gl.RGBA, uploadType(gl, image.data), image.data, (y * image.width + x) * n);
		gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
		gl.bindTexture(target, null);
	}
	// a texture made what an image, a video or another canvas shows now, at its size, with its mipmap levels made too if `mipmaps`
	updateTextureFrom(texture: WebGLTexture, source: TexImageSource, mipmaps = false) {
		const gl = this.gl;
		gl.bindTexture(gl.TEXTURE_2D, texture);
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
		if (mipmaps)
			gl.generateMipmap(gl.TEXTURE_2D);
		gl.bindTexture(gl.TEXTURE_2D, null);
	}
	deleteTexture(texture: WebGLTexture) { this.gl.deleteTexture(texture); }

	// a buffer of vertex or instance data (see Attribute), with this in it if given
	createBuffer(data?: Float32Array) {
		const buffer = this.gl.createBuffer();
		if (data)
			this.updateBuffer(buffer, data);
		return buffer;
	}
	// what a buffer holds made this (as it is to be for a draw or a few: it is expected to change)
	updateBuffer(buffer: WebGLBuffer, data: Float32Array) {
		const gl = this.gl;
		gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
		gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
		gl.bindBuffer(gl.ARRAY_BUFFER, null);
	}

	initViewport() {
		this.gl.viewport(0, 0, this.canvas.width, this.canvas.height);
	}

	// depth: a depth buffer too, for passes that draw geometry rather than one full-screen shader
	createOffscreen(width: number, height: number, format: TextureFormat = 'rgba8', depth = false): Offscreen {
		const gl = this.gl;
		// The texture holds the colour the shader draws; it needs its filtering set or the framebuffer is incomplete
		const texture = newTexture(gl, gl.TEXTURE_2D, {min: 'nearest', mag: 'nearest', format});
		const f = textureFormat(gl, format);
		gl.texImage2D(gl.TEXTURE_2D, 0, f.internal, width, height, 0, f.format, f.type, null);

		const framebuffer = gl.createFramebuffer();
		gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
		gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
		// left bound, a sampler that reads unit 0 while drawing into it would be a feedback loop, and the draw refused
		gl.bindTexture(gl.TEXTURE_2D, null);
		if (depth) {
			const buffer = gl.createRenderbuffer();
			gl.bindRenderbuffer(gl.RENDERBUFFER, buffer);
			gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, width, height);
			gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, buffer);
		}
		return makeOffscreen(gl, texture, framebuffer, width, height, f, format);
	}

	// An offscreen that draws into a texture already made (an rgba8 one, as a picture's is), or into one layer of an array texture; it is
	// deleted with delete(true), which leaves the texture. Undefined if the texture cannot be drawn into.
	// (`format` is the texture's, as the image it was made from has it: see imageFormat)
	offscreenOn(texture: WebGLTexture, width: number, height: number, layer?: number, format: TextureFormat = 'rgba8'): Offscreen | undefined {
		const gl = this.gl, framebuffer = gl.createFramebuffer();
		gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
		if (layer === undefined)
			gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
		else
			gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, texture, 0, layer);
		// (checked here, as makeOffscreen would delete the texture, which is not its to delete)
		if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
			gl.bindFramebuffer(gl.FRAMEBUFFER, null);
			gl.deleteFramebuffer(framebuffer);
			return undefined;
		}
		return makeOffscreen(gl, texture, framebuffer, width, height, textureFormat(gl, format), 'texture');
	}

	// the format a texture made from an image has (bytes or floats, of one channel or four)
	imageFormat(image: Pixels): TextureFormat {
		return formatOf(this.gl, image.data, image.channels ?? 4);
	}

	// An offscreen whose texture is the 3D kind the tensor shaders sample, so a reduction can draw straight into the picture:
	// a reduction of a stack of slices attaches each slice of the volume in turn and draws it (begin's layer).
	createOffscreen3D([width, height, depth]: [number, number, number], format: TextureFormat = 'rgba8', filter: Filter = 'nearest'): Offscreen {
		const gl = this.gl;
		const texture = newTexture(gl, gl.TEXTURE_3D, {min: filter, mag: filter, format});
		const f = textureFormat(gl, format);
		gl.texImage3D(gl.TEXTURE_3D, 0, f.internal, width, height, depth, 0, f.format, f.type, null);

		const framebuffer = gl.createFramebuffer();
		const attach = (layer: number) => gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, texture, 0, layer);
		gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
		attach(0);
		return makeOffscreen(gl, texture, framebuffer, width, height, f, `${format} 3D`, attach);
	}

	clearColour(r: number, g: number, b: number, a: number) {
		this.gl.clearColor(r, g, b, a);
		this.gl.clear(this.gl.COLOR_BUFFER_BIT);
	}
	clear(colour = true, depth = true) {
		this.gl.clear((depth ? this.gl.DEPTH_BUFFER_BIT : 0) | (colour ? this.gl.COLOR_BUFFER_BIT : 0));
	}
	/** The biggest piece of an image to give the GPU at once: what it can take, and no more than will not strain its memory */
	limits() {
		const gl = this.gl;
		return Math.min(4096, gl.getParameter(gl.MAX_TEXTURE_SIZE) as number, ...(gl.getParameter(gl.MAX_VIEWPORT_DIMS) as Int32Array));
	}

}
