// The bitmap editor's tools, with their options for the menu the right button brings up (cascade.ts), and the selection.
// The pixels themselves are changed by the Operations here; this turns pointer and key events into those changes.
// Transforms are not tools (transform.ts): the tools give way to one while it is under way.

import { float2 } from '@isopodlabs/maths/vector';
import { createElement } from '@isopodlabs/vscode_utils/webview/shared.js';

import { Mode, postMessage, viewItem, type Dropped, type Values, type CloneSource } from './modes.js';
import { working } from '../common/work.js';
import { RGBA, loadRGBA, RGBfromHex, RGBtoHex, clamp, clamp01, saveRGBA, mixRGBA, divAlpha, mulAlpha } from '../common/colour.js';
import { Offscreen, rectAbsolute } from '../common/opengl.js';
import type { DepthPixels } from './view3d.js';
import { Pixels, imageSize, imageRect, unionRect, readRect, writeRect, PixelStorage, cropPixels, sampleMax, dupPixels } from '../common/pixels.js';
import { canvas3d, shader, shadeWith, Shape, shade, blurPasses, drawPasses, textureLimit, roundOut, thumbnail, kernelFilter, boxKernel, embossKernel, edgeKernel, type Kernel, type ShadePass, bitmapToImage, createTextureFromImage } from './raster.js';
import { flattenWith } from './vectorise.js';
import { Selection } from './bitmapSelection.js';
import { imageChanged, segment, selectSubject, removeObject, stylise, styleFrom, styles, type Style, depthTakenOut } from './neural.js';
import { History, type HistoryEntry } from '../common/history.js';
import { Input, Place, InputLayer, typing, type Drag, type CoordinateInterface } from '../common/navigate.js';
import { type Value, Cascade, CascadeItem, bind,
	svgFace, swatchFace, valueFace, imgFace,
	valueItem, ValueOptions, sliderItem, choiceItem, toggleItem,
	multiplicativeStep, colourItems,
} from '../common/cascade.js';

const CURSOR_SIZE = 24;

//-----------------------------------------------------------------------------
// interfaces
//-----------------------------------------------------------------------------

type SelectMode		= 'replace' | 'add' | 'subtract' | 'intersect';

// what an operation changes: an image, as much of it as a selection lets through (all of it, without one)
class Region extends Shape {
	constructor(public image: Pixels, sel?: Selection) {
		super(sel ?? imageRect(image), sel?.mask);
	}
	full() { return imageRect(this.image); }
	eq(r: Region) {
		return this.image === r.image && this.mask === r.mask && this.min.eq(r.min) && this.max.eq(r.max);
	}
}

// what the editor needs of the viewer it is part of
export interface PaintHost extends CoordinateInterface {
	target():									Pixels | undefined;			// what the tools draw on: the current layer's pixels (which cover the canvas), or the picture if there is none
	pick(x: number, y: number):					RGBA | undefined;			// the pixel seen at a point of the picture (of the current layer, if it is on it), in its units (see ink)
	changed(image: Pixels, rect?: float2.extent): void;						// pixels of an image (all of them, without a rect) have changed
	redraw():									void;
	shownBy(image: Pixels):						Offscreen | undefined;

	readonly values:							Values;						// how the target's values are seen, and colour made into them and back

	cloneSource?(at: float2, all: boolean):		CloneSource | undefined;	// what the clone stamp copies from, chosen now (what the tools draw on, or all the picture shows) and read as each stroke begins
	crossTo?(x: number, y: number, last: float2): float2 | undefined;		// the pointer is over another surface, which is the target now: where `last` is on it
	adjoining?(p: float2, q: float2, size: number): {image: Pixels<4>, p: float2, q: float2, size: number}[];	// a stroke from p to q on the target, as it falls on the other surfaces it reaches
	put?(items: Dropped[], label?: string): void | Promise<void>;			// images put on the picture (pasted), for it to do with as it will

	nearness?():								DepthPixels | undefined;	// how near each pixel of what the tools draw on looks (its own depth, over its pixels), if it has one
	depths?():									{name: string, pixels: DepthPixels}[];	// the depths there are for what the tools draw on, over its pixels (0 the farthest, 1 the nearest): its own, and the channels the picture keeps
	
	snap?(p: float2): float2;												// a point of the picture moved onto the guides near it
	tooltip(clientX: number, clientY: number):	string | undefined;			// what is under the pointer, for a tool that shows it
}

interface Settings {
	brushSize:	number;
	hardness:	number;						// 0..1
	opacity:	number;						// 0..1
	tolerance:	number;
	contiguous:	boolean;
	aligned:	boolean;					// the clone stamp and the healing brush keep their offset from one stroke to the next
	sample:		string;						// what they copy: the layer Alt-clicked on (oneLayer), or all the picture shows (allLayers)
	shapeFill:	string;
	selectMode:	SelectMode;					// how a selection made joins the one there is: as the modifier keys held say, or else the menu
}
type Setting = keyof Settings;

// What a tool's press is given: what it draws on, the settings as they were when it was pressed, and the painter's ways of following the
// drag and of making an edit
interface PressInterface extends Settings {
	host:		PaintHost;
	region:		Region;						// what is drawn on: the target, as much of it as the selection lets through
//	event:		PointerEvent;				// the press
	start:		float2;						// where it was, on the picture
	shift: boolean, alt: boolean;
	fg:			RGBA;						// the colours as the target holds them (see PaintHost.ink)
	bg:			RGBA;
	max:		number;						// what full is in the target: 255, or 1 for floats

	// every point the pointer passes through, and its letting go
	track:		(move: (p: float2, shift: boolean, alt: boolean) => void, up: () => void) => void;
	// a drag drawn once a frame, however many moves there were, and then as it ends
	flush:		(op: Operation) => void;							// what has changed of an operation's pixels shown
	// The operation shown by the GPU as it is dragged (the shader drawing the picture, as much as its selection lets through), in place
	// of whatever was shown: false where it cannot be, and the press shows its pixels itself. It is the painter's preview, so whatever
	// ends that (another target, a menu's preview) ends it too, as does commit.
	shade:		(op: Operation, program: string, passes: ShadePass[] | Record<string, any>) => boolean;
	commit:		(ops: Operation | Iterable<Operation>, label: string) => void;	// the operations' changes shown (any not flushed) and made an edit, if they changed anything
	select:		(shape: Selection | undefined) => void;			// a shape joined to the selection; nothing deselects, for a new selection
	overlay:	(draw: ((o: OverlayInterface) => void) | undefined) => void;	// what the press draws over the picture until it is let go
	redraw:		() => void;										// what the tools draw over the picture drawn again
	setColour:	(which: 'fg' | 'bg', pixel: RGBA) => void;	// a colour is a pixel's (in the target's units)
};

interface OverlayInterface {
	ctx:		CanvasRenderingContext2D;
	pixelSize:	number;
	pixelRatio:	number;
	brushSize:	number;
	aligned:	boolean;
	screen:		(p: float2) => float2;
	outline: 	(path: () => void, dash?: string) => void;
}

export interface ToolInfo {
	icon:		string;		// SVG path data
	label?:		string;		// its name, which is also what an edit made with it is called
	hint?:		string;		// more for the menu's caption: how to use it
	hotspot?:	[number, number];
	tooltip?:	(clientX: number, clientY: number) => string;
//	tip?:		boolean;	// the pointer's tooltip (the pixel it is over) is shown while it is the tool
	key:		string;		// the menu's caption adds it to the label
	settings?:	Setting[];	// its settings, in its strip
	press?:		(p: PressInterface) => void;
	overlay?:	(o: OverlayInterface, pos: float2 | undefined) => void;	// what it draws over the picture, and where the pointer is on it (if it is)
	keyDown?:	(key: string) => boolean;	// a key it takes before the operations' keys (the overlay is drawn again)
	snaps?:		boolean;					// where it is pressed and dragged to goes to guides near it (it draws a selection or a shape)
	cancel?:	() => void;					// what it has under way given up: another tool is chosen, a transform begins, the selection or image changes
	forget?:	() => void;					// a new image: what it keeps from one use to the next (chosen or not) is forgotten
}

// An operation, by its name: the id of its menu item, and what Painter.run is given (with anything after a colon given as `arg`). The menu
// item holds its settings and runs it at them; run is given them, as the host has no way to set them, so it must say what they are, and
// run refuses (false) when it does not. One without an item (or whose item is not there now) is only run.
/** Where a tool's operations go in the painter's menu (or 'unplaced': only run) */
export type OperationGroup = 'select' | 'filters' | 'colours' | 'unplaced';

export interface ToolOperation<P = any> {
	id:			string;
	menu?:		() => CascadeItem | undefined;
	run:		(params: P | undefined, arg?: string) => boolean | Promise<boolean>;
	keys?:		string[];		// the keys that run it (with no parameters), as keyName has them; its item's caption shows the first
	forget?:	() => void;		// anything it keeps of the picture forgotten, as the picture may have changed (another target, the menu up again)
}

interface Shown {program: string, passes: ShadePass[] | Record<string, any>, other?: Pixels}

export interface PainterInterface {
	selection:	Selection | undefined;
	size:		float2;
	host:		PaintHost;
	effects:	SlowEffects;
	region(): Region | undefined;
	preview(r: Region, shown: Shown, fallback: () => Pixels | undefined | Promise<Pixels | undefined>, strength?: number): void;
	applyPixels(label: string, r: Region, full: Pixels, strength?: number): void;
	toRGBA(image: Pixels): Pixels<4>;
	fromRGBA(bytes: Pixels<4>): Pixels;
	endPreview(): void;
	setPreviewSelection(s: Selection | undefined | Promise<Selection | undefined>): void;
	select(s: Selection | undefined, label: string): void;
}

//-----------------------------------------------------------------------------
// press
//-----------------------------------------------------------------------------
function brushOverlay(o: OverlayInterface, pos: float2 | undefined) {
	if (!pos)
		return;
	const r			= Math.max(o.brushSize / o.pixelSize / 2, 2 * o.pixelRatio);
	const centre	= o.screen(pos);
	o.outline(() => o.ctx.arc(centre.x, centre.y, r, 0, Math.PI * 2));
}

// where the clone stamp copies from: what is under the pointer once an aligned stroke has set how far away that is
function stampOverlay(o: OverlayInterface, pos: float2 | undefined) {
	brushOverlay(o, pos);
	const stamp = stampSource;
	if (pos && stamp) {
		const at = o.aligned && stamp.offset ? pos.add(stamp.offset).add(stamp.shown).sub(stamp.at) : stamp.shown;
		const c = o.screen(at), r = 6 * o.pixelRatio;
		o.outline(() => {
			o.ctx.moveTo(c.x - r, c.y);
			o.ctx.lineTo(c.x + r, c.y);
			o.ctx.moveTo(c.x, c.y - r);
			o.ctx.lineTo(c.x, c.y + r);
		});
	}
}

// lines through points, drawn as a selection's edge is (and back to the first, closed)
function outlinePoints(o: OverlayInterface, points: float2[], closed: boolean) {
	o.outline(() => {
		points.forEach((q, i) => {
			const p = o.screen(q);
			i ? o.ctx.lineTo(p.x, p.y) : o.ctx.moveTo(p.x, p.y);
		});
		if (closed)
			o.ctx.closePath();
	});
}
function trackFrames(press: PressInterface, render: (p: float2, shift: boolean, alt: boolean) => void, done: () => void) {
	let frame: number | undefined;
	press.track((p, shift, alt) => {
		frame ??= requestAnimationFrame(() => {
			frame = undefined;
			render(p, shift, alt);
		});
	}, () => {
		if (frame !== undefined)
			cancelAnimationFrame(frame);
		done();
	});
}

// A stroke of `segment`s from point to point. It may go on to other surfaces of the picture (a cube's faces), each with an operation of its
// own: the selection is of the first.
function stroke(press: PressInterface, label: string, opNew: (region: Region) => Operation, segment: (o: Operation, a: float2, b: float2) => void) {
	const {region, start, host} = press;
	const ops	= new Map<Pixels, Operation>();
	const opOn	= (on: Pixels) => {
		let o = ops.get(on);
		if (!o)
			ops.set(on, o = opNew(on === region.image ? region : new Region(on)));
		return o;
	};
	let op		= opOn(region.image), end = start;
	press.track(p => {
		// (where the pointer is, in the window's pixels: toScreen gives the canvas's)
		const client = host.crossTo && rectAbsolute(Mode.canvas.getBoundingClientRect(), host.toScreen(p));
		const carried = client && host.crossTo?.(client.x, client.y, end);
		if (carried) {
			end = carried;
			op	= opOn(host.target()!);
			p	= host.toImage(client!.x, client!.y);
		}
		segment(op, end, p);
		for (const s of host.adjoining?.(end, p, press.brushSize) ?? [])
			segment(opOn(s.image), s.p, s.q);
		end = p;
		for (const o of ops.values())
			press.flush(o);
	}, () => press.commit(ops.values(), label));
}

function lineEnds(p0: float2, p1: float2, shift: boolean, alt: boolean) {
	if (shift) {
		// to the nearest multiple of 45 degrees
		const d = p1.sub(p0);
		const a = Math.round(d.atan2() / (Math.PI / 4)) * Math.PI / 4;
		p1 = p0.add(float2.cossin(a).scale(d.len()));
	}
	if (alt)
		p0 = p0.scale(2).sub(p1);
	return [p0, p1];
}

// Whether a pixel (by index) is like the one at x, y, to within `tolerance` in each channel (in the image's units): any two clear
// pixels are alike
function alike(image: Pixels, x: number, y: number, tolerance: number) {
	const {data, width} = image;
	if (image.channels === 1) {
		const v = data[y * width + x];
		return (i: number) => Math.abs(data[i] - v) <= tolerance;
	}
	const target = loadRGBA(data, (y * width + x) * 4);
	return (i: number) => {
		const o = i * 4;
		if (data[o + 3] === 0 && target.a === 0)
			return true;
		return Math.abs(data[o] - target.r) <= tolerance
			&& Math.abs(data[o + 1] - target.g) <= tolerance
			&& Math.abs(data[o + 2] - target.b) <= tolerance
			&& Math.abs(data[o + 3] - target.a) <= tolerance;
	};
}

// a colour in an image's units as a shader has it (0..1 full)
const inkFloats = (c: RGBA, max: number) => [c.r / max, c.g / max, c.b / max, c.a / max];

function shapeEnds(p0: float2, p1: float2, shift: boolean, alt: boolean) {
	if (shift) {
		const d = p1.sub(p0);
		const t = Math.max(Math.abs(d.x), Math.abs(d.y));
		p1 = p0.add(float2(d.x < 0 ? -t : t, d.y < 0 ? -t : t));
	}
	if (alt)
		p0 = p0.scale(2).sub(p1);
	return [p0, p1];
}

type Coverage		= (x: number, y: number) => number;
type MakeCoverage	= (cx: number, cy: number, rx: number, ry: number) => Coverage;

// a rectangle or an ellipse dragged out (a square or a circle with Shift, from its centre with Alt): filled, outlined or both, as the settings say
function shape(press: PressInterface, label: string, makeCover: MakeCoverage) {
	const shapeFill = press.shapeFill;
	const fill		= shapeFill === 'stroke' ? null : shapeFill === 'fill' ? press.fg : press.bg;
	const stroke	= shapeFill === 'fill' ? null : press.fg;
	const w			= stroke ? Math.max(1, press.brushSize) : 0;

	let coverOuter: (x: number, y: number) => number;
	let coverInner: (x: number, y: number) => number;

	const op	= new OperationComputed(press.region, (x, y) => {
		const outer = coverOuter(x, y);
		const inner = coverInner(x, y);
		const fa	= fill		? outer * fill.a / press.max : 0;
		const sa	= stroke	? clamp01(outer - inner) * stroke.a / press.max : 0;
		const a		= sa + fa * (1 - sa);
		if (a > 0) {
			const f = fill ?? stroke!, s = stroke ?? fill!;
			const k = fa * (1 - sa);
			return RGBA(
				(s.r * sa + f.r * k) / a,
				(s.g * sa + f.g * k) / a,
				(s.b * sa + f.b * k) / a,
				a * press.max,
			);
		}
	}, press.opacity);

	trackFrames(press, 
		(end, shift, alt) => {
			op.reset();
			const [p0, p1] = shapeEnds(press.start, end, shift, alt);
			const area	= roundOut(new float2.extent(p0.min(p1), p0.max(p1)));

			const {x: cx, y: cy} = area.centre();
			const {x: rx, y: ry} = area.size().scale(0.5);
			coverOuter = makeCover(cx, cy, rx, ry);
			coverInner = makeCover(cx, cy, rx - w, ry - w);

			const bb = op.bounds().intersect(area);
			for (let y = bb.min.y; y < bb.max.y; y++) {
				for (let x = bb.min.x; x < bb.max.x; x++)
					op.put(x, y, 1);
			}
			press.flush(op);
		},
		() => press.commit(op, label)
	);
}

// a rectangle or an ellipse of selection dragged out. A modifier held when the drag began chose the mode; it makes a square or centres
// only once let go and pressed again.
function marquee(press: PressInterface, round: boolean) {
	const full = press.region.full();
	let box: float2.extent;
	let	shiftFree	= false, altFree = false;

	press.track((end, shift, alt) => {
		shiftFree	||= !shift;
		altFree		||= !alt;
		const [p0, p1] = shapeEnds(press.start, end, shift && shiftFree, alt && altFree);
		box = roundOut(float2.extent.from([p0, p1]).intersect(full));

		press.overlay(box?.empty() ? undefined : round ? o => {
			const a = o.screen(box!.min), b = o.screen(box!.max);
			o.outline(() => o.ctx.ellipse((a.x + b.x) / 2, (a.y + b.y) / 2, Math.abs(b.x - a.x) / 2, Math.abs(b.y - a.y) / 2, 0, 0, Math.PI * 2));
		} : o => outlinePoints(o, box!.corners(), true));
	}, () => {
		if (box.empty()) {
			press.select(undefined);
		} else if (round) {
			const {x: rx, y: ry} = box.size().scale(0.5);
			const cover = ellipseCover(box.min.x + rx, box.min.y + ry, rx, ry);
			press.select(Selection.fromFunc2(box, (x, y) => cover(x, y) * 255));
		} else {
			press.select(new Selection(box));
		}
	});
}

