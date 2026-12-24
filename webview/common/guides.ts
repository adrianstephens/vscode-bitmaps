// Guides: lines right across a view at a place along one of its rulers (a horizontal one at a y, a vertical one at an x), which are
// made by a press on a strip of the view's grid (the top one's are vertical), moved by dragging them or their marks on the strip that
// measures them, and gone when let go on a strip or out of the view. A right click on a strip brings up what can be done with guides
// there: one at that place, in the middle, dividing the view, round what is selected, cleared; the guide whose mark it is on, to move
// by the wheel or delete; and whether guides are shown, locked and snapped to.
//
// All of guides is here: what they are, the grid and its strips (laid out, and drawn on a canvas), the rules for making, moving and deleting
// them, their menu, and the snapping to them. A `Guides` is only the guides and their settings, so that the editors over one picture or
// drawing share them (the font's outline and colour editors, the bitmap and the shape editor over it): each call is given the view it
// is made in (a `GuideView`), which is what an editor says of itself. What an edit of them is (a step of a history, a change to a file)
// is the guides' `edit`, which whatever has them sets.
//
// A guide can be a band, with two edges (a font's stem hint, or one of its alignment zones): each edge is taken hold of and moved on its
// own, or the whole band with Alt, and each is snapped to. A `Guides` of bands is named for what they are, which its menus call them.

import { float2 } from '@isopodlabs/maths/vector';
import type { Drag } from './navigate.js';
import { type CascadeItem, svgFace, valueFace, valueItem, toggleItem } from './cascade.js';

// A line right across a view at a place along one of its rulers: a horizontal one at a y, a vertical one at an x (in the world's units, y down).
export interface Guide {
	at:			number;
	horizontal:	boolean;
	width?:		number;				// a band, from `at` to `at` + width
	edge?:		'low' | 'high';		// a band that stands for one of its edges alone (a ghost stem): the edge at `at`, or at its other end
}

export type Strip	= 'top' | 'left';

/** A view that guides are in, as it is now. A place `p` in the world (the units the guides are in: the picture's pixels, or the
 *  drawing's units) is at p * s + t in the view, whose units are window (CSS) pixels. */
export interface GuideView {
	t:			float2;
	s:			number;
	size:		float2;					// how far the view goes across and down
	grid:		boolean;				// the grid is shown, and with it the strips
	hug?:		boolean;				// the strips hug area() (kept in the view when an edge is off it), with the grid over it only; else they are on the view's edges, over all of it
	step:		number;					// what a guide put somewhere is rounded to
	least?:		number;					// the grid is no finer than this
	yUp?:		boolean;				// the left strip numbers y going up (a font's), as do the menu's places
	area():		float2.extent | undefined;	// what the guides across a strip divide (the picture, or the drawing)
	edges?():	{box: float2.extent, name: string} | undefined;	// what guides can be put round (the selection, or an outline), and what to call it
	pointOf(e: MouseEvent): float2;		// the point of the view an event is at
//	redraw():	void;					// the guides (or whether they can be taken hold of) have changed
}

// a place as a strip numbers it, from where it is (and back: it is its own inverse)
function shownAt(yUp: boolean | undefined, horizontal: boolean) {
	return (v: number) => clean(horizontal && yUp ? -v : v) || 0;
}

// a point of the view, as a guide one way: rounded to what they are put at as the view says, or with Shift to the grid's lines
function place(view: GuideView, sp: float2, horizontal: boolean, shift = false): Guide {
	const step	= shift ? gridSpacing(view.s, 12, view.least ?? 0).step : view.step;
	const at	= (horizontal ? sp.y - view.t.y : sp.x - view.t.x) / view.s;
	return {at: clean(Math.round(at / step) * step), horizontal};
}

const NEAR		= 4;		// how near (in window pixels) the pointer is to be to a guide, or its mark, to take hold of it
const SNAP		= 6;		// how near (in window pixels) what is being drawn or moved is to be to a guide to go to it
const DIVISIONS	= [3, 4, 5, 6, 8, 10, 12];
const TOP		= 15;		// how deep the top strip is
const MARK		= 5;		// how wide a guide's mark is, each side of it

