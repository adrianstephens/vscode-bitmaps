import { handleResult, sendResult, RpcMessage, createElement, $ } from '@isopodlabs/vscode_utils/webview/shared.js';
import { float2, float3, float3x3, float4, float4x4, normalise, lerp, orthonormalise, matmulExt } from '@isopodlabs/maths/vector';
import { unitQuaternion } from '@isopodlabs/maths/quaternion';
import type { psd } from '@isopodlabs/binary_bitmaps';

import { ShaderProgram, cubeGeometry, bitmapToImage, getImageData, getPixel, Pixels, createPixels, imageRect, imageSize, resizePixels, dupPixels, sampleMax, imageType, PixelStorage } from '../common/opengl.js';
import { RGBA, asRGBA, greyRGBA, clamp, luma, loadRGBA, linearise, srgbEncode } from '../common/colour.js';
import { Selection } from './bitmapSelection.js';
import { type TransformSession } from './transform.js';
import { SheetFan, SheetFanHost, Placement } from './sheetfan.js';
import { type CascadeOptions, CascadeItem, CascadeDrag, toggleItem, sliderItem, choiceItem, svgFace, valueFace, swatchFace, reversedDrag, icons as cascadeIcons } from '../common/cascade.js';
import { canvas3d, shader, warpPixels, warpSelected, liftSelection, drawQuad, thumbnail, bytePixels, greyToColour } from './raster.js';
import { carriedBounds, shiftCarry, planar, transformIcons } from '../common/transformbox.js';
import { Orbit, OrbitHooks, DEFAULT_FOVY } from '../common/orbit.js';
import { Gizmo } from '../common/gizmo.js';
import { Input, Place, InputLayer } from '../common/navigate.js';
import { type Put, isImage, AtlasMode, sliceAtlas, programBG, programLayer, loadPrograms, postMessage, planeMvp, flatView, menuIcon, Mode, View, PictureMode, layerChooser, mode, viewItem, receivedPixels, type SentPixels, type ValuesInfo, BYTES } from './modes.js';
import { LayeredMode, viewToggle, stackIcon } from './layers/layers.js';

export {type SentPixels, type ValuesInfo}
//import { upscale, upscaleItem } from '../neural.js';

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
	vectorMaskDensity?:	number;		// the vector mask's (which is in the blocks): 0..255
	vectorMaskFeather?:	number;		// in pixels
};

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
};