// a tool whose dabs change the pixels they pass over, each from what the last left (smudge, liquify)
function dabs(press: PressInterface, label: string, make: (op: OperationDirect) => (a: float2, b: float2) => void) {
	const op	= new OperationDirect(press.region);
	const dab	= make(op);
	let end		= press.start;
	press.track(p => {
		dab(end, p);
		end = p;
		press.flush(op);
	}, () => press.commit(op, label));
}

// where the clone stamp and the healing brush copy from (the same for both), as it was Alt-clicked: kept until a new image (one painter to a
// page, so here)
let stampSource: (CloneSource & {shown: float2}) | undefined;

// The clone stamp's and the healing brush's press: Alt-clicked it is where they copy from, else a stroke of what `make` gives. Aligned, a
// stroke copies from as far away as the first did; otherwise each starts again from the source.
async function sourced(press: PressInterface, label: string, make: (stamp: CloneSource & {shown: float2}, offset: float2) => Operation | Promise<Operation | undefined> | undefined) {
	const {start} = press;
	if (press.alt) {
		// where it copies from: this point, of the layer (or all the picture) seen now
		const source = press.host.cloneSource?.(start, press.sample === 'allLayers');
		stampSource = source && {...source, shown: start};
		press.redraw();
		return;
	}
	const stamp = stampSource;
	if (!stamp)
		return;

	// by whole pixels, so what is copied is not resampled
	const offset	= (press.aligned ? stamp.offset : undefined) ?? float2(Math.round(stamp.at.x - start.x), Math.round(stamp.at.y - start.y));
	stamp.offset	= press.aligned ? offset : undefined;
	const op		= await make(stamp, offset);
	if (!op)
		return;

	let end = start;
	press.track((p: float2) => {
		brushSegment(op, end, p, press.brushSize, press.hardness);
		end = p;
		press.flush(op);
	}, () => {
		press.commit(op, label);
		press.redraw();
	});
}

//-----------------------------------------------------------------------------
// ToolInfo
//-----------------------------------------------------------------------------

function tooltooltip(clientX: number, clientY: number) {
	return 'no tooltip';
}

const hand: ToolInfo = {
	icon:		'<path d="M8 1.5v13M1.5 8h13M8 1.5L6 3.5M8 1.5l2 2M8 14.5l-2-2M8 14.5l2-2M1.5 8l2-2M1.5 8l2 2M14.5 8l-2-2M14.5 8l-2 2"/>',
	label:		'Hand',
	hint:		'hold Space to use it while another tool is chosen',
	key:		'h',//	'hand'],
};

const eyedropper: ToolInfo = {
	icon:		'<path d="M13 3a1.5 1.5 0 0 0-2.1 0L9 4.9 7.9 3.8 7 4.7l.9.9-5 5v2.9h2.9l5-5 .9.9.9-.9-1.1-1.1L13 5.1A1.5 1.5 0 0 0 13 3z"/>',
	label:		'Eyedropper',
	hotspot:	[3, 21],//'eyedropper':
	key:		'i',//	'eyedropper'],
	press:		p => {
		// the colour the tooltip shows: the current layer's, where the pointer is on it
		p.track((at: float2, _shift: boolean, alt: boolean) => {
			const c = p.host.pick(Math.floor(at.x), Math.floor(at.y));
			if (c)
				p.setColour(alt ? 'bg' : 'fg', c);
		}, () => {});
	},
};

// the tools that share a place in the menu (which shows the one last used), by their ids
const toolGroups: Record<string, Record<string, ToolInfo>> = {
Select: {
	marquee:			{
		icon:		'<rect x="2.5" y="3.5" width="11" height="9" stroke-dasharray="2 1.5"/>',
		label:		'Rectangular Marquee',
		snaps:		true,
		key:		'm',//	'marquee', 'ellipse-marquee'],
		settings:	['selectMode'],
		press:		p => marquee(p, false),
	},
	'ellipse-marquee': {
		icon:		'<ellipse cx="8" cy="8" rx="5.5" ry="4.5" stroke-dasharray="2 1.5"/>',
		label:		'Elliptical Marquee',
		snaps:		true,
		key:		'm',//	'marquee', 'ellipse-marquee'],
		settings:	['selectMode'],
		press:		p => marquee(p, true),
	},
	lasso:				{
		icon:		'<path d="M4 6.5C4 3.5 11 3 12.5 6S9 11 6.5 10.5 5 13.5 3.5 13.5" stroke-dasharray="2 1.5"/>',
		label:		'Lasso',
		key:		'l',
		settings:	['selectMode'],
		press:		p => {
			const points	= [p.start];
			const pixel		= p.host.pixelSize();
			p.overlay(o => outlinePoints(o, points, true));
			p.track(q => {
				if (q.sub(points[points.length - 1]).len() >= 2 * pixel) {
					points.push(q);
					p.redraw();
				}
			}, () => {
				p.select(points.length >= 3 ? Selection.fromPolygons([points], imageSize(p.region.image)) : undefined);
			});
		},
	},
// The polygonal lasso: a click at each corner, and one on the first (or on the last, again) closes it and selects what it encloses. Its
// corners are kept from click to click (one painter to a page, so here), and the selection joins the one there is as the first click said.
// Enter closes it, Escape gives it up, and Backspace or Delete takes the last corner back.
	'polygon-lasso':	(() => {
		let under: {points: float2[], host: PaintHost, select: (shape: Selection | undefined) => void} | undefined;

		const finish = () => {
			const {points, host, select} = under!, image = host.target();
			under = undefined;
			if (image)
				select(points.length >= 3 ? Selection.fromPolygons([points], imageSize(image)) : undefined);
		};

		return {
			icon:		'<path d="M2.5 11.5l2-7 5 2 3-3.5 1 8z" stroke-dasharray="2 1.5"/>',
			label:		'Polygonal Lasso',
			snaps:		true,
			hint:		'click the corners, click the first to close, Backspace takes one back',
			key:		'l',
			settings:	['selectMode'],
			press:		p => {
				const at = p.start;
				if (!under) {
					under = {points: [at], host: p.host, select: p.select};
				} else {
					const pts	= under.points, pixel = p.host.pixelSize();
					const near	= (q: float2) => q.sub(at).len() < 6 * pixel;
					if (near(pts[pts.length - 1]) || (pts.length >= 3 && near(pts[0])))
						finish();
					else
						pts.push(at);
				}
				p.redraw();
			},
			keyDown:	key => {
				if (!under)
					return false;
				if (key === 'Enter')
					finish();
				else if (key === 'Escape')
					under = undefined;
				else if (key === 'Backspace' || key === 'Delete') {
					under.points.pop();
					if (!under.points.length)
						under = undefined;
				} else
					return false;
				return true;
			},
			cancel:		() => under = undefined,
			// its sides so far, and one on to the pointer
			overlay:	(o, pos) => {
				if (!under)
					return;
				outlinePoints(o, pos ? [...under.points, pos] : under.points, false);
			},
		};
	})(),
	wand:				{
		icon:		'<path d="M2.5 13.5l7-7"/><path d="M11 1.5v3M9.5 3h3M13.5 7v2M12.5 8h2M6 2.5v2M5 3.5h2"/>',
		label:		'Magic Wand',
		key:		'w',
		settings:	['tolerance', 'contiguous', 'selectMode'],
		press:		p => {
			const {width, height} = p.region.image;
			const sx = Math.floor(p.start.x), sy = Math.floor(p.start.y);
			const contiguous = p.contiguous;

			if (sx < 0 || sy < 0 || sx >= width || sy >= height)
				return;
	
			const matches = alike(p.region.image, sx, sy, p.tolerance);
	
			const found = new Uint8ClampedArray(width * height);
			let l = width, t = height, r = 0, b = 0;

			const take = (x0: number, x1: number, y: number) => {	// x0..x1 inclusive
				found.fill(255, y * width + x0, y * width + x1 + 1);
				l = Math.min(l, x0); r = Math.max(r, x1 + 1); t = Math.min(t, y); b = Math.max(b, y + 1);
			};
	
			if (!contiguous) {
				for (let y = 0; y < height; y++)
					for (let x = 0; x < width; x++)
						if (matches(y * width + x))
							take(x, x, y);
			} else {
				const stack = [sx, sy];
				while (stack.length) {
					const y = stack.pop()!, x = stack.pop()!;
					if (found[y * width + x] || !matches(y * width + x))
						continue;

					let x0 = x, x1 = x;
					while (x0 > 0 && !found[y * width + x0 - 1] && matches(y * width + x0 - 1))
						x0--;

					while (x1 < width - 1 && !found[y * width + x1 + 1] && matches(y * width + x1 + 1))
						x1++;

					take(x0, x1, y);
					for (const ny of [y - 1, y + 1]) {
						if (ny < 0 || ny >= height)
							continue;
						let inRun = false;
						for (let nx = x0; nx <= x1; nx++) {
							const ok = !found[ny * width + nx] && matches(ny * width + nx);
							if (ok && !inRun)
								stack.push(nx, ny);
							inRun = ok;
						}
					}
				}
			}
			if (r > l) {
				const area = new float2.extent(float2(l, t), float2(r, b));
				p.select(new Selection(area, readRect(Pixels(found, width, height, 1), area)));
			}
		}
	},
	segment:			{
		icon:		'<path d="M3 3h3M10 3h3M3 13h3M10 13h3M3 3v3M13 3v3M3 10v3M13 10v3"/><path d="M6.5 7.5l3 1-1 1.5 1.5 2.5" stroke-linejoin="round"/>',
		label:		'Object Select',
		hint:		'click an object to select it (the first use fetches a neural network, and takes a moment)',
		key:		'w',
		settings:	['selectMode'],
		press:		p => segment(p.host.values.toRGBA(p.region.image), Math.floor(p.start.x), Math.floor(p.start.y)).then(found => found && p.select(found)),
	},
},
Paint: {
	brush:			{
		icon:		'<path d="M13.5 2.5l-6 6"/><path d="M7.5 8.5c-2 0-3 1-3 3 0 1-1 2-2 2.5 3 .5 6-.5 6-3.5z" fill="currentColor"/>',
		label:		'Brush',
		hotspot:	[3, 21],//'brush':
		key:		'b',//	'brush'],
		settings:	['brushSize', 'hardness', 'opacity'],
		press:		p => stroke(p, 'Brush', region => new OperationPaint(region, p.fg, p.opacity), (o, a, b) => brushSegment(o, a, b, p.brushSize, p.hardness)),
		overlay:	brushOverlay,
		tooltip:	tooltooltip,
	},
	pencil:			{
		icon:		'<path d="M11 2.5l2.5 2.5-7.5 7.5-3.5 1 1-3.5z"/><path d="M9.5 4l2.5 2.5"/>',
		hotspot:	[3, 21],//'pencil':
		key:		'n',//	'pencil'],
		settings:	['brushSize', 'opacity'],
		label:		'Pencil',
		press:		p => stroke(p, 'Pencil', region => new OperationPaint(region, p.fg, p.opacity), (o, a, b) => pencilSegment(o, a, b, p.brushSize)),
		overlay:	brushOverlay,
		tooltip:	tooltooltip,
	},
	eraser:			{
		icon:		'<path d="M9.5 2.5l4 4-6 6h-3l-2-2z"/><path d="M5 7l4 4M7.5 13.5h6.5"/>',
		hotspot:	[5, 19],//'eraser':
		key:		'e',//	'eraser'],
		settings:	['brushSize', 'hardness', 'opacity'],
		label:		'Eraser',
		press:		p => stroke(p, 'Eraser', region => new OperationErase(region, p.opacity, p.bg), (o, a, b) => brushSegment(o, a, b, p.brushSize, p.hardness)),
		overlay:	brushOverlay,
		tooltip:	tooltooltip,
	},
	stamp:			{
		icon:		'<path d="M6.5 2.5h3v4l1 2h3v3h-11v-3h3l1-2z"/><path d="M3 13.5h10"/>',
		key:		's',
		settings:	['brushSize', 'hardness', 'opacity', 'aligned', 'sample'],
		label:		'Clone Stamp',
		hint:		'Alt-click where to copy from (on any layer), then paint',
		press:		p => sourced(p, 'Clone Stamp', (stamp, offset) => {
			// (a copy of what is drawn on, so a stroke copies what was there before it and not itself)
			const image = p.region.image, from = stamp.from === image ? dupPixels(image) : stamp.from;
			return new OperationComputed(p.region, (x, y) => pixelAt(from, x + offset.x, y + offset.y));
		}),
		overlay:	stampOverlay,
		tooltip:	tooltooltip,
		forget:		() => stampSource = undefined,
	},
},
Retouch: {
	smudge:			{
		icon:		'<path d="M3 12.5c3 0 4-2 5.5-4.500S11 4 13.500 3.500c0 3-1.500 4-4 5.500S6 12.500 3 12.500z"/><path d="M2.500 14h6" stroke-dasharray="1 1.500"/>',
		key:		'r',
		settings:	['brushSize', 'hardness', 'opacity'],
		label:		'Smudge',
		hint:		'drag to smear the colours along; Opacity is how far each dab carries them on',
		press:		p => dabs(p, 'Smudge', op => smudger(op, p.start, p.brushSize, p.hardness, p.opacity)),
		overlay:	brushOverlay,
		tooltip:	tooltooltip,
	},
	heal:			{
		icon:		'<path d="M3.500 3.500l9 9M12.500 3.500l-9 9" stroke-width="0"/><rect x="5" y="2.500" width="6" height="11" rx="3" transform="rotate(45 8 8)"/><path d="M6.500 9.500h3M8 8v3"/>',
		key:		'j',
		settings:	['brushSize', 'hardness', 'aligned', 'sample'],
		label:		'Healing Brush',
		hint:		'Alt-click where to copy from, then paint: the texture is copied and the colour and light stay the picture\'s own',
		press:		p => sourced(p, 'Healing Brush', async (stamp, offset) => {
			const sigma		= Math.max(2, p.brushSize / 4), image = p.region.image;
			// (copies, so a stroke heals from what was there before it; the source's own low frequencies are taken from it)
			const target	= dupPixels(image);
			const from		= stamp.from === image ? target : stamp.from;
			const targetLow	= await lowPass(target, sigma);
			const fromLow	= from === target ? targetLow : await lowPass(from, sigma);
			return targetLow && fromLow && new OperationComputed(p.region, healWith(targetLow, from, fromLow, offset));
		}),
		overlay:	stampOverlay,
		tooltip:	tooltooltip,
		forget:		() => stampSource = undefined,
	},
	patch:			{
		icon:		'<rect x="2.500" y="2.500" width="8" height="8" stroke-dasharray="2 1.500"/><rect x="6.500" y="6.500" width="7" height="7"/>',
		key:		'j',
		label:		'Patch',
		hint:		'with a selection made, drag it onto the part to copy from: the selection is filled with that, matched to its surroundings',
		press:		async press => {		// the patch tool: the selection, dragged onto the part to copy from, filled with that, matched in tone to what is round the selection
			// (without a selection the region is all the picture, and there is nothing round it to match)
			const {start, region} = press;
			if (region.eq(new Region(region.image)) || !region.at(Math.floor(start.x), Math.floor(start.y)))
				return;

			const image 	= region.image
			const src		= dupPixels(image);
			const sigma		= Math.max(2, Math.max(region.width, region.height) / 3);
			// (the tone to match is that of what surrounds the selection, so the blur is of the picture with the selection taken out: colours are
			// weighted by alpha)
			const hollow	= dupPixels(image), n = image.channels ?? 4;
			for (let y = region.min.y; y < region.max.y; y++)
				for (let x = region.min.x; x < region.max.x; x++)
					if (region.at(x, y) > 127)
						hollow.data.fill(0, (y * image.width + x) * n, (y * image.width + x) * n + n);
			const srcLow	= await lowPass(src, sigma), holeLow = await lowPass(hollow, sigma);
			if (!srcLow || !holeLow)
				return;
			const offset	= float2(0, 0);
			const op		= new OperationComputed(press.region, healWith(holeLow, src, srcLow, offset), 1);
			press.track(p => {
				offset.x = Math.round(p.x - start.x);	// (the selection is filled with what lies where it has been dragged to)
				offset.y = Math.round(p.y - start.y);
				op.reset();
				op.fill();
				press.flush(op);
			}, () => press.commit(op, 'Patch'));
		},
		tooltip:	tooltooltip,
	},
	liquify:		{
		icon:		'<path d="M2 6c2-2 3 2 5 0s3 2 5 0M2 10c2-2 3 2 5 0s3 2 5 0"/>',
		key:		'q',
		settings:	['brushSize', 'opacity'],
		label:		'Liquify',
		hint:		'drag to push the pixels along with the pointer; Opacity is the strength',
		press:		p => dabs(p, 'Liquify', op => pusher(op, p.brushSize, p.opacity)),
		overlay:	brushOverlay,
		tooltip:	tooltooltip,
	},
},
// the bucket and gradient, and the shapes
Draw: {
	bucket:			{
		icon:		'<path d="M3 8l5-5 5 5-4.5 4.5a1.5 1.5 0 0 1-2 0z"/><path d="M13.5 10.5c0 1-1 1.5-1 2.2a1 1 0 0 0 2 0c0-.7-1-1.2-1-2.2z" fill="currentColor"/>',
		hotspot:	[12, 19],//'bucket':
		key:		'g',//	'bucket', 'gradient'],
		settings:	['tolerance', 'contiguous', 'opacity'],
		label:		'Paint Bucket',
		press:		p => {
			const op	= new OperationPaint(p.region, p.fg, p.opacity);
			const sx = Math.floor(p.start.x), sy = Math.floor(p.start.y), tolerance = p.tolerance, contiguous = p.contiguous;
			const {width, height} = op.image;
			if (sx >= 0 && sy >= 0 && sx < width && sy < height) {
				const visited	= new Uint8Array(width * height);
				const like		= alike(op.image, sx, sy, tolerance);
				const matches = (x: number, y: number) => {
					const i = y * width + x;
					return !visited[i] && !!op.shape.at(x, y) && like(i);
				};

				if (!contiguous) {
					const matched: number[] = [];
					for (let y = 0; y < height; y++)
						for (let x = 0; x < width; x++)
							if (matches(x, y))
								matched.push(x, y);
					for (let i = 0; i < matched.length; i += 2)
						op.put(matched[i], matched[i + 1], 1);

				} else {
					const stack = [sx, sy];
					while (stack.length) {
						const y = stack.pop()!, x = stack.pop()!;
						if (!matches(x, y))
							continue;

						let x1 = x;
						while (x1 > 0 && matches(x1 - 1, y))
							x1--;

						let up = false, down = false;
						for (let xi = x1; xi < width && matches(xi, y); xi++) {
							visited[y * width + xi] = 1;
							op.put(xi, y, 1);

							if (y > 0) {
								const m = matches(xi, y - 1);
								if (m && !up)
									stack.push(xi, y - 1);
								up = m;
							}
							if (y < height - 1) {
								const m = matches(xi, y + 1);
								if (m && !down)
									stack.push(xi, y + 1);
								down = m;
							}
						}
					}
				}
			}
			p.commit(op, 'Paint Bucket');
		},
	},
	// the gradient tool: from the foreground colour to the background's along the line dragged out. It covers all it can, so the GPU shows it
	// as it is dragged, and its pixels are worked out once, when it is let go; where the GPU cannot show it, they are worked out each frame.
	gradient:			{
		icon:		'<defs><linearGradient id="g"><stop offset="0" stop-color="currentColor"/><stop offset="1" stop-color="currentColor" stop-opacity="0"/></linearGradient></defs><rect x="2.5" y="2.5" width="11" height="11" fill="url(#g)"/>',
		key:		'g',//	'bucket', 'gradient'],
		settings:	['opacity'],
		label:		'Gradient',
		snaps:		true,
		press:		press => {
			const	c0 = press.fg, c1 = press.bg;
			const	p0	= press.start;
			let		d: float2, len2 = 0;
			const aim = (end: float2, shift: boolean, alt: boolean) => {
				d		= end.sub(p0);
				len2	= d.lensq();
				if (len2 === 0)
					return false;

				if (shift) {
					// to the nearest multiple of 45 degrees
					const a = Math.round(d.atan2() / (Math.PI / 4)) * Math.PI / 4;
					d = float2.cossin(a).scale(d.len());
				}
				return true;
			};
			const	op		= new OperationComputed(press.region, (x, y) => mixRGBA(c0, c1, clamp01(((x + 0.5 - p0.x) * d.x + (y + 0.5 - p0.y) * d.y) / len2)), press.opacity);
			let		long	= false, shaded = false;

			trackFrames(press, (end, shift, alt) => {
				long	= aim(end, shift, alt);
				shaded	= press.shade(op, 'gradient', {u_line: [p0.x, p0.y, d.x, d.y], u_from: inkFloats(c0, press.max), u_to: inkFloats(c1, press.max), u_opacity: press.opacity});
				if (!shaded) {
					op.reset();
					if (long)
						op.fill();
					press.flush(op);
				}
			}, () => {
				if (shaded) {
					op.reset();
					if (long)
						op.fill();
					op.take();			// (the preview's end shows its area from these pixels)
				}
				press.commit(op, 'Gradient');
			});
		}
	},
	line:				{
		icon:		'<path d="M2.5 13.5l11-11"/>',
		key:		'u',//	'line', 'rect', 'ellipse'],
		settings:	['brushSize', 'opacity'],
		label:		'Line',
		snaps:		true,
		press:		p => {
			const op	= new OperationPaint(p.region, p.fg, p.opacity);
			const render = (end: float2, shift: boolean, alt: boolean) => {
				const [p0, p1] = lineEnds(p.start, end, shift, alt);
				op.reset();
				brushSegment(op, p0, p1, p.brushSize, 1);
				p.flush(op);
			};
			trackFrames(p, render, () => {
				//render();
				p.commit(op, 'Line');
			});
		},
		overlay:	brushOverlay,
	},
	rect:				{
		icon:		'<rect x="2.5" y="3.5" width="11" height="9"/>',
		key:		'u',//	'line', 'rect', 'ellipse'],
		settings:	['shapeFill', 'brushSize', 'opacity'],
		label:		'Rectangle',
		snaps:		true,
		press:		p => shape(p, 'Rectangle', rectCover),
	},
	ellipse:			{
		icon:		'<ellipse cx="8" cy="8" rx="5.5" ry="4.5"/>',
		key:		'u',//	'line', 'rect', 'ellipse'],
		settings:	['shapeFill', 'brushSize', 'opacity'],
		label:		'Ellipse',
		snaps:		true,
		press:		p => shape(p, 'Ellipse', ellipseCover),
	},
}
};