const icons = {
	guide:		'<path d="M6 1.5v13"/><path d="M10 5h4M12 3v4"/>',
//	centre:		'<rect x="2.5" y="2.5" width="11" height="11"/><path d="M8 1v14"/>',
	divide:		'<rect x="2.5" y="2.5" width="11" height="11"/><path d="M6.2 1v14M9.8 1v14"/>',
	selection:	'<rect x="4.5" y="4.5" width="7" height="7" stroke-dasharray="2 1.5"/><path d="M4.5 1v14M11.5 1v14"/>',
	clear:		'<path d="M6 1.5v13"/><path d="M10 4l4 4M14 4l-4 4"/>',
	clearAll:	'<path d="M4 1.5v13M1.5 4h13"/><path d="M10 9l4 4M14 9l-4 4"/>',
	guides:		'<path d="M5 1.5v13M1.5 11h13"/>',
	lock:		'<rect x="3.5" y="7.5" width="9" height="6.5" rx="1"/><path d="M5.5 7.5V5a2.5 2.5 0 0 1 5 0v2.5"/>',
	snap:		'<path d="M3.5 2.5v6a4.5 4.5 0 0 0 9 0v-6h-3v6a1.5 1.5 0 0 1-3 0v-6z"/><path d="M3.5 5h3M9.5 5h3"/>',
};

const clean		= (n: number) => +n.toFixed(4);
const turned	= (body: string, horizontal: boolean) => svgFace(horizontal ? `<g transform="rotate(90 8 8)">${body}</g>` : body);
const cursor	= (horizontal: boolean) => horizontal ? 'row-resize' : 'col-resize';

// The cursor over a strip where a press makes a new guide: the line it makes, with a plus (a vertical one, turned for a horizontal one),
// white under black as the tools' are, its hot spot on the line
const newGuideCursor = (() => {
	const make = (horizontal: boolean) => {
		const glyph	= `<g${horizontal ? ' transform="rotate(90 8 8)"' : ''}><path d="M8 1.5v13" stroke-dasharray="2.5 1.5"/><path d="M11 4.5h4M13 2.5v4"/></g>`;
		const style	= 'fill="none" stroke-linecap="round"';
		const svg	= `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 16 16"><g ${style} stroke="#fff" stroke-width="3">${glyph}</g><g ${style} stroke="#000" stroke-width="1.2">${glyph}</g></svg>`;
		return `url("data:image/svg+xml,${encodeURIComponent(svg)}") 12 12, ${cursor(horizontal)}`;
	};
	const both = [make(false), make(true)];
	return (horizontal: boolean) => both[+horizontal];
})();

//-----------------------------------------------------------------------------
// the grid and its strips
//-----------------------------------------------------------------------------

/** The grid's spacing at a scale (screen pixels to a unit): round numbers, 1, 2, 5 or 10 of a power of ten, at least `gap` pixels apart
 *  (and no finer than `least`), with every `every`th line major. */
export function gridSpacing(scale: number, gap = 12, least = 0) {
	const raw = gap / scale, pow = 10 ** Math.floor(Math.log10(raw));
	const step = Math.max(least, [1, 2, 5, 10].map(k => k * pow).find(v => v >= raw)!);
	return {step, every: Math.round(step / 10 ** Math.floor(Math.log10(step))) === 5 ? 2 : 5};
}

// how wide a strip's number is (its figures, at the size paintOn sets)
const labelWidth = (text: string) => text.length * 5.5;

// A mark of the grid on a strip: a line of it at a place in the world (and across the view), numbered if it is a major one
interface Tick {
	v:			number;
	at:			number;			// where across the view
	major:		boolean;
	label:		string;
}

// the grid and its strips as they are for a view
interface StripLayout {
	step:		number;			// the grid's spacing, and every how many of its lines is a major one
	every:		number;
	range:		float2.extent;	// the part of the world the grid is over (and the strips along), in the world's units
	x:			Tick[];			// the grid's vertical lines (numbered along the top strip)
	y:			Tick[];			// and its horizontal ones (along the left)
	top:		float2.extent;	// the strips, in the view
	left:		float2.extent;
}

/** The grid and strips of a view, if its grid is shown. Hugging its area, the strips are against the area's top and left edges (kept in
 *  the view when an edge is off it) and as long as it is, with the grid over it only; else they are along the view's edges. */
