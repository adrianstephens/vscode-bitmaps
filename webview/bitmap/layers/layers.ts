// Layers for the bitmap editor: the stack of them, their blend modes, and how the whole-document operations (flip,
// rotate, crop) move them. The pixel work is plain, and tested outside a webview. Making the picture of them is on the GPU,
// in gpulayers.ts.

import { float2, float3, float3x3 } from '@isopodlabs/maths/vector';
import { createElement } from '@isopodlabs/vscode_utils/webview/shared.js';
import type { psd } from '@isopodlabs/binary_bitmaps';
import { asRGBA, type RGB } from '../../common/colour.js';
import { canvas3d, shader, warpPixels, drawQuad, maskUniforms, type QuadMask, featherReach, blurMask, liftSelection, warpSelected, alphaExtent, placed, shrunk, colourPixels, bytePixels } from '../raster.js';
import { Warp, type Carry, carryPoint, carriedBounds, shiftCarry, planar, transformIcons } from '../../common/transformbox.js';
import { type Adjustment, adjustmentKey, adjustmentIcon, adjustmentColour, adjustmentItem, newAdjustmentItem, adjustment } from './layeradj.js';
import { blendItem, styleItem, EffectRenderer, styleLayers, effectLayers, forgetEffects, type EffectSpec, fillLayer } from './layerfx.js';
import { ShapeEditor, openShape, shapeSmall, fillSwatch, ownFill, shapeIcon, type ShapeSession, transformBlocks, isShape, hasFill, vectorMask, maskBlock, withMaskFlags, newVectorMask, openVectorMask, fillLayerItem, newShapeLayers, isNewShape } from './shapeedit.js';
import { isText, TextEditor, textIcon, newTextLayer, carryText } from './textedit.js';

import { Pixels, createPixels, PixelStorage, imageRect, imageSize, imageType, getPixel, resizePixels, Canvas3D, ShaderProgram, Offscreen, getImageData, cropPixels } from '../../common/opengl.js';
import { Selection } from '../bitmapSelection.js';
import { type TransformSession } from '../transform.js';
import { SheetFan, type SheetFanHost, type Placement } from '../sheetfan.js';
import { type CascadeItem, type CascadeDrag, opItem, valueItem, sliderItem, toggleItem, svgFace, valueFace, swatchFace, icons as cascadeIcons, reversedDrag } from '../../common/cascade.js';
import { Mode, PanMode, type Put, isImage, programBG, programLayer, planeMvp, flatView, menuIcon, PictureMode, layerChooser, mode, viewItem, View, receivedPixels } from '../modes.js';
import type { LayerData, ValuesInfo } from '../bitmap.js';
import { viewOf } from '../bitmap.js';
import type { CloneSource } from '../paint.js';
import { upscale } from '../neural.js';

// what an editor over the picture makes of a layer: its blocks, and its pixels if it makes them (a shape's or text's, not a vector mask's)
export type ShapeState = Pick<Layer, 'blocks'> & Partial<Pick<PixelLayer, 'image' | 'left' | 'top'>>;

export interface BlocksEdit {
	get():		psd.LayerBlocks | undefined;
	put(blocks: psd.LayerBlocks, final: boolean): void;
}

// pixels over a rectangle whose top left is at (left, top): 8-bit rgba, not premultiplied, for a layer; one byte for a mask
export interface PlacedPixels<N extends number = 1|4> {
	left:		number;
	top:		number;
	image:		Pixels<N>;
}


function greyRGBA(p?: PixelStorage) { return p && {r: p[0], g: p[0], b: p[0], a: 255}; }
function placedRect(p: PlacedPixels) {
	return float2.extent.fromSize(float2(p.left, p.top), imageSize(p.image));
}

function getPlacedPixel(p: PlacedPixels | undefined, x: number, y: number) {
	return p && getPixel(p.image, x - p.left, y - p.top);
}
// A layer's pixels over the whole canvas, which is what the tools draw on (anything outside the canvas is lost).
// It changes the layer itself, so that everything which holds the layer sees it.
function expand(layer: PlacedPixels, width: number, height: number) {
	layer.image	= resizePixels(layer.image, layer.left, layer.top, width, height);
	layer.left	= layer.top = 0;
}

// A layer's mask: it hides the layer where it is dark. Its pixels are one byte each, over a rectangle which need not be the
// layer's, outside which it is `default`.
export interface LayerMask extends PlacedPixels<1> {
	default:	number;		// 0..255
	disabled:	boolean;
	inverted:	boolean;
	unlinked?:	boolean;	// it stays where it is when its layer is moved
	density?:	number;		// 0..255: how much it hides of what it hides (all of it, if not given)
	feather?:	number;		// how soft its edges are: the sigma of a gaussian, in pixels (which the compositor blurs it by, on the GPU)
}

interface LayerBase {
	name:		string;
	opacity:	number;		// 0..1
	visible:	boolean;
	blend:		BLEND_MODE;		// the file's blend mode: a key of BLEND_MODES, or any other, which is normal (or a group's 'pass')
	mask?:		LayerMask;
	vectorMaskDensity?:	number;		// and the vector mask's (which is in its blocks), likewise
	vectorMaskFeather?:	number;
	clipped?:	boolean;	// clipped to the layer below: shown only where that layer (and the others clipped to it) are, and blended with them
	blocks?:	psd.LayerBlocks;	// the file's further information about the layer (a PSD's tagged blocks: vector paths, fills...), carried as it was read
}

// A layer of pixels, which the tools draw on: an image, or a shape, which is a fill seen through a vector mask, or text (and has the pixels
// the file keeps of them)
export interface PixelLayer extends LayerBase, PlacedPixels<4> {
	kind:		'image' | 'shape' | 'text';
	effect?:	EffectSpec;	// a layer style made on the GPU: the layer has no pixels, only the size of them, and the compositor makes them
}

// A layer with no pixels at all: what it does to the colours below it is in its blocks (`adjust` is that made ready, which only the
// compositor's copy of it has)
interface AdjustmentLayer extends LayerBase {
	kind:		'adjustment';
	adjust?:	Adjustment;
}

// Layers made one: they are composed on their own, and that goes over what is below with the group's blend mode, opacity and masks;
// or, passing through (blend 'pass'), they go straight over what is below as if they were not grouped, and the group's opacity and
// masks say how much of what they made shows. (Its blocks have the file's section block, which is written again from `blend` and `open`.)
export interface GroupLayer extends LayerBase {
	kind:		'group';
	layers:		Layer[];		// bottom first
	open:		boolean;		// as the file had it: open in Photoshop's layers panel
}

export type Layer = PixelLayer | AdjustmentLayer | GroupLayer;

// the layer if it has pixels
const pixelLayer = (layer: Layer | undefined) => layer?.kind === 'adjustment' || layer?.kind === 'group' ? undefined : layer;

/** What kind of layer a file's blocks make (a group's end is not a layer, but where the layers of one begin). */
function layerKind(blocks: psd.LayerBlocks | undefined): Layer['kind'] | 'end' {
	const section = (blocks?.lsct ?? blocks?.lsdk)?.type;
	return section === 1 || section === 2 ? 'group' : section === 3 ? 'end' : adjustmentKey(blocks) ? 'adjustment' : isText(blocks) ? 'text' : isShape(blocks) ? 'shape' : 'image';
}

// The layers, and in each group its layers, each as `f` makes it, numbered as LayerStack.all has them (a group is given its layers
// as they are made, and is the same group if they are the same)
function mapLayers(layers: Layer[], f: (layer: Layer, i: number) => Layer): Layer[] {
	let i = 0;
	const map = (list: Layer[]): Layer[] => list.map(l => {
		if (l.kind !== 'group')
			return f(l, i++);
		const inner = map(l.layers);
		return f(inner.some((x, j) => x !== l.layers[j]) ? {...l, layers: inner} : l, i++);
	});
	return map(layers);
}

// mapLayers where `f` takes a while (one layer after another)
async function mapLayersAsync(layers: Layer[], f: (layer: Layer, i: number) => Layer | Promise<Layer>): Promise<Layer[]> {
	let i = 0;
	const map = async (list: Layer[]): Promise<Layer[]> => {
		const out: Layer[] = [];
		for (const l of list) {
			if (l.kind !== 'group') {
				out.push(await f(l, i++));
			} else {
				const inner = await map(l.layers);
				out.push(await f(inner.some((x, j) => x !== l.layers[j]) ? {...l, layers: inner} : l, i++));
			}
		}
		return out;
	};
	return map(layers);
}

// every layer, bottom first, each group after its layers (as a file has them)
function allLayers(layers: Layer[]): Layer[] {
	return layers.flatMap(l => l.kind === 'group' ? [...allLayers(l.layers), l] : [l]);
}

// how the layers are arranged: the stack's list (undefined) and each group's
type Arrangement = Map<GroupLayer | undefined, Layer[]>;

interface Snapshot {
	width:		number;
	height:		number;
	layers:		Layer[];
	current:	number;		// in all of them, as LayerStack.all has them
}

// What a layer comp keeps of a layer: how it shows, and where
interface LayerState {visible: boolean; opacity: number; blend: BLEND_MODE; clipped?: boolean; left?: number; top?: number; blocks?: psd.LayerBlocks}
// A named arrangement of how the layers show (a Photoshop layer comp): kept with the stack while the picture is open
interface LayerComp {name: string; states: Map<Layer, LayerState>}

class LayerStack {
	comps: LayerComp[] = [];
	constructor(public width: number, public height: number, public layers: Layer[]) {}

	all()		{ return allLayers(this.layers); }
	// the layers that are not groups, which are the sheets of the fan
	leaves()	{ return this.all().filter(l => l.kind !== 'group'); }
	// the layer these are the pixels of
	holding(image: Pixels) { return this.all().map(pixelLayer).find(l => l?.image === image); }

	// the list a layer is in, and the group that is (undefined: the stack's own)
	parent(layer: Layer): {list: Layer[], group?: GroupLayer} {
		const group = this.all().find((g): g is GroupLayer => g.kind === 'group' && g.layers.includes(layer));
		return {list: group?.layers ?? this.layers, group};
	}
	// whether it is shown: it and the groups it is in
	shown(layer: Layer): boolean {
		const {group} = this.parent(layer);
		return layer.visible && (!group || this.shown(group));
	}

	arrangement(): Arrangement {
		return new Map([[undefined, this.layers.slice()], ...this.all().flatMap(g => g.kind === 'group' ? [[g, g.layers.slice()] as const] : [])]);
	}
	// (changes the groups themselves)
	arrange(a: Arrangement) {
		for (const [group, list] of a) {
			if (group)
				group.layers = list.slice();
			else
				this.layers = list.slice();
		}
	}

	// (which layer is current is the painter's; a snapshot is given the index of it, to hand back to whatever restores it)
	snapshot(current: Layer | undefined): Snapshot {
		return {width: this.width, height: this.height, layers: this.layers.slice(), current: current ? this.all().indexOf(current) : -1};
	}

	restore(s: Snapshot) {
		this.width	= s.width;
		this.height	= s.height;
		this.layers	= s.layers.slice();
	}
}

// A file's layers, bottom first, as a stack whose groups have theirs in them (it fills in the groups' lists): a group's layers are between
// its end, below them, and it. A group with no end has all the layers below it; an end with no group leaves its layers in none.
function grouped(layers: (Layer | 'end')[]): Layer[] {
	const lists: Layer[][] = [[]];
	for (const layer of layers) {
		if (layer === 'end') {
			lists.push([]);
		} else {
			if (layer.kind === 'group')
				layer.layers = lists.length > 1 ? lists.pop()! : lists[0].splice(0);
			lists[lists.length - 1].push(layer);
		}
	}
	return lists.flat();
}

//-----------------------------------------------------------------------------
// mask helpers
//-----------------------------------------------------------------------------

// what a mask holds at a pixel of the canvas, 0..255
function storedAt(mask: LayerMask, x: number, y: number) {
	const mx = x - mask.left, my = y - mask.top, {width, height, data} = mask.image;
	return mx >= 0 && my >= 0 && mx < width && my < height ? data[my * width + mx] : mask.default;
}

// how much of the layer a mask leaves at a pixel of the canvas, 0..255: inverted if it says so, and what it hides made less by its
// density (its feather, which the GPU makes, aside)
function maskAt(mask: LayerMask, x: number, y: number) {
	const v = mask.inverted ? 255 - storedAt(mask, x, y) : storedAt(mask, x, y);
	return 255 - (255 - v) * (mask.density ?? 255) / 255;
}

// a mask, over the box of these pixels (each 0..255 as `at` gives it), which is `outside` beyond that
function makeMask(box: float2.extent, outside: number, at: (x: number, y: number) => number): LayerMask {
	const {x: left, y: top} = box.min, {x: width, y: height} = box.size(), data = new Uint8ClampedArray(width * height);
	for (let y = 0; y < height; y++)
		for (let x = 0; x < width; x++)
			data[y * width + x] = at(x + left, y + top);
	return {left, top, image: Pixels(data, width, height, 1), default: outside, disabled: false, inverted: false};
}

/** A mask that shows what is selected. */
function selectionMask(selection: Selection): LayerMask {
	return makeMask(selection, 0, (x, y) => selection.at(x, y));
}

/** A mask that shows where a layer's pixels are; and the layer's pixels with nothing transparent, as Photoshop makes them. */
function transparencyMask(layer: PixelLayer): {mask: LayerMask, image: Pixels<4>} {
	const {image} = layer, data = new Uint8ClampedArray(image.data);
	const mask = makeMask(placedRect(layer), 0, (x, y) => image.data[((y - layer.top) * image.width + x - layer.left) * 4 + 3]);
	for (let i = 3; i < data.length; i += 4)
		data[i] = 255;
	return {mask, image: Pixels<4>(data, image.width, image.height)};
}

/** What masks leave of a canvas of this size, as one mask over all of it: a mask made a selection, or a vector mask drawn into a
 *  pixel mask. Undefined if they leave nothing. */
function masksOver(masks: LayerMask[], width: number, height: number) {
	const outside = masks.reduce((v, m) => v * (m.inverted ? 255 - m.default : m.default) / 255, 255);
	return makeMask(imageRect({width, height}), Math.round(outside), (x, y) => Math.round(masks.reduce((v, m) => v * maskAt(m, x, y) / 255, 255)));
}

/** A selection of what a mask leaves; undefined if it leaves nothing. */
function maskSelection(mask: LayerMask, width: number, height: number) {
	const {image} = masksOver([mask], width, height);
	return new Selection(imageRect({width, height}), new Uint8ClampedArray(image.data.buffer)).trimmed();
}

// What the tools draw on while a layer's mask is painted: the mask's pixels as an opaque grey picture, kept for as long as they are
// (an undo of a stroke puts back pixels of the picture it was made on, which go back into the same mask's)
const maskPictures = new WeakMap<Pixels<1>, Pixels<4>>(), picturedMasks = new WeakMap<Pixels<4>, Pixels<1>>();


/** What is painted on a mask's picture (in `rect`, or all of it) put into the mask's pixels, which are given back (undefined if it is
 *  not a mask's picture): each is the lightness painted, or less where it was erased. The picture is made the grey it now holds. */
