import { handleResult, sendResult, RpcMessage, createElement, $ } from '@isopodlabs/vscode_utils/webview/shared.js';
import { float2, float3, float3x3, float4, float4x4, normalise, lerp, orthonormalise, matmulExt } from '@isopodlabs/maths/vector';
import { unitQuaternion } from '@isopodlabs/maths/quaternion';
import type { psd, dds, YCbCrColour } from '@isopodlabs/binary_bitmaps';
import type { curveVertex } from '@isopodlabs/planar';

import { ShaderProgram, cubeGeometry } from '../common/opengl.js';
import { getPixel, Pixels, createPixels, imageRect, imageSize, resizePixels, dupPixels, sampleMax, imageType, PixelStorage, slicePixels, imageChannels } from '../common/pixels.js';
import type { DepthPixels } from './view3d.js';
import { RGBA, asRGBA, greyRGBA, clamp, luma, loadRGBA, linearise, srgbEncode } from '../common/colour.js';
import { Selection } from './bitmapSelection.js';
import { type TransformSession, Transformer } from './transform.js';
import { View3D, type View3DHost, type Placement } from './view3d.js';
import { type CascadeOptions, CascadeItem, CascadeDrag, toggleItem, sliderItem, choiceItem, opItem, svgFace, valueFace, swatchFace, reversedDrag, icons as cascadeIcons } from '../common/cascade.js';
import { canvas3d, shader, warpPixels, warpSelected, liftSelection, drawQuad, thumbnail, bytePixels, colourPixels, greyToColour, alphaExtent, bitmapToImage, getImageData, createTextureFromImage, simpleTransform } from './raster.js';
import { carriedBounds, shiftCarry, planar, transformIcons } from '../common/transformbox.js';
import { Orbit, OrbitHooks, DEFAULT_FOVY } from '../common/orbit.js';
import { Gizmo } from '../common/gizmo.js';
import { Input, Place, InputLayer, type At, type Press } from '../common/navigate.js';
import { type Put, type Dropped, type CloneSource, PanMode, PictureMode, isImage, programBG, programLayer, loadPrograms, postMessage, planeMvp, flatView, menuIcon, Mode, Values, mode, viewItem, receivedPixels, ByteValues, type KeptChannel, keptChannel } from './modes.js';
import { LayeredMode, viewToggle, stackIcon, depthIcon } from './layers/layers.js';
import { depthMap } from './neural.js';
import { fromBlocks, fromPlanar, toBlocks } from './blocks.js';

export type SentPixels = Pixels<1 | 4, Uint8ClampedArray<ArrayBuffer> | Uint8Array<ArrayBuffer> | Int16Array<ArrayBuffer> | Uint16Array<ArrayBuffer> | Float32Array<ArrayBuffer>>


// What a picture's values are, if it says: those shown black and white (the lowest white when min > max: MONOCHROME1), their units,
// and whether they are measured (a scan's) and not a picture's grey (0 black, 1 or 255 white); or, for colour, whether it is linear
// light (HDR, which may go beyond 1)
export interface ValuesInfo {
	window?:	{min: number, max: number};
	units?:		string;
	linear?:	boolean;
	measured?:	boolean;
}

//-----------------------------------------------------------------------------
// what crosses between the extension and the page
//-----------------------------------------------------------------------------

// a layer as it crosses between the extension and the page (its pixels as a picture's are: colour, or grey), and as the file keeps it
export type LayerData = SentPixels & {
	name:		string;
	left:		number;
	top:		number;
	opacity:	number;
	visible:	boolean;
	blend:		string;
	values?:	ValuesInfo;
	clipped?:	boolean;
	blocks?:	psd.LayerBlocks;	// the file's further information about the layer (a PSD's tagged blocks), kept for writing back
	mask?:		{left: number, top: number, width: number, height: number, default: number, disabled: boolean, inverted: boolean, unlinked?: boolean, density?: number, feather?: number, data: ArrayBuffer};
	nearness?:	Float32Array<ArrayBuffer>;	// how near each pixel looks (0..1, the nearest 1), as many as the layer has pixels
	vectorMaskDensity?:	number;		// the vector mask's (which is in the blocks): 0..255
	vectorMaskFeather?:	number;		// in pixels
};

// A channel a picture keeps beside its colour (an alpha channel: a selection saved, a depth map; or a spot colour's ink), as it crosses between
// the extension and the page: how selected each pixel is (0..1, as many as the picture has pixels), and how its file shows it (see Channel in
// binary_bitmaps)
export interface ChannelData {
	name:		string;
	data:		Float32Array<ArrayBuffer>;
	spot?:		boolean;
	colour?:	[number, number, number];
	opacity?:	number;
	inverted?:	boolean;
}

// A picture as it crosses between the extension and the page, both ways (to load it, and what getTexture gives back): its pixels as they
// are sent (colour, not premultiplied; or one channel of grey, with what the values are and the window they are seen through), a
// texture's faces or slices one above another
export type RawImage = SentPixels & {
	type?:		'2d' | '3d' | 'cube' | '2d-array';
	depth?:		number;		// faces, slices or layers of a texture
	values?:	ValuesInfo;
	spacing?:	[number, number, number];	// a volume's: between voxels across, down and deep (in mm, for a scan)
	// a picture of layers has them too, bottom first, each cut down to what is not transparent; `data` is then what they make
	layers?:	LayerData[];
	guides?:	psd.Guide[];	// lines across the picture, for a file that keeps them (a PSD)
	keptChannels?:	ChannelData[];	// the channels it keeps beside its colour, for a file that keeps them (a PSD)
	orientation?: number;	// 1 to 8, as EXIF's Orientation has it, if the file says: the page shows the picture turned or flipped by it (it is not in what is saved)
};

// A picture as its planes of Y, Cb and Cr (and A), each its own size, as an Image of binary_bitmaps has them (bytes, or more than 8 bits
// scaled to 16), with how they are made RGB (its `colour`): for the page to make that (see blocks.ts)
export interface PlanesImage {
	width:	number;
	height:	number;
	colour:	YCbCrColour;
	orientation?: number;	// (as a RawImage's)
	planes:	{width: number, height: number, samples: Uint8Array<ArrayBuffer> | Uint16Array<ArrayBuffer>}[];
}

function makeRawImage(image: Pixels, about: Pick<RawImage, 'type' | 'depth' | 'values' | 'spacing'>): RawImage {
	const {width, height} = image, data = image.data.slice();
	return {
		...image.channels === 1 ? {data, width, height, channels: 1} as const : {data, width, height},
		...about,
		guides:		Mode.guides.list.map(g => ({...g})),
		keptChannels:	Mode.channelsData(),
	};
}


/** The characters of a text layer as the page set them, run by run, for the extension to draw the outlines of: the fonts are there. */
export interface GlyphRun {
	font:		string;		// the PostScript name
	family:		string;
	bold:		boolean;
	italic:		boolean;
	size:		number;
	hscale:		number;
	vscale:		number;
	x:			number;		// the run's start, and its baseline, in the text's units
	y:			number;
	chars:		{ch: string, x: number}[];	// each from the run's start, with the kerning and tracking the text was set with
}

/** A font to be made: named after a family, of characters' outlines (y up, quadratic) and advances, in units of an em of `upm` */
export interface NewFont {
	family:		string;
	bold:		boolean;
	italic:		boolean;
	upm:		number;
	glyphs:		{code: number, curve: curveVertex[], advance: number}[];
}

//export type shaderType = 'bg'|'2d'|'array2d'|'3d'|'3d2d'|'cube'|'cube2d'|'layer'|'composite'|'planes'|'warp'|'blur'|'levels'|'convolve'|'flatten'|'ink'|'effect'|'textwarp'|'gradient'|'mix'|'glass';
export type MessageOut =
	| {command: 'ready'}
	| {command: 'error', message: string}
	| {command: 'getShader', name: string, requestId: number}//result: {asset: string}};
	| {command: 'saveSvg', text: string}	// markup to be saved as a file and opened in the SVG editor
	| {command: 'openImage', suffix: string, width: number, height: number, data: Uint8ClampedArray<ArrayBuffer>}	// a picture made from this one (a stereo pair, rgba bytes) opened as a new one, unsaved: named as this one, with the suffix
	| {command: 'installedFonts', local: boolean, requestId: number}	//result: InstalledFont[] (just those with files here if `local`: family, style and PostScript name of each font the machine has)
	| {command: 'model', name: 'sam-encoder' | 'sam-decoder' | 'lama' | 'esrgan' | `style-${'mosaic' | 'candy' | 'rain-princess' | 'udnie' | 'pointilism'}` | 'adain-vgg' | 'adain-decoder' | 'glyph-reader' | 'glyph-writer', requestId: number}	//result: ArrayBuffer (the network's ONNX file, which the extension fetches the first time)
	| {command: 'loadFonts', families: string[], requestId: number}	//result: ({hrefs: string[], faces: {weight: number, italic: boolean}[]} | undefined)[] (for each family, the stylesheets that make it usable by the page and its faces, which with no stylesheets it asks for as data (fontData); none for one it draws by name)
	| {command: 'fontData', family: string, bold: boolean, italic: boolean, text: string, requestId: number}	//result: ArrayBuffer | undefined (the font file of a family the page does not draw by name, in a face, with at least the characters of `text`)
	| {command: 'makeFont', font: NewFont, requestId: number}	//result: InstalledFont (the font made, which is kept, in a family of its own)
	| {command: 'glyphOutlines', runs: GlyphRun[], requestId: number}	//result: {curve: curveVertex[], missing: number} (the text as contours of cubics, in the runs' units)
	| {command: 'askText', prompt: string, value: string, requestId: number}	//result: string | undefined (what the user typed, asked with `prompt` and given `value` to begin with; undefined if they gave up)
	| {command: 'edited', label: string};	// the image has been changed, undoably

export type MessageIn =
	| {command: 'load', image: RawImage | dds.BlockTexture | PlanesImage}	// (a DDS of blocks as its blocks, a picture of Y, Cb and Cr as its planes: see blocks.ts)
	| {command: 'loadTexture', data: ArrayBuffer, mimeType: string}
	| {command: 'imageOp', op: string, params?: Record<string, any>}	// do a whole-image editing operation, or one to the layers
	| {command: 'undo'}
	| {command: 'redo'}
	| {command: 'fitToWindow'}
	| {command: 'cascadeOptions'} & CascadeOptions;

export type MessageInRpc =
	// The image as a file of the given type, which a canvas can write (PNG, JPEG); or, for RAW_IMAGE, its raw pixels,
	// for the extension to write as whatever else it likes
	| {command: 'getTexture', type: string, result: ArrayBuffer | RawImage}
	// the picture as a DDS's blocks of `format`, made on the GPU, with that many levels of mipmaps (0: all)
	| {command: 'getBlocks', format: dds.BlockFormat, levels: number, result: dds.BlockTexture}


//-----------------------------------------------------------------------------
// views
//-----------------------------------------------------------------------------

// colour in floats, 0..1 (16 bits)
class FloatValues extends Values {
	readonly min = 0;
	readonly max = 1;
	protected decode(c: number) { return c; }
	protected encode(c: number) { return c; }
	ink(colour: RGBA, stops: number) {
		const k = 2 ** stops, f = (c: number) => this.decode(c / 255) * k;
		return RGBA(f(colour.r), f(colour.g), f(colour.b), colour.a / 255);
	}
	// (linear light beyond white is the colour at white, so many stops brighter)
	unink(pixel: RGBA) {
		const most = Math.max(pixel.r, pixel.g, pixel.b), stops = this.linear && most > 1 ? Math.log2(most) : 0, k = 2 ** -stops;
		const f = (c: number) => this.encode(clamp(c * k, 0, 1)) * 255;
		return {colour: RGBA(f(pixel.r), f(pixel.g), f(pixel.b), clamp(pixel.a, 0, 1) * 255), stops};
	}
	toRGBA(image: Pixels) {
		return bytePixels(image as Pixels<4>, this.linear);
	}
	fromRGBA(bytes: Pixels<4>) {
		const {width, height, data} = bytes, out = createPixels(Float32Array, width, height);
		for (let i = 0; i < data.length; i++)
			out.data[i] = (i & 3) === 3 ? data[i] / 255 : this.decode(data[i] / 255);
		return out;
	}
}

// Linear light (HDR, which may go beyond 1): seen `exposure` stops brighter, then brought within white by a tone curve, then made sRGB
const TONES = [
	['clip', 'Clip', 'Clipped at white'],
	['reinhard', 'Rein', 'Reinhard (by luminance)'],
	['aces', 'ACES', 'Filmic (ACES)'],
] as const;
class HdrValues extends FloatValues {
	override linear = true;
	exposure = 0;
	tone: typeof TONES[number][0] = 'aces';

	protected override decode(c: number) {
		return linearise(c);
	}
	protected override encode(c: number) {
		return srgbEncode(c);
	}
	override uniforms(image: Pixels) {
		return {...super.uniforms(image), u_linear: true, u_exposure: this.exposure, u_tone: TONES.findIndex(t => t[0] === this.tone)};
	}
	override items(changed: () => void): CascadeItem[] {
		return [
			...super.items(changed),
			sliderItem({caption: 'Exposure', label: 'EV', min: -10, max: 10, resolution: 0, markers: 11, format: v => `${v > 0 ? '+' : ''}${+v.toFixed(2)}`,
				get: () => this.exposure, set: v => { this.exposure = v; changed(); }}),
			choiceItem({caption: 'Tone', get: () => this.tone, set: v => { this.tone = v; changed(); }},
				TONES.map(([value, face, caption]) => ({value, face: valueFace(face, ''), caption}))),
		];
	}
	override info() {
		return {linear: true};
	}
}