export function stripLayout(view: GuideView): StripLayout | undefined {
	const {t, s, size} = view;
	if (!view.grid || !(s > 0))
		return;
	const {step, every} = gridSpacing(s, 12, view.least ?? 0);
	const seen	= float2.extent.from([float2(-t.x / s, -t.y / s), float2((size.x - t.x) / s, (size.y - t.y) / s)]);
	const area	= view.hug ? view.area() : undefined;
	const range	= area ? seen.intersect(area) : seen;
	const along = (from: number, to: number, at: (v: number) => number, label: (v: number) => string) => {
		const out: Tick[] = [];
		for (let k = Math.ceil(from / step); k <= Math.floor(to / step); k++) {
			const v = clean(k * step), major = k % every === 0;
			out.push({v, at: at(v), major, label: major ? label(v) : ''});
		}
		return out;
	};
	const number = (v: number) => String(clean(v) || 0);
	let x = along(range.min.x, range.max.x, v => v * s + t.x, number);
	let y = along(range.min.y, range.max.y, v => v * s + t.y, v => number(view.yUp ? -v : v));
	const th = TOP, tw = Math.max(18, Math.ceil(Math.max(0, ...y.filter(k => k.major).map(k => labelWidth(k.label)))) + 6);
	let top: float2.extent, left: float2.extent;
	if (area) {
		const ty = Math.max(0, Math.min(size.y - th, t.y - th)), lx = Math.max(0, Math.min(size.x - tw, t.x - tw));
		const sx = (v: number) => Math.round(v * s + t.x), sy = (v: number) => Math.round(v * s + t.y);
		top		= new float2.extent(float2(sx(range.min.x), ty), float2(sx(range.max.x), ty + th));
		left	= new float2.extent(float2(lx, sy(range.min.y)), float2(lx + tw, sy(range.max.y)));
	} else {
		top		= new float2.extent(float2(tw, 0), float2(size.x, th));
		left	= new float2.extent(float2(0, th), float2(tw, size.y));
		x = x.filter(k => k.at >= top.min.x);
		y = y.filter(k => k.at >= left.min.y);
	}
	return {step, every, range, x, y, top, left};
}

/** What the grid, strips and guides are drawn with: a 2D context in the view's units (window pixels), and the colours the CSS of the
 *  canvas gives them (as custom properties, `--insp-<name>`: minor, major, ruler, ruler-edge, ticks, text, and one for each kind of guide,
 *  with `-band` for a band's fill). */
interface Paint {
	ctx:	CanvasRenderingContext2D;
	ink(name: string): string;
	line:	number;							// how wide a hairline is, in the view's units (one device pixel, or a whole number of them)
	at(v: number): number;					// a place across the view, moved to where a hairline there is sharp
}

/** A canvas made the size of a view (in its units, with a pixel to every device pixel) and cleared, to draw on. */
export function paintOn(canvas: HTMLCanvasElement, size: float2): Paint | undefined {
	const ratio = window.devicePixelRatio || 1, w = Math.round(size.x * ratio), h = Math.round(size.y * ratio);
	if (canvas.width !== w)
		canvas.width = w;
	if (canvas.height !== h)
		canvas.height = h;
	const ctx = canvas.getContext('2d');
	if (!ctx || !w || !h)
		return;
	ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
	ctx.clearRect(0, 0, size.x, size.y);

	const css = getComputedStyle(canvas), width = Math.max(1, Math.round(ratio));
	ctx.font			= `9px ${css.fontFamily}`;
	ctx.textBaseline	= 'alphabetic';
	ctx.lineWidth		= width / ratio;
	return {
		ctx,
		ink:	name => css.getPropertyValue(`--insp-${name}`).trim() || 'transparent',
		line:	width / ratio,
		at:		v => (Math.round(v * ratio - width / 2) + width / 2) / ratio,
	};
}

