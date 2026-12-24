// What the bitmap viewer's modes share: the page's canvas and the programs it draws with, the tools, the current mode,
// and the modes the others are made from (Mode, PanMode, PictureMode)
import { Tooltip, vscode, createElement, $, RPC } from '@isopodlabs/vscode_utils/webview/shared.js';
import { RGBA, RGBtoHex, type RGB } from '../common/colour.js';
import { ShaderProgram, Offscreen } from '../common/opengl.js';
import { Pixels, imageSize, imageRect, pixelsFrom, updateRect } from '../common/pixels.js';
import type { DepthPixels } from './view3d.js';

import { float2, float3, float2x3, float3x3, float4x4 } from '@isopodlabs/maths/vector';
import { Selection, type SelectMode } from './bitmapSelection.js';
import { Painter, type PaintHost, menuIcons as paintIcons } from './paint.js';
import { Guides, type Guide, type GuideView, gridLines, stripLayout, paintOn } from '../common/guides.js';
import { History } from '../common/history.js';
import { Cascade, CascadeItem, mergeItems, toggleItem, opItem, sliderItem, choiceItem, colourItems, svgFace, swatchFace, icons } from '../common/cascade.js';
import { canvas3d, shader, loadShader, warpPixels, thumbnail, drawQuad } from './raster.js';
import { type Carry, planar } from '../common/transformbox.js';
import { NavigateHooks, Input, Place, command, InputLayer } from '../common/navigate.js';
import type { RawImage, MessageOut, ValuesInfo, SentPixels, ChannelData } from './bitmap.js';
import { GlassBackdrop } from '../common/glass.js';
import { Pan } from '../common/pan.js';
import { Transformer, type TransformSession } from './transform.js';


// where the clone stamp copies from: pixels, and the point Alt-clicked as it is on them (a stroke copies the pixel as far from that point
// as it is from where the stroke began)
export interface CloneSource {
	from:		Pixels;
	at:			float2;
	offset?:	float2;		// once a stroke has begun, how far the source is from where it paints (on the source's pixels)
}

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
	visible?:	boolean;	// (shown, unless it says not)
	nearness?:	DepthPixels;	// how near each of its pixels looks
}
export const isImage = (p: Put): p is Dropped => p.kind === 'image';

export let programBG:		ShaderProgram;
export let programLayer:	ShaderProgram;	// what layers (and slices) are drawn with, in the 3D view and as one is transformed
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
export function receivedPixels(p: SentPixels): Pixels {
	const {data, width, height} = p;
	if (p.channels === 1 && !(data instanceof Uint8Array || data instanceof Uint8ClampedArray))
		return Pixels(new Float32Array(data), width, height, 1);
	if (data instanceof Float32Array)
		return Pixels(data, width, height);
	const bytes = new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength);
	return p.channels === 1 ? Pixels(bytes, width, height, 1) : Pixels(bytes, width, height);
}

// A channel the picture keeps beside its colour (as a PSD keeps them: an alpha channel, a selection saved or a depth map; or a spot colour's
// ink): how selected each of its pixels is, 0..1, as big as the picture; and how its file shows it, which is kept for saving it again
export interface KeptChannel extends Omit<ChannelData, 'data'> {
	pixels:	Pixels<1, Float32Array<ArrayBuffer>> & {channels: 1};
	id:		number;		// which it is, whatever is changed of it (which makes another of it), as long as the page has it
	shown?:	boolean;	// seen over the picture (View > Channels), which is not kept with it
}
let channelIds = 0;
// (as they come from the extension with the picture, and go back with it)
export const keptChannel	= ({data, ...c}: ChannelData, width: number, height: number): KeptChannel => ({...c, id: ++channelIds, pixels: Pixels(new Float32Array(data), width, height, 1)});
export const channelData	= ({pixels, shown, id, ...c}: KeptChannel): ChannelData => ({...c, data: pixels.data.slice()});

// (their textures, while they are shown or painted: see PictureMode.drawChannels)
const channelTextures = new Map<object, WebGLTexture>();
function channelTexture(c: KeptChannel) {
	let texture = channelTextures.get(c.pixels);
	if (!texture)
		channelTextures.set(c.pixels, texture = canvas3d.createTexture(c.pixels.width, c.pixels.height, c.pixels.data, {format: 'r32f', min: 'nearest', mag: 'nearest'}));
	return texture;
}

// one as a face for the menu: it alone, grey (cached for each of its pixels)
const channelFaces = new WeakMap<object, string>();
export function channelFace(c: KeptChannel) {
	let face = channelFaces.get(c.pixels);
	if (!face) {
		const {width, height, data} = c.pixels, grey = new Uint8ClampedArray(width * height * 4);
		for (let i = 0; i < data.length; i++)
			grey.fill(data[i] * 255, i * 4, i * 4 + 3), grey[i * 4 + 3] = 255;
		channelFaces.set(c.pixels, face = `<img src="${thumbnail(Pixels(grey, width, height), 40).toDataURL()}" style="width:100%;height:100%;object-fit:contain;border-radius:2px">`);
	}
	return face;
}