function makeRawImage(image: Pixels, about: Pick<RawImage, 'type' | 'depth' | 'values' | 'spacing'>): RawImage {
	const {width, height} = image, data = image.data.slice();
	return {
		...image.channels === 1 ? {data, width, height, channels: 1} as const : {data, width, height},
		...about,
		guides: Mode.guides.list.map(g => ({...g}))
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

export type shaderType = 'bg'|'2d'|'array2d'|'3d'|'3d2d'|'cube'|'cube2d'|'layer'|'composite'|'planes'|'warp'|'blur'|'levels'|'convolve'|'flatten'|'ink'|'effect'|'textwarp'|'gradient'|'mix'|'glass';
export type MessageOut =
	| {command: 'ready'}
	| {command: 'error', message: string}
	| {command: 'getShaders', type: shaderType, requestId: number}//result: {vert: string, frag: string}};
	| {command: 'saveSvg', text: string}	// markup to be saved as a file and opened in the SVG editor
	| {command: 'installedFonts', requestId: number}	//result: InstalledFont[] (family, style and PostScript name of each font the machine has)
	| {command: 'model', name: 'sam-encoder' | 'sam-decoder' | 'lama' | 'esrgan' | `style-${'mosaic' | 'candy' | 'rain-princess' | 'udnie' | 'pointilism'}` | 'adain-vgg' | 'adain-decoder', requestId: number}	//result: ArrayBuffer (the network's ONNX file, which the extension fetches the first time)
	| {command: 'loadFonts', families: string[], requestId: number}	//result: ({hrefs: string[], faces: {weight: number, italic: boolean}[]} | undefined)[] (for each family, the stylesheets that make it usable by the page and its faces, which with no stylesheets it asks for as data (fontData); none for one it draws by name)
	| {command: 'fontData', family: string, bold: boolean, italic: boolean, text: string, requestId: number}	//result: ArrayBuffer | undefined (the font file of a family the page does not draw by name, in a face, with at least the characters of `text`)
	| {command: 'glyphOutlines', runs: GlyphRun[], requestId: number}	//result: {curve: curveVertex[], missing: number} (the text as contours of cubics, in the runs' units)
	| {command: 'edited', label: string};	// the image has been changed, undoably

export type MessageIn =
	| {command: 'load', image: RawImage}
	| {command: 'loadTexture', data: ArrayBuffer, mimeType: string}
	| {command: 'imageOp', op: string, params?: Record<string, any>}	// do a whole-image editing operation, or one to the layers
	| {command: 'undo'}
	| {command: 'redo'}
	| {command: 'fitToWindow'}
	| {command: 'cascadeOptions'} & CascadeOptions;

export type MessageRpc =
	// The image as a file of the given type, which a canvas can write (PNG, JPEG); or, for RAW_IMAGE, its raw pixels,
	// for the extension to write as whatever else it likes
	| {command: 'getTexture', type: string, result: ArrayBuffer | RawImage}


//-----------------------------------------------------------------------------
// views
//-----------------------------------------------------------------------------

// colour in floats, 0..1 (16 bits)
class FloatView extends View {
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
class HdrView extends FloatView {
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

// the windows radiologists look at a CT scan through: [level, width] in Hounsfield units
const HU_WINDOWS: Record<string, [number, number]> = {
	'Soft tissue': [40, 400],
	Lung:	[-600, 1500],
	Bone:	[400, 1800],
	Brain:	[40, 80],
};

// A picture of one channel of values: seen through a window (its min black and its max white, so the other way about when min > max),
// in the values' own units; with the least and most of them (`range`), which the menu's sliders span. A colour is put in as the value
// its grey is seen as, unless a value was taken (by the eyedropper) or set
export class GreyView extends View implements ValuesInfo {
	measured?:		boolean;
	window:			{min: number, max: number};
	range:			{min: number, max: number};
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
	// value i, as the grey (0..1) it is seen as
	at(image: Pixels, i: number) {
		return clamp((image.data[i] - this.window.min) / (this.window.max - this.window.min), 0, 1);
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
		const scale = 1 / sampleMax(image);
		return {...super.uniforms(image), u_grey: true, u_window: [this.window.min * scale, this.window.max * scale]};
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

// Hounsfield units (a CT scan's), which a colour map colours (in 3D by it, flat as a tint of the grey): its texture is made when the
// shaders are first told of it, on unit 2 (and made again if it was given back, as a view may outlast a mode)
export class HUGreyView extends GreyView {
	colourMap				= 'none';		// one of COLOUR_MAPS, or none
	private clear			= HU_MIN;		// the colour map is clear up to this value (3D skips those voxels)
	private colourData?:	Float32Array<ArrayBuffer>;		// (whose opacities say which voxel the pointer is on)
	private colours?:		WebGLTexture;

	constructor(image: Pixels, values?: ValuesInfo) {
		super(image, values);
		this.setColourMap('tissue');
	}
	private setColourMap(map: string) {
		this.colourMap = map;
		this.dispose();
		const points	= COLOUR_MAPS[map]?.points;
		this.colourData = points && colourMapData(points);
		this.clear		= points?.[points.findIndex(p => p[4] > 0) - 1]?.[0] ?? HU_MIN;
	}
	override uniforms(image: Pixels) {
		if (this.colourData)
			canvas3d.bindTexture2D(this.colours ??= canvas3d.createTexture(HU_RANGE, 1, this.colourData, {format: 'rgba16f', min: 'linear', mag: 'linear'}), 2);
		return {...super.uniforms(image), u_mapped: !!this.colourData, u_colours: 2, u_hu: [HU_MIN, HU_RANGE], u_clear: this.clear};
	}

	// the window's items: a radiologist's (for Hounsfield units), and its level and width
	override items(changed: () => void): CascadeItem[] {
		const named = () => Object.entries(HU_WINDOWS).find(([, [level, width]]) => level === this.level && width === this.width)?.[0] ?? 'other';
		return [
			choiceItem({caption: 'Window', get: named, set: name => {
				const window = HU_WINDOWS[name];
				if (window) {
					this.setWindow(...window);
					changed();
				}
			}}, [
				...Object.entries(HU_WINDOWS).map(([name, [level, width]]) => ({value: name, face: valueFace(name.slice(0, 4), ''), caption: `${name} (level ${level}, width ${width})`})),
				{value: 'other', face: valueFace('Win', ''), caption: 'Its own level and width'},
			]),
			choiceItem({caption: 'Colours', get: () => this.colourMap, set: map => {
				this.setColourMap(map);
				changed();
			}}, [
				{value: 'none', face: valueFace('Grey', ''), caption: 'Grey, as the slices are'},
				...Object.entries(COLOUR_MAPS).map(([value, m]) => ({value, face: colourMapFace(m.points), caption: m.caption})),
			]),
			...super.items(changed)
		];
	}
	// (as opaque as its colour, through the map)
	override at(image: Pixels, i: number) {
		return this.colourData ? this.colourData[clamp(Math.round(image.data[i]) - HU_MIN, 0, HU_RANGE - 1) * 4 + 3] : super.at(image, i);
	}
	override dispose() {
		if (this.colours)
			canvas3d.deleteTexture(this.colours);
		this.colours = undefined;
	}
}

export function viewOf(image: Pixels, values?: ValuesInfo): View {
	return image.channels === 1 ? (values?.units === 'HU' ? new HUGreyView(image, values) : new GreyView(image, values))
		: values?.linear ? new HdrView
		: image.data instanceof Float32Array ? new FloatView
		: BYTES;
}

// a picture as bytes of colour, for a mode that has only those (grey through the window its file gives, else all its values; deeper
// colour made bytes, and sRGB if it is linear)
function colourOf(image: Pixels, values?: ValuesInfo) {
	return viewOf(image, values).toRGBA(image);
}

//-----------------------------------------------------------------------------
// ImageMode
//-----------------------------------------------------------------------------

// a plain image: of colour (bytes, or floats: 16 bits, or linear light seen through View's exposure), or of one channel of values (seen
// through a window, which the menu moves; the tools draw values on it)
class ImageMode extends PictureMode<Pixels> {
	constructor(image: Pixels, program2D: ShaderProgram, override view: View) {
		super(image, program2D);
		this.setTexture(canvas3d.createTextureFromImage(image));
	}

	override menu() {
		const runItem = (id: string, icon: string, caption: string): CascadeItem => ({
			id,
			face:		() => svgFace(icon),
			caption:	() => caption,
			select:		() => (this.run(id), true)
		});

		return [...super.menu(), ...this.transformer.menu([
			this.transformer.item('transform-image', cascadeIcons.transform, 'Free Transform (Enter applies, Esc cancels)', () => this.beginTransform()),
			runItem('flipHorizontal',		transformIcons.flipH, 'Flip Horizontal'), 				
			runItem('flipVertical',			transformIcons.flipV, 'Flip Vertical'), 					
			runItem('rotateClockwise',		transformIcons.rotateCW, 'Rotate 90° Clockwise'), 		
			runItem('rotateAnticlockwise',	transformIcons.rotateACW, 'Rotate 90° Anticlockwise'), 	
			runItem('crop',					'<path d="M4.5 1.5v10h10M1.5 4.5h10v10"/>', 'Crop to Selection'),
			//upscaleItem(op => this.run(op)),
		])];
	}

	static async create(im: Pixels, values?: ValuesInfo) {
		return new ImageMode(im, await shader('2d'), viewOf(im, values));
	}

	// An undo or redo made on an earlier mode for this picture (there is one each time it is switched to) is done on the one there is
	private get live(): ImageMode {
		return mode instanceof ImageMode ? mode : this;
	}

	override pictureSize() {
		return this.image ? float2(this.image.width, this.image.height) : undefined;
	}
	override target() {
		return this.image;
	}

	// (in the picture's units: a value's grey, opaque)
	override pick(x: number, y: number) {
		const p = getPixel(this.image, x, y);
		return p && (this.image.channels === 1 ? RGBA(p[0], p[0], p[0], sampleMax(this.image)) : asRGBA(p));
	}
	override changed(changed: Pixels, rect?: float2.extent) {
		if (this.texture && this.image)
			canvas3d.updateTexture(this.texture, this.image, rect);
		this.redraw();
	}
	override shownBy(image: Pixels) {
		if (image === this.image && this.texture) {
			const base = canvas3d.offscreenOn(this.texture, image.width, image.height, undefined, canvas3d.imageFormat(image));
			return base && {
				...base,
				end: () => { base.end(); this.redraw(); },
			};
		}
	}

	// a transform of what is selected, or of all the picture if nothing is
	beginTransform(): TransformSession | undefined {
		if (!programLayer)
			return undefined;
		const selection = this.selection();
		if (!selection)
			return this.wholeTransform();

		const before = this.image, whole = imageRect(before), background = this.backgroundValue();
		const {floating, rest} = liftSelection(before, selection, background);
		const own	= canvas3d.createTextureFromImage(floating);
		canvas3d.updateTexture(this.texture!, rest);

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
				canvas3d.updateTexture(this.texture!, before);
				this.redraw();
				if (!carry)
					return;
				const after	= await warpSelected(before, selection, carry, background);
				const s		= await selection.warp(carry, imageRect(before));

				const show = (im: Pixels, sel?: Selection) => () => {
					const self = this.live;
					self.image		= im;
					self.setSelection(sel);
					self.setTexture(canvas3d.createTextureFromImage(im));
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
				const after = await warpPixels(before, shiftCarry(carry, float2(0, 0), onto.min.neg()), float2.extent.fromSize(float2(0, 0), size!), before.channels === 1 ? this.backgroundValue() : 0);

				const show = (im: Pixels, sel?: Selection) => () => {
					const self = this.live;
					self.image		= im;
					self.setSelection(sel);
					self.setTexture(canvas3d.createTextureFromImage(im));
					this.pan.width	= im.width;
					this.pan.height	= im.height;
					self.fit();
					self.redraw();
				};
				show(after)();
				return {undo: show(before, selection), redo: show(after)};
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
			self.setTexture(canvas3d.createTextureFromImage(im));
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
			case 'crop':
				return this.transformer.document(op, () => this.wholeTransform(), imageSize(this.image), sel);
			//case 'upscale2':
			//case 'upscale4':
			//case 'upscale8': {
			//	const result = await upscale(this.image, Number(op.slice(7)) as 2 | 4 | 8);
			//	return !!result && this.replace('Upscale', result);
			//}
			case 'toCubemap': {
				const faces = this.image.channels === 1 ? undefined : cubeFaces(this.image);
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
		const {image, program2D, view} = this;
		if (image.channels !== 1)
			return LayeredMode.over(image, items, label, () => new ImageMode(image, program2D, view), view);
	}
	override takes() {
		return this.image.channels !== 1;		// (what a picture with layers takes)
	}
	// (a picture of values as it is: written as a file the canvas makes, as it is seen)
	override raw(type: string) {
		if (!type || type === 'image/x-rgba')
			return makeRawImage(this.image, {type: '2d', values: this.view.info()});
		return getImageData(this.view.toRGBA(this.image), type);
	}
}


//-----------------------------------------------------------------------------
// ArrayMode
//-----------------------------------------------------------------------------

// an array of slices
type Slice = Pixels<4>;


const THUMB_SIZE = 64;		// (shown at 26 css pixels times the icon scale, so this is a little more than it needs at the usual sizes and smooths down)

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

class ArrayMode extends AtlasMode implements SheetFanHost {
	static async create(atlas: Pixels<4>, count: number) {
		return new ArrayMode(atlas, count, await shader('array2d'), await shader('planes'));
	}

	// the slices as the sheets of the fan
	readonly fan = new SheetFan(this, canvas3d);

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
	sliceItems(layer: Slice): CascadeItem[] {
		return [
			{face: () => svgFace(menuIcon.trash), caption: () => 'Delete slice', select: () => { this.deleteSlice(layer); }},
		];
	}
	override dispose() {
		this.fan.dispose();
		super.dispose();
	}
	override fit() {
		if (this.fan?.active)
			this.fan.navigation.fit();
		else
			this.pan.fit();
	}

	setSlices(order: Slice[]) {
		const was = this.layers, at = this.layer ? Math.max(0, was.indexOf(this.layer)) : 0;
		this.layers = order.slice();
		if (order.length === was.length) {
			this.layers.forEach((layer, i) => {
				if (layer !== was[i] && this.texture)
					canvas3d.updateTextureLayer(this.texture, i, layer);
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

	deleteSlice(layer: Slice) {
		if (this.layers.length < 2)
			return;
		const before = this.layers.slice(), after = before.filter(l => l !== layer);
		this.setSlices(after);
		Mode.history.record('Delete Slice', () => this.setSlices(before), () => this.setSlices(after));
	}

	// a slice moved to another place in the order, by index: it is one edit when it is dropped
	dragger(layer: Slice): CascadeDrag {
		let before: Slice[];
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
					Mode.history.record('Move Slice', () => this.setSlices(before), () => this.setSlices(after));
			},
		};
	}

	constructor(atlas: Pixels<4>, count: number, private program2DArray: ShaderProgram, private programPlanes: ShaderProgram) {
		super(atlas, count, gridLayout(count, atlas.width, atlas.height / count), sliceAtlas(atlas, count).map(p => dupPixels(p)));
		this.setTexture(canvas3d.createTexture(atlas.width, this.sliceHeight, atlas.data, {depth: count}));
		//this.input = Input.on(Mode.canvas).add({press: e => { this.selectAt(e.clientX, e.clientY); return undefined; }}, Place.tools);
	}
	protected override uploadSlice(i: number, image: Pixels<4>, rect?: float2.extent) {
		canvas3d.updateTextureLayer(this.texture!, i, image, rect);
	}

	override redraw() {
		canvas3d.initViewport();
		if (this.fan?.active) {
			programBG.draw({u_viewport: [Mode.canvas.width, Mode.canvas.height]});
			this.fan.draw();
			return;
		}

		canvas3d.bindTexture2DArray(this.texture ?? null);
		this.program2DArray.draw({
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
		if (this.fan?.active)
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
			viewItem(() => [viewToggle(this, this.fan)]),
			layerChooser('Slice',
				() => this.layers,
				() => this.layer!,
				layer => this.choose(this.layers.indexOf(layer)), layer => `Slice ${this.layers.indexOf(layer)}`,
				stripFaces(layer => thumbnail(layer, THUMB_SIZE)),
				layer => this.sliceItems(layer),
				layer => this.fan.highlight(layer && this.layers.indexOf(layer)),
				layer => reversedDrag(this.dragger(layer), () => this.layers.length)
			),
		];
	}

	// (the whole picture is not turned, flipped or cropped: only a slice)
	override run(op: string, params: Record<string, any>) {
		return !['flip', 'rotate', 'crop'].some(k => op.startsWith(k)) && super.run(op, params);
	}

	// images (dropped or pasted) as slices after the last
	override async put(items: Put[], label = 'Add Slice') {
		const width = this.image!.width, images = items.filter(isImage);
		if (!images.length)
			return;
		const made = images.map((it): Slice => {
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
		return getImageData(bytePixels(this.image), type);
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
	const t1 = float3((-half.x - origin.x) / dir.x, (-half.y - origin.y) / dir.y, (-half.z - origin.z) / dir.z);
	const t2 = float3(( half.x - origin.x) / dir.x, ( half.y - origin.y) / dir.y, ( half.z - origin.z) / dir.z);
	const tmin = Math.max(Math.min(t1.x, t2.x), Math.min(t1.y, t2.y), Math.min(t1.z, t2.z));
	const tmax = Math.min(Math.max(t1.x, t2.x), Math.max(t1.y, t2.y), Math.max(t1.z, t2.z));
	if (tmax < 0 || tmin > tmax)
		return undefined;
	const t = tmin < 0 ? tmax : tmin;	// (from inside, the wall it looks at)
	return float3(origin.x + dir.x * t, origin.y + dir.y * t, origin.z + dir.z * t);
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

	protected override grab(anchor: float3, event: PointerEvent) {
		if (!this.environment)
			return super.grab(anchor, event);
		const point = this.surface(event.clientX, event.clientY);
		let last = {x: event.clientX, y: event.clientY};
		return (e: PointerEvent) => {
			const distance = this.distance, rotation = this.basis.transpose();
			let turn: float3x3 | undefined;
			if (point) {
				// The cube is turned about its middle until the point is under the cursor: where the cursor's ray meets the
				// sphere the point turns on (the near side from outside, the far from inside), or the nearest it comes to it
				const middle = rotation.mul(this.eye.neg()), from = rotation.mul(point), radius = from.len();
				const ray = normalise(this.ray(e.clientX, e.clientY));
				const along = ray.dot(middle), disc = along * along - (middle.dot(middle) - radius * radius);
				let to: float3;
				if (disc >= 0)
					to = ray.scale(middle.len() < radius ? along + Math.sqrt(disc) : along - Math.sqrt(disc)).sub(middle);
				else
					to = normalise(ray.scale(Math.max(0, along)).sub(middle)).scale(radius);
				// from outside, only a face which looks at the camera is taken hold of
				const faces = distance < 1e-6 || ray.dot(rotation.mul(CubeMode.faceNormals[cubeDirectionToFaceUV(point).face])) < 0;
				const d = Math.max(-1, Math.min(1, from.dot(to) / (radius * to.len())));
				const axis = from.cross(to);	// (a right handed turn about it takes the one to the other)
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

	protected override zoom(anchor: float3, factor: number, event: WheelEvent) {
		if (!this.environment)
			return super.zoom(anchor, factor, event);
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
abstract class CubeViewMode<P extends {width: number, height: number} = Pixels<4>, S extends Pixels<1 | 4> = Pixels<4>> extends AtlasMode<P, S> {
	flatten				= 0;					// 0 the cube, 1 unfolded flat; between as it goes
	flattenTarget		= 0;
	protected orbit:	CubeOrbit;
	private gizmo:		Gizmo;
	protected orbInput:	InputLayer;			// (what it has put in the pointer's stack is taken out of it)
	protected animation	= 0;					// the animation frame of the cube turning, or unfolding
	protected id		= 0;					// (an unfolding is superseded by a later one)
	protected half		= float3(1, 1, 1);		// it is the box from -half to half (a volume's need not be a cube)

	constructor(image: P, count: number, layout: {columns: number, gap: number}, slices?: S[]) {
		super(image, count, layout, slices);
		this.orbit = new CubeOrbit(Mode.canvas, {
			anchor:		(x, y)	=> this.rayHit(x, y) ?? this.orbit.along(x, y, float3(0, 0, 0), 2),
			size:		()		=> 2,
			redraw: 	()		=> this.redraw(),
			dragStart:	()		=> this.stop(),
			contextMenu:(x, y)	=> Mode.openMenu(x, y),
			home:		()		=> this.home(),
			click:		(x, y)	=> this.click(x, y),// this.selectAt(x, y),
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
	protected abstract drawSolid(mvp: number[]): void;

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
		const o = this.orbit, m = matmulExt(o.projection(float3(0, 0, 0), Mode.canvas.width / Mode.canvas.height), o.toview());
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
			const gl = canvas3d.gl, o = this.orbit;
			programBG.draw({u_viewport: [Mode.canvas.width, Mode.canvas.height]});
			canvas3d.clear(false, true);
			//gl.clearColor(0.06, 0.06, 0.06, 1);
			this.drawSolid(matmulExt(o.projection(float3(0, 0, 0), Mode.canvas.width / Mode.canvas.height), o.toview()).flat());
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

// the faces of the picture, one above another; undefined if it is not shaped like a cubemap
function cubeFaces(picture: Pixels<4>): Pixels<4> | undefined {
	const layout = cubeLayout(picture.width, picture.height);
	if (!layout)
		return undefined;
	const cw = Math.floor(picture.width / layout.cols), ch = Math.floor(picture.height / layout.rows);
	const size = Math.min(cw, ch);
	if (size < 1)
		return undefined;
	
	const from	= canvasOf(picture);
	const ctx	= createElement('canvas', { width: size, height: size * 6}).getContext('2d')!;
	layout.cells.forEach(([col, row, turned], face) => {
		ctx.save();
		ctx.translate(size / 2, face * size + size / 2);
		if (turned)
			ctx.rotate(Math.PI);
		ctx.drawImage(from, col * cw, row * ch, cw, ch, -size / 2, -size / 2, size, size);
		ctx.restore();
	});
	return ctx.getImageData(0, 0, size, size * 6);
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
	constructor(faces: Pixels<4>, private programCube: ShaderProgram, private programCube2D: ShaderProgram) {
		super(faces, 6, {columns: 4, gap: 0}, sliceAtlas(faces, 6));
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
	static async create(faces: Pixels<4>) {
		return new CubeMode(faces, await shader('cube', cubeGeometry), await shader('cube2d'));
	}
	protected override uploadSlice(i: number, image: Pixels<4>, rect?: float2.extent) {
		canvas3d.updateCubeFace(this.texture!, i, image, rect);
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
		const o = this.orbit, m = matmulExt(o.projection(float3(0, 0, 0), Mode.canvas.width / Mode.canvas.height), o.toview());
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
			u_texture:	0,
			u_size:		this.image!.width,
			u_viewport:	[Mode.canvas.width, Mode.canvas.height],
			u_scale:	this.pan.scale,
			u_offset:	[this.pan.offset.x, this.pan.offset.y],
			u_layer:	this.face,
		});
	}
	protected drawSolid(mvp: number[]) {
		canvas3d.bindTextureCube(this.texture ?? null);
		this.programCube.draw({
			u_texture: 	0,
			u_size:    	this.image!.width,
			u_mvp:		mvp,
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
		const w = this.image.width, spill: {image: Pixels<4>, p: float2, q: float2, size: number}[] = [];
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
				stripFaces(i => thumbnail(this.layers[i], THUMB_SIZE)),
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
		if (!items.length)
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
		const six		= layout && layout.cols * layout.rows > 1 ? cubeFaces(p0) : undefined;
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
		Mode.history.record(label ?? (faces.length === 1 ? `Set Face ${CubeMode.faceNames[faces[0].face]}` : 'Set Faces'), set(before), set(after));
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
			return makeRawImage(this.image, {type: 'cube', depth: 6});
		return getImageData(bytePixels(this.image), type);
	}
}

//-----------------------------------------------------------------------------
// Volume Mode
//-----------------------------------------------------------------------------

// Colour maps for a CT scan, Points of [HU, red, green, blue, opacity (of a voxel's depth)], straight between.
// Hounsfield units:
// air: 	-1000
// fat: 	~-100
// water:	0,
// soft tissue (organs, muscle, blood): 20 - 80
// bone:	300+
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

const HU_MIN = -1024, HU_RANGE = 4096;		// (the colour maps' range, one texel a unit, as volume.frag reads them)

// a colour map as HU_RANGE colours (red, green, blue, opacity), for its texture; and as a face (its colours, where it is not clear)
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

// A volume, which is looked at in 3D and drawn on unfolded, its slices one above another (they are in the image, so what is drawn on one is in it too).
// In 3D it is a box of its voxels' proportions: deeper or shallower as its slices are further apart than its pixels (a scan's often are).
// A volume of one channel of values (a scan's) is grey through a window and is not drawn on; a CT scan's voxels can be coloured in 3D
// by what they are of.
class VolumeMode extends CubeViewMode<Pixels, Pixels> {
	spheres		= true;
	opacity		= 1;

	constructor(volume: Pixels, depth: number, private spacing: [number, number, number] | undefined, values: ValuesInfo | undefined, private program3D: ShaderProgram, private program3D2D: ShaderProgram) {
		super(volume, depth, gridLayout(depth, volume.width, volume.height / depth), sliceAtlas(volume, depth));
		// (linear, as the 3D view's rays sample it between voxels; the 2D view's at their centres)
		this.setTexture(canvas3d.createTexture(volume.width, volume.height / depth, volume.data, {type: 'volume', depth, mag: 'linear'}));
		this.view = viewOf(volume, values);
		// (the pixels are kept square, as the 2D view draws them, so the unfolded slices land on it)
		const size = float3(volume.width, this.sliceHeight, depth * (spacing ? spacing[2] / spacing[0] : 1));
		this.half = size.scale(1 / Math.max(size.x, size.y, size.z));
	}
	protected override uploadSlice(i: number, image: Pixels<4>, rect?: float2.extent) {
		canvas3d.updateTextureLayer(this.texture!, i, image, rect, true);
	}
	static async create(volume: Pixels, depth: number, spacing?: [number, number, number], values?: ValuesInfo) {
		return new VolumeMode(volume, depth, spacing, values, await shader('3d', cubeGeometry), await shader('3d2d'));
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
			...this.view.uniforms(this.image),
			u_size:		[this.image.width, this.sliceHeight, this.count],
			u_columns:	this.columns,
			u_gap:		this.gap,
			u_viewport:	[Mode.canvas.width, Mode.canvas.height],
			u_scale:	this.pan.scale,
			u_offset:	[this.pan.offset.x, this.pan.offset.y],
			u_layer:	this.index,
		});
	}
	protected drawSolid(mvp: number[]) {
		const o = this.orbit;
		canvas3d.bindTexture3D(this.texture ?? null);
		this.program3D.draw({
			u_texture: 	0,
			...this.view.uniforms(this.image),
			u_mvp:		mvp,
			u_origin:	o.eye._values,
			u_opacity:	this.opacity,
			u_size:		[this.image.width, this.sliceHeight, this.count],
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
		return colour && `Pixel ${x},${y},${z} — ${this.view.text(colour)}`;
	}
	// The voxel under the pointer in 3D: the first along its ray, from where it comes into the box, by which what is behind
	// is more hidden than seen; none if it all is seen through
	private seenAt(clientX: number, clientY: number) {
		const o = this.orbit, dir = o.basis.mul(o.ray(clientX, clientY)), hit = intersectRayCube(o.eye, dir, this.half);
		if (!hit)
			return undefined;

		const opacityAt: (i: number)=> number = this.view instanceof GreyView
			? i => (this.view as GreyView).at(this.image, i)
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
				sliderItem({caption: 'Opacity', label: 'Opa', min:0, max: 1, resolution: 0, markers: 10, format: v => v.toFixed(2), get: () => this.opacity, set: o => {
					this.opacity = o;
					this.redraw();
				}}),
			])
		];
	}
	// (a volume of values as it is: written as a file the canvas makes, as it is seen)
	override raw(type: string) {
		if (!type || type === 'image/x-rgba')
			return makeRawImage(this.image, {type: '3d', depth: this.count, values: this.view.info(), spacing: this.spacing});
		return getImageData(this.view.toRGBA(this.image), type);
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
dropTarget.addEventListener('drop', e => {
	dropTarget.classList.remove('dropping');
	if (hasFiles(e)) {
		e.preventDefault();
		mode.drop(Array.from(e.dataTransfer!.files), e.clientX, e.clientY);
	}
});

//-----------------------------------------------------------------------------
// messages
//-----------------------------------------------------------------------------

// A new picture, in a mode made for it, replaces the one there is (and what was done to that: it is not undone)
async function load(made: Promise<Mode>, guides?: psd.Guide[]) {
	const next = await made;
	Mode.enterPicture(next, guides);
	next.fit();
	next.redraw();
}

window.addEventListener('message', async event => {
	if (handleResult(event.data))
		return;

	const message = event.data as MessageIn | RpcMessage<MessageRpc>;

	switch (message.command) {
		case 'loadTexture': {
			const bitmap = await createImageBitmap(new Blob([message.data], {type: message.mimeType}));
			await load(ImageMode.create(bitmapToImage(bitmap)));
			break;
		}
		case 'load': {
			// (in the mode for its type: cubes, arrays and pictures with layers are of colour)
			const raw = message.image, image = receivedPixels(raw);
			switch (raw.type ?? '2d') {
				case 'cube':
					await load(CubeMode.create(colourOf(image, raw.values)));
					break;
				case '2d-array':
					await load(ArrayMode.create(colourOf(image, raw.values), raw.depth ?? 1));
					break;
				case '3d':
					await load(VolumeMode.create(image, raw.depth ?? 1, raw.spacing, raw.values));
					break;
				default:
					// (a picture of layers keeps floats of colour; grey ones are made colour)
					await load(raw.layers?.length ? LayeredMode.create(image.channels === 1 ? colourOf(image, raw.values) : image, raw.layers, raw.values) : ImageMode.create(image, raw.values), raw.guides);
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
	}

});

(async () => {
	await loadPrograms();
	//resizeCanvas();
	postMessage({command: 'ready'});
})();