/** The grid's lines over a view (in the view's units), every so many of them major: over its area if the strips hug it. */
export function gridLines(p: Paint, view: GuideView, layout = stripLayout(view)) {
	if (!layout)
		return;
	const {ctx, at} = p, {t, s} = view, {range} = layout;
	const x0 = range.min.x * s + t.x, x1 = range.max.x * s + t.x, y0 = range.min.y * s + t.y, y1 = range.max.y * s + t.y;
	for (const major of [false, true]) {
		ctx.beginPath();
		for (const k of layout.x) {
			if (k.major === major) {
				ctx.moveTo(at(k.at), y0);
				ctx.lineTo(at(k.at), y1);
			}
		}
		for (const k of layout.y) {
			if (k.major === major) {
				ctx.moveTo(x0, at(k.at));
				ctx.lineTo(x1, at(k.at));
			}
		}
		ctx.strokeStyle = p.ink(major ? 'major' : 'minor');
		ctx.stroke();
	}
}


//-----------------------------------------------------------------------------
// the guides
//-----------------------------------------------------------------------------

// A guide with the edge it was taken hold of by (0 for `at`, 1 for a band's other) at `to`: a band's other edge stays where it is,
// unless the whole band is moved, as one that stands for one edge always is
function moved(g: Guide, to: number, edge: number, whole: boolean): Guide {
	if (g.width === undefined)
		return {...g, at: to};
	if (whole || g.edge)
		return {...g, at: to - edge * g.width};
	const other = edge ? g.at : g.at + g.width;
	return {...g, at: Math.min(to, other), width: Math.abs(to - other)};
}


// the edges of a guide: its line, or a band's two; and those that are snapped to (a band that stands for one edge, that one)
const edgesOf	= (g: Guide) => g.width === undefined ? [g.at] : [g.at, g.at + g.width];
const held		= (g: Guide) => g.edge === 'low' ? [g.at] : g.edge === 'high' ? [g.at + g.width!] : edgesOf(g);

/** What an edit of them is: the guides become `list`, with this label (and `key`, if the steps of a value being turned are one edit),
 *  put so with `set` (the view they are edited in is drawn again after). As it is, they are just set; whatever has them makes it a
 *  step of its history, or a change to its file. */
type Edit = (list: readonly Guide[], label: string, key?: string) => void;

export class Guides {
	list:		readonly Guide[] = [];		// (each change makes a new list that is never changed, so a history can keep the one before)

	/** a guide being dragged, and whether letting go would take it away */
	private dragged:	{guide: Guide, away: boolean} | undefined;
	private previewed:	Guide[] = [];		// what a menu item would add, while the pointer is on it
	shown		= true;
	private locked		= false;
	private snapping	= true;

	// (`name` is what the menus and edits call them, and the class they are drawn with is insp-<name>)
	constructor(public edit: Edit = list => this.set(list), readonly name = 'guide') {
	}

	//-------------------------------------------------------------------------
	// state
	//-------------------------------------------------------------------------

	set(list: readonly Guide[]) {
		this.list = list;
	}
	reset(guides: readonly Guide[] = []) {
		this.list		= guides.map(g => ({...g}));
		this.dragged	= undefined;
		this.previewed	= [];
	}

	/** Guides added (those not already there), as an edit. */
	add(redraw: ()=>void, guides: Guide[], label = `New ${this.name}`) {
		const fresh = guides.filter(g => !this.list.some(h => h.horizontal === g.horizontal && h.at === g.at && h.width === g.width));
		if (fresh.length) {
			this.edit([...this.list, ...fresh], label);
			redraw();
		}
	}

	//-------------------------------------------------------------------------
	// drawn (on a canvas, in the view's units)
	//-------------------------------------------------------------------------

	/** The guides right across the view: the one being dragged too (dashed if letting go would take it away), and those a menu item
	 *  would add, dashed. A band is filled between its edges, and the edge that a band standing for the other does not hint is faint. */
	lines(p: Paint, view: GuideView) {
		const {ctx} = p, {x: w, y: h} = view.size;
		const shown	= this.shown ? [...this.list, ...this.dragged && !this.dragged.away ? [this.dragged.guide] : []] : [];
		const away	= [...this.previewed, ...this.dragged?.away ? [this.dragged.guide] : []];
		const stroke = (list: Guide[], edges: (g: Guide) => number[], dash: number[], alpha = 1) => {
			ctx.beginPath();
			for (const g of list) {
				for (const v of edges(g)) {
					const a = p.at(Guides.screenAt(view, g, v));
					ctx.moveTo(g.horizontal ? 0 : a, g.horizontal ? a : 0);
					ctx.lineTo(g.horizontal ? w : a, g.horizontal ? a : h);
				}
			}
			ctx.strokeStyle		= p.ink(this.name);
			ctx.globalAlpha		= alpha;
			ctx.setLineDash(dash);
			ctx.stroke();
			ctx.setLineDash([]);
			ctx.globalAlpha		= 1;
		};
		ctx.fillStyle = p.ink(`${this.name}-band`);
		for (const g of shown) {
			if (g.width !== undefined) {
				const a = Guides.screenAt(view, g), b = Guides.screenAt(view, g, g.at + g.width);
				ctx.fillRect(g.horizontal ? 0 : a, g.horizontal ? a : 0, g.horizontal ? w : b - a, g.horizontal ? b - a : h);
			}
		}
		stroke(shown, held, []);
		stroke(shown, g => edgesOf(g).filter(v => !held(g).includes(v)), [2, 3], 0.6);
		stroke(away, edgesOf, [4, 4]);
	}