function paintedMask(picture: Pixels<4>, rect?: float2.extent): Pixels<1> | undefined {
	const mask = picturedMasks.get(picture);
	if (!mask)
		return;
	const {width} = picture, d = picture.data;
	const x0 = rect ? Math.max(0, rect.min.x) : 0, y0 = rect ? Math.max(0, rect.min.y) : 0;
	const x1 = rect ? Math.min(width, rect.max.x) : width, y1 = rect ? Math.min(picture.height, rect.max.y) : picture.height;
	for (let y = y0; y < y1; y++) {
		for (let x = x0; x < x1; x++) {
			const i = y * width + x, o = i * 4;
			const v = Math.round((0.3 * d[o] + 0.59 * d[o + 1] + 0.11 * d[o + 2]) * d[o + 3] / 255);
			mask.data[i] = v;
			d[o] = d[o + 1] = d[o + 2] = v;
			d[o + 3] = 255;
		}
	}
	return mask;
}

/** The picture a mask is painted on. The mask is made to cover the canvas first, as a layer's pixels are when they are drawn on:
 *  this changes the mask itself, though not what it does. */
function maskPicture(mask: LayerMask, width: number, height: number): Pixels<4> {
	if (mask.left || mask.top || mask.image.width !== width || mask.image.height !== height) {
		mask.image	= makeMask(imageRect({width, height}), mask.default, (x, y) => storedAt(mask, x, y)).image;
		mask.left	= mask.top = 0;
	}
	let picture = maskPictures.get(mask.image);
	if (!picture) {
		const values = mask.image.data, data = new Uint8ClampedArray(values.length * 4);
		for (let i = 0; i < values.length; i++)
			data.set([values[i], values[i], values[i], 255], i * 4);
		picture = Pixels<4>(data, width, height);
		maskPictures.set(mask.image, picture);
		picturedMasks.set(picture, mask.image);
	}
	return picture;
}

/** A layer's pixels as its mask leaves them: what it hides is made transparent. */
function appliedMask(layer: PixelLayer, mask: LayerMask): Pixels<4> {
	const {image} = layer, data = new Uint8ClampedArray(image.data);
	for (let y = 0; y < image.height; y++)
		for (let x = 0; x < image.width; x++)
			data[(y * image.width + x) * 4 + 3] = Math.round(data[(y * image.width + x) * 4 + 3] * maskAt(mask, x + layer.left, y + layer.top) / 255);
	return Pixels<4>(data, image.width, image.height);
}

//-----------------------------------------------------------------------------
// blend modes
//-----------------------------------------------------------------------------

// PSD's blend mode keys, and the numbers composite.frag knows them by. Any key not here is normal; a group's pass through ('pass') is the
// compositor's (to the shader it is normal).
export const BLEND_MODES = {
	'norm':	0,		// normal
	'diss':	1,		// dissolve
	'dark':	2,		// darken
	'mul':	3,		// multiply
	'idiv':	4,		// colour burn
	'lbrn':	5,		// linear burn
	'dkCl':	6,		// darker colour
	'lite':	7,		// lighten
	'scrn':	8,		// screen
	'div':	9,		// colour dodge
	'lddg':	10,		// linear dodge (add)
	'lgCl':	11,		// lighter colour
	'over':	12,		// overlay
	'sLit':	13,		// soft light
	'hLit':	14,		// hard light
	'vLit':	15,		// vivid light
	'lLit':	16,		// linear light
	'pLit':	17,		// pin light
	'hMix':	18,		// hard mix
	'diff':	19,		// difference
	'smud':	20,		// exclusion
	'fsub':	21,		// subtract
	'fdiv':	22,		// divide
	'hue':	23,
	'sat':	24,		// saturation
	'colr':	25,		// colour
	'lum':	26,		// luminosity
};
export type BLEND_MODE = keyof typeof BLEND_MODES | 'pass';


//-----------------------------------------------------------------------------
// LayeredMode
//-----------------------------------------------------------------------------

// the tool menu's part about what is seen, rather than what is drawn: which layer or slice, and the 3D view
export const stackIcon = '<path d="M2 5.5L8 3l6 2.5L8 8z"/><path d="M2 8.5L8 11l6-2.5"/><path d="M2 11.5L8 14l6-2.5"/>';

// the 3D view on or off, with how far apart the layers lie (a percentage of the longest side) coming out of it
export function viewToggle(mode: Mode, fan: SheetFan): CascadeItem {
	return {
		...toggleItem({caption: '3D view', face: svgFace(stackIcon), get: () => fan.on, set: on => fan.show(on)}),
		children: () => [valueItem({
			resolution: 0,
			label: 'gap', caption: 'Space between the layers', min: 1, max: 100, presets: [2, 4, 8, 16, 32],
			//get: () => Math.round(fan.gap * 100), set: v => { fan.gap = v / 100; mode.redraw(); },
			get: () => fan.gap * 100, set: v => { fan.gap = v / 100; mode.redraw(); },
		})],
	};
}

// a group of layers (a folder, as Photoshop has it), and a layer put into one, or a group's layers taken out of it
const groupIcons = {
	group:		'<path d="M1.5 4v8.5h13V5.5H8L6.5 4z"/>',
	add:		'<path d="M1.5 4v8.5h13V5.5H8L6.5 4z"/><path d="M8 7.5v3.5M6.25 9.25h3.5"/>',
	ungroup:	'<path d="M1.5 4v8.5h13V5.5H8L6.5 4z" stroke-dasharray="2 1.5"/><path d="M8 11V7.5M6.5 9L8 7.5 9.5 9"/>',
	merge:		'<path d="M1.5 4v8.5h13V5.5H8L6.5 4z"/><path d="M4.5 9.5h7" stroke-width="2"/>',
};
// layers made one: a layer into the one below it, all that shows into one, all of it into one
const mergeIcons = {
	down:		'<path d="M2.5 3.5h11M2.5 12.5h11M8 5.5v5M6 8.5l2 2 2-2"/>',
	visible:	'<path d="M2 6S4 3 8 3s6 3 6 3-2 3-6 3-6-3-6-3z"/><circle cx="8" cy="6" r="1.2"/><path d="M2.5 13.5h11M8 10v3M6.5 11.5L8 13l1.5-1.5"/>',
	flatten:	'<path d="M2 11l6 2.5 6-2.5-6-2.5z"/><path d="M8 1.5v5M6 4.5l2 2 2-2"/>',
};

// The editor of shape layers' paths (shapeedit.ts), which is over the picture when the current layer is one, in place of the tools:
// made when it is first wanted, for the page as the tools are
let shapeEditor: ShapeEditor | undefined;
// and of text layers' text, which is over it likewise
let textEditor: TextEditor | undefined;

// a layer of these pixels, at the top left, shown as it is
export function newLayer(name: string, image: Pixels<4>): PixelLayer {
	return {kind: 'image', name, left: 0, top: 0, opacity: 1, visible: true, blend: 'norm', image};
}

// a layer style's (or any descriptor's) measurements in pixels, multiplied: its shadows' distances, its glows' sizes, its stroke's width
function scalePixelUnits<T>(v: T, factor: number): T {
	if (Array.isArray(v))
		return v.map(x => scalePixelUnits(x, factor)) as T;
	if (v && typeof v === 'object' && !ArrayBuffer.isView(v)) {
		const o = v as {type?: string, unit?: string, value?: number};
		if (o.type === 'UntF' && o.unit === '#Pxl' && typeof o.value === 'number')
			return {...v, value: o.value * factor};
		return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scalePixelUnits(x, factor)])) as T;
	}
	return v;
}

// a layer with what it measures in pixels (its style's distances and sizes, the softness of its mask) multiplied
function scaledMeasures(layer: Layer, factor: number): Layer {
	const out = {...layer} as Layer;
	if (layer.blocks?.lfx2)
		out.blocks = {...layer.blocks, lfx2: scalePixelUnits(layer.blocks.lfx2, factor)};
	if (layer.mask?.feather)
		out.mask = {...layer.mask, feather: layer.mask.feather * factor};
	return out;
}

const blank	= canvas3d.createTextureFromImage({data: new Uint8ClampedArray(4), width: 1, height: 1});

// a picture of layers, which is on the GPU as they are composed
export class LayeredMode extends PictureMode implements SheetFanHost {
	private static readonly FLOOR = 0.2;	// the least that shows of a layer's opacity, and of what its mask and clipping take away

	private chosen:	Layer | undefined;
	stack:			LayerStack;
	compositor:		LayerCompositor;	// which has the layers as textures, and makes the picture of them

	// the layers as the sheets of the fan
	readonly fan = new SheetFan(this, canvas3d);

	tip(text: string | undefined, x: number, y: number) {
		text === undefined ? Mode.tooltip.hide() : Mode.tooltip.show(text, x + 12, y + 12);
	}

	// the current layer: the one the tools draw on
	get layer()	{ return this.chosen; }
	set layer(layer: Layer | undefined) {
		if (layer !== this.chosen)
			this.targetChanged();
		this.chosen = layer;
	}

	opened(open: boolean) {
		Mode.toolsEnabled(!open);
		this.fanned		= open;
		this.syncShape();
	}
	get width()		{ return this.stack.width; }
	get height()	{ return this.stack.height; }
	// (the sheets are the layers that are not groups, as LayerStack.leaves has them)
	get count()		{ return this.stack.leaves().length; }
	get current()	{ return this.stack.leaves().findIndex(l => l === this.layer); }
	flatView(_i: number)	{ return flatView(this.pictureMatrix(), Math.max(this.stack.width, this.stack.height)); }
	bounds(i: number) {
		const layer = pixelLayer(this.stack.leaves()[i]);
		return layer ? placedRect(layer) : imageRect(this.stack);
	}
	sheetName(i: number)	{ return this.stack.leaves()[i].name; }
	choose(i: number)		{ this.makeCurrent(this.stack.leaves()[i]); }
	// what the tools draw on, and what of it (its pixels, shape or text)
	makeCurrent(layer: Layer) {
		this.live.layer = layer;
		this.live.editing = undefined;
		this.live.viewMask = undefined;
		const pixels = pixelLayer(layer);
		if (pixels)
			expand(pixels, this.stack.width, this.stack.height);	// what the tools draw on covers the canvas
		this.live.recompose();
	}
	// A sheet dragged to another place among them, which may be in another group: it goes where the sheet that is there was, below it
	// if it is taken down, above it if up
	reorderer(i: number) {
		const stack = this.stack, layer = stack.leaves()[i];
		return this.dragger(place => {
			const now = stack.leaves(), from = now.indexOf(layer), others = now.filter(l => l !== layer);
			const there = others[place < from ? place : place - 1];
			if (place === from || !there)
				return;
			const {list} = stack.parent(layer);
			list.splice(list.indexOf(layer), 1);
			const to = stack.parent(there).list;
			to.splice(to.indexOf(there) + (place < from ? 0 : 1), 0, layer);
		});
	}
	sheetMenu(i: number | undefined, clientX: number, clientY: number) {
		LayeredMode.openMenu(clientX, clientY, i === undefined ? undefined : this.layerItems(this.stack.leaves()[i]));
	}
	// the masks a layer is drawn through on its own (as the fan and a transform draw it), their textures made now
	private masksOf(layer: Layer): {mask?: QuadMask, vmask?: QuadMask} {
		return {mask: this.compositor.maskTexture(layer), vmask: this.compositor.vectorMaskTexture(layer)};
	}

	drawSheet(i: number, at: Placement) {
		const layer = this.stack.leaves()[i], layers = this.stack.parent(layer).list;
		const rect0 = this.bounds(i);
		const rect = new float2.extent(rect0.min.scale(1 / at.longest), rect0.max.scale(1 / at.longest));

		// What of the layer the picture shows, which is drawn, but not down to nothing. A layer clipped to another has
		// that one's pixels to be clipped by (the first below it in its group which is not clipped itself); if that one is hidden so is it.
		// (One clipped to a group is drawn as it is.)
		let base: Layer | undefined;
		if (layer.clipped) {
			for (let j = layers.indexOf(layer) - 1; j >= 0 && !base; j--)
				if (!layers[j].clipped)
					base = layers[j];
		}

		const shown			= this.stack.shown(layer) && (!base || base.visible) ? layer.opacity : 0;
		const clipBase		= pixelLayer(base);
		const clip			= clipBase?.image.width && clipBase.image.height ? clipBase : undefined;
		const flatUniforms	= {u_floor: LayeredMode.FLOOR};

		// (the textures are made before any is bound: making one binds it, on the unit which is active)
		const compositor	= this.compositor;
		const texture 		= compositor.layerTexture(layer);
		const {mask, vmask}	= this.masksOf(layer), baseTexture = clip ? compositor.layerTexture(clip) : undefined;
		if (layer.kind !== 'adjustment' && texture) {
			canvas3d.bindTexture2D(texture, 0);
			canvas3d.bindTexture2D(mask?.texture ?? compositor.dummyMask(), 1);
			canvas3d.bindTexture2D(baseTexture ?? blank, 2);
			canvas3d.bindTexture2D(vmask?.texture ?? compositor.dummyMask(), 3);
			programLayer.draw({
				...flatUniforms,
				u_mvp:			new Float32Array(placed(at.matrix, rect, at.depth).flat()),
				u_texture:		0,
				u_base:			2,
				u_rect:			[layer.left, layer.top, layer.left + layer.image.width, layer.top + layer.image.height],
				...maskUniforms('mask', 1, mask),
				...maskUniforms('vmask', 3, vmask),
				u_baseRect:		clip ? [clip.left, clip.top, clip.left + clip.image.width, clip.top + clip.image.height] : [0, 0, 0, 0],
				u_opacity:		shown,
				u_edge:			0,
				u_veil:			0,
				u_outline:		[0, 0, 0, 0],
			});
		}

		// the sheet it is on, outlined: the corners which show tell the layers apart
		canvas3d.bindTexture2D(blank, 0);
		programLayer.draw({
			...flatUniforms,
			u_mvp:			new Float32Array(placed(at.matrix, at.sheet, at.depth).flat()),
			u_texture:		0,
			u_base:			2,
			u_rect:			[0, 0, this.stack.width, this.stack.height],
			...maskUniforms('mask', 1, undefined),
			...maskUniforms('vmask', 3, undefined),
			u_baseRect:		[0, 0, 0, 0],
			u_opacity:		1,
			u_edge:			at.edge(at.current || at.hovered ? 2.5 : 1.5),
			u_veil:			0.05 * at.open,
			u_outline:		at.outline,
		})

	}

	// the layers become the picture, over a canvas the size of the image
	constructor(image: Pixels<4>, layers: Layer[], program2D: ShaderProgram, programComposite: ShaderProgram, programEffect?: ShaderProgram, programBlur?: ShaderProgram) {
		super(image, program2D);
		this.stack		= new LayerStack(image.width, image.height, layers);
		// (the top one that is not a group)
		this.layer		= this.stack.leaves().pop() ?? layers[layers.length - 1];
		const pixels	= pixelLayer(this.layer);
		if (pixels)
			expand(pixels, image.width, image.height);	// what the tools draw on covers the canvas
		this.compositor	= new LayerCompositor(canvas3d, programComposite, programEffect, programBlur, image.data instanceof Float32Array);
		this.compositor.compose(image.width, image.height, layers);
		this.texture	= this.compositor.texture;
	}

