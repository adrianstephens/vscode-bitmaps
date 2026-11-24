// Guides: lines right across a view at a place along one of its rulers (a horizontal one at a y, a vertical one at an x), which are
// made by a press on a strip of the view's grid (the top one's are vertical), moved by dragging them or their marks on the strip that
// measures them, and gone when let go on a strip or out of the view. A right click on a strip brings up what can be done with guides
// there: one at that place, in the middle, dividing the view, round what is selected, cleared; the guide whose mark it is on, to move
// by the wheel or delete; and whether guides are shown, locked and snapped to.
//
// All of guides is here: what they are, the grid and its strips (laid out, and drawn as SVG), the rules for making, moving and deleting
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

// the edges of a guide: its line, or a band's two; and those that are snapped to (a band that stands for one edge, that one)
const edgesOf	= (g: Guide) => g.width === undefined ? [g.at] : [g.at, g.at + g.width];
const held		= (g: Guide) => g.edge === 'low' ? [g.at] : g.edge === 'high' ? [g.at + g.width!] : edgesOf(g);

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
	redraw():	void;					// the guides (or whether they can be taken hold of) have changed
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

const num	= (n: number) => +n.toFixed(2);
const clean	= (n: number) => +n.toFixed(4);

// (an icon of vertical lines, turned for horizontal ones)
const turned = (body: string, horizontal: boolean) => svgFace(horizontal ? `<g transform="rotate(90 8 8)">${body}</g>` : body);

const cursor	= (horizontal: boolean) => horizontal ? 'row-resize' : 'col-resize';		// (over a guide, or its mark: it is moved)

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

// how wide a strip's number is (its figures, at the size pathedit.css gives them)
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

/** The grid's lines over a view (as SVG, in the view's units), every so many of them major: over its area if the strips hug it. */
export function gridLines(view: GuideView, layout = stripLayout(view)) {
	if (!layout)
		return '';
	const {t, s} = view, {range} = layout;
	const x0 = num(range.min.x * s + t.x), x1 = num(range.max.x * s + t.x), y0 = num(range.min.y * s + t.y), y1 = num(range.max.y * s + t.y);
	let minor = '', major = '';
	for (const k of layout.x) {
		const d = `M${num(k.at)},${y0}V${y1}`;
		if (k.major)
			major += d;
		else
			minor += d;
	}
	for (const k of layout.y) {
		const d = `M${x0},${num(k.at)}H${x1}`;
		if (k.major)
			major += d;
		else
			minor += d;
	}
	return `<path class="insp-minor" d="${minor}"/><path class="insp-major" d="${major}"/>`;
}


//-----------------------------------------------------------------------------
// the guides
//-----------------------------------------------------------------------------

export class Guides {
	list:		readonly Guide[] = [];		// (each change makes a new list that is never changed, so a history can keep the one before)

	/** What an edit of them is: the guides become `list`, with this label (and `key`, if the steps of a value being turned are one edit),
	 *  put so with `set` (the view they are edited in is drawn again after). As it is, they are just set; whatever has them makes it a
	 *  step of its history, or a change to its file. */
	edit:		(list: readonly Guide[], label: string, key?: string) => void = list => this.set(list);

	/** a guide being dragged, and whether letting go would take it away */
	private dragged:	{guide: Guide, away: boolean} | undefined;
	private previewed:	Guide[] = [];		// what a menu item would add, while the pointer is on it
	private shown		= true;
	private locked		= false;
	private snapping	= true;