// A picture of one channel of values: seen through a window (its min black and its max white, so the other way about when min > max),
// in the values' own units; with the least and most of them (`range`), which the menu's sliders span. A colour is put in as the value
// its grey is seen as, unless a value was taken (by the eyedropper) or set

function falseColourMap(points: number[][] | undefined): ColourMap | undefined {
	return points && {data: colourMapData(points), window: {min: HU_MIN - 0.5, max: HU_MIN - 0.5 + HU_RANGE}, clear: points[points.findIndex(p => p[4] > 0) - 1]?.[0] ?? HU_MIN};
}
// a colour map as HU_RANGE colours, for its texture; and as a face (its colours, where it is not clear)
function colourMapData(points: number[][]) {
	const data = new Float32Array(HU_RANGE * 4);
	for (let i = 0, j = 0; i < HU_RANGE; i++) {
		const hu = HU_MIN + i;
		while (j < points.length - 2 && points[j + 1][0] <= hu)
			j++;
		const [a, b] = [points[j], points[j + 1]];
		const t = clamp((hu - a[0]) / (b[0] - a[0]), 0, 1);
		for (let c = 0; c < 4; c++)
			data[i * 4 + c] = a[c + 1] + (b[c + 1] - a[c + 1]) * t;
	}
	return data;
}
const colourMapFace = (points: number[][]) => swatchFace(`linear-gradient(90deg, ${points.filter(p => p[4] > 0).map(p => `rgb(${p.slice(1, 4).map(c => Math.round(c * 255))})`)})`);

export class GreyValues extends Values implements ValuesInfo {
	measured?:		boolean;
	window:			{min: number, max: number};
	range:			{min: number, max: number};
	protected map?:	ColourMap;
	private colours?:	WebGLTexture;	// (the map's, made when the shaders are first told of it, on unit 2; again if given back, as a view may outlast a mode)
	private full:	number;		// (white in its array: 255 in bytes, 1 in floats)
	private array:	new (n: number) => PixelStorage;

	// The window a picture of values is first seen through: its file's; else for measured values all of them, and for a picture's grey
	// black at 0 and white at full (or beyond, as far as it goes)
	constructor(image: Pixels, values?: ValuesInfo) {
		super();
		let min = Infinity, max = -Infinity;
		for (const v of image.data) {
			min = Math.min(min, v);
			max = Math.max(max, v);
		}
		this.full	= sampleMax(image);
		this.array	= imageType(image);
		const [low, high] = values?.measured ? [min, max] : [0, Math.max(this.full, max)];
		this.window = {min: values?.window?.min ?? low, max: values?.window?.max ?? Math.max(high, low + 1e-6)};
		this.range	= {min, max};
		this.units	= values?.units;
		this.measured = values?.measured;
		this.linear	= values?.linear;
	}
	get min() {
		return this.window.min;
	}
	get max() {
		return this.window.max;
	}
	// the value a grey (0..1) is seen as, and the grey a value is
	private valueOf(grey: number) {
		return this.window.min + grey * (this.window.max - this.window.min);
	}
	// value i, as the grey (0..1) it is seen as; or, mapped, as opaque as its colour
	at(image: Pixels, i: number) {
		if (!this.map)
			return clamp((image.data[i] - this.window.min) / (this.window.max - this.window.min), 0, 1);
		const {data, window} = this.map, n = data.length / 4;
		return data[clamp(Math.floor((image.data[i] - window.min) / (window.max - window.min) * n), 0, n - 1) * 4 + 3];
	}
	ink(colour: RGBA, stops: number, value: number | undefined) {
		return greyRGBA(value ?? this.valueOf(luma(colour) / 255), this.full);
	}
	unink(pixel: RGBA) {
		return {colour: greyRGBA(clamp((pixel.r - this.window.min) / (this.window.max - this.window.min), 0, 1) * 255), stops: 0, value: pixel.r};
	}
	toRGBA(image: Pixels) {
		return greyToColour(image as Pixels<1>, [this.window.min, this.window.max]);
	}
	fromRGBA(bytes: Pixels<4>) {
		const {width, height, data} = bytes, out = createPixels(this.array, width, height, 1);
		for (let i = 0; i < out.data.length; i++)
			out.data[i] = this.valueOf(luma(loadRGBA(data, i * 4)) / 255);
		return out;
	}
	// (the ends, as the texture has the values: bytes are 0..1 in it)
	override uniforms(image: Pixels) {
		const scale = 1 / sampleMax(image), map = this.map;
		if (map)
			canvas3d.bindTexture2D(this.colours ??= canvas3d.createTexture(map.data.length / 4, 1, map.data, {format: 'rgba16f', min: 'linear', mag: 'linear'}), 2);
		return {...super.uniforms(image), u_grey: true, u_window: [this.window.min * scale, this.window.max * scale],
			...map && {u_mapped: true, u_map: [map.window.min * scale, map.window.max * scale], u_clear: map.clear * scale}};
	}
	protected setMap(map: ColourMap | undefined) {
		this.dispose();
		this.map = map;
	}
	override dispose() {
		if (this.colours)
			canvas3d.deleteTexture(this.colours);
		this.colours = undefined;
	}
	override text(pixel: RGBA) {
		return `${+pixel.r.toPrecision(6)}${this.units ? ' ' + this.units : ''}`;
	}
	override info() {
		return this;
	}
	// the window's level and width; set, it keeps its direction
	protected get level() {
		return (this.window.min + this.window.max) / 2;
	}
	protected get width() {
		return Math.abs(this.window.max - this.window.min);
	}
	protected setWindow(level: number, width: number) {
		const half = Math.sign(this.window.max - this.window.min || 1) * width / 2;
		this.window = {min: level - half, max: level + half};
	}
	override items(changed: () => void): CascadeItem[] {
		const span = Math.max(this.range.max - this.range.min, 1e-6), format = (v: number) => String(+v.toPrecision(span >= 100 ? 5 : 3));
		return [
			sliderItem({caption: 'Level', label: 'Lvl', min: this.range.min, max: this.range.max, resolution: 0, format, get: () => this.level, set: v => { this.setWindow(v, this.width); changed(); }}),
			sliderItem({caption: 'Width', label: 'Wid', min: span / 1000, max: span * 2, resolution: 0, format, get: () => this.width, set: v => { this.setWindow(this.level, v); changed(); }}),
		];
	}
}

// Hounsfield units (a CT scan's): a radiologist's windows, and colour maps of what the voxels are of (made for 3D; flat they tint the grey)

// Colour maps for a CT scan, Points of [HU, red, green, blue, opacity (of a voxel's depth)], straight between.
// Hounsfield units:
// air: 	-1000
// fat: 	~-100
// water:	0,
// soft tissue (organs, muscle, blood): 20 - 80
// bone:	300+

// the windows radiologists look at a CT scan through: [level, width] in Hounsfield units
const HU_WINDOWS: Record<string, [number, number]> = {
	'Soft tissue': [40, 400],
	Lung:	[-600, 1500],
	Bone:	[400, 1800],
	Brain:	[40, 80],
};

const COLOUR_MAPS: Record<string, {caption: string, points: number[][]}> = {
	tissue: { caption: 'Fat, soft tissue and bone', points: [
		[-1024, 0, 0, 0, 0],			//OFF
		[-400, 0.95, 0.8, 0.45, 0],		[-150, 0.95, 0.8, 0.45, 0.002], [-50, 0.95, 0.8, 0.45, 0.002],	//FAT
		[-15, 0.5, 0.6, 0.9, 0],		[20, 0.75, 0.22, 0.18, 0.006],
		[90, 0.85, 0.35, 0.3, 0.012],	[180, 0.95, 0.88, 0.75, 0.15],
		[400, 1, 0.97, 0.9, 0.9],		[3071, 1, 1, 1, 1]	// BONE
	]},
	organs: { caption: 'Soft tissue and bone', points: [
		[-1024, 0, 0, 0, 0],			//OFF
		[-10, 0.75, 0.22, 0.18, 0],		[20, 0.75, 0.22, 0.18, 0.008],	[90, 0.9, 0.4, 0.3, 0.016], [180, 0.95, 0.88, 0.75, 0.2],
		[400, 1, 0.97, 0.9, 1],			[3071, 1, 1, 1, 1]	//BONE
	]},
	bone: { caption: 'Bone', points: [
		[-1024, 0, 0, 0, 0],			//OFF
		[150, 0.9, 0.8, 0.65, 0],		[250, 0.95, 0.88, 0.75, 0.4],	[500, 1, 0.97, 0.9, 1],			[3071, 1, 1, 1, 1]	//BONE
	]},
	skin: { caption: 'Skin', points: [
		[-1024, 0, 0, 0, 0],			//OFF
		[-500, 0.95, 0.75, 0.62, 0],	[-250, 0.95, 0.75, 0.62, 1],	[3071, 0.95, 0.75, 0.62, 1]	//SKIN
	]},
};

const HU_MIN = -1024, HU_RANGE = 4096;		// (the colour maps' range, one texel a unit)

// Colours (red, green, blue, opacity) of values: n of them spanning a window, its min at the first's edge and max at the last's (so value
// min + (i + 0.5) / n of the way is colour i); clear up to `clear`, which 3D skips
export interface ColourMap {
	data:	Float32Array<ArrayBuffer>;
	window:	{min: number, max: number};
	clear:	number;
}

export class HUGreyValues extends GreyValues {
	colourMap = 'tissue';		// one of COLOUR_MAPS, or none

	constructor(image: Pixels, values?: ValuesInfo) {
		super(image, values);
		this.setMap(falseColourMap(COLOUR_MAPS.tissue.points));
	}
	// any window set (a fixed one, or by the sliders) is seen as grey: it means nothing to the false colours
	protected override setWindow(level: number, width: number) {
		super.setWindow(level, width);
		if (this.colourMap !== 'none') {
			this.colourMap = 'none';
			this.setMap(undefined);
		}
	}
	override items(changed: () => void): CascadeItem[] {
		const named = () => Object.entries(HU_WINDOWS).find(([, [level, width]]) => level === this.level && width === this.width)?.[0];
		const grey = () => this.colourMap === 'none';
		const setColours = (map: string) => {
			this.colourMap = map;
			this.setMap(falseColourMap(COLOUR_MAPS[map]?.points));
			changed();
		};
		const setNamed = (name: string) => {
			this.setWindow(...HU_WINDOWS[name]);
			changed();
		};
		// what the wheel steps through, and where it is in them (before the first if it is on a custom window)
		const steps = [...Object.keys(HU_WINDOWS).map(name => () => setNamed(name)), ...Object.keys(COLOUR_MAPS).map(map => () => setColours(map))];
		const where = () => grey() ? Object.keys(HU_WINDOWS).indexOf(named() ?? '') : Object.keys(HU_WINDOWS).length + Object.keys(COLOUR_MAPS).indexOf(this.colourMap);
		return [{
			// what was picked: the colour map, or else the window
			face:		() => grey() ? valueFace(named()?.slice(0, 4) ?? 'Cust', '') : colourMapFace(COLOUR_MAPS[this.colourMap].points),
			caption:	() => grey() ? (named() ? `Window: ${named()}` : 'Window: custom level and width') : `Window: ${COLOUR_MAPS[this.colourMap].caption} in colour`,
			wheel:		delta => {
				const n = Math.round(delta);
				if (n) {
					const i = where();
					steps[((i < 0 ? (n > 0 ? -1 : 0) : i) + n + steps.length) % steps.length]();
				}
				return n;
			},
			// the fixed windows, then the false colours, then a custom level and width
			children: () => [
				...Object.entries(HU_WINDOWS).map(([name, [level, width]]): CascadeItem => ({
					id:			name,
					face:		() => valueFace(name.slice(0, 4), ''),
					caption:	() => `${name} (level ${level}, width ${width})`,
					active:		() => grey() && named() === name,
					select:		() => { setNamed(name); return true; },
				})),
				...Object.entries(COLOUR_MAPS).map(([map, m]): CascadeItem => ({
					id:			map,
					face:		() => colourMapFace(m.points),
					caption:	() => `Colours: ${m.caption}`,
					active:		() => this.colourMap === map,
					select:		() => { setColours(map); return true; },
				})),
				{
					face:		() => valueFace('Cust', ''),
					caption:	() => 'Custom level and width',
					active:		() => grey() && !named(),
					select:		() => {
						this.setWindow(this.level, this.width);		// (as it is, but seen as grey)
						changed();
						return true;
					},
					children:	() => super.items(changed),
				},
			],
		}];
	}
}

export function valuesOf(image: Pixels, values?: ValuesInfo): Values {
	return image.channels === 1 ? (values?.units === 'HU' ? new HUGreyValues(image, values) : new GreyValues(image, values))
		: values?.linear ? new HdrValues
		: image.data instanceof Float32Array ? new FloatValues
		: new ByteValues;
}

//-----------------------------------------------------------------------------
// AtlasMode
//-----------------------------------------------------------------------------

interface Layout { columns: number, gap: number };

// the slices of an atlas, one above another, as images of its pixels (drawn on, they are drawn on it)
function sliceAtlas<C extends 1 | 4>(image: Pixels<C>, count: number) {
	const height = image.height / count, size = image.width * height * (image.channels ?? 4);
	return Array.from({length: count}, (_, i) => slicePixels(image, i * height, height));
}

// an image of slices, one above another: the faces of a cube, the slices of an array or a volume; the slices the tools draw on, if
// it has them (of values, a volume's are only looked at)
abstract class AtlasMode extends PanMode {
	readonly transformer = new Transformer(Mode.canvas, this, Mode.history);
	private chosen:	Pixels | undefined;
	count:			number;
	sliceHeight:	number;
	layers:	Pixels[] = [];
	columns			= 1;		// slices across in the 2D view, which lays them out in a grid (one column: one above another, as the atlas has them)
	gap				= 0;		// the space between neighbouring slices in the 2D view (in pixels of the picture)