	// (of floats, `values` says whether they are linear light)
	static async create(image: Pixels<4>, layerdata: LayerData[], values?: ValuesInfo) {
		// the layers as the page has them, from a file's, with each group's layers in it
		const layers = grouped(layerdata.map((data): Layer | 'end' => {
			const kind = layerKind(data.blocks);
			if (kind === 'end')
				return kind;
			const common: LayerBase = {
				name:		data.name,
				opacity:	data.opacity,
				visible:	data.visible,
				blend:		data.blend as BLEND_MODE,
				clipped:	data.clipped,
				blocks:		data.blocks,
				mask:		data.mask && {
					left: data.mask.left, top: data.mask.top, image: Pixels(new Uint8ClampedArray(data.mask.data), data.mask.width, data.mask.height, 1),
					default: data.mask.default, disabled: data.mask.disabled, inverted: data.mask.inverted, unlinked: data.mask.unlinked,
					density: data.mask.density, feather: data.mask.feather,
				},
				vectorMaskDensity:	data.vectorMaskDensity,
				vectorMaskFeather:	data.vectorMaskFeather,
			};
			// (a group's blend mode is its section's, which may be pass through where the record's says normal)
			const section = data.blocks?.lsct ?? data.blocks?.lsdk;
			return kind === 'group' ? {...common, kind, blend: (section?.blend?.key ?? data.blend) as BLEND_MODE, open: section?.type === 1, layers: []}
				: kind === 'adjustment' ? {...common, kind}
				: {...common, kind, left: data.left, top: data.top, image: colourPixels(receivedPixels(data))};
		}));
		const made = new LayeredMode(image, layers, await shader('2d'), await shader('composite'), await shader('effect'), await shader('blur'));
		made.view = viewOf(image, values);
		return made;
	}
	static async create2(image: Pixels<4>, layerdata: LayerData[]) {
	}

	// (as for ImageMode: an undo or redo made on an earlier mode is done on the one there is)
	private get live(): LayeredMode {
		return mode instanceof LayeredMode ? mode : this;
	}

	// A change to a layer's blocks (its style, or the adjustment it makes), shown at once: the steps of a value being turned are one
	// edit, and one that is final (a choice) is an edit of its own
	private blocksOf(layer: Layer, caption: string): BlocksEdit {
		const get = () => layer.blocks;
		const set = (v: psd.LayerBlocks | undefined) => {
			layer.blocks = v;
			this.live.recompose();
		};
		return {
			get,
			put: (blocks, final) => {
				if (final)
					Mode.history.settle();
				Mode.history.adjust(layer, caption, get, set, blocks);
				if (final)
					Mode.history.settle();
			},
		};
	}

	private uniqueLayerName(name: string, from = 1) {
		let n = from;
		const all = this.stack.all();
		while (all.some(l => l.name === `${name} ${n}`))
			n++;
		return `${name} ${n}`;
	}

	// The layers arranged otherwise (by `change`, which moves them between the lists of the stack and its groups), as one edit; the
	// layer that is then current is `current`, or the one that was
	private rearrange(label: string, change: () => void, current?: Layer) {
		const stack = this.stack, was = this.live.layer;
		const before = stack.arrangement();
		change();
		const after = stack.arrangement(), now = current ?? was;
		const put = (a: Arrangement, layer: Layer | undefined) => () => {
			stack.arrange(a);
			if (layer && layer !== this.live.layer)
				this.live.makeCurrent(layer);
			else
				this.live.recompose();
		};
		put(after, now)();
		Mode.history.record(label, put(before, was), put(after, now));
	}

	// Layer comps: how the layers show (visibility, opacity, blend mode, position, style) kept under a name, and put back as one edit
	private stateOf(layer: Layer): LayerState {
		const placed = layer.kind === 'adjustment' || layer.kind === 'group' ? undefined : layer;
		return {visible: layer.visible, opacity: layer.opacity, blend: layer.blend, clipped: layer.clipped, left: placed?.left, top: placed?.top, blocks: layer.blocks};
	}
	private captureLayers(): Map<Layer, LayerState> {
		return new Map(this.stack.all().map(l => [l, this.stateOf(l)]));
	}
	private putStates(states: Map<Layer, LayerState>) {
		for (const [layer, s] of states) {
			layer.visible = s.visible;
			layer.opacity = s.opacity;
			layer.blend = s.blend;
			layer.clipped = s.clipped;
			layer.blocks = s.blocks;
			if (layer.kind !== 'adjustment' && layer.kind !== 'group' && s.left !== undefined && s.top !== undefined) {
				layer.left = s.left;
				layer.top = s.top;
			}
			if (layer.kind !== 'group' && layer.kind !== 'adjustment')
				forgetEffects(layer);
		}
		this.live.recompose();
	}
	private applyComp(comp: LayerComp) {
		const before = this.captureLayers(), after = new Map(before);
		for (const [layer, s] of comp.states)
			if (before.has(layer))
				after.set(layer, s);
		this.putStates(after);
		Mode.history.record(`Layer Comp ${comp.name}`, () => this.putStates(before), () => this.putStates(after));
	}
	// the list of comps changed, as one edit
	private changeComps(label: string, change: (comps: LayerComp[]) => LayerComp[]) {
		const stack = this.stack, was = stack.comps, now = change(was.slice());
		stack.comps = now;
		Mode.history.record(label, () => { stack.comps = was; }, () => { stack.comps = now; });
	}
	private compsItem(): CascadeItem {
		const stack = this.stack;
		const same = (comp: LayerComp) => {
			const now = this.captureLayers();
			return [...comp.states].every(([layer, s]) => {
				const n = now.get(layer);
				return !n || (n.visible === s.visible && n.opacity === s.opacity && n.blend === s.blend && n.left === s.left && n.top === s.top && n.blocks === s.blocks && !n.clipped === !s.clipped);
			});
		};
		return {
			id:			'comps',
			face:		() => valueFace('', 'Cmps'),
			caption:	() => `Layer comps: ${stack.comps.length ? stack.comps.map(c => c.name).join(', ') : 'none yet'} (arrangements of how the layers show, which last while the picture is open)`,
			active:		() => stack.comps.some(same),
			children:	() => [
				...stack.comps.map((comp, i): CascadeItem => ({
					id:			`comp-${i}`,
					face:		() => valueFace('', String(i + 1)),
					caption:	() => `${comp.name}: click to show the layers as they were kept`,
					active:		() => same(comp),
					select:		() => { this.applyComp(comp); return true; },
					children:	() => [
						{id: 'comp-update', face: () => svgFace(menuIcon.plus), caption: () => `Keep how the layers show now as ${comp.name}`, select: () => {
							const kept = this.captureLayers();
							this.changeComps(`Update Layer Comp ${comp.name}`, comps => comps.map(c => c === comp ? {name: comp.name, states: kept} : c));
							return true;
						}},
						{id: 'comp-delete', face: () => svgFace(menuIcon.trash), caption: () => `Delete ${comp.name}`, select: () => {
							this.changeComps(`Delete Layer Comp ${comp.name}`, comps => comps.filter(c => c !== comp));
							return true;
						}},
					],
				})),
				{id: 'comp-new', face: () => svgFace(menuIcon.plus), caption: () => 'New layer comp: keep how the layers show now', select: () => {
					let n = stack.comps.length + 1;
					while (stack.comps.some(c => c.name === `Layer Comp ${n}`))
						n++;
					const comp = {name: `Layer Comp ${n}`, states: this.captureLayers()};
					this.changeComps(`New ${comp.name}`, comps => [...comps, comp]);
					return true;
				}},
			],
		};
	}

	// where a new layer goes: above the current one, or into the current group, at its top
	private insert(made: Layer[]) {
		const layer = this.live.layer;
		if (layer?.kind === 'group') {
			layer.layers.push(...made);
		} else {
			const {list} = layer ? this.stack.parent(layer) : {list: this.stack.layers};
			list.splice(layer ? list.indexOf(layer) + 1 : list.length, 0, ...made);
		}
	}

	private addNewLayer() {
		const {width, height} = this.stack;
		this.addLayer({kind: 'image', name: this.uniqueLayerName('Layer', this.stack.leaves().length + 1),
			left: 0, top: 0, opacity: 1, visible: true, blend: 'norm',
			image: createPixels(imageType(this.image), width, height)}
		);
	}
	private addLayer(layer: Layer, label = 'New Layer') {
		this.rearrange(label, () => this.insert([layer]), layer);
	}
	// (one that leaves no layers at all is not)
	private removeLayer(layer: Layer) {
		const stack = this.stack, {list, group} = stack.parent(layer), inside = allLayers([layer]);
		if (stack.all().every(l => inside.includes(l)))
			return;
		// (the current one, or the group it is in, gone: the one above it in its list is current, else the one below, else the group it was in)
		const at = list.indexOf(layer);
		this.rearrange('Delete Layer', () => list.splice(at, 1), inside.includes(this.live.layer!) ? list[at + 1] ?? list[at - 1] ?? group : undefined);
	}
	// Up (1) or down (-1) one place: into a group that is next to it (at its bottom going up, its top going down), and out of the group
	// it is in at either end of it
	private moveLayer(layer: Layer, direction: 1 | -1) {
		const stack = this.stack, {list, group} = stack.parent(layer), at = list.indexOf(layer), next = list[at + direction];
		if (!next && !group)
			return;
		this.rearrange(direction > 0 ? 'Raise Layer' : 'Lower Layer', () => {
			list.splice(at, 1);
			if (next?.kind === 'group') {
				next.layers.splice(direction > 0 ? 0 : next.layers.length, 0, layer);
			} else if (next) {
				list.splice(at + direction, 0, layer);
			} else {
				const outer = stack.parent(group!).list;
				outer.splice(outer.indexOf(group!) + (direction > 0 ? 1 : 0), 0, layer);
			}
		});
	}
	// the layer put in a new group of its own, where it was
	private groupLayer(layer: Layer) {
		const {list} = this.stack.parent(layer);
		const group: GroupLayer = {kind: 'group', name: this.uniqueLayerName('Group'), opacity: 1, visible: true, blend: 'pass', layers: [layer], open: true};
		this.rearrange('Group Layers', () => list.splice(list.indexOf(layer), 1, group));
	}
	// a group's layers put in its place (its own opacity, blend mode and masks go with it)
	private ungroup(group: GroupLayer) {
		const {list} = this.stack.parent(group);
		this.rearrange('Ungroup Layers', () => list.splice(list.indexOf(group), 1, ...group.layers), this.live.layer === group ? group.layers[group.layers.length - 1] ?? this.stack.leaves().pop() : undefined);
	}

	// Layers made one layer of pixels, the current one, as one edit: `merged` (as they are given, which may be the layers made to show
	// otherwise) are composed on their own, and that is a new layer, `like` the one it is named after in how it shows; `place` puts it among
	// the others and takes away the ones it is made of. (Pixels beyond the canvas are lost, as the layers are composed over it.)
	private mergeInto(label: string, merged: Layer[], like: Layer, place: (layer: Layer) => void) {
		const {width, height} = this.stack;
		const layer: PixelLayer = {
			...newLayer(like.name, this.compositor.flattened(width, height, merged)),
			opacity: like.opacity, visible: like.visible, blend: like.blend === 'pass' ? 'norm' : like.blend, clipped: like.clipped,
		};
		this.rearrange(label, () => place(layer), layer);
	}
	// a layer put in another's place, and others taken out of their lists
	private replaceLayers(at: Layer, layer: Layer, gone: Layer[]) {
		for (const l of gone) {
			const {list} = this.stack.parent(l);
			list.splice(list.indexOf(l), 1);
		}
		const {list} = this.stack.parent(at);
		list.splice(list.indexOf(at), 1, layer);
	}
	// A layer as it is drawn on its own to be merged with others: its masks and styles go into the pixels, and its opacity and blend mode
	// are the merged layer's
	private static alone(layer: Layer): Layer {
		return {...layer, opacity: 1, blend: 'norm', visible: true, clipped: false};
	}

	// The layer below one in its list, which it can be merged into: one that is shown, and not an adjustment layer (which has no pixels to
	// merge into); a group is merged into one with it
	private mergeTarget(layer: Layer) {
		const {list} = this.stack.parent(layer), under = list[list.indexOf(layer) - 1];
		return layer.visible && under?.visible && under.kind !== 'adjustment' ? under : undefined;
	}
	// A layer merged into the one below it, which the merged layer is named after and shows as. One clipped to that one is clipped to it
	// as they are merged; if both are clipped (to the same layer further down) they are merged unclipped, and the merged layer is clipped.
	// (A group is merged on its own, as Photoshop does.)
	private mergeDown(layer: Layer) {
		if (layer.kind === 'group')
			return this.mergeGroup(layer);
		const under = this.mergeTarget(layer);
		if (!under)
			return false;
		this.mergeInto('Merge Down', [LayeredMode.alone(under), {...layer, clipped: layer.clipped && !under.clipped}], under, merged => this.replaceLayers(under, merged, [layer]));
		return true;
	}
	// a group's layers, as it shows them, made one layer of pixels in its place (its hidden layers go)
	private mergeGroup(group: GroupLayer) {
		this.mergeInto('Merge Group', [LayeredMode.alone(group)], group, merged => this.replaceLayers(group, merged, []));
		return true;
	}
	// All the layers that are shown made one layer, which is what the picture is, named after the top one of them: hidden ones stay, and so do
	// the groups they are in (with only them). It goes where the top one of the stack's own list that shows something was.
	private mergeVisible() {
		const stack = this.stack;
		// (one clipped to a hidden layer is not shown either)
		const base = (l: Layer) => {
			const {list} = stack.parent(l);
			return list.slice(0, list.indexOf(l)).reverse().find(b => !b.clipped);
		};
		const hidden = (l: Layer): boolean => !stack.shown(l) || (!!l.clipped && !!base(l) && hidden(base(l)!));
		const kept = (l: Layer): boolean => hidden(l) || (l.kind === 'group' && l.layers.some(kept));
		const gone = stack.all().filter(l => !kept(l));
		const top = stack.layers.slice().reverse().find(l => allLayers([l]).some(x => gone.includes(x)));
		const name = gone.slice().reverse().find(l => l.kind !== 'group');
		if (!top || !name)
			return false;
		// (taken out of their lists, but not out of a group that goes too)
		const outer = gone.filter(l => !gone.includes(stack.parent(l).group!));
		this.mergeInto('Merge Visible', stack.layers, {...name, opacity: 1, blend: 'norm', visible: true, clipped: false}, merged => {
			stack.layers.splice(stack.layers.indexOf(top) + 1, 0, merged);
			for (const l of outer) {
				const {list} = stack.parent(l);
				list.splice(list.indexOf(l), 1);
			}
		});
		return true;
	}
	// all of the picture made one layer: what is hidden goes
	private flattenImage() {
		const stack = this.stack;
		if (!stack.layers.length)
			return false;
		this.mergeInto('Flatten Image', stack.layers, {...newLayer('Background', Pixels<4>(new Uint8ClampedArray(0), 0, 0)), clipped: false}, merged => stack.layers.splice(0, stack.layers.length, merged));
		return true;
	}

