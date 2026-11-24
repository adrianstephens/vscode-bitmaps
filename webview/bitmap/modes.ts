// What the bitmap viewer's modes share: the page's canvas and the programs it draws with, the tools, the current mode,
// and the modes the others are made from (Mode, PanMode, PictureMode)
import { Tooltip, vscode, RPC, createSVGElement, $ } from '@isopodlabs/vscode_utils/webview/shared.js';
import { RGBA, asRGBA, clamp } from '../common/colour.js';
import { ShaderProgram, bitmapToImage, Pixels, createPixels, imageSize, imageRect, getPixel, PixelStorage, resizePixels, Offscreen } from '../common/opengl.js';

import { float2, float3, float2x3, float3x3, float4x4 } from '@isopodlabs/maths/vector';
import { Selection } from './bitmapSelection.js';
import { Painter, type PaintHost, type CloneSource } from './paint.js';
import { Transformer, TransformSession } from './transform.js';
import { Guides, type Guide, type GuideView, gridLines, stripLayout } from '../common/guides.js';
import { History } from '../common/history.js';
import { Cascade, CascadeItem, mergeItems, toggleItem, sliderItem, choiceItem, valueFace, svgFace, icons } from '../common/cascade.js';
import { canvas3d, shader, warpPixels, drawQuad, alphaExtent, liftSelection, warpSelected } from './raster.js';
import { carriedBounds, planar } from '../common/transformbox.js';
import { Pan } from '../common/pan.js';
import { NavigateHooks, Input, Place, command, InputLayer } from '../common/navigate.js';
import type { RawImage, MessageOut } from './bitmap.js';
import { GlassBackdrop } from '../common/glass.js';

/** Something put on a picture (dropped, pasted, traced), tagged with what kind of thing it is: a mode takes the kinds it can. An image is
 *  known here; other kinds only where they are made and used. */
export interface Put {
	kind:		string;
	name:		string;
}
/** An image put on a picture (dropped or pasted), placed at its left and top */
export interface Dropped extends Put {
	kind:		'image';
	pixels:		Pixels<4>;
	left?:		number;
	top?:		number;
}
export const isImage = (p: Put): p is Dropped => p.kind === 'image';

export let programBG:		ShaderProgram;
export let programLayer:	ShaderProgram;	// what layers (and slices) are drawn with, in the fan and as one is transformed
export let programTextWarp:	ShaderProgram;	// what carries a picture by a mesh: the flat text to where its warp puts it (text is set as it is typed, so this is here before it)

// the programs the modes draw with, made once as the page starts
export async function loadPrograms() {
	programBG		= await shader('bg');
	programLayer	= await shader('layer');
	programLayer.use({u_span: [0, 0, 1, 1]});	// (all of each layer, unless a warp says otherwise)
	programTextWarp	= await shader('textwarp');
}

export function postMessage(message: MessageOut) {
	vscode.postMessage(message);
}

// Pixels from a picture as it is sent: colour (bytes of rgba, or floats: 16 bits, or HDR) as it is; grey (one channel) as one channel,
// bytes as they are and deeper grey (16 bits, a scan's values) as floats
export type SentPixels = Pixels<1 | 4, Uint8ClampedArray<ArrayBuffer> | Uint8Array<ArrayBuffer> | Int16Array<ArrayBuffer> | Uint16Array<ArrayBuffer> | Float32Array<ArrayBuffer>>
export function receivedPixels(p: SentPixels): Pixels {
	const {data, width, height} = p;
	if (p.channels === 1 && !(data instanceof Uint8Array || data instanceof Uint8ClampedArray))
		return Pixels(new Float32Array(data), width, height, 1);
	if (data instanceof Float32Array)
		return Pixels(data, width, height);
	const bytes = new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength);
	return p.channels === 1 ? Pixels(bytes, width, height, 1) : Pixels(bytes, width, height);
}

//-----------------------------------------------------------------------------
// matrices
//-----------------------------------------------------------------------------