	/** The strips, with the grid's ticks and numbers, and the guides across each marked on it (a vertical guide's x on the top one). */
	strips(p: Paint, view: GuideView, layout = stripLayout(view)) {
		if (!layout)
			return;
		const {ctx, at} = p, {top, left} = layout, T = top.max.y, L = left.max.x;
		// (along the view's edges, the top strip takes the corner too)
		const rect = (r: float2.extent) => {
			const {x, y} = r.size();
			ctx.fillStyle = p.ink('ruler');
			ctx.fillRect(r.min.x, r.min.y, x, y);
			ctx.lineWidth = 0.5;
			ctx.strokeStyle = p.ink('ruler-edge');
			ctx.strokeRect(r.min.x, r.min.y, x, y);
			ctx.lineWidth = p.line;
		};
		rect(view.hug ? top : new float2.extent(float2(0, top.min.y), top.max));
		rect(left);

		ctx.beginPath();
		for (const k of layout.x) {
			ctx.moveTo(at(k.at), k.major ? top.min.y : T - 4);
			ctx.lineTo(at(k.at), T);
		}
		for (const k of layout.y) {
			ctx.moveTo(k.major ? left.min.x : L - 4, at(k.at));
			ctx.lineTo(L, at(k.at));
		}
		ctx.strokeStyle = p.ink('ticks');
		ctx.stroke();

		ctx.fillStyle = p.ink('text');
		for (const k of layout.x) {
			if (k.major && k.at + 2 + labelWidth(k.label) <= top.max.x)
				ctx.fillText(k.label, k.at + 2, T - 4);
		}
		for (const k of layout.y) {
			if (k.major && k.at - 11 >= left.min.y)
				ctx.fillText(k.label, left.min.x + 2, k.at - 2);
		}
		this.marks(p, view, layout);
	}

	/** The marks of the guides on the strips that measure them (a vertical guide's x on the top one): triangles pointing into the view. */
	marks(p: Paint, view: GuideView, layout = stripLayout(view)) {
		if (!layout)
			return;
		const {ctx} = p, {top, left} = layout, T = top.max.y, L = left.max.x;
		ctx.beginPath();
		for (const g of [...this.shown ? this.list : [], ...this.dragged ? [this.dragged.guide] : []]) {
			for (const edge of edgesOf(g)) {
				const v = Guides.screenAt(view, g, edge);
				if (g.horizontal ? v >= left.min.y && v <= left.max.y : v >= top.min.x && v <= top.max.x) {
					if (g.horizontal) {
						ctx.moveTo(L, v);
						ctx.lineTo(L - MARK * 1.4, v - MARK);
						ctx.lineTo(L - MARK * 1.4, v + MARK);
					} else {
						ctx.moveTo(v, T);
						ctx.lineTo(v - MARK, T - MARK * 1.4);
						ctx.lineTo(v + MARK, T - MARK * 1.4);
					}
					ctx.closePath();
				}
			}
		}
		ctx.fillStyle = p.ink(this.name);
		ctx.fill();
	}

	//-------------------------------------------------------------------------
	// where things are
	//-------------------------------------------------------------------------

	/** The strip a point of the view is on. */
	static stripAt(view: GuideView, sp: float2): Strip | undefined {
		const layout = stripLayout(view);
		return layout?.top.contains(sp) ? 'top' : layout?.left.contains(sp) ? 'left' : undefined;
	}