	private layerItems(layer: Layer) {
		// a property of the layer set as one edit, and its opacity a step at a time
		const set = <K extends 'visible' | 'blend'>(key: K, value: Layer[K], label: string) => {
			const was = layer[key];
			if (was === value)
				return;
			const put = (v: Layer[K]) => () => {
				layer[key] = v;
				this.live.recompose();
			};
			put(value)();
			Mode.history.record(label, put(was), put(value));
		};
		const setOpacity = (opacity: number) => Mode.history.adjust(layer, 'Layer Opacity', () => layer.opacity, v => {
			layer.opacity = v;
			this.live.recompose();
		}, opacity);

		// a blend mode is seen as the pointer rests on it, and is an edit when it is chosen (from the mode the layer really had,
		// which the preview puts back first)
		const previewBlend = (blend: BLEND_MODE | undefined) => {
			if (blend === undefined)
				return Mode.history.endPreview(layer);
			const was = layer.blend;
			Mode.history.preview(layer, () => {
				layer.blend = was;
				this.live.recompose();
			});
			if (layer.blend !== blend) {
				layer.blend = blend;
				this.live.recompose();
			}
		};
		const setBlend = (blend: BLEND_MODE) => {
			Mode.history.endPreview(layer);
			set('blend', blend, 'Layer Blend Mode');
		};

		const group = layer.kind === 'group' ? layer : undefined;
		const blend = blendItem(() => layer.blend, setBlend, previewBlend, group && 'pass');

		// a layer a PSD keeps as a shape (a fill seen through a vector mask), and shown, so that what is done to it can be seen
		return [
			toggleItem({caption: 'Visible', face: svgFace(menuIcon.eye), get: () => layer.visible, set: visible => set('visible', visible, visible ? 'Show Layer' : 'Hide Layer'), main: {id: 'visible'}}),
			{...sliderItem({
				label: 'opacity', caption: 'Opacity', min: 0, max: 100, markers: 5,//[0, 25, 50, 75, 100],
				get: () => Math.round(layer.opacity * 100), set: v => setOpacity(v / 100),
				step: (v, steps) => v + 5 * steps,
			}), id: 'opacity'},
			blend,
			...group ? [styleItem(this.blocksOf(layer, 'Layer Style'))] : [adjustmentItem(this.blocksOf(layer, 'Adjustment')) ?? fillLayerItem(this.blocksOf(layer, 'Fill')) ?? styleItem(this.blocksOf(layer, 'Layer Style'))],
			...this.maskItems(layer),
			...(layer.kind === 'text' ? TextEditor.layerMenu(this, layer) : []),
			group
				? opItem(groupIcons.ungroup, 'Ungroup: its layers in its place', () => this.ungroup(group), 'ungroup')
				: opItem(groupIcons.add, 'Put in a new group', () => this.groupLayer(layer), 'group-layer'),
			...group ? [opItem(groupIcons.merge, 'Merge group: its layers made one layer of pixels', () => this.mergeGroup(group), 'merge-group')]
				: this.mergeTarget(layer) ? [opItem(mergeIcons.down, `Merge down into ${this.mergeTarget(layer)!.name}`, () => this.mergeDown(layer), 'merge-down')]
				: [],
			opItem(menuIcon.trash, group ? 'Delete the group and its layers' : 'Delete layer', () => this.removeLayer(layer)),
		];
	}

	// The layer's masks. Without a mask, one is added: showing all, hiding all, showing what is selected or where the layer's pixels
	// are. With one, it is turned off and on, inverted, made the selection, put into the layer's pixels, or taken away. A vector mask
	// (not a shape's outline, which is the shape's) is turned off and on, inverted, drawn into the mask, or taken away.
	private maskItems(layer: Layer): CascadeItem[] {
		const {width, height} = this.stack, pixels = pixelLayer(layer);

		// the mask, and with it perhaps the layer's pixels or blocks, changed as one edit
		type State = Pick<Layer, 'mask' | 'blocks' | 'vectorMaskDensity' | 'vectorMaskFeather'> & {image: Pixels<4> | undefined};
		const state = (): State => ({mask: layer.mask, image: pixels?.image, blocks: layer.blocks, vectorMaskDensity: layer.vectorMaskDensity, vectorMaskFeather: layer.vectorMaskFeather});
		const put = (s: State) => () => {
			layer.mask		= s.mask;
			layer.blocks	= s.blocks;
			layer.vectorMaskDensity = s.vectorMaskDensity;
			layer.vectorMaskFeather = s.vectorMaskFeather;
			if (pixels && s.image)
				pixels.image = s.image;
			this.live.recompose();
		};
		const change = (label: string, to: Partial<State>) => {
			const before = state(), after = {...before, ...to};
			put(after)();
			Mode.history.record(label, put(before), put(after));
		};

		// (read as each is chosen: a toggle leaves the menu open, and what it shows changed)
		const selection = this.selection();
		// (a mask added is what is painted, as Photoshop has it)
		const add = (id: string, face: string, caption: string, mask: () => LayerMask) => ({id, face: () => face, caption: () => caption, select: () => {
			change('Add Layer Mask', {mask: mask()});
			this.editMask(layer, 'mask');
		}});
		const all = (shown: boolean): LayerMask => ({
			left: 0, top: 0, image: Pixels(new Uint8ClampedArray(0), 0, 0, 1),
			default: shown ? 255 : 0, disabled: false, inverted: false
		});
		// (chosen, as a layer is, the mask is what the tools draw on)
		const maskItem: CascadeItem = {
			id:			'mask',
			face:		() => svgFace(menuIcon.mask),
			caption:	() => !layer.mask ? 'Add mask' : `Mask${layer.mask.disabled ? ': off' : ''}${this.isEdited(layer, 'mask') ? ' (being painted)' : ' (click to paint it)'}`,
			active:		() => this.isEdited(layer, 'mask'),
			...(layer.mask ? {select: () => this.editMask(layer, 'mask')} : {}),
			children:	() => !layer.mask ? [
				add('mask-reveal', swatchFace('#fff'), 'Reveal all', () => all(true)),
				add('mask-hide', swatchFace('#000'), 'Hide all', () => all(false)),
				...(selection ? [add('mask-selection', svgFace(menuIcon.select), 'From selection', () => selectionMask(selection))] : []),
				...(pixels ? [{...opItem(menuIcon.alpha, 'From transparency', () => change('Add Layer Mask', transparencyMask(pixels))), id: 'mask-alpha'}] : []),
			] : [
				toggleItem({caption: 'Mask', face: svgFace(menuIcon.eye), get: () => !layer.mask?.disabled, set: on => layer.mask && change(on ? 'Enable Layer Mask' : 'Disable Layer Mask', {mask: {...layer.mask, disabled: !on}}), main: {id: 'mask-on'}}),
				toggleItem({caption: 'Inverted', face: svgFace(menuIcon.invert), get: () => !!layer.mask?.inverted, set: inverted => layer.mask && change('Invert Layer Mask', {mask: {...layer.mask, inverted}}), main: {id: 'mask-invert'}}),
				// (one that is not stays where it is when the layer is moved)
				toggleItem({caption: 'Linked to the layer', face: svgFace(menuIcon.link), get: () => !layer.mask?.unlinked, set: on => layer.mask && change(on ? 'Link Layer Mask' : 'Unlink Layer Mask', {mask: {...layer.mask, unlinked: on ? undefined : true}}), main: {id: 'mask-linked'}}),
				{...opItem(menuIcon.select, 'Load as selection', () => layer.mask && this.select(maskSelection(layer.mask, width, height), 'Load Selection')), id: 'mask-select'},
				...(pixels ? [{...opItem(menuIcon.apply, 'Apply to the layer', () => {
					const m = layer.mask;
					if (m)
						change('Apply Layer Mask', {mask: undefined, image: m.disabled ? pixels.image : appliedMask(pixels, m)});
				}), id: 'mask-apply'}] : []),
				...this.maskSoftness(layer, 'mask'),
				{...opItem(menuIcon.trash, 'Delete mask', () => change('Delete Layer Mask', {mask: undefined})), id: 'mask-delete'},
			],
		};

		const flags = () => maskBlock(layer.blocks)?.flags ?? 0;
		const setFlags = (label: string, f: number | undefined) => change(label, {blocks: withMaskFlags(layer.blocks!, f)});
		// (a layer with a fill of its own is a shape when it has a vector mask, which the shape editor gives it)
		if (!maskBlock(layer.blocks)) {
			return hasFill(layer.blocks) ? [maskItem] : [maskItem, {
				id:			'vector-mask-add',
				face:		() => svgFace(menuIcon.vectorMask),
				caption:	() => 'Add vector mask: a path that shows what is inside it',
				select:		() => {
					change('Add Vector Mask', {blocks: {...layer.blocks, vmsk: newVectorMask()}});
					this.editMask(layer, 'vector');
				},
			}];
		}
		const vectorItem: CascadeItem = {
			id:			'vector-mask',
			face:		() => svgFace(menuIcon.vectorMask),
			caption:	() => `${flags() & 4 ? 'Vector mask: off' : 'Vector mask'}${this.isEdited(layer, 'vector') ? ' (being edited)' : ' (click to edit its path)'}`,
			active:		() => this.isEdited(layer, 'vector'),
			select:		() => this.editMask(layer, 'vector'),
			children:	() => [
				toggleItem({caption: 'Vector mask', face: svgFace(menuIcon.eye), get: () => !(flags() & 4), set: on => setFlags(on ? 'Enable Vector Mask' : 'Disable Vector Mask', on ? flags() & ~4 : flags() | 4), main: {id: 'vector-mask-on'}}),
				toggleItem({caption: 'Inverted', face: svgFace(menuIcon.invert), get: () => !!(flags() & 1), set: on => setFlags('Invert Vector Mask', on ? flags() | 1 : flags() & ~1), main: {id: 'vector-mask-invert'}}),
				// (one that is not stays where it is when the layer is moved)
				toggleItem({caption: 'Linked to the layer', face: svgFace(menuIcon.link), get: () => !(flags() & 2), set: on => setFlags(on ? 'Link Vector Mask' : 'Unlink Vector Mask', on ? flags() & ~2 : flags() | 2), main: {id: 'vector-mask-linked'}}),
				...this.maskSoftness(layer, 'vector'),
				// (into the mask there is, as both hide the layer; one that is off is put in as it would be if it were on)
				{...opItem(menuIcon.pixels, 'Rasterize into the mask', () => {
					// (the densities are put in its pixels; the feather is the mask's own, or if it has none, the vector mask's)
					const m = layer.mask && !layer.mask.disabled ? layer.mask : undefined;
					const drawn = layer.blocks && vectorMask({...layer, blocks: withMaskFlags(layer.blocks, flags() & ~4)}, width, height);
					if (drawn)
						change('Rasterize Vector Mask', {blocks: withMaskFlags(layer.blocks!, undefined), vectorMaskDensity: undefined, vectorMaskFeather: undefined,
							mask: {...masksOver(m ? [m, drawn] : [drawn], width, height), feather: m ? m.feather : drawn.feather}});
				}), id: 'vector-mask-rasterize'},
				{...opItem(menuIcon.trash, 'Delete vector mask', () => change('Delete Vector Mask', {blocks: withMaskFlags(layer.blocks!, undefined), vectorMaskDensity: undefined, vectorMaskFeather: undefined})), id: 'vector-mask-delete'},
			],
		};
		return [maskItem, vectorItem];
	}

	// the density and feather of a layer's mask or vector mask, in its strip, and in the menu itself while it is what is edited
	private maskSoftness(layer: Layer, what: 'mask' | 'vector') {
		return what === 'mask'
			? this.softnessItems(layer, 'mask', 'Mask', () => layer.mask?.density, () => layer.mask?.feather, (density, feather) => {
				if (layer.mask)
					layer.mask = {...layer.mask, density, feather};
			})
			: this.softnessItems(layer, 'vector-mask', 'Vector Mask', () => layer.vectorMaskDensity, () => layer.vectorMaskFeather, (density, feather) => {
				layer.vectorMaskDensity = density;
				layer.vectorMaskFeather = feather;
			});
	}

	// A mask's density (shown as a percentage) and feather (in pixels), each turned a step at a time as one edit: what they are not
	// made is left out (255 and 0, which is how the file has them)
	private softnessItems(layer: Layer, id: string, label: string, density: () => number | undefined, feather: () => number | undefined, put: (density?: number, feather?: number) => void): CascadeItem[] {
		const set = (d?: number, f?: number) => {
			put(d === undefined || d >= 255 ? undefined : d, f === undefined || f <= 0 ? undefined : f);
			this.live.recompose();
		};
		return [
			{...valueItem({
				label: 'density', caption: `${label} density`, min: 0, max: 100, presets: [0, 25, 50, 75, 100],
				get: () => Math.round((density() ?? 255) / 2.55),
				set: v => Mode.history.adjust(layer, `${label} Density`, () => density(), d => set(d, feather()), Math.round(v * 2.55)),
				step: (v, steps) => v + 5 * steps,
			}), id: `${id}-density`},
			{...valueItem({
				label: 'feather', caption: `${label} feather (pixels)`, min: 0, max: 250, presets: [0, 1, 2, 5, 10, 25],
				get: () => feather() ?? 0,
				set: v => Mode.history.adjust(layer, `${label} Feather`, () => feather(), f => set(density(), f), v),
				step: (v, steps) => Math.max(0, v + steps),
			}), id: `${id}-feather`},
		];
	}

	// the masks that hide some of the layer, as it is now: its mask (if on) and its vector mask (drawn, if on), unfeathered
	private masksOn(layer: Layer): LayerMask[] {
		const {width, height} = this.stack, vmask = vectorMask(layer, width, height);
		return [...(layer.mask && !layer.mask.disabled ? [layer.mask] : []), ...(vmask ? [vmask] : [])];
	}

	// A layer's icon in the strip: mostly its picture, with a text or shape layer's kind at its top left. An adjustment is its icon, and
	// a solid fill layer with no shape its swatch, unless one has a colour (a colorize's, a tint's) or masks that hide some of it: then
	// it is that colour (or, with none, the masks' grey) where the masks leave it, with the icon at its top left. A gradient fill is its
	// gradient as it is drawn (its angle, its style), so too. Masks not shown that way are a small grey picture at the bottom right.
	// Either is outlined while one of the masks is edited.
	private layerFace(layer: Layer) {
		const {width, height} = this.stack, masks = this.masksOn(layer), edited = this.isEdited(layer, 'mask') || this.isEdited(layer, 'vector');
		if (layer.kind === 'group')
			return this.withMaskBadge(svgFace(groupIcons.group), layer, masks, edited);

		// (a fill layer with no shape is its fill all over; with one, it is a shape layer, which the thumbnail draws)
		const swatch = pixelLayer(layer) && fillSwatch(layer.blocks);
		if (layer.kind === 'adjustment' || swatch) {
			const {w, h} = thumbSize(width, height, THUMB_SIZE), keep = masksSmall(masks, width, height, w, h), icon = adjustmentIcon(layer.blocks);
			const fill = swatch ? ownFill(layer.blocks) : undefined, gradient = fill && fill.type !== 'solid';
			if (!keep && !gradient && !(!swatch && adjustmentColour(layer.blocks)))
				return this.withMaskBadge(swatch ? swatchFace(swatch) : svgFace(icon ?? ''), layer, masks, edited);
			// (a solid fill's pixels are made by the compositor when it wants them, and a gradient's are painted: see fillLayer)
			const picture = gradient
				? layerThumbnail(width, height, THUMB_SIZE, shown(layer, width, height) as PixelLayer, keep)
				: colourThumbnail(w, h, fill?.type === 'solid' ? fill.colour : adjustmentColour(layer.blocks), keep);
			const face = withKind(thumbFace(picture, !!keep && edited), icon);
			return keep ? face : this.withMaskBadge(face, layer, masks, edited);
		}

		const face = thumbFace(layerThumbnail(width, height, THUMB_SIZE, layer));
		return this.withMaskBadge(withKind(face, layer.kind === 'text' ? textIcon : layer.kind === 'shape' ? shapeIcon : undefined), layer, masks, edited);
	}