function canvasMatrix(size: float2) {
	return float2x3(float2(2 / size.x, 0), float2(0, -2 / size.y), float2(-1, 1));
}

// where a picture, drawn by an affine (from its own pixels to the window's, to clip space) after the homography `matrix`, lands: as a
// 4x4 matrix of (x, y, 0, 1), with the homography's divisor in w
export function planeMvp(base: float2x3, matrix: float3x3, z = 1) {
	return float4x4.from2D(float3x3.from2D(base).matmul(matrix), z);
}

// The picture as it lies flat on the window, for the fan to open from: the 2D view's matrix, in the model's own measure (the
// picture's longest side is 1), with every sheet at no depth; the picture's own place in the view is `at` (a slice of the grid).
export function flatView(base: float2x3, longest: number, at = float2(0, 0)) {
	return planeMvp(base, float3x3(float3(longest, 0, 0), float3(0, longest, 0), float3(at.x, at.y, 1)), 0);
}

//-----------------------------------------------------------------------------
// blend modes
//-----------------------------------------------------------------------------

export const menuIcon = {
	eye:	'<path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/>',
	trash:	'<path d="M3 5h10M6 5V3h4v2M4.5 5l.5 8.5h6l.5-8.5"/>',
	plus:	'<path d="M8 3v10M3 8h10"/>',
	shape:	'<path d="M3 12C3 5 8 3 13 4C12 9 9 13 3 12z"/><rect x="2" y="11" width="2" height="2"/><rect x="12" y="3" width="2" height="2"/>',
	mask:	'<rect x="2" y="3" width="12" height="10" rx="1"/><circle cx="8" cy="8" r="2.5"/>',
	vectorMask:	'<rect x="2" y="3" width="12" height="10" rx="1"/><path d="M5 10.5C5 6 11 10 11 5.5"/><rect x="4" y="9.5" width="2" height="2"/><rect x="10" y="4.5" width="2" height="2"/>',
	invert:	'<circle cx="8" cy="8" r="5"/><path d="M8 3a5 5 0 0 1 0 10z" fill="currentColor"/>',
	select:	'<rect x="2.5" y="3.5" width="11" height="9" stroke-dasharray="2 1.5"/>',
	alpha:	'<rect x="2.5" y="3.5" width="11" height="9"/><rect x="2.5" y="3.5" width="5.5" height="4.5" fill="currentColor"/><rect x="8" y="8" width="5.5" height="4.5" fill="currentColor"/>',
	apply:	'<rect x="2" y="3" width="12" height="10" rx="1"/><path d="M5.5 8l2 2 3.5-4"/>',
	pixels:	'<path d="M3 3h10v10H3zM3 6.3h10M3 9.6h10M6.3 3v10M9.6 3v10"/>',
	link:	'<path d="M6.5 9.5l3-3"/><path d="M7 4.5l1.5-1.5a2.5 2.5 0 0 1 3.5 3.5L10.5 8M9 11.5L7.5 13a2.5 2.5 0 0 1-3.5-3.5L5.5 8"/>',
};

//-----------------------------------------------------------------------------
// views
//-----------------------------------------------------------------------------

// What a picture's values are, if it says: those shown black and white (the lowest white when min > max: MONOCHROME1), their units,
// and whether they are measured (a scan's) and not a picture's grey (0 black, 1 or 255 white); or, for colour, whether it is linear
// light (HDR, which may go beyond 1)
export interface ValuesInfo {
	window?:	{min: number, max: number};
	units?:		string;
	linear?:	boolean;
	measured?:	boolean;
}

// How a picture's values are seen and painted, made with it (View.of) and kept as long as it is: what is black and white, how a
// colour (so many stops brighter, or a value) is put in them and taken back out, them as bytes of colour (grey through the window,
// linear light made sRGB) and back, what the shaders are told, the View menu's items, a pixel as the tooltip gives it, and what
// goes back to the extension with them
export abstract class View {
	abstract readonly min:	number;		// what is seen as black and white (a picture of values: its window's, so min > max when inverted; colour: 0 and full)
	abstract readonly max:	number;
	units?:		string;
	linear?:	boolean;	// linear light (HDR): inks go beyond white, and what is made of them is not kept within 0..1