// every tool, in the order a key goes round those it chooses
const allTools: ToolInfo[] = [hand, eyedropper, ...Object.values(toolGroups).flatMap(group => Object.values(group))];

// icons of things in the menu that are not tools
export const menuIcons = {
	selectAll:	'<rect x="2.5" y="2.5" width="11" height="11" stroke-dasharray="2 1.5"/><path d="M5.5 8l2 2 3-4"/>',
	selectSubject: '<rect x="2.5" y="2.5" width="11" height="11" stroke-dasharray="2 1.5"/><circle cx="8" cy="6.2" r="1.7"/><path d="M4.8 12.2c.4-2.2 1.6-3.2 3.2-3.2s2.8 1 3.2 3.2"/>',
	deselect:	'<rect x="2.5" y="2.5" width="11" height="11" stroke-dasharray="2 1.5"/><path d="M5.5 5.5l5 5M10.5 5.5l-5 5"/>',
	invertSelection: '<rect x="2.5" y="2.5" width="11" height="11" stroke-dasharray="2 1.5"/><path d="M2.5 2.5h11v11z" fill="currentColor"/>',
	selectNew:	'<rect x="3.5" y="3.5" width="9" height="9"/>',
	selectAdd:	'<rect x="2.5" y="2.5" width="7" height="7"/><rect x="6.5" y="6.5" width="7" height="7"/>',
	selectSub:	'<path d="M2.5 2.5h7v4h4v7h-7v-4h-4z"/>',
	selectInt:	'<rect x="2.5" y="2.5" width="7" height="7"/><rect x="6.5" y="6.5" width="7" height="7"/><rect x="6.5" y="6.5" width="3" height="3" fill="currentColor"/>',
	
	filters:	'<path d="M2.5 3.5h11L9.5 8.5v4l-3 1.5v-5.5z"/>',
	style:		'<path d="M3 13c0-3 2-3 2-5s-1-3 1-5c2 2 5 0 7 2-1 3-3 2-3 5-2 3-5 4-7 3z"/><circle cx="6" cy="7" r="0.8"/><circle cx="10" cy="9" r="0.8"/>',
	styleAdd:	'<path d="M3 13c0-3 2-3 2-5s-1-3 1-5c2 2 5 0 7 2"/><path d="M11 9.5v5M8.5 12h5"/>',
	copy:		'<rect x="2.5" y="2.5" width="8" height="8" rx="1"/><rect x="5.5" y="5.5" width="8" height="8" rx="1"/>',
	cut:		'<circle cx="4.5" cy="12" r="2"/><circle cx="11.5" cy="12" r="2"/><path d="M5.8 10.5L11 2.5M10.2 10.5L5 2.5"/>',
	paste:		'<rect x="3.5" y="3" width="9" height="11" rx="1"/><path d="M6 3V2h4v1"/><path d="M6 7.5h4M6 10h4"/>',
	modifySelection: '<rect x="5.5" y="5.5" width="5" height="5" stroke-dasharray="2 1.5"/><path d="M1.5 4.5v-3h3M11.5 1.5h3v3M14.5 11.5v3h-3M4.5 14.5h-3v-3"/>',
	clipboard:	'<rect x="3.5" y="3" width="9" height="11" rx="1"/><path d="M6 3V2h4v1"/><path d="M5.5 8.5l2 2 3-4"/>',
	depth:		'<path d="M2.5 13.5h11M3.5 13.5V9.5M6.5 13.5V6.5M9.5 13.5V4M12.5 13.5V2.5"/>',
	stereo:		'<circle cx="4.5" cy="8.5" r="3"/><circle cx="11.5" cy="8.5" r="3"/><path d="M7.5 8.5h1"/>',
	anaglyph:	'<circle cx="5.5" cy="8" r="3.5" stroke="#e33"/><circle cx="10.5" cy="8" r="3.5" stroke="#2cc"/>',
	side:		'<path d="M1.5 4.5h6v7h-6z M8.5 4.5h6v7h-6z"/>',
	cross:		'<path d="M1.5 4.5h6v7h-6z M8.5 4.5h6v7h-6z"/><path d="M3.5 6.5l9 3M12.5 6.5l-9 3"/>',
	patternAdd:	'<path d="M1.5 1.5h4v4h-4zM5.5 5.5h4v4h-4zM1.5 9.5h4v4h-4z"/><path d="M12 9v5.5M9.25 11.75h5.5"/>',
	magic:		'<path d="M1.5 8.5c2-3.5 4.5-5 6.5-5s4.5 1.5 6.5 5c-2 3.5-4.5 5-6.5 5s-4.5-1.5-6.5-5z"/><circle cx="8" cy="8.5" r="2"/><path d="M2 2h.5M6 1.5h.5M10 1.5h.5M14 2h.5" stroke-linecap="round"/>',
	removeObject: '<circle cx="8" cy="8" r="4.5" stroke-dasharray="2 1.5"/><path d="M6.2 6.2l3.6 3.6M9.8 6.2l-3.6 3.6"/>',
	swap:		'<path d="M3 6h9l-2.5-2.5M13 10H4l2.5 2.5"/>',
	picker:		'<path d="M10.5 2.5l3 3-7 7H3.5v-3z"/><path d="M9 4l3 3"/>',
	contiguous:	'<path d="M2.5 8h3l2-3 2 6 2-3h2"/>',
	filled:		'<rect x="2.5" y="3.5" width="11" height="9" fill="currentColor"/>',
	outline:	'<rect x="2.5" y="3.5" width="11" height="9"/>',
	both:		'<rect x="2.5" y="3.5" width="11" height="9" fill="currentColor" fill-opacity="0.4" stroke-width="2"/>',
	aligned:	'<path d="M2.5 5.5h4M2.5 10.5h4M9.5 5.5h4M9.5 10.5h4"/><path d="M6.5 8h3M8.5 7l1 1-1 1"/>',
	oneLayer:	'<rect x="2.5" y="5.5" width="11" height="5"/>',
	allLayers:	'<path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" stroke-width="2"/>',
};

const crosshair		= '<path d="M8 1.5v4.5M8 10v4.5M1.5 8h4.5M10 8h4.5"/>';

function cursorFor(info: ToolInfo) {
	if (!info.press)
		return 'grab';		// (the hand, which pans)
	const hot	= info.hotspot;
	const glyph = hot ? info.icon : crosshair;
	const style = 'fill="none" stroke-linejoin="round" stroke-linecap="round"';
	// the glyph twice, thick and light then thin and dark; filled parts of the icon keep their fill
	const svg	= `<svg xmlns="http://www.w3.org/2000/svg" width="${CURSOR_SIZE}" height="${CURSOR_SIZE}" viewBox="0 0 16 16">`
		+ `<g ${style} stroke="#fff" stroke-width="3.2" color="#fff">${glyph}</g>`
		+ `<g ${style} stroke="#000" stroke-width="1.2" color="#000">${glyph}</g></svg>`;
	const [x, y] = hot ?? [CURSOR_SIZE / 2, CURSOR_SIZE / 2];
	return `url("data:image/svg+xml,${encodeURIComponent(svg)}") ${x} ${y}, crosshair`;
}

interface CustomStyle {name: string, image: Pixels<4>, face: string, scale: number};

// whether a picture back from the clipboard is one copied here: the same, but for the colour a PNG loses where a pixel is nearly transparent
function samePicture(kept: Pixels<4>, back: Pixels<4>) {
	if (kept.width !== back.width || kept.height !== back.height)
		return false;
	const a = kept.data, b = back.data;
	for (let i = 0; i < a.length; i += 4) {
		const alpha = a[i + 3];
		if (Math.abs(alpha - b[i + 3]) > 1)
			return false;
		const slack = alpha ? Math.ceil(255 / alpha) + 1 : 255;
		if (Math.abs(a[i] - b[i]) > slack || Math.abs(a[i + 1] - b[i + 1]) > slack || Math.abs(a[i + 2] - b[i + 2]) > slack)
			return false;
	}
	return true;
}


// a picture's low frequencies: a gaussian blur of it on the GPU (its edges carried on outwards); nothing where there is no GPU
async function lowPass(image: Pixels, sigma: number) {
	const {passes, reach} = blurPasses(image.channels === 1, sigma, 'clamp', 0);
	return shade(canvas3d, await shader('blur'), image, imageRect(image), passes, reach);
}

// a key as an operation's `keys` have it: its modifiers (alt, shift and mod, which is Cmd or Ctrl), then the key, in lower case ('shift+mod+i')
function keyName(e: KeyboardEvent) {
	return `${e.altKey ? 'alt+' : ''}${e.shiftKey ? 'shift+' : ''}${e.metaKey || e.ctrlKey ? 'mod+' : ''}${e.key.toLowerCase()}`;
}
// a key as a caption shows it: ⇧⌘I
function keyShown(name: string) {
	const signs: Record<string, string> = {alt: '⌥', shift: '⇧', mod: '⌘', backspace: '⌫', delete: '⌦', escape: 'Esc'};
	return name.split('+').map(k => signs[k] ?? k.toUpperCase()).join('');
}

async function readClipboard(): Promise<{file?: Blob, kept: boolean}> {
	try {
		for (const item of await navigator.clipboard.read()) {
			const type = item.types.find(t => t.startsWith('image/'));
			if (type)
				return {file: await item.getType(type), kept: false};
		}
		return {kept: false};
	} catch {
		return {kept: true};
	}
}
export async function clipboardPicture() {
	const {file} = await readClipboard();
	if (file)
		return bitmapToImage(await createImageBitmap(file));
}

const objectMap = <const K extends string, V, const T>(o: Record<K, V>, fn: (k: K, v: V) => T) => Object.entries(o).map(([k, v]) => fn(k as K, v as V));

interface ShadePreview {
	readonly program: string;
	show(passes: ShadePass[] | Record<string, any>, other?: Pixels): void;
	end(): void;
}

export class Painter {
	// Tools that register themselves (from modules of their own): each painter has their operations, made for it, where they go in its
	// menu; one already made gets those registered after it
	private static readonly registered: {group: OperationGroup, make: (painter: PainterInterface) => ToolOperation[]}[] = [];
	private static readonly painters = new Set<Painter>();
	
	static register(group: OperationGroup, make: (painter: PainterInterface) => ToolOperation[]) {
		Painter.registered.push({group, make});
		for (const painter of Painter.painters)
			painter.adopt(group, make(painter));
	}

	private overlay:		HTMLCanvasElement;
	private colourInput:	HTMLInputElement;	// the system's colour picker, for the colour being chosen

	private tool: ToolInfo	= hand;
	private fg			= RGBA(0, 0, 0, 255);
	private bg			= RGBA(255, 255, 255, 255);
	// how much brighter each is (in stops), on linear light; and on a picture of values, the value each is (else the grey it is, seen through the window)
	private fgStops		= 0;
	private bgStops		= 0;
	private fgValue:	number | undefined;
	private bgValue:	number | undefined;

	get size() { const image = this.host.target(); return image ? imageSize(image) : float2(0, 0); }

	// the tools' settings, each the menu item that sets it, which holds it (state.value)
	brushSize				= 10;
	hardness				= 0.8;
	opacity					= 1;
	tolerance				= 32;
	contiguous				= true;
	aligned					= true;			// the clone stamp keeps its offset from one stroke to the next (or starts each from its source)
	sample					= 'oneLayer';	// what the clone stamp copies: the layer it was pointed at on, or all the picture shows
	shapeFill				= 'fill';
	selectMode: SelectMode	= 'replace';

	readonly effects: SlowEffects = new SlowEffects(this);	// what the slow effects (its own, and those of tools that registered themselves) have made

	private clip:			{pixels: Pixels, left: number, top: number, nearness?: DepthPixels, shared: boolean} | undefined;	// what was copied last, as it was, and where it was on the picture (and its depth); whether the clipboard was given it too

	private selected:		Selection | undefined;

	private previewSeq			= 0;		// moves on with each preview asked for or taken away, for what is on its way to know it is no longer wanted
	private previewFrame: 		number | undefined;		// the frame at which a preview is to be shown
	private previewGPU:			ShadePreview | undefined;	// a filter or effect being shown by the GPU
	private previewOp:			OperationReplace | undefined;			// a filter or effect being shown as pixels, which is not yet an edit
	private previewSelection:	Selection | undefined;			// what the selection would become under the modifier the pointer is on

	private pressOverlay:	((o: OverlayInterface) => void) | undefined;	// what the press under way draws over the picture
	private pointer:		float2 | undefined;			// where the pointer is over the picture, while it is the tools'

//	private active			= false;
	private suspended		= false;		// another editor has the picture (a shape layer's, which edits its path), or the 3D view does
	private aside			= false;		// a transform has the pointer
	private readonly stack: Input;
	private readonly input: InputLayer;

	private lastOfGroup: Record<string, string> = {};


	// the operations, where they go in the menu (or only run), and by their names
	private readonly placed:		Record<OperationGroup, ToolOperation[]>;
	private readonly operations =	new Map<string, ToolOperation>();
	private readonly keyed =		new Map<string, ToolOperation>();		// by their keys' names

