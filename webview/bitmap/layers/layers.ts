// Layers for the bitmap editor: the stack of them, their blend modes, and how the whole-document operations (flip,
// rotate, crop) move them. The pixel work is plain, and tested outside a webview. Making the picture of them is on the GPU,
// in gpulayers.ts.

import { float2, float3, float3x3 } from '@isopodlabs/maths/vector';
import { createElement } from '@isopodlabs/vscode_utils/webview/shared.js';
import type { psd } from '@isopodlabs/binary_bitmaps';
import { asRGBA, greyRGBA, RGBA, clamp, type RGB } from '../../common/colour.js';
import { canvas3d, shader, roundOut, warpPixels, drawQuad, maskUniforms, type QuadMask, featherReach, blurMask, liftSelection, warpSelected, alphaExtent, placed, shrunk, colourPixels, bytePixels, getImageData, createTextureFromImage, thumbSize, thumbnail } from '../raster.js';
import { Warp, type Carry, carryPoint, carriedBounds, shiftCarry, planar, transformIcons } from '../../common/transformbox.js';
import { type Adjustment, adjustmentKey, adjustmentIcon, adjustmentColour, adjustmentItem, newAdjustmentItem, adjustment } from './layeradj.js';
import { blendItem, styleItem, EffectRenderer, styleLayers, forgetEffects, type EffectSpec, fillSource } from './layerfx.js';
import { ShapeEditor, openShape, shapeIcon, type ShapeSession, type BLEND_MODE, transformBlocks, isShape, hasFill, vectorMask, maskBlock, withMaskFlags, newVectorMask, openVectorMask, fillLayerItem, newShapeLayer, isNewShape, shapePixels } from './layershape.js';
import { isText, TextEditor, textIcon, newTextLayer, carryText, textBevelItems, textNearnessOf } from './layertext.js';
import { working } from '../../common/work.js';

import { Canvas3D, ShaderProgram, Offscreen } from '../../common/opengl.js';
import { Pixels, TaggedPixels, createPixels, dupPixels, PixelStorage, imageRect, imageSize, imageType, getPixel, resizePixels, readRect, writeRect, sampleMax, fillRect, pixelsFrom, updateRect } from '../../common/pixels.js';
import { Selection, type SelectMode } from '../bitmapSelection.js';
import { type TransformSession } from '../transform.js';
import { View3D, type View3DHost, type Placement, type DepthPixels, type Surface, type Stereo, type StereoKind, type StereoOutput, gridCells, CUT } from '../view3d.js';
import { menuIcons as paintIcons, clipboardPicture } from '../paint.js';
import { type CascadeItem, type CascadeDrag, opItem, valueItem, sliderItem, toggleItem, svgFace, valueFace, swatchFace, icons as cascadeIcons, reversedDrag, type ValueOptions } from '../../common/cascade.js';
import { CloneSource, Mode, type Values, type Put, isImage, programBG, programLayer, planeMvp, flatView, menuIcon, mode, viewItem, type PanMode, PictureMode, receivedPixels, postMessage, type KeptChannel, channelFace, DOCUMENT } from '../modes.js';
import type { LayerData, ValuesInfo } from '../bitmap.js';
import { valuesOf, layerChooser } from '../bitmap.js';
import { upscale, depthMap, depthTakenOut, depthFill } from '../neural.js';

// what an editor over the picture makes of a layer: its blocks, and its pixels if it makes them (a shape's or text's, not a vector mask's), and
// their nearness if it makes that (text's, from its depth)
export type ShapeState = Pick<Layer, 'blocks'> & Partial<Pick<PixelLayer, 'image' | 'left' | 'top' | 'nearness'>>;

export interface BlocksEdit {
	get():		psd.LayerBlocks | undefined;
	put(blocks: psd.LayerBlocks, final: boolean): void;
}

// pixels over a rectangle whose top left is at (left, top): 8-bit rgba, not premultiplied, for a layer; one byte for a mask
export interface PlacedPixels<N extends number = 1|4> {
	left:		number;
	top:		number;
	image:		TaggedPixels<N>;
}


function placedRect(p: PlacedPixels) {
	return float2.extent.fromSize(float2(p.left, p.top), imageSize(p.image));
}

function getPlacedPixel(p: PlacedPixels | undefined, x: number, y: number) {
	return p && getPixel(p.image, x - p.left, y - p.top);
}
// A layer's pixels over the whole canvas, which is what the tools draw on (anything outside the canvas is lost).
// It changes the layer itself, so that everything which holds the layer sees it.
function expand(layer: PixelLayer, width: number, height: number) {
	// (its nearness goes with its pixels, if it is as big as they are: what is beyond it is the farthest)
	const near	= nearnessOf(layer);
	layer.image	= resizePixels(layer.image, layer.left, layer.top, width, height);
	if (near)
		layer.nearness = resizePixels(near, layer.left, layer.top, width, height);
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
	nearness?:	DepthPixels;	// how near each of its pixels looks, 0 (the farthest) to 1: as big as its pixels, which it is ignored without (a PSD keeps it as a channel of the layer)
	blocks?:	psd.LayerBlocks;	// the file's further information about the layer (a PSD's tagged blocks: vector paths, fills...), carried as it was read
}

// A layer of pixels, which the tools draw on: an image, or a shape, which is a fill seen through a vector mask, or text (and has the pixels
// the file keeps of them)
export interface PixelLayer extends LayerBase, PlacedPixels<4> {
	kind:		'image' | 'shape' | 'text';
}