	abstract ink(colour: RGBA, stops: number, value: number | undefined): RGBA;
	abstract unink(pixel: RGBA): {colour: RGBA, stops: number, value?: number};
	abstract toRGBA(image: Pixels): Pixels<4, Uint8ClampedArray<ArrayBuffer>>;
	abstract fromRGBA(bytes: Pixels<4>): Pixels;

	// (every one, as the programs are shared: a colour map's sampler on unit 2, apart from the picture's)
	uniforms(image: Pixels): Record<string, unknown>	{ return {u_grey: false, u_linear: false, u_exposure: 0, u_tone: 0, u_mapped: false, u_colours: 2}; }
	items(changed: () => void): CascadeItem[]			{ return []; }
	text(pixel: RGBA)									{ return `R:${pixel.r} G:${pixel.g} B:${pixel.b} A:${pixel.a}`; }
	info(): ValuesInfo | undefined						{ return undefined; }
	dispose()											{}
}

// colour in bytes, as the tools paint it
class ByteView extends View {
	readonly min = 0;
	readonly max = 255;
	ink(colour: RGBA)			{ return colour; }
	unink(pixel: RGBA)			{ return {colour: pixel, stops: 0}; }
	toRGBA(image: Pixels)		{ return image as Pixels<4, Uint8ClampedArray<ArrayBuffer>>; }
	fromRGBA(bytes: Pixels<4>)	{ return bytes; }
}
export const BYTES = new ByteView;

//-----------------------------------------------------------------------------
// modes
//-----------------------------------------------------------------------------
// Under everything else over the picture: the menu, for a right click nothing takes itself (as a 3D view turning does); and Space, which
// while it is held gives the pointer to the view, over the tools and anything else
let panning: InputLayer | undefined;
const letGo = () => {
	panning?.remove();
	panning = undefined;
};
window.addEventListener('blur', letGo);

const canvasPoint	= (e: MouseEvent) => mode.toScreen(mode.toImage(e.clientX, e.clientY));

const guideOverlay	= createSVGElement('svg', {id: 'guides', class: 'overlay'});

export function viewItem(children: () => CascadeItem[]): CascadeItem {
	return {id: 'view', face: () => svgFace(icons.view), caption: () => 'View', children};
}

// What the picture is: a plain image, a picture of layers, an array of slices, a cubemap or a volume. A mode is what is done
// differently for each: how it is drawn, moved about in, edited, and kept in a file. One is made for each picture which is loaded,
// holds everything of it (its pixels, its textures, its view), and is given back (`dispose`) when another is made current (`mode`,
// by `enter`).
export abstract class Mode implements PaintHost {
	static canvas: HTMLCanvasElement	= $('viewport');
	static input	= Input.on(this.canvas);
	static menu		= new Cascade(this.canvas.parentElement!, () => mergeItems(mode.menu()));
	static history	= new History(label => postMessage({command: 'edited', label}));
	static tooltip 	= new Tooltip();

	static guidesActive		= false;	// there is a picture the tools can be used on
	static gridOn			= false;

	// (an edit of them is a step of the history; the bitmap editor's edits are titled)
	static guides = new Guides((list, label, key) => {
		const guides = Mode.guides, name = label.replace(/\b[a-z]/g, c => c.toUpperCase());
		const put = (l: readonly Guide[]) => { guides.set(l); showGuides(); };
		if (key) {
			Mode.history.adjust(key, name, () => guides.list, put, list);
		} else {
			const before = guides.list;
			guides.set(list);
			Mode.history.record(name, () => put(before), () => put(list));
		}
	});