	// the number of the current slice, or -1 if none is
	get index()	{ return this.layer ? this.layers.indexOf(this.layer) : -1; }

	// the current slice (or face): the one the tools draw on
	get layer()	{ return this.chosen; }
	set layer(layer: Pixels | undefined) {
		if (layer !== this.chosen)
			this.targetChanged();
		this.chosen = layer;
	}

	override resized(size: float2) {
		this.transformer.resize(size);
		super.resized(size);
	}
	override toolsChanged(on: boolean) {
		this.transformer.enabled(on);
		if (on)
			this.transformer.resize(imageSize(Mode.canvas));
	}
	override dispose() {
		this.transformer.enabled(false);	// (a transform under way is dropped)
		super.dispose();
	}
	override menu() {
		return [...super.menu(), ...this.transformer.menu(
			[this.transformer.item('transform-layer', cascadeIcons.transform, 'Free Transform (Enter applies, Esc cancels)', () => this.beginTransform())]
		)];
	}

	// the rectangle of one slice
	get sliceRect() {
		return float2.extent.fromSize(float2(0, 0), float2(this.image.width, this.sliceHeight));
	}
	constructor(public image: Pixels, count: number, values: ValuesInfo|undefined, layout: Layout, slices?: Pixels[]) {
		super();
		this.count		= count;
		this.sliceHeight = image.height / count;
		if (slices) {
			this.layers = slices;
			this.layer = this.layers[0];
		}
		this.layout(layout);
		this.values = valuesOf(image, values);
	}

	// the slices laid out in this many columns in the 2D view, this far apart
	protected layout({columns, gap} : Layout) {
		this.columns	= columns;
		this.gap		= gap;
		this.pan.width	= columns * (this.image.width + gap) - gap;
		this.pan.height	= Math.ceil(this.count / columns) * (this.sliceHeight + gap) - gap;
	}
	sliceAt(p: float2) {
		const w = this.image.width + this.gap, h = this.sliceHeight + this.gap;
		const x = Math.floor(p.x / w), y = Math.floor(p.y / h), i = y * this.columns + x;
		return x >= 0 && x < this.columns && y >= 0 && i < this.count && p.x - x * w < this.image.width && p.y - y * h < this.sliceHeight ? i : undefined;
	}
	cell(i: number) {
		return float2((i % this.columns) * (this.image.width + this.gap), Math.floor(i / this.columns) * (this.sliceHeight + this.gap));
	}

	// the slice pressed on, when they are laid out, is the one chosen and drawn on
	click(clientX: number, clientY: number) {
		const face = this.sliceAt(this.pan.toImage(clientX, clientY));
		if (face !== undefined && this.layers[face] !== this.layer)
			this.setSlice(this.layers[face]);
	}

	// how the tools see the slices: the chosen one, where it is in the layout
	override toImage(clientX: number, clientY: number) {
		const i = this.index;
		return i >= 0 ? this.pan.toImage(clientX, clientY).sub(this.cell(i)) : super.toImage(clientX, clientY);
	}
	override toScreen(p: float2) {
		const i = this.index;
		return i >= 0 ? this.pan.toScreen(p.add(this.cell(i))) : super.toScreen(p);
	}

	// a slice's pixels, which are part of the atlas as well as of the texture
	override changed(changed: Pixels, rect?: float2.extent) {
		const i = this.layers.indexOf(changed);
		if (this.texture && i >= 0)
			this.uploadSlice(i, changed, rect);
		this.redraw();
	}
	override shownBy(image: Pixels) {
		const i = this.layers.indexOf(image as Pixels);
		if (this.texture && i >= 0) {
			const base = canvas3d.offscreenOn(this.texture, image.width, image.height, i);
			return base && {...base,
				end: () => { base.end(); this.redraw(); }
			};
		}
	}

	setSlice(slice: Pixels) {
		this.layer = slice;
		this.redraw();
	}

	override pictureSize() {
		return this.layer ? imageSize(this.layer) : this.image ? float2(this.image.width, this.sliceHeight) : undefined;
	}
	// (a slice of values is looked at, not drawn on)
	override target() {
		return this.layer?.channels === 1 ? undefined : this.layer as Pixels<4> | undefined;
	}
	override pick(x: number, y: number) {
		const layer = this.target();
		return layer && asRGBA(getPixel(layer, x, y));
	}
	// the slice it was pointed at on, whichever is drawn on
	override cloneSource(at: float2, all: boolean): CloneSource | undefined {
		const from = this.target();
		return from && {at, from};
	}

	// the slice (or face) `i` has these pixels on the GPU
	protected uploadSlice(i: number, image: Pixels, rect?: float2.extent): void {
		throw new Error('there are no slices to put pixels in');
	}
	// where the pixels of slice `i`, carried by this matrix (from its own coordinates), land in clip space (for a warp, the matrix is
	// the identity: the shader bends the slice first): in its place in the layout
	protected carriedMvp(i: number, matrix: float3x3): float4x4 {
		return planeMvp(this.pictureMatrix(), float3x3.translate(this.cell(i)).matmul(matrix));
	}
	// what is drawn over the picture while a slice is transformed: the slice, carried
	protected carried: (() => void) | undefined;

	override redraw() {
		this.carried?.();
		super.redraw();
		//painter.draw();
		//this.transformer.draw();
	}
	// A slice is carried by drawing it over the picture, which has its place left empty while it is
	beginTransform(): TransformSession | undefined {
		const selection = this.selection();
		const layer	= this.target();
		const box	= layer && (selection ? selection.bounds() : alphaExtent(layer));
		if (!layer || !box)
			return undefined;
		const i		= this.layers.indexOf(layer as Pixels);
		// (what is carried is all of the slice, or what is selected of it, and its place is left with the rest)
		const lifted = selection && liftSelection(layer, selection);
		const own	= createTextureFromImage(lifted ? lifted.floating : layer);
		this.uploadSlice(i, lifted ? lifted.rest : createPixels(Uint8ClampedArray, layer.width, layer.height));
		return {
			box, label: 'Free Transform', selection,
			update: carry => {
				const [matrix, warp] = planar(carry);
				this.carried = () => {
					const gl = canvas3d.gl, depth = gl.isEnabled(gl.DEPTH_TEST);
					gl.disable(gl.DEPTH_TEST);
					drawQuad(canvas3d, programLayer, own, imageRect(layer), {}, 1, this.carriedMvp(i, matrix), {matrix, size: imageSize(layer)}, warp);
					if (depth)
						gl.enable(gl.DEPTH_TEST);
				};
				this.redraw();
			},
			end: async carry => {
				this.carried = undefined;
				canvas3d.deleteTexture(own);
				this.uploadSlice(i, layer);
				this.redraw();
				if (carry) {
					const layer = this.target();
					const slice = layer ? this.layers.indexOf(layer as Pixels) : -1;
					if (!layer || slice < 0 || !this.texture)
						return undefined;

					const	whole	= imageRect(layer);
					const	before	= layer.data.slice();
					let		after;

					if (selection) {
						// (the rest of the slice is as it was)
						after = await warpSelected(layer, selection, carry);
					} else {
						const area = carriedBounds(carry, whole)?.intersect(whole);
						if (!area || area.empty())
							return undefined;
						const warped = await warpPixels(layer, carry, area);
						after = resizePixels(warped, area.min.x, area.min.y, layer.width, layer.height);
					}

					// the selection goes with what it selected, if it was that which was transformed: else it does not survive the change
					const selafter	= selection && await selection.warp(carry, whole);

					const set = (data: PixelStorage, selection?: Selection) => () => {
						this.setSelection(selection);
						layer.data.set(data);
						this.uploadSlice(slice, layer);
						this.redraw();
					};
					set(after.data, selafter)();
					return {undo: set(before, selection), redo: set(after.data, selafter)};
				}
			},
		};
	}
}

//-----------------------------------------------------------------------------
// the layer strip
//-----------------------------------------------------------------------------

const THUMB_SIZE = 64;		// (shown at 26 css pixels times the icon scale, so this is a little more than it needs at the usual sizes and smooths down)

// A layer or slice is chosen from a strip of them all as thumbnails (the top first), each coming out with more to be done
// to it, and a layer dragged to another place in the strip is moved there; or by the wheel on the icon, which shows the
// one chosen. A key with others `inside` it (a group of layers) has their strip come out of it, before what is done to it; the
// wheel goes through them all, each group after what is in it.
export function layerChooser<K>(caption: string,
	keys:		()					=> K[],
	current:	()					=> K,
	set:		(k: K)				=> void,
	name:		(k: K)				=> string,
	face:		(k: K)				=> string,
	more:		(k: K)				=> CascadeItem[] | undefined,
	highlight:	(k: K | undefined)	=> void,
	drag?:		(k: K)				=> CascadeDrag | undefined,
	extra:		CascadeItem[] = [],
	topFirst = true,
	inside?:	(k: K)				=> K[] | undefined,
): CascadeItem {
	const id = caption.toLowerCase();
	const all = (ks: K[]): K[] => ks.flatMap(k => [...all(inside?.(k) ?? []), k]);
	const strip = (ks: K[]): CascadeItem[] => (topFirst ? ks.slice().reverse() : ks).map(k => {
		const children = more(k), within = inside?.(k);
		return {
			// (by its place in its strip, the bottom one 0; or one that stands for something else, as the document does, by its name)
			id:			typeof k === 'symbol' ? `${id}-${k.description}` : `${id}-${ks.filter(k => typeof k !== 'symbol').indexOf(k)}`,
			face:		() => face(k),
			caption:	() => name(k),
			active:		() => all([k]).includes(current()),
			select:		() => { set(k); },
			children:	(children || within) && (() => [...within ? strip(within) : [], ...children ?? []]),
			drag:		drag?.(k),
			hover:		(on: boolean) => highlight(on ? k : undefined),
		};
	});
	return {
		id,
		face:		() => face(current()),
		caption:	() => `${caption}: ${name(current())} (scroll)`,
		wheel:		steps => {
			const ks = all(keys()), was = ks.indexOf(current()), delta = Math.round(steps);
			const now = clamp(was + delta, 0, ks.length - 1);
			if (now !== was)
				set(ks[now]);
			return now === was + delta ? delta : steps;
		},
		children:	() => [...strip(keys()), ...extra],
	};
}

//-----------------------------------------------------------------------------
// ImageMode
//-----------------------------------------------------------------------------

// a plain image: of colour (bytes, or floats: 16 bits, or linear light seen through View's exposure), or of one channel of values (seen
// through a window, which the menu moves; the tools draw values on it)
class ImageMode extends PictureMode<Pixels> {
	constructor(image: Pixels, program2D: ShaderProgram, override values: Values) {
		super(image, program2D);
		this.setTexture(createTextureFromImage(image));
	}

	override menu() {
		const runItem = (id: string, icon: string, caption: string): CascadeItem => ({
			id,
			face:		() => svgFace(icon),
			caption:	() => caption,
			select:		() => (this.run(id), true)
		});

		// (with the document chosen, a transform is of all of it, whatever is selected; with a channel of it, of that)
		const chan = this.document && this.paintedChannel();
		const of = chan ? ' of the channel' : this.document || !this.selection() ? ' of all of the picture' : ' of what is selected';
		return [
			...super.menu(),
			...this.transformer.menu([
				this.transformer.item('transform-image', cascadeIcons.transform, `Free Transform${chan ? ' of the channel' : this.document ? ' of all of the picture' : ''} (Enter applies, Esc cancels)`,
					() => this.transformOf()),
				runItem('flipHorizontal',		transformIcons.flipH, `Flip Horizontal${of}`), 				
				runItem('flipVertical',			transformIcons.flipV, `Flip Vertical${of}`), 					
				runItem('rotateClockwise',		transformIcons.rotateCW, `Rotate 90° Clockwise${of}`), 		
				runItem('rotateAnticlockwise',	transformIcons.rotateACW, `Rotate 90° Anticlockwise${of}`), 	
				runItem('crop',					'<path d="M4.5 1.5v10h10M1.5 4.5h10v10"/>', 'Crop to Selection'),
				{
					id:			'upscale',
					face:		() => svgFace('<path d="M2.5 13.5v-4h4v4z M2.5 13.5l9-9M7.5 2.5h6v6"/>'),
					caption:	() => 'Upscale with a neural network: sharper than resampling, but it makes up detail',
					children:	() => [2, 4, 8].map(factor => runItem(`upscale${factor}`, valueFace('upscale', factor.toString()), `Upscale ${factor}x (the first use fetches a neural network, and takes a moment)`))
				}
			]),
			// (the document, for its channels, while the tools are on: a flat picture has no layers to choose from, so it is at the root; a channel of
			// it chosen is painted, and a click on it paints the picture again)
			...!this.transformer.isEnabled ? [] : [{
				id:			'document',
				face:		() => this.live.documentFace(),
				caption:	() => { const c = this.live.paintedChannel(); return c ? `Document: ${c.name} (its channel, being painted; click to paint the picture again)` : 'Document (its channels)'; },
				active:		() => !!this.live.paintedChannel(),
				select:		() => { if (!this.live.paintedChannel()) return true; this.live.chooseDocument(undefined); },
				children:	() => [
					// (a new layer, or a depth, makes it a picture with layers, this its background; the depth the background's, as the layers' own
					// Depth items have it from then on)
					...this.takes() ? [opItem(svgFace(menuIcon.plus), 'New layer (it becomes a picture with layers, this its background)', () => { this.run('newLayer'); }, 'new-layer')] : [],
					...this.image.channels !== 1 ? [opItem(svgFace(depthIcon), 'Add depth from the picture (it becomes a picture with layers, this its background; a neural network, which the first use fetches, and takes a moment)', () => {
						depthMap(this.values.toRGBA(this.image)).then(near => near && this.depthed(near));
						return true;
					}, 'depth-from')] : [],
					...this.live.documentItems(),
				],
			} satisfies CascadeItem],
		];
	}
	protected channelValues(c: KeptChannel) {
		return valuesOf(c.pixels, {window: {min: 0, max: 1}});
	}
	// (the document itself is never what is chosen, only a channel of it: without one, the picture is, as transforms of it are of all of it when
	// nothing is selected)
	override chooseDocument(chosen: {channel?: number} | undefined) {
		super.chooseDocument(chosen?.channel === undefined ? undefined : chosen);
	}