	// A face with what the masks leave as a small grey picture at its bottom right, if the layer has any (on or off)
	private withMaskBadge(face: string, layer: Layer, masks: LayerMask[], edited: boolean) {
		if (!masks.length && !layer.mask && !maskBlock(layer.blocks))
			return face;
		// (made 32 across and shown 12 css pixels across, zoomed with the icons, so it is smooth at any of their sizes)
		const {width, height} = this.stack, {w, h} = thumbSize(width, height, 32), shown = 12 / Math.max(width, height);
		const keep = masksSmall(masks, width, height, w, h);
		const ctx = createElement('canvas', {width: w, height: h}).getContext('2d')!, out = ctx.createImageData(w, h);
		for (let i = 0; i < w * h; i++) {
			const v = keep ? keep[i] : 255;
			out.data.set([v, v, v, 255], i * 4);
		}
		ctx.putImageData(out, 0, 0);
		return `<span style="position:relative;display:inline-block;line-height:0">${face}<img draggable="false" src="${ctx.canvas.toDataURL()}" style="position:absolute;zoom:var(--cascade-scale,1);right:-3px;bottom:-3px;width:${Math.max(1, Math.round(width * shown))}px;height:${Math.max(1, Math.round(height * shown))}px;pointer-events:none;outline:1px solid ${edited ? 'var(--vscode-focusBorder, #08f)' : 'rgba(128,128,128,0.8)'}"></span>`;
	}

	// The current layer's masks shown over the picture: as a red veil over what they hide, or alone, in grey
	private viewMask?: 'over' | 'alone';

	// the masks drawn over the picture, by the layer shader, from their textures
	private drawMaskView() {
		const layer = this.viewMask && !this.fanned ? this.layer : undefined, masks = layer && this.masksOf(layer);
		if (masks && (masks.mask || masks.vmask)) {
			const {width, height} = this.stack;
			drawQuad(canvas3d, programLayer, blank, imageRect({width, height}), {...masks, view: this.viewMask}, 1, planeMvp(this.pictureMatrix(), float3x3.identity()));
		}
	}

	// whether this layer's mask or vector mask is what is edited
	private isEdited(layer: Layer, what: 'mask' | 'vector') {
		return this.live.editing === what && this.live.layer === layer;
	}
	// the current layer's mask or vector mask edited from now on, or (with neither) its pixels, shape or text
	private edit(what: 'mask' | 'vector' | undefined) {
		this.live.editing = what;
		this.live.recompose();
	}
	// the layer's mask or vector mask made what is edited, as choosing a layer makes its pixels that (it is chosen first, if it is not)
	private editMask(layer: Layer, what: 'mask' | 'vector') {
		if (this.live.layer !== layer)
			this.makeCurrent(layer);
		this.edit(what);
	}

	// The current layer's shape, when it has one the shape editor can edit: the editor is over the picture in place of the tools,
	// and what it does is the layer's (see openShape in shapeedit.ts)
	private shape?:		ShapeSession;
	private text?:		TextEditor;		// likewise the editor of the current layer's text, if it has some
	private focusText	= false;		// the text just made is to be typed into
	private previewFrame = 0;			// the frame the session is next shown on the picture in, while it is being changed
	private fanned		= false;

	// the shape editor over the picture if the current layer is a shape (and the layers are not fanned out), opened again from
	// the layer's blocks if they have been changed by something else (an undo); else the tools
	private syncShape() {
		// (while a mask is painted, the tools are over the picture whatever the layer is; while a vector mask is edited, its path is
		// the shape editor's)
		const vector = !this.fanned && this.editing === 'vector' ? this.layer : undefined;
		const layer = this.fanned || this.editing ? undefined : pixelLayer(this.layer);
		const s = this.shape;
		const edited = vector ?? layer;
		if (!(s && s.layer === edited && s.blocks === edited?.blocks && !!s.mask === !!vector)) {
			cancelAnimationFrame(this.previewFrame);
			this.shape = vector ? openVectorMask(vector, this.stack) : layer && openShape(layer, this.stack);
			shapeEditor ??= Object.assign(new ShapeEditor(Mode.canvas), {guides: Mode.guides});		// (which snaps to the picture's guides; their strips are the picture's)
			shapeEditor.open(this.shape && this, this.shape);
		}
		if (!this.text?.has(layer)) {
			cancelAnimationFrame(this.previewFrame);
			textEditor ??= new TextEditor(Mode.canvas);
			this.text	= textEditor.open(this, layer, this.focusText);
			this.focusText = false;
		}
	}

	// what a layer is made, as one edit
	public replace<K extends keyof PixelLayer>(layer: PixelLayer, label: string, after: Pick<PixelLayer, K>) {
		const before = {} as Pick<PixelLayer, K>;
		for (const k in after)
			before[k] = layer[k];
		const set = (v: Pick<PixelLayer, K>) => {
			Object.assign(layer, v);
			this.live.recompose();
		};
		set(after);
		Mode.history.record(label, () => set(before), () => set(after));
	}

	/** The layer is shown as it is again, not as the shape (or text) being changed would make it. */
	endPreview() {
		cancelAnimationFrame(this.previewFrame);
		this.live.recompose();
	}

	// the shape (or text) as it is being changed, shown in place of the layer (which is left as it was) on the next frame
	previewEdit() {
		cancelAnimationFrame(this.previewFrame);
		this.previewFrame = requestAnimationFrame(() => {
			const s = this.shape ?? this.text;
			if (!s)
				return;
			const shown = {...s.layer, ...s.state()}, {width, height} = this.stack;
			this.compositor.compose(width, height, this.stack.layers, undefined, l => l === s.layer ? shown : l);
			this.texture = this.compositor.texture;
			this.redraw();
		});
	}

	// the shape (or text) as it is now made the layer's, as an edit
	commitEdit(label: string, key?: string) {
		const s = this.shape ?? this.text;
		if (!s)
			return;
		cancelAnimationFrame(this.previewFrame);
		const layer = s.layer, after = s.state();
		s.blocks = after.blocks!;		// (which the editor has: it is not opened again from them)
		const pixels = after.image && pixelLayer(layer);
		const get = (): ShapeState => pixels ? {image: pixels.image, left: pixels.left, top: pixels.top, blocks: layer.blocks} : {blocks: layer.blocks};
		const set = (v: ShapeState) => {
			Object.assign(layer, v);
			this.live.recompose();
		};
		if (key) {
			Mode.history.adjust(key, label, get, set, after);
		} else {
			const before = get();
			set(after);
			Mode.history.record(label, () => set(before), () => set(after));
		}
	}

	override activate() {
		super.activate();
		this.syncShape();
	}
	override dispose() {
		cancelAnimationFrame(this.previewFrame);
		if (this.shape || this.text) {
			this.shape = this.text = undefined;
			shapeEditor?.open();
			textEditor?.open();
		}
		this.fan.dispose();
		this.compositor.release();
		this.texture = undefined;		// (the compositor's)
		super.dispose();
	}
	override fit() {
		if (this.fan?.active)
			this.fan.navigation.fit();
		else
			this.pan.fit();
	}

	override redraw() {
		if (this.fan?.active) {
			canvas3d.initViewport();
			programBG.draw({u_viewport: [Mode.canvas.width, Mode.canvas.height]});
			this.fan.draw();
			return;
		}
		super.redraw();
		this.drawMaskView();
		if (this.shape)
			shapeEditor?.draw();
		this.text?.draw();
	}
	override tooltip(clientX: number, clientY: number): string|undefined {
		return this.fan?.active ? undefined : super.tooltip(clientX, clientY);
	}

	override pictureSize() {
		return float2(this.stack.width, this.stack.height);
	}

	// the tools draw on the current layer's mask, if it has one and it is to be painted, else its pixels
	private edited?: 'mask' | 'vector';
	// what of the current layer is edited, if not its pixels (or its shape, or text): its mask or vector mask
	private get editing() { return this.edited; }
	private set editing(what: 'mask' | 'vector' | undefined) {
		if ((what === 'mask') !== (this.edited === 'mask'))		// (only a painted mask is a target)
			this.targetChanged();
		this.edited = what;
	}
	private maskPainted() {
		return this.editing === 'mask' ? this.layer?.mask : undefined;
	}
	override target() {
		const mask = this.maskPainted();
		return mask ? maskPicture(mask, this.stack.width, this.stack.height) : pixelLayer(this.layer)?.image;
	}
	// the current layer's colour (or its mask's grey, if that is painted), and off it the picture's
	override pick(x: number, y: number) {
		const mask = this.maskPainted();
		const here = mask ? greyRGBA(getPlacedPixel(mask, x, y)) : asRGBA(getPlacedPixel(pixelLayer(this.layer), x, y));
		if (here)
			return here;
		const c = this.compositor;
		const d = c && x >= 0 && y >= 0 && x < c.width && y < c.height ? c.read(new float2.extent(float2(x, y), float2(x + 1, y + 1))) : undefined;
		return d && asRGBA(d);
	}
	// the layer (or mask) it was pointed at on, whichever is drawn on (the point on the layer's own pixels), or all the picture shows
	override cloneSource(at: float2, all: boolean): CloneSource | undefined {
		if (all) {
			const {width, height} = this.stack, data = this.compositor.read(imageRect({width, height}));
			return data && {at, from: Pixels<4>(data as Uint8ClampedArray<ArrayBuffer>, width, height)};
		}
		const mask = this.maskPainted();
		if (mask)
			return this.live.layer?.mask === mask ? {at, from: maskPicture(mask, this.stack.width, this.stack.height)} : undefined;
		const layer = pixelLayer(this.layer);
		return layer && this.live.stack.all().includes(layer) ? {at: float2(at.x - layer.left, at.y - layer.top), from: layer.image} : undefined;
	}

	override menu() {
		const stack = this.stack;
		if (!stack)
			return [];

		const add: CascadeItem = {face: () => svgFace(menuIcon.plus), caption: () => 'New layer', select: () => this.addNewLayer() };
		// (above the current layer, or in the current group; and current, so that new layers go into it)
		const group: CascadeItem = {id: 'new-group', face: () => svgFace(groupIcons.add), caption: () => 'New group', select: () => this.addLayer(
			{kind: 'group', name: this.uniqueLayerName('Group'), opacity: 1, visible: true, blend: 'pass', layers: [], open: true}, 'New Group')
		};
		
		const text: CascadeItem = {face: () => svgFace(textIcon), caption: () => 'New text layer', select: () => {
			// a new text layer with its text to be typed
			const name = this.uniqueLayerName('Text');
			const {width, height} = this.stack;
			this.focusText = true;
			this.addLayer(newTextLayer(
				name,
				'Text',
				float2(Math.round(width / 10), Math.round(height / 2)),
				Math.max(8, Math.round(height / 12)),
				stack.all().find(l => l.kind === 'text')?.blocks
			));
		} };

		const adjust = newAdjustmentItem((name, blocks) => {
			name = this.uniqueLayerName(name);
			const {width, height} = stack;
			this.addLayer(layerKind(blocks) === 'adjustment'
				? {kind: 'adjustment', name, opacity: 1, visible: true, blend: 'norm', blocks}
				: {kind: 'shape', name, left: 0, top: 0, opacity: 1, visible: true, blend: 'norm', blocks, image: {data: new Uint8ClampedArray(width * height * 4), width, height}});
		});

		const merge: CascadeItem = {id: 'merge', face: () => svgFace(mergeIcons.visible), caption: () => 'Merge the layers', children: () => [
			{...opItem(mergeIcons.visible, 'Merge visible: the layers that show made one (hidden ones stay)', () => this.mergeVisible()), id: 'merge-visible'},
			{...opItem(mergeIcons.flatten, 'Flatten image: all of it made one layer (hidden ones go)', () => this.flattenImage()), id: 'flatten-image'},
		]};

		const urls = new Map<Layer, string>();	// (the menu is made again each time it comes up, so these are as the pictures are then)

		const layer = this.layer;

		const view = viewItem(() => {
			const live = this.live, layer = live.layer;
			const view = (how: 'over' | 'alone', on: boolean) => {
				live.viewMask = on ? how : undefined;
				live.redraw();
			};
			return [
				viewToggle(live, live.fan),
				...(layer && (layer.mask || maskBlock(layer.blocks)) ? [
					toggleItem({caption: 'Show the masks over the picture', face: svgFace(menuIcon.mask), get: () => live.viewMask === 'over', set: on => view('over', on), main: {id: 'mask-over'}}),
					toggleItem({caption: 'Show the masks alone', face: svgFace(menuIcon.invert), get: () => live.viewMask === 'alone', set: on => view('alone', on), main: {id: 'mask-alone'}}),
				] : []),
			];
		});


		const runItem = (id: string, icon: string, caption: string): CascadeItem => ({
			id,
			face:		() => svgFace(icon),
			caption:	() => caption,
			select:		() => (this.run(id), true)
		});
		const by = (factor: 2 | 4 | 8): CascadeItem => runItem(
			`upscale${factor}`,
			`<path d="M2.5 13.5v-4h4v4z M2.5 13.5l9-9M7.5 2.5h6v6"/>`,
			`Upscale ${factor}x (the first use fetches a neural network, and takes a moment)`
		);

		const transformable = this.shape ? 'none' : this.text ? 'affine' : 'any';

		return [
			...super.menu(),
			view,
			...(shapeEditor?.items() ?? []),
			...(this.text?.items() ?? []),
			...(layer && this.editing && (this.editing === 'mask' ? layer.mask : maskBlock(layer.blocks)) ? this.maskSoftness(layer, this.editing) : []),

			...this.transformer.menu([
				...transformable === 'none' ? [] : [
					this.transformer.item('transform-layer', cascadeIcons.transform, 'Free Transform (Enter applies, Esc cancels)', () => this.beginTransform(pixelLayer(this.layer)), transformable === 'affine'),
					this.transformer.item('transform-image', cascadeIcons.image, 'Transform Image: all of it, onto a canvas that fits', () => this.beginTransform()),
				],
				runItem('flipHorizontal',		transformIcons.flipH, 'Flip Horizontal'), 				
				runItem('flipVertical',			transformIcons.flipV, 'Flip Vertical'), 					
				runItem('rotateClockwise',		transformIcons.rotateCW, 'Rotate 90° Clockwise'), 		
				runItem('rotateAnticlockwise',	transformIcons.rotateACW, 'Rotate 90° Anticlockwise'), 	
				runItem('crop',					'<path d="M4.5 1.5v10h10M1.5 4.5h10v10"/>', 'Crop to Selection'),
				...this.text?.warpItems() ?? [],
				{
					id:			'upscale',
					face:		() => svgFace(`<path d="M2.5 13.5v-4h4v4z M2.5 13.5l9-9M7.5 2.5h6v6"/>`),
					caption:	() => 'Upscale with a neural network: sharper than resampling, but it makes up detail',
					children:	() => [by(2), by(4), by(8)],
				},
			]),

			layerChooser('Layer',
				() => stack.layers ?? [],
				() => this.layer!,
				layer => this.makeCurrent(layer),
				layer => layer.name,
				layer => {
					let face = urls.get(layer);
					if (face === undefined)
						urls.set(layer, face = this.layerFace(layer));
					return face;
				},
				layer => this.layerItems(layer),
				layer => this.fan.highlight(layer && layer.kind !== 'group' ? stack.leaves().indexOf(layer) : undefined),
				// (in the strip it is in: the stack's, or its group's)
				layer => reversedDrag(this.dragger(place => {
					const {list} = stack.parent(layer), from = list.indexOf(layer), to = Math.max(0, Math.min(list.length - 1, place));
					if (to !== from)
						list.splice(to, 0, ...list.splice(from, 1));
				}), () => stack.parent(layer).list.length),
				[add, group, text, adjust, merge, this.compsItem()],
				true,
				layer => layer.kind === 'group' ? layer.layers : undefined,
			),
		];
	}