	// (the menu is the page's: these are some of what is in it)
	constructor(canvas: HTMLCanvasElement, public host: PaintHost, private readonly history: History, private readonly menu: Cascade) {
		this.overlay = createElement('canvas', {id: 'paint', className: 'overlay'});
		canvas.after(this.overlay);

		this.colourInput = createElement('input', {type: 'color', style: {position: 'absolute', width: '1px', height: '1px', opacity: '0', pointerEvents: 'none'}});
		canvas.append(this.colourInput);

		// An operation of no parameters on what the tools draw on, run by its keys, with an item if it is given an icon or a face (shown
		// while `shown` says), whose caption shows the first key. False from `run` is that there was nothing to do.
		const act = (id: string, run: (image: Pixels) => boolean | void, o: {icon?: string, face?: () => string, caption?: string, keys?: string[], shown?: () => boolean} = {}): ToolOperation => {
			const face		= o.face ?? (o.icon !== undefined ? () => svgFace(o.icon!) : undefined);
			const caption	= (o.caption ?? id) + (o.keys ? ` (${keyShown(o.keys[0])})` : '');
			const item: CascadeItem | undefined = face && {id, face, caption: () => caption, select: () => this.run(id)};
			return {
				id,
				keys:	o.keys,
				menu:	item && (() => o.shown?.() === false ? undefined : item),
				run:	() => {
					const image = this.host.target();
					return !!image && run(image) !== false;
				},
			};
		};

		// Operations under an icon of their own, there while any of theirs is, whose strip has their items: each is still run by its id
		// and its keys (the icon is no operation, and runs nothing)
		const nest = (id: string, icon: string, caption: string, ops: ToolOperation[]): ToolOperation[] => {
			const item: CascadeItem = {id, face: () => svgFace(icon), caption: () => caption, children: () => ops.flatMap(o => o.menu?.() ?? [])};
			return [
				{id, menu: () => ops.some(o => o.menu?.()) ? item : undefined, run: () => false},
				...ops.map(op => ({...op, menu: undefined})),
			];
		};

		// the brush a step bigger (by) or smaller (-1)
		const brushBy = (by: 1 | -1) => {
			this.brushSize = Math.max(1, Math.min(200, Math.round(this.brushSize * 1.2 ** by + by)));
			this.draw();
			this.menu.refresh();
		}

		this.placed = {
			select: [
				act('selectAll', image => this.select(new Selection(imageRect(image)), 'Select All'), {icon: menuIcons.selectAll, caption: 'Select All', keys: ['mod+a']}),
				act('selectSubject', image => {
					selectSubject(this.toRGBA(image)).then(found => {
						if (found)
							this.select(found, 'Select Subject');
						else
							postMessage({command: 'error', message: 'No subject was found in the picture.'});
					});
				}, {icon: menuIcons.selectSubject, caption: 'Select Subject: the main subject of the picture (the first use fetches a neural network, and takes a moment)'}),
				// (Escape too, which an open menu takes for itself)
				act('deselect', () => this.select(undefined, 'Deselect'), {icon: menuIcons.deselect, caption: 'Deselect', keys: ['mod+d', 'escape'], shown: () => !!this.selection}),
				act('invertSelection', image => this.select(this.selection ? this.selection.invert(imageSize(image)) : new Selection(imageRect(image)), 'Invert Selection'),
					{icon: menuIcons.invertSelection, caption: 'Invert Selection', keys: ['shift+mod+i']}),
				// each selection modifier (while there is a selection): clicked it applies, and scrolled over (or dragged along its presets) it changes by how much
				...nest('modifySelection', menuIcons.modifySelection, 'Modify the selection: grow, shrink, border, smooth or feather it', SelectionModify(this)),
				// (their keys come as the document's copy, cut and paste events, and not as keys: see the constructor's listeners)
				...nest('clipboard', menuIcons.clipboard, 'Clipboard: copy (⌘C), cut (⌘X) and paste (⌘V)', [
					act('copy', () => this.copy(), {icon: menuIcons.copy, caption: 'Copy (⌘C): what is selected (or all the layer), to the clipboard'}),
					act('cut', () => this.cut(), {icon: menuIcons.cut, caption: 'Cut (⌘X): what is selected (or all the layer), to the clipboard, and cleared'}),
					act('paste', () => { readClipboard().then(({file, kept}) => this.paste(file, kept)); },
						{icon: menuIcons.paste, caption: 'Paste (⌘V): the picture on the clipboard as a new layer', shown: () => !!this.host.put}),
					act('removeObject', image => {
						const selection = this.selection;
						if (selection) {
							removeObject(this.toRGBA(image), selection).then(found => {
								if (!found)
									return;
								const op = new OperationReplace(new Region(image, found.selection), this.fromRGBA(found.pixels));
								op.fill(found.area);
								this.commit([op, ...this.depthOut(found.selection)], 'Remove Object');
							});
						}
					}, {icon: menuIcons.removeObject, caption: 'Remove Object: fills the selection from what is round it (the first use fetches a neural network, and takes a moment)', shown: () => !!this.selection}),
				]),
			],
			// blur and sharpen: clicked they apply, scrolled over (or dragged along their presets) they take the radius, a preset chosen
			// applies at it, and what each would do is shown while it is pointed at; and so on for the rest
			filters: [
				Blur(this), LensBlur(this), Sharpen(this), LevelsFilter(this), BoxBlur(this), Emboss(this), Edges(this),
				...Style(this.effects),
				Flatten(this.effects),
			],
			colours: [
				act('swapColours', () => {
					[this.fg, this.bg] = [this.bg, this.fg];
					[this.fgStops, this.bgStops] = [this.bgStops, this.fgStops];
					[this.fgValue, this.bgValue] = [this.bgValue, this.fgValue];
					this.menu.refresh();
				}, {icon: menuIcons.swap, caption: 'Swap colours', keys: ['x']}),
				act('defaultColours', () => {
					this.fg = RGBA(0, 0, 0, 255);
					this.bg = RGBA(255, 255, 255, 255);
					this.fgStops = this.bgStops = 0;
					this.fgValue = this.bgValue = undefined;
					this.menu.refresh();
				}, {face: () => swatchFace('#000', '#fff'), caption: 'Black and white', keys: ['d']}),
			],
			unplaced: [
				act('fill', () => this.fillSelection(this.ink('fg'), 'Fill'), {keys: ['alt+delete', 'alt+backspace']}),
				act('fillBackground', () => this.fillSelection(this.ink('bg'), 'Fill'), {keys: ['mod+backspace']}),
				act('clear', () => this.clearSelection(), {keys: ['delete', 'backspace']}),
				act('brushSmaller', () => brushBy(-1), {keys: ['[']}),
				act('brushBigger', () => brushBy(1), {keys: [']']}),
				// (colour from its full; values about the middle of their window)
				act('invert', image => {
					const values = this.host.values, turn = values.max + values.min;
					const op = new OperationComputed(new Region(image, this.selection), (x, y) => {
						const col = pixelAt(image, x, y)!;
						return RGBA(turn - col.r, turn - col.g, turn - col.b, col.a);
					});
					op.fill();
					this.commit(op, 'Invert');
				}),
			],
		};
		for (const op of Object.values(this.placed).flat())
			this.known(op);
		for (const {group, make} of Painter.registered)
			this.adopt(group, make(this));
		Painter.painters.add(this);

		// (the pointer is theirs while nothing over them shows a cursor of its own: Space, a transform's box)
		this.stack = Input.on(canvas);
		this.input = this.stack.add({
			press:		e => this.press(e),
			hover:		e => {	// the pointer over the picture: where the brush is drawn, and the tool's cursor
//				if (!this.active)
//					return undefined;
				const p = this.host.toImage(e.clientX, e.clientY);
				this.pointer = this.tool.snaps ? this.host.snap?.(p) ?? p : p;
				this.draw();
				if (this.suspended || this.aside)
					return undefined;
				const text = this.tool.tooltip ? this.tool.tooltip(e.clientX, e.clientY) : this.host.tooltip(e.clientX, e.clientY);
				if (text)
					Mode.tooltip.show(text, e.clientX + 12, e.clientY + 12);
				else
					Mode.tooltip.hide();
				return this.host.target() || this.tool === hand ? cursorFor(this.tool) : undefined;
			},
			leave:		() => {
				Mode.tooltip.hide();
				this.pointer = undefined;
				this.draw();
			},
			key:		e => {	// a key: whether the tools take it
				// (a transform has the keys it wants)
				if (/*!this.active ||*/ this.suspended || this.aside)
					return false;

				// (the tool's own, such as a polygonal lasso's that finish it; any other goes on to do what it does)
				if (this.tool.keyDown?.(e.key)) {
					this.draw();
					return true;
				}

				// an operation's (Shift held, if that is not one, as nothing)
				const name	= keyName(e);
				const op	= this.keyed.get(name) ?? this.keyed.get(name.replace('shift+', ''));
				if (op) {
					this.run(op.id);
					return true;
				}

				// a tool's, which goes round the tools that share it
				const key	= e.key.toLowerCase();
				const group	= e.altKey || e.metaKey || e.ctrlKey ? [] : allTools.filter(info => info.key === key);
				if (!group.length)
					return false;
				this.setTool(group[(group.indexOf(this.tool) + 1) % group.length]);
				return true;
			},
			covered:	by => {
				const aside = by === Place.transform, suspended = by !== undefined && !aside;
				if (aside !== this.aside) {
					this.aside		= aside;
					this.tool.cancel?.();
				}
				if (suspended !== this.suspended) {
					this.suspended = suspended;
					if (suspended)
						this.menu.close();
					this.menu.refresh();
				}
				this.draw();
			},
			draw:		() => this.draw(),
		}, Place.tools);

		// the clipboard: Cmd/Ctrl C, X and V, which come as the document's copy, cut and paste (VS Code gives a webview them so), unless
		// they are a field's
		const clipboard = (e: ClipboardEvent, act: () => boolean) => {
			if (!typing(e.target) && this.input.enabled && !this.suspended && !this.aside && act()) {
				e.preventDefault();
				e.stopPropagation();	// (the web page's own paste opens a file)
			}
		};
		document.addEventListener('copy',	e => clipboard(e, () => this.copy()));
		document.addEventListener('cut',	e => clipboard(e, () => this.cut()));
		document.addEventListener('paste',	e => clipboard(e, () => {
			if (!this.host.put || !this.host.target())
				return false;
			this.paste(Array.from(e.clipboardData?.files ?? []).find(f => f.type.startsWith('image/')));
			return true;
		}));

		this.setTool(hand);
	}

	//-------------------------------------------------------------------------
	// the clipboard
	//-------------------------------------------------------------------------

	// The selected pixels to the clipboard, as a PNG; and kept here as they are (a PNG through the clipboard loses a little of the colour of
	// pixels that are nearly transparent) with where they were. Whether there was anything to copy.
	private copy() {
		const region = this.region();
		if (!region || region?.empty())
			return false;

		// (exactly, in the target's units; what is partly selected, partly opaque. A picture of one channel has no alpha: it is copied as it is)
		const data = readRect(region.image, region), grey = region.image.channels === 1, q = rounding(sampleMax(region.image));
		const {x: left, y: top} = region.min, {x: w, y: h} = region.size();
		if (region.mask && !grey) {
			for (let i = 0; i < w * h; i++)
				data[i * 4 + 3] = q(data[i * 4 + 3] * region.mask[i] / 255);
		}

		const pixels: Pixels = grey ? Pixels(data, w, h, 1) : Pixels(data, w, h);
		const near	= this.host.nearness?.();	// (kept here only: the clipboard's PNG has no depth)
		const clip	= {pixels, left, top, nearness: near && Pixels(readRect(near, region), w, h, 1) as DepthPixels, shared: true};
		this.clip	= clip;

		// (the clipboard's is a PNG, of bytes of colour)
		const canvas = new OffscreenCanvas(w, h);
		canvas.getContext('2d')!.putImageData(new ImageData(this.toRGBA(pixels).data as Uint8ClampedArray<ArrayBuffer>, w, h), 0, 0);
		const write = navigator.clipboard?.write([new ClipboardItem({'image/png': canvas.convertToBlob({type: 'image/png'})})]);
		if (write)
			write.catch(() => clip.shared = false);
		else
			clip.shared = false;
		return true;
	}

	private cut() {
		if (!this.copy())
			return false;
		this.clearSelection('Cut');
		return true;
	}

	// the picture on the clipboard as a new layer
	private async paste(file: Blob | undefined, kept = false) {
		const image = this.host.target();
		if (image && this.host.put) {
			let clip = this.clip;
			if (file) {
				try {
					const pixels = bitmapToImage(await createImageBitmap(file));
					if (!clip || !samePicture(this.toRGBA(clip.pixels), pixels))
						clip = {pixels: Pixels<4>(pixels.data, pixels.width, pixels.height), left: Math.round((image.width - pixels.width) / 2), top: Math.round((image.height - pixels.height) / 2), shared: false};
				} catch {
					return undefined;		// (not a picture the browser reads)
				}
			} else if (clip?.shared && !kept) {
				clip = undefined;			// (the clipboard was given it, and has had something else put on it since)
			}
			if (clip) {
				await this.host.put!([{
					kind:	'image',
					name:	'Pasted',
					// (as it was copied, in its units: a layer of colour, so grey as colour)
					pixels:	clip.pixels.channels === 1 ? this.toRGBA(clip.pixels) : Pixels(clip.pixels.data.slice(), clip.pixels.width, clip.pixels.height),
					left:	clip.left,
					top:	clip.top,
					nearness: clip.nearness && Pixels(clip.nearness.data.slice(), clip.nearness.width, clip.nearness.height, 1) as DepthPixels,
				}], 'Paste');
			}
		}
	}

	//-------------------------------------------------------------------------
	// state
	//-------------------------------------------------------------------------

	// whether there is anything to edit: the tools come up only then
	enabled(on: boolean) {
		this.input.enabled = on;
		this.overlay.classList.toggle('hidden', !on);
		if (!on)
			this.menu.close();
		this.stack.refresh();
	}


	// Something over the tools has the picture for now (or has given it back). A transform: the tools take no presses and no keys, and what
	// they draw over the picture is put away. Another editor (a shape layer's), or the 3D view: the tools are put away and take
	// no keys, and none of their operations are done.

	// operations of a tool that registered itself, put in their place in the menu
	private adopt(group: OperationGroup, ops: ToolOperation[]) {
		this.placed[group].push(...ops);
		ops.forEach(op => this.known(op));
	}
	// an operation known by its name and its keys
	private known(op: ToolOperation) {
		if (this.operations.has(op.id))
			throw new Error(`two operations are called ${op.id}`);
		this.operations.set(op.id, op);
		for (const key of op.keys ?? []) {
			if (this.keyed.has(key))
				throw new Error(`${key} is the key of ${this.keyed.get(key)!.id} and ${op.id}`);
			this.keyed.set(key, op);
		}
	}

	// the tools take no presses: the one chosen takes none (the hand), or an editor has the picture; they are the view's, or the editor's
	get idle() {
		return this.suspended || !this.tool.press;
	}

	// what is selected, which a transform carries
	get selection() {
		return this.selected;
	}
	set selection(s: Selection | undefined) {
		this.selected = s;
		this.draw();
		this.menu.refresh();
	}

	// a new image: nothing selected
	reset() {
		this.selected	= undefined;
		for (const tool of allTools)
			tool.forget?.();
		this.tool.cancel?.();
	}

	resize(size: float2) {
		this.overlay.width	= size.x;
		this.overlay.height	= size.y;
	}

	setTool(tool: ToolInfo) {
		this.tool.cancel?.();
		this.tool		= tool;
		for (const group in toolGroups) {
			const name = Object.entries(toolGroups[group]).find(([k, v]) => v === tool);
			if (name)
				this.lastOfGroup[group] = name[0];
		}
		this.stack.refresh();
		this.draw();
		this.menu.refresh();
	}

	//-------------------------------------------------------------------------
	// the menu
	//-------------------------------------------------------------------------