//-----------------------------------------------------------------------------
// matrices
//-----------------------------------------------------------------------------

// where a picture, drawn by an affine (from its own pixels to the window's, to clip space) after the homography `matrix`, lands: as a
// 4x4 matrix of (x, y, 0, 1), with the homography's divisor in w
export function planeMvp(base: float2x3, matrix: float3x3, z = 1) {
//	return float4x4.from2D(float3x3.from2D(base).matmul(matrix), z);
	return base.to3x3().matmul(matrix).to4x4(z);
}

// The picture as it lies flat on the window, for the 3D view to open from: the 2D view's matrix, in the model's own measure (the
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
	channel:	'<rect x="2" y="2" width="9" height="9" rx="1"/><rect x="5" y="5" width="9" height="9" rx="1" fill="currentColor" fill-opacity="0.45"/>',
	document:	'<path d="M3.5 1.5h6l3 3v10h-9z"/><path d="M9.5 1.5v3h3"/><rect x="5.5" y="7" width="5" height="5" fill="currentColor" fill-opacity="0.45" stroke="none"/>',
	rename:		'<path d="M2.5 13.5l1-3.5 7.5-7.5 2.5 2.5-7.5 7.5z"/><path d="M9.5 4l2.5 2.5"/>',
	copy:		'<rect x="2.5" y="2.5" width="8" height="8" rx="1"/><rect x="5.5" y="5.5" width="8" height="8" rx="1"/>',
	up:			'<path d="M8 13V3M4 7l4-4 4 4"/>',
	down:		'<path d="M8 3v10M4 9l4 4 4-4"/>',
	save:	'<path d="M3 2.5h8l2.5 2.5v8.5h-10.5z"/><path d="M5.5 2.5v3.5h5v-3.5M5.5 13.5v-4h5v4"/>',
};

//-----------------------------------------------------------------------------
// views
//-----------------------------------------------------------------------------

// How a picture's values are seen and painted, made with it (View.of) and kept as long as it is: what is black and white, how a
// colour (so many stops brighter, or a value) is put in them and taken back out, them as bytes of colour (grey through the window,
// linear light made sRGB) and back, what the shaders are told, the View menu's items, a pixel as the tooltip gives it, and what
// goes back to the extension with them
export abstract class Values {
	abstract readonly min:	number;		// what is seen as black and white (a picture of values: its window's, so min > max when inverted; colour: 0 and full)
	abstract readonly max:	number;
	units?:		string;
	linear?:	boolean;	// linear light (HDR): inks go beyond white, and what is made of them is not kept within 0..1
	hidden		= [false, false, false, false];	// which of red, green, blue and alpha are not shown (View > Channels)

	abstract ink(colour: RGBA, stops: number, value: number | undefined): RGBA;
	abstract unink(pixel: RGBA): {colour: RGBA, stops: number, value?: number};
	abstract toRGBA(image: Pixels): Pixels<4, Uint8ClampedArray<ArrayBuffer>>;
	abstract fromRGBA(bytes: Pixels<4>): Pixels;

	// (every one, as the programs are shared: a colour map's sampler on unit 2, apart from the picture's)
	uniforms(image: Pixels): Record<string, unknown>	{ return {u_grey: false, u_linear: false, u_exposure: 0, u_tone: 0, u_mapped: false, u_colours: 2, u_hidden: this.hidden.map(Number)}; }
	items(changed: () => void): CascadeItem[]			{ return [channelsItem(this.hidden, changed)]; }
	text(pixel: RGBA)									{ return `R:${pixel.r} G:${pixel.g} B:${pixel.b} A:${pixel.a}`; }
	info(): ValuesInfo | undefined						{ return undefined; }
	dispose()											{}
}

// Red, green, blue and alpha each shown or hidden (one alone is seen as grey), or all of them shown; and after them the channels the picture
// keeps (Mode.channels), each seen over it or not (just these, for a picture of values, whose colour is not shown in parts)
const CHANNELS = [['Red', '#e53935'], ['Green', '#43a047'], ['Blue', '#1e88e5'], ['Alpha', '']] as const;
const disc = (colour: string, x: number, y: number, faint: boolean) => `<circle cx="${x}" cy="${y}" r="3.8" fill="${colour}" fill-opacity="${faint ? 0.15 : 0.85}" stroke="none"/>`;
function channelsItem(hidden: boolean[] | undefined, changed: () => void): CascadeItem {
	const colour	= hidden ? CHANNELS.filter((_, i) => !hidden[i]).map(c => c[0]) : [];
	const kept		= Mode.channels.filter(c => c.shown).map(c => c.name);
	return {
		id:			'channels',
		face:		() => hidden ? svgFace(disc(CHANNELS[0][1], 5.8, 6.2, hidden[0]) + disc(CHANNELS[1][1], 10.2, 6.2, hidden[1]) + disc(CHANNELS[2][1], 8, 10, hidden[2])) : svgFace(menuIcon.channel),
		caption:	() => `Channels: ${[hidden ? (colour.length === 4 ? 'all' : colour.join(', ') || 'none') : '', kept.join(', ')].filter(s => s).join(' + ') || 'none shown'}`,
		children:	() => [
			...hidden ? [
				...CHANNELS.map(([caption, colour], i) => toggleItem({caption, face: colour ? svgFace(disc(colour, 8, 8, false)) : svgFace(menuIcon.alpha), get: () => !hidden[i], set: v => { hidden[i] = !v; changed(); }})),
				{face: () => svgFace(menuIcon.eye), caption: () => 'All', active: () => !hidden.some(h => h), select: () => { hidden.fill(false); changed(); return true; }},
			] : [],
			...Mode.channels.map(c => toggleItem({caption: c.name, face: channelFace(c), get: () => !!c.shown, set: v => { c.shown = v; changed(); }})),
		],
	};
}