	// (`name` is what the menus and edits call them, and the class they are drawn with is insp-<name>)
	constructor(edit?: Guides['edit'], readonly name = 'guide') {
		if (edit)
			this.edit = edit;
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
	// the guides made these, as an edit, in a view
	private change(view: GuideView, list: readonly Guide[], label: string, key?: string) {
		this.edit(list, label, key);
		view.redraw();
	}
	/** Guides added (those not already there), as an edit. */
	add(view: GuideView, guides: Guide[], label = `New ${this.name}`) {
		const fresh = guides.filter(g => !this.list.some(h => h.horizontal === g.horizontal && h.at === g.at && h.width === g.width));
		if (fresh.length)
			this.change(view, [...this.list, ...fresh], label);
	}

	//-------------------------------------------------------------------------
	// drawn (as SVG, in the view's units)
	//-------------------------------------------------------------------------

	/** The guides right across the view: the one being dragged too (dashed if letting go would take it away), and those a menu item
	 *  would add, dashed. A band is filled between its edges, and the edge that a band standing for the other does not hint is faint. */
	lines(view: GuideView) {
		const {x: w, y: h} = view.size, cls = `insp-${this.name}`;
		const line	= (g: Guide, v: number) => {
			const p = num(this.screenAt(view, g, v));
			return g.horizontal ? `M0,${p}H${w}` : `M${p},0V${h}`;
		};
		const path	= (list: Guide[], edges: (g: Guide) => number[]) => list.flatMap(g => edges(g).map(v => line(g, v))).join('');
		const shown	= this.shown ? [...this.list, ...this.dragged && !this.dragged.away ? [this.dragged.guide] : []] : [];
		const away	= [...this.previewed, ...this.dragged?.away ? [this.dragged.guide] : []];
		const fill	= shown.filter(g => g.width !== undefined).map(g => {
			const a = num(this.screenAt(view, g)), b = num(this.screenAt(view, g, g.at + g.width!));
			return g.horizontal ? `M0,${a}H${w}V${b}H0Z` : `M${a},0V${h}H${b}V0Z`;
		}).join('');
		const solid		= path(shown, held);
		const faint		= path(shown, g => edgesOf(g).filter(v => !held(g).includes(v)));
		const dashed	= path(away, edgesOf);
		return (fill ? `<path class="${cls}-band" d="${fill}"/>` : '') + (solid ? `<path class="${cls}" d="${solid}"/>` : '')
			+ (faint ? `<path class="${cls} faint" d="${faint}"/>` : '') + (dashed ? `<path class="${cls} dashed" d="${dashed}"/>` : '');
	}

	/** The strips, with the grid's ticks and numbers, and the guides across each marked on it (a vertical guide's x on the top one). */
	strips(view: GuideView, layout = stripLayout(view)) {
		if (!layout)
			return '';
		const {top, left} = layout, T = top.max.y, L = left.max.x;
		let ticks = '', labels = '';
		for (const k of layout.x) {
			const x = num(k.at);
			ticks += k.major ? `M${x},${top.min.y}V${T}` : `M${x},${T - 4}V${T}`;
			if (k.major && x + 2 + labelWidth(k.label) <= top.max.x)
				labels += `<text x="${x + 2}" y="${T - 4}">${k.label}</text>`;
		}
		for (const k of layout.y) {
			const y = num(k.at);
			ticks += k.major ? `M${left.min.x},${y}H${L}` : `M${L - 4},${y}H${L}`;
			if (k.major && y - 11 >= left.min.y)
				labels += `<text x="${left.min.x + 2}" y="${y - 2}">${k.label}</text>`;
		}
		// (along the view's edges, the top strip takes the corner too)
		const rect = (r: float2.extent) => `<rect class="insp-ruler" x="${r.min.x}" y="${r.min.y}" width="${r.max.x - r.min.x}" height="${r.max.y - r.min.y}"/>`;
		return `<g class="insp-rulers">${rect(view.hug ? top : new float2.extent(float2(0, top.min.y), top.max))}${rect(left)}`
			+ `<path class="insp-ruler-ticks" d="${ticks}"/><g class="insp-ruler-labels">${labels}</g>${this.marks(view, layout)}</g>`;
	}

	/** The marks of the guides on the strips that measure them (a vertical guide's x on the top one): triangles pointing into the view. */
	marks(view: GuideView, layout = stripLayout(view)) {
		if (!layout)
			return '';
		const {top, left} = layout, T = top.max.y, L = left.max.x;
		let marks = '';
		for (const g of [...this.shown ? this.list : [], ...this.dragged ? [this.dragged.guide] : []]) {
			for (const edge of edgesOf(g)) {
				const v = num(this.screenAt(view, g, edge));
				if (g.horizontal ? v >= left.min.y && v <= left.max.y : v >= top.min.x && v <= top.max.x)
					marks += g.horizontal ? `M${L},${v}l${-MARK * 1.4},${-MARK}v${2 * MARK}Z` : `M${v},${T}l${-MARK},${-MARK * 1.4}h${2 * MARK}Z`;
			}
		}
		return marks ? `<path class="insp-${this.name}-mark" d="${marks}"/>` : '';
	}

	//-------------------------------------------------------------------------
	// where things are
	//-------------------------------------------------------------------------

	/** The strip a point of the view is on. */
	stripAt(view: GuideView, sp: float2): Strip | undefined {
		const layout = stripLayout(view);
		return layout?.top.contains(sp) ? 'top' : layout?.left.contains(sp) ? 'left' : undefined;
	}

	// where a guide (or its edge at `v`) is across the view (a y for a horizontal one)
	private screenAt(view: GuideView, g: Guide, v = g.at) {
		return v * view.s + (g.horizontal ? view.t.y : view.t.x);
	}

	// the guide nearest a point of the view, of those within reach (of one way only, if it says), and which of its edges that is
	private guideAt(view: GuideView, sp: float2, horizontal?: boolean) {
		let best: {guide: Guide, edge: number} | undefined, dist = NEAR;
		for (const g of this.list) {
			edgesOf(g).forEach((v, edge) => {
				const d = Math.abs(this.screenAt(view, g, v) - (g.horizontal ? sp.y : sp.x));
				if ((horizontal === undefined || g.horizontal === horizontal) && d <= dist) {
					best = {guide: g, edge};
					dist = d;
				}
			});
		}
		return best;
	}

	// a strip measures where the guides across it are (the top one, vertical guides' x): the guide whose mark a point is on
	private markAt(view: GuideView, strip: Strip, sp: float2) {
		return this.shown ? this.guideAt(view, sp, strip === 'left') : undefined;
	}

	// a point of the view, as a guide one way: rounded to what they are put at as the view says, or with Shift to the grid's lines
	private place(view: GuideView, sp: float2, horizontal: boolean, shift = false): Guide {
		const step	= shift ? gridSpacing(view.s, 12, view.least ?? 0).step : view.step;
		const at	= (horizontal ? sp.y - view.t.y : sp.x - view.t.x) / view.s;
		return {at: clean(Math.round(at / step) * step), horizontal};
	}

	//-------------------------------------------------------------------------
	// snapping
	//-------------------------------------------------------------------------

	/** The place of the guide one way that a place (in the world) is near enough in a view to go to, if any and if guides are snapped to. */
	near(view: GuideView, v: number, horizontal: boolean): number | undefined {
		if (!this.shown || !this.snapping)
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

	/** The cursor over a guide's mark on a strip, which a press would move. */
	hoverMark(view: GuideView, sp: float2): string | undefined {
		const strip = this.stripAt(view, sp), mark = strip && !this.locked && this.markAt(view, strip, sp);
		return mark ? cursor(mark.guide.horizontal) : undefined;
	}
	/** The cursor over a strip: for making a guide there, or for moving the one whose mark it is on. */
	hoverStrip(view: GuideView, sp: float2): string | undefined {
		const strip = this.stripAt(view, sp);
		return strip && (this.hoverMark(view, sp) ?? newGuideCursor(strip === 'left'));
	}
	/** The cursor over a guide that a press would take hold of (not when they are hidden or locked). */
	hoverGuide(view: GuideView, sp: float2): string | undefined {
		const hit = this.shown && !this.locked && this.guideAt(view, sp);
		return hit ? cursor(hit.guide.horizontal) : undefined;
	}

	/** A press on a guide's mark on a strip, which moves it. */
	pressMark(view: GuideView, sp: float2): Drag | undefined {
		const strip = this.stripAt(view, sp), mark = strip && !this.locked && this.markAt(view, strip, sp);
		return mark ? this.drag(view, mark.guide, mark.guide.horizontal, undefined, mark.edge) : undefined;
	}
	/** A press on a strip: a new guide there, measured by it, or one moved by its mark. */
	pressStrip(view: GuideView, sp: float2): Drag | undefined {
		const strip = this.stripAt(view, sp);
		return strip && (this.pressMark(view, sp) ?? this.drag(view, undefined, strip === 'left', sp));
	}
	/** A press on a guide, which is taken hold of (not when they are hidden or locked). */
	pressGuide(view: GuideView, sp: float2): Drag | undefined {
		const hit = this.shown && !this.locked && this.guideAt(view, sp);
		return hit ? this.drag(view, hit.guide, hit.guide.horizontal, undefined, hit.edge) : undefined;
	}

	// A guide dragged (a band by its edge `edge`): one there is, or a new one from a press on a strip at `from` (a click makes it there).
	// Let go on a strip, or out of the view, it is taken away (or not made). Rounded as the view says, or with Shift, to the grid's lines.
	private drag(view: GuideView, guide: Guide | undefined, horizontal: boolean, from?: float2, edge = 0): Drag {
		const before = this.list, rest = before.filter(g => g !== guide);
		const dragged = this.dragged = {guide: guide ? {...guide} : this.place(view, from!, horizontal), away: false as boolean};
		this.list = rest;
		view.redraw();
		return {
			move: e => {
				const sp = view.pointOf(e), {size} = view, to = this.place(view, sp, horizontal, e.shiftKey);
				dragged.guide	= guide ? moved(guide, to.at, edge, e.altKey) : to;
				dragged.away	= sp.x < 0 || sp.y < 0 || sp.x >= size.x || sp.y >= size.y || !!this.stripAt(view, sp);
				view.redraw();
			},
			end: (_e, didMove) => {
				this.dragged	= undefined;
				this.list		= before;		// (what the edit is from; where it is let go is where the last move put it)
				if (!guide) {
					if (dragged.away || before.some(g => g.horizontal === horizontal && g.at === dragged.guide.at))
						view.redraw();		// (none made)
					else
						this.change(view, [...before, dragged.guide], `New ${this.name}`);
					return;
				}
				if (!didMove || (!dragged.away && guide.at === dragged.guide.at && guide.width === dragged.guide.width)) {
					view.redraw();		// (a click, or not moved)
					return;
				}
				this.change(view, dragged.away ? rest : [...rest, dragged.guide], dragged.away ? `Delete ${this.name}` : `Move ${this.name}`);
			},
		};
	}

	//-------------------------------------------------------------------------
	// the menus
	//-------------------------------------------------------------------------

	// (shown while the pointer is on the item)
	private previewing(view: GuideView, guides: () => Guide[]) {
		return (on: boolean) => {
			this.previewed = on ? guides() : [];
			view.redraw();
		};
	}

	/** A right click on a strip, at a point of it: what can be done with guides across it, there: the guide whose mark it is on (the
	 *  wheel moves it), one there, through the middle of what the view fits, dividing that, round what is selected, and clearing them;
	 *  and whether guides are shown, locked and snapped to. */
	/** A right click on a strip, at a point of it: the guide whose mark it is on (the wheel moves it, or the edge of a band it is), with
	 *  deleting it coming out of it. */
	markItems(view: GuideView, strip: Strip, sp: float2): CascadeItem[] {
		const horizontal = strip === 'left', mark = this.markAt(view, strip, sp);
		if (!mark)
			return [];
		const axis	= horizontal ? 'y' : 'x', shown = this.shownAt(view, horizontal);
		const i		= this.list.indexOf(mark.guide), band = mark.guide.width !== undefined;
		return [{
			...valueItem({
				label: axis, caption: `${horizontal ? 'Horizontal' : 'Vertical'} ${this.name}${band ? ' edge' : ''} at ${axis}`, min: -1e6, max: 1e6, resolution: 0,
				format:	v => String(+v.toFixed(2)),
				get:	() => shown(edgesOf(this.list[i] ?? mark.guide)[mark.edge] ?? 0),
				set:	v => this.change(view, this.list.map((g, j) => j === i ? moved(g, shown(v), mark.edge, false) : g), `Move ${this.name}`, `${this.name} ${i}`),
			}),
			id:			this.name,
			children:	() => [{
				id:			`${this.name}-delete`,
				face:		() => turned(icons.clear, horizontal),
				caption:	() => `Delete this ${this.name}`,
				select:		() => { this.change(view, this.list.filter((_, j) => j !== i), `Delete ${this.name}`); },
			}],
		}];
	}

	// a place as a strip numbers it, from where it is (and back: it is its own inverse)
	private shownAt(view: GuideView, horizontal: boolean) {
		return (v: number) => clean(horizontal && view.yUp ? -v : v) || 0;
	}

	items(view: GuideView, strip: Strip, sp: float2): CascadeItem[] {
		const horizontal = strip === 'left';
		const axis		= horizontal ? 'y' : 'x';
		const kind		= horizontal ? 'Horizontal' : 'Vertical';
		const shown		= this.shownAt(view, horizontal);
		const here		= this.place(view, sp, horizontal).at;
		const area		= view.area();
		const at		= (...ats: number[]) => ats.map(at => ({at: clean(at), horizontal}));
		const items: CascadeItem[] = this.markItems(view, strip, sp);

		items.push({
			id:			'guide-here',
			face:		() => turned(icons.guide, horizontal),
			caption:	() => `${kind} guide at ${axis} = ${shown(here)}`,
			hover:		this.previewing(view, () => at(here)),
			select:		() => { this.add(view, at(here)); },
		});
		const lo = area && (horizontal ? area.min.y : area.min.x), size = area && (horizontal ? area.max.y : area.max.x) - lo!;
		if (lo !== undefined && size! > 0) {
			const middle = () => at(lo + size! / 2);
			//items.push({
			//	id:			'guide-centre',
			//	face:		() => turned(icons.centre, horizontal),
			//	caption:	() => `${kind} guide through the middle (${axis} = ${shown(lo + size / 2)})`,
			//	hover:		this.previewing(view, middle),
			//	select:		() => { this.add(view, middle()); },
			//});
			items.push({
				id:			'guide-divide',
				face:		() => turned(icons.divide, horizontal),
				caption:	() => `${kind} guides dividing the ${horizontal ? 'height' : 'width'} into equal parts`,
				// (without an item of its own for the middle, this is it)
				hover:		this.previewing(view, middle),
				select:		() => { this.add(view, middle()); },
				children:	() => DIVISIONS.map(n => {
					const parts = () => at(...Array.from({length: n - 1}, (_, k) => lo + (k + 1) * size! / n));
					return {
						id:			`divide-${n}`,
						face:		() => valueFace('', String(n)),
						caption:	() => `${n} equal parts, ${clean(size! / n)} each`,
						hover:		this.previewing(view, parts),
						select:		() => { this.add(view, parts(), 'New guides'); },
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
				hover:		this.previewing(view, edges),
				select:		() => { this.add(view, edges(), 'New guides'); },
			});
		}
		if (this.list.some(g => g.horizontal === horizontal)) {
			items.push({
				id:			'guide-clear',
				face:		() => turned(icons.clear, horizontal),
				caption:	() => `Clear the ${kind.toLowerCase()} guides`,
				select:		() => { this.change(view, this.list.filter(g => g.horizontal !== horizontal), 'Clear guides'); },
			});
		}
		return [...items, ...this.settings(view)];
	}

	/** Whether guides are shown, locked and snapped to, and clearing them all (on a strip's menu). */
	settings(view: GuideView): CascadeItem[] {
		return [this.showItem(view), ...this.viewItem(view).children!()];
	}

	/** The View menu's item for the guides: whether they are shown, with whether they are locked and snapped to, and clearing them all,
	 *  coming out of it. */
	viewItem(view: GuideView): CascadeItem {
		const setting = (set: (v: boolean) => void) => (v: boolean) => { set(v); view.redraw(); };
		return {
			...this.showItem(view),
			id:			'guides',
			children:	() => [
				toggleItem({caption: 'Lock guides', face: svgFace(icons.lock), get: () => this.locked, set: setting(v => this.locked = v), main: {id: 'guides-lock'}}),
				toggleItem({caption: 'Snap to guides', face: svgFace(icons.snap), get: () => this.snapping, set: v => this.snapping = v, main: {id: 'guides-snap'}}),
				...this.list.length ? [{
					id:			'guides-clear',
					face:		() => svgFace(icons.clearAll),
					caption:	() => 'Clear all guides',
					select:		() => { this.change(view, [], 'Clear guides'); },
				}] : [],
			],
		};
	}

	private showItem(view: GuideView) {
		return toggleItem({caption: 'Show guides', face: svgFace(icons.guides), get: () => this.shown, set: v => { this.shown = v; view.redraw(); }, main: {id: 'guides-show'}});
	}
}