	// the tools, for the menu (none while they are put away)
	menuItems(): CascadeItem[] {
		if (!this.input.enabled)
			return [];

		if (this.suspended || this.aside)
			return [];

		// get/set for one of the settings
		const value = <K extends keyof this>(name: K) => bind(this, name);

		const settings: Record<Setting, CascadeItem> = {
			brushSize: valueItem({
				label: 'size', caption: 'Size', min: 1, max: 200,// value: 10,
				step: multiplicativeStep(), presets: [1, 2, 5, 10, 20, 50, 100, 200],
				get:	() => this.brushSize, set: v => {this.brushSize = v; this.draw()},
			}),
			hardness: sliderItem({
				label: 'hard', caption: 'Hardness', min: 0, max: 100,
				markers: [0, 25, 50, 75, 100],
				get: () => this.hardness * 100, set: v => { this.hardness = v / 100; },
			}),
			opacity: sliderItem({
				label: 'opacity', caption: 'Opacity', min: 1, max: 100,
				markers: [10, 25, 50, 75, 100],
				get: () => this.opacity * 100, set: v => { this.opacity = v / 100; },
			}),
			tolerance: valueItem({
				label: 'tol', caption: 'Tolerance', min: 0, max: 255,
				presets: [0, 8, 16, 32, 64, 128],
				...value('tolerance'),
			}),
			contiguous: toggleItem({caption: 'Contiguous', face: svgFace(menuIcons.contiguous), get: () => this.contiguous, set: v => {this.contiguous = v; }}),
			aligned: toggleItem({caption: 'Aligned', face: svgFace(menuIcons.aligned), get: () => this.aligned, set: v => {
					this.aligned = v;
					this.draw();		// (the clone stamp's source is shown where it is, or as far from the pointer as a stroke set)
				}}),

			shapeFill: choiceItem({caption: 'Shape', ...value('shapeFill')}, [
				{value: 'fill' as const,		face: svgFace(menuIcons.filled),	caption: 'Filled'},
				{value: 'stroke' as const,		face: svgFace(menuIcons.outline),	caption: 'Outline'},
				{value: 'both' as const,		face: svgFace(menuIcons.both),		caption: 'Filled and outlined'},
			]),

			selectMode: choiceItem({caption: 'Selection',  ...value('selectMode')}, [
				{value: 'replace' as const,		face: svgFace(menuIcons.selectNew),	caption: 'New selection'},
				{value: 'add' as const,			face: svgFace(menuIcons.selectAdd),	caption: 'Add to selection (Shift)'},
				{value: 'subtract' as const,	face: svgFace(menuIcons.selectSub),	caption: 'Subtract from selection (Alt)'},
				{value: 'intersect' as const,	face: svgFace(menuIcons.selectInt),	caption: 'Intersect with selection (Shift+Alt)'},
			]),

			// what the clone stamp copies: the layer it was pointed at on, or all the picture shows
			sample: choiceItem({caption: 'Sample',  ...value('sample')}, [
				{value: 'oneLayer' as const,	face: svgFace(menuIcons.oneLayer),	caption: 'The layer Alt-clicked on'},
				{value: 'allLayers' as const,	face: svgFace(menuIcons.allLayers),	caption: 'All layers'},
			]),
		};

		// the items of operations, those that have them now
		const items = (ops: ToolOperation[]) => ops.flatMap(o => o.menu?.() ?? []);

		// all the filters, under one icon
		const filters: CascadeItem = {
			id:			'filters',
			face:		() => svgFace(menuIcons.filters),
			caption:	() => 'Filters',
			children:	() => items(this.placed.filters),
		};
		const tool = (info: ToolInfo): CascadeItem => ({
			face:		() => svgFace(info.icon),
			caption:	() => info.label + (info.key ? ` (${info.key.toUpperCase()})` : '') + (info.hint ? `: ${info.hint}` : ''),
			active:		() => this.tool === info,
			select:		() => this.setTool(info),
			children:	info.settings && (() => info.settings!.map(name => settings[name])),
		});
		// a place for a group of tools, showing the one last used; a click takes that one
		const group = (name: string, tools: Record<string, ToolInfo>, extra: () => CascadeItem[] = () => []): CascadeItem => {
			const shown = () => this.lastOfGroup[name] ?? Object.keys(tools)[0];
			return {
				id:			name.toLowerCase(),
				face:		() => svgFace(tools[shown()].icon),
				caption:	() => name,
				active:		() => Object.values(tools).some(t => t === this.tool),
				select:		() => this.setTool(tools[shown()]),
				children:	() => [...Object.values(tools).map(tool), ...extra()],
			};
		};
		// (on a picture of values, the value it paints, which a colour sets to the grey it is through the window; on linear light, how many
		// stops brighter than white it paints)
		const valueOf = (which: 'fg' | 'bg') => this.host.values.ink(this[which], 0, this[`${which}Value`]).r;
		const greyValues = () => this.host.target()?.channels === 1 ? this.host.values : undefined;
		const precision = (v: {min: number, max: number}) => Math.abs(v.max - v.min) >= 100 ? 0 : 3;
		const shown = (which: 'fg' | 'bg') => {
			const values = greyValues();
			return values ? `${+valueOf(which).toFixed(precision(values))}${values.units ? ' ' + values.units : ''}`
				: `${RGBtoHex(this[which])}${this[`${which}Stops`] ? ` ${this[`${which}Stops`] > 0 ? '+' : ''}${this[`${which}Stops`]} stops` : ''}`;
		};
		const colour = (which: 'fg' | 'bg', caption: string, stops = `${which}Stops` as const, value = `${which}Value` as const): CascadeItem => ({
			id:			which,
			face:		() => swatchFace(RGBtoHex(this[which])),
			caption:	() => `${caption} ${shown(which)}`,
			children:	() => [
				...(values => values ? [sliderItem({caption: 'Value', label: 'Val', min: values.min, max: values.max, resolution: precision(values),
					format: v => `${+v.toFixed(precision(values))}`,
					get: () => valueOf(which), set: v => {
						this[value] = v;
						this[which] = this.host.values.unink(RGBA(v, v, v, 1)).colour;
						this.menu.refresh();
					}})] : [])(greyValues()),
				...this.host.values.linear ? [sliderItem({caption: 'Intensity', label: 'EV', min: -8, max: 8, resolution: 0, format: v => `${v > 0 ? '+' : ''}${+v.toFixed(2)}`,
					get: () => this[stops], set: v => { this[stops] = v; this.menu.refresh(); }})] : [],
				...colourItems(which, () => this[which], c => {
					this[which] = {...c, a: 255};
					this[value] = undefined;
					this.menu.refresh();
				}, () => true, []),
				{
					face:		() => svgFace(menuIcons.picker),
					caption:	() => 'Choose with the system colour picker',
					select:		() => {
						this.colourInput.addEventListener('input', () => {
							this[which] = {...RGBfromHex(this.colourInput.value), a: 255};
							this[`${which}Value`] = undefined;
							this.menu.refresh();
						}, {once: true});
						this.colourInput.value = RGBtoHex(this[which]);
						this.colourInput.showPicker?.() ?? this.colourInput.click();
						return true;
					},
				},
			],
		});

		// (with nothing to draw on, as when a document rather than a layer is chosen, there are no tools: only the hand)
		const view: CascadeItem = {...viewItem(() => [tool(hand)]), active: () => this.tool === hand};
		if (!this.host.target())
			return [view];
		return [
			group('Select',		toolGroups.Select, () => items(this.placed.select)),
			group('Paint',		toolGroups.Paint),
			group('Retouch',	toolGroups.Retouch),
			group('Draw',		toolGroups.Draw),
			filters,
			{
				id:			'colours',
				face:		() => swatchFace(RGBtoHex(this.fg), RGBtoHex(this.bg)),
				caption:	() => 'Colours',
				active:		() => this.tool === eyedropper,
				children:	() => [
					tool(eyedropper),
					colour('fg', 'Foreground'),
					colour('bg', 'Background'),
					...items(this.placed.colours),
				],
			},
			// (the mode's View joins this)
			view,
		];
	}

	// One of the operations, by its name (anything after a colon is the operation's to make sense of): whether it is one, and was done
	run(op: string, params?: Record<string, any>): boolean | Promise<boolean> {
		if (!this.input.enabled || !this.host.target() || this.suspended || this.aside)
			return false;
		const colon = op.indexOf(':');
		return this.operations.get(colon < 0 ? op : op.slice(0, colon))?.run(params, colon < 0 ? undefined : op.slice(colon + 1)) ?? false;
	}

	// (a selection still being made is shown when it is made, unless another has been asked for, or this taken away, by then)
	private previewSelectionSeq = 0;
	async setPreviewSelection(s: Selection | undefined | Promise<Selection | undefined>) {
		const seq = ++this.previewSelectionSeq;
		const made = await s;
		if (seq === this.previewSelectionSeq) {
			this.previewSelection = made;
			this.draw();
		}
	}

	// the selection becomes this, which is an undoable edit (as in Photoshop) unless nothing changes
	select(s: Selection | undefined, label = 'Select') {
		const before = this.selection;
		this.previewSelection = undefined;
		this.tool.cancel?.();
		if (s === before) {
			this.draw();
			return;
		}
		const set = (v: Selection | undefined) => () => {
			this.selected = v;
			this.previewSelection = undefined;
			this.tool.cancel?.();
			this.draw();
			this.menu.refresh();		// (what works on a selection is there only while there is one)
		};
		set(s)();
		this.push({undo: set(before), redo: set(s)}, label);
	}


	private push(entry: HistoryEntry, label: string) {
		this.history.push(entry, label);
	}

	// what the operations changed shown (if it is not yet), and made one edit, if they changed anything (they may be of different images)
	private commit(ops: Operation | Iterable<Operation>, label: string) {
		const made: {image: Pixels, tiles: PatchTile<PixelStorage>[]}[] = [];
		for (const op of ops instanceof Operation ? [ops] : ops) {
			this.flush(op);
			const tiles = op.commit();
			if (tiles.length)
				made.push({image: op.image, tiles});
		}
		if (made.length) {
			const apply = (which: 'before' | 'after') => () => {
				for (const {image, tiles} of made)
					this.changed(image, applyPatchTiles(image, tiles, which));
			};
			this.push({undo: apply('before'), redo: apply('after')}, label);
		}
	}

	// The target's depth (if it has one) where what is selected is taken out of it, as an operation: what was there carried in from round it
	private depthOut(selection: Selection | undefined): Operation[] {
		const near = selection && this.host.nearness?.(), made = near && depthTakenOut(near, selection);
		if (!made)
			return [];
		const op = new OperationReplace(new Region(near), made.pixels);
		op.fill(made.area);
		return [op];
	}

	// a colour as the target holds it (see PaintHost.ink)
	ink(which: 'fg' | 'bg') {
		return this.host.values.ink(this[which], this[`${which}Stops`], this[`${which}Value`]);
	}
	// the target's pixels as bytes of colour, for what works only in those, and what such makes as the target holds it
	toRGBA(image: Pixels): Pixels<4> {
		return this.host.values.toRGBA(image);
	}
	fromRGBA(bytes: Pixels<4>): Pixels {
		return this.host.values.fromRGBA(bytes);
	}

	// pixels of an image have changed: shown, and anything kept of the picture (the neural net's embedding) is stale
	private changed(image: Pixels, rect?: float2.extent) {
		imageChanged(image);
		this.host.changed(image, rect);
	}

	private flush(op: Operation) {
		const r = op.take();
		if (r)
			this.changed(op.image, r);
	}

	//-------------------------------------------------------------------------
	// whole-image and selection operations
	//-------------------------------------------------------------------------

	private fillSelection(colour: RGBA, label: string) {
		const region = this.region();
		if (region) {
			const op		= new OperationPaint(region, colour, this.opacity);
			op.fill();
			this.commit(op, label);
		}
	}

	// (and the depth there what is round it: what is seen there now, through it or painted on it, is not what was cleared)
	private clearSelection(label = 'Clear') {
		const region = this.region();
		if (region) {
			const op	= new OperationErase(region, 1, this.ink('bg'));
			op.fill();
			this.commit([op, ...this.depthOut(this.selection)], label);
		}
	}

	// The part of the picture an effect (a style, Flatten) is for: the selection's bounds, or the layer
	region(): Region | undefined {
		const image = this.host.target();
		if (!image)
			return;
		return new Region(image, this.selection);
	}

	// Something shown over the region in place of whatever was shown, until another is or the preview is ended: the GPU draws it with the
	// program as it draws the picture, or where it cannot, the pixels the fallback makes are put in, at this strength, as an operation's
	// that is not yet an edit. Showing one can take a while, so it waits for the next frame, and what is asked for in the meantime (the
	// wheel turning, a value dragged) is only shown as it stands then.
	preview(r: Region, shown: Shown, fallback: () => Pixels | undefined | Promise<Pixels | undefined>, strength = 1) {
		this.cancelPreviewFrame();
		this.previewFrame = requestAnimationFrame(async () => {
			this.previewFrame = undefined;
			if (!this.showOnGPU(() => new OperationReplace(r), shown.program, shown.passes, shown.other)) {
				const seq	= this.previewSeq;
				const full	= await fallback();	// (from the picture's own pixels: showOnGPU has taken away what was shown)
				if (full && seq === this.previewSeq)	// (not if another was asked for, or this taken away, while it was made)
					this.previewOp = this.pixelsOperation(r, full, strength);
			}
		});
	}

	// pixels made for the region put in at this strength as an edit, in place of whatever was shown
	applyPixels(label: string, r: Region, full: Pixels, strength = 1) {
		this.endPreview();
		this.commit(this.pixelsOperation(r, full, strength), label);
	}

	private pixelsOperation(r: Region, full: Pixels, strength: number) {
		const op = new OperationReplace(r, full, strength);
		op.fill(r);
		this.flush(op);
		return op;
	}

	private cancelPreviewFrame() {
		++this.previewSeq;
		if (this.previewFrame !== undefined) {
			cancelAnimationFrame(this.previewFrame);
			this.previewFrame = undefined;
		}
	}

	// the GPU's showing taken away, the picture's own pixels shown again
	private endPreviewGPU() {
		this.previewGPU?.end();
		this.previewGPU = undefined;
	}

	// what is shown as pixels taken away, the picture's own put back
	private endPreviewOp() {
		const op = this.previewOp;
		if (op) {
			op.reset();
			this.flush(op);
			this.previewOp = undefined;
		}
	}

	// whatever is shown taken away, and one waiting for its frame not shown
	endPreview() {
		this.cancelPreviewFrame();
		this.endPreviewGPU();
		this.endPreviewOp();
	}

	// What the tools draw on is another image now (another layer, slice or picture, or a layer's mask): what is shown on the last one is
	// taken away, and the operations forget what they kept of it (so that what is on its way for it is not shown)
	targetChanged() {
		this.forget();
		this.endPreview();
	}

	// what the operations keep of the picture forgotten (it may have been changed since they kept it)
	private forget() {
		for (const op of this.operations.values())
			op.forget?.();
	}

	// Something shown by the GPU (and so not as an operation's pixels): in the preview kept while it is of the same image and
	// shader, one made if there is none. False where it cannot be (the caller then has an operation show it).
	private showOnGPU(operation: () => Operation, program: string, passes: ShadePass[] | Record<string, any>, other?: Pixels) {
		if (this.previewGPU && this.previewGPU.program !== program)		// (another target has ended it: targetChanged)
			this.endPreviewGPU();

		this.endPreviewOp();
		if (!this.previewGPU) {
			const op		= operation();
			const image = op.image;
			const programmed = shader(program);
			const target 	= !op.bounds().empty() && Math.max(op.image.width, op.image.height) <= textureLimit(canvas3d) && this.host.shownBy(op.image);
			if (target)
				programmed.then(shader => {
					const m			= op.shape.mask, box = op.bounds(), whole = imageRect(image);
					const options	= {min: 'nearest', mag: 'nearest'} as const;
					const source	= createTextureFromImage(image, options), floats = image.data instanceof Float32Array;
					const mask		= m ? canvas3d.createTexture(op.shape.width, op.shape.height, m,	{format: 'r8', ...options})
										: canvas3d.createTexture(1, 1, new Uint8ClampedArray(1),  		{format: 'r8', ...options});
					const others	= new Map<Pixels, WebGLTexture>();
					const limit		= {u_selection: 2, u_bounded: 1, u_selected: [box.min.x, box.min.y, box.max.x, box.max.y], u_masked: m ? 1 : 0};
					const area 		= box.intersect(whole);
					this.previewGPU = {
						program,
						show: (passes, other) => {
							let texture = other && others.get(other);
							if (other && !texture)
								others.set(other, texture = createTextureFromImage(other, options));
								drawPasses(canvas3d, shader, source, whole, area, Array.isArray(passes) ? passes : [{uniforms: passes}], floats, {
									rect:		area,
									placed:		true,
									open:		() => target,
									read:		() => undefined,
									uniforms:	limit,
								}, texture ? [mask, texture] : [mask]
							);
						},
						end: () => {
							target.delete(true);
							canvas3d.deleteTexture(source);
							canvas3d.deleteTexture(mask);
							for (const t of others.values())
								canvas3d.deleteTexture(t);
							this.changed(image, area);
						},
					};
				}
			)}
		this.previewGPU?.show(passes, other);
		return !!this.previewGPU;
	}

	//-------------------------------------------------------------------------
	// pointer
	//-------------------------------------------------------------------------

	// the menu has come up at a point of the window, which is where the system's colour picker is to come up
	menuOpened(x: number, y: number) {
		this.forget();
		const r = this.overlay.parentElement!.getBoundingClientRect();
		this.colourInput.style.left = `${x - r.left}px`;
		this.colourInput.style.top	= `${y - r.top}px`;
	}

	// Begin a tool's drag; undefined if the pointer is not for it (the viewer then pans)
	private press(event: PointerEvent): Drag | true | undefined {
		const tool = this.tool, region = this.region();
		if (/*!this.active ||*/ this.suspended || this.aside || event.button !== 0 || !tool.press || !region)
			return;

		const	at		= (e: PointerEvent) => {
			const p = this.host.toImage(e.clientX, e.clientY);
			return tool.snaps ? this.host.snap?.(p) ?? p : p;
		};
		const	start	= at(event);
		let		end		= start, shift = event.shiftKey, alt = event.altKey;

		const	selectMode	= shift && alt ? 'intersect' : shift ? 'add' : alt ? 'subtract' : this.selectMode;

		// What follows the press: the drag the tool asks for with track. That can come after the press has returned (a tool may wait for the
		// GPU first), so the drag returned forwards to it when it comes; until then where the pointer is is kept (the tool starts there), and a
		// release ends it as soon as it does.
		// (every point the pointer passed through, not just where it is when the frame is drawn)
		let follow: {move(e: PointerEvent): void, end(): void} | undefined, released = false;
		const drag: Drag = {
			coalesced: true,
			move: e => follow ? follow.move(e) : (end = at(e)),
			end: () => {
				released = true;
				follow?.end();
			},
		};

		const values = this.host.values;
		const press: PressInterface = {
			host:		this.host,
			region,
			shift, alt,
			start,
			selectMode,
			fg:			this.ink('fg'),
			bg:			this.ink('bg'),
			max:		sampleMax(region.image),
			opacity:	this.opacity,
			hardness:	this.hardness,
			brushSize:	this.brushSize,
			tolerance:	this.tolerance / 255 * Math.abs(values.max - values.min),	// (a share of the window, for a picture of values)
			contiguous:	this.contiguous,
			shapeFill:	this.shapeFill,
			aligned:	this.aligned,
			sample:		this.sample,

			track: (move, up) => {
				move(end, shift, alt);	// once at start
				follow = {
					move: e => {
						shift	= e.shiftKey;
						alt		= e.altKey;
						move(this.pointer = end = at(e), shift, alt);
						const text = tool.tooltip?.(e.clientX, e.clientY);
						if (text)
							Mode.tooltip.show(text, e.clientX + 12, e.clientY + 12);
						else
							Mode.tooltip.hide();
					},
					// (what it drew over the picture goes as it is let go)
					end: () => {
						const drew = this.pressOverlay;
						this.pressOverlay = undefined;
						up();
						if (drew)
							this.draw();
					},
				};
				if (released)
					follow.end();
			},
			flush:		op => this.flush(op),
			shade:		(op, program, passes) => this.showOnGPU(() => op, program, passes),
			commit:		(ops, label) => {
				this.endPreviewGPU();
				this.commit(ops, label);
			},
			select:		shape => {
				if (shape || selectMode === 'replace')
					this.select(Selection.combine(this.selection, shape, selectMode));
				else
					this.draw();
			},
			overlay:	draw => {
				this.pressOverlay = draw;
				this.draw();
			},
			redraw:		() => this.draw(),
			setColour:	(which, pixel) => {
				const picked = this.host.values.unink(pixel);
				this[which] = picked.colour;
				this[`${which}Stops`] = picked.stops;
				this[`${which}Value`] = picked.value;
				this.menu.refresh();
			},
		};
		tool.press(press);
		return drag;
	}

	//-------------------------------------------------------------------------
	// overlay: the selection and the brush
	//-------------------------------------------------------------------------