	static {
		this.menu.backdrop = new GlassBackdrop(this.canvas, () => RPC<{vert: string, frag: string}>({command: 'getShaders', type: 'glass'}));
		//this.menu.opened = () => {
		//	mode.redraw();
		//	Mode.tooltip.hide();
		//}

		new ResizeObserver(() => {
			const size = canvas3d.resize();
			painter.resize(size);
			mode.resized(size);
			mode.redraw();
		}).observe(this.canvas);

		this.canvas.addEventListener('wheel', event => event.preventDefault(), {passive: false});

		//this.canvas.addEventListener('pointerdown', () => tooltip.hide());	// (hover does not run during a drag)

		this.canvas.after(guideOverlay);		// (under what the tools and a transform draw)
		this.input.add({
			menu: e => {
				const items = mode.menu();
				if (items.length)
					this.openMenu(e.clientX, e.clientY, items);
				return true;
			},
			key: e => {
				if (e.key !== ' ' || e.metaKey || e.ctrlKey)
					return false;
				panning ??= this.input.add({
					press:	e => this.input.press(e, Place.view),
					hover:	() => 'grab',
					key:	e => e.key === ' ',			// (the key repeating)
					keyUp:	e => e.key === ' ' && (letGo(), true),
				}, Place.panning);
				return true;
			},
		}, Place.page);

		// the strips and the marks on them over an editor
		let guidesCovered	= false;	// something over the strips has the picture (a transform; an editor is under them)
		this.input.add({
			press:		e => {
				if (!this.guidesActive || guidesCovered)
					return;
				const view = guideView(), c = view.pointOf(e);
				if (!this.guides.stripAt(view, c))
					return;
				if (e.button === 2)
					return true;
				if (e.button === 0)
					return this.guides.pressStrip(view, c);
			},
			hover:		e => {
				const view = guideView();
				return this.guidesActive && !guidesCovered ? this.guides.hoverStrip(view, view.pointOf(e)) : undefined;
			},
			menu:		e => {
				const view = guideView(), c = view.pointOf(e), strip = this.guidesActive && !guidesCovered ? this.guides.stripAt(view, c) : undefined;
				if (!strip)
					return false;
				this.openMenu(e.clientX, e.clientY, this.guides.items(view, strip, c));
				return true;
			},
			covered:	by => guidesCovered = by !== undefined,
		}, Place.guides);

	}

	// the tools and the transforms can be used, or cannot (the picture is in 3D, or there is nothing to edit); the guides too (they only
	// need a flat picture to be put on, so a picture that is only looked at -- values, a volume of them unfolded -- has them without the tools)
	static toolsEnabled(on: boolean, guides = on) {
		painter.enabled(on);
		this.guidesActive = guides;
		guideOverlay.classList.toggle('hidden', !guides);
		showGuides();
		mode.toolsChanged(on);
	}
	// another mode is the current one
	static enter(next: Mode) {
		painter.targetChanged();	// (while the last mode, which a preview is shown by, is the host)
		mode.dispose();
		mode = next;
		painter.host = next;
		next.activate();
	}
	// A new picture, in a mode made for it, with the guides its file has: what was done to the last one (and is being done) is dropped
	static enterPicture(next: Mode, guideList?: Guide[]) {
		this.history.clear();
		painter.reset();
		this.guides.reset(guideList);
		this.enter(next);		// (which shows them)
	}

	static openMenu(x: number, y: number, items?: CascadeItem[]) {
		this.menu.open(x, y, items);
		mode.redraw();
		painter.menuOpened(x, y);
	}

	// the texture an image is shown from (rgba8, the image's size, or a layer of an array of them), and what is to be done once it is drawn into
	shownBy(image: Pixels): Offscreen | undefined {
		return undefined;
	}

	texture:	WebGLTexture | undefined;

	// the texture it draws from, which another replaces when the pixels change size or count
	protected setTexture(texture: WebGLTexture) {
		if (this.texture)
			canvas3d.deleteTexture(this.texture);
		this.texture = texture;
	}

	// It is the current mode (the last one disposed of): the page is made to suit it. The tools are on, unless it says otherwise
	// (a volume in 3D cannot be drawn on).
	activate() {
		Mode.toolsEnabled(true);
	}