	static async create(im: Pixels, values?: ValuesInfo) {
		return new ImageMode(im, await shader('2d'), valuesOf(im, values));
	}

	// An undo or redo made on an earlier mode for this picture (there is one each time it is switched to) is done on the one there is
	private get live(): ImageMode {
		return mode instanceof ImageMode ? mode : this;
	}

	override pictureSize() {
		return this.image ? float2(this.image.width, this.image.height) : undefined;
	}
	override target() {
		return this.document ? this.paintedChannel()?.pixels : this.image;
	}

	// (in the picture's units: a value's grey, opaque)
	override pick(x: number, y: number) {
		if (this.document)
			return this.pickChannel(x, y);
		const p = getPixel(this.image, x, y);
		return p && (this.image.channels === 1 ? RGBA(p[0], p[0], p[0], sampleMax(this.image)) : asRGBA(p));
	}
	override changed(changed: Pixels, rect?: float2.extent) {
		if (this.channelChanged(changed, rect))
			return;
		if (this.texture && this.image)
			canvas3d.updateTexture(this.texture, this.image.data, this.image.width, imageChannels(this.image), rect ?? imageRect(this.image));
		this.redraw();
	}
	override shownBy(image: Pixels) {
		if (this.document)
			return this.channelShownBy(image);
		if (image === this.image && this.texture) {
			const base = canvas3d.offscreenOn(this.texture, image.width, image.height, undefined, canvas3d.formatOf(image.data, image.channels));
			return base && {
				...base,
				end: () => { base.end(); this.redraw(); },
			};
		}
	}

	// what a transform (or a flip or turn) is of: the channel being painted; all of the picture, with the document chosen; else what is
	// selected, or all of the picture if nothing is
	private transformOf() {
		const chan = this.document && this.paintedChannel();
		return chan ? this.channelTransform(chan) : this.document ? this.wholeTransform() : this.beginTransform();
	}
	// a transform of what is selected, or of all the picture if nothing is
	beginTransform(): TransformSession | undefined {
		if (!programLayer)
			return undefined;
		const selection = this.selection();
		if (!selection)
			return this.wholeTransform();

		const before = this.image, channels = imageChannels(before), width = before.width, whole = imageRect(before), background = this.backgroundValue();
		const {floating, rest} = liftSelection(before, selection, background);
		const own	= createTextureFromImage(floating);
		canvas3d.updateTexture(this.texture!, rest.data, width, channels, whole);

		return {
			box: selection.bounds(), label: 'Free Transform', selection,
			update: carry => {
				const [matrix, warp] = planar(carry);
				this.preview = () => {
					this.drawFlat();
					drawQuad(canvas3d, programLayer, own, whole, {}, 1, planeMvp(this.pictureMatrix(), matrix), undefined, warp);
				};
				this.redraw();
			},
			end: async carry => {
				this.preview = undefined;
				canvas3d.deleteTexture(own);
				canvas3d.updateTexture(this.texture!, before.data, width, channels, whole);
				this.redraw();
				if (!carry)
					return;
				const after	= await warpSelected(before, selection, carry, background);
				const s		= await selection.warp(carry, imageRect(before));

				const show = (im: Pixels, sel?: Selection) => () => {
					const self = this.live;
					self.image		= im;
					self.setSelection(sel);
					self.setTexture(createTextureFromImage(im));
					self.redraw();
				};
				show(after, s)();
				return {undo: show(before), redo: show(after, s)};
			},
		};
	}

	// All the picture carried onto a canvas that holds it (or what of it is in `keep`); the selection does not survive it
	private wholeTransform(): TransformSession | undefined {
		const before	= this.image, whole = imageRect(before), selection = this.selection();
		return {
			box: whole, label: 'Transform Image', pinned: true,
			update: carry => {
				const [matrix, warp] = planar(carry);
				this.preview = () => {
					programBG.draw({u_viewport: [Mode.canvas.width, Mode.canvas.height]});
					if (this.texture)
						drawQuad(canvas3d, programLayer, this.texture, whole, {}, 1, planeMvp(this.pictureMatrix(), matrix), undefined, warp);
				};
				this.redraw();
			},
			end: async (carry, keep) => {
				this.preview = undefined;
				this.redraw();
				if (!carry)
					return;
				const onto = carriedBounds(carry, keep ?? whole);
				const size = onto?.size();
				if (!onto || !size!.x || !size!.y)
					return undefined;
				// (a picture of one channel has no transparency to grow into: the background is there)
				const onCanvas = shiftCarry(carry, float2(0, 0), onto.min.neg());
				const after = await warpPixels(before, onCanvas, float2.extent.fromSize(float2(0, 0), size!), before.channels === 1 ? this.backgroundValue() : 0);
				const kept = Mode.channels, carried = await Mode.carriedChannels(onCanvas, size!);

				const show = (im: Pixels, sel?: Selection, channels: readonly KeptChannel[] = carried) => () => {
					const self = this.live;
					self.image		= im;
					Mode.channels	= channels;
					self.setSelection(sel);
					self.setTexture(createTextureFromImage(im));
					this.pan.width	= im.width;
					this.pan.height	= im.height;
					self.fit();
					self.redraw();
				};
				show(after)();
				return {undo: show(before, selection, kept), redo: show(after)};
			},
		};
	}

	// the picture in place of another, made from it (bigger, by the network), as an edit
	private replace(label: string, r: Pixels<4>) {
		const before = this.image;
		const after = bytePixels(r);
		const show = (im: Pixels) => () => {
			const self = this.live;
			self.image		= im;
			self.setTexture(createTextureFromImage(im));
			this.pan.width	= im.width;
			this.pan.height	= im.height;
			self.fit();
			self.redraw();
		};
		show(after)();
		Mode.history.push({undo: show(before), redo: show(after)}, label);
		return true;
	}
	

	// the faces of the picture, if it is shaped like a cubemap
	override async run(op: string, params?: Record<string, any>) {
		const sel = this.selection();
		switch (op) {
			case 'flipHorizontal':
			case 'flipVertical':
			case 'rotateClockwise':
			case 'rotateAnticlockwise':
				return this.transformer.atOnce(op, () => this.transformOf());
			case 'crop':
				return this.transformer.atOnce(op, () => this.wholeTransform(), sel);
			case 'newLayer':
				return this.takes() && (this.withLayer(), true);
			//case 'upscale2':
			//case 'upscale4':
			//case 'upscale8': {
			//	const result = await upscale(this.image, Number(op.slice(7)) as 2 | 4 | 8);
			//	return !!result && this.replace('Upscale', result);
			//}
			case 'toCubemap': {
				const faces = cubeFaces(this.image);
				if (faces)
					await load(CubeMode.create(faces));
				else
					postMessage({command: 'error', message: 'The image is not laid out as a cubemap: it should be square, 6x1 or 1x6 faces, or a 4x3 or 3x4 cross.'});
				return true;
			}               	
			default:
				return super.run(op, params);
		}
	}

	// whatever is put on it (dropped, pasted or traced) makes it a picture with layers, with that over it
	override put(items: Put[], label?: string) {
		const {image, program2D, values: view} = this;
		if (image.channels !== 1)
			return LayeredMode.over(image, items, label, () => new ImageMode(image, program2D, view), view);
	}
	// a depth for a plain picture: it has layers, with its depth the background's
	private depthed(near: DepthPixels) {
		const {image, program2D, values: view} = this;
		if (image.channels !== 1)
			LayeredMode.over(image, [], 'Depth', () => new ImageMode(image, program2D, view), view, near);
	}
	// a new (empty) layer over a plain picture, as a picture with layers would have one
	private withLayer() {
		const {image, program2D, values: view} = this, {width, height} = image;
		const layer: Dropped = {kind: 'image', name: 'Layer 1', pixels: createPixels(imageType(image), width, height)};
		if (image.channels !== 1)
			LayeredMode.over(image, [layer], 'New Layer', () => new ImageMode(image, program2D, view), view);
	}
	override takes() {
		return this.image.channels !== 1;		// (what a picture with layers takes)
	}
	// (a picture of values as it is: written as a file the canvas makes, as it is seen)
	override raw(type: string) {
		if (!type || type === 'image/x-rgba')
			return makeRawImage(this.image, {type: '2d', values: this.values.info()});
		return getImageData(this.values.toRGBA(this.image), type);
	}
}

//-----------------------------------------------------------------------------
// ArrayMode
//-----------------------------------------------------------------------------

// an array of slices

function stripFaces<K>(thumb: (k: K) => HTMLCanvasElement) {
	const urls = new Map<K, string>();	// (the menu is made again each time it comes up, so these are as the pictures are then)
	return (k: K) => {
		let url = urls.get(k);
		if (url === undefined)
			urls.set(k, url = `<img class="cascade-thumb" draggable="false" src="${thumb(k).toDataURL()}">`);
		return url;
	};
}

// The columns that lay `count` slices of a size out in a grid with the least of the larger side of the whole (then of its area)
export function gridColumns(count: number, width: number, height: number) {
	let best = 1, side = Infinity, area = Infinity;
	for (let columns = 1; columns <= Math.max(1, count); columns++) {
		const rows = Math.ceil(count / columns), w = columns * width, h = rows * height, s = Math.max(w, h);
		if (s < side || (s === side && w * h < area)) {
			best = columns;
			side = s;
			area = w * h;
		}
	}
	return best;
}

// slices laid out in a grid, with gaps between them
function gridLayout(count: number, width: number, height: number) {
	const gap = Math.max(2, Math.round(Math.max(width, height) / 16));

	width += gap;
	height += gap;

	let best = 1, side = Infinity, area = Infinity;
	for (let columns = 1; columns <= Math.max(1, count); columns++) {
		const rows = Math.ceil(count / columns), w = columns * width, h = rows * height, s = Math.max(w, h);
		if (s < side || (s === side && w * h < area)) {
			best = columns;
			side = s;
			area = w * h;
		}
	}
	return {columns: best, gap};
}

class ArrayMode extends AtlasMode implements View3DHost {
	static async create(atlas: Pixels, count: number, values?: ValuesInfo) {
		return new ArrayMode(atlas, count, values, await shader('array2d'), await shader('planes'));
	}

	// the slices as sheets in 3D
	readonly view3d = new View3D(this, canvas3d);

	tip(text: string | undefined, x: number, y: number) {
		text === undefined ? Mode.tooltip.hide() : Mode.tooltip.show(text, x + 12, y + 12);
	}

	opened(open: boolean)	{ Mode.toolsEnabled(!open); }
	get width()				{ return this.image!.width; }
	get height()			{ return this.sliceHeight; }
	get current()			{ return this.currentSlice(); }
	flatView(i: number)		{ return flatView(this.pictureMatrix(), Math.max(this.image!.width, this.sliceHeight), this.cell(i)); }
	bounds(i: number)		{ return undefined; }
	sheetName(i: number)	{ return `Slice ${i}`; }
	reorderer(i: number)	{ return this.dragger(this.layers[i]); }
	sheetMenu(i: number | undefined, clientX: number, clientY: number) {
		Mode.openMenu(clientX, clientY, i === undefined ? undefined : this.sliceItems(this.layers[i]));
	}
	// a slice of the array texture: the sheet itself, with its outline
	drawSheet(i: number, at: Placement) {
		const {x: u, y: v} = at.sheet.size();
		// (the planes' own quad is centred on the origin, y up)
		const centred = at.matrix.matmul(float4x4(float4(1, 0, 0, 0), float4(0, 1, 0, 0), float4(0, 0, 1, 0), float4(u / 2, v / 2, 0, 1)));
		canvas3d.bindTexture2DArray(this.texture ?? null, 0);
		this.programPlanes.draw({
			u_texture:	0,
			u_mvp:		new Float32Array(centred.flat()),
			u_half:		[u / 2, -v / 2],
			u_z:		at.depth,
			u_size:		[this.image!.width, this.sliceHeight, this.count],
			u_layer:	i,
			u_opacity:	1,
			u_edge:		at.edge(at.current || at.hovered ? 2.5 : 1.5),
			u_outline:	at.outline,
		});
	}


	// which slice is the current one
	currentSlice() {
		return this.layer ? this.layers.indexOf(this.layer) : 0;
	}
	choose(slice: number) {
		this.layer = this.layers[slice];
		this.redraw();
	}

	// what can be done to a slice
	sliceItems(layer: Pixels): CascadeItem[] {
		return [
			{face: () => svgFace(menuIcon.trash), caption: () => 'Delete slice', select: () => { this.deleteSlice(layer); }},
		];
	}
	override dispose() {
		this.view3d.dispose();
		super.dispose();
	}
	override fit() {
		if (this.view3d?.active)
			this.view3d.navigation.fit();
		else
			this.pan.fit();
	}