	private draw() {
		const ctx = this.overlay.getContext('2d')!;
		
		ctx.clearRect(0, 0, this.overlay.width, this.overlay.height);
		//if (!this.active)
		//	return;

		const screen		= (p: float2) => this.host.toScreen(p);
		const pixelRatio	= window.devicePixelRatio || 1;

		if (this.suspended || this.aside)
			return;		// (and the selection is not where it was while what it selects is carried)

		const outline = (path: () => void, dash = '#000') => {
			ctx.lineWidth = pixelRatio;
			ctx.setLineDash([]);
			ctx.strokeStyle = '#fff';
			ctx.beginPath();
			path();
			ctx.stroke();
			ctx.setLineDash([4 * pixelRatio, 4 * pixelRatio]);
			ctx.strokeStyle = dash;
			ctx.beginPath();
			path();
			ctx.stroke();
		};

		// a selection's edge (a pixel's edge is on the screen's pixels' edges, to be sharp)
		const edge = (s: Selection, dash?: string) => {
			const loops = s.outline();
			outline(() => {
				for (const loop of loops) {
					for (let i = 0; i < loop.length; i ++) {
						const p = screen(loop[i]);
						i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y);
					}
					ctx.closePath();
				}
			}, dash);
		};
		if (this.selected)
			edge(this.selected);
		if (this.previewSelection)
			edge(this.previewSelection, '#e60');

		// the tool's, and the press's under way
		const o: OverlayInterface = {
			ctx,
			pixelSize:	this.host.pixelSize(),
			pixelRatio,
			brushSize:	this.brushSize,
			aligned:	this.aligned,
			screen,
			outline,
		};
		// (none of the tool's while there is nothing for it to draw on)
		if (this.host.target())
			this.tool.overlay?.(o, this.pointer);
		this.pressOverlay?.(o);
	}
}

//-----------------------------------------------------------------------------
// independent operations
//-----------------------------------------------------------------------------


// the parameters, if each of these is a number in them
function numbers<const K extends string>(params: unknown, ...keys: K[]): Record<K, number> | undefined {
	const p = params as Record<K, unknown> | undefined;
	return p && typeof p === 'object' && keys.every(k => typeof p[k] === 'number' && Number.isFinite(p[k])) ? p as Record<K, number> : undefined;
}

interface Filter {program: string, passes: ShadePass[] | Record<string, any>, reach: number, other?: Pixels}	// (other: an image over the same pixels, at unit 3, as u_other)

// what the filter makes of the region's bounds, by the GPU (nothing where there is none)
async function filtered(r: Region, f: Filter) {
	return r.empty() ? undefined : shade(canvas3d, await shader(f.program), r.image, r, f.passes, f.reach, f.other) as Pixels<4> | undefined;	// (a picture's pixels in, so a picture's out)
}

// The filter shown on the selection (or the layer) without making an edit, or (without one) what is shown taken away: by the GPU as it
// draws the picture, with nothing worked out until it is made an edit
function previewFilter(painter: PainterInterface, f?: Filter) {
	const r = f && painter.region();
	if (r)
		painter.preview(r, f, () => filtered(r, f));
	else
		painter.endPreview();
}

// the selection, or the whole layer, filtered as an edit: the selection's soft edge is how much of the filter a pixel takes
async function applyFilter(painter: PainterInterface, label: string, f: Filter) {
	painter.endPreview();		// (the edit is made from the picture's own pixels, at the settings the preview was left with)
	const r = painter.region(), full = r && await filtered(r, f);
	if (!full)
		return false;
	painter.applyPixels(label, r, full);
	return true;
}

interface Levels {
	black:	number;		// the input which becomes black: 0..254
	white:	number;		// the input which becomes white: 1..255
	gamma:	number;		// above 1 lightens the middle, below darkens it
}

// What a filter's settings (0..255, black to white) span as the texture of what the tools draw on has it: colour 0..1 (bytes are sampled
// so), a picture of values its window; and whether what a filter makes is kept within that (not on linear light, which goes on beyond)
function filterRange(painter: PainterInterface) {
	const t = painter.host.target(), v = painter.host.values, scale = t?.data instanceof Float32Array ? 1 : 1 / 255;
	return {lo: v.min * scale, hi: v.max * scale, clamp: v.linear ? 0 : 1};
}

function LevelsFilter(painter: PainterInterface): ToolOperation<Levels> {
	const icon	= '<path d="M2.5 13.5h11M4.5 13.5v-4M7 13.5v-9M9.5 13.5v-6M12 13.5v-3"/>';
	const reset	= '<path d="M3.5 8a4.5 4.5 0 1 0 1.5-3.4M3 2.5v3h3"/>';

	// levels: the black point, white point and gamma, each shown on the picture while it is pointed at, and the icon applies them
	const levels: Levels = {black: 0, white: 255, gamma: 1};	// the levels filter's settings
	const filter		= (l: Levels): Filter => {
		const {lo, hi, clamp} = filterRange(painter), at = (v: number) => lo + v / 255 * (hi - lo);
		return {program: 'levels', passes: {u_black: at(l.black), u_white: at(l.white), u_gamma: l.gamma, u_out: [lo, hi], u_clamp: clamp}, reach: 0};
	};

	const levelValue = (label: string, caption: string, min: number, max: number, value: Value<number>, o: Partial<ValueOptions> = {}) => sliderItem({
		label, caption, min, max, markers: 5, ...value,
		// (the value is in levels already: undefined says the slider is no longer pointed at)
		preview: v => previewFilter(painter, v === undefined ? undefined : filter(levels)),
		...o
	});
	const run = async (params: Levels | undefined) => {
		const p = numbers(params, 'black', 'white', 'gamma');
		if (!p)
			return false;
		await applyFilter(painter, 'Levels', filter(p));
		return true;
	};
	const menu = {
		id:			'levels',
		face:		() => svgFace(icon),
		caption:	() => `Levels ${levels.black}, ${levels.gamma.toFixed(2)}, ${levels.white}: click to apply`,
		select:		() => { painter.endPreview(); return run(levels); },
		children:	() => [
			levelValue('black', 'Black point', 0, 254, {get: () => levels.black, set: v => { levels.black = Math.min(v, levels.white - 1); }}),
			levelValue('γ', 'Gamma', 0.1, 9.99, { get: () => levels.gamma, set: v => { levels.gamma = v; }},
				{step: (v, n) => Math.round(Math.max(0.1, v * 1.05 ** n) * 100) / 100, resolution: 0, format: v => v.toFixed(2)}),
			levelValue('white', 'White point', 1, 255, {get: () => levels.white, set: v => { levels.white = Math.max(v, levels.black + 1); }}),
			{
				face:		() => svgFace(reset),
				caption:	() => 'Reset levels',
				select: 	() => { levels.black = 0; levels.white = 255; levels.gamma = 1; return true; }
			},
		],
	};

	return {id: 'levels', menu: () => menu, run};
}

// a gaussian blur (amount 0), or an unsharp mask against one (amount 1), of the radius it is given; the menu item holds the radius
function Gaussian(painter: PainterInterface, id: 'blur' | 'sharpen', label: string, icon: string, amount: number, radius: number, caption: (radius: number) => string): ToolOperation<{radius: number}> {
	const filter = (r: number): Filter => ({program: 'blur', ...blurPasses(false, r, 'clamp', amount)});
	const run = async (params: {radius: number} | undefined) => {
		const p = numbers(params, 'radius');
		if (!p)
			return false;
		await applyFilter(painter, label, filter(p.radius));
		return true;
	};
	const menu = valueItem({
		main: {
			id,
			face:		() => svgFace(icon),
			caption:	() => caption(radius),
			select:		() => run({radius}),
		},
		label: 'px', caption: `${label} radius`, min: 1, max: 100,
		get: () => radius, set: x => { radius = x; },
		preview: v => previewFilter(painter, v === undefined ? undefined : filter(v)),
		step: multiplicativeStep(), presets: [1, 2, 4, 8, 16, 32, 64],
	});
	return {id, menu: () => menu, run};
}

const Blur		= (painter: PainterInterface) => Gaussian(painter, 'blur', 'Blur', '<circle cx="8" cy="8" r="2"/><circle cx="8" cy="8" r="4" stroke-dasharray="1 1.5"/><circle cx="8" cy="8" r="6" stroke-dasharray="0.5 2"/>', 0, 4, r => `Gaussian blur of ${r} px (scroll or drag to change)`);
const Sharpen	= (painter: PainterInterface) => Gaussian(painter, 'sharpen', 'Sharpen', '<path d="M8 2.5l5.5 10h-11z"/><path d="M8 6.5l2.5 4.5h-5z" fill="currentColor"/>', 1, 2, r => `Sharpen with a radius of ${r} px (scroll or drag to change)`);

// A lens blur (lensblur.frag): what is at the focus's depth (and as far either side of it as the band says) stays sharp, and what is nearer
// or farther is blurred the more the farther it is from it (the most, `radius`, at the end of the depth farthest from it), through an
// aperture that is a disc or a polygon of blades (curved, turned), its light even across it or brighter at its rim or middle, with bright
// highlights brightened as they are through a lens; from a depth the host has for what the tools draw on (its own, or a channel the
// picture keeps). Run with {radius, focus (0..1)}, and any of the rest (band, bright, threshold, curvature: 0..1; blades: 0 or 3..9;
// rotation: degrees; rim: -1..1; depth: its name, the first there is otherwise).
interface Lens {radius: number, focus: number, band: number, bright: number, threshold: number, blades: number, curvature: number, rotation: number, rim: number, depth?: string}
const LENS: Omit<Lens, 'radius' | 'focus'> = {band: 0, bright: 0, threshold: 0.8, blades: 0, curvature: 0, rotation: 0, rim: 0};

// how far an aperture of blades (0: a disc) reaches in a direction, of its radius (as lensblur.frag's extent), and its area at a radius of 1
function apertureExtent(blades: number, curvature: number, rotation: number, angle: number) {
	if (blades < 3)
		return 1;
	const side = 2 * Math.PI / blades, a = ((angle - rotation) % side + side) % side - side / 2;
	return Math.cos(side / 2) / Math.cos(a) * (1 - curvature) + curvature;
}
function apertureArea(blades: number, curvature: number) {
	if (blades < 3)
		return Math.PI;
	const n = 720;
	let sum = 0;
	for (let i = 0; i < n; i++)
		sum += apertureExtent(blades, curvature, 0, (i + 0.5) * 2 * Math.PI / n) ** 2;
	return sum * Math.PI / n;		// (half the integral of its extent squared, round all of it)
}
// an aperture's outline, for an icon
function apertureIcon(blades: number, curvature: number, rotation: number) {
	const points = Array.from({length: 48}, (_, i) => {
		const a = i * 2 * Math.PI / 48, r = 5.5 * apertureExtent(blades, curvature, rotation, a);
		return `${(8 + r * Math.cos(a)).toFixed(2)} ${(8 + r * Math.sin(a)).toFixed(2)}`;
	});
	return `<path d="M${points.join('L')}z"/>`;
}

function LensBlur(painter: PainterInterface): ToolOperation<Partial<Lens>> {
	const icon	= '<circle cx="8" cy="8" r="5.5"/><path d="M8 2.5v11" stroke-dasharray="1 1.5"/><circle cx="8" cy="8" r="2" fill="currentColor"/>';
	const lens: Lens = {radius: 12, focus: 1, ...LENS};
	const depths	= () => painter.host.depths?.() ?? [];
	const depthOf	= (name?: string) => { const all = depths(); return all.find(d => d.name === name) ?? all[0]; };
	const filter	= (l: Lens): Filter | undefined => {
		const d = depthOf(l.depth), radius = Math.max(1, l.radius), blades = l.blades >= 3 ? Math.round(l.blades) : 0;
		return d && {
			program: 'lensblur', other: d.pixels, reach: Math.ceil(radius) + 1,
			passes: {
				u_other: 3, u_focus: l.focus, u_band: l.band, u_radius: radius, u_samples: Math.min(512, Math.ceil(Math.PI * radius * radius)),
				u_blades: blades, u_curvature: l.curvature, u_rotation: l.rotation * Math.PI / 180, u_area: apertureArea(blades, l.curvature),
				u_rim: l.rim, u_bright: l.bright, u_threshold: l.threshold,
			},
		};
	};
	const run = async (params: Partial<Lens> | undefined) => {
		const p = numbers(params, 'radius', 'focus') && {...LENS, ...params} as Lens;
		const f = p && numbers(p, 'band', 'bright', 'threshold', 'blades', 'curvature', 'rotation', 'rim') && filter(p);
		if (!f)
			return false;
		await applyFilter(painter, 'Lens Blur', f);
		return true;
	};
	const preview	= (v: unknown) => v === undefined ? painter.endPreview() : previewFilter(painter, filter(lens));
	const percent	= (v: number) => `${Math.round(v)}%`;
	type Key = Exclude<keyof Lens, 'depth'>;
	const slider	= (label: string, caption: string, min: number, max: number, key: Key, scale = 1, format?: (v: number) => string) => sliderItem({
		label, caption, min, max, markers: 5, format,
		get: () => lens[key] * scale, set: v => { lens[key] = v / scale; },
		preview,
	});
	const aperture	= () => apertureIcon(lens.blades, lens.curvature, lens.rotation * Math.PI / 180);
	const menu: CascadeItem = {
		id:			'lensBlur',
		face:		() => svgFace(icon),
		caption:	() => {
			const d = depthOf(lens.depth);
			return d ? `Lens blur of up to ${lens.radius} px, in focus ${percent(lens.focus * 100)} near (by ${d.name}'s depth): click to apply`
				: 'Lens blur: it needs a depth (a layer\'s Depth, in the layer strip, or a channel the picture keeps)';
		},
		select:		() => { painter.endPreview(); return depths().length ? run(lens) : true; },
		hover:		on => preview(on && depths().length ? true : undefined),
		children:	() => {
			const all = depths();
			return !all.length ? [] : [
				slider('px', 'Blur radius', 1, 100, 'radius'),
				slider('focus', 'In focus (0% the farthest, 100% the nearest)', 0, 100, 'focus', 100, percent),
				slider('field', 'Depth of field: as sharp this far either side of the focus', 0, 100, 'band', 100, percent),
				{
					id:			'lensAperture',
					face:		() => svgFace(aperture()),
					caption:	() => `Aperture: ${lens.blades >= 3 ? `${lens.blades} blades, curved ${percent(lens.curvature * 100)}, turned ${Math.round(lens.rotation)}°` : 'round'}`,
					hover:		on => preview(on ? true : undefined),
					children:	() => [
						choiceItem<number>({caption: 'Blades', get: () => lens.blades, set: v => { lens.blades = v; }, preview},
							[0, 3, 4, 5, 6, 7, 8, 9].map(n => ({value: n, face: svgFace(apertureIcon(n, n ? lens.curvature : 0, lens.rotation * Math.PI / 180)), caption: n ? `${n} blades` : 'Round'}))),
						slider('curve', 'Blades curved toward a circle', 0, 100, 'curvature', 100, percent),
						slider('turn', 'Turned', 0, 180, 'rotation', 1, v => `${Math.round(v)}°`),
					],
				},
				slider('rim', 'Light across each disc: -100 brighter in the middle (soft), 100 brighter at the rim (a soap bubble)', -100, 100, 'rim', 100),
				{
					id:			'lensHighlights',
					face:		() => svgFace('<circle cx="8" cy="8" r="2.5" fill="currentColor"/><path d="M8 1.5v2.5M8 12v2.5M1.5 8h2.5M12 8h2.5M3.4 3.4l1.8 1.8M10.8 10.8l1.8 1.8M3.4 12.6l1.8-1.8M10.8 5.2l1.8-1.8"/>'),
					caption:	() => lens.bright > 0 ? `Highlights brightened ${percent(lens.bright * 100)}, above ${percent(lens.threshold * 100)}` : 'Highlights: as they are',
					hover:		on => preview(on ? true : undefined),
					children:	() => [
						slider('bright', 'Highlights brightened', 0, 100, 'bright', 100, percent),
						slider('above', 'A highlight is brighter than', 0, 100, 'threshold', 100, percent),
					],
				},
				...all.length > 1 ? [choiceItem<string | undefined>({caption: 'Depth from', get: () => depthOf(lens.depth)?.name, set: v => { lens.depth = v; }, preview},
					all.map(d => ({value: d.name as string | undefined, face: svgFace(icon), caption: d.name})))] : [],
			];
		},
	};
	return {id: 'lensBlur', menu: () => menu, run};
}

// a convolution by the kernel its parameters make, if they are valid ones
// (blur.frag's two passes where it is separable, convolve.frag's one where not: raster.ts's kernelFilter)
function Convolution<P>(painter: PainterInterface, label: string, valid: (params: unknown) => P | undefined, kernel: (p: P) => Kernel) {
	const filter = (p: P): Filter | undefined => kernelFilter(kernel(p), !!filterRange(painter).clamp);
	return {
		run:		async (params: P | undefined) => {
			const p = valid(params), f = p === undefined ? undefined : filter(p);
			if (!f)
				return false;
			await applyFilter(painter, label, f);
			return true;
		},
		preview:	(p: P | undefined) => previewFilter(painter, p === undefined ? undefined : filter(p)),
	};
}

// a box blur's side: odd, up to 255
const boxSide = (params: unknown) => {
	const p = numbers(params, 'num');
	return p && Number.isInteger(p.num) && p.num % 2 === 1 && p.num > 0 && p.num < 256 ? p : undefined;
};

function BoxBlur(painter: PainterInterface): ToolOperation<{num: number}> {
	const icon = '<rect x="2.5" y="2.5" width="11" height="11"/><path d="M2.5 6.2h11M2.5 9.8h11M6.2 2.5v11M9.8 2.5v11"/>';
	const {run, preview} = Convolution(painter, 'Box Blur', boxSide, p => boxKernel(p.num));
	// the box blur filter's side, in pixels
	let num = 3;
	const menu = valueItem({
		main: {
			id:			'boxBlur',
			face:		() => svgFace(icon),
			caption:	() => `Box blur ${num} px wide (scroll or drag to change)`,
			select:		() => run({num}),
		},
		label: 'box', caption: 'Box blur size', min: 3, max: 99,
		get: () => num, set: x => { num = x; },
		preview: v => preview(v === undefined ? undefined : {num: v}),
		presets: [3, 5, 9, 17, 33, 65], resolution: 2,
	});
	return {id: 'boxBlur', menu: () => menu, run};
}