	// the tools can be used now, or cannot: what the mode has of its own that works on the picture (a transform) is the same
	toolsChanged(on: boolean) {}

	// it is done with: it gives back what it made
	dispose() {
		if (this.texture)
			canvas3d.deleteTexture(this.texture);
		this.texture = undefined;
		this.view.dispose();
	}

	// the size of the whole picture, which guides and the grid cover
	abstract pictureSize():	float2 | undefined;
	// how its values are seen and painted (see View): made with it, as a picture is loaded
	view: View = BYTES;

	//Paint Host
	abstract pick(x: number, y: number): RGBA | undefined;
	abstract target():		Pixels | undefined;
	// what target() gives is about to change (the current mode's, which is the painter's host, is all that matters)
	protected targetChanged() {
		if (mode === this)
			painter.targetChanged();
	}
	abstract toImage(x: number, y: number): float2;
	abstract toScreen(p: float2): float2;
	abstract pixelSize():	number;

	redraw() {
		Mode.input.draw();
		Mode.menu.openBackdrop?.draw();		// (the glass of an open menu takes the picture as it is drawn)
	}

	//Transform Host
	selection()						{ return painter.selection; }
	setSelection(sel?: Selection)	{ painter.selection = sel && !sel.empty() ? sel : undefined; }	// (an empty selection is none)
	select(sel: Selection | undefined, label: string) { painter.select(sel, label); }	// as an edit, which can be undone

	abstract fit():			void;

	tooltip(clientX: number, clientY: number): string | undefined {
		return undefined;
	}

	resized(size: float2) {}						// the window has changed size

	// editing
	
	menu(): CascadeItem[] {				// more for the tool menu (a View item among them has its strip joined to the page's)
		const view = guideView();
		return [...painter.menuItems(), viewItem(() => [
			...Mode.guidesActive ? [
				toggleItem({caption: 'Grid', face: svgFace(icons.grid), get: () => Mode.gridOn, set: v => { Mode.gridOn = v; showGuides(); }, main: {id: 'grid'}}),
				Mode.guides.viewItem(view),
			] : [],
			...this.view.items(() => this.redraw()),
		])];
	}
	snap(p: float2) {					// a point of the picture moved onto the guides near it
		return Mode.guidesActive ? Mode.guides.snap(guideView(), p) : p;
	}
	snapMove(d: float2, box: float2.extent) {	// a move of a box made so that its edges or middle land on guides near them
		return Mode.guidesActive ? Mode.guides.snapMove(guideView(), d, box) : d;
	}
	cloneSource(at: float2, all: boolean): CloneSource | undefined {	// what the clone stamp copies from: what the tools draw on, as it is then
		const from = this.target();
		return from && {at, from};
	}
	changed(changed: Pixels, rect?: float2.extent) {	// pixels of an image have changed
		this.redraw();
	}
	// the transform menu's flips, turns and crop (the whole document is changed, so a transform under way is applied first)
	// Files dropped on it: the images among them are for it to do with as it will
	async drop(files: File[], x: number, y: number) {
		const items: Dropped[] = [];
		for (const file of files) {
			if (!file.type.startsWith('image/'))
				continue;
			try {
				items.push({kind: 'image', name: file.name.replace(/\.[^.]*$/, ''), pixels: bitmapToImage(await createImageBitmap(file))});
			} catch {
				// not an image the browser can read
			}
		}
		if (items.length)
			await this.put?.(items, undefined, float2(x, y));
	}
	/** Things put on it (images dropped or pasted, shapes traced), for it to do with as it will: layers over a picture, slices of an array,
	 *  faces of a cube. `at` is where in the window they were dropped. A mode without this takes none. */
	put?(items: Put[], label?: string, at?: float2): void | Promise<void>;

	/** Whether it takes things of a kind put on it: by default, images if it takes any */
	takes(kind: string) {
		return kind === 'image' && !!this.put;
	}