// colour in bytes, as the tools paint it
export class ByteValues extends Values {
	readonly min = 0;
	readonly max = 255;
	ink(colour: RGBA)			{ return colour; }
	unink(pixel: RGBA)			{ return {colour: pixel, stops: 0}; }
	toRGBA(image: Pixels)		{ return image as Pixels<4, Uint8ClampedArray<ArrayBuffer>>; }
	fromRGBA(bytes: Pixels<4>)	{ return bytes; }
}
export const BYTES = new ByteValues;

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

	// The guides, with the grid and its strips, drawn on a canvas of their own over the picture. They are there for any flat picture
	// (see toolsEnabled), while their pointer layers are enabled; those are at the end of this file, as the one on the picture has to be
	// added after the painter.
	static guideOverlay	= createElement('canvas', {id: 'guides', className: 'overlay insp-guides'});
	static gridOn		= false;

	// (an edit of them is a step of the history, titled)
	static guides = new Guides((list, label, key) => {
		const name	= label.replace(/\b[a-z]/g, c => c.toUpperCase());
		const put	= (l: readonly Guide[]) => { Mode.guides.set(l); Mode.drawGuides(); };
		if (key)
			Mode.history.adjust(key, name, () => Mode.guides.list, put, list);
		else
			Mode.history.change(name, put, Mode.guides.list, list);
	});

	// the view the guides are in, as the current mode shows the picture now (in window pixels, where the mode's are the canvas's)
	static guideView(): GuideView {
		const pr	= window.devicePixelRatio || 1;
		const o		= mode.toScreen(float2(0, 0));
		const psize	= mode.pictureSize();
		const view: GuideView = {
			t:			float2(o.x / pr, o.y / pr),
			s:			(mode.toScreen(float2(1, 1)).x - o.x) / pr,
			size:		float2(Mode.canvas.clientWidth, Mode.canvas.clientHeight),
			grid:		Mode.gridOn && guideStrips.enabled,
			hug:		true,
			step:		1,
			least:		1,
			area:		() => psize && new float2.extent(float2(0, 0), psize),
			edges:		() => { const box = mode.selection(); return box && {box, name: "selection's"}; },
			pointOf:	e => { const c = mode.toScreen(mode.toImage(e.clientX, e.clientY)); return float2(c.x / pr, c.y / pr); },
		};
		return view;
	}
	// the guides drawn as things are now (not as they were when the view that asked was made: a menu holds on to one while the grid or the
	// guides are switched) (handed to the guides as it is, so it names Mode, not this)
	static drawGuides() {
		const view = Mode.guideView();
		const paint = paintOn(Mode.guideOverlay, view.size);
		if (paint && guideStrips.enabled && view.s > 0) {
			const layout = stripLayout(view);
			gridLines(paint, view, layout);
			Mode.guides.lines(paint, view);
			Mode.guides.strips(paint, view, layout);
		}
	}

	static {
		this.menu.backdrop = new GlassBackdrop(this.canvas, async () => ({vert: await loadShader('glass.vert'), frag: await loadShader('glass.frag')}));

		new ResizeObserver(() => {
			const size = canvas3d.resize();
			painter.resize(size);
			mode.resized(size);
			mode.redraw();
		}).observe(this.canvas);

		this.canvas.addEventListener('wheel', event => event.preventDefault(), {passive: false});

		this.input.add({
			menu: e => {
				const items = mode.menu();
				if (items.length)
					this.openMenu(e.clientX, e.clientY, items, true);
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

		// (here, before the painter and a transform put their overlays straight after the canvas, so it is over them)
		this.canvas.after(this.guideOverlay);
	}

	// the tools and the transforms can be used, or cannot (the picture is in 3D, or there is nothing to edit); the guides too (they only
	// need a flat picture to be put on, so a picture that is only looked at -- values, a volume of them unfolded -- has them without the tools)
	static toolsEnabled(on: boolean, guides = on) {
		painter.enabled(on);
		guideStrips.enabled = guidesOnPicture.enabled = guides;
		this.guideOverlay.classList.toggle('hidden', !guides);
		Mode.input.refresh();
		this.drawGuides();
		mode.toolsChanged(on);
	}
	// another mode is the current one
	static enter(next: Mode) {
		painter.targetChanged();	// (while the last mode, which a preview is shown by, is the host)
		mode.dispose();
		mode = next;
		painter.host = next;
		next.activate();
		this.menu.refresh(true);		// (once it has: the tools it enables are among the menu's items)
	}
	static reset(guideList?: Guide[], channels: readonly KeptChannel[] = []) {
		this.history.clear();
		painter.reset();
		this.guides.reset(guideList);
		this.channels = channels;
	}

	// the channels the picture keeps (see KeptChannel), whichever mode it is in
	static channels: readonly KeptChannel[] = [];
	// (another list of them, as an edit)
	static setChannels(label: string, list: readonly KeptChannel[]) {
		this.history.change(label, (l: readonly KeptChannel[]) => this.putChannels(l), this.channels, list);
	}
	private static putChannels(list: readonly KeptChannel[]) {
		this.channels = list;
		if (mode instanceof PictureMode)
			mode.channelsChanged();
		this.menu.refresh();
		mode.redraw();
	}
	// a name none of the others has: this, or it numbered
	static channelName(name: string, except?: number) {
		const names = new Set(this.channels.filter(c => c.id !== except).map(c => c.name));
		let unique = name;
		for (let n = 2; names.has(unique); n++)
			unique = `${name} ${n}`;
		return unique;
	}
	// (which it is)
	static addChannel(label: string, name: string, pixels: KeptChannel['pixels'], options?: Omit<Partial<KeptChannel>, 'id' | 'pixels'>) {
		const id = ++channelIds;
		this.setChannels(label, [...this.channels, {...options, name: this.channelName(name), pixels, id}]);
		return id;
	}
	// One of them changed, as an edit: one of its options turned a step at a time (`key`) is one edit
	static editChannel<K extends keyof KeptChannel>(label: string, id: number, field: K, value: KeptChannel[K], key?: string) {
		const put = (v: KeptChannel[K]) => this.channels.map(c => c.id === id ? {...c, [field]: v} : c);
		if (key)
			this.history.adjust(key, label, () => this.channels.find(c => c.id === id)?.[field] as KeptChannel[K], v => this.putChannels(put(v)), value);
		else
			this.setChannels(label, put(value));
	}
	// them as the picture is carried (by `carry`, from its coordinates onto a canvas of `size` from 0, 0), for an edit of all of it to put
	static carriedChannels(carry: Carry, size: float2) {
		return Promise.all(this.channels.map(async c => ({...c, pixels: await warpPixels(c.pixels, carry, float2.extent.fromSize(float2(0, 0), size))})));
	}
	// them as they go to the extension with the picture
	static channelsData() {
		return this.channels.length ? this.channels.map(channelData) : undefined;
	}

	static openMenu(x: number, y: number, items?: CascadeItem[], root?: boolean) {
		this.menu.open(x, y, items, root);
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
		this.values.dispose();
	}

	// the size of the whole picture, which guides and the grid cover
	abstract pictureSize():	float2 | undefined;
	// how its values are seen and painted (see View): made with it, as a picture is loaded
	values: Values = BYTES;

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
	// what a picture of one channel (which has no transparency) is left with where it loses pixels: the background colour's value
	protected backgroundValue() { return painter.ink('bg').r; }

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
		const changed = () => this.redraw();
		return [...painter.menuItems(), viewItem(() => {
			const values = this.values.items(changed);
			return [
				...guideStrips.enabled ? [
					toggleItem({caption: 'Grid', face: svgFace(icons.grid), get: () => Mode.gridOn, set: v => { Mode.gridOn = v; Mode.drawGuides(); }, main: {id: 'grid'}}),
					Mode.guides.viewItem(Mode.drawGuides),
				] : [],
				...values,
				// (a picture of values has no Channels of its own for those the picture keeps to be among)
				...Mode.channels.length && !values.some(i => i.id === 'channels') ? [channelsItem(undefined, changed)] : [],
			];
		})];
	}
	snap(p: float2) {					// a point of the picture moved onto the guides near it
		return guideStrips.enabled ? Mode.guides.snap(Mode.guideView(), p) : p;
	}
	snapMove(d: float2, box: float2.extent) {	// a move of a box made so that its edges or middle land on guides near them
		return guideStrips.enabled ? Mode.guides.snapMove(Mode.guideView(), d, box) : d;
	}
	cloneSource(at: float2, all: boolean): CloneSource | undefined {	// what the clone stamp copies from: what the tools draw on, as it is then
		const from = this.target();
		return from && {at, from};
	}
	changed(changed: Pixels, rect?: float2.extent) {	// pixels of an image have changed
		this.redraw();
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
	// so it can be overridden (by, eg cubemaps)
	//click(clientX: number, clientY: number) {
	//}
	// a right click that was not a drag (a drag pans): the menu
	// (an arrow, as it is called without its object)
	contextMenu(clientX: number, clientY: number) {
		const items = mergeItems(this.menu());
		if (items.length)
			Mode.openMenu(clientX, clientY, items, true);
	};

	// the picture's own pixels to clip space, as the 2D view has them
	protected pictureMatrix() {
		const {width, height} = Mode.canvas;
		return float2x3(float2(2 / width, 0), float2(0, -2 / height), float2(-1, 1)).mulAffine(this.pan.matrix());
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

// the document's entry in a layer strip (under the layers, or the picture), standing for the document itself: see PictureMode.document
export const DOCUMENT = Symbol('document');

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

	//-------------------------------------------------------------------------
	// the document, as the layer strip has it
	//-------------------------------------------------------------------------

	// What of the document is chosen in the layer strip, in place of a layer (or the picture): the document itself, which has nothing for the
	// tools to paint (so they are not offered, and a transform is of all of it); or one of the channels it keeps, which they paint in grey
	// (white selected, or ink), seen alone. (Choosing a layer leaves it.)
	protected document?: {channel?: number};
	private pictureValues?: Values;		// (the picture's, while a channel is painted: the tools use its, one channel of floats from 0 to 1)
	protected abstract channelValues(c: KeptChannel): Values;

	// what a lens blur can take its depth from (see PaintHost): the channels the picture keeps, which are over what the tools draw on when
	// that is as big as the picture (a picture of layers adds the current layer's own depth)
	depths(): {name: string, pixels: DepthPixels}[] {
		const t = this.target();
		return t ? Mode.channels.filter(c => c.pixels.width === t.width && c.pixels.height === t.height).map(c => ({name: c.name, pixels: c.pixels as DepthPixels})) : [];
	}
	paintedChannel() {
		const id = this.document?.channel;
		return id === undefined ? undefined : Mode.channels.find(c => c.id === id);
	}
	chooseDocument(chosen: {channel?: number} | undefined) {
		this.targetChanged();
		this.document = chosen;
		if (this.pictureValues) {
			this.values.dispose();
			this.values = this.pictureValues;
			this.pictureValues = undefined;
		}
		const c = this.paintedChannel();
		if (c) {
			this.pictureValues = this.values;
			this.values = this.channelValues(c);
		}
		Mode.menu.refresh();
		this.redraw();
	}
	// (the channel painted may have other pixels now, as it is transformed; or have gone, as an edit is undone: the document itself is left chosen)
	channelsChanged() {
		if (this.document?.channel === undefined)
			return;
		if (this.paintedChannel())
			this.targetChanged();
		else
			this.chooseDocument({});
	}

	// (what the tools need of the target while a channel is painted)
	protected pickChannel(x: number, y: number) {
		const c = this.paintedChannel(), {width, height, data} = c?.pixels ?? {width: 0, height: 0, data: []};
		const v = x >= 0 && y >= 0 && x < width && y < height ? data[y * width + x] : undefined;
		return v === undefined ? undefined : RGBA(v, v, v, 1);
	}
	// pixels of one painted, kept from 0 to 1, and its texture and face made again: whether they are one's
	protected channelChanged(changed: Pixels, rect?: float2.extent) {
		const c = Mode.channels.find(c => c.pixels === changed);
		if (!c)
			return false;
		rect ??= imageRect(changed);
		updateRect(c.pixels, rect, v => Math.min(1, Math.max(0, v)));
		const texture = channelTextures.get(c.pixels);
		if (texture)
			canvas3d.updateTexture(texture, c.pixels.data, c.pixels.width, 1, rect);
		channelFaces.delete(c.pixels);
		this.redraw();
		return true;
	}
	protected channelShownBy(image: Pixels) {
		const c = Mode.channels.find(c => c.pixels === image);
		const base = c && canvas3d.offscreenOn(channelTexture(c), image.width, image.height, undefined, canvas3d.formatOf(image.data, 1));
		return base && {...base, end: () => { base.end(); channelFaces.delete(c.pixels); this.redraw(); }};
	}

	// A transform of the channel painted (all of it), seen alone as it is carried
	protected channelTransform(c: KeptChannel): TransformSession {
		const whole = imageRect(c.pixels), mvp = () => planeMvp(this.pictureMatrix(), float3x3.identity());
		return {
			box: whole, label: 'Free Transform',
			update: carry => {
				const [matrix, warp] = planar(carry);
				this.preview = () => {
					const texture = channelTexture(c), none = new float2.extent(float2(0, 0), float2(0, 0));
					drawQuad(canvas3d, programLayer, texture, whole, {mask: {texture, area: none, outside: 0, inverted: false, density: 255}, view: 'alone'}, 1, mvp());
					drawQuad(canvas3d, programLayer, texture, whole, {mask: {texture, area: whole, outside: 0, inverted: false, density: 255}, view: 'alone'}, 1, planeMvp(this.pictureMatrix(), matrix), undefined, warp);
				};
				this.redraw();
			},
			end: async carry => {
				this.preview = undefined;
				this.redraw();
				if (carry) {
					const pixels = await warpPixels(c.pixels, carry, whole);
					Mode.setChannels('Free Transform', Mode.channels.map(d => d.id === c.id ? {...d, pixels} : d));
				}
				return undefined;
			},
		};
	}

	// the document's entry in the layer strip: what it is called and shown as, and what is done there
	documentName() {
		const c = this.paintedChannel();
		return c ? `Document: ${c.name} (its channel, being painted)` : 'Document (its channels; transforms are of all of it)';
	}
	documentFace() {
		const c = this.paintedChannel();
		return c ? channelFace(c) : svgFace(menuIcon.document);
	}
	// A new channel (black: nothing selected), to paint, or the selection saved as one; then each channel it keeps, chosen to paint it, with
	// what is done to it
	documentItems(): CascadeItem[] {
		const list = Mode.channels, selection = this.selection(), {width, height} = this.image;
		const blank = () => Pixels(new Float32Array(width * height), width, height, 1);
		const now = (c: KeptChannel) => Mode.channels.find(d => d.id === c.id) ?? c;
		const kinds = [
			{value: 'masked' as const,		face: svgFace('<rect x="2.5" y="3.5" width="11" height="9" fill="currentColor" fill-opacity="0.45"/><circle cx="8" cy="8" r="2.5" fill="var(--vscode-editor-background, #000)"/>'), caption: 'Masked areas (what is not selected is coloured, as in a new one)'},
			{value: 'selected' as const,	face: svgFace('<rect x="2.5" y="3.5" width="11" height="9"/><circle cx="8" cy="8" r="2.5" fill="currentColor" fill-opacity="0.45"/>'), caption: 'Selected areas'},
			{value: 'spot' as const,		face: svgFace('<circle cx="8" cy="8" r="5" fill="currentColor" fill-opacity="0.45"/>'), caption: 'A spot colour\'s ink'},
		];
		const kind = (c: KeptChannel) => c.spot ? 'spot' : c.inverted ? 'selected' : 'masked';
		const move = (i: number, j: number) => {
			const l = [...Mode.channels];
			l.splice(j, 0, ...l.splice(i, 1));
			Mode.setChannels('Move Channel', l);
		};
		return [
			opItem(svgFace(menuIcon.plus), 'New channel, to paint (black: nothing of it selected)', () => this.chooseDocument({channel: Mode.addChannel('New Channel', 'Alpha', blank())})),
			...selection ? [opItem(svgFace(menuIcon.save), 'Save the selection as a new channel', () => { Mode.addChannel('Save Selection', 'Alpha', this.savedSelection(selection)); })] : [],
			...list.map((c, i): CascadeItem => ({
				face:		() => channelFace(now(c)),
				caption:	() => `${now(c).name}${c.spot ? ' (a spot colour)' : ''}${this.paintedChannel()?.id === c.id ? ' (being painted)' : ' (click to paint it)'}`,
				active:		() => this.paintedChannel()?.id === c.id,
				select:		() => this.chooseDocument({channel: c.id}),
				children:	() => [
					toggleItem({caption: 'Seen over the picture (as View > Channels has it)', face: svgFace(menuIcon.eye), get: () => !!now(c).shown, set: v => { now(c).shown = v; this.redraw(); }}),
					opItem(svgFace(menuIcon.rename), `Rename (it is ${now(c).name})`, () => {
						RPC<string | undefined>({command: 'askText', prompt: 'The channel\'s name', value: now(c).name}).then(name => {
							name = name?.trim();
							if (name && name !== now(c).name)
								Mode.editChannel('Rename Channel', c.id, 'name', Mode.channelName(name, c.id));
						});
					}),
					choiceItem({caption: 'Its colour shows', get: () => kind(now(c)), set: v => {
						const {inverted, spot} = {inverted: v === 'selected' || undefined, spot: v === 'spot' || undefined};
						Mode.setChannels('Channel Options', Mode.channels.map(d => d.id === c.id ? {...d, inverted, spot} : d));
					}}, kinds),
					{
						face:		() => swatchFace(RGBtoHex(this.channelColour(now(c)))),
						caption:	() => `Colour ${RGBtoHex(this.channelColour(now(c)))}`,
						children:	() => colourItems(`channel-${c.id}`, () => this.channelColour(now(c)), colour => Mode.editChannel('Channel Colour', c.id, 'colour', [colour.r / 255, colour.g / 255, colour.b / 255], `channel-colour-${c.id}`)),
					},
					sliderItem({label: 'opacity', caption: c.spot ? 'Solidity' : 'Opacity', min: 0, max: 100, markers: 5,
						get: () => Math.round((now(c).opacity ?? 0.5) * 100), set: v => Mode.editChannel('Channel Opacity', c.id, 'opacity', v / 100, `channel-opacity-${c.id}`)}),
					{
						face:		() => svgFace(menuIcon.select),
						caption:	() => 'Selection: click to load it as the selection',
						select:		() => (this.loadChannel(now(c), 'replace', 'Load Selection'), true),
						children:	() => this.selectionItems(now(c)),
					},
					opItem(svgFace(menuIcon.copy), 'Duplicate', () => {
						const {pixels, id, shown, ...d} = now(c);
						Mode.addChannel('Duplicate Channel', `${d.name} copy`, Pixels(pixels.data.slice(), pixels.width, pixels.height, 1), d);
					}),
					...i > 0 ? [opItem(svgFace(menuIcon.up), 'Move up (before the one above it)', () => move(i, i - 1))] : [],
					...i < list.length - 1 ? [opItem(svgFace(menuIcon.down), 'Move down', () => move(i, i + 1))] : [],
					opItem(svgFace(menuIcon.trash), 'Delete the channel', () => Mode.setChannels('Delete Channel', Mode.channels.filter(d => d.id !== c.id))),
				],
			})),
		];
	}
	private channelColour(c: KeptChannel): RGB {
		const [r, g, b] = c.colour ?? [1, 0, 0];
		return {r: Math.round(r * 255), g: Math.round(g * 255), b: Math.round(b * 255)};
	}

	// (the view's uniforms first, as it may bind a texture of its own: unit 0 last, as it is the one left active)
	protected drawFlat() {
		const view = this.values.uniforms(this.image);
		canvas3d.bindTexture2D(this.texture ?? null);
		this.program2D.draw({
			u_texture: 	0,
			...view,
			u_size:    	[this.image.width, this.image.height],
			u_viewport:	[Mode.canvas.width, Mode.canvas.height],
			u_scale:   	this.pan.scale,
			u_offset:  	[this.pan.offset.x, this.pan.offset.y],
		});
		this.drawChannels();
	}

	// The channels the picture keeps that are shown (View > Channels), as Photoshop shows them: over its colour, each a veil of its own colour
	// (at its opacity) where it is dark; or with none of the colour shown, one alone in grey (dark where it is), or several veils over white.
	// (Dark is where it is not selected; or where it is, if its colour shows what is; or where there is ink, for a spot colour's.)
	// (one painted is seen alone, in grey, white where it is selected or has ink, as it is painted)
	private drawChannels() {
		for (const [pixels, texture] of channelTextures) {
			if (!Mode.channels.some(c => c.pixels === pixels)) {
				canvas3d.deleteTexture(texture);
				channelTextures.delete(pixels);
			}
		}
		const painted = this.paintedChannel();
		const shown = painted ? [painted] : Mode.channels.filter(c => c.shown);
		if (!shown.length)
			return;
		const alone = !!painted || this.values.hidden.every(h => h), area = imageRect(this.image), mvp = planeMvp(this.pictureMatrix(), float3x3.identity());
		const draw = (c: KeptChannel, view: 'over' | 'alone', density: number) => {
			const texture = channelTexture(c);
			const [r, g, b] = c.colour ?? [1, 0, 0];
			drawQuad(canvas3d, programLayer, texture, area, {
				mask: {texture, area: imageRect(c.pixels), outside: 0, inverted: c !== painted && !!(c.inverted || c.spot), density: density * 255},
				view,
				colour: [r, g, b, 1],
			}, 1, mvp);
		};
		if (alone && shown.length === 1)
			return draw(shown[0], 'alone', 1);
		if (alone)
			draw(shown[0], 'alone', 0);		// (white: nothing of it is taken)
		for (const c of shown)
			draw(c, 'over', c.opacity ?? 0.5);
	}

	override redraw() {
		canvas3d.initViewport();
		if (this.preview)
			this.preview();
		else
			this.drawFlat();

		super.redraw();
	}

	// (the channels it keeps are in Select, which the painter has while the tools are on)
	override menu(): CascadeItem[] {
		const items = super.menu(), channels = this.channelsItem();
		// (joined to the painter's Select, whose face and caption it keeps)
		return channels && items.some(i => i.id === 'select') ? [...items, {id: 'select', face: () => '', caption: () => 'Select', children: () => [channels]}] : items;
	}

	// Select > Channels, while there are any or a selection to save as one: the selection saved as a new one, and each loaded as the selection
	// (or added to it, taken from it, or met with it), or the selection saved into it (the rest of what is done to them is the document's, in
	// the layer strip)
	private channelsItem(): CascadeItem | undefined {
		const list = Mode.channels, selection = this.selection();
		if (!list.length && !selection)
			return undefined;
		return {
			id:			'kept-channels',
			face:		() => svgFace(menuIcon.channel),
			caption:	() => `Channels: ${list.length ? list.map(c => c.name).join(', ') : 'none (the selection can be saved as one)'}`,
			children:	() => [
				...selection ? [opItem(svgFace(menuIcon.save), 'Save the selection as a new channel', () => { Mode.addChannel('Save Selection', 'Alpha', this.savedSelection(selection)); })] : [],
				...list.map((c): CascadeItem => ({
					face:		() => channelFace(c),
					caption:	() => `${c.name}${c.spot ? ' (a spot colour)' : ''}: click to load it as the selection`,
					select:		() => (this.loadChannel(c, 'replace', 'Load Selection'), true),
					children:	() => this.selectionItems(c),
				})),
			],
		};
	}
	// a channel loaded as the selection (or added to it, taken from it, or met with it), or the selection saved into it
	private selectionItems(c: KeptChannel): CascadeItem[] {
		const selection = this.selection();
		const item = (face: string, caption: string, select: () => void): CascadeItem => ({face: () => svgFace(face), caption: () => caption, select: () => (select(), true)});
		return [
			item(paintIcons.selectNew, 'Load as the selection', () => this.loadChannel(c, 'replace', 'Load Selection')),
			item(paintIcons.selectAdd, 'Add to the selection', () => this.loadChannel(c, 'add', 'Add Channel to Selection')),
			item(paintIcons.selectSub, 'Take from the selection', () => this.loadChannel(c, 'subtract', 'Subtract Channel from Selection')),
			item(paintIcons.selectInt, 'Intersect with the selection', () => this.loadChannel(c, 'intersect', 'Intersect Channel with Selection')),
			...selection ? [item(menuIcon.save, 'Save the selection into it, in place of what it has', () => Mode.editChannel('Save Selection', c.id, 'pixels', this.savedSelection(selection)))] : [],
		];
	}
	private loadChannel(c: KeptChannel, how: SelectMode, label: string) {
		const {width} = c.pixels;
		this.select(Selection.combine(this.selection(), Selection.fromFunc2(imageRect(c.pixels), (x, y) => c.pixels.data[y * width + x] * 255), how), label);
	}
	private savedSelection(s: Selection) {
		const {width, height} = this.image;
		return pixelsFrom(Float32Array, width, height, (x, y) => s.at(x, y) / 255);
	}

	override tooltip(clientX: number, clientY: number) {
		const point = canvas3d.toCanvas(clientX, clientY);
		const x = Math.floor((point.x - this.pan.offset.x) / this.pan.scale);
		const y = Math.floor((point.y - this.pan.offset.y) / this.pan.scale);
		const colour = this.pick(x, y);
		return colour && `Pixel ${x}, ${y} — ${this.values.text(colour)}`;
	}
}


//-----------------------------------------------------------------------------
// the current mode
//-----------------------------------------------------------------------------

export let mode: Mode	= new EmptyMode;
const painter: Painter	= new Painter(Mode.canvas, mode, Mode.history, Mode.menu);



//-----------------------------------------------------------------------------
// the guides' pointer layers
//-----------------------------------------------------------------------------

// The strips and the marks on them: over an editor, under a transform (which holds the picture).
let stripsCovered = false;
const guideStrips = Mode.input.add({
	press:		e => {
		if (!stripsCovered && Mode.guides.shown) {
			const view = Mode.guideView(), c = view.pointOf(e);
			if (Guides.stripAt(view, c))
				return e.button === 2 ? true : e.button === 0 ? Mode.guides.pressStrip(view, Mode.drawGuides, c) : undefined;	// (a right press is for the menu)
		}
	},
	hover:		e => {
		if (!stripsCovered && Mode.guides.shown) {
			const view = Mode.guideView();
			return Mode.guides.hoverStrip(view, view.pointOf(e));
		}
	},
	menu:		e => {
		const view = Mode.guideView(), c = view.pointOf(e), strip = !stripsCovered && Guides.stripAt(view, c);
		if (strip)
			Mode.openMenu(e.clientX, e.clientY, Mode.guides.items(view, Mode.drawGuides, strip, c));
		return !!strip;
	},
	covered:	by => stripsCovered = by !== undefined,
	draw:		() => Mode.drawGuides(),
}, Place.guides);

// The guides on the picture, taken hold of with the hand tool or with Cmd (Ctrl) held. At the painter's place, added after it so over
// it; under an editor, which has the presses it wants first; not while a transform holds the picture.
let pictureCovered = false;
const takesGuide = (e: MouseEvent) => Mode.guides.shown && !pictureCovered && (painter.idle || command(e));
const guidesOnPicture = Mode.input.add({
	press:		e => {
		if (e.button === 0 && takesGuide(e)) {
			const view = Mode.guideView();
			return Mode.guides.pressGuide(view, Mode.drawGuides, view.pointOf(e));
		}
	},
	hover:		e => {
		if (takesGuide(e)) {
			const view = Mode.guideView();
			return Mode.guides.hoverGuide(view, view.pointOf(e));
		}
	},
	covered:	by => pictureCovered = by !== undefined && by >= Place.transform,
}, Place.tools);

guideStrips.enabled = guidesOnPicture.enabled = false;	// (until there is a picture)