	// a layer's pixels, which may lie anywhere on the canvas
	override changed(changed: Pixels<4>, rect?: float2.extent) {
		// (a mask's picture is over the whole canvas)
		const mask = paintedMask(changed, rect);
		if (mask) {
			for (const l of this.stack.all())
				if (l.mask?.image === mask)
					forgetEffects(l);
			this.compositor.uploadMask(mask, rect);
			this.recompose(rect);
			return;
		}
		const layer = this.stack?.holding(changed);
		if (layer)
			forgetEffects(layer);		// (a style follows what the layer shows)
		if (layer)
			this.compositor.upload(layer, rect);
		const shift = layer && float2(layer.left, layer.top);
		this.recompose(shift && rect ? new float2.extent(rect.min.add(shift), rect.max.add(shift)) : undefined);
	}
	override shownBy(image: Pixels) {
		const layer = this.stack?.holding(image);
		const texture = layer && !layer.effect ? this.compositor.layerTexture(layer) : undefined;
		if (texture) {
			const base = canvas3d.offscreenOn(texture, image.width, image.height);
			return base && {...base,
				end: () => {
					base.end(); 
					forgetEffects(layer!);
					this.recompose();
				}
			};
		}
	}

	// the start of a transform: what of the canvas it is of
	beginTransform(layer?: PixelLayer): TransformSession | undefined {
		if (!this.image || !programLayer)
			return undefined;

		const whole		= imageRect(this.image);
		const selection = this.selection();
		
		if (!layer) {
			// the whole picture is to be transformed: carried over the background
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
				end: (carry, keep) => {
					this.preview = undefined;
					this.redraw();
					return carry && this.warp(layer, carry, undefined, undefined, keep);
				},
			};

		} else if (selection && layer.left === 0 && layer.top === 0 && layer.image.width === this.image.width && layer.image.height === this.image.height) {
			// a layer's selected part is carried, over the rest of it
			const {floating, rest} = liftSelection(layer.image, selection), whole = imageRect(layer.image);
			const own = canvas3d.createTextureFromImage(floating), left = canvas3d.createTextureFromImage(rest);
			this.recompose(undefined, layer);	// (the layer is left out, to be drawn on its own)
			return {
				box: selection.bounds(), label: 'Free Transform', selection,
				update: carry => {
					const [matrix, warp] = planar(carry);
					this.preview = () => {
						// (the textures are got before any is bound: making one binds it)
						const masks = this.masksOf(layer), opacity = layer.visible ? layer.opacity : 0.3;
						this.drawFlat();
						drawQuad(canvas3d, programLayer, left, whole, masks, opacity, planeMvp(this.pictureMatrix(), float3x3.identity()));
						drawQuad(canvas3d, programLayer, own, whole, masks, opacity, planeMvp(this.pictureMatrix(), matrix), undefined, warp);
					};
					this.redraw();
				},
				end: carry => {
					this.preview = undefined;
					canvas3d.deleteTexture(own);
					canvas3d.deleteTexture(left);
					this.recompose();
					return carry && this.warp(layer, carry, selection);
				},
			};

		} else {
			const r = alphaExtent(layer.image);
			if (!r)
				return undefined;

			this.recompose(undefined, layer);	// (the layer is left out, to be drawn on its own as it is carried)
			const shift = float2(layer.left, layer.top);
			return {
				box: new float2.extent(r.min.add(shift), r.max.add(shift)), label: 'Free Transform',
				update: carry => {
					const [matrix, warp] = planar(carry);
					this.preview = () => {
						// (the textures are got before any is bound: making one binds it)
						const texture = this.compositor.layerTexture(layer), masks = this.masksOf(layer);
						this.drawFlat();
						if (texture)
							drawQuad(canvas3d, programLayer, texture, placedRect(layer), masks, layer.visible ? layer.opacity : 0.3, planeMvp(this.pictureMatrix(), matrix), undefined, warp);
					};
					this.redraw();
				},
				end: carry => {
					this.preview = undefined;
					this.recompose();
					return carry && this.warp(layer, carry, selection);
				},
			};
		}
	}

	// What carrying `carry` (from the picture's coordinates) over the picture does: of a layer (the pixels of the selection in it, if there is
	// one), or, of none, all the picture (or the part of it a selection covers: a crop), on a canvas that fits what is carried. The pixels of
	// a layer onto an area are resampled unless `pixels` makes them some other way. The edit, as undo and redo.
	// (all the picture, without a layer, onto a canvas that holds it, or what of it is in `keep`)
	async warp(layer: PixelLayer|undefined, carry: Carry, selection?: Selection, pixels?: <P extends Pixels>(image: P, area: float2.extent) => P | undefined, keep?: float2.extent) {
		if (!this.image || !this.stack)
			return undefined;

		const layers	= this.stack;
		const before	= layers.snapshot(this.layer);	// (whatever is done, the same layer is current)
		const selbefore	= this.selection();					// (which an undo puts back)
		const rect		= imageRect(before);

		const floating = !!layer && !!selection;					// (what a selection covers is lifted, and carried alone)
		let after: Snapshot | undefined;
		let selafter: Selection | undefined;

		if (floating) {
			const index = before.current;
			after		= {...before, layers: await mapLayersAsync(before.layers, async (l, k) => {
				const p = k === index ? pixelLayer(l) : undefined;
				return p ? {...p, image: await warpSelected(p.image, selection, carry)} : l;
			})};
			selafter	= await selection.warp(carry, imageRect(before));

		} else {
			// (all the picture is carried onto a canvas that holds it, whose corner is where its own bounds begin)
			let size = rect.size();
			if (!layer) {
				const bounds = carriedBounds(carry, keep ?? rect);
				if (!bounds || bounds.empty())
					return undefined;
				carry	= shiftCarry(carry, float2(0, 0), bounds.min.neg());
				size	= bounds.size();
			}
			const carried	= carry;

			// (a mask that is not linked to its layer stays where it is when that alone is moved)
			async function moveLayer(layer: Layer, move: <P extends PlacedPixels>(p: P) => Promise<P>, alone?: boolean): Promise<Layer> {
				const mask = layer.mask && (alone && layer.mask.unlinked ? layer.mask : {...layer.mask, ...await move(layer.mask)}), pixels = pixelLayer(layer);
				return pixels ? {...pixels, ...await move(pixels), mask} : {...layer, mask};
			}

			async function moveLayers(before: Snapshot, move: <P extends PlacedPixels>(p: P) => Promise<P>, layer?: Layer) {
				return {...before, layers: await mapLayersAsync(before.layers, (l, i) => layer && i !== before.current ? l : moveLayer(l, move, !!layer))};
			}

			after = await moveLayers(before, async p => {
				const local = shiftCarry(carried, float2(p.left, p.top));	// (from the pixels' own coordinates)
				let area = carriedBounds(local, imageRect(p.image));
				if (area && layer)
					area = area.intersect(rect);
				if (!area || area.empty())
					return p;
				return {left: area.min.x, top: area.min.y, image: (pixels?.(p.image, area) ?? await warpPixels(p.image, local, area))} as typeof p;
			}, layer);
			after.width		= size.x;
			after.height	= size.y;
		}

		// the vector data that layers keep (a shape's path and its gradients) goes where the picture is carried, as the pixels did
		if (after && !floating) {
			const map: ((x: number, y: number) => [number, number]) = (x, y) => {
				const p = carryPoint(carry, float2(x, y));
				return [p.x, p.y];
			};
			const moved = after;
			after = {...moved, layers: mapLayers(moved.layers, (l, i) =>
				l.blocks && (!layer || i === before.current && !((maskBlock(l.blocks)?.flags ?? 0) & 2)) ? {...l, blocks: transformBlocks(l.blocks, map, before, moved)} : l)};
		}

		if (!after)
			return undefined;

		// a text layer that is carried has its text carried, and set again (so it is crisp, not warped pixels); and what the picture measures in
		// pixels (its layers' styles, the softness of their masks) is as many as the picture is bigger
		if (!floating) {
			const {width, height} = after;
			const m = carry instanceof Warp ? undefined : carry.scale(1 / carry.z.z), scale = m ? Math.sqrt(Math.abs(m.x.x * m.y.y - m.x.y * m.y.x)) : 1;
			after = {...after, layers: mapLayers(after.layers, (l, i) => {
				if (layer && i !== before.current)
					return l;
				const set = l.kind === 'text' ? carryText(l, carry, width, height) : l;
				return layer || Math.abs(scale - 1) < 1e-6 ? set : scaledMeasures(set, scale);
			})};
		}

		const use		= (s: Snapshot, sel?: Selection) => () => {
			const self = this.live, layers = self.stack;
			layers.restore(s);
			self.layer = layers.all()[s.current];
			const pixels = pixelLayer(self.layer);
			if (pixels)
				expand(pixels, layers.width, layers.height);	// what the tools draw on covers the canvas
			self.fan.reset();
			if (self.image.width !== layers.width || self.image.height !== layers.height)
				self.image	= createPixels(imageType(self.image), layers.width, layers.height);
			self.pan.width	= self.image.width;
			self.pan.height	= self.image.height;
			self.recompose();
			if (!layer)
				self.fit();
			self.setSelection(sel);
			self.redraw();
		};
		use(after, selafter)();
		return {undo: use(before, selbefore), redo: use(after, selafter)};
	}

	// what is put on it (images dropped or pasted, shapes traced) as layers above the current one
	override async put(items: Put[], label?: string) {
		this.insertLayers(await LayeredMode.layersOf(items, this.stack), label ?? LayeredMode.putLabel(items));
	}
	override takes() {
		return true;
	}

	// Things put on a picture as layers: images where they were put, shapes as shape layers (the images first; other kinds are not taken)
	private static async layersOf(items: Put[], stack: {width: number, height: number}) {
		const images = items.filter(isImage).map(it => ({...newLayer(it.name, it.pixels), left: it.left ?? 0, top: it.top ?? 0}));
		const shapes = items.filter(isNewShape);
		return [...images, ...shapes.length ? await newShapeLayers(shapes, stack) : []];
	}
	private static putLabel(items: Put[]) {
		return items.length > 1 ? 'Add Layers' : 'Add Layer';
	}

	/** A picture with layers in place of a plain one, with what is put on it over it (a copy of the picture is the background), as one edit
	 *  that an undo takes back to a plain one (`plain` makes it again: a mode left is disposed of, so each undo and redo makes its own) */
	static async over(image: Pixels<4>, items: Put[], label = LayeredMode.putLabel(items), plain: () => PanMode, view = viewOf(image)) {
		const {width, height} = image;
		const shaders = await Promise.all([shader('2d'), shader('composite'), shader('effect'), shader('blur')] as const);
		const layers = [newLayer('Background', Pixels(image.data.slice(), width, height)), ...await LayeredMode.layersOf(items, {width, height})];
		const own = Pixels(image.data.slice(), width, height);	// (what the picture with layers composes into)
		const switchTo = (next: PanMode) => {
			if (mode instanceof PanMode) {
				next.pan.scale	= mode.pan.scale;
				next.pan.offset	= mode.pan.offset;
			}
			Mode.enter(next);
			mode.redraw();
		};
		const redo = () => {
			const next = new LayeredMode(own, layers, ...shaders);
			next.view = view;
			switchTo(next);
		};
		redo();
		Mode.history.record(label, () => switchTo(plain()), redo);
	}

	// Layers put above the current one (or in the current group), the last of them current: all of it one edit
	private insertLayers(made: PixelLayer[], label: string) {
		if (made.length)
			this.rearrange(label, () => this.insert(made), made[made.length - 1]);
	}

	// the picture again from the layers (all of it, or a part), and what shows of it
	recompose(area?: float2.extent, carried?: Layer) {
		if (this.compositor && this.stack) {
			// (the layer being transformed is drawn on its own, as it is carried)
			this.compositor.compose(this.stack.width, this.stack.height, this.stack.layers, area, carried && (l => l === carried ? {...l, visible: false} : l));
			this.texture = this.compositor.texture;
			if (this.live === this)
				this.syncShape();
			this.redraw();
		}
	}


	// The picture made `factor` times the size, as one edit: each layer of pixels is made bigger by the network, and the rest (masks, shapes, other
	// layers' pixels) carried by the warp like any other scaling, which the network is not needed for. A layer of text is set again at the new size, a shape's path and
	// a layer style's measurements go with the picture. (A shape's pixels are the old ones made bigger, until its path is edited.)
	private async upscaleLayers(factor: 2 | 4 | 8) {
		const bigger = new Map<Pixels, Pixels>();
		for (const l of this.stack.all()) {
			if (l.kind === 'image' && l.image.width && l.image.height) {
				const result = await upscale(l.image, factor);
				if (!result)
					return false;
				bigger.set(l.image, result);
			}
		}
		// (what has been done meanwhile is what is upscaled: the layers whose pixels have changed are warped, as the rest are)
		const carry = float3x3(float3(factor, 0, 0), float3(0, factor, 0), float3(0, 0, 1));
		const entry = await this.warp(undefined, carry, undefined, image => bigger.get(image) as typeof image | undefined);
		if (entry)
			Mode.history.push(entry, 'Upscale');
		return !!entry;
	}

	override run(op: string, params?: Record<string, any>) {
		const layers = this.stack;
		const selection = this.selection();

		switch (op) {
			case 'newLayer':	this.addNewLayer(); return true;
			case 'deleteLayer':	return this.layer ? (this.removeLayer(this.layer), true) : false;
			case 'raiseLayer':	return this.layer ? (this.moveLayer(this.layer, 1), true) : false;
			case 'lowerLayer':	return this.layer ? (this.moveLayer(this.layer, -1), true) : false;
			case 'mergeDown':	return !!this.layer && this.mergeDown(this.layer);
			case 'mergeVisible': return this.mergeVisible();
			case 'flattenImage': return this.flattenImage();
			case 'upscale2':
			case 'upscale4':
			case 'upscale8':	return this.upscaleLayers(Number(op.slice(7)) as 2 | 4 | 8);

			case 'flipHorizontal':
			case 'flipVertical':
			case 'rotateClockwise':
			case 'rotateAnticlockwise':
			case 'crop':
				return this.transformer.document(op, () => this.beginTransform(), float2(layers.width, layers.height), selection);

			default:			return super.run(op, params);
		}
	}

	// a layer moved to other places in the order as it is dragged (`to` puts it at one): it is one edit when it is dropped
	private dragger(to: (place: number) => void): CascadeDrag {
		const stack = this.stack;
		let before: Arrangement | undefined;
		const changed = () => this.live.recompose();
		const put = (a: Arrangement) => () => {
			stack.arrange(a);
			changed();
		};
		return {
			begin() {
				before = stack.arrangement();
			},
			to(place: number) {
				if (!before)
					return;
				to(place);
				changed();
			},
			drop() {
				const was = before;
				before = undefined;
				const after = stack.arrangement();
				if (was && [...after].some(([group, list]) => list.length !== was.get(group)?.length || list.some((l, i) => l !== was.get(group)?.[i])))
					Mode.history.record('Move Layer', put(was), put(after));
			}
		};
	}

	override raw(type: string) {
		if (!this.image)
			return;
		if (this.compositor)
			this.image.data.set(this.compositor.read(imageRect(this.image))!);
		
		if (!type || type === 'image/x-rgba') {
			const record = (layer: Layer, blend = layer.blend, blocks = layer.blocks): LayerData => {
				const m		= layer.mask;
				const mask	= m && {left: m.left, top: m.top, width: m.image.width, height: m.image.height, default: m.default, disabled: m.disabled, inverted: m.inverted, unlinked: m.unlinked, density: m.density, feather: m.feather, data: m.image.data};
				const p		= pixelLayer(layer);
				const ext	= p && alphaExtent(p.image);
				const size	= ext?.size() ?? float2(0, 0);
				const off 	= ext && p ? float2(p.left, p.top).add(ext.min) : float2(0, 0);

				return {
					name:	layer.name, opacity: layer.opacity, visible: layer.visible, blend, clipped: layer.clipped, blocks,
					left: 	off.x, top: off.y, width: size.x, height: size.y,
					data:	ext && p ? cropPixels(p.image, ext).data.slice() : new Uint8ClampedArray(0),
					values:	this.view.info(),
					mask:	mask && {...mask, data: (mask.data as Uint8ClampedArray).slice().buffer},
					vectorMaskDensity: layer.vectorMaskDensity, vectorMaskFeather: layer.vectorMaskFeather,
				};
			};
			// A group is its end, its layers, then itself, as a file has them: its section says what its blend mode is (the record's is normal
			// if it passes through, as Photoshop writes it)
			const end: Layer = {kind: 'group', name: '</Layer group>', opacity: 1, visible: true, blend: 'norm', layers: [], open: false};
			const records = (layers: Layer[]): LayerData[] => layers.flatMap(layer => {
				if (layer.kind !== 'group')
					return [record(layer)];
				const {lsdk, lsct, ...blocks} = layer.blocks ?? {}, section = lsct ?? lsdk;
				return [
					record(end, 'norm', {lsct: {key: 'lsct', type: 3}}),
					...records(layer.layers),
					record(layer, layer.blend === 'pass' ? 'norm' : layer.blend, {...blocks, lsct: {key: 'lsct', type: layer.open ? 1 : 2, blend: {key: layer.blend}, subType: section?.subType}}),
				];
			});
			return {width: this.image.width, height: this.image.height, data: this.image.data.slice(), values: this.view.info(), guides: Mode.guides.list.map(g => ({...g})),
				layers: records(this.stack.layers)
			};
		}
		return getImageData(bytePixels(this.image), type);
	}
}