// (emboss and edges take nothing, so any parameters, or none, will do)
function Emboss(painter: PainterInterface): ToolOperation<{}> {
	const icon = '<path d="M3 13l4-9 6 9z"/><path d="M7 4l-4 9" stroke-width="2.4"/>';
	const {run, preview} = Convolution(painter, 'Emboss', () => ({}), () => embossKernel);
	const menu: CascadeItem = {
		id:			'emboss',
		face:		() => svgFace(icon),
		caption:	() => 'Emboss',
		select:		() => run({}),
		hover:		on => preview(on ? {} : undefined),
	};
	return {id: 'emboss', menu: () => menu, run};
}

function Edges(painter: PainterInterface): ToolOperation<{}> {
	const icon = '<path d="M2.5 2.5h5v5h-5zM8.5 8.5h5v5h-5z" stroke-dasharray="2 1.2"/>';
	const {run, preview} = Convolution(painter, 'Detect Edges', () => ({}), () => edgeKernel);
	const menu: CascadeItem = {
		id:			'edges',
		face:		() => svgFace(icon),
		caption:	() => 'Detect edges',
		select:		() => run({}),
		hover:		on => preview(on ? {} : undefined),
	};
	return {id: 'edges', menu: () => menu, run};
}

export type MakeEffect = (crop: Pixels<4>) => Pixels<4> | undefined | Promise<Pixels<4> | undefined>;

// Slow effects (made on the CPU, or by a network), shown and applied through the painter's preview. What each made of the region it was
// last shown on, at full strength, is kept by its key to show at other strengths and to apply without being made again: they are made
// from the pixels of the region's bounds (its shape is applied as they are shown), and kept while it is the same region, being made as
// well as made, so that none is made twice. They are forgotten when one is applied, and when the painter says the picture may have
// changed (the target changes, the menu comes up again).
export class SlowEffects {
	private region?:	Region;
	private crop?:		Pixels<4>;	// (as bytes of colour; what is made from it is put back as the target holds it)
	private made		= new Map<string, Promise<Pixels<4> | undefined>>();
	private units		= new WeakMap<Pixels<4>, Pixels>();	// what was made, as the target holds it (once for all the strengths it is shown at)
	private token		= 0;	// which showing of one is the latest asked for
	private applying	= 0;	// the effects being made to apply (a preview is not shown meanwhile, and the pointer going from the item does not stop them)

	constructor(private readonly painter: PainterInterface) {}

	// what an effect makes of the region at full strength
	private of(r: Region, key: string, make: MakeEffect) {
		if (!this.region?.eq(r)) {
			this.region	= r;
			this.crop	= this.painter.toRGBA(cropPixels(r.image, r));
			this.made	= new Map();
		}
		const map = this.made;
		let made = map.get(key);
		if (!made) {
			map.set(key, made = Promise.resolve(make(this.crop!)).then(full => {
				if (!full)
					map.delete(key);	// (so that it is tried again)
				return full;
			}));
		}
		return made;
	}

	// what another effect makes of the region one is being made of, for that one to be made from (and kept by its own key)
	part(key: string, make: MakeEffect) {
		return this.of(this.region!, key, make);
	}

	// shown at this strength once it is made, unless something else has been asked for by then
	preview(key: string, make: MakeEffect, strength = 1) {
		const token = ++this.token, r = this.painter.region();
		if (!r)
			return;
		this.of(r, key, make).then(made => {
			const full = made && this.inUnits(made);
			if (full && !this.applying && token === this.token)	// (forget moves the token on)
				this.painter.preview(r, {program: 'mix', passes: {u_other: 3, u_otherAt: [r.min.x, r.min.y], u_strength: strength}, other: full}, () => full, strength);
		});
	}

	// the preview taken away (what is asked for after it, in the same moment, is shown in its place)
	end() {
		++this.token;
		this.painter.endPreview();
	}

	// the effect made an edit of the picture
	apply(label: string, key: string, make: MakeEffect, strength = 1) {
		const r = this.painter.region();
		if (!r)
			return;
		++this.token;		// (a preview on its way is no longer wanted)
		this.applying++;
		this.of(r, key, make).then(full => {
			// (not if the picture has been changed meanwhile)
			if (!full || this.painter.host.target() !== r.image)
				return;
			this.forget();
			this.painter.applyPixels(label, r, this.inUnits(full), strength);
		}).finally(() => this.applying--);
	}

	private inUnits(made: Pixels<4>) {
		let units = this.units.get(made);
		if (!units)
			this.units.set(made, units = this.painter.fromRGBA(made));
		return units;
	}

	// what was made forgotten, and a showing on its way not shown
	forget() {
		++this.token;
		this.region	= undefined;
		this.crop	= undefined;
		this.made	= new Map();
	}
}

// an effect of one number, which its menu item holds (each preset of it is captioned as preset says)
function EffectValue(effects: SlowEffects, o: {
	id:			string;
	label:		string;
	value:		number;
	icon:		string;
	make:		(v: number) => MakeEffect;
	caption:	(v: number) => string;
	preset:		(v: number) => string;
	short:		string;				// the value's label on its icon
	what:		string;				// and its caption
	min:		number;
	max:		number;
	presets:	number[];
}): ToolOperation<{value: number}> {
	const	run = (params: {value: number } | undefined) => {
		const p = numbers(params, 'value');
		if (p === undefined)
			return false;
		effects.apply(o.label, `${o.id}:${p.value}`, o.make(p.value));
		return true;
	};
	let value = o.value;
	const menu = valueItem({
		main: {
			id:			o.id,
			face:		() => svgFace(o.icon),
			caption:	() => o.caption(value),
			select:		() => run({value}),
		},
		children:	n => ({
			caption:	() => o.preset(n),
		}),
		label:		o.short, caption: o.what, min: o.min, max: o.max,
		get: 		() => value, set: x => { value = x; },
		preview:	v => v === undefined ? effects.end() : effects.preview(`${o.id}:${v}`, o.make(v)),
		step:		multiplicativeStep(), presets: o.presets,
	});
	return {id: o.id, menu: () => menu, run, forget: () => effects.forget() };
}

// A program of Mode.shade as the vectorising functions take their shader: what they are given runs its passes on an image
//export const shadeWith = (program: string) => async (image: Pixels<4>, passes: ShadePass[], reach: number) => shade(canvas3d, await shader(program), image, imageRect(image), passes, reach) as Pixels<4> | undefined;


// the colours Flatten leaves
const Flatten = (effects: SlowEffects) => EffectValue(effects, {
	id:			'flatten', label: 'Flatten', value: 8,
	icon:		'<path d="M2.5 13.5v-4h4v4zM6.5 9.5v-4h4v4zM10.5 5.5v-4h3v4z"/>',
	make:		n => crop => working('Flattening', () => flattenWith(shadeWith('flatten'), crop, n)),
	caption:	n => `Flatten to ${n} colours, which makes simple vector shapes (scroll or drag to change)`,
	preset:		n => `Flatten to ${n} colours`,
	short: 'colours', what: 'Colours to flatten to', min: 2, max: 64, presets: [3, 4, 6, 8, 12, 16, 24],
});

// Styles: a painting's manner given to the picture by a neural network, as much as the strength says; and styles taken from pictures (the
// clipboard's), each with how big its marks are, as a percentage of the picture's size that the style picture is taken at. Run as
// `style:<name>` with a strength (a percentage, all of it without one), `custom:<n>` with a scale (the style's own without one), and
// `addStyle`, which takes the picture on the clipboard as a style. The menu has one item, the last style shown, with them all in its strip.
function Style(effects: SlowEffects): ToolOperation[] {
	let choice: Style = 'mosaic', strength = 100;
	const customs: CustomStyle[] = [];
	const scalePresets = [25, 50, 100, 200];

	const show			= (name: Style, percent: number) => effects.preview(`style:${name}`, crop => stylise(crop, name), percent / 100);
	const apply			= (name: Style, percent: number) => effects.apply('Style', `style:${name}`, crop => stylise(crop, name), clamp01(percent / 100));
	const showCustom	= (c: CustomStyle, index: number, scale: number) => effects.preview(`custom:${index}:${scale}`, crop => styleFrom(crop, c.image, scale / 100));
	const applyCustom	= (c: CustomStyle, index: number, scale: number) => effects.apply('Style', `custom:${index}:${scale}`, crop => styleFrom(crop, c.image, scale / 100));

	const addStyle: ToolOperation = {
		id:		'addStyle',
		run:	() => {
			clipboardPicture().then(image => {
				if (image)
					customs.push({name: 'Clipboard', image, scale: 100, face: `<img src="${thumbnail(image, 40).toDataURL()}" style="width:100%;height:100%;object-fit:cover;border-radius:2px">`});
				else
					postMessage({command: 'error', message: 'There is no picture on the clipboard to take a style from.'});
			});
			return true;
		},
	};

	const item: CascadeItem = {
		id:			'style',
		face:		() => svgFace(menuIcons.style),
		caption:	() => `Style: ${choice} (click to apply; the first use fetches a neural network, and takes a moment)`,
		select:		() => (apply(choice, strength), true),
		// each style is its own strength control: scrolled over or dragged along its presets it takes the strength, clicked it applies
		children:	() => [
			...objectMap(styles, (name): CascadeItem => sliderItem({
				main: {
					id:			`style:${name}`,
					face:		() => imgFace(`assets/${name}.png`),
					select:		() => { choice = name; apply(name, strength); return true; },
				},
				label: name, caption: `${name} strength`, min: 0, max: 100,
				get:	() => strength, set: v => { strength = v; },
				preview: v => {
					if (v === undefined) {
						effects.end();
					} else {
						choice = name;
						show(name, v);
					}
				},
				markers: 5,
			})),
			// the styles taken from pictures, each of which the wheel makes finer or bolder, and then where more can come from
			...customs.map((c, index): CascadeItem => valueItem({
				main: {
					id:			`custom:${index}`,
					face:		() => c.face,
					caption:	() => `${c.name}: a style from that picture, its marks as big as they are at ${c.scale}% of this one's size (scroll or drag for finer or bolder, click to apply)`,
					select:		() => (applyCustom(c, index, c.scale), true),
				},
				children:		n => ({
					id:			`${n}%`,
					face:		() => valueFace('', `${n}%`),
					caption:	() => `${c.name} with its marks as big as at ${n}% (${n < 100 ? 'finer' : n > 100 ? 'bolder' : 'as it is'})`,
				}),
				label:	'%',
				caption: `${c.name}: its marks as big as at`,
				min:	10, max: 400,
				get:	() => c.scale, set: v => { c.scale = v; },
				preview: v => v === undefined ? effects.end() : showCustom(c, index, v),
				step:	multiplicativeStep(), presets: scalePresets,
			})),
			{
				id:			'addStyle',
				face:		() => svgFace(menuIcons.styleAdd),
				caption:	() => 'Custom style: take a style from the picture on the clipboard (copy a layer, or a picture opened here, to put it there; the first use fetches a neural network, and takes a moment)',
				select:		() => addStyle.run(undefined),
			},
		],
	};

	return [
		{
			id:		'style',
			menu:	() => item,
			run:	(params, arg) => {
				const name = (arg ?? choice) as Style;
				if (!(name in styles))
					return false;
				apply(name, numbers(params, 'strength')?.strength ?? 100);
				return true;
			},
			forget:	() => effects.forget()
		},
		{
			id:		'custom',
			run:	(params, arg) => {
				const index = Number(arg), c = customs[index];
				if (!c)
					return false;
				applyCustom(c, index, numbers(params, 'scale')?.scale ?? c.scale);
				return true;
			},
			forget:	() => effects.forget()
		},
		addStyle,
	];
}

// the selection modifiers: each clicked applies (and a preset chosen applies at it), and each shows what the selection would become while
// it (or a preset) is pointed at
function SelectionModify(painter: PainterInterface): ToolOperation<{by: number}>[] {
	const values = {growSelection: 4, shrinkSelection: 4, borderSelection: 4, smoothSelection: 4, featherSelection: 8};

	// a mask (one value a pixel, 0..255, zero beyond its edges) blurred in place, on the GPU, as bytes (which a selection's coverage
	// is, and which can be drawn into where floats cannot); left as it is where there is no GPU
	const maskBlur = async (f: Float32Array, width: number, height: number, sigma: number) => {
		const image = Pixels(Uint8ClampedArray.from(f), width, height, 1), {passes, reach} = blurPasses(true, sigma, 'zero');
		const blurred = shade(canvas3d, await shader('blur'), image, imageRect(image), passes, reach);
		if (blurred)
			f.set(blurred.data);
	}

	const tool = (op: keyof typeof values, label: string, icon: string, modify: (sel: Selection, size: float2, by: number) => Selection | undefined | Promise<Selection | undefined>): ToolOperation<{by: number}> => {
		const value		= bind(values, op);
		const modified	= (by: number) => painter.selection && modify(painter.selection, painter.size, by);

		const run		= async (params: {by: number} | undefined) => {
			const p = numbers(params, 'by');
			if (!p || !painter.selection)
				return false;
			painter.select(await modified(p.by), label);
			return true;
		};
		const menu = valueItem({
			main: {
				id:			op,
				face:		() => svgFace(icon),
				caption:	() => `${label} by ${value.get()} px (scroll or drag to change)`,
				select:		() => run({by: value.get()}),
			},
			label: 'px', caption: `${label} by`, min: 1, max: 200,
			...value,
			preview: v => painter.setPreviewSelection(v === undefined ? undefined : modified(v)),
			step: multiplicativeStep(), presets: [1, 2, 4, 8, 16, 32, 64, 128],
		});
		return {id: op, menu: () => painter.selection ? menu : undefined, run};
	};

	return [
		tool('growSelection',	 'Grow Selection',
			'<rect x="5.5" y="5.5" width="5" height="5"/><rect x="1.5" y="1.5" width="13" height="13" stroke-dasharray="2 1.5"/>',
			(sel, size, by) => sel.reshape(by, size, s => clamp01(by - s + 0.5))
		),
		tool('shrinkSelection',	 'Shrink Selection',
			'<rect x="1.5" y="1.5" width="13" height="13"/><rect x="5.5" y="5.5" width="5" height="5" stroke-dasharray="2 1.5"/>',
			(sel, size, by) => sel.reshape(-by, size, s => clamp01(-by - s + 0.5))
		),
		tool('borderSelection',	 'Border Selection',
			'<rect x="2.5" y="2.5" width="11" height="11"/><rect x="5.5" y="5.5" width="5" height="5"/>',
			(sel, size, by) => sel.reshape(Math.ceil(by / 2), size, s => clamp01(by / 2 - Math.abs(s) + 0.5))
		),
		tool('smoothSelection',	 'Smooth Selection',
			'<path d="M2.5 11c3 0 2-6 5.500-6s2.500 6 5.500 6" stroke-dasharray="2 1.5"/>',
			async (sel, size, by) =>  {
				if (by <= 0)
					return sel;
				const pad = Math.ceil(by * 2) + 1;
				const box = sel.padded(pad, size);
				const {width, height, mask} = box, f = new Float32Array(width * height);
				for (let i = 0; i < f.length; i++)
					f[i] = mask![i];
				await maskBlur(f, width, height, by / 2);
				return Selection.fromFunc(box, i => ((f[i] - 127.5) / 255 * 4 + 0.5) * 255);
			}
		),
		tool('featherSelection', 'Feather Selection',
			'<rect x="4.5" y="4.5" width="7" height="7" stroke-dasharray="1 1.5"/><rect x="2.5" y="2.5" width="11" height="11" stroke-dasharray="1 3" opacity=".6"/>',
			async (sel, size, by) => {
				if (by <= 0)
					return sel;
				const pad	= Math.ceil(by * 1.5) + 1;
				const box	= sel.padded(pad, size);
				const {width, height, mask} = box, f = new Float32Array(width * height);
				for (let i = 0; i < f.length; i++)
					f[i] = mask![i];
				await maskBlur(f, width, height, by / 2);
				return Selection.fromFunc(box, i => f[i]);
			}
		),
	];
}

//-----------------------------------------------------------------------------
// operations: one undoable change to an image
//-----------------------------------------------------------------------------

export const TILE = 64;

// The image is changed in tiles, and the first time a tile is touched its original pixels are kept. That is what undo needs,
// and it also lets a stroke be correct where it overlaps itself: every pixel is worked out from its original value and
// the greatest coverage the stroke has given it, so a translucent stroke is no darker where it crosses itself. And a preview
// (a line being dragged out) is `reset` and drawn again.

class Tile<T extends PixelStorage> extends float2.extent {
	before:	T;					// the original pixels, packed
	cover:	Float32Array;		// the greatest coverage so far, per pixel
	constructor(image: Pixels<1 | 4, T>, r: float2.extent) {
		super(r.min, r.max.min(float2(image.width, image.height)));
		// packed at the width of the tile as it falls on the image, which is less than TILE at the right and bottom edges
		this.before = readRect(image, this);
		const {x: w, y: h} = this.size();
		this.cover = new Float32Array(w * h);
	 }
}

class PatchTile<T extends PixelStorage> extends float2.extent {
	before:	T;	// the original pixels, packed
	constructor(tile: Tile<T>, public after:T) {
		super(tile.min, tile.max);
		this.before = tile.before;
	}
}

function applyPatchTiles<T extends PixelStorage>(image: Pixels<1 | 4, T>, tiles: PatchTile<T>[], which: 'before' | 'after') {
	let dirty: float2.extent | undefined;
	for (const t of tiles) {
		writeRect(image, t, t[which]);
		dirty = unionRect(dirty, t);
	}
	return dirty;
}

export class Tiles<T extends PixelStorage> {
	protected tiles = new Map<number, Tile<T>>();
	protected dirty: float2.extent | undefined;

	constructor(readonly image: Pixels<1 | 4, T>) {}

	protected tile(x: number, y: number) {
		const tx	= Math.floor(x / TILE), ty = Math.floor(y / TILE);
		const key	= ty * 65536 + tx;
		let t = this.tiles.get(key);
		if (!t) {
			t = new Tile<T>(this.image, new float2.extent(float2(tx, ty).scale(TILE), float2(tx + 1, ty + 1).scale(TILE)));
			this.tiles.set(key, t);
		}
		return t;
	}