	setSlices(order: Pixels[]) {
		const was = this.layers, at = this.layer ? Math.max(0, was.indexOf(this.layer)) : 0;
		this.layers = order.slice();
		if (order.length === was.length) {
			this.layers.forEach((layer, i) => {
				if (layer !== was[i] && this.texture)
					canvas3d.updateTexture(this.texture, layer.data, layer.width, 4, imageRect(layer), i);
			});
		} else if (this.image) {
			this.count = order.length;
			const size = this.image.width * this.sliceHeight * 4, data = new Uint8ClampedArray(size * order.length);
			order.forEach((layer, i) => data.set(layer.data, i * size));
			this.image = Pixels(data, this.image.width, this.sliceHeight * order.length);
			this.setTexture(canvas3d.createTexture(this.image.width, this.sliceHeight, this.image.data, {depth: order.length}));
			this.layout(gridLayout(order.length, this.image.width, this.sliceHeight));
			this.pan.fit();
		}
		if (!this.layer || !order.includes(this.layer))
			this.layer = order[Math.min(at, order.length - 1)];
		this.redraw();
	}

	deleteSlice(layer: Pixels) {
		if (this.layers.length < 2)
			return;
		const before = this.layers.slice(), after = before.filter(l => l !== layer);
		Mode.history.change('Delete Slice', x => this.setSlices(x), before, after);
	}

	// a slice moved to another place in the order, by index: it is one edit when it is dropped
	dragger(layer: Pixels): CascadeDrag {
		let before: Pixels[];
		return {
			begin:	() => { before = this.layers.slice(); },
			to:		(i: number) => {
				const order = this.layers.filter(l => l !== layer);
				order.splice(i, 0, layer);
				this.setSlices(order);
			},
			drop:	() => {
				const after = this.layers.slice();
				if (after.some((l, i) => l !== before[i]))
					Mode.history.change('Move Slice', x => this.setSlices(x), before, after);
			},
		};
	}

	constructor(atlas: Pixels, count: number, values: ValuesInfo | undefined, private program2DArray: ShaderProgram, private programPlanes: ShaderProgram) {
		super(atlas, count, values, gridLayout(count, atlas.width, atlas.height / count), sliceAtlas(atlas, count).map(p => dupPixels(p)));
		this.setTexture(canvas3d.createTexture(atlas.width, this.sliceHeight, atlas.data, {depth: count}));
		//this.input = Input.on(Mode.canvas).add({press: e => { this.selectAt(e.clientX, e.clientY); return undefined; }}, Place.tools);
	}
	protected override uploadSlice(i: number, image: Pixels, rect?: float2.extent) {
		canvas3d.updateTexture(this.texture!, image.data, image.width, imageChannels(image), rect ?? imageRect(image), i);
	}

	override redraw() {
		canvas3d.initViewport();
		if (this.view3d?.active) {
			programBG.draw({u_viewport: [Mode.canvas.width, Mode.canvas.height]});
			this.view3d.draw();
			return;
		}

		canvas3d.bindTexture2DArray(this.texture ?? null);
		this.program2DArray.draw({
			...this.values.uniforms(this.image!),
			u_texture:	0,
			u_size:		[this.image!.width, this.sliceHeight, this.count],
			u_columns:	this.columns,
			u_gap:		this.gap,
			u_viewport:	[Mode.canvas.width, Mode.canvas.height],
			u_scale:	this.pan.scale,
			u_offset:	[this.pan.offset.x, this.pan.offset.y],
			u_layer:	this.currentSlice(),
		});
		super.redraw();
	}

	override tooltip(clientX: number, clientY: number) {
		if (this.view3d?.active)
			return undefined;
		const p = this.pan.toImage(clientX, clientY), slice = this.sliceAt(p);
		if (slice === undefined)
			return undefined;
		const x = Math.floor(p.x - this.cell(slice).x), y = Math.floor(p.y - this.cell(slice).y);
		const colour = asRGBA(getPixel(this.layers[slice], x, y));
		return colour && `Pixel ${x},${y},${slice} — R:${colour.r} G:${colour.g} B:${colour.b} A:${colour.a}`;
	}

	override menu() {
		return [
			...super.menu(),
			viewItem(() => [viewToggle(this, this.view3d)]),
			layerChooser('Slice',
				() => this.layers,
				() => this.layer!,
				layer => this.choose(this.layers.indexOf(layer)), layer => `Slice ${this.layers.indexOf(layer)}`,
				stripFaces(layer => thumbnail(colourPixels(layer), THUMB_SIZE)),
				layer => this.sliceItems(layer),
				layer => this.view3d.highlight(layer && this.layers.indexOf(layer)),
				layer => reversedDrag(this.dragger(layer), () => this.layers.length)
			),
		];
	}

	// (the whole picture is not turned, flipped or cropped: only a slice)
//	override run(op: string, params: Record<string, any>) {
//		return !['flip', 'rotate', 'crop'].some(k => op.startsWith(k)) && super.run(op, params);
//	}

	// images (dropped or pasted) as slices after the last
	override async put(items: Put[], label = 'Add Slice') {
		const width = this.image!.width, images = items.filter(isImage);
		if (!images.length)
			return;
		const made = images.map((it): Pixels => {
			// (cropped or padded to the slice's size, in a copy of its own)
			const fitted = resizePixels(it.pixels, 0, 0, width, this.sliceHeight);
			return fitted === it.pixels ? dupPixels(fitted) : fitted;
		});
		const before = this.layers.slice(), after = [...before, ...made], last = made[made.length - 1];
		const redo = () => {
			this.setSlices(after);
			this.layer = last;
			this.redraw();
		};
		redo();
		Mode.history.record(label, () => this.setSlices(before), redo);
	}

	override raw(type: string) {
		if (!type || type === 'image/x-rgba')
			return makeRawImage(this.image, {type: '2d-array', depth: this.count});
		return getImageData(this.values.toRGBA(this.image), type);
	}
}

//-----------------------------------------------------------------------------
// CubeOrbit
//-----------------------------------------------------------------------------

const HOME_DISTANCE		= 3;		// how far the camera starts from the middle
const ENTER_DISTANCE	= 1.5;		// how near a cube lets the camera come before the wheel zooms the lens instead, and then goes inside
const MAX_DISTANCE		= 40;
const MAX_ZOOM			= 50;		// the most the lens zooms in (of its start)
const TURN_MS			= 350;
const FOLD_MS			= 300;

// where a ray meets the box from -half to half (the cube from -1 to 1 by default)
export function intersectRayCube(origin: float3, dir: float3, half = float3(1, 1, 1)) {
	const t1 = half.neg().sub(origin).div(dir), t2 = half.sub(origin).div(dir);
	const tmin = Math.max(...t1.min(t2)._values), tmax = Math.min(...t1.max(t2)._values);
//	const t1 = float3((-half.x - origin.x) / dir.x, (-half.y - origin.y) / dir.y, (-half.z - origin.z) / dir.z);
//	const t2 = float3(( half.x - origin.x) / dir.x, ( half.y - origin.y) / dir.y, ( half.z - origin.z) / dir.z);
//	const tmin = Math.max(Math.min(t1.x, t2.x), Math.min(t1.y, t2.y), Math.min(t1.z, t2.z));
//	const tmax = Math.min(Math.max(t1.x, t2.x), Math.max(t1.y, t2.y), Math.max(t1.z, t2.z));
	if (tmax < 0 || tmin > tmax)
		return undefined;
	const t = tmin < 0 ? tmax : tmin;	// (from inside, the wall it looks at)
//	return float3(origin.x + dir.x * t, origin.y + dir.y * t, origin.z + dir.z * t);
	return origin.add(dir.scale(t));
}

export function cubeDirectionToFaceUV({x, y, z}: float3) {
	const ax = Math.abs(x);
	const ay = Math.abs(y);
	const az = Math.abs(z);
	return ax >= ay && ax >= az ? (x > 0
		? {face: 0, u: (-z / ax + 1) * 0.5, v: (-y / ax + 1) * 0.5}
		: {face: 1, u: ( z / ax + 1) * 0.5, v: (-y / ax + 1) * 0.5}
	) : (ay >= ax && ay >= az) ? (y > 0
		? {face: 2, u: (x / ay + 1) * 0.5, v: ( z / ay + 1) * 0.5}
		: {face: 3, u: (x / ay + 1) * 0.5, v: (-z / ay + 1) * 0.5}
	): z > 0
		? {face: 4, u: ( x / az + 1) * 0.5, v: (-y / az + 1) * 0.5}
		: {face: 5, u: (-x / az + 1) * 0.5, v: (-y / az + 1) * 0.5};
}

export function clampDimension(x: number, size: number) {
	return clamp(Math.floor(x * size), 0, size - 1);
}

// The camera of a cubemap, which is seen from outside, and from inside as an environment: it stays about the middle (so
// it does not pan), and a drag takes hold of the point of the cube under the cursor and turns the cube to keep it
// there. The wheel brings the camera in, and when it is near the cube zooms the lens and then goes inside; out again
// it does the same the other way. A volume is not so, and is moved as an Orbit is.
export class CubeOrbit extends Orbit {
	environment = false;

	constructor(canvas: HTMLCanvasElement, hooks: OrbitHooks, private surface: (clientX: number, clientY: number) => float3 | undefined) {
		super(canvas, hooks);
	}

	// how far the camera is from the middle, along its back axis (0: inside)
	get distance() {
		return this.eye.dot(this.basis.z);
	}
	// the camera at that distance, looking at the middle
	put(distance: number) {
		this.eye = this.basis.z.scale(distance);
	}

	protected override grab(anchor: float3, event: Press) {
		if (!this.environment)
			return super.grab(anchor, event);
		const point = this.surface(event.clientX, event.clientY);
		let last = {x: event.clientX, y: event.clientY};
		return (e: At) => {
			const distance = this.distance, rotation = this.basis.transpose();
			let turn: float3x3 | undefined;
			if (point) {
				// The cube is turned about its middle until the point is under the cursor: where the cursor's ray meets the
				// sphere the point turns on (the near side from outside, the far from inside), or the nearest it comes to it
				const middle	= rotation.mul(this.eye.neg()), from = rotation.mul(point), radius = from.len();
				const ray		= normalise(this.ray(e.clientX, e.clientY));
				const along		= ray.dot(middle), disc = along * along - (middle.dot(middle) - radius * radius);
				const to		= disc >= 0
					? ray.scale(middle.len() < radius ? along + Math.sqrt(disc) : along - Math.sqrt(disc)).sub(middle)
					: normalise(ray.scale(Math.max(0, along)).sub(middle)).scale(radius);
				// from outside, only a face which looks at the camera is taken hold of
				const faces = distance < 1e-6 || ray.dot(rotation.mul(CubeMode.faceNormals[cubeDirectionToFaceUV(point).face])) < 0;
				const d		= Math.max(-1, Math.min(1, from.dot(to) / (radius * to.len())));
				const axis	= from.cross(to);	// (a right handed turn about it takes the one to the other)
				if (faces && axis.len() > 1e-9 && d < 1 - 1e-12)
					turn = float3.rotate(normalise(axis), Math.acos(d));
			} else {
				// about the screen's up axis, then its right axis
				turn = float3.rotateX((e.clientY - last.y) * 0.01).matmul(float3.rotateY((e.clientX - last.x) * 0.01)) as float3x3;
			}
			if (turn) {
				this.basis = (turn.matmul(rotation) as float3x3).transpose();
				orthonormalise(this.basis);
				this.put(distance);
			}
			last = {x: e.clientX, y: e.clientY};
			this.hooks.redraw();
		};
	}

	// (a cubemap's is of its size)
	protected override pinchFactor(apart: number) {
		return this.environment ? apart : super.pinchFactor(apart);
	}

	protected override zoom(anchor: float3, factor: number, event: At, near?: number) {
		if (!this.environment)
			return super.zoom(anchor, factor, event, near);
		let distance = this.distance / factor;
		if (distance < ENTER_DISTANCE) {
			// near, the lens zooms (and the camera goes inside); out again, the other way
			this.fovy = Math.min(DEFAULT_FOVY * MAX_ZOOM, this.fovy * factor);
			if (factor < 1 && this.fovy < DEFAULT_FOVY) {
				this.fovy = DEFAULT_FOVY;
				distance = ENTER_DISTANCE;
			} else {
				distance = 0;
			}
		}
		this.put(Math.min(MAX_DISTANCE, distance));
	}

	override gizmoHooks() {
		const hooks = super.gizmoHooks();
		return {
			...hooks,
			// (turned about the middle)
			setRotation: (rotation: float3x3) => {
				if (!this.environment)
					return hooks.setRotation(rotation);
				const distance = this.distance;
				this.basis = rotation.transpose();
				this.put(distance);
				this.hooks.redraw();
			},
		};
	}

}

//-----------------------------------------------------------------------------
// CubeViewMode
//-----------------------------------------------------------------------------

// where each face is in the unfolded layout, in faces across and down (cube2d.frag)
export const UNFOLDED = [{x: 2, y: 1}, {x: 0, y: 1}, {x: 1, y: 0}, {x: 1, y: 2}, {x: 1, y: 1}, {x: 3, y: 1}];

// A cubemap, or a volume, in 3D: a cube of -1 to 1 which the camera (an Orbit, orbit.ts) goes about, and which can be unfolded
// flat into the layout the 2D view shows (the shaders do the unfolding, by u_flatten; this moves the camera as it goes so that
// the unfolded layout lands exactly where the 2D view draws it). A cubemap's faces, or a volume's slices, are one above
// another in the image, in the order +X -X +Y -Y +Z -Z for the cube.
abstract class CubeViewMode extends AtlasMode {
	flatten				= 0;					// 0 the cube, 1 unfolded flat; between as it goes
	flattenTarget		= 0;
	protected orbit:	CubeOrbit;
	private gizmo:		Gizmo;
	protected orbInput:	InputLayer;			// (what it has put in the pointer's stack is taken out of it)
	protected animation	= 0;					// the animation frame of the cube turning, or unfolding
	protected id		= 0;					// (an unfolding is superseded by a later one)
	protected half		= float3(1, 1, 1);		// it is the box from -half to half (a volume's need not be a cube)