//-----------------------------------------------------------------------------
// GPU
//-----------------------------------------------------------------------------

const THUMB_SIZE = 64;		// (the longer side of a layer's thumbnail, shown at 26 css pixels times the icon scale: see .cascade-thumb)

// the size of a thumbnail of the canvas, `size` across its longer side
function thumbSize(width: number, height: number, size: number) {
	const k = size / Math.max(width, height);
	return {w: Math.max(1, Math.round(width * k)), h: Math.max(1, Math.round(height * k))};
}

// what the masks leave of the canvas at each pixel of a thumbnail of it, 0..255 (nearest, unfeathered); none if they hide nothing
function masksSmall(masks: LayerMask[], width: number, height: number, w: number, h: number) {
	if (!masks.length)
		return;
	const keep = new Uint8ClampedArray(w * h);
	let hides = false;
	for (let y = 0; y < h; y++) {
		const my = Math.floor((y + 0.5) * height / h);
		for (let x = 0; x < w; x++) {
			const mx = Math.floor((x + 0.5) * width / w), v = masks.reduce((v, m) => v * maskAt(m, mx, my) / 255, 255);
			keep[y * w + x] = v;
			hides ||= keep[y * w + x] < 255;
		}
	}
	return hides ? keep : undefined;
}

// a thumbnail as an icon's face, outlined if it is marked
const thumbFace = (canvas: HTMLCanvasElement, marked = false) =>
	`<img class="cascade-thumb" draggable="false" src="${canvas.toDataURL()}"${marked ? ' style="outline:1px solid var(--vscode-focusBorder, #08f)"' : ''}>`;

// a face with a small icon (an svg's inside) at its top left, on the menu's background so that it shows over a picture (sized here, as
// the menu's stylesheet sizes every svg in it as a face)
const withKind = (face: string, icon: string | undefined) => !icon ? face
	: `<span style="position:relative;display:inline-block;line-height:0">${face}<svg viewBox="0 0 16 16" width="9" height="9" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" style="position:absolute;zoom:var(--cascade-scale,1);width:9px;height:9px;left:-3px;top:-3px;padding:1px;border-radius:3px;background:var(--vscode-editorWidget-background, #252526);pointer-events:none">${icon}</svg></span>`;

// a thumbnail of a colour where the masks leave it (all over, with none), or with no colour, of the masks' grey
function colourThumbnail(w: number, h: number, colour: RGB | undefined, keep: Uint8ClampedArray | undefined) {
	const canvas = createElement('canvas', {width: w, height: h}), ctx = canvas.getContext('2d')!, out = ctx.createImageData(w, h);
	for (let i = 0; i < w * h; i++) {
		const v = keep ? keep[i] : 255;
		out.data.set(colour ? [colour.r, colour.g, colour.b, v] : [v, v, v, 255], i * 4);
	}
	ctx.putImageData(out, 0, 0);
	return canvas;
}

// A layer's picture, with its styles over it, made `size` across the canvas's longer side; with what the masks leave (`keep`, of the
// thumbnail's pixels) taken from its transparency, if they are given
function layerThumbnail(width: number, height: number, size: number, layer: PixelLayer, keep?: Uint8ClampedArray) {
	const {left, top}		= layer;
	const {w, h} = thumbSize(width, height, size);
	const canvas = createElement('canvas', {width: w, height: h});
	const ctx	= canvas.getContext('2d')!;
	const out	= ctx.createImageData(w, h);
	const small = shapeSmall(layer, width, height, w, h) ?? (layer.image.width && layer.image.height
		? shrunkData(layer, left, top, width, height, w, h)
		: undefined);
	const over = effectLayers(layer, width, height).map(e => ({
		alpha:	layer.opacity ? Math.min(1, e.opacity / layer.opacity) : 1,
		pixels:	e.image.width && e.image.height ? shrunkData(e, e.left, e.top, width, height, w, h) : undefined,
	}));
	// (the layer with its styles over it, keeping the transparency that is left: the chequerboard is the style's, behind the image)
	for (let o = 0; o < w * h * 4; o += 4) {
		let a = small ? small.data[o + 3] / 255 : 0;
		const rgb = [0, 0, 0].map((_, c) => (small ? small.data[o + c] : 0) * a);	// (premultiplied)
		for (const m of over) {
			const b = m.pixels ? m.pixels.data[o + 3] / 255 * m.alpha : 0;
			for (let c = 0; c < 3; c++)
				rgb[c] = (m.pixels ? m.pixels.data[o + c] : 0) * b + rgb[c] * (1 - b);
			a = b + a * (1 - b);
		}
		for (let c = 0; c < 3; c++)
			out.data[o + c] = a ? rgb[c] / a : 0;
		out.data[o + 3] = Math.round(a * (keep ? keep[o >> 2] : 255));
	}
	ctx.putImageData(out, 0, 0);
	return canvas;
};

// a layer's picture (at left, top of a picture width x height) shrunk onto a w x h thumbnail, as its pixels
function shrunkData(layer: {image: Pixels<4>}, left: number, top: number, width: number, height: number, w: number, h: number) {
	const sx = w / width, sy = h / height, {image} = layer;
	return shrunk(image, left * sx, top * sy, image.width * sx, image.height * sy, w, h).getContext('2d')!.getImageData(0, 0, w, h);
}

// A picture's layers on the GPU: each layer is a texture of its own, and the picture is made from them by drawing them
// one over another, each with its blend mode, in float buffers. Only what has changed is made again: a stroke on a layer
// is a rectangle of its texture and of the picture; showing, hiding, reordering and opacity are only the drawing.

const fills = new WeakMap<Layer, {blocks: unknown, size: string, layer: Layer | undefined}>();

function makeFill(layer: Exclude<Layer, GroupLayer>, width: number, height: number): Layer | undefined {
	const adjust = adjustment(layer.blocks);
	if (adjust)
		return {kind: 'adjustment', name: '', opacity: 1, visible: true, blend: 'norm', adjust, blocks: layer.blocks};	// (its blocks for its vector mask)
	return layer.kind === 'adjustment' ? undefined : fillLayer(layer, width, height);
}

// the layer as the compositor is to have it: what a fill layer shows, with the layer's own mode and the like, or the layer itself
function shown(layer: Exclude<Layer, GroupLayer>, width: number, height: number): Layer {
	const size = `${width}x${height}`;
	let entry = fills.get(layer);
	if (!entry || entry.blocks !== layer.blocks || entry.size !== size) {
		entry = {blocks: layer.blocks, size, layer: makeFill(layer, width, height)};
		fills.set(layer, entry);
	}
	const fill = entry.layer;
	if (!fill)
		return layer;

	fill.name		= layer.name;
	fill.visible	= layer.visible;
	fill.opacity	= layer.opacity;
	fill.blend		= layer.blend;
	fill.mask		= layer.mask;
	fill.vectorMaskDensity	= layer.vectorMaskDensity;
	fill.vectorMaskFeather	= layer.vectorMaskFeather;
	fill.clipped	= layer.clipped;
	return fill;
}

// a mask's pixels as a texture, and (if it is feathered) them blurred, which are as much bigger each way as the blur reaches
type MaskEntry = {texture: WebGLTexture, image: unknown, feather: number | undefined, outside: number, soft?: Offscreen};

// a texture the compositor made, and what it made of it
const dropTexture = (canvas3d: Canvas3D, entry: {texture: WebGLTexture, soft?: Offscreen}) => {
	canvas3d.deleteTexture(entry.texture);
	entry.soft?.delete();
};

class LayerCompositor {
	private textures = new Map<Layer, {texture: WebGLTexture, image: unknown}>();
	private masks = new Map<Layer, MaskEntry>();
	private vectorMasks = new Map<Layer, MaskEntry>();	// their vector masks, as they are drawn
	private luts = new Map<Layer, {texture: WebGLTexture, table: unknown}>();	// the tables of the adjustment layers
	private noMask: WebGLTexture | undefined;		// for a layer which has none, as something has to be bound
	private result: Offscreen | undefined;			// the picture
	private buffers: Offscreen[] = [];				// what is drawn into on the way to it: as many as the deepest group needs
	private float: boolean;
	width = 0;
	height = 0;

	private effects: EffectRenderer | undefined;	// which makes the layers that are styles (Layer.effect)

	// (`deep`: the layers are floats, of 16 bits or linear light, which only full floats keep)
	constructor(private canvas3d: Canvas3D, private program: ShaderProgram, private programEffect?: ShaderProgram, private programBlur?: ShaderProgram, private readonly deep = false) {
		this.effects = programEffect && new EffectRenderer(canvas3d, programEffect);
		// half floats keep a picture of bytes exact however many layers are drawn over each other; bytes are the way out when
		// they can't be drawn into
		this.float = !!canvas3d.gl.getExtension('EXT_color_buffer_float');
	}

	// the picture, which changes when the size does; undefined before it is first made
	get texture() {
		return this.result?.texture;
	}

	//-------------------------------------------------------------------------
	// the layers' textures
	//-------------------------------------------------------------------------

	// a layer's texture, made now if it has not been (or the layer's pixels are another image's, as when it is expanded)
	layerTexture(layer: Layer) {
		if (layer.kind === 'adjustment')
			return this.dummyMask();
		if (layer.kind === 'group')
			return undefined;
		const entry = this.textures.get(layer);
		if (entry && entry.image === layer.image)
			return entry.texture;
		if (entry)
			this.canvas3d.deleteTexture(entry.texture);
		if (!layer.image.width || !layer.image.height) {
			this.textures.delete(layer);
			return undefined;
		}
		const texture = layer.effect ? this.effects?.render(layer.effect, this.width, this.height) : this.canvas3d.createTextureFromImage(layer.image);
		if (!texture) {
			this.textures.delete(layer);
			return undefined;
		}
		this.textures.set(layer, {texture, image: layer.image});
		return texture;
	}

	/** A layer's mask as it is drawn through, its texture made now (one with no pixels is what it is outside them everywhere, and is
	 *  drawn through a texture of nothing); undefined if it has none, or it is off. */
	maskTexture(layer: Layer) {
		const mask = layer.mask;
		return mask && !mask.disabled ? this.maskOf(this.masks, layer, mask) : undefined;
	}

	// and its vector mask, as it is drawn on a canvas of the compositor's size
	vectorMaskTexture(layer: Layer) {
		const mask = vectorMask(layer, this.width, this.height);
		return mask && this.maskOf(this.vectorMasks, layer, mask);
	}

	// A mask's texture, made again if its pixels (or how they are blurred) have changed: a feathered one is blurred on the GPU, into a
	// rectangle as much bigger as the blur reaches. Inverting it and its density are the shaders'.
	private maskOf(masks: Map<Layer, MaskEntry>, layer: Layer, mask: LayerMask): QuadMask {
		const {width, height} = mask.image, feather = featherReach(mask) ? mask.feather : undefined;
		let entry = masks.get(layer);
		if (!(entry && entry.image === mask.image && entry.feather === feather && entry.outside === mask.default)) {
			if (entry)
				dropTexture(this.canvas3d, entry);
			masks.delete(layer);
			entry = undefined;
			if (width && height) {
				const texture = this.canvas3d.createTexture(width, height, mask.image.data, {format: 'r8', min: 'nearest', mag: 'nearest'});
				entry = {texture, image: mask.image, feather, outside: mask.default};
				this.soften(entry, width, height);
				masks.set(layer, entry);
			}
		}
		const reach = entry?.soft ? featherReach(mask) : 0;
		return {
			texture:	entry ? entry.soft?.texture ?? entry.texture : this.dummyMask(),
			area:		float2.extent.fromSize(float2(mask.left - reach, mask.top - reach), float2(width + reach * 2, height + reach * 2)),
			outside:	mask.default,
			inverted:	mask.inverted,
			density:	mask.density ?? 255,
		};
	}

	// a feathered mask's pixels blurred (again), from its texture; left sharp where the GPU cannot blur them
	private soften(entry: MaskEntry, width: number, height: number) {
		entry.soft?.delete();
		entry.soft = entry.feather && this.programBlur ? blurMask(this.canvas3d, this.programBlur, entry.texture, width, height, entry.feather, entry.outside / 255) : undefined;
	}