	// where a guide (or its edge at `v`) is across the view (a y for a horizontal one)
	static screenAt(view: GuideView, g: Guide, v = g.at) {
		return v * view.s + (g.horizontal ? view.t.y : view.t.x);
	}

	// the guide nearest a point of the view, of those within reach (of one way only, if it says), and which of its edges that is
	private guideAt(view: GuideView, sp: float2, horizontal?: boolean) {
		let best: {guide: Guide, edge: number} | undefined, dist = NEAR;
		for (const g of this.list) {
			edgesOf(g).forEach((v, edge) => {
				const d = Math.abs(Guides.screenAt(view, g, v) - (g.horizontal ? sp.y : sp.x));
				if ((horizontal === undefined || g.horizontal === horizontal) && d <= dist) {
					best = {guide: g, edge};
					dist = d;
				}
			});
		}
		return best;
	}

	//-------------------------------------------------------------------------
	// snapping
	//-------------------------------------------------------------------------

	/** The place of the guide one way that a place (in the world) is near enough in a view to go to, if any and if guides are snapped to. */
	near(view: GuideView, v: number, horizontal: boolean): number | undefined {
		if (!this.snapping)
			return;
		let best: number | undefined, dist = SNAP / view.s;
		for (const g of this.list) {
			for (const at of held(g)) {
				if (g.horizontal === horizontal && Math.abs(at - v) < dist) {
					best = at;
					dist = Math.abs(at - v);
				}
			}
		}
		return best;
	}

	/** A point moved onto the guides near it (each way on its own). */
	snap(view: GuideView, p: float2) {
		return float2(this.near(view, p.x, false) ?? p.x, this.near(view, p.y, true) ?? p.y);
	}

	/** A move of a box, made so that its edges or middle land on the guides near them. */
	snapMove(view: GuideView, d: float2, box: float2.extent) {
		const b = box.translate(d), c = b.centre();
		const way = (at: number[], horizontal: boolean) => {
			let best = 0, dist = Infinity;
			for (const a of at) {
				const g = this.near(view, a, horizontal);
				if (g !== undefined && Math.abs(g - a) < dist) {
					best = g - a;
					dist = Math.abs(best);
				}
			}
			return best;
		};
		return float2(d.x + way([b.min.x, c.x, b.max.x], false), d.y + way([b.min.y, c.y, b.max.y], true));
	}

	//-------------------------------------------------------------------------
	// pointer
	//-------------------------------------------------------------------------

	/** The cursor over a strip: for making a guide there, or for moving the one whose mark it is on. */
	hoverStrip(view: GuideView, sp: float2, create = true): string | undefined {
		const strip = Guides.stripAt(view, sp);
		if (strip) {
			const mark = !this.locked && this.guideAt(view, sp, strip === 'left');
			return mark ? cursor(mark.guide.horizontal)
				: create ? newGuideCursor(strip === 'left')
				: undefined;
		}
	}
	/** The cursor over a guide that a press would take hold of (not when they are locked; whether hidden ones can be is the caller's). */
	hoverGuide(view: GuideView, sp: float2): string | undefined {
		const hit = !this.locked && this.guideAt(view, sp);
		return hit ? cursor(hit.guide.horizontal) : undefined;
	}

	/** A press on a strip: one moved by its mark, or (if `create`) a new guide there, measured by it. (The caller leaves them alone while
	 *  they are hidden.) */
	pressStrip(view: GuideView, redraw: ()=>void, sp: float2, create = true): Drag | undefined {
		const strip = Guides.stripAt(view, sp);
		if (strip) {
			const mark = !this.locked && this.guideAt(view, sp, strip === 'left');
			return mark ? this.drag(view, redraw, mark.guide, mark.guide.horizontal, undefined, mark.edge)
				: create ? this.drag(view, redraw, undefined, strip === 'left', sp)
				: undefined;
		}
	}
	/** A press on a guide, which is taken hold of (not when they are locked; whether hidden ones can be is the caller's). */
	pressGuide(view: GuideView, redraw: ()=>void, sp: float2): Drag | undefined {
		const mark = !this.locked && this.guideAt(view, sp);
		return mark ? this.drag(view, redraw, mark.guide, mark.guide.horizontal, undefined, mark.edge) : undefined;
	}