	constructor(image: Pixels, count: number, values: ValuesInfo|undefined,layout: {columns: number, gap: number}, slices?: Pixels[]) {
		super(image, count, values, layout, slices);
		this.orbit = new CubeOrbit(Mode.canvas, {
			anchor:		(x, y)	=> this.rayHit(x, y) ?? this.orbit.along(x, y, float3(0, 0, 0), 2),
			size:		()		=> 2,
			redraw: 	()		=> this.redraw(),
			dragStart:	()		=> this.stop(),
			contextMenu:(x, y)	=> Mode.openMenu(x, y),
			home:		()		=> this.home(),
			click:		(x, y)	=> this.click(x, y),
		}, (x, y) => this.rayHit(x, y));
		this.gizmo		= new Gizmo(Mode.canvas, this.orbit.gizmoHooks());
		this.orbInput	= Input.on(Mode.canvas).add(this.orbit, Place.view);
	}

	// the camera is the pointer's, as the cube is in 3D and not on its way anywhere
	get turnable(): boolean {
		return mode === this && this.flatten === 0 && this.flattenTarget === 0;
	}

	// (folded, as it starts: the tools are for the faces, not a volume's slices; the camera is put home by the fit a new picture has)
	override activate() {
		this.updatePainting();
	}

	override dispose() {
		this.stop();
		this.gizmo.dispose();
		this.orbInput.remove();
		super.dispose();
	}

	// the slices can be drawn on unfolded (and a cube's faces in 3D too), but not while on the way between
	protected updatePainting() {
		const flat = this.flatten === 1 && this.flatten === this.flattenTarget;
		Mode.toolsEnabled(this.target() !== undefined && flat, flat);	// (slices of values are only looked at)
		this.panInput.enabled = this.flatten === 1 && this.flattenTarget === 1;	// (the 2D view is for the unfolded cube)
		this.orbInput.enabled = this.turnable;
	}

	// Orientation (of the view, as a matrix) in which the unfolded layout is seen face on, matching the 2D view
	protected abstract homeRotation(): float3x3;
	// where the camera is, unfolded
	protected abstract unfoldedPosition(): float3;
	protected abstract drawFlat(): void;
	protected abstract drawSolid(mvp: float4x4): void;

	override fit() {
		if (this.turnable)
			this.orbit.fit();
		else
			this.pan.fit();
	}

	protected stop() {
		cancelAnimationFrame(this.animation);
		this.id++;
	}

	home() {
		this.orbit.fovy = DEFAULT_FOVY;
		this.setView(this.homeRotation(), float3(0, 0, -HOME_DISTANCE));
		this.redraw();
	}

	// the camera from the view's rotation, and where the origin is in it
	protected setView(rotation: float3x3, w: float3) {
		this.orbit.basis	= rotation.transpose();
		this.orbit.eye		= this.orbit.basis.mul(w).neg();
	}

	// where the camera's ray through a point of the window meets the cube
	protected rayHit(clientX: number, clientY: number) {
		const o = this.orbit;
		return intersectRayCube(o.eye, o.basis.mul(o.ray(clientX, clientY)), this.half);
	}

	// Where the camera is (as the view's translation) with the home rotation, for the unfolded layout to land exactly where
	// the 2D view draws it, at its scale and offset. The layout is the plane z=planeZ, 2 world units across `width` atlas
	// texels, with atlas point `centre` on the axis.
	protected flatPosition(centre: {x: number, y: number}, width: number, planeZ: number) {
		const {scale, offset} = this.pan;
		const f = Mode.canvas.height / 2 * this.orbit.fovy;

		const depth			= 2 * f / (width * scale);
		const pixelDeltaX	= offset.x + centre.x * scale - Mode.canvas.width / 2;
		const pixelDeltaY	= Mode.canvas.height / 2 - (offset.y + centre.y * scale);

		return float3(pixelDeltaX * depth / f, pixelDeltaY * depth / f, -depth - this.homeRotation().z.z * planeZ);
	}
	protected screenToFaceUV(face: number, clientX: number, clientY: number) {
		const o = this.orbit, d = o.basis.mul(o.ray(clientX, clientY)), normal = CubeMode.faceNormals[face];
		const axis = normal.x ? 'x' : normal.y ? 'y' : 'z';
		const t = (normal[axis] - o.eye[axis]) / d[axis];
		if (!Number.isFinite(t) || t <= 0)
			return undefined;		// the plane is behind or edge on: where it was
		const uv = CubeMode.faceUV(face, o.eye.add(d.scale(t)));
		return float2(uv.x, uv.y);
	}
	protected faceUVToScreen(face: number, p: float2) {
		const o = this.orbit, m = matmulExt(o.projection(float3(0, 0, 0)), o.toview());
		const mvp = float4x4(m.x, m.y, m.z, m.w);
		const q = CubeMode.facePoint(face, p.x, p.y);
		const clip = mvp.mul(float4(q.x, q.y, q.z, 1));
		return float2((clip.x / clip.w + 1) / 2 * Mode.canvas.width, (1 - clip.y / clip.w) / 2 * Mode.canvas.height);
	}

	// unfolded flat to be seen as a 2D picture (or folded back into the cube, from where it is now)
	unfold(on: boolean) {
		if (on) {
			this.animateFlatten(1, this.unfoldedPosition());
		} else {
			// back to 3D: start from the 2D view as it is now
			if (this.flatten === 1)
				this.setView(this.homeRotation(), this.unfoldedPosition());
			this.animateFlatten(0, float3(0, 0, -HOME_DISTANCE));
		}
		this.updatePainting();
	}

	// a cubemap or volume in 3D, or unfolded flat to be seen as a 2D picture
	foldToggle(): CascadeItem {
		return toggleItem({caption: '3D view', face: svgFace(stackIcon), get: () => this.flattenTarget === 0, set: on => {
			if (!on)
				this.pan.reset();	// as a 2D picture at its full size
			this.unfold(!on);
		}, main: {id: 'fold'}});
	}

	private animateFlatten(target: number, cameraTarget: float3) {
		this.stop();
		this.flattenTarget = target;
		const id		= this.id;
		const flatten0	= this.flatten;
		const o			= this.orbit;
		const start		= unitQuaternion.from3x3(o.basis.transpose());
		const end		= unitQuaternion.from3x3(this.homeRotation());
		const w0		= o.toview().w;
		const startTime	= performance.now();

		const step = (now: number) => {
			if (id !== this.id)
				return;	// superseded
			const t		= Math.min(1, (now - startTime) / FOLD_MS);
			const s		= t * t * (3 - 2 * t);
			this.flatten = t === 1 ? target : flatten0 + (target - flatten0) * s;
			this.setView(unitQuaternion.slerp(start, end, s).to3x3(), lerp(w0, cameraTarget, s));
			this.redraw();
			if (t < 1)
				this.animation = requestAnimationFrame(step);
			else
				this.updatePainting();
		};
		this.animation = requestAnimationFrame(step);
	}

	override redraw() {
		canvas3d.initViewport();
		// (the gizmo is for the cube in 3D, not unfolded)
		this.gizmo.show(this.flatten !== 1);
		if (this.flatten === 1) {
			this.drawFlat();
		} else {
			const o = this.orbit;
			programBG.draw({u_viewport: [Mode.canvas.width, Mode.canvas.height]});
			canvas3d.clear(false, true);
			//gl.clearColor(0.06, 0.06, 0.06, 1);
			this.drawSolid(matmulExt(o.projection(float3(0, 0, 0)), o.toview()));//.flat());
		}
		super.redraw();
	}
}

//-----------------------------------------------------------------------------
// CubeMode
//-----------------------------------------------------------------------------

// Where each face is in an image laid out in one of the usual ways, as cells of a grid (and whether the face is turned
// half way round there), by the shape of the image: one picture to be on every face when it is about square; six faces in a
// row or in a column; a cross, four faces across and three down or three across and four down
function cubeLayout(width: number, height: number) {
	const ratio = width / height;
	type Cell = [col: number, row: number, turned?: boolean];
	const grid = (cols: number, rows: number, cells: Cell[]) => ({cols, rows, cells});
	if (ratio > 0.8 && ratio < 1.25)
		return grid(1, 1, [[0, 0], [0, 0], [0, 0], [0, 0], [0, 0], [0, 0]]);
	if (ratio > 5 && ratio < 7)
		return grid(6, 1, [[0, 0], [1, 0], [2, 0], [3, 0], [4, 0], [5, 0]]);
	if (ratio > 1 / 7 && ratio < 1 / 5)
		return grid(1, 6, [[0, 0], [0, 1], [0, 2], [0, 3], [0, 4], [0, 5]]);
	if (ratio >= 1.25 && ratio < 1.5)
		return grid(4, 3, [[2, 1], [0, 1], [1, 0], [1, 2], [1, 1], [3, 1]]);
	if (ratio > 0.6 && ratio <= 0.8)
		return grid(3, 4, [[2, 1], [0, 1], [1, 0], [1, 2], [1, 1], [1, 3, true]]);
	return undefined;
}

// a canvas with pixels on it
function canvasOf(p: Pixels<4>) {
	const canvas = createElement('canvas', {width: p.width, height: p.height});
	canvas.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(p.data as ArrayLike<number>), p.width, p.height), 0, 0);
	return canvas;
}

// the faces of the picture, one above another, in its own samples (of any channels, bytes or floats; a cell not square is taken
// at the nearest samples); undefined if it is not shaped like a cubemap
function cubeFaces<P extends Pixels<any>>(picture: P): P | undefined {
	const layout = cubeLayout(picture.width, picture.height);
	if (!layout)
		return undefined;
	const cw = Math.floor(picture.width / layout.cols), ch = Math.floor(picture.height / layout.rows);
	const size = Math.min(cw, ch);
	if (size < 1)
		return undefined;

	const n		= picture.channels ?? 4;
	const out	= createPixels(imageType(picture), size, size * 6, n as 1 | 4);
	layout.cells.forEach(([col, row, turned], face) => {
		for (let y = 0; y < size; y++) {
			const sy = row * ch + Math.floor((turned ? size - 1 - y : y) * ch / size);
			for (let x = 0; x < size; x++) {
				const sx	= col * cw + Math.floor((turned ? size - 1 - x : x) * cw / size);
				const from	= (sy * picture.width + sx) * n, to = ((face * size + y) * size + x) * n;
				for (let c = 0; c < n; c++)
					out.data[to + c] = picture.data[from + c];
			}
		}
	});
	return out as P;
}

// what the usual names of a cubemap's faces in its images' names are (in the order +X -X +Y -Y +Z -Z)
const FACE_WORDS: Record<string, number> = Object.fromEntries([
	['px', 'posx', 'right', 'rt'], ['nx', 'negx', 'left', 'lf'], ['py', 'posy', 'top', 'up'],
	['ny', 'negy', 'bottom', 'down', 'dn'], ['pz', 'posz', 'front', 'ft'], ['nz', 'negz', 'back', 'bk'],
].flatMap((words, face) => words.map(w => [w, face])));

// an image as a cubemap: its faces one above another, in the order +X -X +Y -Y +Z -Z
class CubeMode extends CubeViewMode {
	static faceNames	= ['+X', '-X', '+Y', '-Y', '+Z', '-Z'];
	static faceNormals	= [float3(1, 0, 0), float3(-1, 0, 0), float3(0, 1, 0), float3(0, -1, 0), float3(0, 0, 1), float3(0, 0, -1)];


	// a point of a face, from where it is on the face (0 to 1 across, and down, as its pixels are)
	static facePoint(face: number, u: number, v: number) {
		switch (face) {
			case 0:		return float3(1, 1 - 2 * v, 1 - 2 * u);
			case 1:		return float3(-1, 1 - 2 * v, 2 * u - 1);
			case 2:		return float3(2 * u - 1, 1, 2 * v - 1);
			case 3:		return float3(2 * u - 1, -1, 1 - 2 * v);
			case 4:		return float3(2 * u - 1, 1 - 2 * v, 1);
			default:	return float3(1 - 2 * u, 1 - 2 * v, -1);
		}
	}

	// and back: where a point of the plane of a face is on the face (it may be off it)
	static faceUV(face: number, {x, y, z}: float3) {
		switch (face) {
			case 0:		return float2((1 - z) / 2, (1 - y) / 2);
			case 1:		return float2((z + 1) / 2, (1 - y) / 2);
			case 2:		return float2((x + 1) / 2, (z + 1) / 2);
			case 3:		return float2((x + 1) / 2, (1 - z) / 2);
			case 4:		return float2((x + 1) / 2, (1 - y) / 2);
			default:	return float2((1 - x) / 2, (1 - y) / 2);
		}
	}

	face			= 0;						// the face chosen, which the cube is turned to
	private lastUV	= float2(0, 0);
	private pressInput: InputLayer;