// A layer with no pixels at all: what it does to the colours below it is in its blocks
interface AdjustmentLayer extends LayerBase {
	kind:		'adjustment';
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

/** The name given the layer of what lies behind a layer's near edges (its Depth > Fill behind): an ordinary layer below it, with a nearness */
export const DEPTH_FILL = 'Depth fill';

// the layer if it has pixels
const pixelLayer = (layer: Layer | undefined) => layer?.kind === 'adjustment' || layer?.kind === 'group' ? undefined : layer;


// A layer as it is drawn on its own to be merged with others: its masks and styles go into the pixels, and its opacity and blend mode
// are the merged layer's
function alone(layer: Layer): Layer {
	return {...layer, opacity: 1, blend: 'norm', visible: true, clipped: false};
}

/** What kind of layer a file's blocks make (a group's end is not a layer, but where the layers of one begin). */
function layerKind(blocks: psd.LayerBlocks | undefined): Layer['kind'] | 'end' {
	const section = (blocks?.lsct ?? blocks?.lsdk)?.type;
	return section === 1 || section === 2 ? 'group' : section === 3 ? 'end' : adjustmentKey(blocks) ? 'adjustment' : isText(blocks) ? 'text' : isShape(blocks) ? 'shape' : 'image';
}

// The layers, and in each group its layers, each as `f` makes it, numbered as LayerStack.all has them (a group is given its layers
// as they are made, and is the same group if they are the same); `f` may take a while (one layer after another)
async function mapLayers(layers: Layer[], f: (layer: Layer, i: number) => Layer | Promise<Layer>): Promise<Layer[]> {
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

function stateOf(layer: Layer): LayerState {
	const placed = pixelLayer(layer);
	return {visible: layer.visible, opacity: layer.opacity, blend: layer.blend, clipped: layer.clipped, left: placed?.left, top: placed?.top, blocks: layer.blocks};
}

class LayerStack {
	comps: LayerComp[] = [];
	constructor(public width: number, public height: number, public layers: Layer[]) {}

	all()		{ return allLayers(this.layers); }
	// the layers that are not groups, which are the sheets of the 3D view
	leaves()	{ return this.all().filter(l => l.kind !== 'group'); }
	// the layer these are the pixels of, or the nearness of
	holding(image: Pixels) { return this.all().map(pixelLayer).find(l => l?.image === image); }
	holdingNearness(image: Pixels) { return this.all().map(pixelLayer).find(l => l?.nearness === image); }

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
	// what a clipped layer is clipped to: the first below it in its list that is not clipped itself
	clipBase(layer: Layer) {
		const {list} = this.parent(layer);
		return list.slice(0, list.indexOf(layer)).reverse().find(l => !l.clipped);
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

	mergeTarget(layer: Layer) {
		const {list} = this.parent(layer), under = list[list.indexOf(layer) - 1];
		return layer.visible && under?.visible && under.kind !== 'adjustment' ? under : undefined;
	}

	// where a new layer goes: above the current one, or into the current group, at its top
	insert(layer: Layer | undefined, made: Layer[]) {
		if (layer?.kind === 'group') {
			layer.layers.push(...made);
		} else {
			const {list} = layer ? this.parent(layer) : {list: this.layers};
			list.splice(layer ? list.indexOf(layer) + 1 : list.length, 0, ...made);
		}
	}
	// a layer put in another's place, and others taken out of their lists
	replaceLayers(at: Layer, layer: Layer, gone: Layer[]) {
		for (const l of gone) {
			const {list} = this.parent(l);
			list.splice(list.indexOf(l), 1);
		}
		const {list} = this.parent(at);
		list.splice(list.indexOf(at), 1, layer);
	}

	captureLayers(): Map<Layer, LayerState> {
		return new Map(this.all().map(l => [l, stateOf(l)]));
	}

}

//-----------------------------------------------------------------------------
// mask helpers
//-----------------------------------------------------------------------------

// what a mask holds at a pixel of the canvas, 0..255
function storedAt(mask: LayerMask, x: number, y: number) {
	const mx = x - mask.left, my = y - mask.top, {width, height, data} = mask.image;
	return mx >= 0 && my >= 0 && mx < width && my < height ? data[my * width + mx] : mask.default;
}

function maskDefault(mask: LayerMask) {
	return mask.inverted ? 255 - mask.default : mask.default;
}

// how much of the layer a mask leaves at a pixel of the canvas, 0..255: inverted if it says so, and what it hides made less by its
// density (its feather, which the GPU makes, aside)
function maskAt(mask: LayerMask, x: number, y: number) {
	const v = mask.inverted ? 255 - storedAt(mask, x, y) : storedAt(mask, x, y);
	return 255 - (255 - v) * (mask.density ?? 255) / 255;
}

// a mask, over the box of these pixels (each 0..255 as `at` gives it), which is `outside` beyond that
function makeMask(box: float2.extent, outside: number, at: (x: number, y: number) => number): LayerMask {
	const {x: left, y: top} = box.min, {x: width, y: height} = box.size();
	return {left, top, image: pixelsFrom(Uint8ClampedArray, width, height, (x, y) => at(x + left, y + top)), default: outside, disabled: false, inverted: false};
}

// What the tools draw on while a layer's mask is painted: the mask's pixels as an opaque grey picture, kept for as long as they are
// (an undo of a stroke puts back pixels of the picture it was made on, which go back into the same mask's)
const maskPictures = new WeakMap<Pixels<1>, Pixels<4>>();
const picturedMasks = new WeakMap<Pixels, Pixels<1>>();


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
// nearness helpers
//-----------------------------------------------------------------------------

// a layer's nearness if it is as big as its pixels (as it is made, and as it stays unless the layer's pixels are made another size)
const nearnessOf = (layer: {image: Pixels, nearness?: DepthPixels} | undefined) => layer?.nearness && layer.nearness.width === layer.image.width && layer.nearness.height === layer.image.height ? layer.nearness : undefined;


//-----------------------------------------------------------------------------
// blend modes
//-----------------------------------------------------------------------------

// PSD's blend mode keys, and the numbers composite.frag knows them by. Any key not here is normal; a group's pass through ('pass') is the
// compositor's (to the shader it is normal).
const BLEND_MODES = {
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
//type BLEND_MODE = keyof typeof BLEND_MODES | 'pass';


//-----------------------------------------------------------------------------
// LayeredMode
//-----------------------------------------------------------------------------

// the tool menu's part about what is seen, rather than what is drawn: which layer or slice, and the 3D view
export const stackIcon = '<path d="M2 5.5L8 3l6 2.5L8 8z"/><path d="M2 8.5L8 11l6-2.5"/><path d="M2 11.5L8 14l6-2.5"/>';

// The 3D view on or off, with what comes out of it: how far apart the layers lie (a percentage of the longest side), or off for them
// together, and what else the mode has (a depth's relief)
export function viewToggle(mode: Mode, view: View3D, more: () => CascadeItem[] = () => []): CascadeItem {
	const kept = () => Math.max(1, view.spread * 100);
	return {
		...toggleItem({caption: '3D view', face: svgFace(stackIcon), get: () => view.on, set: on => view.show(on)}),
		children: () => [{
			...valueItem({
				resolution: 0,
				label: 'spread', caption: 'Space between the layers; click to spread them apart or put them together', min: 1, max: 100, off: true, presets: [2, 4, 8, 16, 32],
				get: () => view.spreading ? kept() : 0,
				set: v => {
					if (v > 0)
						view.spread = v / 100;
					view.spreadOut(v > 0);
					mode.redraw();
				},
			}),
			id:		'spread',
			active:	() => view.spreading,
			select:	() => { view.spreadOut(!view.spreading); mode.redraw(); return true; },
		}, ...more()],
	};
}

export const depthIcon = '<path d="M2.5 13.5h11M3.5 13.5V9.5M6.5 13.5V6.5M9.5 13.5V4M12.5 13.5V2.5"/>';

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
// `name n`, numbered from `from` on to the first that is not taken
function uniqueName(name: string, taken: string[], from = 1) {
	let n = from;
	while (taken.includes(`${name} ${n}`))
		n++;
	return `${name} ${n}`;
}

// a group of these layers, open, passing through
function newGroup(name: string, layers: Layer[] = []): GroupLayer {
	return {kind: 'group', name, opacity: 1, visible: true, blend: 'pass', layers, open: true};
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

const blank	= createTextureFromImage({data: new Uint8ClampedArray(4), width: 1, height: 1});

// a picture of layers, which is on the GPU as they are composed
export class LayeredMode extends PictureMode implements View3DHost {
	private static readonly FLOOR = 0.2;
	static byDepth = true;	// a layer with a depth moved by its transform's box stands where it goes: bigger nearer, smaller farther (see standing)	// the least that shows of a layer's opacity, and of what its mask and clipping take away

	private chosen:	Layer | undefined;
	stack:			LayerStack;
	compositor:		LayerCompositor;	// which has the layers as textures, and makes the picture of them
	// The current layer's shape, when it has one the shape editor can edit: the editor is over the picture in place of the tools,
	// and what it does is the layer's (see openShape in shapeedit.ts)
	private shape?:		ShapeSession;
	private text?:		TextEditor;		// likewise the editor of the current layer's text, if it has some
	private focusText	= false;		// the text just made is to be typed into
	private previewFrame = 0;			// the frame the session is next shown on the picture in, while it is being changed
	// the surfaces the 3D view shows, as they were made for these layers with depths (each with the layers drawn on it), and where the picture
	// or a depth has changed since
	private split?: {layers: PixelLayer[], surfaces: (Surface & {picture: Offscreen, depth: DepthPixels, leaves: Set<Layer>})[], stale?: float2.extent | true};
	private fanned		= false;
	private viewMask	= false;	// the masks are shown (View > Channels): over the picture, or alone when red, green, blue and alpha are all hidden
	private viewDepth	= false;	// and the depth, in the same way (white nearest: what is far is under the veil)
	private seenBefore?: boolean[];	// (which of red, green, blue and alpha were hidden before a mask or depth was edited, which hides them all)

	readonly view3d		= new View3D(this, canvas3d);	// the layers as sheets in 3D, and the picture standing out by its depth
	readonly stereoMenu	= stereoMenu(this);					// and as two eyes see it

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

	// the layers the depth view takes its depth from, bottom first: those shown that have a nearness (what a layer's Depth gives it
	// and its fill, and a text's depth)
	private nearLayers() {
		return this.stack.leaves().map(pixelLayer).filter((l): l is PixelLayer => !!l && this.stack.shown(l) && !!nearnessOf(l));
	}
	// What the depth view shows, bottom first, each over those below it as the layers are (whatever their depths: the picture's order is kept, but
	// what a layer above hides is still there below it, seen past it as the view turns): the picture made of the layers below the second with a
	// depth on the first's depth; then each of the others on its own depth, made of it and the layers above it up to the next (or the top) on
	// their own, which is drawn over what is below as much as they cover it: their edges are not the picture's (which has them mixed with what
	// is below them in the picture, not with what the view shows behind them).
	surfaces() {
		const layers = this.nearLayers(), {width, height} = this.stack;

		let split = this.split;
		if (!(split && split.surfaces[0].depth.width === width && split.surfaces[0].depth.height === height && split.layers.length === layers.length && split.layers.every((l, i) => l === layers[i]))) {
			this.dropSplit();
			if (!layers.length)
				return [];
			split = this.split = {layers, stale: true, surfaces: layers.map(() => {
				const depth = Pixels(new Float32Array(width * height), width, height, 1), picture = this.compositor.target(width, height);
				return {picture, texture: picture.texture, depthtex: createTextureFromImage(depth), depth, leaves: new Set<Layer>()};
			})};
		}
		if (split.stale) {
			const whole = imageRect(this.stack)
			const rect = split.stale === true ? whole : roundOut(split.stale).intersect(whole), leaves = this.stack.leaves();
			split.surfaces.forEach((s, k) => {
				// (drawn on it: the layer with the depth and the others above it up to the next that has one; on the first, also those below it)
				s.leaves = new Set(leaves.slice(k ? leaves.indexOf(layers[k]) : 0, k + 1 < layers.length ? leaves.indexOf(layers[k + 1]) : undefined));
				this.compositor.compose(width, height, this.stack.layers, rect, l => l.kind === 'group' || s.leaves.has(l) ? l : {...l, visible: false}, s.picture);
				const layer = layers[k], near = layer.nearness!;
				if (!k) {
					// (the first where it covers more than half of what it is over -- its alpha, opacity and mask -- and elsewhere the farthest, which
					// is where what is below it is drawn: a depth is not blended across an edge, which would make surfaces between the near and the
					// far that are neither)
					const {data, width: w} = layer.image, max = sampleMax(layer.image), mask = layer.mask && !layer.mask.disabled ? layer.mask : undefined;
					fillRect(s.depth, rect, 0);
					updateRect(s.depth, rect.intersect(placedRect(layer)), (v, x, y) => {
						const i = (y - layer.top) * w + x - layer.left;
						let cover = data[i * 4 + 3] / max * layer.opacity;
						if (mask) {
							const m = getPlacedPixel(mask, x, y)?.[0] ?? mask.default, shown = (mask.inverted ? 255 - m : m) / 255;
							cover *= 1 - (1 - shown) * (mask.density ?? 255) / 255;
						}
						return cover > 0.5 ? near.data[i] : v;
					});
				} else {
					// (the others their own layer's nearness, which is made over all its pixels, past the edges of what they show: so all that is drawn
					// of it, soft edges too, sits on it, and depth.frag leaves out where it shows nothing; beyond the layer, nothing is drawn)
					const at = float2(layer.left, layer.top), area = rect.intersect(placedRect(layer));
					fillRect(s.depth, rect, -1);
					if (!area.empty())
						writeRect(s.depth, area, readRect(near, new float2.extent(area.min.sub(at), area.max.sub(at))));
				}
				canvas3d.updateTexture(s.depthtex, s.depth.data, width, 1, rect);
			});
			split.stale = undefined;
			canvas3d.initViewport();		// (which composing set to the picture's)
		}
		return split.surfaces;
	}
	private dropSplit() {
		for (const s of this.split?.surfaces ?? []) {
			s.picture.delete();
			canvas3d.deleteTexture(s.depthtex);
		}
		this.split = undefined;
	}
	// a part of the picture (or all of it) changed: the surfaces are made again there when they are next wanted
	private splitChanged(area?: float2.extent) {
		const split = this.split;
		if (split)
			split.stale = !area || split.stale === true ? true : split.stale ? split.stale.union(area) : area;
	}
	// What lies behind a layer's near edges (made from its pixels and depth: see depthFill), as a layer just below it with a depth of its own,
	// in place of the one made before if that is still there: one edit. (Done to that layer, it makes what is behind its near edges.)
	fillBehind(layer: PixelLayer) {
		const near = nearnessOf(layer);
		if (!near)
			return false;
		depthFill(bytePixels(layer.image), near).then(fill => {
			if (!fill) {
				postMessage({command: 'error', message: 'The depth has no near edges to fill behind.'});
				return;
			}
			const stack = this.stack, {list} = stack.parent(layer), at = list.indexOf(layer);
			if (at < 0)
				return;
			const before = stack.arrangement(), below = list[at - 1];
			const made: PixelLayer = {...newLayer(DEPTH_FILL, fill.pixels), left: layer.left, top: layer.top, nearness: fill.nearness};
			if (below?.name === DEPTH_FILL && below.kind === 'image')
				list.splice(at - 1, 1, made);
			else
				list.splice(at, 0, made);
			Mode.history.change('Fill Behind', (a: Arrangement) => {
				stack.arrange(a);
				this.live.recompose();
				Mode.menu.refresh();
			}, before, stack.arrangement());
		});
		return true;
	}
	// The picture as two eyes see it from its depth (View > Depth view > Stereo), shown in place of the picture while its settings are pointed at
	showStereo(s: Stereo | undefined, kind: StereoKind) {
		this.view3d.showStereo(s, this.deep() ? 'rgba32f' : 'rgba8', kind);
	}
	private deep() {
		return this.image.data instanceof Float32Array;
	}

	// The stereo picture made, opened as a picture of its own (as bytes): a red and cyan anaglyph, a magic eye, or the pair side by side (the left
	// eye's on the left to be seen with the eyes parallel, crossed on the right to be seen cross-eyed); false (and said) if there is no depth
	async stereo(s: Stereo, output: StereoOutput) {
		this.view3d.showStereo(undefined);
		if (!this.nearLayers().length) {
			postMessage({command: 'error', message: 'There is no depth to see in stereo: a layer\'s Depth, in the layer strip, makes one, as does a text\'s.'});
			return false;
		}
		const format = this.deep() ? 'rgba32f' : 'rgba8', {width, height} = this.stack;
		const kind = output === 'side' || output === 'cross' ? 'pair' : output;
		const textures = await this.view3d.stereo(s, format, kind);
		if (!textures)
			return false;
		const [left, right] = textures.map(texture => {
			const o = canvas3d.offscreenOn(texture, width, height, undefined, format), data = o?.readPixels();
			o?.delete(true);
			canvas3d.deleteTexture(texture);
			return data && Pixels<4>(data as Uint8ClampedArray<ArrayBuffer>, width, height);
		});
		if (!left || (kind === 'pair' && !right))
			return false;

		if (kind !== 'pair') {
			postMessage({command: 'openImage', suffix: kind === 'magic' ? '-magiceye' : '-anaglyph', width, height, data: bytePixels(left).data});
		} else {
			const [first, second] = output === 'cross' ? [right!, left] : [left, right!];
			const out = createPixels(Uint8ClampedArray, width * 2, height), size = float2(width, height);
			writeRect(out, float2.extent.fromSize(float2(0, 0), size), bytePixels(first).data);
			writeRect(out, float2.extent.fromSize(float2(width, 0), size), bytePixels(second).data);
			postMessage({command: 'openImage', suffix: output === 'cross' ? '-stereo-cross' : '-stereo', width: width * 2, height, data: out.data});
		}
		return true;
	}

	// (the tools draw on the 3D view, on the current layer's sheet; the guides are for the flat picture)
	opened(open: boolean) {
		Mode.toolsEnabled(true, !open);
		this.fanned		= open;
		this.syncShape();
	}
	// the depth of the 3D view's surface the current layer is drawn on, which the tools draw on there
	private toolDepth() {
		const current = this.layer;
		return current && this.surfaces().find(s => s.leaves.has(current))?.depth;
	}
	get width()		{ return this.stack.width; }
	get height()	{ return this.stack.height; }
	// (the sheets are the layers that are not groups, as LayerStack.leaves has them)
	get count()		{ return this.stack.leaves().length; }
	get current()	{ return this.stack.leaves().findIndex(l => l === this.layer); }
	flatView(_i: number)	{ return flatView(this.pictureMatrix(), Math.max(this.stack.width, this.stack.height)); }
	bounds(i: number) {
		return sourceRect(this.own(this.stack.leaves()[i])) ?? imageRect(this.stack);
	}
	// what the layer itself draws (its pixels, what its fill shows, its adjustment), as the picture has it
	private own(layer: Layer) {
		return ownSource(layer, this.stack.width, this.stack.height);
	}
	sheetName(i: number)	{ return this.stack.leaves()[i].name; }
	picture()				{ return this.compositor.texture; }
	choose(i: number)		{ this.live.makeCurrent(this.stack.leaves()[i]); }
	// what the tools draw on, and what of it (its pixels, shape or text)
	private makeCurrent(layer: Layer) {
		if (this.document)
			super.chooseDocument(undefined);
		this.layer = layer;
		this.editing = undefined;
		this.viewMask = this.viewDepth = false;
		const pixels = pixelLayer(layer);
		if (pixels)
			expand(pixels, this.stack.width, this.stack.height);	// what the tools draw on covers the canvas
		this.recompose();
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
	// the masks a layer is drawn through on its own (as the 3D view and a transform draw it), their textures made now
	private masksOf(layer: Layer): {mask?: QuadMask, vmask?: QuadMask} {
		return {mask: this.compositor.maskTexture(layer), vmask: this.compositor.vectorMaskTexture(layer)};
	}

	drawSheet(i: number, at: Placement) {
		const layer = this.stack.leaves()[i], own = this.own(layer), drawn = sourceRect(own);
		const rect0 = this.bounds(i);
		const rect = new float2.extent(rect0.min.scale(1 / at.longest), rect0.max.scale(1 / at.longest));

		// What of the layer the picture shows, which is drawn, but not down to nothing. A layer clipped to another has
		// that one's pixels to be clipped by (the first below it in its group which is not clipped itself); if that one is hidden so is it.
		// (One clipped to a group is drawn as it is.)
		const base			= layer.clipped ? this.stack.clipBase(layer) : undefined;
		const shown			= this.stack.shown(layer) && (!base || base.visible) ? layer.opacity : 0;
		const baseOwn		= base && this.own(base), clip = baseOwn && sourceRect(baseOwn);
		const uniforms		= {u_floor: LayeredMode.FLOOR, u_texture: 0, u_base: 2, u_view: 0};
		const extent		= (r: float2.extent) => [r.min.x, r.min.y, r.max.x, r.max.y];
		// (standing out by the depth it is drawn on in the picture, as the surface it is part of has it: its own, or the one below it that it is
		// composed over; made before the view drew, in drawFlat)
		const surface		= at.relief > 0 ? this.split?.surfaces.find(s => s.leaves.has(layer)) : undefined;

		// (the textures are made before any is bound: making one binds it, on the unit which is active)
		const compositor	= this.compositor;
		const texture 		= drawn && compositor.drawnTexture(own);
		const {mask, vmask}	= this.masksOf(layer), baseTexture = clip && compositor.drawnTexture(baseOwn!);
		if (drawn && texture) {
			canvas3d.bindTexture2D(texture, 0);
			canvas3d.bindTexture2D(mask?.texture ?? compositor.dummyMask(), 1);
			canvas3d.bindTexture2D(baseTexture ?? blank, 2);
			canvas3d.bindTexture2D(vmask?.texture ?? compositor.dummyMask(), 3);
			const layerUniforms = {
				...uniforms,
				u_mvp:			new Float32Array(placed(at.matrix, rect, at.depth).flat()),
				u_rect:			extent(drawn),
				...maskUniforms('mask', 1, mask),
				...maskUniforms('vmask', 3, vmask),
				u_baseRect:		clip && baseTexture ? extent(clip) : [0, 0, 0, 0],
				u_opacity:		shown,
				u_edge:			0,
				u_veil:			0,
				u_outline:		[0, 0, 0, 0],
			};
			if (surface) {
				// (on a grid, in depth with itself, each sheet over those behind it however near they are)
				const {gl} = canvas3d, cells = gridCells(drawn.size().x, drawn.size().y, at.cells), size = rect.size();
				canvas3d.bindTexture2D(surface.depthtex, 4);
				gl.enable(gl.DEPTH_TEST);
				canvas3d.clear(false, true);
				programLayer.draw({
					...layerUniforms,
					u_mvp:			new Float32Array(placed(at.matrix, new float2.extent(float2(0, 0), float2(1, 1)), at.depth).flat()),
					u_relief:		at.relief,
					u_lift:			at.lift,
					u_depth:		4,
					u_model:		[at.sheet.max.x, at.sheet.max.y],
					u_sheet:		[rect.min.x, rect.min.y, size.x, size.y],
					u_home:			[at.home.x, at.home.y, at.home.z],
					u_cells:		cells,
					u_cut:			CUT,
				}, cells[0] * cells[1]);
				gl.disable(gl.DEPTH_TEST);
			} else {
				programLayer.draw(layerUniforms);
			}
		}

		// the sheet it is on, outlined: the corners which show tell the layers apart (flat, where its depth's nearest is; and the program left
		// as the rest of its users expect it, with no relief)
		canvas3d.bindTexture2D(blank, 0);
		programLayer.draw({
			...uniforms,
			u_relief:		0,
			u_cut:			0,
			u_cells:		[1, 1],
			u_mvp:			new Float32Array(placed(at.matrix, at.sheet, at.depth).flat()),
			u_rect:			[0, 0, this.stack.width, this.stack.height],
			...maskUniforms('mask', 1, undefined),
			...maskUniforms('vmask', 3, undefined),
			u_baseRect:		[0, 0, 0, 0],
			u_opacity:		1,
			u_edge:			at.edge(at.current || at.hovered ? 2.5 : 1.5),
			u_veil:			0.05 * at.open,
			u_outline:		at.outline,
		});
	}

	// the layers become the picture, over a canvas the size of the image
	constructor(image: Pixels<4>, layers: Layer[], program2D: ShaderProgram, programComposite: ShaderProgram, programEffect?: ShaderProgram, programBlur?: ShaderProgram) {
		super(image, program2D);
		this.stack		= new LayerStack(image.width, image.height, layers);
		this.compositor	= new LayerCompositor(programComposite, programEffect, programBlur, image.data instanceof Float32Array);

		// (the top one that is not a group)
		this.makeCurrent(this.stack.leaves().pop() ?? layers[layers.length - 1]);
	}

	// (of floats, `values` says whether they are linear light)
	static async create(image: Pixels<4>, layerdata: LayerData[], values?: ValuesInfo) {
		// the layers as the page has them, from a file's, with each group's layers in it
		const layers = layerdata.map((data): Layer | 'end' => {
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
				: {...common, kind, left: data.left, top: data.top, image: colourPixels(receivedPixels(data)), nearness: data.nearness && Pixels(data.nearness, data.width, data.height, 1)};
		});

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

		const made	= new LayeredMode(image, lists.flat(), await shader('2d'), await shader('composite'), await shader('effect'), await shader('blur'));
		made.values	= valuesOf(image, values);
		return made;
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
			// (a text's nearness is its depth's, which its style's bevel shapes)
			if (layer.kind === 'text')
				layer.nearness = textNearnessOf(layer);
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
		return uniqueName(name, this.stack.all().map(l => l.name), from);
	}

	// The layers arranged otherwise (by `change`, which moves them between the lists of the stack and its groups), as one edit; the
	// layer that is then current is `current`, or the one that was
	private rearrange(label: string, change: () => void, current?: Layer) {
		const stack = this.stack, was = this.live.layer, before = stack.arrangement();
		change();
		Mode.history.change(label, ([a, layer]: [Arrangement, Layer | undefined]) => {
			stack.arrange(a);
			if (layer && layer !== this.live.layer)
				this.live.makeCurrent(layer);
			else
				this.live.recompose();
		}, [before, was], [stack.arrangement(), current ?? was]);
	}

	private addNewLayer() {
		const {width, height} = this.stack;
		this.addLayer(newLayer(this.uniqueLayerName('Layer', this.stack.leaves().length + 1), createPixels(imageType(this.image), width, height)));
	}
	private addLayer(layer: Layer, label = 'New Layer') {
		this.rearrange(label, () => this.stack.insert(this.live.layer, [layer]), layer);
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
		this.rearrange('Group Layers', () => list.splice(list.indexOf(layer), 1, newGroup(this.uniqueLayerName('Group'), [layer])));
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
			nearness: this.mergedNearness(merged, width, height),
		};
		this.rearrange(label, () => place(layer), layer);
	}
	// The depth of layers merged, as the depth view shows them: the lowest shown one with a depth has it over all its pixels, and each above
	// it that has one, where it draws (more than half covers); those without ride on what is below them. Nothing if none has a depth.
	private mergedNearness(merged: Layer[], width: number, height: number) {
		const shown = (layers: Layer[]): Layer[] => layers.filter(l => l.visible).flatMap(l => l.kind === 'group' ? shown(l.layers) : [l]);
		return this.depthOf(shown(merged).map(pixelLayer).filter(l => !!nearnessOf(l)) as PixelLayer[], width, height);
	}
	// the depth of what the layers below one show (as merged, see mergedNearness): what it stands on
	private depthBelow(layer: Layer) {
		const leaves = this.stack.leaves() as Layer[], below = leaves.slice(0, leaves.indexOf(layer));
		return this.depthOf(below.map(pixelLayer).filter(l => l && this.stack.shown(l) && !!nearnessOf(l)) as PixelLayer[], this.stack.width, this.stack.height);
	}
	// (of layers that are shown and have a depth, bottom first)
	private depthOf(deep: PixelLayer[], width: number, height: number): DepthPixels | undefined {
		if (!deep.length)
			return undefined;
		const out = Pixels(new Float32Array(width * height), width, height, 1) as DepthPixels, canvas = imageRect(out);
		for (const [k, l] of deep.entries()) {
			const near = nearnessOf(l)!, at = float2(l.left, l.top), area = placedRect(l).intersect(canvas);
			const drawn = k ? this.compositor.flattened(width, height, [alone(l)]) : undefined, half = drawn && sampleMax(drawn) / 2;
			for (let y = area.min.y; y < area.max.y; y++)
				for (let x = area.min.x; x < area.max.x; x++)
					if (!drawn || drawn.data[(y * width + x) * 4 + 3] > half!)
						out.data[y * width + x] = near.data[(y - at.y) * near.width + x - at.x];
		}
		return out;
	}
	// A layer merged into the one below it, which the merged layer is named after and shows as. One clipped to that one is clipped to it
	// as they are merged; if both are clipped (to the same layer further down) they are merged unclipped, and the merged layer is clipped.
	// (A group is merged on its own, as Photoshop does.)
	private mergeDown(layer: Layer) {
		if (layer.kind === 'group')
			return this.mergeGroup(layer);
		const under = this.stack.mergeTarget(layer);
		if (!under)
			return false;
		this.mergeInto('Merge Down', [alone(under), {...layer, clipped: layer.clipped && !under.clipped}], under, merged => this.stack.replaceLayers(under, merged, [layer]));
		return true;
	}
	// a group's layers, as it shows them, made one layer of pixels in its place (its hidden layers go)
	private mergeGroup(group: GroupLayer) {
		this.mergeInto('Merge Group', [alone(group)], group, merged => this.stack.replaceLayers(group, merged, []));
		return true;
	}
	// All the layers that are shown made one layer, which is what the picture is, named after the top one of them: hidden ones stay, and so do
	// the groups they are in (with only them). It goes where the top one of the stack's own list that shows something was.
	private mergeVisible() {
		const stack = this.stack;
		// (one clipped to a hidden layer is not shown either)
		const hidden	= (l: Layer): boolean => {
			const base = l.clipped ? stack.clipBase(l) : undefined;
			return !stack.shown(l) || !!base && hidden(base);
		};
		const kept		= (l: Layer): boolean => hidden(l) || (l.kind === 'group' && l.layers.some(kept));
		const gone		= stack.all().filter(l => !kept(l));
		const top		= stack.layers.slice().reverse().find(l => allLayers([l]).some(x => gone.includes(x)));
		const name		= gone.slice().reverse().find(l => l.kind !== 'group');
		if (!top || !name)
			return false;
		// (taken out of their lists, but not out of a group that goes too)
		const outer		= gone.filter(l => !gone.includes(stack.parent(l).group!));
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
			if (layer[key] !== value)
				Mode.history.change(label, (v: Layer[K]) => {
					layer[key] = v;
					this.live.recompose();
				}, layer[key], value);
		};

		const group = layer.kind === 'group' ? layer : undefined;
		const blend = blendItem(
			() => layer.blend, 
			(blend: BLEND_MODE) => {
				Mode.history.endPreview(layer);
				set('blend', blend, 'Layer Blend Mode');
			},
			(blend: BLEND_MODE | undefined) => {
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
			},
			group && 'pass'
		);

		const pixels = pixelLayer(layer);
		const near	= pixels && nearnessOf(pixels);
		// a layer's nearness made, changed or taken away, as one edit
		const setNear = (near: DepthPixels | undefined, label: string) =>
			Mode.history.change(label, (n: typeof near) => {
				layer.nearness = n;
				if (!n && this.live.editing === 'depth')
					this.live.editing = undefined;
				this.live.recompose();
			}, layer.nearness, near);

		// the mask, and with it perhaps the layer's pixels or blocks, changed as one edit
		type State = Pick<Layer, 'mask' | 'blocks' | 'vectorMaskDensity' | 'vectorMaskFeather'> & {image: Pixels<4> | undefined};
		const change = (label: string, to: Partial<State>) => {
			const before: State = {mask: layer.mask, image: pixels?.image, blocks: layer.blocks, vectorMaskDensity: layer.vectorMaskDensity, vectorMaskFeather: layer.vectorMaskFeather};
			Mode.history.change(label, ({image, ...s}: State) => {
				Object.assign(layer, s);
				if (pixels && image)
					pixels.image = image;
				this.live.recompose();
			}, before, {...before, ...to});
		};

		// (read as each is chosen: a toggle leaves the menu open, and what it shows changed)
		const selection = this.selection();
		// (a mask added is what is painted, as Photoshop has it)
		const add = (id: string, face: string, caption: string, mask: () => LayerMask) => ({
			id, face: () => face, caption: () => caption,
			select: () => {
				change('Add Layer Mask', {mask: mask()});
				this.live.editMask(layer, 'mask');
			}
		});
		const all = (shown: boolean): LayerMask => ({
			left: 0, top: 0, image: Pixels(new Uint8ClampedArray(0), 0, 0, 1),
			default: shown ? 255 : 0, disabled: false, inverted: false
		});
		const flags		= () => maskBlock(layer.blocks)?.flags ?? 0;
		const under		= this.stack.mergeTarget(layer);

		// the channels the picture keeps (see Select > Channels), one to be made into something (each an item, its face the channel); and
		// something the canvas over, at each pixel 0..1, kept as a new one
		const {width: W, height: H} = this.stack;
		const channelAt	= (c: KeptChannel, x: number, y: number) => x >= 0 && y >= 0 && x < W && y < H && c.pixels.width === W && c.pixels.height === H ? c.pixels.data[y * W + x] : 0;
		const fromChannel = (caption: string, make: (c: KeptChannel) => void): CascadeItem[] => Mode.channels.length ? [{
			face:		() => svgFace(menuIcon.channel),
			caption:	() => caption,
			children:	() => Mode.channels.map(c => ({face: () => channelFace(c), caption: () => c.name, select: () => (make(c), true)})),
		}] : [];
		const keep = (name: string, at: (x: number, y: number) => number) => {
			Mode.addChannel('New Channel', name, pixelsFrom(Float32Array, W, H, at));
		};
		const setFlags	= (label: string, f: number | undefined) => change(label, {blocks: withMaskFlags(layer.blocks!, f)});

		// a layer a PSD keeps as a shape (a fill seen through a vector mask), and shown, so that what is done to it can be seen
		return [
			toggleItem({caption: 'Visible', face: svgFace(menuIcon.eye), get: () => layer.visible, set: visible => set('visible', visible, visible ? 'Show Layer' : 'Hide Layer'), main: {id: 'visible'}}),
			{...sliderItem({
				label: 'opacity', caption: 'Opacity', min: 0, max: 100, markers: 5,//[0, 25, 50, 75, 100],
				get: () => Math.round(layer.opacity * 100), set: v => Mode.history.adjust(layer, 'Layer Opacity', () => layer.opacity, v => { layer.opacity = v; this.live.recompose(); }, v / 100),
				step: (v, steps) => v + 5 * steps,
			}), id: 'opacity'},
			blend,
			...group ? [styleItem(this.blocksOf(layer, 'Layer Style'))] : [adjustmentItem(this.blocksOf(layer, 'Adjustment')) ?? fillLayerItem(this.blocksOf(layer, 'Fill')) ?? styleItem(this.blocksOf(layer, 'Layer Style'), layer.kind === 'text' ? () => textBevelItems(this.blocksOf(layer, 'Text Depth')) : undefined)],

			// its transparency loaded as the selection, as a channel is (Select > Channels), as Photoshop's Cmd-click on a layer does
			...(pixels ? [((): CascadeItem => {
				const {image, left, top} = pixels, full = image.data instanceof Float32Array ? 255 : 1;
				const load = (how: SelectMode, label: string) => this.select(Selection.combine(this.selection(), Selection.fromFunc2(placedRect(pixels), (x, y) => image.data[((y - top) * image.width + x - left) * 4 + 3] * full), how), label);
				const item = (face: string, caption: string, how: SelectMode, label: string): CascadeItem => ({face: () => svgFace(face), caption: () => caption, select: () => (load(how, label), true)});
				return {
					id:			'transparency',
					face:		() => svgFace(menuIcon.alpha),
					caption:	() => 'Transparency: click to load it as the selection',
					select:		() => (load('replace', 'Load Transparency'), true),
					children:	() => [
						item(paintIcons.selectNew, 'Load as the selection', 'replace', 'Load Transparency'),
						item(paintIcons.selectAdd, 'Add to the selection', 'add', 'Add Transparency to Selection'),
						item(paintIcons.selectSub, 'Take from the selection', 'subtract', 'Subtract Transparency from Selection'),
						item(paintIcons.selectInt, 'Intersect with the selection', 'intersect', 'Intersect Transparency with Selection'),
					],
				};
			})()] : []),

			// mask item
			{
				id:			'mask',
				face:		() => svgFace(menuIcon.mask),
				caption:	() => !layer.mask ? 'Add mask' : `Mask${layer.mask.disabled ? ': off' : ''}${this.live.isEditing(layer) === 'mask' ? ' (being painted)' : ' (click to paint it)'}`,
				active:		() => this.live.isEditing(layer) == 'mask',
				...(layer.mask ? {select: () => this.live.editMask(layer, 'mask')} : {}),
				children:	() => !layer.mask ? [
					add('mask-reveal', swatchFace('#fff'), 'Reveal all', () => all(true)),
					add('mask-hide', swatchFace('#000'), 'Hide all', () => all(false)),
					...(selection ? [add('mask-selection', svgFace(menuIcon.select), 'From selection', () => makeMask(selection, 0, (x, y) => selection.at(x, y)))] : []),
					...fromChannel('From a channel the picture keeps (white shows the layer)', c => {
						change('Add Layer Mask', {mask: makeMask(imageRect(this.stack), 0, (x, y) => channelAt(c, x, y) * 255)});
						this.live.editMask(layer, 'mask');
					}),
					...(pixels ? [opItem(svgFace(menuIcon.alpha), 'From transparency', () => {
						const {image} = pixels, data = new Uint8ClampedArray(image.data);
						const mask = makeMask(placedRect(pixels), 0, (x, y) => image.data[((y - pixels.top) * image.width + x - pixels.left) * 4 + 3]);
						for (let i = 3; i < data.length; i += 4)
							data[i] = 255;
						return change('Add Layer Mask', {mask, image: Pixels<4>(data, image.width, image.height)});
					}, 'mask-alpha')] : []),
				] : [
					toggleItem({caption: 'Mask', face: svgFace(menuIcon.eye), get: () => !layer.mask?.disabled, set: on => layer.mask && change(on ? 'Enable Layer Mask' : 'Disable Layer Mask', {mask: {...layer.mask, disabled: !on}}), main: {id: 'mask-on'}}),
					toggleItem({caption: 'Inverted', face: svgFace(menuIcon.invert), get: () => !!layer.mask?.inverted, set: inverted => layer.mask && change('Invert Layer Mask', {mask: {...layer.mask, inverted}}), main: {id: 'mask-invert'}}),
					// (one that is not stays where it is when the layer is moved)
					toggleItem({caption: 'Linked to the layer', face: svgFace(menuIcon.link), get: () => !layer.mask?.unlinked, set: on => layer.mask && change(on ? 'Link Layer Mask' : 'Unlink Layer Mask', {mask: {...layer.mask, unlinked: on ? undefined : true}}), main: {id: 'mask-linked'}}),
					opItem(svgFace(menuIcon.select), 'Load as selection', () => layer.mask && this.select(Selection.fromFunc2(imageRect(this.stack), (x, y) => maskAt(layer.mask!, x, y)), 'Load Selection'), 'mask-select'),
					opItem(svgFace(menuIcon.save), 'Save as a channel the picture keeps (see the Document, in the layer strip)', () => layer.mask && keep(`${layer.name} mask`, (x, y) => maskAt(layer.mask!, x, y) / 255)),
					...(pixels ? [opItem(svgFace(menuIcon.apply), 'Apply to the layer', () => {
						const m = layer.mask;
						if (m)
							change('Apply Layer Mask', {mask: undefined, image: m.disabled ? pixels.image : appliedMask(pixels, m)});
					}, 'mask-apply')] : []),
					...this.maskSoftness(layer, 'mask'),
					opItem(svgFace(menuIcon.trash), 'Delete mask', () => change('Delete Layer Mask', {mask: undefined}), 'mask-delete'),
				],
			},

			// vector mask
			...(maskBlock(layer.blocks) ? [{
				id:			'vector-mask',
				face:		() => svgFace(menuIcon.vectorMask),
				caption:	() => `${flags() & 4 ? 'Vector mask: off' : 'Vector mask'}${this.live.isEditing(layer) === 'vector' ? ' (being edited)' : ' (click to edit its path)'}`,
				active:		() => this.live.isEditing(layer) === 'vector',
				select:		() => this.live.editMask(layer, 'vector'),
				children:	() => [
					toggleItem({caption: 'Vector mask', face: svgFace(menuIcon.eye), get: () => !(flags() & 4), set: on => setFlags(on ? 'Enable Vector Mask' : 'Disable Vector Mask', on ? flags() & ~4 : flags() | 4), main: {id: 'vector-mask-on'}}),
					toggleItem({caption: 'Inverted', face: svgFace(menuIcon.invert), get: () => !!(flags() & 1), set: on => setFlags('Invert Vector Mask', on ? flags() | 1 : flags() & ~1), main: {id: 'vector-mask-invert'}}),
					// (one that is not stays where it is when the layer is moved)
					toggleItem({caption: 'Linked to the layer', face: svgFace(menuIcon.link), get: () => !(flags() & 2), set: on => setFlags(on ? 'Link Vector Mask' : 'Unlink Vector Mask', on ? flags() & ~2 : flags() | 2), main: {id: 'vector-mask-linked'}}),
					...this.maskSoftness(layer, 'vector'),
					// (into the mask there is, as both hide the layer; one that is off is put in as it would be if it were on)
					opItem(svgFace(menuIcon.pixels), 'Rasterize into the mask', () => {
						// (the densities are put in its pixels; the feather is the mask's own, or if it has none, the vector mask's)
						const m = layer.mask && !layer.mask.disabled ? layer.mask : undefined;
						const drawn = layer.blocks && vectorMask({...layer, blocks: withMaskFlags(layer.blocks, flags() & ~4)}, this.stack.width, this.stack.height);
						if (drawn) {
							let outside = maskDefault(drawn);
							const mask = m
								? makeMask(imageRect(this.stack), Math.round(outside * maskDefault(m) / 255), (x, y) => maskAt(drawn, x, y) * maskAt(m, x, y) / 255)
								: makeMask(imageRect(this.stack), outside, (x, y) => maskAt(drawn, x, y));
							change('Rasterize Vector Mask', {
								blocks: withMaskFlags(layer.blocks!, undefined), vectorMaskDensity: undefined, vectorMaskFeather: undefined,
								mask: {...mask, feather: m ? m.feather : drawn.feather}
							});
						}
					}, 'vector-mask-rasterize'),
					opItem(svgFace(menuIcon.trash), 'Delete vector mask', () => change('Delete Vector Mask', {blocks: withMaskFlags(layer.blocks!, undefined), vectorMaskDensity: undefined, vectorMaskFeather: undefined}), 'vector-mask-delete'),
				],
			}] : !hasFill(layer.blocks) ? [{
				id:			'vector-mask-add',
				face:		() => svgFace(menuIcon.vectorMask),
				caption:	() => 'Add vector mask: a path that shows what is inside it',
				select:		() => {
					change('Add Vector Mask', {blocks: {...layer.blocks, vmsk: newVectorMask()}});
					this.live.editMask(layer, 'vector');
				}
			}] : []),

			// depth (not a text's, which has its own: see TextEditor)
			...(pixels && layer.kind !== 'text' ? [{
				id:			'depth',
				face:		() => svgFace(depthIcon),
				caption:	() => !near ? 'Add depth' : `Depth${this.live.editing === 'depth' && this.live.layer === layer ? ' (being painted)' : ' (click to paint it)'}`,
				active:		() => this.live.editing === 'depth' && this.live.layer === layer,
				...(near ? {select: () => this.live.editMask(layer, 'depth')} : {}),
				children:	() => [
					opItem(svgFace(depthIcon), near ? 'Make it again from the picture (a neural network; the first use fetches it, and takes a moment)' : 'From the picture (a neural network; the first use fetches it, and takes a moment)', () => {
						depthMap(bytePixels(pixels.image)).then(found => found && setNear(found, 'Depth'));
						return true;
					}, 'depth-from'),
					// (the layer's pixels' rectangle of a channel, white nearest)
					...fromChannel(near ? 'Make it again from a channel the picture keeps (white nearest)' : 'From a channel the picture keeps (white nearest)', c => {
						const {left, top, image: {width, height}} = pixels;
						setNear(pixelsFrom(Float32Array, width, height, (x, y) => channelAt(c, x + left, y + top)), 'Depth from Channel');
					}),
					...(near ? [opItem(svgFace(menuIcon.save), 'Save as a channel the picture keeps (white nearest; see the Document, in the layer strip)', () => {
						const {left, top} = pixels, n = nearnessOf(pixels);
						if (n)
							keep(`${layer.name} depth`, (x, y) => x >= left && y >= top && x < left + n.width && y < top + n.height ? n.data[(y - top) * n.width + x - left] : 0);
					})] : []),
					...(near ? [opItem(svgFace(depthIcon), `Fill behind its near edges: a neural network makes up what the picture does not show there, as a layer below it (${DEPTH_FILL}) with a depth of its own, which the depth view shows where this one is cut (again, in place of the one made before); the first use fetches the network, and takes a moment`, () => this.fillBehind(pixels), 'depth-fill')] : []),
					...(near ? [opItem(svgFace(menuIcon.trash), 'Take the depth away', () => (setNear(undefined, 'Remove Depth'), true), 'depth-remove')] : [opItem(svgFace(menuIcon.plus), 'Blank, all far (to paint)', () => {
						setNear(Pixels(new Float32Array(pixels.image.width * pixels.image.height), pixels.image.width, pixels.image.height, 1), 'Add Depth');
						this.editMask(layer, 'depth');
						return true;
					}, 'depth-blank')]),
				],
			}] : []),

			...(layer.kind === 'text' ? TextEditor.layerMenu(this, layer) : []),
			group
				? opItem(svgFace(groupIcons.ungroup), 'Ungroup: its layers in its place', () => this.ungroup(group), 'ungroup')
				: opItem(svgFace(groupIcons.add), 'Put in a new group', () => this.groupLayer(layer), 'group-layer'),
			...group ? [opItem(svgFace(groupIcons.merge), 'Merge group: its layers made one layer of pixels', () => this.mergeGroup(group), 'merge-group')]
				: under ? [opItem(svgFace(mergeIcons.down), `Merge down into ${under.name}`, () => this.mergeDown(layer), 'merge-down')]
				: [],
			opItem(svgFace(menuIcon.trash), group ? 'Delete the group and its layers' : 'Delete layer', () => this.removeLayer(layer)),
		];
	}

	// the density and feather of a layer's mask or vector mask, in its strip, and in the menu itself while it is what is edited
	// A mask's density (shown as a percentage) and feather (in pixels), each turned a step at a time as one edit: what they are not
	// made is left out (255 and 0, which is how the file has them)
	private maskSoftness(layer: Layer, what: 'mask' | 'vector'): CascadeItem[] {
		const [id, label, density, feather, put] = what === 'mask'
			? ['mask', 'Mask', () => layer.mask?.density, () => layer.mask?.feather, (density?: number, feather?: number) => {
				if (layer.mask)
					layer.mask = {...layer.mask, density, feather};
			}] as const
			: ['vector-mask', 'Vector Mask', () => layer.vectorMaskDensity, () => layer.vectorMaskFeather, (density?: number, feather?: number) => {
				layer.vectorMaskDensity = density;
				layer.vectorMaskFeather = feather;
			}] as const;
		const set = (d?: number, f?: number) => {
			put(d === undefined || d >= 255 ? undefined : d, f === undefined || f <= 0 ? undefined : f);
			this.live.recompose();
		};
		return [
			{...valueItem({
				label: 'density', caption: `${label} density`, min: 0, max: 100, presets: [0, 25, 50, 75, 100],
				get: () => Math.round((density() ?? 255) / 2.55),
				set: v => Mode.history.adjust(layer, `${label} Density`, density, d => set(d, feather()), Math.round(v * 2.55)),
				step: (v, steps) => v + 5 * steps,
			}), id: `${id}-density`},
			{...valueItem({
				label: 'feather', caption: `${label} feather (pixels)`, min: 0, max: 250, presets: [0, 1, 2, 5, 10, 25],
				get: () => feather() ?? 0,
				set: v => Mode.history.adjust(layer, `${label} Feather`, feather, f => set(density(), f), v),
				step: (v, steps) => Math.max(0, v + steps),
			}), id: `${id}-feather`},
		];
	}

	// A layer's icon in the strip: what the layer itself draws (not its styles), where its masks leave it, with a text, shape, fill or
	// adjustment layer's kind at its top left. An adjustment draws nothing of its own: it is its colour (a colorize's, a tint's) where the
	// masks leave it, or with none, the masks' grey, or with none on, only its icon. Masks not shown as an adjustment's picture are a small
	// grey picture at the bottom right. Either is outlined while one of the masks is edited.
	private layerFace(layer: Layer) {
		const {width, height} = this.stack, edited = typeof this.live.isEditing(layer) === 'string';
		const vmask		= vectorMask(layer, width, height);
		const masksOn	= [...(layer.mask && !layer.mask.disabled ? [layer.mask] : []), ...(vmask ? [vmask] : [])];

		const {w, h}	= thumbSize(width, height, THUMB_SIZE);
		const keep		= masksSmall(masksOn, width, height, w, h);

		if (layer.kind === 'group')
			return withMaskBadge(svgFace(groupIcons.group), layer, w, h, keep, edited);

		const icon		= adjustmentIcon(layer.blocks) ?? (layer.kind === 'text' ? textIcon : layer.kind === 'shape' ? shapeIcon : undefined);
		const source	= ownSource(layer, width, height);
		if (source.kind === 'adjust') {
			const col = adjustmentColour(layer.blocks);
			return !col && !keep ? withMaskBadge(svgFace(icon ?? ''), layer, w, h, keep, edited) : withKind(thumbFace(colourThumbnail(w, h, col, keep), !!keep && edited), icon);
		}

		const small = sourceSmall(source, width, height, w, h);
		if (keep) {
			for (let i = 0; i < w * h; i++)
				small.data[i * 4 + 3] = small.data[i * 4 + 3] * keep.data[i] / 255;
		}
		const canvas = createElement('canvas', {width: w, height: h});
		canvas.getContext('2d')!.putImageData(small, 0, 0);
		return withMaskBadge(withKind(thumbFace(canvas, !!keep && edited), icon), layer, w, h, keep, edited);
	}

	// whether this layer's mask or vector mask is what is edited
	private isEditing(layer: Layer) {
		return this.layer === layer && (this.editing ?? true);
	}
	// the layer's mask or vector mask made what is edited, as choosing a layer makes its pixels that (it is chosen first, if it is not)
	private editMask(layer: Layer, what: 'mask' | 'vector' | 'depth') {
		if (this.layer !== layer || this.document)
			this.makeCurrent(layer);
		this.seenBefore ??= [...this.values.hidden];
		this.values.hidden.fill(true);
		this.viewMask = true;
		this.editing = what;
		this.recompose();
	}

	// The document chosen in the layer strip (or a channel of it, to paint): nothing of the layer is edited, or seen over the picture, until a
	// layer is chosen again
	override chooseDocument(chosen: {channel?: number} | undefined) {
		if (chosen) {
			this.editing = undefined;
			this.viewMask = this.viewDepth = false;
		}
		super.chooseDocument(chosen);
		this.recompose();
	}
	// the current layer's own depth, while its pixels are what the tools draw on (they cover the canvas, as the channels do)
	nearness() {
		const layer = pixelLayer(this.layer);
		return layer && this.target() === layer.image ? nearnessOf(layer) : undefined;
	}
	// (that first)
	override depths() {
		const near = this.nearness();
		return [...near ? [{name: this.layer!.name, pixels: near}] : [], ...super.depths()];
	}
	protected channelValues(c: KeptChannel) {
		return valuesOf(c.pixels, {window: {min: 0, max: 1}});
	}

	// the shape editor over the picture if the current layer is a shape (and the layers are not fanned out), opened again from
	// the layer's blocks if they have been changed by something else (an undo); else the tools
	private syncShape() {
		// (while a mask is painted, the tools are over the picture whatever the layer is; while a vector mask is edited, its path is
		// the shape editor's)
		const vector = !this.fanned && this.editing === 'vector' ? this.layer : undefined;
		const layer = this.fanned || this.editing || this.document ? undefined : pixelLayer(this.layer);
		const s = this.shape;
		const edited = vector ?? layer;
		if (!(s && s.layer === edited && s.blocks === edited?.blocks && !!s.mask === !!vector)) {
			cancelAnimationFrame(this.previewFrame);
			this.shape = vector ? openVectorMask(vector, this.stack) : layer && openShape(layer, this.stack);
			shapeEditor ??= Object.assign(new ShapeEditor(Mode.canvas), {guides: Mode.guides});		// (which snaps to the picture's guides; their strips are the picture's)
			shapeEditor.open(this.shape && this, this.shape);
		}
		// (text is edited in the 3D view too, by its menu only: its depth is seen there)
		const boxed = !this.view3d?.on, text = this.editing || this.document || (this.fanned && boxed) ? undefined : pixelLayer(this.layer);
		if (!this.text?.has(text)) {
			cancelAnimationFrame(this.previewFrame);
			textEditor ??= new TextEditor(Mode.canvas);
			this.text	= textEditor.open(this, text, this.focusText, boxed);
			this.focusText = false;
		} else {
			this.text.box(boxed);
		}
	}

	// what a layer is made, as one edit
	public replace<K extends keyof PixelLayer>(layer: PixelLayer, label: string, after: Pick<PixelLayer, K>) {
		const before = {} as Pick<PixelLayer, K>;
		for (const k in after)
			before[k] = layer[k];
		Mode.history.change(label, (v: Pick<PixelLayer, K>) => {
			Object.assign(layer, v);
			this.live.recompose();
		}, before, after);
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
		const get = (): ShapeState => pixels ? {image: pixels.image, left: pixels.left, top: pixels.top, ...'nearness' in after && {nearness: pixels.nearness}, blocks: layer.blocks} : {blocks: layer.blocks};
		const set = (v: ShapeState) => {
			Object.assign(layer, v);
			this.live.recompose();
		};
		if (key)
			Mode.history.adjust(key, label, get, set, after);
		else
			Mode.history.change(label, set, get(), after);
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
		this.view3d.dispose();
		this.dropSplit();
		this.colours?.dispose();
		this.compositor.release();
		this.texture = undefined;		// (the compositor's)
		super.dispose();
	}
	// (a transform's box is for the flat picture)
	override toolsChanged(on: boolean) {
		super.toolsChanged(on && !this.view3d?.on);
	}
	// how the tools see the picture: in the 3D view, on the current layer's sheet
	override toImage(clientX: number, clientY: number) {
		return this.view3d?.on ? this.view3d.toImage(clientX, clientY, this.toolDepth()) : super.toImage(clientX, clientY);
	}
	override toScreen(p: float2) {
		return this.view3d?.on ? this.view3d.toScreen(p, this.toolDepth()) : super.toScreen(p);
	}
	override pixelSize() {
		return this.view3d?.on ? this.view3d.pixelSize(this.toolDepth()) : super.pixelSize();
	}
	// a stroke going on to what is behind the picture's near edges (or back), or off a near edge
	crossTo(clientX: number, clientY: number, last: float2) {
		return this.view3d?.on ? this.view3d.crossTo(clientX, clientY, last, this.toolDepth()) : undefined;
	}

	override fit() {
		if (this.view3d?.active)
			this.view3d.navigation.fit();
		else
			this.pan.fit();
	}
	protected override drawFlat() {
		// (a stereo pair being shown is shown flat, in place of the picture)
		const eye = this.view3d?.eye;
		this.texture = eye ?? this.compositor.texture;
		if (!eye && this.view3d?.active) {
			this.surfaces();		// (made again, if they have to be, before anything is drawn: making them draws elsewhere)
			canvas3d.initViewport();
			programBG.draw({u_viewport: [Mode.canvas.width, Mode.canvas.height]});
			this.view3d.draw();
			return;
		}
		super.drawFlat();
		if (!this.fanned && !this.document) {
			// The current layer's masks and depth shown over the picture (View > Channels), by the layer shader from their textures: as a red veil
			// over what they hide (for the depth, what is far), or alone, in grey (white the nearest). A depth that is painted is seen alone.
			const alone = this.values.hidden.every(h => h), mvp = planeMvp(this.pictureMatrix(), float3x3.identity());
			const painted = this.depthPainted() && pixelLayer(this.layer);
			const deep = painted || (this.viewDepth && pixelLayer(this.layer));
			const texture = deep && this.compositor.nearnessTexture(deep);
			if (deep && texture)
				drawQuad(canvas3d, programLayer, blank, imageRect(this.stack), {
					mask: {texture, area: placedRect(deep), outside: 0, inverted: false, density: 255},
					view: painted || alone ? 'alone' : 'over'
				}, 1, mvp);
			if (painted)
				return;
			const layer = this.viewMask ? this.layer : undefined;
			const masks = layer && this.masksOf(layer);
			if (masks && (masks.mask || masks.vmask))
				drawQuad(canvas3d, programLayer, blank, imageRect(this.stack), {...masks, view: alone ? 'alone' : 'over'}, 1, mvp);
		}

		if (this.shape)
			shapeEditor?.draw();
		this.text?.draw();
	}

	override tooltip(clientX: number, clientY: number): string|undefined {
		return this.view3d?.active ? undefined : super.tooltip(clientX, clientY);
	}

	override pictureSize() {
		return float2(this.stack.width, this.stack.height);
	}

	// the tools draw on the current layer's mask, if it has one and it is to be painted, else its pixels
	private edited?: 'mask' | 'vector' | 'depth';
	private colours?: Values;			// (while its depth is painted, the picture's values: the tools use the depth's, one channel of floats from 0 to 1)
	// what of the current layer is edited, if not its pixels (or its shape, or text): its mask or vector mask, or its depth
	private get editing() { return this.edited; }
	private set editing(what: 'mask' | 'vector' | 'depth' | undefined) {
		if (what && this.document)
			super.chooseDocument(undefined);
		if ((what === 'mask') !== (this.edited === 'mask') || (what === 'depth') !== (this.edited === 'depth'))		// (only a painted mask or depth is a target)
			this.targetChanged();
		this.edited = what;
		if (this.colours) {
			this.values.dispose();
			this.values = this.colours;
			this.colours = undefined;
		}
		if (!what && this.seenBefore) {
			this.values.hidden.splice(0, 4, ...this.seenBefore);
			this.seenBefore = undefined;
		}
		const near = this.depthPainted();
		if (near) {
			this.colours = this.values;
			this.values = valuesOf(near, {window: {min: 0, max: 1}});
		}
		Mode.menu?.refresh();
	}
	private depthPainted() {
		const layer = pixelLayer(this.layer);
		return this.editing === 'depth' && layer ? nearnessOf(layer) : undefined;
	}
	private maskPainted() {
		return this.editing === 'mask' ? this.layer?.mask : undefined;
	}
	override target() {
		if (this.document)
			return this.paintedChannel()?.pixels;
		// (in the 3D view, not a shape's or text's pixels: their editor, which takes the tools' place on the flat picture, has none there)
		const kind = this.layer?.kind;
		if (this.view3d?.on && !this.editing && (kind === 'shape' || kind === 'text'))
			return undefined;
		const mask = this.maskPainted();
		return mask ? maskPicture(mask, this.stack.width, this.stack.height) : this.depthPainted() ?? pixelLayer(this.layer)?.image;
	}
	// the current layer's colour (or its mask's grey, if that is painted), and off it the picture's
	override pick(x: number, y: number) {
		if (this.document)
			return this.pickChannel(x, y);
		const layer = pixelLayer(this.layer), near = this.depthPainted(), at = near && getPixel(near, x - layer!.left, y - layer!.top);
		if (at)
			return RGBA(at[0], at[0], at[0], 1);
		const mask		= this.maskPainted();
		const placed	= getPlacedPixel(mask || layer, x, y);
		if (placed)
			return mask ? greyRGBA(placed[0]) : asRGBA(placed);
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

		const add = opItem(svgFace(menuIcon.plus), 'New layer', () => this.addNewLayer());
		// (above the current layer, or in the current group; and current, so that new layers go into it)
		const group = opItem(svgFace(groupIcons.add), 'New group', () => this.addLayer(newGroup(this.uniqueLayerName('Group')), 'New Group'), 'new-group');
		// a new text layer with its text to be typed
		const text = opItem(svgFace(textIcon), 'New text layer', () => {
			const {width, height} = stack;
			this.focusText = true;
			this.addLayer(newTextLayer(
				this.uniqueLayerName('Text'),
				'Text',
				float2(Math.round(width / 10), Math.round(height / 2)),
				Math.max(8, Math.round(height / 12)),
				stack.all().find(l => l.kind === 'text')?.blocks
			));
		});

		const adjust = newAdjustmentItem((name, blocks) => {
			const {width, height} = stack;
			name = this.uniqueLayerName(name);
			this.addLayer(layerKind(blocks) === 'adjustment'
				? {kind: 'adjustment', name, opacity: 1, visible: true, blend: 'norm', blocks}
				: {...newLayer(name, Pixels<4>(new Uint8ClampedArray(width * height * 4), width, height)), kind: 'shape', blocks});
		});

		const merge: CascadeItem = {id: 'merge', face: () => svgFace(mergeIcons.visible), caption: () => 'Merge the layers', children: () => [
			opItem(svgFace(mergeIcons.visible), 'Merge visible: the layers that show made one (hidden ones stay)', () => this.mergeVisible(), 'merge-visible'),
			opItem(svgFace(mergeIcons.flatten), 'Flatten image: all of it made one layer (hidden ones go)', () => this.flattenImage(), 'flatten-image'),
		]};

		const urls = new Map<Layer, string>();	// (the menu is made again each time it comes up, so these are as the pictures are then)

		const layer = this.layer;

		const view = viewItem(() => {
			const live = this.live;
			return [
				// (the depth's relief and stereo, when the picture has one)
				viewToggle(live, live.view3d, () => live.nearLayers().length ? [valueItem({
					resolution: 0,
					label: 'relief', caption: 'How far the nearest lies in front of the farthest', min: 1, max: 1000, presets: [10, 20, 30, 50, 80],
					get: () => live.view3d.relief * 100, set: v => { live.view3d.relief = v / 100; live.redraw(); },
				}), live.stereoMenu.item] : []),
				{
					id: 'channels',
					face:		() => '',
					caption:	() => '',
					children:	() => {
						const live = this.live, layer = live.layer;
						return [
							...layer && (layer.mask || maskBlock(layer.blocks)) ? [toggleItem({caption: 'Mask (shown alone when red, green, blue and alpha are hidden)', face: svgFace(menuIcon.mask), get: () => live.viewMask, set: on => { live.viewMask = on; live.redraw(); }, main: {id: 'mask'}})] : [],
							...nearnessOf(pixelLayer(layer)) ? [toggleItem({caption: 'Depth (white nearest; shown alone when red, green, blue and alpha are hidden)', face: svgFace(depthIcon), get: () => live.viewDepth, set: on => { live.viewDepth = on; live.redraw(); }, main: {id: 'depth'}})] : [],
						];
					}
				},
			];
		});


		const runItem = (id: string, icon: string, caption: string) => opItem(svgFace(icon), caption, () => (this.run(id), true), id);
		const upscaleIcon = '<path d="M2.5 13.5v-4h4v4z M2.5 13.5l9-9M7.5 2.5h6v6"/>';

		// (in the 3D view, what needs the transform's box on the flat picture is not offered, but the rest is)
		const transformable = this.shape || this.view3d?.on ? 'none' : this.text ? 'projective' : 'any';
		const chan = this.document && this.paintedChannel();
		const of = chan ? ' of the channel' : this.document ? ' of all of the picture' : ' of the layer';

		return [
			...super.menu(),
			view,
			...(shapeEditor?.items() ?? []),
			...(this.text?.items() ?? []),
			...(layer && (this.editing === 'mask' || this.editing === 'vector') && (this.editing === 'mask' ? layer.mask : maskBlock(layer.blocks)) ? this.maskSoftness(layer, this.editing) : []),

			...this.transformer.menu([
				...(
					transformable === 'none' ? [] : [
					this.transformer.item('transform-image', cascadeIcons.transform, `Free Transform${chan ? ' of the channel' : this.document ? ' of all of the picture' : ''} (Enter applies, Esc cancels)`,
						() => this.transformOf(),
						transformable
					)]
				),
				...(!chan && !this.document && nearnessOf(pixelLayer(layer)) ? [toggleItem({
					caption:	'Nearer is bigger: the layer moved stands where it goes, bigger lower down and smaller higher up, as a horizontal guide above it (the horizon) or the depth of what is below says; its depth goes with it',
					face:		svgFace(depthIcon),
					get:		() => LayeredMode.byDepth,
					set:		on => { LayeredMode.byDepth = on; },
					main:		{id: 'by-depth'},
				})] : []

//					chan ? [this.transformer.item('transform-layer', cascadeIcons.transform, `Free Transform of the channel (Enter applies, Esc cancels)`, () => this.channelTransform(chan))]
//					: this.document ? [this.transformer.item('transform-image', cascadeIcons.image, 'Free Transform of all of the picture, onto a canvas that fits', () => this.beginTransform())]
//					: transformable !== 'none' ? [this.transformer.item('transform-layer', cascadeIcons.transform, `Free Transform (Enter applies, Esc cancels)`, () => this.beginTransform(pixelLayer(this.layer)), transformable)]
//					: []
				),
				runItem('flipHorizontal',		transformIcons.flipH,		`Flip Horizontal${of}`), 				
				runItem('flipVertical',			transformIcons.flipV,		`Flip Vertical${of}`), 					
				runItem('rotateClockwise',		transformIcons.rotateCW,	`Rotate 90° Clockwise${of}`), 		
				runItem('rotateAnticlockwise',	transformIcons.rotateACW,	`Rotate 90° Anticlockwise${of}`), 	
				runItem('crop',					'<path d="M4.5 1.5v10h10M1.5 4.5h10v10"/>', 'Crop to Selection'),
				...this.text?.warpItems() ?? [],
				{
					id:			'upscale',
					face:		() => svgFace(upscaleIcon),
					caption:	() => 'Upscale with a neural network: sharper than resampling, but it makes up detail',
					children:	() => [2, 4, 8].map(factor => runItem(`upscale${factor}`, valueFace('upscale', factor.toString()), `Upscale ${factor}x (the first use fetches a neural network, and takes a moment)`)),
				},
			], this.transformer.isEnabled || !!this.view3d?.on),

			// (the document under them, for its channels, and for what is done to all of it)
			layerChooser<Layer | typeof DOCUMENT>('Layer',
				() => [DOCUMENT, ...stack.layers ?? []],
				() => this.live.document ? DOCUMENT : this.layer!,
				layer => layer === DOCUMENT ? this.live.chooseDocument({}) : this.live.makeCurrent(layer),
				layer => layer === DOCUMENT ? this.live.documentName() : layer.name,
				layer => {
					if (layer === DOCUMENT)
						return this.live.documentFace();
					let face = urls.get(layer);
					if (face === undefined)
						urls.set(layer, face = this.layerFace(layer));
					return face;
				},
				layer => layer === DOCUMENT ? this.live.documentItems() : this.layerItems(layer),
				layer => this.view3d.highlight(layer && layer !== DOCUMENT && layer.kind !== 'group' ? stack.leaves().indexOf(layer) : undefined),
				// (in the strip it is in: the stack's, or its group's)
				layer => layer === DOCUMENT ? undefined : reversedDrag(this.dragger(place => {
					const {list} = stack.parent(layer), from = list.indexOf(layer), to = Math.max(0, Math.min(list.length - 1, place));
					if (to !== from)
						list.splice(to, 0, ...list.splice(from, 1));
				}), () => stack.parent(layer).list.length),
				[add, group, text, adjust, merge, compsItem(this.stack, () => this.live.recompose())],
				true,
				layer => layer !== DOCUMENT && layer.kind === 'group' ? layer.layers : undefined,
			),
		];
	}

	// a layer's pixels, which may lie anywhere on the canvas
	override changed(changed: Pixels, rect?: float2.extent) {
		if (this.channelChanged(changed, rect))
			return;
		rect ??= imageRect(changed);
		// (a mask's picture is over the whole canvas) What is painted on it (in `rect`, or all of it) goes into the mask's pixels: each is the lightness
		// painted, or less where it was erased. The picture is made the grey it now holds.
		const mask = picturedMasks.get(changed);
		if (mask) {
			const {width} = changed, d = (changed as Pixels<4>).data;	// (a mask's picture is four bytes a pixel)
			const x0 = Math.max(0, rect.min.x), y0 = Math.max(0, rect.min.y);
			const x1 = Math.min(width, rect.max.x), y1 = Math.min(changed.height, rect.max.y);
			for (let y = y0; y < y1; y++) {
				for (let x = x0; x < x1; x++) {
					const i = y * width + x, o = i * 4;
					const v = Math.round((0.3 * d[o] + 0.59 * d[o + 1] + 0.11 * d[o + 2]) * d[o + 3] / 255);
					mask.data[i] = v;
					d[o] = d[o + 1] = d[o + 2] = v;
					d[o + 3] = 255;
				}
			}
			for (const l of this.stack.all())
				if (l.mask?.image === mask)
					forgetEffects(l);
			this.compositor.uploadMask(mask, rect);
			this.recompose(rect);
			return;
		}
		// (a nearness painted on: kept between 0 and 1, and the depth seen again)
		const owner = this.stack?.holdingNearness(changed);
		if (owner) {
			updateRect(owner.nearness!, rect, v => Math.min(1, Math.max(0, v)));
			this.compositor.uploadNearness(owner, rect);
			this.splitChanged(new float2.extent(rect.min.add(float2(owner.left, owner.top)), rect.max.add(float2(owner.left, owner.top))));
			this.redraw();
			return;
		}
		const layer = this.stack?.holding(changed);
		if (layer) {
			forgetEffects(layer);		// (a style follows what the layer shows)
			this.compositor.upload(layer, rect);
		}
		const shift = layer && float2(layer.left, layer.top), area = shift && rect ? new float2.extent(rect.min.add(shift), rect.max.add(shift)) : undefined;
		this.recompose(area);
	}
	override shownBy(image: Pixels) {
		if (this.document)
			return this.channelShownBy(image);
		const owner = this.stack?.holdingNearness(image);
		if (owner) {
			const texture = this.compositor.nearnessTexture(owner), base = texture && canvas3d.offscreenOn(texture, image.width, image.height, undefined, canvas3d.formatOf(image.data, image.channels));
			return base && {...base, end: () => { base.end(); this.redraw(); }};
		}
		const layer = this.stack?.holding(image);
		const texture = layer && this.compositor.layerTexture(layer);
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

	// what a transform (or a flip or turn) is of: the channel being painted; all of the picture, with the document chosen; else the current
	// layer (or what of it is selected)
	private transformOf() {
		const chan = this.document && this.paintedChannel();
		return chan ? this.channelTransform(chan) : this.beginTransform(this.document ? undefined : pixelLayer(this.layer));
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
			const own = createTextureFromImage(floating), left = createTextureFromImage(rest);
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
			// (what the layer draws: its pixels where they are not clear, or what its fill shows)
			const own = this.own(layer), drawn = sourceRect(own);
			const r = own.kind === 'pixels' ? alphaExtent(own.image) : drawn && new float2.extent(float2(0, 0), drawn.size());
			if (!r || !drawn)
				return undefined;

			this.recompose(undefined, layer);	// (the layer is left out, to be drawn on its own as it is carried)
			const box = new float2.extent(r.min.add(drawn.min), r.max.add(drawn.min));
			// (a layer with a depth, moved, stands where it is moved to)
			const stands = !selection && LayeredMode.byDepth ? this.standing(layer, box) : undefined;
			return {
				box, label: 'Free Transform', grows: stands?.grows,
				update: carry => {
					const [matrix, warp] = planar(carry);
					this.preview = () => {
						// (the textures are got before any is bound: making one binds it)
						const texture = this.compositor.drawnTexture(own), masks = this.masksOf(layer);
						this.drawFlat();
						if (texture)
							drawQuad(canvas3d, programLayer, texture, drawn, masks, layer.visible ? layer.opacity : 0.3, planeMvp(this.pictureMatrix(), matrix), undefined, warp);
					};
					this.redraw();
				},
				end: carry => {
					this.preview = undefined;
					this.recompose();
					return carry && this.warp(layer, carry, selection, undefined, undefined, stands?.depth(carry));
				},
			};
		}
	}

	// A layer with a depth (a person) standing in the picture, its foot the middle of the bottom of `box` (what it draws): how much bigger it
	// looks moved from one place to another, by the horizon, which is the nearest horizontal guide above its foot (as far below that as it
	// stands, so much bigger), or else by the depth of what is below it (the network's depth goes as one over the distance, from the
	// farthest, which is taken to be the horizon's); and its depth when it has been moved, on the depth of what it then stands on (its foot's
	// at that), and as much deeper as its size squared. Nothing if it has no depth, or there is neither guide nor depth below to tell how big.
	private standing(layer: PixelLayer, box: float2.extent) {
		const near = nearnessOf(layer), lines = Mode.guides.list.filter(g => g.horizontal && !g.width);
		const below = near && this.depthBelow(layer);
		if (!near || (!below && !lines.length))
			return undefined;

		// (the depth below about a point, and the farthest of it)
		const ground = below && ((p: float2) => {
			const {width: W, height: H, data} = below, cx = clamp(Math.floor(p.x), 1, W - 2), cy = clamp(Math.floor(p.y) - 1, 1, H - 2);
			let sum = 0;
			for (let y = cy - 1; y <= cy + 1; y++)
				for (let x = cx - 1; x <= cx + 1; x++)
					sum += data[y * W + x];
			return sum / 9;
		});
		const far = below?.data.reduce((a, v) => Math.min(a, v), Infinity) ?? 0;

		const grows = (from: float2, to: float2) => {
			const horizon = lines.filter(g => g.at < from.y).reduce<number | undefined>((h, g) => h === undefined || g.at > h ? g.at : h, undefined);
			const [a, b] = horizon !== undefined ? [to.y - horizon, from.y - horizon] : ground ? [ground(to) - far, ground(from) - far] : [1, 1];
			return b > 1e-3 ? clamp(a / b, 0.05, 20) : undefined;
		};

		// (how near its foot is: the median of its own depth along the bottom of what it draws, which is what touches the ground)
		const foot = float2((box.min.x + box.max.x) / 2, box.max.y);
		const contact = () => {
			const {image, left, top} = layer, half = sampleMax(image) / 2, rows = Math.max(2, Math.round(box.size().y * 0.02)), got: number[] = [];
			for (let y = box.max.y - rows; y < box.max.y; y++)
				for (let x = box.min.x; x < box.max.x; x++) {
					const i = (y - top) * image.width + x - left;
					if (x >= left && y >= top && x - left < image.width && y - top < image.height && image.data[i * 4 + 3] > half)
						got.push(near.data[i]);
				}
			return got.length ? got.sort((a, b) => a - b)[got.length >> 1] : ground?.(foot);
		};
		const depth = (carry: Carry) => {
			const to = carryPoint(carry, foot), s = grows(foot, to) ?? 1, from = contact();
			return ground && from !== undefined ? {scale: s * s, add: ground(to) - s * s * from} : undefined;
		};
		return {grows, depth};
	}

	// What carrying `carry` (from the picture's coordinates) over the picture does: of a layer (the pixels of the selection in it, if there is
	// one), or, of none, all the picture (or the part of it a selection covers: a crop), on a canvas that fits what is carried. The pixels of
	// a layer onto an area are resampled unless `pixels` makes them some other way. The edit, as undo and redo.
	// (all the picture, without a layer, onto a canvas that holds it, or what of it is in `keep`)
	// (a layer's depth, carried with it, made v * scale + add, if `depth` is given)
	async warp(layer: PixelLayer|undefined, carry: Carry, selection?: Selection, pixels?: <P extends Pixels>(image: P, area: float2.extent) => P | undefined, keep?: float2.extent, depth?: {scale: number, add: number}) {
		if (!this.image || !this.stack)
			return undefined;

		const layers	= this.stack;
		const before	= layers.snapshot(this.layer);	// (whatever is done, the same layer is current)
		const selbefore	= this.selection();					// (which an undo puts back)
		const rect		= imageRect(before);

		let after: Snapshot, selafter: Selection | undefined;
		const kept = Mode.channels;		// (which the whole picture carries)
		let channelsAfter = kept;

		if (layer && selection) {
			// what the selection covers is lifted, and carried alone
			after		= {...before, layers: await mapLayers(before.layers, async (l, k) => {
				const p = k === before.current ? pixelLayer(l) : undefined, near = nearnessOf(p);
				if (!p)
					return l;
				// (its depth goes with it, and where it was, what is round it is carried in)
				const out = near && depthTakenOut(near, selection), under = near && dupPixels(near);
				if (out)
					writeRect(under!, out.area, out.pixels.data);
				return {...p, image: await warpSelected(p.image, selection, carry), ...near && {nearness: await warpSelected(near, selection, carry, 0, under)}};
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
				channelsAfter = await Mode.carriedChannels(carry, size);
			}
			const carried	= carry, sized = {width: size.x, height: size.y};
			const move		= async <P extends PlacedPixels>(p: P): Promise<P> => {
				const local = shiftCarry(carried, float2(p.left, p.top));	// (from the pixels' own coordinates)
				let area = carriedBounds(local, imageRect(p.image));
				if (area && layer)
					area = area.intersect(rect);
				if (!area || area.empty())
					return p;
				// (a layer's depth goes with its pixels, resampled whatever they are)
				const near = nearnessOf(p), moved = near && await warpPixels(near, local, area);
				if (moved && depth)
					moved.data.forEach((v, i) => moved.data[i] = clamp(v * depth.scale + depth.add, 0, 1));
				return {...p, left: area.min.x, top: area.min.y, image: pixels?.(p.image, area) ?? await warpPixels(p.image, local, area), ...moved && {nearness: moved}} as P;
			};
			// (the vector data that layers keep, a shape's path and its gradients, goes where the pixels do)
			const map = (x: number, y: number): [number, number] => {
				const p = carryPoint(carried, float2(x, y));
				return [p.x, p.y];
			};
			// (what the picture measures in pixels, its layers' styles and the softness of their masks, is as many as the picture is bigger)
			const m = carried instanceof Warp ? undefined : carried.scale(1 / carried.z.z), scale = m ? Math.sqrt(Math.abs(m.x.x * m.y.y - m.x.y * m.y.x)) : 1;

			// Each layer carried (the one given, or all of them): its pixels and mask (one not linked to a layer moved alone stays where it is),
			// its vector data likewise, and its text set again (so it is crisp, not warped pixels)
			after = {...before, ...sized, layers: await mapLayers(before.layers, async (l, i) => {
				if (layer && i !== before.current)
					return l;
				const p = pixelLayer(l), mask = l.mask && (layer && l.mask.unlinked ? l.mask : await move(l.mask));
				let out: Layer = p ? {...await move(p), mask} : {...l, mask};
				if (out.blocks && !(layer && (maskBlock(out.blocks)?.flags ?? 0) & 2))
					out = {...out, blocks: transformBlocks(out.blocks, map, before, sized)};
				if (out.kind === 'text')
					out = carryText(out, carried, size.x, size.y);
				return layer || Math.abs(scale - 1) < 1e-6 ? out : scaledMeasures(out, scale);
			})};
		}

		const use		= (s: Snapshot, sel: Selection | undefined, channels: typeof kept) => () => {
			const self = this.live, layers = self.stack;
			Mode.channels = channels;
			layers.restore(s);
			self.layer = layers.all()[s.current];
			const pixels = pixelLayer(self.layer);
			if (pixels)
				expand(pixels, layers.width, layers.height);	// what the tools draw on covers the canvas
			self.view3d.reset();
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
		use(after, selafter, channelsAfter)();
		return {undo: use(before, selbefore, kept), redo: use(after, selafter, channelsAfter)};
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
		return await working('Making layers', async progress => {
			const made: PixelLayer[] = [];
			for (const [i, it] of Object.entries(items)) {
				if (isImage(it)) {
					made.push({...newLayer(it.name, it.pixels), left: it.left ?? 0, top: it.top ?? 0, visible: it.visible ?? true, nearness: it.nearness});

				} else if (isNewShape(it)) {
					made.push(newShapeLayer(it, stack));

				}
				if (+i % 50 === 49)
					await progress(+i / items.length);
			}
			return made;
		});
		/*
		const images = items.filter(isImage).map(it => ({...newLayer(it.name, it.pixels), left: it.left ?? 0, top: it.top ?? 0, visible: it.visible ?? true, nearness: it.nearness}));
		const shapes = items.filter(isNewShape);
		const shapes2 = shapes.length ? await working('Making layers', async progress => {
			const made: PixelLayer[] = [];
			for (const [i, s] of shapes.entries()) {
				made.push(newShapeLayer(s, stack));
				if (i % 50 === 49)
					await progress(i / shapes.length);
			}
			return made;
		}) : [];

		return [...images, ...shapes2];*/
	}
	private static putLabel(items: Put[]) {
		return items.length > 1 ? 'Add Layers' : 'Add Layer';
	}

	/** A picture with layers in place of a plain one, with what is put on it over it (a copy of the picture is the background), as one edit
	 *  that an undo takes back to a plain one (`plain` makes it again: a mode left is disposed of, so each undo and redo makes its own) */
	static async over(image: Pixels<4>, items: Put[], label = LayeredMode.putLabel(items), plain: () => PanMode, view = valuesOf(image), nearness?: DepthPixels) {
		const {width, height} = image;
		const shaders = await Promise.all([shader('2d'), shader('composite'), shader('effect'), shader('blur')] as const);
		const layers = [{...newLayer('Background', Pixels(image.data.slice(), width, height)), nearness}, ...await LayeredMode.layersOf(items, {width, height})];
		const own = Pixels(image.data.slice(), width, height);	// (what the picture with layers composes into)
		const switchTo = (next: PanMode) => {
			if ('pan' in mode) {
				next.pan.scale	= (mode as PanMode).pan.scale;
				next.pan.offset	= (mode as PanMode).pan.offset;
			}
			Mode.enter(next);
			mode.redraw();
		};
		const redo = () => {
			const next = new LayeredMode(own, layers, ...shaders);
			next.values = view;
			switchTo(next);
		};
		redo();
		Mode.history.record(label, () => switchTo(plain()), redo);
	}

	// Layers put above the current one (or in the current group), the last of them current: all of it one edit
	private insertLayers(made: PixelLayer[], label: string) {
		if (made.length)
			this.rearrange(label, () => this.stack.insert(this.live.layer, made), made[made.length - 1]);
	}

	// the picture again from the layers (all of it, or a part), and what shows of it
	recompose(area?: float2.extent, carried?: Layer) {
		if (this.compositor && this.stack) {
			// (the layer being transformed is drawn on its own, as it is carried)
			this.compositor.compose(this.stack.width, this.stack.height, this.stack.layers, area, carried && (l => l === carried ? {...l, visible: false} : l));
			this.texture = this.compositor.texture;
			this.splitChanged(area);
			// (a mode being made, or one an undo outlived, is not shown: its editors are opened, and it is drawn, as it is entered)
			if (mode === this) {
				this.syncShape();
				this.redraw();
			}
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
			case 'stereo':		return this.stereoMenu.run(params);
			case 'addPattern':	return this.stereoMenu.addPattern();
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
				return this.transformer.atOnce(op, () => this.transformOf());
			case 'crop':
				return this.transformer.atOnce(op, () => this.beginTransform(), selection);

			default:			return super.run(op, params);
		}
	}

	// a layer moved to other places in the order as it is dragged (`to` puts it at one): it is one edit when it is dropped
	private dragger(to: (place: number) => void): CascadeDrag {
		const stack = this.stack;
		let before: Arrangement | undefined;
		return {
			begin() {
				before = stack.arrangement();
			},
			to:(place: number) => {
				if (!before)
					return;
				to(place);
				this.live.recompose();
			},
			drop: () => {
				const was = before;
				before = undefined;
				const after = stack.arrangement();
				if (was && [...after].some(([group, list]) => list.length !== was.get(group)?.length || list.some((l, i) => l !== was.get(group)?.[i])))
					Mode.history.change('Move Layer', a => { stack.arrange(a); this.live.recompose(); }, was, after);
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
				// (the pixels the layer draws: a shape's are what its blocks paint, a gradient fill's what it shows)
				const own	= pixelLayer(layer) && this.own(layer);
				const p		= own?.kind === 'pixels' ? own : pixelLayer(layer);
				const ext	= p && alphaExtent(p.image);
				const size	= ext?.size() ?? float2(0, 0);
				const off 	= ext && p ? float2(p.left, p.top).add(ext.min) : float2(0, 0);
				const near	= nearnessOf(pixelLayer(layer));

				return {
					name:	layer.name, opacity: layer.opacity, visible: layer.visible, blend, clipped: layer.clipped, blocks,
					left: 	off.x, top: off.y, width: size.x, height: size.y,
					data:	ext && p ? readRect(p.image, ext) : new Uint8ClampedArray(0),
					values:	this.values.info(),
					mask:	mask && {...mask, data: (mask.data as Uint8ClampedArray).slice().buffer},
					nearness: ext && near && p!.image === pixelLayer(layer)!.image ? readRect(near, ext) : undefined,	// (as big as the layer's own pixels)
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
			return {width: this.image.width, height: this.image.height, data: this.image.data.slice(), values: this.values.info(), guides: Mode.guides.list.map(g => ({...g})),
				keptChannels: Mode.channelsData(), layers: records(this.stack.layers)
			};
		}
		return getImageData(bytePixels(this.image), type);
	}
}

//-----------------------------------------------------------------------------
// COMPS
//-----------------------------------------------------------------------------

function compsItem(stack: LayerStack, update: ()=>void): CascadeItem {
	const putStates = (states: Map<Layer, LayerState>) => {
		for (const [layer, s] of states) {
			layer.visible	= s.visible;
			layer.opacity	= s.opacity;
			layer.blend		= s.blend;
			layer.clipped	= s.clipped;
			layer.blocks	= s.blocks;
			const pixels = pixelLayer(layer);
			if (pixels) {
				if (s.left !== undefined && s.top !== undefined) {
					pixels.left	= s.left;
					pixels.top	= s.top;
				}
				forgetEffects(pixels);
			}
		}
		update();
	};
	const applyComp = (comp: LayerComp) => {
		const before = stack.captureLayers(), after = new Map(before);
		for (const [layer, s] of comp.states)
			if (before.has(layer))
				after.set(layer, s);
		Mode.history.change(`Layer Comp ${comp.name}`, putStates, before, after);
	};
	// the list of comps changed, as one edit
	const changeComps = (label: string, change: (comps: LayerComp[]) => LayerComp[]) =>
		Mode.history.change(label, (comps: LayerComp[]) => { stack.comps = comps; }, stack.comps, change(stack.comps.slice()));

	const same = (comp: LayerComp) => {
		const now = stack.captureLayers();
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
				select:		() => { applyComp(comp); return true; },
				children:	() => [
					{id: 'comp-update', face: () => svgFace(menuIcon.plus), caption: () => `Keep how the layers show now as ${comp.name}`, select: () => {
						const kept = stack.captureLayers();
						changeComps(`Update Layer Comp ${comp.name}`, comps => comps.map(c => c === comp ? {name: comp.name, states: kept} : c));
						return true;
					}},
					{id: 'comp-delete', face: () => svgFace(menuIcon.trash), caption: () => `Delete ${comp.name}`, select: () => {
						changeComps(`Delete Layer Comp ${comp.name}`, comps => comps.filter(c => c !== comp));
						return true;
					}},
				],
			})),
			{id: 'comp-new', face: () => svgFace(menuIcon.plus), caption: () => 'New layer comp: keep how the layers show now', select: () => {
				const comp = {name: uniqueName('Layer Comp', stack.comps.map(c => c.name), stack.comps.length + 1), states: stack.captureLayers()};
				changeComps(`New ${comp.name}`, comps => [...comps, comp]);
				return true;
			}},
		],
	};
}

//-----------------------------------------------------------------------------
// GPU
//-----------------------------------------------------------------------------

const THUMB_SIZE = 64;		// (the longer side of a layer's thumbnail, shown at 26 css pixels times the icon scale: see .cascade-thumb)

// what the masks leave of the canvas at each pixel of a thumbnail of it, 0..255 (nearest, unfeathered); none if they hide nothing
function masksSmall(masks: LayerMask[], width: number, height: number, w: number, h: number) {
	if (!masks.length)
		return;
	const keep = pixelsFrom(Uint8ClampedArray, w, h, (x, y) => {
		const mx = Math.floor((x + 0.5) * width / w), my = Math.floor((y + 0.5) * height / h);
		return masks.reduce((v, m) => v * maskAt(m, mx, my) / 255, 255);
	});
	return keep.data.some(v => v < 255) ? keep : undefined;
}


// A face with what the masks leave as a small grey picture at its bottom right, if the layer has any (on or off)
// (made 32 across and shown 12 css pixels across, zoomed with the icons, so it is smooth at any of their sizes)

function withMaskBadge(face: string, layer: Layer, w: number, h: number, keep: Pixels<1> | undefined, edited: boolean) {
	if (!layer.mask && !maskBlock(layer.blocks))
		return face;
	const {w: w1, h: h1} = thumbSize(w, h, 12);
	return `<span style="position:relative;display:inline-block;line-height:0">${face}<img draggable="false" src="${colourThumbnail(w, h, undefined, keep).toDataURL()}" style="position:absolute;zoom:var(--cascade-scale,1);right:-3px;bottom:-3px;width:${w1}px;height:${h1}px;pointer-events:none;outline:1px solid ${edited ? 'var(--vscode-focusBorder, #08f)' : 'rgba(128,128,128,0.8)'}"></span>`;
}


// a thumbnail as an icon's face, outlined if it is marked
const thumbFace = (canvas: HTMLCanvasElement, marked = false) =>
	`<img class="cascade-thumb" draggable="false" src="${canvas.toDataURL()}"${marked ? ' style="outline:1px solid var(--vscode-focusBorder, #08f)"' : ''}>`;

// a face with a small icon (an svg's inside) at its top left, on the menu's background so that it shows over a picture (sized here, as
// the menu's stylesheet sizes every svg in it as a face)
const withKind = (face: string, icon: string | undefined) => !icon ? face
	: `<span style="position:relative;display:inline-block;line-height:0">${face}<svg viewBox="0 0 16 16" width="9" height="9" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" style="position:absolute;zoom:var(--cascade-scale,1);width:9px;height:9px;left:-3px;top:-3px;padding:1px;border-radius:3px;background:var(--vscode-editorWidget-background, #252526);pointer-events:none">${icon}</svg></span>`;

// a thumbnail of a colour where the masks leave it (all over, with none), or with no colour, of the masks' grey
function colourThumbnail(w: number, h: number, colour: RGB | undefined, keep?: Pixels<1>) {
	const canvas = createElement('canvas', {width: w, height: h}), ctx = canvas.getContext('2d')!, out = ctx.createImageData(w, h);
	for (let i = 0; i < w * h; i++) {
		const v = keep ? keep.data[i] : 255;
		out.data.set(colour ? [colour.r, colour.g, colour.b, v] : [v, v, v, 255], i * 4);
	}
	ctx.putImageData(out, 0, 0);
	return canvas;
}

// What is drawn (of a picture width x height) shrunk onto a w x h thumbnail: pixels, or a fill the GPU makes, as its colour through its
// shape (nearest). Nothing shows of anything else.
function sourceSmall(s: Source, width: number, height: number, w: number, h: number): ImageData {
	if (s.kind === 'pixels' && s.image.width && s.image.height) {
		const sx = w / width, sy = h / height, {image} = s;
		return shrunk(image, s.left * sx, s.top * sy, image.width * sx, image.height * sy, w, h).getContext('2d')!.getImageData(0, 0, w, h);
	}
	const out = new ImageData(w, h);
	if (s.kind === 'effect' && s.spec.kind === 'fill') {
		const {shape, colour: {r, g, b}} = s.spec;
		for (let y = 0; y < h; y++) {
			const my = Math.floor((y + 0.5) * height / h);
			for (let x = 0; x < w; x++)
				out.data.set([r, g, b, shape.at(Math.floor((x + 0.5) * width / w), my)], (y * w + x) * 4);
		}
	}
	return out;
}

// A picture's layers on the GPU: each layer is a texture of its own, and the picture is made from them by drawing them
// one over another, each with its blend mode, in float buffers. Only what has changed is made again: a stroke on a layer
// is a rectangle of its texture and of the picture; showing, hiding, reordering and opacity are only the drawing.

// (kept with the blocks that say them, so a copy of a layer has its fill; a fill with no path of its own follows the layer's pixels)
const fills = new WeakMap<object, {image: unknown, size: string, source: Source | undefined}>();

// what a fill layer shows, or a shape layer's blocks paint (or an adjustment layer's adjustment made ready), made again when the layer's
// blocks change; undefined for any other
function filled(layer: Exclude<Layer, GroupLayer>, width: number, height: number): Source | undefined {
	const blocks = layer.blocks;
	if (!blocks)
		return;
	const size = `${width}x${height}`, image = layer.kind === 'adjustment' ? undefined : layer.image;
	let entry = fills.get(blocks);
	if (!entry || entry.image !== image || entry.size !== size) {
		const adjust = adjustment(blocks), shape = shapePixels(blocks, {width, height});
		entry = {image, size, source: adjust ? {kind: 'adjust', adjust} : layer.kind === 'adjustment' ? undefined : shape ? {kind: 'pixels', ...shape} : fillSource(layer, width, height)};
		fills.set(blocks, entry);
	}
	return entry.source;
}

// What the compositor draws, for a layer or for one of its styles: made from the layer, never edited. Its textures are of what it is made
// from (the pixels, the style's settings, the adjustment's tables), so the same pixels are the same texture whoever draws them.
export type Source =
	| {kind: 'pixels', image: Pixels<4>, left: number, top: number}	// a layer's own, a fill as it is drawn, or a style made of pixels
	| {kind: 'effect', spec: EffectSpec, rect: float2.extent}		// a style (or a solid fill) the GPU makes, over that part of the canvas
	| {kind: 'adjust', adjust?: Adjustment}							// (none: one this does not make, which changes nothing)
	| {kind: 'group'};												// what the group's own layers make

export interface Drawable {
	layer:		Layer;			// whose visibility and clipping it has, and whose masks it is drawn through if `masked`
	source:		Source;
	opacity:	number;			// its own, which the layer's multiplies (1 for the layer itself)
	blend?:		BLEND_MODE;		// its own (a style's), else the layer's
	masked:		boolean;
}

const drawnOpacity	= (d: Drawable) => d.layer.opacity * d.opacity;
const drawnBlend	= (d: Drawable) => d.blend ?? d.layer.blend;

// a layer's pixels as what is drawn
function pixelSource(layer: PixelLayer): Source {
	return {kind: 'pixels', image: layer.image, left: layer.left, top: layer.top};
}

// the rectangle of the canvas a source covers; undefined for one that covers all of it
function sourceRect(s: Source) {
	return s.kind === 'pixels' ? placedRect(s) : s.kind === 'effect' ? s.rect : undefined;
}

// what the layer itself draws: its pixels, or what its fill shows, or its adjustment
function ownSource(layer: Layer, width: number, height: number): Source {
	if (layer.kind === 'group')
		return {kind: 'group'};
	return filled(layer, width, height) ?? (layer.kind === 'adjustment' ? {kind: 'adjust'} : pixelSource(layer));
}

/** What a layer is drawn as, bottom first: its styles beneath it, itself, and its styles over it (an adjustment has none). */
export function drawables(layer: Layer, width: number, height: number): Drawable[] {
	const self: Drawable = {layer, source: ownSource(layer, width, height), opacity: 1, masked: true};
	if (layer.kind === 'adjustment')
		return [self];
	const styles = (below: boolean) => styleLayers(layer, width, height, below).map((p): Drawable => ({layer, source: p.source, opacity: p.opacity, blend: p.blend, masked: false}));
	return [...styles(true), self, ...styles(false)];
}

// a mask's pixels as a texture, and (if it is feathered) them blurred, which are as much bigger each way as the blur reaches
type MaskEntry = {texture: WebGLTexture, feather: number | undefined, outside: number, soft?: Offscreen};

// a texture the compositor made, and what it made of it
const dropTexture = (canvas3d: Canvas3D, entry: {texture: WebGLTexture, soft?: Offscreen}) => {
	canvas3d.deleteTexture(entry.texture);
	entry.soft?.delete();
};

class LayerCompositor {
	private textures = new Map<object, {texture: WebGLTexture}>();	// of what is drawn: pixels, or a style's settings (Source)
	private masks = new Map<object, MaskEntry>();		// of the masks' pixels
	private vectorMasks = new Map<object, MaskEntry>();	// of the vector masks' pixels, as they are drawn
	private luts = new Map<object, {texture: WebGLTexture}>();	// of the tables of the adjustments
	private nears = new Map<object, {texture: WebGLTexture}>();	// of the depths of the layers that have one
	private noMask: WebGLTexture | undefined;		// for a layer which has none, as something has to be bound
	private result: Offscreen | undefined;			// the picture
	private buffers: Offscreen[] = [];				// what is drawn into on the way to it: as many as the deepest group needs
	private float: boolean;
	width = 0;
	height = 0;

	private effects: EffectRenderer | undefined;	// which makes the layers that are styles (Layer.effect)

	// (`deep`: the layers are floats, of 16 bits or linear light, which only full floats keep)
	constructor(private program: ShaderProgram, private programEffect?: ShaderProgram, private programBlur?: ShaderProgram, private readonly deep = false) {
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

	// every texture it keeps, by what it is made from
	private get caches(): Map<object, {texture: WebGLTexture, soft?: Offscreen}>[] {
		return [this.textures, this.masks, this.vectorMasks, this.luts, this.nears];
	}

	// a texture kept with `key`, made now if it has not been (and kept if it can be made)
	private static cached(cache: Map<object, {texture: WebGLTexture}>, key: object, make: () => WebGLTexture | undefined) {
		const entry = cache.get(key);
		if (entry)
			return entry.texture;
		const texture = make();
		if (texture)
			cache.set(key, {texture});
		return texture;
	}

	// a layer's texture (of its own pixels), made now if it has not been
	layerTexture(layer: PixelLayer) {
		return this.drawnTexture(pixelSource(layer));
	}

	// what is drawn as a texture, made now if it has not been: pixels, or a style the GPU makes (an adjustment has none, but something is bound)
	drawnTexture(s: Source) {
		if (s.kind === 'adjust')
			return this.dummyMask();
		if (s.kind === 'group')
			return undefined;
		return LayerCompositor.cached(this.textures, s.kind === 'pixels' ? s.image : s.spec, () => {
			const {x: w, y: h} = sourceRect(s)!.size();
			return !w || !h ? undefined : s.kind === 'effect' ? this.effects?.render(s.spec, this.width, this.height) : createTextureFromImage(s.image);
		});
	}

	// what a source's texture is kept by (as long as something drawn has it)
	private static sourceKey(s: Source): object | undefined {
		return s.kind === 'pixels' ? s.image : s.kind === 'effect' ? s.spec : s.kind === 'adjust' && s.adjust?.kind === 'table' ? s.adjust.table : undefined;
	}

	/** A layer's nearness as a texture of one float a pixel (as big as its pixels), made now if it has not been; undefined if it has none. */
	nearnessTexture(layer: Layer) {
		const near = nearnessOf(pixelLayer(layer));
		return near && LayerCompositor.cached(this.nears, near, () => createTextureFromImage(near));
	}

	/** A layer's mask as it is drawn through, its texture made now (one with no pixels is what it is outside them everywhere, and is
	 *  drawn through a texture of nothing); undefined if it has none, or it is off. */
	maskTexture(layer: Layer) {
		const mask = layer.mask;
		return mask && !mask.disabled ? this.maskOf(this.masks, mask) : undefined;
	}

	// and its vector mask, as it is drawn on a canvas of the compositor's size
	vectorMaskTexture(layer: Layer) {
		const mask = vectorMask(layer, this.width, this.height);
		return mask && this.maskOf(this.vectorMasks, mask);
	}

	// A mask's texture (kept with its pixels, whichever layer has them), made again if how they are blurred has changed: a feathered one is
	// blurred on the GPU, into a rectangle as much bigger as the blur reaches. Inverting it and its density are the shaders'.
	private maskOf(masks: Map<object, MaskEntry>, mask: LayerMask): QuadMask {
		const {width, height} = mask.image, feather = featherReach(mask) ? mask.feather : undefined;
		let entry = masks.get(mask.image);
		if (!(entry && entry.feather === feather && entry.outside === mask.default)) {
			if (entry)
				dropTexture(canvas3d, entry);
			masks.delete(mask.image);
			entry = undefined;
			if (width && height) {
				const texture = canvas3d.createTexture(width, height, mask.image.data, {format: 'r8', min: 'nearest', mag: 'nearest'});
				entry = {texture, feather, outside: mask.default};
				this.soften(entry, width, height);
				masks.set(mask.image, entry);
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
		entry.soft = entry.feather && this.programBlur ? blurMask(canvas3d, this.programBlur, entry.texture, width, height, entry.feather, entry.outside / 255) : undefined;
	}

	// an adjustment's tables as a texture, made now if they have not been
	private lutTexture(s: Source) {
		const adjust = s.kind === 'adjust' ? s.adjust : undefined;
		return adjust?.kind === 'table'
			? LayerCompositor.cached(this.luts, adjust.table, () => canvas3d.createTexture(256, 4, adjust.table as Uint8ClampedArray<ArrayBuffer>, {format: 'r8', min: 'nearest', mag: 'nearest'}))
			: undefined;
	}

	// something to bind where a layer has no mask
	dummyMask() {
		return this.noMask ??= canvas3d.createTexture(1, 1, new Uint8ClampedArray(1), {format: 'r8', min: 'nearest', mag: 'nearest'});
	}

	// some of a mask's pixels have changed (all of them, without a rect)
	uploadMask(image: Pixels<1>, rect?: float2.extent) {
		const entry = this.masks.get(image);
		if (entry) {
			canvas3d.updateTexture(entry.texture, image.data, image.width, 1, rect ?? imageRect(image));
			if (entry.feather)
				this.soften(entry, image.width, image.height);
		}
	}

	// a nearness painted on, taken up to its texture (if it has one: it is made, from the layer's, when it is next wanted)
	uploadNearness(layer: PixelLayer, rect: float2.extent) {
		const near = nearnessOf(layer), entry = near && this.nears.get(near);
		if (entry)
			canvas3d.updateTexture(entry.texture, near.data, near.width, 1, rect);
	}
	// some of a layer's pixels have changed
	upload(layer: PixelLayer, rect: float2.extent) {
		const entry = this.textures.get(layer.image);
		if (entry)
			canvas3d.updateTexture(entry.texture, layer.image.data, layer.image.width, 4, rect);
		// else there is no texture of these pixels yet: it is made from them when it is next wanted
	}

	//-------------------------------------------------------------------------
	// composing
	//-------------------------------------------------------------------------

	/** A target as big as the picture, of the picture's format, for compose to make a picture in apart from its own (the caller's to delete). */
	target(width: number, height: number) {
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

	// The layers, bottom first, composed into the picture (or `into`, a target of the picture's size): all of it, or the part inside rect. Each
	// layer that is not a group is first made what `as` makes it (as a shape being edited is shown in its place).
	compose(width: number, height: number, layers: Layer[], rect?: float2.extent, as = (layer: Layer) => layer, into?: Offscreen) {
		// What each layer draws (its styles about it, a fill layer what it shows), and each group with what its own layers draw
		// (a group's styles follow what it shows, as a layer's do)
		type Node = {d: Drawable, inside?: Node[]};
		const live = new Set<object>();		// what is drawn, and the layers' masks and depths, whose textures are kept
		const nodes = (list: Layer[]): Node[] => list.flatMap((layer): Node[] => {
			const l = layer.kind === 'group' ? layer : as(layer);
			for (const key of [l.mask?.image, vectorMask(l, width, height)?.image, l.kind === 'group' || l.kind === 'adjustment' ? undefined : nearnessOf(l)])
				if (key)
					live.add(key);
			return drawables(l, width, height).map(d => {
				const key = LayerCompositor.sourceKey(d.source);
				if (key)
					live.add(key);
				return d.source.kind === 'group' && l.kind === 'group' ? {d, inside: nodes(l.layers)} : {d};
			});
		});
		const tree = nodes(layers);

		// textures for what there is, and none for what there is not
		for (const textures of this.caches) {
			for (const [key, entry] of textures) {
				if (!live.has(key)) {
					dropTexture(canvas3d, entry);
					textures.delete(key);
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
		type Step = {d: Drawable, inside?: Clipping[]};
		type Clipping = {base: Step, clipped: Step[]};	// (a layer with those clipped to it)
		const reaches = (d: Drawable) => {
			const s = d.source, r = sourceRect(s);
			return d.layer.visible && drawnOpacity(d) > 0 && (!r
				|| r.max.x > r.min.x && r.max.y > r.min.y && r.min.x < x1 && r.min.y < y1 && r.max.x > x0 && r.max.y > y0
				&& (s.kind !== 'effect' || !!this.drawnTexture(s)));
		};
		const step = (node: Node): Step[] => {
			if (!reaches(node.d))
				return [];
			if (!node.inside)
				return [{d: node.d}];
			const inside = plan(node.inside);
			return inside.length ? [{d: node.d, inside}] : [];
		};
		const plan = (list: Node[]): Clipping[] => {
			const sets: {base: Node, clipped: Node[]}[] = [];
			for (const node of list) {
				if (node.d.layer.clipped && sets.length)
					sets[sets.length - 1].clipped.push(node);
				else
					sets.push({base: node, clipped: []});
			}
			return sets.flatMap(({base, clipped}) => step(base).map(base => ({base, clipped: clipped.flatMap(step)})));
		};
		const sets = plan(tree);

		// Their textures first: making one binds it, to whichever texture unit is active, which would be the one of a texture bound to be
		// drawn from (a feathered mask is blurred as its texture is made, which draws into targets of its own)
		const textures = new Map<Drawable, {texture: WebGLTexture | undefined, mask: QuadMask | undefined, vmask: QuadMask | undefined, lut: WebGLTexture | undefined}>();
		const gather = (sets: Clipping[]) => sets.forEach(({base, clipped}) => [base, ...clipped].forEach(({d, inside}) => {
			textures.set(d, {
				texture:	this.drawnTexture(d.source),
				mask:		d.masked ? this.maskTexture(d.layer) : undefined,
				vmask:		d.masked ? this.vectorMaskTexture(d.layer) : undefined,
				lut:		this.lutTexture(d.source),
			});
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
		const draw = (from: Offscreen, to: Offscreen, d: Drawable, mode: BLEND_MODE, opacity: number, clip: boolean, own?: WebGLTexture, masked = !own, through = false) => {
			const t = textures.get(d)!;
			const mask		= masked ? t.mask : undefined, vmask = masked ? t.vmask : undefined;
			const placed	= own ? undefined : sourceRect(d.source);		// (else it is of the whole canvas)
			const adjust	= !own && d.source.kind === 'adjust' ? d.source.adjust : undefined;
			to.begin();
			canvas3d.bindTexture2D(from.texture, 0);
			canvas3d.bindTexture2D(own ?? t.texture ?? this.noMask!, 1);
			canvas3d.bindTexture2D(mask?.texture ?? this.noMask!, 2);
			canvas3d.bindTexture2D(!own && t.lut ? t.lut : this.noMask!, 3);
			canvas3d.bindTexture2D(vmask?.texture ?? this.noMask!, 4);
			this.program.draw({
				u_backdrop:	0,
				u_layer:	1,
				u_rect:		placed ? [placed.min.x, placed.min.y, placed.max.x, placed.max.y] : [0, 0, width, height],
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
		const drawStep = (from: Offscreen, to: Offscreen, {d, inside}: Step, mode: BLEND_MODE, opacity: number, clip: boolean) => {
			if (!inside) {
				draw(from, to, d, mode, opacity, clip);
			} else if (mode === 'pass' && !clip) {
				const made = over(from, inside);
				draw(from, to, d, mode, opacity, false, made.texture, true, true);
				give(made);
			} else {
				const start = clear(take()), made = over(start, inside);
				draw(from, to, d, mode, opacity, clip, made.texture, true);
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
				return drawStep(from, to, base, drawnBlend(base.d), drawnOpacity(base.d), false);
			let made = take(), other = clear(take());
			drawStep(other, made, base, 'norm', 1, false);
			for (const step of clipped) {
				drawStep(made, other, step, drawnBlend(step.d), drawnOpacity(step.d), true);
				[made, other] = [other, made];
			}
			draw(from, to, base.d, drawnBlend(base.d), drawnOpacity(base.d), false, made.texture);
			give(made);
			give(other);
		};

		const result = into ?? this.result;
		if (!sets.length) {
			clear(result);
		} else {
			const start = clear(take());
			over(start, sets, result);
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

		const out = this.result.readPixels(rect);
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
		const other = new LayerCompositor(this.program, this.programEffect, this.programBlur, this.deep);
		try {
			other.compose(width, height, layers);
			const data = other.read(imageRect({width, height}));
			return Pixels<4>(data ?? (this.deep && this.float ? new Float32Array(width * height * 4) : new Uint8ClampedArray(width * height * 4)), width, height);
		} finally {
			other.release();
		}
	}

	release() {
		for (const textures of this.caches) {
			for (const entry of textures.values())
				dropTexture(canvas3d, entry);
			textures.clear();
		}
		if (this.noMask)
			canvas3d.deleteTexture(this.noMask);
		this.noMask = undefined;
		this.deleteTargets();
		this.width = this.height = 0;
	}
}

//-----------------------------------------------------------------------------
// stereo
//-----------------------------------------------------------------------------

// The picture as two eyes see it from its layers' depth (View > Depth view > Stereo): the item, and what makes it from settings given as the
// menu has them (false if they are not what it takes), and takes a magic eye's pattern from the clipboard.
function stereoMenu(mode: LayeredMode) {
	// The picture in stereo from the depth: its settings show it (the eyes in turn, or the anaglyph or magic eye if that was the last output pointed at) while
	// they are pointed at and changed, as do the item and its outputs; only an output makes it. (In the menu's units: % of the width, and 0..100;
	// and which of the patterns taken from the clipboard a magic eye repeats, random dots if none.)
	const settings = {separation: 3, focus: 30, pattern: -1};
	const patterns: {image: Pixels<4>, face: string}[] = [];
	let as: StereoKind = 'pair';
	const stereo = (s: typeof settings): Stereo => ({separation: s.separation / 100, focus: s.focus / 100, pattern: patterns[s.pattern]?.image});
	const show = (s?: Partial<typeof settings>) => mode.showStereo(s && stereo({...settings, ...s}), as);
	const showing = (on: boolean) => show(on ? {} : undefined);

	const setting = (key: 'separation' | 'focus', o: Pick<ValueOptions, 'label' | 'caption' | 'min' | 'max' | 'resolution' | 'presets' | 'format' | 'step'>) => valueItem({
		...o,
		main:		{id: key},
		get:		() => settings[key],
		set:		v => { settings[key] = v; },
		preview:	v => show(v === undefined ? undefined : {[key]: v}),
	});
	const separationItem = setting('separation', {
		label: 'apart', caption: 'Stereo: how much further apart the eyes see the farthest than the nearest (% of the width)', min: 0.5, max: 20, resolution: 0.5,
		presets: [1, 2, 3, 5, 8], format: v => v.toFixed(1), step: (v, n) => v + n * 0.5,
	});
	const focusItem = setting('focus', {
		label: 'focus', caption: 'Stereo: the depth seen where the picture has it, what is nearer standing out (0 the nearest, 100 the farthest)', min: 0, max: 100, resolution: 0,
		presets: [0, 30, 50, 100], step: (v, n) => v + n * 5,
	});
	const output = (id: StereoOutput, caption: string): CascadeItem => ({
		id,
		face:		() => svgFace(paintIcons[id]),
		caption:	() => caption,
		hover:		on => {
			if (on)
				as = id === 'side' || id === 'cross' ? 'pair' : id;
			showing(on);
		},
		select:		() => (mode.stereo(stereo(settings), id), true),
	});
	// a magic eye's patterns: random dots, those taken from the clipboard, and where another comes from; each shows the magic eye with it, and
	// clicked makes it (and is the pattern from then on)
	const addPattern = {
		run:	() => {
			clipboardPicture().then(image => {
				if (image) {
					patterns.push({image, face: `<img src="${thumbnail(image, 40).toDataURL()}" style="width:100%;height:100%;object-fit:cover;border-radius:2px">`});
					settings.pattern = patterns.length - 1;
				} else {
					postMessage({command: 'error', message: 'There is no picture on the clipboard to take a pattern from.'});
				}
			});
			return true;
		},
	};
	const pattern = (index: number): CascadeItem => ({
		id:			index < 0 ? 'dots' : `pattern:${index}`,
		face:		() => index < 0 ? svgFace(paintIcons.magic) : patterns[index].face,
		caption:	() => index < 0 ? 'Magic eye of random dots' : 'Magic eye of the pattern taken from the clipboard, tiled',
		hover:		on => {
			as = 'magic';
			show(on ? {pattern: index} : undefined);
		},
		select:		() => {
			settings.pattern = index;
			mode.stereo(stereo(settings), 'magic');
			return true;
		},
	});
	const magicItem: CascadeItem = {
		...output('magic', 'Magic eye, as a new picture (seen with the eyes parallel, looking past it, the depth stands out; focus plays no part)'),
		children:	() => [pattern(-1), ...patterns.map((_, i) => pattern(i)), {
			id:			'addPattern',
			face:		() => svgFace(paintIcons.patternAdd),
			caption:	() => 'Magic eye pattern: take one from the picture on the clipboard (copy a layer, or a picture opened here, to put it there), tiled as wide as the repeat',
			select:		() => addPattern.run(),
		}],
	};
	const item: CascadeItem = {
		id:			'stereo',
		face:		() => svgFace(paintIcons.stereo),
		caption:	() => `Stereo: the picture as two eyes see it from its depth, ${settings.separation.toFixed(1)}% apart at most and in focus at ${settings.focus}, shown (${as === 'anaglyph' ? 'as an anaglyph' : as === 'magic' ? 'as a magic eye' : 'the eyes in turn'}); choose where it goes to make it`,
		hover:		showing,
		children:	() => [
			separationItem, focusItem,
			output('anaglyph', 'Anaglyph, as a new picture (for red and cyan glasses)'),
			magicItem,
			output('side', 'Stereo pair side by side, as a new picture (to be seen with the eyes parallel)'),
			output('cross', 'Stereo pair side by side, crossed, as a new picture (the right eye\'s on the left, to be seen cross-eyed)'),
		],
	};

	const run = (params: {separation?: number, focus?: number, output?: StereoOutput, pattern?: number} | undefined) => {
		const p = params ?? {}, ok = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && v >= min && v <= max;
		if (!ok(p.separation, 0, 100) || !ok(p.focus, 0, 100) || !p.output || !['anaglyph', 'magic', 'side', 'cross'].includes(p.output)
			|| (p.pattern !== undefined && !ok(p.pattern, -1, patterns.length - 1)))
			return false;
		return mode.stereo(stereo({separation: p.separation, focus: p.focus, pattern: p.pattern ?? settings.pattern}), p.output);
	};
	return {item, run, addPattern: () => addPattern.run()};
}