	// An operation from the title menu: whether this mode does it (some do not mean anything to some modes)
	run(op: string, params?: Record<string, any>): boolean | Promise<boolean> {
		return painter.run(op, params);
	}

	// the picture as pixels, and as the file keeps it, with what is more than pixels
	raw(type?: string): RawImage | Promise<Blob | undefined> | undefined {
		return undefined;
	}
}

/*	HIERARCHY
	Mode
		EmptyMode
		PanMode
			AtlasMode
				ArrayMode
				CubeViewMode
					CubeMode
					VolumeMode
			PictureMode
				ImageMode
				LayeredMode
*/

class EmptyMode extends Mode {
	fit() {}
	toImage(x: number, y: number)	{ return float2(0, 0); }
	toScreen(p: float2)				{ return p; }
	pixelSize()						{ return 1; }
	target()						{ return undefined; }
	pictureSize()					{ return undefined; }
	pick(x: number, y: number)		{ return undefined; }
}

//-----------------------------------------------------------------------------
// PanMode
// base of AtlasMode,PictureMode
//-----------------------------------------------------------------------------

// A picture seen in a 2D view: zoomed and dragged about
export abstract class PanMode extends Mode implements NavigateHooks {
	// the 2D view of the picture (for a cube, of its unfolded layout)
	readonly pan		= new Pan(Mode.canvas, this);
	protected panInput	= Input.on(Mode.canvas).add(this.pan, Place.view);
/*	protected tipInput	= Input.on(Mode.canvas).add({
		hover: e => {
			const text = this.tooltip(e.clientX, e.clientY);
			if (text)
				Mode.tooltip.show(text, e.clientX + 12, e.clientY + 12);
			else
				Mode.tooltip.hide();
			return undefined;
		},
		leave: () => Mode.tooltip.hide(),
	}, Place.view);
*/
	// so it can be overridden (by, eg cubemaps)
	click(clientX: number, clientY: number) {
	}
	// a right click that was not a drag (a drag pans): the menu
	// (an arrow, as it is called without its object)
	contextMenu(clientX: number, clientY: number) {
		const items = mergeItems(this.menu());
		if (items.length)
			Mode.openMenu(clientX, clientY, items);
	};

	// the picture's own pixels to clip space, as the 2D view has them
	protected pictureMatrix() {
		return canvasMatrix(imageSize(Mode.canvas)).mulAffine(this.pan.matrix());
	}

	override fit() {
		this.pan.fit();
	}
	override resized(size: float2) {
		this.pan.clamp();
	}
	override toImage(clientX: number, clientY: number) {
		return this.pan.toImage(clientX, clientY);
	}
	override toScreen(p: float2) {
		return this.pan.toScreen(p);
	}
	override pixelSize() {
		return this.pan.pixelSize();
	}
	override dispose() {
		this.panInput.remove();
		super.dispose();
	}
}

//-----------------------------------------------------------------------------
// PictureMode
//-----------------------------------------------------------------------------

// a 2D picture, in the 2D view: of colour (rgba), or (a plain image) of one channel of values
export abstract class PictureMode<P extends Pixels = Pixels<4>> extends PanMode {
	readonly transformer = new Transformer(Mode.canvas, this, Mode.history);