	// (the faces are in the atlas, `image`, so that what is drawn on one is in it too, and is what is saved)
	constructor(faces: Pixels, values: ValuesInfo | undefined, private programCube: ShaderProgram, private programCube2D: ShaderProgram) {
		super(faces, 6, values, {columns: 4, gap: 0}, sliceAtlas(faces, 6));
		this.pan.width	= faces.width * 4;		// (the unfolded layout, four faces across and three down)
		this.pan.height	= faces.width * 3;
		this.orbit.environment = true;
		this.setTexture(canvas3d.createTexture(faces.width, faces.width, faces.data, {type: 'cube'}));
		// A press on a face chooses it before the tools have the press, so that a stroke begins on the face it is on: not in the plane of
		// the one chosen before (in 3D, a plane the pointer may not meet at all; unfolded, one it could not cross from to a face not beside
		// it). The cube is not turned to it, as a face chosen otherwise is: it is being drawn on where it is.
		this.pressInput = Input.on(Mode.canvas).add({press: e => {
			const face = e.button === 0 ? this.faceAt(e.clientX, e.clientY)?.face : undefined;
			if (face !== undefined && face !== this.face) {
				this.face = face;
				this.setSlice(this.layers[face]);
			}
			return undefined;
		}}, Place.tools);
	}
	static async create(faces: Pixels, values?: ValuesInfo) {
		return new CubeMode(faces, values, await shader('cube', cubeGeometry), await shader('cube2d'));
	}
	protected override uploadSlice(i: number, image: Pixels, rect?: float2.extent) {
		canvas3d.updateTexture(this.texture!, image.data, image.width, imageChannels(image), rect ?? imageRect(image), i, 'cube');
	}
	override shownBy() {
		return undefined;	// (a cube's face is not drawn into)
	}
	override dispose() {
		this.pressInput.remove();
		super.dispose();
	}
	// A face is carried where it is: on its plane in 3D, or in its place in the unfolded layout
	protected override carriedMvp(i: number, matrix: float3x3) {
		const size = this.image.width;
		if (this.flatten === 1)
			return super.carriedMvp(i, matrix);
		// (face pixels to the cube, as the faces' points go: affine, so that the homography's divisor carries through)
		const o = this.orbit, m = matmulExt(o.projection(float3(0, 0, 0)), o.toview());
		const p0 = CubeMode.facePoint(i, 0, 0), pu = CubeMode.facePoint(i, 1, 0).sub(p0).scale(1 / size), pv = CubeMode.facePoint(i, 0, 1).sub(p0).scale(1 / size);
		const onFace = float4x4(float4(pu.x, pu.y, pu.z, 0), float4(pv.x, pv.y, pv.z, 0), float4(0, 0, 0, 0), float4(p0.x, p0.y, p0.z, 1));
		const carried = float4x4(
			float4(matrix.x.x, matrix.x.y, 0, matrix.x.z),
			float4(matrix.y.x, matrix.y.y, 0, matrix.y.z),
			float4(0, 0, 1, 0),
			float4(matrix.z.x, matrix.z.y, 0, matrix.z.z)
		);
		return float4x4(m.x, m.y, m.z, m.w).matmul(onFace).matmul(carried) as float4x4;
	}

	protected override updatePainting() {
		Mode.toolsEnabled(true);
		this.panInput.enabled	= this.flatten === 1 && this.flattenTarget === 1;	// (the 2D view is for the unfolded cube)
		this.orbInput.enabled	= this.turnable;
	}

	protected homeRotation() {
		return float3x3.identity();		// (the cube unfolds around its +Z face)
	}
	protected unfoldedPosition() {
		return this.flatPosition({x: this.image!.width * 1.5, y: this.image!.width * 1.5}, this.image!.width, 1);
	}

	protected drawFlat() {
		canvas3d.bindTextureCube(this.texture ?? null);
		this.programCube2D.draw({
			...this.values.uniforms(this.image!),
			u_texture:	0,
			u_size:		this.image!.width,
			u_viewport:	[Mode.canvas.width, Mode.canvas.height],
			u_scale:	this.pan.scale,
			u_offset:	[this.pan.offset.x, this.pan.offset.y],
			u_layer:	this.face,
		});
	}
	protected drawSolid(mvp: float4x4) {
		canvas3d.bindTextureCube(this.texture ?? null);
		this.programCube.draw({
			...this.values.uniforms(this.image!),
			u_texture: 	0,
			u_size:    	this.image!.width,
			u_mvp:		mvp.flat(),
			u_flatten: 	this.flatten,
			u_layer:	this.face,
		});
	}

	// the cube turned (by the shortest way) until a face looks at the camera
	selectFace(face: number) {
		this.face = face;
		this.setSlice(this.layers[face]);
		if (this.flatten !== 0 || this.flattenTarget !== 0)
			return;		// unfolded, the faces are all in view
		this.stop();
		// the camera's back axis is to be the face's normal, to look at it from outside; or against it, from inside
		const o = this.orbit, from = o.basis.z, to = o.distance < ENTER_DISTANCE / 2 ? CubeMode.faceNormals[face].neg() : CubeMode.faceNormals[face];
		const angle = Math.acos(Math.max(-1, Math.min(1, from.dot(to))));
		if (angle < 1e-4)
			return;
		let axis = from.cross(to);
		axis = axis.len() < 1e-6
			? (Math.abs(from.y) < 0.9 ? float3(0, 1, 0) : float3(1, 0, 0))	// facing away: any axis will do
			: normalise(axis);
		const start = performance.now();
		let done = 0;
		const id = this.id;
		const ease = (p: number) => p * p * (3 - 2 * p);
		const step = (time: number) => {
			if (id !== this.id)
				return;
			const p = Math.min(1, (time - start) / TURN_MS), at = ease(p);
			const r = float3.rotate(axis, angle * (at - done));
			done = at;
			o.basis = r.matmul(o.basis);
			o.eye = r.mul(o.eye);
			this.redraw();
			if (p < 1)
				this.animation = requestAnimationFrame(step);
		};
		this.animation = requestAnimationFrame(step);
	}

	// the chosen face to be the one pressed on, when unfolded (in 3D it is the face drawn on, and the others turn the cube)
	override click(clientX: number, clientY: number) {
		const face = this.faceAt(clientX, clientY)?.face;
		if (face !== undefined)
			this.selectFace(face);
	}

	// the faces' places in the unfolded layout
	override cell(i: number) {
		const w = this.image.width;
		return float2(UNFOLDED[i].x * w, UNFOLDED[i].y * w);
	}

	// the face under the pointer, if any
	faceAt(clientX: number, clientY: number) {
		if (this.flatten === 1) {
			const p = this.pan.toImage(clientX, clientY);
			const w = this.image.width;
			const face = UNFOLDED.findIndex(c => Math.floor(p.x / w) === c.x && Math.floor(p.y / w) === c.y);
			return face >= 0 ? {face, u: (p.x % w) / w, v: (p.y % w) / w} : undefined;
		} else if (this.flatten === 0) {
			const p = this.rayHit(clientX, clientY);
			return p && cubeDirectionToFaceUV(p);
		}
	}

	// A point of the plane of face `from` (in its pixels, and it may be off the face) as it is seen from the middle of the cube on
	// the plane of face `to`, and how much longer a length there is on it; nothing if the point is not in front of that face
	private onFace(from: number, p: float2, to: number) {
		const w = this.image.width, q = CubeMode.facePoint(from, p.x / w, p.y / w), d = q.dot(CubeMode.faceNormals[to]);
		if (d < 1e-3)
			return undefined;
		const uv = CubeMode.faceUV(to, q.scale(1 / d));
		return {p: float2(uv.x * w, uv.y * w), scale: 1 / d};
	}

	// A stroke goes on to the face the pointer has come to, which is the one chosen then (`last` is where the stroke was, on the old one)
	// Whether a stroke on the chosen face goes on to this one, which it is drawn joined to: in 3D any (the cube's faces are all there as
	// they are), unfolded one whose cell is beside its own (in the cross, two faces side by side are joined along that edge; any other
	// is apart from it, and what was drawn on it would not be where the brush is)
	private joined(face: number) {
		const a = UNFOLDED[this.face], b = UNFOLDED[face];
		return this.flatten !== 1 || Math.abs(a.x - b.x) + Math.abs(a.y - b.y) === 1;
	}

	// The stroke goes on to the face the pointer is over, if it is joined to this one (one reached across a gap is not: the stroke would
	// jump to where the pointer is on it; it goes on in this one's plane instead, spilling only onto the faces joined to it)
	crossTo(clientX: number, clientY: number, last: float2) {
		let to = this.faceAt(clientX, clientY);
		if (to === undefined || to.face === this.face)
			return undefined;
		if (!this.joined(to.face))
			return undefined;
		const carried = this.onFace(this.face, last, to.face);
		this.face = to.face;
		this.setSlice(this.layers[to.face]);
		return carried?.p ?? this.toImage(clientX, clientY);
	}

	// What a stroke on the chosen face does on the others: its brush goes past an edge, where it is on the face beyond
	adjoining(p: float2, q: float2, size: number) {
		const w = this.image.width, spill: {image: Pixels, p: float2, q: float2, size: number}[] = [];
		for (let to = 0; to < 6; ++to) {
			if (to === this.face || !this.joined(to))
				continue;
			const a = this.onFace(this.face, p, to), b = this.onFace(this.face, q, to);
			if (!a || !b)
				continue;
			const s = size * Math.max(a.scale, b.scale), reach = s / 2 + 1;
			if (Math.max(a.p.x, b.p.x) < -reach || Math.min(a.p.x, b.p.x) > w + reach || Math.max(a.p.y, b.p.y) < -reach || Math.min(a.p.y, b.p.y) > w + reach)
				continue;
			spill.push({image: this.layers[to], p: a.p, q: b.p, size: s});
		}
		return spill;
	}

	// how the tools see the cube: the chosen face, turned in 3D or unfolded flat; the 2D view when it is on its way between
	override toImage(clientX: number, clientY: number) {
		if (this.flatten === 1)
			return super.toImage(clientX, clientY);
		if (this.flatten === 0) {
			const r = this.screenToFaceUV(this.face, clientX, clientY);
			if (r !== undefined)
				this.lastUV = r;
		}
		return this.lastUV.scale(this.image!.width);
	}
	override toScreen(p: float2) {
		if (this.flatten === 1)
			return super.toScreen(p);
		return this.faceUVToScreen(this.face, p.scale(1 / this.image.width));
	}
	override pixelSize() {
		if (this.flatten === 1)
			return super.pixelSize();
		const a = this.faceUVToScreen(this.face, this.lastUV), b = this.faceUVToScreen(this.face, this.lastUV.add(float2(1 / this.image.width, 0)));
		return 1 / Math.max(1e-3, b.sub(a).len());
	}

	override tooltip(clientX: number, clientY: number) {
		if (this.flatten !== 0)
			return undefined;
		const point = this.rayHit(clientX, clientY);
		if (!point)
			return undefined;
		const uv = cubeDirectionToFaceUV(point);
		const x = clampDimension(uv.u, this.image.width), y = clampDimension(uv.v, this.image.width);
		const colour = asRGBA(getPixel(this.image, x, y + uv.face * this.image.width));
		return colour && `Cube ${CubeMode.faceNames[uv.face]} ${x},${y} — R:${colour.r} G:${colour.g} B:${colour.b} A:${colour.a}`;
	}

	override menu() {
		return [
			...super.menu(),
			layerChooser('Face',
				() => [0, 1, 2, 3, 4, 5],
				() => this.face,
				face => this.selectFace(face),
				i => `Face ${CubeMode.faceNames[i]}`,
				stripFaces(i => thumbnail(colourPixels(this.layers[i]), THUMB_SIZE)),
				() => undefined,
				() => {},
				undefined,
				[],
				false
			),
			viewItem(() => [this.foldToggle()])
		];
	}

	// Images dropped on the cube (or pasted) are its faces:
	// - one laid out as a cubemap (a strip of six, or a cross) is all of them
	// - images named for faces (sky_px, posx, right, ...) are those faces
	// - otherwise they are the face dropped on and the ones after it in turn (from the face chosen, if not dropped on one, or the cube is
	//   unfolded, or they were pasted)
	// each scaled to the face's size; all of it one edit
	override async put(all: Put[], label?: string, at?: float2) {
		const items = all.filter(isImage);
		// (images are of bytes of colour, which are put in a cube of those)
		if (!items.length || this.image.channels === 1 || !(this.image.data instanceof Uint8Array || this.image.data instanceof Uint8ClampedArray))
			return;
		const atlas = this.image, width = atlas.width, size = width * width * 4;
		const hit	= at && this.flatten === 0 ? this.rayHit(at.x, at.y) : undefined;
		const first	= hit ? cubeDirectionToFaceUV(hit).face : this.face;

		// which face each picture is (one with its own six faces is cut into them, one above another)
		const scaled = (from: CanvasImageSource, sx: number, sy: number, sw: number, sh: number) => {
			const ctx = createElement('canvas', {width, height: width}).getContext('2d')!;
			ctx.drawImage(from, sx, sy, sw, sh, 0, 0, width, width);
			return ctx.getImageData(0, 0, width, width).data;
		};
		const p0		= items[0].pixels;
		const layout	= items.length === 1 && cubeLayout(p0.width, p0.height);
		const six		= layout && layout.cols * layout.rows > 1 ? cubeFaces(p0 as Pixels<4>) : undefined;
		// (by their names only if every one names a face, and no two the same one)
		const named		= items.slice(0, 6).map(it => CubeMode.faceNamed(it.name));
		const byName	= named.every((f, j) => f !== undefined && named.indexOf(f) === j);
		const faces: {face: number, data: Uint8ClampedArray}[] = six
			? Array.from({length: 6}, (_, face) => ({face, data: scaled(canvasOf(six), 0, face * six.width, six.width, six.width)}))
			: items.slice(0, 6).map((it, i) => ({face: byName ? named[i]! : (first + i) % 6, data: scaled(canvasOf(it.pixels), 0, 0, it.pixels.width, it.pixels.height)}));

		const before	= atlas.data.slice(), after = atlas.data.slice();
		for (const {face, data} of faces)
			after.set(data, face * size);
		const set	= (data: Pixels<4>['data']) => () => {
			atlas.data.set(data);
			this.setTexture(canvas3d.createTexture(width, width, atlas.data, {type: 'cube'}));
			this.redraw();
		};
		set(after)();
		this.face = faces[0].face;
		this.setSlice(this.layers[this.face]);
		Mode.history.change(label ?? (faces.length === 1 ? `Set Face ${CubeMode.faceNames[faces[0].face]}` : 'Set Faces'), set, before, after);
	}