	// A guide dragged (a band by its edge `edge`): one there is, or a new one from a press on a strip at `from` (a click makes it there).
	// Let go on a strip, or out of the view, it is taken away (or not made). Rounded as the view says, or with Shift, to the grid's lines.
	private drag(view: GuideView, redraw: ()=>void, guide: Guide | undefined, horizontal: boolean, from?: float2, edge = 0): Drag {
		const layout = stripLayout(view);
		const stripAt = (sp: float2) => layout?.top.contains(sp) || layout?.left.contains(sp);

		const before = this.list, rest = before.filter(g => g !== guide);
		const dragged = this.dragged = {guide: guide ? {...guide} : place(view, from!, horizontal), away: false as boolean};
		this.list = rest;
		redraw();
		return {
			move: e => {
				const sp		= view.pointOf(e), {size} = view, to = place(view, sp, horizontal, e.shiftKey);
				dragged.guide	= guide ? moved(guide, to.at, edge, e.altKey) : to;
				dragged.away	= sp.x < 0 || sp.y < 0 || sp.x >= size.x || sp.y >= size.y || !!stripAt(sp);
				redraw();
			},
			end: (_e, didMove) => {
				this.dragged	= undefined;
				this.list		= before;		// (what the edit is from; where it is let go is where the last move put it)
				if (!guide) {
					if (!dragged.away && !before.some(g => g.horizontal === horizontal && g.at === dragged.guide.at))
						this.edit([...before, dragged.guide], `New ${this.name}`);
				} else if (didMove && (dragged.away || guide.at !== dragged.guide.at || guide.width !== dragged.guide.width)) {
					this.edit(dragged.away ? rest : [...rest, dragged.guide], dragged.away ? `Delete ${this.name}` : `Move ${this.name}`);
				}
				redraw();
			},
		};
	}

	//-------------------------------------------------------------------------
	// the menus
	//-------------------------------------------------------------------------

	// (shown while the pointer is on the item)
	private previewing(redraw: ()=>void, guides: () => Guide[]) {
		return (on: boolean) => {
			this.previewed = on ? guides() : [];
			redraw();
		};
	}

	/** A right click on a strip, at a point of it: what can be done with guides across it, there: the guide whose mark it is on (the
	 *  wheel moves it), one there, through the middle of what the view fits, dividing that, round what is selected, and clearing them;
	 *  and whether guides are shown, locked and snapped to. */
	/** A right click on a strip, at a point of it: the guide whose mark it is on (the wheel moves it, or the edge of a band it is), with
	 *  deleting it coming out of it. */
	markItems(view: GuideView, redraw: ()=>void, strip: Strip, sp: float2): CascadeItem[] {
		const horizontal = strip === 'left', mark = this.guideAt(view, sp, horizontal);
		if (!mark)
			return [];
		const axis	= horizontal ? 'y' : 'x', shown = shownAt(view.yUp, horizontal);
		const i		= this.list.indexOf(mark.guide), band = mark.guide.width !== undefined;
		return [{
			...valueItem({
				label: axis, caption: `${horizontal ? 'Horizontal' : 'Vertical'} ${this.name}${band ? ' edge' : ''} at ${axis}`, min: -1e6, max: 1e6, resolution: 0,
				format:	v => String(+v.toFixed(2)),
				get:	() => shown(edgesOf(this.list[i] ?? mark.guide)[mark.edge] ?? 0),
				set:	v => { this.edit(this.list.map((g, j) => j === i ? moved(g, shown(v), mark.edge, false) : g), `Move ${this.name}`, `${this.name} ${i}`); redraw(); },
			}),
			id:			this.name,
			children:	() => [{
				id:			`${this.name}-delete`,
				face:		() => turned(icons.clear, horizontal),
				caption:	() => `Delete this ${this.name}`,
				select:		() => { this.edit(this.list.filter((_, j) => j !== i), `Delete ${this.name}`); redraw(); },
			}],
		}];
	}