	constructor(public image: P, protected program2D: ShaderProgram) {
		super();
		this.pan.width	= image.width;
		this.pan.height	= image.height;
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

	// how the picture is drawn while something of it is transformed (in place of drawing it as it is), if it is
	protected preview: (() => void) | undefined;

	// (the view's uniforms first, as it may bind a texture of its own: unit 0 last, as it is the one left active)
	protected drawFlat() {
		const view = this.view.uniforms(this.image);
		canvas3d.bindTexture2D(this.texture ?? null);
		this.program2D.draw({
			u_texture: 	0,
			...view,
			u_size:    	[this.image!.width, this.image!.height],
			u_viewport:	[Mode.canvas.width, Mode.canvas.height],
			u_scale:   	this.pan.scale,
			u_offset:  	[this.pan.offset.x, this.pan.offset.y],
		});
	}

	// what a picture of one channel (which has no transparency) is left with where it loses pixels: the background colour's value
	protected backgroundValue() {
		return painter.ink('bg').r;
	}
	override redraw() {
		canvas3d.initViewport();
		if (this.preview)
			this.preview();
		else
			this.drawFlat();

		showGuides();
		super.redraw();
		//painter.draw();

		//this.transformer.draw();
	}

	override tooltip(clientX: number, clientY: number) {
		if (!this.image)
			return undefined;
		const point = canvas3d.toCanvas(clientX, clientY);
		const x = Math.floor((point.x - this.pan.offset.x) / this.pan.scale);
		const y = Math.floor((point.y - this.pan.offset.y) / this.pan.scale);
		const colour = this.pick(x, y);
		return colour && `Pixel ${x}, ${y} — ${this.view.text(colour)}`;
	}
}


//-----------------------------------------------------------------------------
// AtlasMode
//-----------------------------------------------------------------------------

export interface Layout { columns: number, gap: number };

// the slices of an atlas, one above another, as images of its pixels (drawn on, they are drawn on it)
export function sliceAtlas<C extends 1 | 4>(image: Pixels<C>, count: number) {
	const height = image.height / count, size = image.width * height * (image.channels ?? 4);
	return Array.from({length: count}, (_, i) => Pixels(image.data.subarray(i * size, (i + 1) * size), image.width, height, (image.channels ?? 4) as C));
}

// an image of slices, one above another: the faces of a cube, the slices of an array or a volume; the slices the tools draw on, if
// it has them (of values, a volume's are only looked at)
export abstract class AtlasMode<P extends {width: number, height: number} = Pixels<4>, Slice extends Pixels<1 | 4> = Pixels<4>> extends PanMode {
	readonly transformer = new Transformer(Mode.canvas, this, Mode.history);
	private chosen:	Slice | undefined;
	count:			number;
	sliceHeight:	number;
	layers:		Slice[] = [];
	columns			= 1;		// slices across in the 2D view, which lays them out in a grid (one column: one above another, as the atlas has them)
	gap				= 0;		// the space between neighbouring slices in the 2D view (in pixels of the picture)

	// the number of the current slice, or -1 if none is
	get index()	{ return this.layer ? this.layers.indexOf(this.layer) : -1; }