	// an adjustment layer's tables as a texture, made now if it has not been
	lutTexture(layer: Layer) {
		const adjust = layer.kind === 'adjustment' ? layer.adjust : undefined;
		if (adjust?.kind !== 'table')
			return undefined;
		const entry = this.luts.get(layer);
		if (entry && entry.table === adjust.table)
			return entry.texture;
		if (entry)
			this.canvas3d.deleteTexture(entry.texture);
		const texture = this.canvas3d.createTexture(256, 4, adjust.table as Uint8ClampedArray<ArrayBuffer>, {format: 'r8', min: 'nearest', mag: 'nearest'});
		this.luts.set(layer, {texture, table: adjust.table});
		return texture;
	}

	// something to bind where a layer has no mask
	dummyMask() {
		return this.noMask ??= this.canvas3d.createTexture(1, 1, new Uint8ClampedArray(1), {format: 'r8', min: 'nearest', mag: 'nearest'});
	}

	// some of a mask's pixels have changed (all of them, without a rect), whichever layers have it (a fill's has its layer's)
	uploadMask(image: Pixels<1>, rect?: float2.extent) {
		for (const entry of this.masks.values()) {
			if (entry.image === image) {
				this.canvas3d.updateTexture(entry.texture, Pixels(image.data, image.width, image.height, 1), rect);
				if (entry.feather)
					this.soften(entry, image.width, image.height);
			}
		}
	}

	// some of a layer's pixels have changed (all of them, without a rect)
	upload(layer: PixelLayer, rect?: float2.extent) {
		const entry = this.textures.get(layer);
		if (entry && entry.image === layer.image)
			this.canvas3d.updateTexture(entry.texture, layer.image, rect);
		// else there is no texture yet, or it is of other pixels: it is made, from these, when it is next wanted
	}

	//-------------------------------------------------------------------------
	// composing
	//-------------------------------------------------------------------------

	private target(width: number, height: number) {
		const canvas3d = this.canvas3d;
		try {
			return canvas3d.createOffscreen(width, height, this.float ? this.deep ? 'rgba32f' : 'rgba16f' : 'rgba8');
		} catch (error) {
			if (!this.float)
				throw error;
			this.float = false;
			return canvas3d.createOffscreen(width, height, 'rgba8');
		}
	}

	private deleteTargets() {
		this.result?.delete();
		for (const s of this.buffers)
			s.delete();
		this.result = undefined;
		this.buffers = [];
	}

	// The layers, bottom first, composed into the picture: all of it, or the part inside rect. Each layer that is not a group is first made
	// what `as` makes it (as a shape being edited is shown in its place).
	compose(width: number, height: number, layers: Layer[], rect?: float2.extent, as = (layer: Layer) => layer) {
		const {canvas3d} = this;

		// The layers with each one's styles about it (and a fill layer as what it shows), as the compositor takes them, and each group
		// with its own made so
		type Node = {layer: Layer, inside?: Node[]};
		const live = new Set<Layer>();
		const nodes = (list: Layer[]): Node[] => list.flatMap((layer): Node[] => {
			if (layer.kind === 'group') {
				live.add(layer);
				// (a group's styles follow what it shows, as a layer's do)
				const around = (below: boolean) => styleLayers(layer, width, height, below).map(p => (live.add(p.layer), {layer: p.layer}));
				return [...around(true), {layer, inside: nodes(layer.layers)}, ...around(false)];
			}
			const l = as(layer);
			const made = l.kind === 'adjustment' ? [shown(l, width, height)]
				: l.kind === 'group' ? [l]
				: [...styleLayers(l, width, height, true).map(p => p.layer), shown(l, width, height), ...styleLayers(l, width, height, false).map(p => p.layer)];
			made.forEach(m => live.add(m));
			return made.map(layer => ({layer}));
		});
		const tree = nodes(layers);

		// textures for the layers there are, and none for those there are not
		for (const textures of [this.textures, this.masks, this.vectorMasks, this.luts]) {
			for (const [layer, entry] of textures) {
				if (!live.has(layer)) {
					dropTexture(canvas3d, entry);
					textures.delete(layer);
				}
			}
		}
		this.dummyMask();

		if (!this.result || this.width !== width || this.height !== height) {
			this.deleteTargets();
			this.width = width;
			this.height = height;
			this.result = this.target(width, height);
			rect = undefined;
		}

		const x0 = Math.max(0, rect ? rect.min.x : 0), y0 = Math.max(0, rect ? rect.min.y : 0);
		const x1 = Math.min(width, rect ? rect.max.x : width), y1 = Math.min(height, rect ? rect.max.y : height);
		if (x1 <= x0 || y1 <= y0)
			return;

		// What is to be drawn, bottom first: in each list, each layer with the layers clipped to it (the ones directly above it which say
		// they are), which are drawn onto it first, as a set. Only layers which are shown and reach the part to be made are, and groups
		// with some of those in them.
		// (a style is made when it is first looked for: before anything is drawn, which making it would disturb)
		type Step = {layer: Layer, inside?: Clipping[]};
		type Clipping = {base: Step, clipped: Step[]};	// (a layer with those clipped to it)
		const reaches = (l: Layer) => l.visible && l.opacity > 0 && (l.kind === 'adjustment' || l.kind === 'group'
			|| l.image.width > 0 && l.image.height > 0 && l.left < x1 && l.top < y1 && l.left + l.image.width > x0 && l.top + l.image.height > y0
			&& (!l.effect || !!this.layerTexture(l)));
		const step = (node: Node): Step[] => {
			if (!reaches(node.layer))
				return [];
			if (!node.inside)
				return [{layer: node.layer}];
			const inside = plan(node.inside);
			return inside.length ? [{layer: node.layer, inside}] : [];
		};
		const plan = (list: Node[]): Clipping[] => {
			const sets: {base: Node, clipped: Node[]}[] = [];
			for (const node of list) {
				if (node.layer.clipped && sets.length)
					sets[sets.length - 1].clipped.push(node);
				else
					sets.push({base: node, clipped: []});
			}
			return sets.flatMap(({base, clipped}) => step(base).map(base => ({base, clipped: clipped.flatMap(step)})));
		};
		const sets = plan(tree);

		// Their textures first: making one binds it, to whichever texture unit is active, which would be the one of a texture bound to be
		// drawn from (a feathered mask is blurred as its texture is made, which draws into targets of its own)
		const textures = new Map<Layer, {texture: WebGLTexture | undefined, mask: QuadMask | undefined, vmask: QuadMask | undefined, lut: WebGLTexture | undefined}>();
		const gather = (sets: Clipping[]) => sets.forEach(({base, clipped}) => [base, ...clipped].forEach(({layer, inside}) => {
			textures.set(layer, {texture: this.layerTexture(layer), mask: this.maskTexture(layer), vmask: this.vectorMaskTexture(layer), lut: this.lutTexture(layer)});
			if (inside)
				gather(inside);
		}));
		gather(sets);

		// the buffers drawn into on the way, each taken while it is wanted and given back after (made as they are first wanted, which binds
		// nothing that is being drawn from: everything is bound as it is drawn)
		const free = this.buffers.slice();
		const take = () => free.pop() ?? this.buffers[this.buffers.push(this.target(width, height)) - 1];
		const give = (b: Offscreen) => free.push(b);

		const gl	= canvas3d.gl
		const blend = gl.isEnabled(gl.BLEND);
		gl.disable(gl.BLEND);
		gl.enable(gl.SCISSOR_TEST);
		gl.scissor(x0, y0, x1 - x0, y1 - y0);
		canvas3d.clearColour(0, 0, 0, 0);

		const clear = (target: Offscreen) => {
			target.begin();
			canvas3d.clear(true, false);
			return target;
		};

		// A layer, or what a group or a set has made (`own`), over what has been made so far. What a group made is drawn through its masks,
		// and if it passes through (`through`) it was made over the same backdrop, and is shown over it as much as its opacity and masks say.
		const draw = (from: Offscreen, to: Offscreen, layer: Layer, mode: BLEND_MODE, opacity: number, clip: boolean, own?: WebGLTexture, masked = !own, through = false) => {
			const t = textures.get(layer)!;
			const mask		= masked ? t.mask : undefined, vmask = masked ? t.vmask : undefined;
			const placed	= !own && layer.kind !== 'adjustment' && layer.kind !== 'group' ? layer : undefined;		// (else it is of the whole canvas)
			const adjust	= !own && layer.kind === 'adjustment' ? layer.adjust : undefined;
			to.begin();
			canvas3d.bindTexture2D(from.texture, 0);
			canvas3d.bindTexture2D(own ?? t.texture ?? this.noMask!, 1);
			canvas3d.bindTexture2D(mask?.texture ?? this.noMask!, 2);
			canvas3d.bindTexture2D(!own && t.lut ? t.lut : this.noMask!, 3);
			canvas3d.bindTexture2D(vmask?.texture ?? this.noMask!, 4);
			this.program.draw({
				u_backdrop:	0,
				u_layer:	1,
				u_rect:		placed ? [placed.left, placed.top, placed.left + placed.image.width, placed.top + placed.image.height] : [0, 0, width, height],
				u_opacity:	opacity,
				u_mode:		mode === 'pass' ? 0 : BLEND_MODES[mode] ?? 0,
				u_clip:		clip ? 1 : 0,
				u_through:	through ? 1 : 0,
				u_adjust:	!adjust ? 0 : adjust.kind === 'table' ? 1 : adjust.kind === 'threshold' ? 2 : adjust.kind === 'hue' ? 3 : adjust.kind === 'mono' ? 4 : 5,
				u_lut:		3,
				u_level:	adjust?.kind === 'threshold' ? adjust.level : 0,
				u_bal0:		adjust?.kind === 'balance' ? adjust.tones[0] : [0, 0, 0],
				u_bal1:		adjust?.kind === 'balance' ? adjust.tones[1] : [0, 0, 0],
				u_bal2:		adjust?.kind === 'balance' ? adjust.tones[2] : [0, 0, 0],
				u_preserve:	adjust?.kind === 'balance' && adjust.preserve ? 1 : 0,
				u_bw0:		adjust?.kind === 'mono' ? adjust.weights.slice(0, 3) : [0, 0, 0],
				u_bw1:		adjust?.kind === 'mono' ? adjust.weights.slice(3, 6) : [0, 0, 0],
				u_tint:		adjust?.kind === 'mono' && adjust.tint ? [...adjust.tint, 1] : [0, 0, 0, 0],
				u_hsl:		adjust?.kind === 'hue' ? [adjust.hue / 360, adjust.saturation, adjust.lightness] : [0, 0, 0],
				u_colorize:	adjust?.kind === 'hue' && adjust.colorize ? 1 : 0,
				u_hrBounds:	Array.from({length: 24}, (_, k) => adjust?.kind === 'hue' ? (adjust.ranges[k >> 2]?.bounds[k & 3] ?? 0) / 360 : 0),
				u_hrDelta:	Array.from({length: 18}, (_, k) => { const r = adjust?.kind === 'hue' ? adjust.ranges[Math.floor(k / 3)] : undefined; return r ? [r.hue / 360, r.saturation, r.lightness][k % 3] : 0; }),
				...maskUniforms('mask', 2, mask),
				...maskUniforms('vmask', 4, vmask),
			});
		};

		// The sets drawn one over another onto what `start` has: each goes from one buffer to the next, and the last into `last` if it is
		// given. The buffer that has it all is returned (`start`, if there are none); the others are given back, but not `start`.
		const over = (start: Offscreen, sets: Clipping[], last?: Offscreen) => {
			let from = start;
			sets.forEach((set, i) => {
				const to = last && i === sets.length - 1 ? last : take();
				drawSet(from, to, set);
				if (from !== start)
					give(from);
				from = to;
			});
			return from;
		};

		// A layer, or a group, over what is made so far. A group's layers are made on their own and drawn over that as one; or, if it passes
		// through (and is not clipped, nor clipped to), straight over what is made so far, which is then shown through the group's masks.
		const drawStep = (from: Offscreen, to: Offscreen, {layer, inside}: Step, mode: BLEND_MODE, opacity: number, clip: boolean) => {
			if (!inside) {
				draw(from, to, layer, mode, opacity, clip);
			} else if (mode === 'pass' && !clip) {
				const made = over(from, inside);
				draw(from, to, layer, mode, opacity, false, made.texture, true, true);
				give(made);
			} else {
				const start = clear(take()), made = over(start, inside);
				draw(from, to, layer, mode, opacity, clip, made.texture, true);
				give(start);
				if (made !== start)
					give(made);
			}
		};

		// A set: a layer alone; or one with layers clipped to it, which are made on their own: the layer as it is (its masks applied, whatever
		// its mode and opacity, which are for the set), and each layer clipped to it over that. Its alpha is the layer's, which is what they
		// are clipped to. Then the set goes over what is below, with the layer's mode and opacity.
		const drawSet = (from: Offscreen, to: Offscreen, {base, clipped}: Clipping) => {
			if (!clipped.length)
				return drawStep(from, to, base, base.layer.blend, base.layer.opacity, false);
			let made = take(), other = clear(take());
			drawStep(other, made, base, 'norm', 1, false);
			for (const step of clipped) {
				drawStep(made, other, step, step.layer.blend, step.layer.opacity, true);
				[made, other] = [other, made];
			}
			draw(from, to, base.layer, base.layer.blend, base.layer.opacity, false, made.texture);
			give(made);
			give(other);
		};

		if (!sets.length) {
			clear(this.result);
		} else {
			const start = clear(take());
			over(start, sets, this.result);
			give(start);
			for (const unit of [4, 3, 2, 1, 0])
				canvas3d.bindTexture2D(null, unit);
		}

		gl.disable(gl.SCISSOR_TEST);
		gl.bindFramebuffer(gl.FRAMEBUFFER, null);
		if (blend)
			gl.enable(gl.BLEND);
	}

	// The pixels of the picture inside the rectangle, as 8-bit rgba (not premultiplied), the first row on top
	read(rect: float2.extent): PixelStorage | undefined {
		if (!this.result)
			return;

		const out = this.result?.readPixels(rect);
		if (!this.float || this.deep)
			return out;

		const out2 = new Uint8ClampedArray(out.length);
		for (let i = 0; i < out.length; i++)
			out2[i] = Math.round(out[i] * 255);
		return out2;
	}

	/** The layers composed on their own over a canvas of this size, as rgba (not premultiplied, the first row on top; bytes, or floats if
	 *  the layers are): by a compositor of their own, so that this one's textures and picture are left as they are. */
	flattened(width: number, height: number, layers: Layer[]): Pixels<4> {
		const other = new LayerCompositor(this.canvas3d, this.program, this.programEffect, this.programBlur, this.deep);
		try {
			other.compose(width, height, layers);
			const data = other.read(imageRect({width, height}));
			return Pixels<4>(data ?? (this.deep && this.float ? new Float32Array(width * height * 4) : new Uint8ClampedArray(width * height * 4)), width, height);
		} finally {
			other.release();
		}
	}

	release() {
		for (const textures of [this.textures, this.masks, this.vectorMasks, this.luts]) {
			for (const entry of textures.values())
				dropTexture(this.canvas3d, entry);
			textures.clear();
		}
		if (this.noMask)
			this.canvas3d.deleteTexture(this.noMask);
		this.noMask = undefined;
		this.deleteTargets();
		this.width = this.height = 0;
	}
}