	items(view: GuideView, redraw: ()=>void, strip: Strip, sp: float2): CascadeItem[] {
		if (!this.shown)
			return [this.showItem(redraw)];		// (nothing is made while they are hidden, but they can be shown)
		const horizontal = strip === 'left';
		const axis		= horizontal ? 'y' : 'x';
		const kind		= horizontal ? 'Horizontal' : 'Vertical';
		const shown		= shownAt(view.yUp, horizontal);
		const here		= place(view, sp, horizontal).at;
		const area		= view.area();
		const at		= (...ats: number[]) => ats.map(at => ({at: clean(at), horizontal}));
		const items: CascadeItem[] = this.markItems(view, redraw, strip, sp);

		items.push({
			id:			'guide-here',
			face:		() => turned(icons.guide, horizontal),
			caption:	() => `${kind} guide at ${axis} = ${shown(here)}`,
			hover:		this.previewing(redraw, () => at(here)),
			select:		() => { this.add(redraw, at(here)); },
		});
		const lo = area && (horizontal ? area.min.y : area.min.x), size = area && (horizontal ? area.max.y : area.max.x) - lo!;
		if (lo !== undefined && size! > 0) {
			const middle = () => at(lo + size! / 2);
			items.push({
				id:			'guide-divide',
				face:		() => turned(icons.divide, horizontal),
				caption:	() => `${kind} guides dividing the ${horizontal ? 'height' : 'width'} into equal parts`,
				// (without an item of its own for the middle, this is it)
				hover:		this.previewing(redraw, middle),
				select:		() => { this.add(redraw, middle()); },
				children:	() => DIVISIONS.map(n => {
					const parts = () => at(...Array.from({length: n - 1}, (_, k) => lo + (k + 1) * size! / n));
					return {
						id:			`divide-${n}`,
						face:		() => valueFace('', String(n)),
						caption:	() => `${n} equal parts, ${clean(size! / n)} each`,
						hover:		this.previewing(redraw, parts),
						select:		() => { this.add(redraw, parts(), 'New guides'); },
					};
				}),
			});
		}
		const round = view.edges?.();
		if (round) {
			const {box, name} = round;
			const edges = () => horizontal ? at(box.min.y, box.max.y) : at(box.min.x, box.max.x);
			items.push({
				id:			'guide-selection',
				face:		() => turned(icons.selection, horizontal),
				caption:	() => `${kind} guides at the ${name} edges`,
				hover:		this.previewing(redraw, edges),
				select:		() => { this.add(redraw, edges(), 'New guides'); },
			});
		}
		if (this.list.some(g => g.horizontal === horizontal)) {
			items.push({
				id:			'guide-clear',
				face:		() => turned(icons.clear, horizontal),
				caption:	() => `Clear the ${kind.toLowerCase()} guides`,
				select:		() => { this.edit(this.list.filter(g => g.horizontal !== horizontal), 'Clear guides'); redraw(); },
			});
		}
		return [...items, ...this.settings(redraw)];
	}

	private showItem(redraw: ()=>void) {
		return toggleItem({caption: 'Show guides', face: svgFace(icons.guides), get: () => this.shown, set: v => { this.shown = v; redraw(); }, main: {id: 'guides-show'}});
	}
	/** Whether guides are shown, locked and snapped to, and clearing them all (on a strip's menu). */
	settings(redraw: ()=>void): CascadeItem[] {
		return [this.showItem(redraw), ...this.viewItem(redraw).children!()];
	}

	/** The View menu's item for the guides: whether they are shown, with whether they are locked and snapped to, and clearing them all,
	 *  coming out of it. */
	viewItem(redraw: ()=>void): CascadeItem {
		const setting = (set: (v: boolean) => void) => (v: boolean) => { set(v); redraw(); };
		return {
			...this.showItem(redraw),
			id:			'guides',
			children:	() => [
				toggleItem({caption: 'Lock guides', face: svgFace(icons.lock), get: () => this.locked, set: setting(v => this.locked = v), main: {id: 'guides-lock'}}),
				toggleItem({caption: 'Snap to guides', face: svgFace(icons.snap), get: () => this.snapping, set: v => this.snapping = v, main: {id: 'guides-snap'}}),
				...this.list.length ? [{
					id:			'guides-clear',
					face:		() => svgFace(icons.clearAll),
					caption:	() => 'Clear all guides',
					select:		() => { this.edit([], 'Clear guides'); redraw(); },
				}] : [],
			],
		};
	}
}