	// the current slice (or face): the one the tools draw on
	get layer()	{ return this.chosen; }
	set layer(layer: Slice | undefined) {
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
			[this.transformer.item('transform-layer', icons.transform, 'Free Transform (Enter applies, Esc cancels)', () => this.beginTransform())]
		)];
	}

	// the rectangle of one slice
	get sliceRect() {
		return float2.extent.fromSize(float2(0, 0), float2(this.image.width, this.sliceHeight));
	}
	constructor(public image: P, count: number, layout: Layout, slices?: Slice[]) {
		super();
		this.count		= count;
		this.sliceHeight = image.height / count;
		if (slices) {
			this.layers = slices;
			this.layer = this.layers[0];
		}
		this.layout(layout);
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
	override click(clientX: number, clientY: number) {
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
	override changed(changed: Pixels<4>, rect?: float2.extent) {
		const i = this.layers.indexOf(changed as Slice);
		if (this.texture && i >= 0)
			this.uploadSlice(i, changed, rect);
		this.redraw();
	}
	override shownBy(image: Pixels) {
		const i = this.layers.indexOf(image as Slice);
		if (this.texture && i >= 0) {
			const base = canvas3d.offscreenOn(this.texture, image.width, image.height, i);
			return base && {...base,
				end: () => { base.end(); this.redraw(); }
			};
		}
	}

	setSlice(slice: Slice) {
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
	protected uploadSlice(i: number, image: Pixels<4>, rect?: float2.extent): void {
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
		showGuides();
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
		const i		= this.layers.indexOf(layer as Slice);
		// (what is carried is all of the slice, or what is selected of it, and its place is left with the rest)
		const lifted = selection && liftSelection(layer, selection);
		const own	= canvas3d.createTextureFromImage(lifted ? lifted.floating : layer);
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
					const slice = layer ? this.layers.indexOf(layer as Slice) : -1;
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
	drag?:		(k: K)				=> CascadeItem['drag'],
	extra:		CascadeItem[] = [],
	topFirst = true,
	inside?:	(k: K)				=> K[] | undefined,
): CascadeItem {
	const id = caption.toLowerCase();
	const all = (ks: K[]): K[] => ks.flatMap(k => [...all(inside?.(k) ?? []), k]);
	const strip = (ks: K[]): CascadeItem[] => (topFirst ? ks.slice().reverse() : ks).map(k => {
		const children = more(k), within = inside?.(k);
		return {
			id:			`${id}-${ks.indexOf(k)}`,		// (by its place in its strip, the bottom one 0)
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
// the current mode
//-----------------------------------------------------------------------------

export let mode: Mode	= new EmptyMode;
const painter: Painter	= new Painter(Mode.canvas, mode, Mode.history, Mode.menu);


//-----------------------------------------------------------------------------
// the grid and guides
//-----------------------------------------------------------------------------

// The grid is lines at round numbers of the picture's pixels, as fine as keeps them apart on the screen, with its major lines numbered
// on white strips against the picture's top and left edges (kept on the screen when an edge is off it). Guides are lines right across
// the picture (common/guides.ts has what they are and the rules for them): a press on a strip makes one, and one is taken hold of
// with the hand tool, or any tool with Cmd/Ctrl held. Both are over the tools and an editor, so that a strip, or a guide, is theirs to
// drag. The tools that draw selections and shapes snap to them, and so does a transform's box. A PSD keeps them.

// The view the guides are in, as it is now: the canvas in window pixels (the picture's are canvas pixels, which there may be more of)
function guideView(): GuideView {
	const o		= mode.toScreen(float2(0, 0));
	const k		= mode.toScreen(float2(1, 1)).x - o.x;
	const size	= mode.pictureSize();
	const pr	= window.devicePixelRatio || 1;

	return {
		t:			float2(o.x / pr, o.y / pr),
		s:			k / pr,
		size:		float2(Mode.canvas.clientWidth, Mode.canvas.clientHeight),
		grid:		Mode.gridOn && Mode.guidesActive,
		hug:		true,
		step:		1,
		least:		1,
		area:		() => size && new float2.extent(float2(0, 0), size),
		edges:		() => {
			const box = mode.selection();
			return box && {box, name: "selection's"};
		},
		pointOf:	e => {
			const c = canvasPoint(e);
			return float2(c.x / pr, c.y / pr);
		},
		redraw:		showGuides,
	};
}

// the grid, the guides, and the strips drawn again (the view moved, the grid was switched, the picture changed, or the guides did), and
// the cursor as they have it now
function showGuides() {
	Mode.input.refresh();
	const view = guideView(), layout = stripLayout(view);
	guideOverlay.innerHTML = Mode.guidesActive && view.s > 0 ? gridLines(view, layout) + Mode.guides.lines(view) + Mode.guides.strips(view, layout) : '';
}

// The guides on the picture, under an editor (for the presses it does not take): with the hand tool, or with Cmd (Ctrl) held. (Added
// after the painter, at its place in the stack, so over it.)
{
	let guidesAside		= false;	// a transform has it, which the guides on the picture are under too (an editor is over them, but has the presses it wants first)
	const takesGuide = (e: MouseEvent) => Mode.guidesActive && !guidesAside && painter.idle || command(e);
	Mode.input.add({
		press:		e => {
			const view = guideView();
			return e.button === 0 && takesGuide(e) ? Mode.guides.pressGuide(view, view.pointOf(e)) : undefined;
		},
		hover:		e => {
			const view = guideView();
			return takesGuide(e) ? Mode.guides.hoverGuide(view, view.pointOf(e)) : undefined;
		},
		covered:	by => guidesAside = by !== undefined && by >= Place.transform,
	}, Place.tools);
}