	// the area changed since the last call
	take() {
		const r = this.dirty;
		this.dirty = undefined;
		return r;
	}
	// back to the original, to draw again
	reset() {
		for (const t of this.tiles.values()) {
			writeRect(this.image, t, t.before);
			t.cover.fill(0);
			// a copy: a pixel put afterwards grows the dirty area in place, and it must not be the tile that does
			this.dirty = (this.dirty ?? t).union(t);
		}
	}
	corrupt(x: number, y: number) {
		const p = this.dirty;
		if (!p)
			this.dirty = new float2.extent(float2(x, y), float2(x + 1, y + 1));
		else {
			// in place, as this is done for every pixel
			p.min.x = Math.min(p.min.x, x);
			p.min.y = Math.min(p.min.y, y);
			p.max.x = Math.max(p.max.x, x + 1);
			p.max.y = Math.max(p.max.y, y + 1);
		}
	}

	// what changed, to undo or redo; nothing if nothing did
	commit(): PatchTile<T>[] {
		const tiles: PatchTile<T>[] = [];
		for (const t of this.tiles.values()) {
			const after = readRect(this.image, t);
			if (after.some((v, i) => v !== t.before[i]))
				tiles.push(new PatchTile(t, after));
		}
		return tiles;
	}
}

// A pixel of an image as RGBA in the image's own units, `max` its full (255 for bytes, 1 for floats, which may go beyond): a grey one's
// grey in each, and opaque; and put back
function loadPixel(data: PixelStorage, i: number, grey: boolean, max: number): RGBA {
	return grey ? RGBA(data[i], data[i], data[i], max) : loadRGBA(data, i * 4);
}
function savePixel(data: PixelStorage, i: number, grey: boolean, c: RGBA) {
	if (grey)
		data[i] = c.r;
	else
		saveRGBA(data, i * 4, c);
}
// an image's pixel, if it is on it
function pixelAt(image: Pixels, x: number, y: number) {
	if (x >= 0 && y >= 0 && x < image.width && y < image.height)
		return loadPixel(image.data, y * image.width + x, image.channels === 1, sampleMax(image));
}
// (bytes are rounded as they always were; floats are kept as they are)
const same = (v: number) => v;
const rounding = (max: number) => max === 255 ? Math.round : same;

abstract class Operation extends Tiles<PixelStorage> {
	shape: Shape;
	readonly grey: boolean;			// the image is of one channel
	readonly max: number;			// what full is in it
	constructor(region: Region) {
		super(region.image);
		this.shape	= region;
		this.grey	= region.image.channels === 1;
		this.max	= sampleMax(region.image);
	}

	bounds(): float2.extent {
		return this.shape;
	}
	put(x: number, y: number, c: number) {
		const {width, height, data} = this.image;
		if (x < 0 || y < 0 || x >= width || y >= height)
			return;

		c *= this.shape.at(x, y) / 255;

		const t		= this.tile(x, y);
		const i		= (y - t.min.y) * (t.max.x - t.min.x) + (x - t.min.x);

		if (c > t.cover[i]) {
			t.cover[i]	= c;
			const res	= this.tileput(loadPixel(t.before, i, this.grey, this.max), x, y, c);
			if (res) {
				savePixel(data, y * width + x, this.grey, res);
				this.corrupt(x, y);
			}
		}
	}

	putDirect(x: number, y: number, c: number, col: RGBA) {
		const {width, height, data} = this.image;
		if (x < 0 || y < 0 || x >= width || y >= height)
			return;
		
		this.tile(x, y);
		const i = y * width + x;
		savePixel(data, i, this.grey, mixRGBA(loadPixel(data, i, this.grey, this.max), col, c));
		this.corrupt(x, y);
	}

	abstract tileput(before: RGBA, x: number, y: number, c: number): RGBA | undefined;

	// What put does for every pixel of `area` (at full coverage, the selection's coverage the weight of each): all at once, as it is for
	// a filter of a whole picture. The pixel is the picture's, as put has it
	fill(area: float2.extent = this.bounds()) {
		const {width, height, data: d} = this.image;
		const a = area.intersect(imageRect({width, height}));
		if (a.empty())
			return;

		for (let ty = Math.floor(a.min.y / TILE); ty * TILE < a.max.y; ty++) {
			for (let tx = Math.floor(a.min.x / TILE); tx * TILE < a.max.x; tx++) {
				const t = this.tile(tx * TILE, ty * TILE), tw = t.max.x - t.min.x, b = t.before, cover = t.cover;
				const x0 = Math.max(a.min.x, t.min.x), x1 = Math.min(a.max.x, t.max.x);
				const y0 = Math.max(a.min.y, t.min.y), y1 = Math.min(a.max.y, t.max.y);
				for (let y = y0; y < y1; y++) {
					for (let x = x0; x < x1; x++) {
						const c = this.shape.at(x, y) / 255, i = (y - t.min.y) * tw + (x - t.min.x);
						if (c <= 0 || c <= cover[i])
							continue;
						const res	= this.tileput(loadPixel(b, i, this.grey, this.max), x, y, c);
						if (res) {
							cover[i]	= c;
							savePixel(d, y * width + x, this.grey, res);
						}
					}
				}
			}
		}
		this.dirty = unionRect(this.dirty, a);
	}

}
// `colour` over a pixel at coverage c, both in the image's units (`max` full)
function paint(before: RGBA, c: number, colour: RGBA, max: number) {
	const q		= rounding(max);
	const a		= c * colour.a / max;
	const dstA	= before.a / max;
	const outA	= a + dstA * (1 - a);
	if (outA > 0) {
		const w = dstA * (1 - a);
		before.r = q((colour.r * a + before.r * w) / outA);
		before.g = q((colour.g * a + before.g * w) / outA);
		before.b = q((colour.b * a + before.b * w) / outA);
	}
	before.a = q(outA * max);
	return before;
}

function erase(before: RGBA, c: number, max: number) {
	return {...before, a: rounding(max)(before.a * (1 - c))};
}

class OperationPaint extends Operation {
	constructor(region: Region, public colour: RGBA, public opacity: number) { super(region); }
	// give a pixel coverage `c` (0..1) of `colour`; a pixel only ever gains coverage until the operation is reset
	tileput(before: RGBA, x: number, y: number, c: number) {
		return paint(before, c * this.opacity, this.colour, this.max);
	}
}

// (a picture of one channel has no transparency: what is erased there becomes the background)
class OperationErase extends Operation {
	constructor(region: Region, public opacity = 1, public background?: RGBA) { super(region); }
	tileput(before: RGBA, x: number, y: number, c: number) {
		return this.grey && this.background ? paint(before, c * this.opacity, this.background, this.max) : erase(before, c * this.opacity, this.max);
	}
}


class OperationReplace extends Operation {
	constructor(region: Region, public from: Pixels = Pixels(new Uint8ClampedArray(4), 1, 1, 4), public strength = 1) { super(region); }

	// where `from`'s corner is in the picture: the area it was made for, which fill is given
	private origin = float2(0, 0);

	fill(area: float2.extent = this.bounds()) {
		this.origin = area.min;
		super.fill(area);
	}

	at(x: number, y: number) {
		return loadPixel(this.from.data, (y - this.origin.y) * this.from.width + (x - this.origin.x), this.grey, this.max);
	}

	tileput(before: RGBA, x: number, y: number, c: number): RGBA {
		c *= this.strength;
		const s = this.at(x, y), q = rounding(this.max);
		return c === 1 ? s : {
			r: q(before.r + (s.r - before.r) * c),
			g: q(before.g + (s.g - before.g) * c),
			b: q(before.b + (s.b - before.b) * c),
			a: q(before.a + (s.a - before.a) * c),
		};
	}

}
class OperationComputed extends Operation {
	constructor(region: Region, public f: (x: number, y: number) => RGBA | undefined, public opacity = 1) { super(region); }
	tileput(before: RGBA, x: number, y: number, c: number) {
		const colour	= this.f(x, y);
		return colour && paint(before, c * this.opacity, colour, this.max);
	}
}

// An operation whose tools change pixels where they pass, not once each: the first touch of a tile keeps its original pixels for undo,
// and what is written after that is the tool's own
class OperationDirect extends Operation {
	tileput(before: RGBA): RGBA | undefined { return before; }

	// the weight the selection gives a pixel (0 outside the picture), and the pixel's tile kept for undo when there is any.
	// Unlike coverage, it can be asked again of the same pixel: these tools change a pixel more than once in a stroke
	weight(x: number, y: number, c: number) {
		if (x < 0 || y < 0 || x >= this.image.width || y >= this.image.height)
			return 0;
		const w = c * this.shape.at(x, y) / 255;
		if (w > 0)
			this.tile(x, y);
		return w;
	}
}

// Smudging: a colour is carried (as premultiplied floats, over a square the size of the brush) and laid down in dabs along the path,
// taking up what it passes over
function smudger(op: OperationDirect, start: float2, size: number, hardness: number, strength: number) {
	const {width, height, data} = op.image, {grey, max} = op;
	const r		= size / 2, n = Math.ceil(size) + 2, f = Math.max(r * (1 - hardness), 1);
	const carry = new Float32Array(n * n * 4);

	const pick = (cx: number, cy: number) => {
		const x0 = Math.floor(cx - n / 2), y0 = Math.floor(cy - n / 2);
		for (let j = 0; j < n; j++) {
			for (let i = 0; i < n; i++) {
				const x = clamp(x0 + i, 0, width - 1);
				const y = clamp(y0 + j, 0, height - 1);
				saveRGBA(carry, (j * n + i) * 4, mulAlpha(loadPixel(data, y * width + x, grey, max), max));
			}
		}
	};
	pick(start.x, start.y);

	const dab = (cx: number, cy: number) => {
		const x0 = Math.floor(cx - n / 2), y0 = Math.floor(cy - n / 2);
		for (let j = 0; j < n; j++) {
			for (let i = 0; i < n; i++) {
				const x = x0 + i, y = y0 + j;
				const c0 	= clamp01((r + 0.5 - Math.hypot(x + 0.5 - cx, y + 0.5 - cy)) / f);
				const c		= (f > 1 ? smooth(c0) : c0) * strength;
				const cover = op.weight(x, y, c);
				if (!cover)
					continue;

				const k = (j * n + i) * 4, o = y * width + x;

				// (the pixel moves toward the carried colour, the carried colour toward the pixel)
				const carryCol	= loadRGBA(carry, k);
				const dataCol	= mulAlpha(loadPixel(data, o, grey, max), max);

				saveRGBA(carry, k, mixRGBA(carryCol, dataCol, (1 - strength) * c));
				savePixel(data, o, grey, divAlpha(mixRGBA(dataCol, carryCol, cover), max));
				op.corrupt(x, y);
			}
		}
	};
	return (a: float2, b: float2) => {
		const d = b.sub(a), len = d.len(), step = Math.max(1, size / 8), steps = Math.max(1, Math.ceil(len / step));
		for (let i = 1; i <= steps; i++) {
			const p = a.add(d.scale(i / steps));
			dab(p.x, p.y);
			// (the carried square follows the brush: it is the dab's own, so only the picked-up colour is kept and not where it came from)
		}
	};
}

// Liquify's forward warp: a displacement for each pixel, grown as the brush pushes (more at the centre), and the picture shown as the
// original resampled where each pixel's displacement says it came from

function pusher(op: OperationDirect, size: number, strength: number) {
	const {width, height} = op.image, {grey, max} = op;
	const orig = op.image.data.slice();
	const disp = new Map<number, {x: number, y: number}>();		// (only where it has been pushed)
	const r = size / 2;

	const sample = (x: number, y: number): RGBA => {
		const fx = x - 0.5, fy = y - 0.5, x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0;
		let acc = RGBA(0,0,0,0);
		for (let j = 0; j < 2; j++)
			for (let i = 0; i < 2; i++) {
				const xx = clamp(x0 + i, 0, width - 1), yy = clamp(y0 + j, 0, height - 1);
				const w = (i ? tx : 1 - tx) * (j ? ty : 1 - ty);
				const c = loadPixel(orig, yy * width + xx, grey, max);
				const a = c.a / max * w;
				acc.r += c.r * a;
				acc.g += c.g * a;
				acc.b += c.b * a;
				acc.a += c.a * w;
			}
		return divAlpha(acc, max);
	};
	
	return (a: float2, b: float2) => {
		const d = b.sub(a);
		if (d.lensq() === 0)
			return;
		const x0 = Math.max(0, Math.floor(b.x - r)), x1 = Math.min(width, Math.ceil(b.x + r)), y0 = Math.max(0, Math.floor(b.y - r)), y1 = Math.min(height, Math.ceil(b.y + r));
		for (let y = y0; y < y1; y++)
			for (let x = x0; x < x1; x++) {
				const dist = Math.hypot(x + 0.5 - b.x, y + 0.5 - b.y);
				if (dist >= r)
					continue;
				const cover = op.weight(x, y, 1);
				if (!cover)
					continue;
				// (in numbers, not vectors, as this is done for every pixel)
				const w = smooth(1 - dist / r) * strength, key = y * width + x;
				let v = disp.get(key);
				if (!v)
					disp.set(key, v = {x: 0, y: 0});
				v.x += d.x * w;
				v.y += d.y * w;
				op.putDirect(x, y, cover, sample(x + 0.5 - v.x, y + 0.5 - v.y));
			}
	};
}

// The healing brush's colour for a pixel: the source's detail (what is left of it when its low frequencies are taken off) on the
// target's low frequencies, so texture is copied and tone is not. `offset` is how far the source is from where it paints.
// (in the image's units: bytes are clamped as they are stored)
function healWith(targetLow: Pixels, source: Pixels, sourceLow: Pixels, offset: float2) {
	return (x: number, y: number): RGBA | undefined => {
		const sx = x + offset.x, sy = y + offset.y;
		const s	= pixelAt(source, sx, sy), sl = pixelAt(sourceLow, sx, sy), tl = pixelAt(targetLow, x, y);
		if (s && sl && tl)
			return RGBA(tl.r + s.r - sl.r, tl.g + s.g - sl.g, tl.b + s.b - sl.b, s.a);
	};
}

//-----------------------------------------------------------------------------
// brush and pencil
//-----------------------------------------------------------------------------

function smooth(c: number) {
	return c * c * (3 - 2 * c);
}

// A soft round brush dragged from one point to the next: coverage depends only on the distance from the segment, so
// a stroke is even however the pointer moved. Hardness 1 is a hard edge (still antialiased); less than that fades
// from that fraction of the radius. It paints the operation's colour, or each pixel the colour `colour` gives it (none where
// it gives none).
function brushSegment(op: Operation, p0: float2, p1: float2, size: number, hardness: number) {
	const r		= size / 2;
	const f		= Math.max(r * (1 - hardness), 1);
	const reach	= r + 1;
	const d		= p1.sub(p0), len2 = d.lensq();
	const a		= roundOut(new float2.extent(p0.min(p1), p0.max(p1)).grow(float2(reach, reach))).intersect(op.bounds());

	// (in numbers, not vectors, as this is done for every pixel)
	const {x: x0, y: y0} = p0, {x: dx, y: dy} = d;
	for (let y = a.min.y; y < a.max.y; y++) {
		const py = y + 0.5 - y0;
		for (let x = a.min.x; x < a.max.x; x++) {
			// the distance of the pixel's centre from the segment
			const px = x + 0.5 - x0;
			const t	 = len2 > 0 ? clamp01((px * dx + py * dy) / len2) : 0;
			const ex = px - dx * t, ey = py - dy * t;
			const c	 = clamp01((r + 0.5 - Math.sqrt(ex * ex + ey * ey)) / f);
			op.put(x, y, f > 1 ? smooth(c) : c);
		}
	}
}

// A hard, unantialiased square-ish dot of `size` pixels at every pixel the line from one point to the next passes through
function pencilSegment(op: Operation, p0: float2, p1: float2, size: number) {
	const r		= size / 2;
	const r2	= (r + 1e-6) * (r + 1e-6);
	const odd	= Math.round(size) % 2 === 1;
	// the dot's centre is a pixel's centre for an odd size, a pixel corner for an even one (in numbers, not vectors, as this is
	// done for every pixel)
	const dot = (cx: number, cy: number) => {
		for (let y = Math.floor(cy - r); y <= Math.ceil(cy + r); y++) {
			const dy = y + 0.5 - cy, dy2 = dy * dy;
			for (let x = Math.floor(cx - r); x <= Math.ceil(cx + r); x++) {
				const dx = x + 0.5 - cx;
				if (dx * dx + dy2 <= r2)
					op.put(x, y, 1);
			}
		}
	};

	// Bresenham over the pixels
	let ix = Math.floor(p0.x), iy = Math.floor(p0.y);
	const ex = Math.floor(p1.x), ey = Math.floor(p1.y);
	const dx = Math.abs(ex - ix), dy = -Math.abs(ey - iy);
	const sx = ix < ex ? 1 : -1, sy = iy < ey ? 1 : -1;
	let err = dx + dy;
	for (;;) {
		dot(odd ? ix + 0.5 : ix + 1, odd ? iy + 0.5 : iy + 1);
		if (ix === ex && iy === ey)
			break;
		const e2 = 2 * err;
		if (e2 >= dy) {
			err += dy;
			ix += sx;
		}
		if (e2 <= dx) {
			err += dx;
			iy += sy;
		}
	}
}

//-----------------------------------------------------------------------------
// shapes
//-----------------------------------------------------------------------------

// how much of the pixel starting at p lies in [a, b)
const overlap = (p: number, a: number, b: number) => clamp01(Math.min(p + 1, b) - Math.max(p, a));


// coverage of the pixel at (px, py) by an ellipse, from an approximation to the distance to its edge

function ellipseCover(cx: number, cy: number, rx: number, ry: number) {
	if (rx <= 0 || ry <= 0)
		return (px: number, py: number) => 0;
	return (px: number, py: number) => {
		const dx = px + 0.5 - cx, dy = py + 0.5 - cy;
		const k0 = Math.hypot(dx / rx, dy / ry);
		const k1 = Math.hypot(dx / (rx * rx), dy / (ry * ry));
		return clamp01(0.5 - (k1 === 0 ? -Math.min(rx, ry) : k0 * (k0 - 1) / k1));
	};
}

function rectCover(cx: number, cy: number, rx: number, ry: number) {
	return (px: number, py: number) => overlap(px, cx - rx, cx + rx) * overlap(py, cy - ry, cy + ry);
}