	// the face an image's name says it is, by the usual names (the last word of the name that is one): px nx..., posx negx..., right left
	// top bottom front back (front is +Z, as the cross has it in the middle)
	static faceNamed(name: string) {
		const words = name.toLowerCase().split(/[^a-z]+/).filter(w => w).reverse();
		for (const w of words) {
			const face = FACE_WORDS[w];
			if (face !== undefined)
				return face;
		}
		return undefined;
	}

	override raw(type: string) {
		if (!type || type === 'image/x-rgba')
			return makeRawImage(this.image, {type: 'cube', depth: 6, values: this.values.info()});
		return getImageData(this.values.toRGBA(this.image), type);
	}
}

//-----------------------------------------------------------------------------
// Volume Mode
//-----------------------------------------------------------------------------

// A volume, which is looked at in 3D and drawn on unfolded, its slices one above another (they are in the image, so what is drawn on one is in it too).
// In 3D it is a box of its voxels' proportions: deeper or shallower as its slices are further apart than its pixels (a scan's often are).
// A volume of one channel of values (a scan's) is grey through a window and is not drawn on; a CT scan's voxels can be coloured in 3D
// by what they are of.
class VolumeMode extends CubeViewMode {
	spheres		= false;
	opacity		= 1;
	near		= 0;

	constructor(volume: Pixels, depth: number, private spacing: [number, number, number] | undefined, values: ValuesInfo | undefined, private program3D: ShaderProgram, private program3D2D: ShaderProgram) {
		super(volume, depth, values, gridLayout(depth, volume.width, volume.height / depth), sliceAtlas(volume, depth));
		// (linear, as the 3D view's rays sample it between voxels; the 2D view's at their centres)
		this.setTexture(canvas3d.createTexture(volume.width, this.sliceHeight, volume.data, {type: 'volume', depth, mag: 'linear'}));
		// (the pixels are kept square, as the 2D view draws them, so the unfolded slices land on it)
		const size = float3(volume.width, this.sliceHeight, depth * (spacing ? spacing[2] / spacing[0] : 1));
		this.half = size.scale(1 / Math.max(size.x, size.y, size.z));
	}
	protected override uploadSlice(i: number, image: Pixels, rect?: float2.extent) {
		canvas3d.updateTexture(this.texture!, image.data, image.width, imageChannels(image), rect ?? imageRect(image), i, 'volume');
	}
	static async create(volume: Pixels, depth: number, spacing?: [number, number, number], values?: ValuesInfo) {
		return new VolumeMode(volume, depth, spacing, values, await shader('3d'/*, cubeGeometry*/), await shader('3d2d'));
	}
	// A volume unfolds with slice 0 at the top and image rows running down the screen, so it faces the camera with a half
	// turn about x (slice 0 in front, image upright)
	protected homeRotation() {
		return float3x3(float3(1, 0, 0), float3(0, -1, 0), float3(0, 0, -1));
	}
	protected unfoldedPosition() {
		return this.flatPosition({x: this.pan.width / 2, y: this.pan.height / 2}, this.image.width / this.half.x, 0);
	}

	// (the view's uniforms first, as it may bind a texture of its own: unit 0 last, as it is the one left active)
	protected drawFlat() {
		canvas3d.bindTexture3D(this.texture ?? null);
		this.program3D2D.draw({
			u_texture:	0,
			...this.values.uniforms(this.image),
			u_size:		[this.image.width, this.sliceHeight, this.count],
			u_columns:	this.columns,
			u_gap:		this.gap,
			u_viewport:	[Mode.canvas.width, Mode.canvas.height],
			u_scale:	this.pan.scale,
			u_offset:	[this.pan.offset.x, this.pan.offset.y],
			u_layer:	this.index,
		});
	}
	protected drawSolid(mvp: float4x4) {
		const o		= this.orbit;
		const size	= float3(this.image.width, this.sliceHeight, this.count);
		// The near clip: the camera's near plane, which the shader's rays start from, moved from the bounding sphere's near side
		// (0: off, so just in front of the camera) to its far side
		const radius = this.half.len(), eps = radius * 1e-3;
		const near = this.near ? Math.max(eps, o.distance - radius + this.near / 100 * 2 * radius) : eps;
		mvp = matmulExt(o.projection(float3(0, 0, 0), near), o.toview());

		canvas3d.bindTexture3D(this.texture ?? null);
		this.program3D.draw({
			u_texture: 	0,
			...this.values.uniforms(this.image),
			u_mvp:		mvp.flat(),
			u_origin:	o.eye._values,
			u_opacity:	this.opacity,
			u_size:		size._values,
			u_half:		this.half._values,
			u_light:	o.basis.z._values, // direction towards the light: a headlight, from the camera
			u_flatten: 	this.flatten,
			u_columns:	this.columns,
			u_gap:		this.gap,
			u_spheres:	this.spheres,
		});
	}

	override tooltip(clientX: number, clientY: number) {
		let voxel: number[] | undefined;
		if (this.flatten === 1) {
			const p = this.pan.toImage(clientX, clientY), slice = this.sliceAt(p);
			voxel = slice === undefined ? undefined : [Math.floor(p.x - this.cell(slice).x), Math.floor(p.y - this.cell(slice).y), slice];
		} else if (this.flatten === 0) {
			voxel = this.seenAt(clientX, clientY);
		}
		if (!voxel)
			return undefined;
		const [x, y, z] = voxel, colour = asRGBA(getPixel(this.image, x, y + z * this.sliceHeight));
		return colour && `Pixel ${x},${y},${z} — ${this.values.text(colour)}`;
	}
	// The voxel under the pointer in 3D: the first along its ray, from where it comes into the box, by which what is behind
	// is more hidden than seen; none if it all is seen through
	private seenAt(clientX: number, clientY: number) {
		const o = this.orbit, dir = o.basis.mul(o.ray(clientX, clientY)), hit = intersectRayCube(o.eye, dir, this.half);
		if (!hit)
			return undefined;

		const opacityAt: (i: number)=> number = this.values instanceof GreyValues
			? i => (this.values as GreyValues).at(this.image, i)
			: i => this.image.data[i * 4 + 3] / 255;

		// in voxels (the box from -half to half is 0 to size), half a voxel a step
		const size = [this.image.width, this.sliceHeight, this.count], half = [this.half.x, this.half.y, this.half.z];
		const p = [hit.x, hit.y, hit.z].map((v, i) => (v / half[i] + 1) / 2 * size[i]);
		const d = [dir.x, dir.y, dir.z].map((v, i) => v / half[i] / 2 * size[i]), step = 0.5 / Math.hypot(...d);
		for (let seen = 0; ; p.forEach((v, i) => p[i] = v + d[i] * step)) {
			const [x, y, z] = p.map((v, i) => Math.min(Math.floor(v), size[i] - 1));	// (the far faces are the last voxels')
			if (x < 0 || y < 0 || z < 0 || p.some((v, i) => v > size[i]))
				return undefined;
			seen += (1 - seen) * (1 - Math.max(1 - opacityAt((z * size[1] + y) * size[0] + x) * this.opacity, 0) ** 0.5);
			if (seen >= 0.5)
				return [x, y, z];
		}
	}

	override menu() {
		return [
			...super.menu(),
			viewItem(() => [
				this.foldToggle(),
				toggleItem({caption: 'Spheres', face: valueFace('Sph', ''), get: () => this.spheres, set: on => {
					this.spheres = on;
					this.redraw();
				}}),
				...(this.flatten ? [] : [
					sliderItem({caption: 'Opacity', label: 'Opa', min:0, max: 1, resolution: 0, markers: 11, format: v => v.toFixed(2), get: () => this.opacity, set: o => {
						this.opacity = o;
						this.redraw();
					}}),
					sliderItem({label: 'near', caption:	'Near clip', min: 0, max: 100, resolution: 0, markers: 11, format: v => v ? `${Math.round(v)}%` : 'off',
						get:		() => this.near, set: s => {this.near = s; this.redraw(); },
					})
					
				]),
			])
		];
	}
	// (a volume of values as it is: written as a file the canvas makes, as it is seen)
	override raw(type: string) {
		if (!type || type === 'image/x-rgba')
			return makeRawImage(this.image, {type: '3d', depth: this.count, values: this.values.info(), spacing: this.spacing});
		return getImageData(this.values.toRGBA(this.image), type);
	}
}

//-----------------------------------------------------------------------------
// dropped images
//-----------------------------------------------------------------------------

// images dropped on a picture with layers become layers above the current one;
// on a plain image, they make it one with layers (it is the background);
// on an array they are added to it as slices; on a cube, the first is a face. All of it one edit.
const dropTarget	= $('bitmap-stage');
const hasFiles		= (e: DragEvent) => !!e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files');
dropTarget.addEventListener('dragover', e => {
	if (hasFiles(e)) {
		e.preventDefault();
		dropTarget.classList.add('dropping');
	}
});
dropTarget.addEventListener('dragleave', e => {
	if (e.target === dropTarget)
		dropTarget.classList.remove('dropping');
});
dropTarget.addEventListener('drop', async e => {
	dropTarget.classList.remove('dropping');
	if (hasFiles(e)) {
		e.preventDefault();

		const items: Dropped[] = [];
		for (const file of e.dataTransfer!.files) {
			if (file.type.startsWith('image/')) {
				try {
					items.push({kind: 'image', name: file.name.replace(/\.[^.]*$/, ''), pixels: bitmapToImage(await createImageBitmap(file))});
				} catch {
					// not an image the browser can read
				}
			}
		}
		if (items.length)
			await mode.put?.(items, undefined, float2(e.clientX, e.clientY));
	}
});

//-----------------------------------------------------------------------------
// messages
//-----------------------------------------------------------------------------

// A new picture, in a mode made for it, replaces the one there is (and what was done to that: it is not undone)
async function load(made: Promise<Mode>, guides?: psd.Guide[], channels?: readonly KeptChannel[]) {
	const next = await made;
	Mode.reset(guides, channels);
	Mode.enter(next);
	next.fit();
	next.redraw();
}

// a picture as bytes of colour, for a mode that has only those (grey through the window its file gives, else all its values; deeper
// colour made bytes, and sRGB if it is linear)
function colourOf(image: Pixels, values?: ValuesInfo) {
	return valuesOf(image, values).toRGBA(image);
}

window.addEventListener('message', async event => {
	if (handleResult(event.data))
		return;

	const message = event.data as MessageIn | RpcMessage<MessageInRpc>;

	switch (message.command) {
		case 'loadTexture': {
			const bitmap = await createImageBitmap(new Blob([message.data], {type: message.mimeType}));
			await load(ImageMode.create(bitmapToImage(bitmap)));
			break;
		}
		case 'load': {
			// (in the mode for its type: cubes, arrays and pictures with layers are of colour)
			const raw = 'mips' in message.image ? await fromBlocks(message.image) : 'colour' in message.image ? await fromPlanar(message.image) : message.image;
			// (a picture its file says is turned or flipped is shown so: the pixels saved are as shown, which is orientation 1)
			let image = receivedPixels(raw);
			if ('orientation' in message.image && !raw.layers?.length && !raw.depth && (raw.type ?? '2d') === '2d') {
				const orientation = message.image.orientation!;
				if (orientation > 1 && orientation <= 8) {
					// (5..8 are 1..4 after a transpose, which runs the picture's x down; of 1..4, which way it is flipped: none, x, both, y)
					const flips = (orientation - 1) & 3;
					image = simpleTransform(image, orientation > 4, flips === 1 || flips === 2, flips >= 2);
				}
			}
			switch (raw.type ?? '2d') {
				case 'cube':
					await load(CubeMode.create(image, raw.values));
					break;
				case '2d-array':
					await load(ArrayMode.create(image, raw.depth ?? 1, raw.values));
					break;
				case '3d':
					await load(VolumeMode.create(image, raw.depth ?? 1, raw.spacing, raw.values));
					break;
				default:
					// (a picture of layers keeps floats of colour; grey ones are made colour)
					await load(raw.layers?.length ? LayeredMode.create(image.channels === 1 ? colourOf(image, raw.values) : image, raw.layers, raw.values) : ImageMode.create(image, raw.values), raw.guides,
						raw.keptChannels?.map(c => keptChannel(c, image.width, image.height)));
			}
			break;
		}

		case 'imageOp':
			if (!await mode.run(message.op, message.params))
				postMessage({command: 'error', message: 'That is not available here.'});
			break;

		case 'undo':
			Mode.history.undo();
			break;

		case 'redo':
			Mode.history.redo();
			break;

		case 'fitToWindow':
			mode.fit();
			mode.redraw();
			break;

		case 'cascadeOptions':
			Mode.menu.setOptions(message);
			break;
				

		//RPC cases

		case 'getTexture': {
			const result = mode.raw(message.type);
			if (result && 'data' in result) {
				sendResult(message.requestId, result);
				break;
				
			} else {
				const blob = await result;
				if (blob) {
					sendResult(message.requestId, await blob.arrayBuffer());
					break;
				}
			}
			sendResult(message.requestId);
			break;
		}

		case 'getBlocks': {
			const raw = mode.raw('image/x-rgba');
			try {
				sendResult(message.requestId, raw && 'data' in raw ? await toBlocks(raw, message.format, message.levels) : undefined);
			} catch (e) {
				postMessage({command: 'error', message: e instanceof Error ? e.message : String(e)});
				sendResult(message.requestId);
			}
			break;
		}
	}

});

(async () => {
	await loadPrograms();
	//resizeCanvas();
	postMessage({command: 'ready'});
})();
