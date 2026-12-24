// The outline editor shared by the font viewer's glyph inspector and the SVG editor: a pan and zoom view over a grid, the
// points of one outline drawn over whatever the page shows, and the editing of them (drag, nudge, insert, delete, toggle,
// select a contour, drag a contour) with a menu of icons (cascade.ts) that the right button brings up. What is being edited is a
// curve as binary_fonts has it: a list of vertices, x, y and flags, where ON_BEGIN begins a contour, which is closed back to its begin
// point unless its last point is ON_END (SVG only), ON_CURVE is on-curve, OFF_BEZ2 a quadratic control and OFF_BEZ3 a cubic control.
// A control after a control stands for the on-curve point halfway between them, as in TrueType.
// A page subclasses it for what it draws under the points and what its edits do.

import { createSVGElement } from '@isopodlabs/vscode_utils/webview/shared.js';
import { Cascade, CascadeItem, icons as cascadeIcons, svgFace, valueFace, valueItem, toggleItem, choiceItem } from './cascade.js';
import { CssBackdrop } from './glass.js';
import { Input, Navigate, Place, type NavigateHooks, type InputLayerHooks, type Drag, command, ctrlClick, type At } from './navigate.js';
import { TransformMode, BoxTransform, modeChoices, transformIcons, HANDLE, carryPoint } from './transformbox.js';
import { float2, float2x3, float3x3, lerp, mid } from '@isopodlabs/maths/vector';
import { bezier2, bezier3 } from '@isopodlabs/maths/geometry';
import { parseCurve, curveVertex, curveSimplify, reverseCurve, ON_BEGIN, ON_CURVE, ON_END, OFF_BEZ2, OFF_BEZ3 } from '@isopodlabs/planar';
import { Guides, type GuideView, type Strip, stripLayout, gridLines, gridSpacing, paintOn } from './guides.js';


export type ShapeKind = 'rect' | 'ellipse' | 'line';
export interface ToolChoice { value: string, face: string, caption: string }

export const isBegin	= (flags: number) => flags === ON_BEGIN;
export const isControl	= (flags: number) => flags === OFF_BEZ2 || flags === OFF_BEZ3;

// x' = a x + c y + e, y' = b x + d y + f
// a matrix as the six numbers of an SVG transform: columns x and y, then the translation
export const svgMatrix = (m: float2x3) => `${m.x.x} ${m.x.y} ${m.y.x} ${m.y.y} ${m.z.x} ${m.z.y}`;

// a homography which is affine, as a matrix of the 2D transform
const affineOf = (h: float3x3) => float2x3(float2(h.x.x / h.z.z, h.x.y / h.z.z), float2(h.y.x / h.z.z, h.y.y / h.z.z), float2(h.z.x / h.z.z, h.z.y / h.z.z));

const num	= (n: number) => +n.toFixed(2);
const clean	= (n: number) => +n.toFixed(4);
const xy	= (p: float2) => `${num(p.x)},${num(p.y)}`;
const vec	= (v: {x: number, y: number}) => float2(v.x, v.y);
const roundTo = (p: float2, step: number) => step ? float2(Math.round(p.x / step) * step, Math.round(p.y / step) * step) : p;

const KIND = ['begin', 'on-curve', 'quadratic control', 'cubic control', 'end (open)'];

// the outline as path data: contours that begin at an ON_BEGIN, left open where they end at an ON_END
export function svgPath(p: Iterable<curveVertex>) {
	let d = '';
	parseCurve(p).run({
		Begin:	a => { d += `M${a.x},${a.y}`; },
		// the line that closes a contour is the path's own Z
		Line:	(_a, b) => { /*if (p[at![1]].flags !== ON_BEGIN)*/ d += `L${b.x},${b.y}`; },
		Bezier2: (_a, b, c) => { d += `Q${b.x},${b.y},${c.x},${c.y}`; },
		Bezier3: (_a, b, c, e) => { d += `C${b.x},${b.y},${c.x},${c.y},${e.x},${e.y}`; },
		End:	open => { d += open ? '' : 'Z'; },
	});
	return d;
}

// Fitting curves to what the pen and brush tools draw. (Async for the callers that wait on them, as they once waited on the extension.)

// points as the editor has them with fewer of them, the outline kept within tol; quadratics only unless cubic curves are allowed
export async function simplifyPoints(points: curveVertex[], tol: number, cubic: boolean) {
	return curveSimplify(points, tol, {quadratic: !cubic});
}

// a stroke (x, y in pairs) as the points of an open path of cubics that follows it to within tol
export async function fitStroke(stroke: number[], tol: number) {
	// samples closer together than tol are only noise
	const kept: float2[] = [];
	for (let i = 0; i < stroke.length; i += 2) {
		const p = float2(stroke[i], stroke[i + 1]);
		if (!kept.length || p.sub(kept[kept.length - 1]).len() >= tol)
			kept.push(p);
		else if (i === stroke.length - 2)
			kept[kept.length - 1] = p;
	}
	return kept.length < 2 ? [] : curveSimplify(kept.map((p, i) => curveVertex(p.x, p.y, i ? i === kept.length - 1 ? ON_END : ON_CURVE : ON_BEGIN)), tol, {corner: Math.PI / 3, noisy: true});
}

// runs of points (x, y in pairs), each closed or not, as curves that follow them to within tol, each one contour; the ends of a run that is
// not closed are kept
export async function fitRuns(runs: Float32Array[], closed: boolean[], tol: number) {
	return runs.map((run, r) => {
		const points: curveVertex[] = [], n = run.length / 2;
		for (let i = 0; i < n; i++)
			points.push(curveVertex(run[i * 2], run[i * 2 + 1], i === 0 ? ON_BEGIN : i === n - 1 && !closed[r] ? ON_END : ON_CURVE));
		return n > 2 ? curveSimplify(points, tol, {corner: Math.PI / 3}) : points;
	});
}

// where the contour of point i begins and ends (exclusive)
function contourRange(p: curveVertex[], i: number) {
	const n = p.length;
	let s = i, e = i + 1;
	while (s > 0 && !isBegin(p[s].flags))
		s--;
	while (e < n && !isBegin(p[e].flags))
		e++;
	return {s, e};
}

// copy of parseCurve because I don't want those 'at's
function pieces(curves: Iterable<curveVertex>) {

	interface taggedVert { pt: float2; at: number; }

	const out: Piece[] = [];
	const add = (points: taggedVert[]) => out.push({points: points.map(v => v.pt), at: points.map(v => v.at)});

	let start:	taggedVert	= {pt: float2(0, 0), at: -1};
	let prev:	taggedVert	= {pt: float2(0, 0), at: -1};
	let prev2:	taggedVert	= {pt: float2(0, 0), at: -1};
	let prev3:	taggedVert	= {pt: float2(0, 0), at: -1};

	let prev_flags		= ON_BEGIN;
	let prev2_flags 	= ON_BEGIN;

	function on_curve(pt: taggedVert) {
		switch (prev_flags) {
			case ON_BEGIN:
			case ON_CURVE:	add([prev, pt]); break;
			case OFF_BEZ2:	add([prev2, prev, pt]); break;
			case OFF_BEZ3:	add([prev3, prev2, prev, pt]); break;
		}
	}

	let at = 0;
	for (const i of curves) {
		let flags	= i.flags;
		let pt		= {pt: float2(i.x, i.y), at: at++};
		switch (flags) {
			case ON_BEGIN:
				if (prev_flags)
					on_curve(start);
				start	= pt;
				break;

			case ON_CURVE:
				on_curve(pt);
				break;

			case ON_END:
				on_curve(pt);
				flags = ON_BEGIN;
				break;

			case OFF_BEZ2:
				if (prev_flags > 1) {
					const implied = {pt: mid(prev.pt, pt.pt), at: -1};
					on_curve(implied);
					prev = implied;
				}
				break;

			case OFF_BEZ3:
				if (prev_flags == 8) {
					on_curve(pt);
					[pt, prev] = [prev, pt];

				} else if (prev_flags > 2 && prev2_flags > 1) {
					const implied = {pt: mid(prev.pt, pt.pt), at: -1};
					on_curve(implied,);
					prev	= implied;
					flags	= OFF_BEZ2;
				}
				break;

			default:
				break;
		}

		[prev3, prev2, prev]		= [prev2, prev, pt];
		[prev2_flags, prev_flags]	= [prev_flags, flags];
	}

	if (prev_flags)
		on_curve(start);
	return out;
}

// what a press on something other than a point drags: the page is told how far (in world units, snapped) and when it ends
// (`raw`: not snapped or rounded, and from the first movement, as a pen's stroke is; `box`: what it moves, in world units, whose edges
// or middle go to guides near them)
// A page that keeps what is edited as an element with a transform of its own can take a free transform as that, and leave the
// points as they are. It gives a function which carries the element by a matrix of the world, from where it was when the
// function was made: shown as it is carried, or (with a label) done for good. Such a matrix can only be affine.
export type ElementTransform = (m: float2x3, label?: string) => void;

export interface DragHandler { move(d: float2, e: PointerEvent): void; end(moved: boolean): void; raw?: boolean, box?: float2.extent }

// a line, a quadratic or a cubic of the outline: the points that define it, and where each is in the outline (-1 if implied)
export interface Piece { points: float2[], at: number[] }

const curveOf = ({points}: Piece) => points.length === 4 ? new bezier3(points[0], points[1], points[2], points[3])
	: new bezier2(points[0], points.length === 2 ? lerp(points[0], points[1], 0.5) : points[1], points[points.length - 1]);

// what is drawn and how points land, which a page may share between the editors it has over the same place
// (the grid is one only if it is given: an editor over a picture that has its own has none)

interface ViewOption {
	label:		string,
	value:		boolean,
	icon?:		string,
}
export class ViewOptions {
	private values: Record<string, ViewOption> = {};

	constructor(values: Record<string, ViewOption | boolean>) {
		for (const i in values) {
			let v = values[i];
			if (typeof v === 'boolean')
				v = { value: v, label: i, icon: (cascadeIcons as any)[i]}
			this.values[i] = {label: v.label, value: v.value, icon: v.icon ?? (cascadeIcons as any)[i]};
		}
	}
	get keys()			{ return Object.keys(this.values); }
	has(name: string)	{ return name in this.values; }
	get(name: string)	{ return this.values[name]?.value ?? false; }
	set(name: string, on: boolean) { this.values[name].value = on; }
	label(name: string)	{ return this.values[name].label; }
	icon(name: string)	{ return svgFace(this.values[name].icon ?? (cascadeIcons as any)[name]); }
}

export const DEFAULT_OPTIONS: Record<string, ViewOption> = {
	outline:	{label: 'Outline', 			value: true,	icon: '<path d="M3 13C3 4 8 2 13 3C14 8 12 13 3 13Z"/>'},
	polygon:	{label: 'Polygon', 			value: true,	icon: '<path d="M3 13L5 3L13 5L12 13Z" stroke-dasharray="2 1.5"/>'},
	points:		{label: 'Points',			value: true,	icon: '<rect x="2" y="9" width="4" height="4"/><circle cx="11" cy="4.5" r="2"/><rect x="10" y="10" width="4" height="4"/>'},
	numbers:	{label: 'Point numbers', 	value: false,	icon: '<path d="M4 3V13M2.5 4.5L4 3M8 5C8 2 13 2 13 5C13 8 8 9 8 13H13"/>'},
	snap:		{label: 'Snap to the grid', value: false,	icon: '<path d="M2 14H14M2 14V2M5 14V11M8 14V11M11 14V11"/><circle cx="8" cy="6" r="2"/>'},
};



export const icons = {
//	...transformIcons,
	transform:	'<path d="M4 4.5h8v7H4z"/><rect x="2.5" y="3" width="3" height="3"/><rect x="10.5" y="3" width="3" height="3"/><rect x="10.5" y="10" width="3" height="3"/><rect x="2.5" y="10" width="3" height="3"/>',
	editPoints:	'<path d="M2 12 C5 2 11 2 14 12"/><rect x="1" y="11" width="3" height="3"/><rect x="12" y="11" width="3" height="3"/><circle cx="8" cy="4.5" r="1.3"/>',
	view:		'<path d="M1 8 C4 3 12 3 15 8 C12 13 4 13 1 8Z"/><circle cx="8" cy="8" r="2"/>',
	deletePoint:'<rect x="5" y="5" width="6" height="6"/><path d="M2 2L14 14M14 2L2 14"/>',
	simplify:	'<path d="M2 12C5 3 11 3 14 12"/><rect x="1" y="11" width="3" height="3"/><rect x="12" y="11" width="3" height="3"/>',
	deleteContour:'<path d="M3 3H13V13H3Z"/><path d="M5 5L11 11M11 5L5 11"/>',
	selectContour:'<path d="M3 3H13V13H3Z" stroke-dasharray="2 2"/><rect x="2" y="2" width="3" height="3"/>',
	insert:		'<path d="M2 12H14"/><rect x="6" y="10" width="4" height="4"/><path d="M8 2V7M5.5 4.5H10.5"/>',
	toggle:		'<rect x="2" y="9" width="4" height="4"/><circle cx="11" cy="5" r="2.5"/><path d="M6 11L9 7"/>',
	align:		'<path d="M2 13L14 3"/><rect x="6" y="6" width="4" height="4"/><circle cx="3" cy="12" r="1.5"/><circle cx="13" cy="4" r="1.5"/>',
	insertControl:'<path d="M2 13C2 5 8 3 14 3"/><circle cx="8" cy="4.5" r="1.6"/><rect x="1" y="12" width="3" height="3"/><rect x="12" y="1" width="3" height="3"/>',
	fit:		'<path d="M2 6V2H6M10 2H14V6M14 10V14H10M6 14H2V10"/>',
};


// a transform under way: the box, and what it carries (the points at `at`, as they were, or the element by a transform of its own);
// for a warp, the contours carried were cut finer first, and `before` is what all the points were
interface TransformSet {box: BoxTransform, at: number[], orig: curveVertex[], before?: curveVertex[], element?: ElementTransform};

// points moved together: where they are, as they were, the world place they were pressed at, and how far they have been moved and turned
interface GroupDrag {at: number[], orig: curveVertex[], w: float2, only?: number[], last?: float2, t?: float2, angle?: number};

const range = (s: number, e: number) => Array.from({length: e - s}, (_, i) => s + i);

const WARP_CUTS = 4;	// what each piece of an outline is cut into for a warp, so that it bends as the warp does

export interface View {t: float2, s: number};

const op = (id: string, icon: string, caption: string, run: () => void): CascadeItem => ({id, face: () => svgFace(icon), caption: () => caption, select: () => { run(); }});

export abstract class PathEditor {
	readonly svg	= createSVGElement('svg');
	protected readonly back		= createSVGElement('g');
	protected readonly content	= createSVGElement('g');
	protected readonly front	= createSVGElement('g');
	private readonly guideCanvas = Object.assign(document.createElement('canvas'), {className: 'insp-guides'});	// the grid, guides and rulers, over the svg

	// the view: the editor's own, or the page's if it has one (a picture's)
	protected readonly own = new ViewPan(this.svg, {redraw: () => this.draw()});
	/** screen = world * s + t, the world being the page's, y down. */
	get view(): View { return this.own; }
	/** What moves the view for the pointer (the wheel, a drag, a key). */
	protected get nav(): Navigate<any, NavigateHooks, any> | undefined { return this.own; }
	matrix			= float2x3.identity();		// the points' own space to the world
	hover			= -1;
	picked			= -1;						// the point picked last, among those selected: what the edits of one point are of
	readonly selection = new Set<number>();		// the points selected (a contour is, when all of its points are)
	private outlined	= false;				// the selection is a contour picked by its outline: a press on a point of it takes that point alone
	notice			= '';
	gridStep		= {step: 1, every: 5};		// the grid's spacing as last drawn, which points snap to
	tool			= 'select';					// what a press on empty ground does: 'select', a shape dragged out, or what a page adds

	protected yUp		= false;			// whether the grid is numbered upward, as a font's is, though the points are y down
	protected rounding	= 1;				// what a point lands on when snapping is off: 0 for anything
	protected cubic		= false;			// whether cubic controls may be made
	protected knots		= false;			// whether the controls are an on-curve point's handles, which go when it does (a shape's)
	protected dragged?: {kind: ShapeKind, corners: [float2, float2]};	// the shape being dragged out, from corner to corner in world units
	// (`kept`: the press changed the selection, and its click selects nothing else)
	protected drag?: {at: float2, moved: boolean, point?: number, weld?: number, link?: {anchor: number, other: number, length: number}, custom?: DragHandler & {w: float2}, group?: GroupDrag, rotated?: boolean, kept?: boolean};
	private marquee?: [float2, float2];	// a box dragged out to select what is in it, from corner to corner in world units
	readonly cascade: Cascade;		// (its options are the page's to set)

	private noticeTimer = 0;
	// a simplification being previewed: the contour (or all of them) as it was, and what it is now, shown in place of it
	private simplifyPx	= 1.5;		// how far it may move the outline, in pixels of the view
	private simplifying?:	{parts: {s: number, len: number}[], orig: curveVertex[][], target: curveVertex[], token: number};
	private lastPress?: 	{t: number, p: float2};	// the last press of the line tool, for a double click
	private lineStart?: 	float2;			// where a line begins once its first click is made, before any segment is
	private lineHover?: 	{p: float2, shift: boolean};	// where the pointer is, for the segment on its way
	private chain?:			{s: number};		// the contour a line began, which the next goes on from
	private lastBounds?:	{w: number, h: number};
	private xf?:			TransformSet;

	private menuAt		= float2(0, 0);
	private menuScope:	'points' | 'element' = 'points';	// what a transform from the menu is of: the points (it was opened over one, or the outline) or the element
	private menuCurve:	{piece: Piece, t: number} | undefined;	// the place on the outline that the menu was opened over
	private menuRuler:	Strip | undefined;					// the ruler the menu was opened over: it is the guides' menu

	/** The guides there are, which the editor snaps to; and, where it has a grid to show (an editor over a picture, which has its own,
	 *  has none), draws the rulers of and makes guides on. They are given it by whatever has the editor (a page, a session). */
	guides?:			Guides;

	get dragging() { return !!this.drag; }

	// (own: the editor has the pointer over its drawing to itself; or the page puts it in the stack over something else)
	constructor(readonly host: HTMLElement, readonly options = new ViewOptions(DEFAULT_OPTIONS)) {
		this.cascade = new Cascade(host, () => this.only() ?? this.items());
		this.cascade.backdrop = new CssBackdrop;		// (as glass over the drawing, if the setting says)
		this.svg.append(this.back, this.content, this.front);
		host.append(this.svg, this.guideCanvas);
		new ResizeObserver(() => this.draw()).observe(host);
	}

	//--- what a page supplies ----------------------------------------------------

	/** The points being edited, which the editor changes in place; undefined when there is nothing to show. */
	abstract points(): curveVertex[] | undefined;
	/** Whether they may be changed. */
	abstract canEdit(): boolean;
	/** Whether they may be added to, removed or made into curves, or only moved. */
	protected structural(): boolean { return true; }
	/** The points were changed: the page records an edit with this label. `key`, for a step of something done a step at a time (a
	 *  nudge), says what it is a step of: steps of the same thing in a row are one edit (see Steps in history.ts). */
	abstract commit(label: string, key?: string): void;
	/** What is said of what is under the pointer. */
	abstract status(text: string): void;
	/** Whether the editor is showing at all. */
	abstract active(): boolean;
	/** What the page says when no point or contour is in question. */
	abstract describe(): string;
	/** The extent of what the view fits, in world units. */
	abstract bounds(): float2.extent;

	/** Draws what lies under the outline into the content group, which is in world units. */
	protected updateContent(_g: SVGGElement) {}
	/** Markup in screen units, drawn first: what the grid lies over. */
	protected paper(_view: View, _w: number, _h: number): string { return ''; }
	/** The outline drawn over the content, as path data in the points' own space. */
	//protected outline(): string { return svgPath(this.points() ?? []); }
	/** Markup drawn over everything, in screen units. */
	protected overlay(): string { return ''; }
	protected defaultSize(): number { return 100; }
	protected formatPoint(x: number, y: number): string { return `(${num(x)}, ${num(y)})`; }
	/** Why the points cannot be edited, which a click on one says. */
	protected readOnlyReason(): string { return 'this cannot be edited'; }
	/** A click that neither picked a point nor moved the view; `at` is in the view's pixels. */
	protected clicked(_e: PointerEvent, _at: float2) {}
	/** A press, before anything under it is looked at: the page may take it, as a pen does wherever it lands. */
	protected capture(_e: PointerEvent, _at: float2): DragHandler | undefined { return undefined; }
	// the cursor over what `capture` takes, if the page has anything there
	protected hoverCursor(_at: float2): string | undefined { return undefined; }
	/** Whether shapes may be drawn: by default, when contours may be added. */
	protected canDraw(): boolean { return this.canStructure(); }
	/** The shapes the page can make of a drag. */
	protected shapeKinds(): ShapeKind[] { return ['rect', 'ellipse', 'line']; }
	/** The tools a page has beyond select and the shapes, which it takes the presses of in `capture` when chosen. */
	protected extraTools(): ToolChoice[] { return []; }
	/** Where a line goes on from, in world units, if the last one drawn is to be continued: each press then adds a segment from
	 *  there. By default it is the end of the contour the last line began (a polygon, closed back to its first point). */
	protected lineContinues(): float2 | undefined {
		const p = this.points(), c = this.chain;
		if (!c || !p || !this.canStructure() || c.s >= p.length)
			return;
		const {s, e} = this.contourOf(c.s);
		if (s !== c.s || e !== p.length || p[s].flags !== ON_BEGIN)
			return;
		return this.matrix.mulPos(vec(p[e - 1]));
	}
	/** Ends the continuing of a line, saying whether there was one. */
	protected endChain(): boolean {
		const c = this.chain, p = this.points(), started = this.lineStart !== undefined;
		this.chain = this.lineStart = undefined;
		if (!c || !p)
			return started;
		// a line that was not gone on from is not a contour, and is taken away as the last one
		if (c.s < p.length && p[c.s].flags === ON_BEGIN && this.contourOf(c.s).e === p.length && p.length - c.s < 3) {
			p.splice(c.s);
			this.selectPoints([]);
		}
		return true;
	}
	/** What the page does when the tool is changed. */
	protected toolChanged() { this.endChain(); }
	/** A shape was dragged out from corner a to b, in world units: the page adds it. By default it is a contour. */
	protected addShape(kind: ShapeKind, a: float2, b: float2) { this.addShapeContour(kind, a, b); }
	/** Whether a press on this part of the drawing drags something (the page's `grab`), and not the view. */
	protected draggable(_target: Element): boolean { return false; }
	/** If the page can carry what is edited by a transform of its own, the way it does that; the points are then left alone. */
	protected beginElementTransform(): ElementTransform | undefined { return undefined; }
	/** The box, in world units, of what a transform of the page's own carries, if it has a better one than the points' (or has no points). */
	protected elementBounds(): float2.extent | undefined { return undefined; }
	/** A box dragged out (Shift on empty ground) that took in no points: the page may add what is within it to what it has selected. */
	protected selectArea(_box: float2.extent) {}
	/** A press that took no point or contour: the page may take it to drag something. */
	protected grab(_e: PointerEvent, _at: float2): DragHandler | undefined { return undefined; }
	/** The points with fewer of them, the outline kept within tol; a page that cannot do this leaves it out, and the menu has no simplify. */
	protected simplifyPoints?(points: curveVertex[], tol: number): Promise<curveVertex[]>;
	/** What the page puts at the head of the menu, ahead of the editing and the view. */
	protected pageItems(_here: float2): CascadeItem[] { return []; }
	/** Items that are the whole menu for where it was opened, in place of the page's and the editor's. */
	protected menuOnly(_here: float2): CascadeItem[] | undefined { return undefined; }
	/** Guides the page keeps as bands (a font's stems and zones): drawn under the guides, snapped to, and moved by their edges or their
	 *  marks on the rulers, but never made by a press on a ruler. */
	protected bands(): Guides[] { return []; }
	/** What the page offers on a ruler's menu, for a place `at` across it (a y on the left one, which measures horizontal things). */
	protected rulerItems(_horizontal: boolean, _at: number): CascadeItem[] { return []; }
	/** Where the menu comes up: the editor's own, or a page's that the editor's items are in (see `items`). */
	protected showMenu(x: number, y: number) { this.cascade.open(x, y); }

	//--- options ------------------------------------------------------------------

	option(name: string) {
		return this.options.get(name);
	}

	//--- coordinates --------------------------------------------------------------

	// a point of the points' own space on the screen
	toScreen(p: float2) {
		return this.worldToScreen(this.matrix.mulPos(p));
	}
	worldToScreen(w: float2) {
		return w.scale(this.view.s).add(this.view.t);
	}
	toWorld(sp: float2) {
		return sp.sub(this.view.t).scale(1 / this.view.s);
	}
	toLocal(sp: float2) {
		return this.matrix.inverse().mulPos(this.toWorld(sp));
	}
	private local(e: {clientX: number, clientY: number}) {
		const rect = this.svg.getBoundingClientRect();
		return float2(e.clientX - rect.left, e.clientY - rect.top);
	}
	// what points snap to: the grid when snapping is on, or else the rounding
	private snapStep() {
		return this.option('snap') ? this.gridStep.step : this.rounding;
	}
	// a point of the points' own space as it is kept: on whole units, or to four places
	private landed(l: float2) {
		return this.rounding ? float2(Math.round(l.x), Math.round(l.y)) : float2(clean(l.x), clean(l.y));
	}
	private vertex(l: float2, flags: number) {
		const {x, y} = this.landed(l);
		return curveVertex(x, y, flags);
	}
	private snapped(sp: float2) {
		return this.landed(this.matrix.inverse().mulPos(this.snapWorld(this.toWorld(sp))));
	}

	// the guide (or band edge) one way that a place (in world units) is nearest and near enough to go to, if any and if they are snapped to
	private guideNear(v: number, horizontal: boolean): number | undefined {
		const view = this.guideView();
		return this.guideSets().map(g => g.near(view, v, horizontal)).reduce<number | undefined>((best, n) => n !== undefined && (best === undefined || Math.abs(n - v) < Math.abs(best - v)) ? n : best, undefined);
	}
	// a place in the world where it lands: on a guide near it each way, or else on the step
	private snapWorld(w: float2, step = this.snapStep()) {
		const r = roundTo(w, step);
		return float2(this.guideNear(w.x, false) ?? r.x, this.guideNear(w.y, true) ?? r.y);
	}
	// a move of a box (in world units), made so that its edges or middle land on guides near them
	private snapMove(d: float2, box: float2.extent) {
		return this.shownGuides()?.snapMove(this.guideView(), d, box) ?? d;
	}

	//--- the view -----------------------------------------------------------------

	reset() {
		this.endSimplify(false);
		this.xf		= undefined;
		this.chain	= this.lineStart = undefined;
		this.notice	= '';
		this.hover	= -1;
		this.selectPoints([]);
		this.drag	= this.marquee = undefined;
	}

	// the bounds in the middle of the view, at the scale that fits them or the one given
	fit(scale?: number) {
		const host	= float2(this.host.clientWidth, this.host.clientHeight), b = this.bounds(), size = b.size();
		const s		= scale ?? Math.max(0.001, Math.min((host.x - 80) / (size.x || 1), (host.y - 80) / (size.y || 1)));
		this.own.s	= s;
		this.own.t	= host.sub(size.scale(s)).scale(0.5).sub(b.min.scale(s));
		this.draw();
	}

	// zoom about a point of the view, which stays where it is
	zoom(factor: number, c = float2(this.host.clientWidth / 2, this.host.clientHeight / 2)) {
		const r = this.svg.getBoundingClientRect();
		this.nav?.zoomAbout(c.x + r.left, c.y + r.top, factor);
	}

	// what the status line says for a few seconds in place of what is under the pointer: why something was not done
	refuse(message: string) {
		this.notice = message;
		this.draw();
		clearTimeout(this.noticeTimer);
		this.noticeTimer = window.setTimeout(() => { this.notice = ''; this.draw(); }, 4000);
	}

	//--- drawing ------------------------------------------------------------------

	draw() {
		this.svg.style.display = this.guideCanvas.style.display = this.active() ? '' : 'none';
		this.svg.classList.toggle('drawing', this.tool !== 'select' && this.active() && this.canDraw());
		this.svg.dataset.tool = this.tool;
		if (!this.active())
			return;
		const w = this.host.clientWidth, h = this.host.clientHeight, {s, t} = this.view;
		if (!w || !h)
			return;

		const editable	= this.canEdit();
		const points	= this.points();
		if (this.xf && !this.xf.element && (!editable || !points || this.xf.at.some(i => i >= points.length)))
			this.xf = undefined;
		
		if (!this.lastBounds || this.lastBounds.w !== w || this.lastBounds.h !== h) {
			this.svg.setAttribute('width', String(w));
			this.svg.setAttribute('height', String(h));
			this.lastBounds = {w, h};
		}

		this.back.innerHTML = this.paper(this.view, w, h);

		this.content.setAttribute('transform', `translate(${num(t.x)} ${num(t.y)}) scale(${s})`);
		this.updateContent(this.content);

		const g = `<g transform="translate(${num(t.x)} ${num(t.y)}) scale(${s}) matrix(${svgMatrix(this.matrix)})">`;
		const gv = this.guideView(this.view, w, h), layout = stripLayout(gv);
		if (layout)
			this.gridStep = {step: layout.step, every: layout.every};
		const out: string[] = [];
		if (points) {
			const n = points.length;
			// (what was selected and is no longer there is not)
			for (const i of this.selection)
				if (i >= n)
					this.selection.delete(i);
			if (this.picked >= n)
				this.picked = -1;

			if (this.option('outline'))
				out.push(`${g}<path class="insp-outline" vector-effect="non-scaling-stroke" d="${svgPath(points)}"/></g>`);

			// each contour has a wide invisible stroke to be picked by, and those selected whole are drawn over the rest
			if (editable && this.structural()) {
				let hits = '';
				for (const c of this.contours()) {
					const d = svgPath(points.slice(c.s, c.e));
					hits += `<path class="insp-hit" data-contour="${c.s}" vector-effect="non-scaling-stroke" d="${d}"/>`;
					if (this.whole(c))
						hits += `<path class="insp-selected" vector-effect="non-scaling-stroke" d="${d}"/>`;
				}
				out.push(`${g}${hits}</g>`);
			}

			const screen = (i: number) => this.toScreen(vec(points[i]));
			if (this.option('polygon')) {
				let d = '';
				for (let s = 0; s < n;) {
					let e = s + 1;
					while (e < n && !isBegin(points[e].flags))
						e++;
					for (let i = s; i < e; i++)
						d += `${i === s ? 'M' : 'L'}${xy(screen(i))}`;
					d += points[(e - 1)].flags !== ON_END ? 'Z' : '';
					s = e;
				}
				out.push(`<path class="insp-polygon" d="${d}"/>`);
			}
			if (this.option('points') || this.selection.size) {
				// (the points of the contours that have points selected are shown, if the points are not)
				const inContours = new Uint8Array(n);
				for (const c of this.selectedContours())
					inContours.fill(1, c.s, c.e);
				for (let i = 0; i < n; i++) {
					const inContour = inContours[i] === 1, selected = this.selection.has(i);
					// (and the point a dragged one would be welded to, which may be in another contour)
					if (inContour || this.option('points') || (i === this.hover && this.drag?.weld === i)) {
						const sp = screen(i), x = num(sp.x), y = num(sp.y), flags = points[i].flags;
						const cls	= `insp-pt k${flags}${selected ? ' selected' : ''}${i === this.picked ? ' picked' : i === this.hover ? ' hover' : ''}${inContour ? ' in-contour' : ''}`;
						const r		= i === this.hover || i === this.picked ? 5 : selected ? 4.5 : 3.5;
						out.push(isControl(flags)
							? `<circle class="${cls}" cx="${x}" cy="${y}" r="${r}"/>`
							: `<rect class="${cls}" x="${x - r}" y="${y - r}" width="${r * 2}" height="${r * 2}"/>`);
						if (this.option('numbers'))
							out.push(`<text class="insp-num" x="${x + 6}" y="${y - 6}">${i}</text>`);
					}
				}
			}
		}
		out.push(this.shapePreview(), this.overlay(), this.transformMarkup(), this.marqueeMarkup());
		this.front.innerHTML = out.join('');
		this.paintGuides(gv, layout);
		this.report();
	}

	//--- the rulers and guides --------------------------------------------------------

	// whether the editor has rulers (and the bands, and the guides when they are shown, to make and take hold of on them): it has guides,
	// and a grid to show them with. (Whether the guides are shown is theirs: hidden, they are not drawn, made, taken hold of or snapped to,
	// but the rulers stay, with the bands and the menus that show them again.)
	private hasRulers() {
		return !!this.guides && this.options.has('grid');
	}
	// the guides when they are shown
	private shownGuides() {
		return this.guides?.shown ? this.guides : undefined;
	}

	/** The view, as guides have it: as it is, or as a page has it (the rulers are along its edges). */
	guideView(view = this.view, w = this.host.clientWidth, h = this.host.clientHeight): GuideView {
		return {
			t:			view.t,
			s:			view.s,
			size:		float2(w, h),
			grid:		this.option('grid'),
			step:		this.rounding || gridSpacing(view.s, 1).step,		// (whole units where points are, or else as fine as a pixel of the view)
			yUp:		this.yUp,
			area:		() => this.bounds(),
			edges:		() => this.guideEdges(),
			pointOf:	e => this.local(e),
		};
	}

	/** How much of the view's left and top edges the rulers take (none without the grid), for what a page writes against them. */
	rulerSize(view: View, w: number, h: number) {
		const r = this.hasRulers() ? stripLayout(this.guideView(view, w, h)) : undefined;
		return float2(r?.left.size().x ?? 0, r?.top.size().y ?? 0);
	}

	// The grid, the guides across the view, and the rulers (with the marks of the guides on them), drawn on the canvas over the svg: so
	// over the outline and its points too, which a press goes through to (the canvas takes none).
	private paintGuides(gv: GuideView, layout: ReturnType<typeof stripLayout>) {
		const paint = paintOn(this.guideCanvas, gv.size);
		if (paint) {
			gridLines(paint, gv, layout);
			if (this.hasRulers()) {
				for (const b of this.bands())
					b.lines(paint, gv);
				this.guides!.lines(paint, gv);
				this.guides!.strips(paint, gv, layout);
				for (const b of this.bands())
					b.marks(paint, gv, layout);
			}
		}
	}

	// the box of the on-curve points selected (or of the outline), which guides can be put round: a well made outline has points at its
	// extremes
	private guideEdges() {
		const p = this.points(), some = this.selection.size > 1;
		const at = !p?.length ? [] : some ? [...this.selection] : range(0, p.length);
		const ons = at.filter(i => !isControl(p![i].flags)).map(i => this.matrix.mulPos(vec(p![i])));
		return ons.length ? {box: float2.extent.from(ons), name: !some ? "outline's" : this.selectionName() === 'contour' ? "contour's" : "selection's"} : undefined;
	}

	// Whether a press on a guide takes hold of it: only with Cmd (Ctrl) held or where a press with the select tool would move the view
	// (not on a point, an outline, or what the page drags or takes)
	private takesGuide(e: PointerEvent, sp: float2) {
		const target = e.target as Element;
		return command(e)
			|| (this.tool === 'select' && !this.xf && this.hoverCursor(sp) === undefined && this.pointAt(sp) < 0 && !target.closest?.('[data-contour]') && !this.draggable(target));
	}

	// the guides there are to take hold of and snap to: the page's bands, and the guides when they are shown
	private guideSets() {
		const guides = this.shownGuides();
		return [...this.bands(), ...guides ? [guides] : []];
	}

	private report() {
		if (this.notice)
			return this.status(this.notice);
		const points = this.points(), n = this.selection.size;
		if (points && n && this.hover < 0 && this.lone() < 0) {
			const name = this.selectionName(), whole = this.selectedContours(true);
			const what = name === 'contour' ? `contour of ${n} points` : name === 'contours' ? `${whole.length} contours` : `${n} point${n > 1 ? 's' : ''}`;
			return this.status(`${what} selected · drag to move, Shift-click to add or take away, Del to delete`);
		}
		const shown = this.hover >= 0 ? this.hover : this.picked;
		if (points && shown >= 0 && shown < points.length)
			this.status(`point ${shown} · ${KIND[points[shown].flags] ?? 'flags ' + points[shown].flags} · ${this.formatPoint(points[shown].x, points[shown].y)}`);
		else
			this.status(this.describe());
	}

	//--- the contours ---------------------------------------------------------------

	// where the contour of point i begins and ends (exclusive)
	contourOf(i: number) {
		return contourRange(this.points()!, i);
	}

	contourCurve(i: number): Iterable<curveVertex> {
		const p = this.points()!;
		const {s, e} = contourRange(p, i);
		return {
			[Symbol.iterator]: () => {
				i = s;
				return {
					next: () => i >= e ? {done: true, value: p[0]} : {value: p[i++]}
				};
			}
		};
	}

	// the point of the outline nearest a place on the screen, if one is near enough to be meant: of points in the same place, an on-curve
	// one, as handles drawn in to their point are on it (or one of the handles, if `handle`, to pull it out)
	pointAt(sp: float2, handle = false) {
		let best = -1, bestD = 10 * 10;
		const p = this.points() ?? [];
		// (of the points shown: all of them, or those of the contours that have points selected)
		for (const {s, e} of this.option('points') ? [{s: 0, e: p.length}] : this.selectedContours()) {
			for (let i = s; i < e; i++) {
				const d = this.toScreen(vec(p[i])).sub(sp).lensq() + (isControl(p[i].flags) !== handle ? 0.5 : 0);
				if (d < bestD) {
					bestD = d;
					best = i;
				}
			}
		}
		return best;
	}

	// each contour, as where it begins and ends (exclusive)
	contours() {
		const p = this.points() ?? [], out: {s: number, e: number}[] = [];
		for (let s = 0; s < p.length;) {
			let e = s + 1;
			while (e < p.length && !isBegin(p[e].flags))
				e++;
			out.push({s, e});
			s = e;
		}
		return out;
	}

	//--- what is selected -------------------------------------------------------------

	/** The selection made these points, and `picked` the one picked (which is selected too), or none: a contour picked by its outline. */
	selectPoints(points: Iterable<number>, picked = -1) {
		this.selection.clear();
		for (const i of points)
			this.selection.add(i);
		this.outlined = false;
		this.picked = picked;
		if (picked >= 0)
			this.selection.add(picked);
	}
	// the selection made all the points of the contour of point i
	private pickContour(i: number) {
		const {s, e} = this.contourOf(i);
		this.selectPoints(range(s, e));
		this.outlined = true;
	}
	// whether all of a contour's points are selected
	private whole({s, e}: {s: number, e: number}) {
		for (let i = s; i < e; i++)
			if (!this.selection.has(i))
				return false;
		return e > s;
	}
	// the contours that have points selected (`whole`: that have all of them selected)
	private selectedContours(whole = false) {
		return this.selection.size ? this.contours().filter(c => whole ? this.whole(c) : range(c.s, c.e).some(i => this.selection.has(i))) : [];
	}
	// the point that is selected alone, or -1
	private lone() {
		return this.selection.size === 1 && this.selection.has(this.picked) ? this.picked : -1;
	}
	// what is selected, as an edit's label has it: a point, a contour, contours (all of each selected) or points
	private selectionName() {
		if (this.lone() >= 0)
			return 'point';
		const whole = this.selectedContours(true), count = whole.reduce((n, c) => n + c.e - c.s, 0);
		return whole.length && count === this.selection.size ? whole.length === 1 ? 'contour' : 'contours' : 'points';
	}
	// the points selected and the handles of those on-curve, which go where they go, in order
	private carried() {
		const out = new Set(this.selection);
		for (const k of this.selection)
			this.handlesOf(k).forEach(i => out.add(i));
		return [...out].sort((a, b) => a - b);
	}

	// A box dragged out from a place on the screen, whose points (or what the page has in it, if it has no points there) are added to
	// what is selected when it is let go
	private marqueeDrag(sp: float2): DragHandler {
		const w = this.toWorld(sp);
		return {
			raw:	true,
			move:	d => { this.marquee = [w, w.add(d)]; },
			end:	moved => {
				const m = this.marquee;
				this.marquee = undefined;
				if (moved && m) {
					const box = float2.extent.from(m), p = this.points();
					const inside = p && this.canEdit() ? range(0, p.length).filter(i => box.contains(this.matrix.mulPos(vec(p[i])))) : [];
					if (inside.length) {
						inside.forEach(i => this.selection.add(i));
						this.outlined = false;
					} else
						this.selectArea(box);
				}
				this.draw();
			},
		};
	}

	private marqueeMarkup() {
		if (!this.marquee)
			return '';
		const box = float2.extent.from(this.marquee.map(w => this.worldToScreen(w))), size = box.size();
		return `<rect class="insp-marquee" x="${num(box.min.x)}" y="${num(box.min.y)}" width="${num(size.x)}" height="${num(size.y)}"/>`;
	}

	//--- editing --------------------------------------------------------------------

	private canStructure() {
		return this.canEdit() && this.structural();
	}


	//--- drawing shapes -------------------------------------------------------------

	// the corners of a shape dragged from `a` to `b`: Shift makes it square, round or (a line) a multiple of 45 degrees, and
	// Alt draws it outwards from `a`
	setTool(tool: string) {
		this.endTransform(true);
		this.tool = tool;
		this.toolChanged();
		this.draw();
	}

	private shapeCorners(kind: ShapeKind, a: float2, b: float2, shift: boolean, alt: boolean): [float2, float2] {
		let d = b.sub(a);
		if (shift) {
			if (kind === 'line') {
				d = float2.cossin(Math.round(d.atan2() / (Math.PI / 4)) * Math.PI / 4).scale(d.len());
			} else {
				const m = Math.max(Math.abs(d.x), Math.abs(d.y));
				d = float2(Math.sign(d.x || 1) * m, Math.sign(d.y || 1) * m);
			}
		}
		return [alt ? a.sub(d) : a, a.add(d)];
	}

	// a press with a shape tool chosen drags the shape out, which is shown as it goes and added when it ends
	private shapeDrag(sp: float2, ev: PointerEvent): DragHandler | undefined {
		const kind = this.tool as ShapeKind;
		if (!this.shapeKinds().includes(kind) || !this.canDraw())
			return;
		// the first corner is on the grid when points snap to it, or on guides near it
		const w = this.snapWorld(this.toWorld(sp));
		if (kind === 'line') {
			// a line is clicked out: the first click sets where it begins, and each after commits a segment to the click and goes on
			// from there; the segment on its way follows the pointer
			const from = this.lineContinues() ?? this.lineStart;
			// a double click ends it: its first click made the last corner
			const now = performance.now(), last = this.lastPress;
			this.lastPress = {t: now, p: sp};
			if (from && last && now - last.t < 500 && sp.sub(last.p).len() < 5) {
				this.endChain();
				this.draw();
				return {move() {}, end: () => this.draw()};
			}
			if (!from) {
				this.lineStart = w;
			} else {
				const [a, b] = this.shapeCorners('line', from, w, ev.shiftKey, false);
				if (b.sub(a).len() * this.view.s >= 3) {
					this.lineStart = undefined;
					this.addShape('line', a, b);
				}
			}
			this.lineHover = {p: w, shift: ev.shiftKey};
			this.draw();
			return {move: (d, e) => { this.lineHover = {p: this.snapWorld(w.add(d)), shift: e.shiftKey}; }, end: () => this.draw()};
		}
		let corners: [float2, float2] = [w, w];
		return {
			move:	(d, e) => {
				corners = this.shapeCorners(kind, w, this.snapWorld(w.add(d)), e.shiftKey, e.altKey);
				this.dragged = {kind, corners};
			},
			end:	moved => {
				this.dragged = undefined;
				if (moved && corners[1].sub(corners[0]).len() * this.view.s >= 3)
					this.addShape(kind, ...corners);
				this.draw();
			},
		};
	}

	private shapePreview() {
		const screen = (w: float2) => this.worldToScreen(w);
		// where a line that goes on will go on from
		const end = this.tool === 'line' ? this.lineContinues() ?? this.lineStart : undefined;
		const h = this.lineHover, e = end && screen(end);
		const marker = e ? `<circle class="insp-draw" cx="${num(e.x)}" cy="${num(e.y)}" r="5" fill="none"/>` : '';
		if (end && h && !this.dragged) {
			const [a, b] = this.shapeCorners('line', end, h.p, h.shift, false).map(screen);
			return `${marker}<path class="insp-draw" d="M${xy(a)}L${xy(b)}" fill="none"/>`;
		}
		if (!this.dragged)
			return marker;
		const [a, b] = this.dragged.corners.map(screen), box = float2.extent.from([a, b]), size = box.size(), c = box.centre();
		return marker + (this.dragged.kind === 'line' ? `<path class="insp-draw" d="M${xy(a)}L${xy(b)}" fill="none"/>`
			: this.dragged.kind === 'rect' ? `<rect class="insp-draw" x="${num(box.min.x)}" y="${num(box.min.y)}" width="${num(size.x)}" height="${num(size.y)}" fill="none"/>`
			: `<ellipse class="insp-draw" cx="${num(c.x)}" cy="${num(c.y)}" rx="${num(size.x / 2)}" ry="${num(size.y / 2)}" fill="none"/>`);
	}

	// a rectangle or ellipse as a contour, running the way a TrueType outer contour does; an ellipse is made of cubic curves
	// where the points may be cubic, and of eight quadratic ones where not
	protected addShapeContour(kind: ShapeKind, a: float2, b: float2) {
		if (!this.canStructure())
			return;
		const inv = this.matrix.inverse(), p = this.points()!;
		const first = p.length;
		const put = (w: float2, flags: number) => { p.push(this.vertex(inv.mulPos(w), flags)); };
		if (kind === 'line') {
			// a polygon, a corner for each press: it closes when it comes back to where it began, and Enter or Escape leaves it as it
			// is. Two points are no outline (a font drops them), so the first line is only shown, and the corner after it is the first
			// edit, of a polygon that has three.
			const c = this.chain, end = this.lineContinues();
			if (c && end) {
				const q = this.matrix.mulPos(vec(p[c.s])), count = p.length - c.s;
				if (count >= 3 && b.sub(q).len() * this.view.s < 6) {
					this.chain = undefined;
					this.pickContour(c.s);
					this.commit('Close contour');
					this.draw();
					return;
				}
				put(b, ON_CURVE);
				this.pickContour(c.s);
				this.commit(count === 2 ? 'Draw polygon' : 'Extend contour');
				this.draw();
				return;
			}
			put(a, ON_BEGIN);
			put(b, ON_CURVE);
			this.chain = {s: first};
			this.pickContour(first);
			this.draw();
			return;
		}
		const box = float2.extent.from([a, b]), {min, max} = box;
		if (kind === 'rect') {
			put(float2(min.x, max.y), ON_BEGIN);
			put(min, ON_CURVE);
			put(float2(max.x, min.y), ON_CURVE);
			put(max, ON_CURVE);
		} else {
			// from the left, round clockwise as seen: P(a) is the point at angle a, and the tangent there goes with a falling
			const centre = box.centre(), r = box.size().scale(0.5);
			const P = (a: number, k = 1) => centre.add(float2(Math.cos(a), -Math.sin(a)).mul(r).scale(k));
			const T = (a: number) => float2(Math.sin(a), Math.cos(a)).mul(r);
			put(P(Math.PI), ON_BEGIN);
			if (this.cubic) {
				const k = 0.5523;
				for (let i = 0; i < 4; i++) {
					const a0 = Math.PI - i * Math.PI / 2, a1 = a0 - Math.PI / 2, q = P(a1);
					put(P(a0).add(T(a0).scale(k)), OFF_BEZ3);
					put(q.sub(T(a1).scale(k)), OFF_BEZ3);
					if (i < 3)
						put(q, ON_CURVE);
				}
			} else {
				for (let i = 0; i < 8; i++) {
					const a = Math.PI - i * Math.PI / 4;
					put(P(a - Math.PI / 8, 1 / Math.cos(Math.PI / 8)), OFF_BEZ2);
					if (i < 7)
						put(P(a - Math.PI / 4), ON_CURVE);
				}
			}
		}
		this.pickContour(first);
		this.commit(`Draw ${kind}`);
		this.draw();
	}

	// Points dragged together (a contour, say): they are moved by the pointer's moves, and with Alt turned about the middle of their box
	// (as they were picked) by the angle the pointer goes round the middle of them as they are; the two add up, so Alt may be pressed and
	// let go during the drag. Shift turns them in steps of 15 degrees, and the move keeps to the grid.
	private dragGroup(c: GroupDrag, w: float2, alt: boolean, shift: boolean) {
		const world		= c.orig.map(v => this.matrix.mulPos(vec(v)));
		const centre	= float2.extent.from(world).centre();
		const last		= c.last ?? c.w;
		c.t ??= float2(0, 0);
		c.angle ??= 0;
		if (alt) {
			const o = centre.add(c.t);
			c.angle += w.sub(o).atan2() - last.sub(o).atan2();
		} else {
			c.t = c.t.add(w.sub(last));
		}
		c.last = w;
		const angle = shift ? Math.round(c.angle / (Math.PI / 12)) * Math.PI / 12 : c.angle;
		const step = roundTo(c.t, this.snapStep()), t = angle ? step : this.snapMove(step, float2.extent.from(world));
		const rotate = float2.rotate(angle), inv = this.matrix.inverse(), p = this.points()!;
		world.forEach((v, i) => {
			const l = this.landed(inv.mulPos(rotate.mul(v.sub(centre)).add(centre).add(t)));
			p[c.at[i]].x = l.x;
			p[c.at[i]].y = l.y;
		});
		this.drag!.rotated = angle !== 0;
	}

	private shift(i: number, d: float2) {
		const v = this.points()![i];
		v.x = clean(v.x + d.x);
		v.y = clean(v.y + d.y);
	}

	// the controls either side of an on-curve point, which go where it goes
	private handlesOf(k: number) {
		const p = this.points()!, {s, e} = this.contourOf(k), out: number[] = [];
		if (isControl(p[k].flags))
			return out;
		const before = k > s ? k - 1 : e - 1;
		if (before !== k && isControl(p[before].flags))
			out.push(before);
		if (k + 1 < e && isControl(p[k + 1].flags))
			out.push(k + 1);
		return out;
	}

	// the control on the other side of an on-curve point from control k, with the point
	private oppositeOf(k: number) {
		const p = this.points()!, {s, e} = this.contourOf(k);
		if (!isControl(p[k].flags))
			return;
		const wrap = (i: number) => i < s ? e - 1 : i >= e ? s : i;
		for (const d of [-1, 1]) {
			const anchor = wrap(k + d), other = wrap(anchor + d);
			if (anchor !== k && other !== k && !isControl(p[anchor].flags) && isControl(p[other].flags))
				return {anchor, other};
		}
	}

	// that control and how far it is from the point, when the two are in line with it (a smooth join)
	private linkOf(k: number) {
		const o = this.oppositeOf(k);
		if (!o)
			return;
		const p = this.points()!, {anchor, other} = o, at = vec(p[anchor]);
		const a = vec(p[k]).sub(at), b = vec(p[other]).sub(at);
		const la = a.len(), lb = b.len();
		// opposite directions, within about a degree
		if (la > 0 && lb > 0 && a.dot(b) < 0 && Math.abs(a.cross(b)) < 0.02 * la * lb)
			return {anchor, other, length: lb};
	}

	// the opposite control turned to point away from the picked one, at the distance it was
	alignOpposite() {
		const k = this.lone(), o = k >= 0 ? this.oppositeOf(k) : undefined;
		if (!this.canStructure() || !o)
			return;
		const p = this.points()!, a = vec(p[o.anchor]);
		if (vec(p[k]).eq(a))
			return this.refuse('the control is on its point, so has no direction');
		this.keepStraight({...o, length: vec(p[o.other]).sub(a).len()}, p[k]);
		this.commit('Align handles');
		this.draw();
	}

	// the linked control turned to stay in line with the one dragged, at the distance it was
	private keepStraight(link: {anchor: number, other: number, length: number}, dragged: curveVertex) {
		const p = this.points()!, a = vec(p[link.anchor]), o = p[link.other];
		const d = a.sub(vec(dragged)), len = d.len();
		if (len === 0)
			return;
		const to = a.add(d.scale(link.length / len));
		o.x = clean(to.x);
		o.y = clean(to.y);
	}

	// the selected points moved, with the handles of those on-curve
	nudge(d: float2) {
		if (!this.canEdit() || !this.selection.size)
			return;
		this.carried().forEach(i => this.shift(i, d));
		this.draw();
		// (nudges in a row of the same points are one edit)
		const name = this.selectionName(), at = [...this.selection].sort((a, b) => a - b);
		this.commit(`Move ${name}`, name === 'point' ? `point ${at[0]}` : name === 'contour' ? `contour ${at[0]}` : `${name} ${at.join(',')}`);
	}

	selectContour(of: number) {
		if (!this.canStructure())
			return;
		this.pickContour(of);
		this.draw();
	}

	// the contours that have points selected deleted
	deleteContour() {
		const gone = this.canStructure() ? this.selectedContours() : [];
		if (!gone.length)
			return;
		const p = this.points()!;
		for (const {s, e} of gone.reverse())
			p.splice(s, e - s);
		this.selectPoints([]);
		this.hover = -1;
		this.commit(gone.length > 1 ? 'Delete contours' : 'Delete contour');
		this.draw();
	}

	// The contours that have points selected, or all of them when none has, with fewer points, within `simplifyPx` pixels of the view
	// of where they were. The result is shown in place while the tolerance is set (the menu's value item) and then kept (Enter, a click
	// on its icon or on the drawing) or put back (Escape).
	private beginSimplify() {
		const p = this.points();
		if (!p || !this.simplifyPoints || !this.canStructure() || this.simplifying)
			return;
		const chosen = this.selectedContours();
		const parts = (chosen.length ? chosen : [{s: 0, e: p.length}]).map(({s, e}) => ({s, len: e - s}));
		this.simplifying = {parts, orig: parts.map(({s, len}) => p.slice(s, s + len).map(v => ({...v}))), target: p, token: 0};
		void this.previewSimplify();
	}

	// what is simplified (or was, put back) in place of what is there now, each part where it is now
	private replaceParts(sim: NonNullable<PathEditor['simplifying']>, contents: curveVertex[][]) {
		let moved = 0;
		sim.parts.forEach((part, i) => {
			part.s += moved;
			sim.target.splice(part.s, part.len, ...contents[i]);
			moved += contents[i].length - part.len;
			part.len = contents[i].length;
		});
	}

	private setSimplify(px: number) {
		this.simplifyPx = px;
		if (this.simplifying)
			void this.previewSimplify();
		else
			this.beginSimplify();
	}

	// the contour as it was, simplified to the tolerance that is set, in place of what is there
	private async previewSimplify() {
		const sim = this.simplifying, simplify = this.simplifyPoints?.bind(this);
		if (!sim || !simplify)
			return;
		const token = ++sim.token;
		const tol = this.simplifyPx / (Math.sqrt(Math.abs(this.matrix.det())) * this.view.s);
		try {
			const results = await Promise.all(sim.orig.map(o => simplify(o, this.rounding ? tol / 2 : tol)));
			if (this.simplifying !== sim || token !== sim.token || this.points() !== sim.target)
				return;
			this.replaceParts(sim, results.map(r => r.map(v => this.vertex(vec(v), v.flags))));
			this.selectPoints([]);
			this.hover = -1;
			this.notice = `${this.simplifiedCounts(sim)} points within ${this.simplifyPx} px · Enter keeps it, Esc puts it back`;
			this.draw();
		} catch (error: any) {
			this.refuse(String(error?.message ?? error));
		}
	}

	// the preview kept (recorded as an edit) or put back as it was
	private endSimplify(apply: boolean) {
		const sim = this.simplifying;
		if (!sim)
			return;
		this.simplifying = undefined;
		sim.token++;
		if (this.points() !== sim.target)
			return;
		if (apply) {
			this.commit('Simplify');
			this.refuse(`points simplified: ${this.simplifiedCounts(sim)}`);
		} else {
			this.replaceParts(sim, sim.orig);
			this.notice = '';
			this.draw();
		}
	}
	private simplifiedCounts(sim: NonNullable<PathEditor['simplifying']>) {
		return `${sim.orig.reduce((n, o) => n + o.length, 0)} → ${sim.parts.reduce((n, p) => n + p.len, 0)}`;
	}

	// the menu's simplify: the tolerance is a value to wheel or drag along presets, which shows the result as it is set; a click
	// on it keeps what is shown
	private simplifyItem(): CascadeItem {
		const tolerance = valueItem({
			label:		'tol',
			caption:	'Simplify, staying within',
			get:		() => this.simplifyPx,
			set:		v => { this.setSimplify(v); return true; },	// (a preset previews it, with the menu kept open: not the item's own select, which keeps it)
			min:		0.25,
			max:		20,
			step:		(v, steps) => {
				return Math.round(v * 1.2 ** steps * 4) / 4;
				//return n === v ? v + Math.sign(steps) * 0.25 : n;
			},
			presets:	[0.5, 1, 1.5, 2, 3, 5, 8, 12, 20],
			resolution:	0.25,
			format:		v => `${+v.toFixed(2)} px`,
		});
		return {
			...tolerance,
			id:			'simplify',
			face:		() => this.simplifying ? valueFace('tol', `${+this.simplifyPx.toFixed(2)}`) : svgFace(icons.simplify),
			caption:	() => this.simplifying ? `${tolerance.caption()} · click to keep it` : 'Simplify the outline: scroll or drag to see the result',
			active:		() => !!this.simplifying,
			select:		() => {
				if (!this.simplifying) {
					this.beginSimplify();
					return true;
				}
				this.endSimplify(true);
			},
		};
	}

	// The selected points deleted: contours all of whose points are selected go whole, and the other points one at a time, from the last;
	// one that cannot go (its contour would be too small) is kept, and said why
	deletePoint() {
		if (!this.canStructure() || !this.selection.size)
			return;
		const whole = this.selectedContours(true), inWhole = new Set(whole.flatMap(c => range(c.s, c.e)));
		if (inWhole.size === this.selection.size)
			return this.deleteContour();
		const p = this.points()!, one = this.lone() >= 0;
		// (each found again by what it is, as one may take others with it: an open end, the controls before it)
		const vertices = [...this.selection].filter(i => !inWhole.has(i)).sort((a, b) => b - a).map(i => p[i]);
		for (const {s, e} of whole.reverse())
			p.splice(s, e - s);
		let done = whole.length, why: string | undefined;
		for (const v of vertices) {
			const k = p.indexOf(v);
			if (k >= 0) {
				const no = this.removePoint(k);
				if (no)
					why = no;
				else
					done++;
			}
		}
		if (!done)
			return this.refuse(why!);
		this.selectPoints([]);
		this.hover = -1;
		this.commit(one ? 'Delete point' : 'Delete points');
		this.draw();
		if (why)
			this.refuse(`some points were kept: ${why}`);
	}

	// point k taken out of its contour, or why it cannot be
	private removePoint(k: number): string | undefined {
		const p = this.points()!, {s, e} = this.contourOf(k);
		if (this.knots && !isControl(p[k].flags))
			return this.removeKnot(k);
		const flag = (i: number) => i >= s && i < e ? p[i].flags : -1;
		const open = flag(e - 1) === ON_END;
		let from = k, count = 1;
		const last = open && k === e - 1;
		if (last) {
			// the end of an open contour goes with the controls before it, and the on-curve point then before it ends the contour
			while (isControl(flag(from - 1))) {
				from--;
				count++;
			}
		}
		if (e - s - count < (open ? 2 : 3))
			return `a contour needs at least ${open ? 2 : 3} points`;
		if (k === s) {
			if (flag(s + 1) !== ON_CURVE || flag(e - 1) === OFF_BEZ3)
				return 'the next point must be on-curve to begin the contour';
			p[(s + 1)].flags = flag(s);
		}
		p.splice(from, count);
		if (last)
			p[(from - 1)].flags = ON_END;
		this.reflag(from > s ? from - 1 : from);
	}

	//--- welding: an on-curve point dragged onto another ---------------------------------

	// The on-curve point that on-curve point k, dragged to the screen point sp, would be welded to, if one is under it
	private weldTarget(k: number, sp: float2) {
		const p = this.points()!;
		if (!this.canStructure() || isControl(p[k].flags))
			return;
		let best: number | undefined, bestD = 10 * 10;
		for (let t = 0; t < p.length; t++) {
			const d = t !== k && !isControl(p[t].flags) ? this.toScreen(vec(p[t])).sub(sp).lensq() : Infinity;
			if (d < bestD && this.weldOf(k, t)) {
				best	= t;
				bestD	= d;
			}
		}
		return best;
	}

	// How on-curve points k and t would be welded, if they can be: the ends of an open contour close it; neighbours along a contour
	// become one, the piece between them gone; and ends of two open contours join them into one. Others are not: they would cut a
	// contour in two, or make it branch. A contour is left with at least what one needs (two points open, three closed).
	private weldOf(k: number, t: number): {kind: 'close'} | {kind: 'merge', a: number, b: number} | {kind: 'join'} | undefined {
		const p = this.points()!, A = this.contourOf(k), B = this.contourOf(t);
		const open = (c: {s: number, e: number}) => p[c.e - 1].flags === ON_END;
		const isEnd = (i: number, c: {s: number, e: number}) => open(c) && (i === c.s || i === c.e - 1);
		if (A.s !== B.s)
			return isEnd(k, A) && isEnd(t, B) ? {kind: 'join'} : undefined;

		const {s, e} = A, least = open(A) ? 2 : 3;
		if (isEnd(k, A) && isEnd(t, A))
			return e - s - 1 >= 3 ? {kind: 'close'} : undefined;
		const ons: number[] = [];
		for (let i = s; i < e; i++)
			if (!isControl(p[i].flags))
				ons.push(i);
		const i = ons.indexOf(k), j = ons.indexOf(t), n = ons.length;
		// (a the one before, b the one after, round the end of a closed contour)
		const [a, b] = j === i + 1 ? [k, t] : i === j + 1 ? [t, k] : !open(A) && Math.abs(i - j) === n - 1 ? [ons[n - 1], ons[0]] : [-1, -1];
		const gone = a < 0 ? Infinity : b > a ? b - a : e - a;
		return e - s - gone >= least ? {kind: 'merge', a, b} : undefined;
	}

	// On-curve point k, dragged onto t (and so where it is), welded to it as one edit
	private weld(k: number, t: number) {
		const how = this.weldOf(k, t);
		if (!how)
			return;
		const p = this.points()!, A = this.contourOf(k);
		let at: number;
		switch (how.kind) {
			case 'close':
				// its last point goes, as it is where the first one is, and the controls that led to it lead back to the first
				p.splice(A.e - 1, 1);
				at = A.s;
				break;
			case 'merge': {
				// the controls between them go, and the one after them; but the begin of a closed contour stays, and the one before it goes
				// with the controls after that, the end of the contour. What either had on its other side stays with what is left.
				const {a, b} = how;
				if (b > a) {
					const end = p[b].flags === ON_END;
					p.splice(a + 1, b - a);
					if (end)
						p[a].flags = ON_END;
					at = a;
				} else {
					p.splice(a, A.e - a);
					at = A.s;
				}
				break;
			}
			case 'join': {
				// the two run on into one: the first ending at k, the other beginning at t, each turned round if it runs the other way
				const B = this.contourOf(t), take = (c: {s: number, e: number}) => p.slice(c.s, c.e).map(v => ({...v}));
				const first = k === A.s ? reverseCurve(take(A)) : take(A), then = t === B.e - 1 ? reverseCurve(take(B)) : take(B);
				first.pop();
				then[0].flags = ON_CURVE;
				const [lo, hi] = A.s < B.s ? [A, B] : [B, A];
				p.splice(hi.s, hi.e - hi.s);
				p.splice(lo.s, lo.e - lo.s, ...first, ...then);
				at = lo.s + first.length;
				break;
			}
		}
		this.reflag(at);
		this.selectPoints([], at);
		this.hover			= -1;
		this.chain			= undefined;
		this.commit(how.kind === 'close' ? 'Close contour' : how.kind === 'join' ? 'Join contours' : 'Weld points');
		this.draw();
	}

	// An on-curve point deleted with its handles: its neighbours are joined by theirs. At an end of an open contour, the handles of the
	// piece to it go too, and the next point is the end. (Or why it cannot be.)
	private removeKnot(k: number): string | undefined {
		const p = this.points()!, {s, e} = this.contourOf(k), open = p[e - 1].flags === ON_END;
		const gone = new Set([k, ...this.handlesOf(k)]);
		if (open && k === s)
			for (let i = s + 1; i < e && isControl(p[i].flags); i++)
				gone.add(i);
		if (open && k === e - 1)
			for (let i = e - 2; i > s && isControl(p[i].flags); i--)
				gone.add(i);
		const rest = p.slice(s, e).filter((_, i) => !gone.has(s + i));
		if (rest.length < (open ? 2 : 3))
			return `a contour needs at least ${open ? 2 : 3} points`;
		// (a closed contour begins on-curve: the handles before its new begin go round to its end, where they lead back to it)
		const lead = rest.findIndex(v => !isControl(v.flags));
		rest.push(...rest.splice(0, lead));
		rest.forEach((v, i) => {
			if (!isControl(v.flags))
				v.flags = i === 0 ? ON_BEGIN : open && i === rest.length - 1 ? ON_END : ON_CURVE;
		});
		p.splice(s, e - s, ...rest);
		this.reflag(s);
	}

	// the selected points made on-curve if they are controls, or controls if not; but not those of contours selected whole (a contour is
	// not made all controls), nor the begin or end of a contour
	togglePoint() {
		if (!this.canStructure() || !this.selection.size)
			return;
		const p = this.points()!, whole = new Set(this.selectedContours(true).flatMap(c => range(c.s, c.e)));
		const at = [...this.selection].filter(i => !whole.has(i));
		const ok = at.filter(i => !isBegin(p[i].flags) && p[i].flags !== ON_END);
		if (!ok.length)
			return at.length ? this.refuse('a contour begins and ends on-curve') : undefined;
		for (const i of ok)
			p[i].flags = isControl(p[i].flags) ? ON_CURVE : OFF_BEZ2;
		for (const i of ok)
			this.reflag(i);
		this.commit('Change point type');
		this.draw();
	}

	// the controls between two on-curve points, which are quadratic when there is one of them or cubics cannot be made, and
	// cubic when there are more (as a chain of cubics with an on-curve point implied between each pair, where an odd one is
	// the control of a quadratic). The contour of point `at` is set to that after an edit.
	private reflag(at: number) {
		const p = this.points()!, {s, e} = this.contourOf(Math.max(0, Math.min(at, p.length - 1)));
		for (let i = s; i < e; i++) {
			if (!isControl(p[i].flags))
				continue;
			let j = i;
			while (j < e && isControl(p[j].flags))
				j++;
			const flags = this.cubic && j - i > 1 ? OFF_BEZ3 : OFF_BEZ2;
			for (let k = i; k < j; k++)
				p[k].flags = flags;
			i = j;
		}
	}

	// what the outline is drawn as: a line, a quadratic or a cubic each, with where each of its points is in the points, or -1 for
	// one that is implied (halfway between two controls)
	private pieces() {
		return pieces(this.points()!);
	}

	// the place on the outline nearest a place on the screen, if near enough to be meant: the piece it is on, and how far along it
	curveAt(sp: float2) {
		if (!this.points())
			return;
		const here = this.toLocal(sp);
		let best: {piece: Piece, t: number} | undefined, bestD = 8 * 8;
		for (const piece of this.pieces()) {
			const bez = curveOf(piece), t = bez.closestParam(here);
			const d = this.toScreen(bez.evaluate(t)).sub(sp).lensq();
			if (d < bestD && t > 0.001 && t < 0.999) {
				bestD = d;
				best = {piece, t};
			}
		}
		return best;
	}

	// a point put on a piece of the outline, leaving the shape as it was: the piece's controls become those of its two halves, and
	// a point of it that was only implied is made real. The new points are on whole units where the outline is in them, which
	// moves the curve by up to a unit or so.
	insertAt(piece: Piece, t: number) {
		if (!this.canStructure())
			return;
		const {points, at} = piece, last = points.length - 1;
		const p = this.points()!;
		let k: number;
		if (last === 1) {
			p.splice(at[0] + 1, 0, this.vertex(lerp(points[0], points[1], t), ON_CURVE));
			k = at[0] + 1;
		} else {
			const inner = curveOf(piece).splitAt(t).control.slice(1, -1), middle = (inner.length - 1) / 2, flags = last === 2 ? OFF_BEZ2 : OFF_BEZ3;
			const start = at[0] < 0 ? [this.vertex(points[0], ON_CURVE)] : [], end = at[last] < 0 ? [this.vertex(points[last], ON_CURVE)] : [];
			p.splice(at[1], last - 1, ...start, ...inner.map((v, k) => this.vertex(v, k === middle ? ON_CURVE : flags)), ...end);
			k = at[1] + start.length + middle;
		}
		this.selectPoints([], k);
		this.reflag(k);
		this.commit('Insert point');
		this.draw();
	}

	// a control put on a piece of the outline, leaving the shape as it was: a line becomes a quadratic, with its control halfway, and
	// a quadratic a cubic, with the two controls that give the same curve. A cubic cannot be raised.
	insertControl(piece: Piece) {
		if (!this.canStructure() || !this.canRaise(piece))
			return;
		const {points, at} = piece, p = this.points()!;
		const make = (q: float2, flags: number) => this.vertex(q, flags);
		let k: number;
		if (points.length === 2) {
			p.splice(at[0] + 1, 0, make(lerp(points[0], points[1], 0.5), OFF_BEZ2));
			k = at[0] + 1;
		} else {
			// an on-curve point that was only implied is made real, as the controls either side of it no longer imply it
			const [a, c, b] = points;
			const start = at[0] < 0 ? [make(a, ON_CURVE)] : [], end = at[2] < 0 ? [make(b, ON_CURVE)] : [];
			p.splice(at[1], 1, ...start, make(lerp(a, c, 2 / 3), OFF_BEZ3), make(lerp(b, c, 2 / 3), OFF_BEZ3), ...end);
			k = at[1] + start.length;
		}
		this.selectPoints([], k);
		this.reflag(k);
		this.commit('Insert control');
		this.draw();
	}

	canRaise(piece: Piece) {
		return piece.points.length === 2 || (piece.points.length === 3 && this.cubic);
	}

	//--- the pointer ----------------------------------------------------------------

	/** The editor in its own stack over its drawing, with the view under it (for the wheel, and for where the editor has no press). */
	protected attach() {
		const stack = Input.on(this.svg);
		stack.add(this.own, Place.view);
		stack.add(this.input, Place.editor);
	}

	// (what is drawn, under the pointer: a layer of the stack over the drawing (navigate.ts), its own unless a page puts it in another's)
	readonly input: InputLayerHooks = {
		press:	e => this.press(e),
		hover:	e => this.active() ? this.hovered(e) : undefined,
		leave:	() => {
			if (!this.drag && this.hover >= 0) {
				this.hover = -1;
				this.draw();
			}
		},
		menu:	e => this.active() && this.menuEvent(e),
	};

	// A press: of a point, which is dragged (with the others selected, if it is one of them); of the outline, which drags its contour; of
	// what the page takes (a handle); or of empty ground, which is the view's (a drag moves it, a click selects nothing), or with Shift a
	// box to select the points in.
	// With Shift a point or contour is added to what is selected, or taken out of it if it was.
	// (The right button, or Ctrl with the left, which a Mac takes for it, drags the view too, and is for the context menu when it has not moved.)
	// (A press on a ruler, or on a guide where it can be taken hold of, is the guide's; Cmd, or Ctrl off a Mac, takes hold of one anywhere.)
	private press(e: PointerEvent): Drag | undefined {
		if (!this.active() || ctrlClick(e))
			return;
		if (e.button === 2)
			return this.holdView(e);
		if (e.button !== 0)
			return;

		const sp = this.local(e);
		if (this.hasRulers()) {
			const view = this.guideView(), redraw = () => this.draw();
			const ruler = Guides.stripAt(view, sp);
			const takes = !ruler && this.takesGuide(e, sp);
			for (const g of this.guideSets()) {
				const drag = ruler ? g.pressStrip(view, redraw, sp, false) : takes ? g.pressGuide(view, redraw, sp) : undefined;
				if (drag)
					return drag;
			}
			const guide = ruler ? this.shownGuides()?.pressStrip(view, redraw, sp) : undefined;		// (a new one)
			if (guide)
				return guide;
		}

		if (e.ctrlKey)
			return;
		this.pressed(e);
		const drag = this.drag;
		if (drag && drag.point === undefined && !drag.group && !drag.custom && !drag.kept) {
			this.drag = undefined;
			return this.holdView(e);
		}
		return {move: e => this.dragTo(e), end: e => this.released(e)};
	}

	// The view held by a press of empty ground, or of the right button: it moves with the pointer, and let go without having moved it is a
	// click, which selects nothing, or the menu (the browser's own `contextmenu` event, which comes at the press or the release, or
	// not at all for this, is told apart by `menuEvent`).
	private holdView(e: PointerEvent): Drag | undefined {
		const hold = this.nav?.hold(e), right = e.button === 2;
		if (!hold)
			return;
		this.rightDown = right;
		this.menuSeen = false;
		return {
			move: m => {
				this.svg.style.cursor = 'grabbing';
				hold.move?.(m);
			},
			end: (r, moved) => {
				hold.end?.(r, moved);
				if (right) {
					this.rightDown = false;
					this.menuAfter = !this.menuSeen;
				}
				if (moved)
					return;
				if (right) {
					this.prepareMenu(e);
					this.showMenu(e.clientX, e.clientY);
				} else {
					this.emptyClick(e);
				}
			},
		};
	}
	private rightDown	= false;	// the right button is down, and the view held by it
	private menuSeen	= false;	// the browser's menu event came while it was
	private menuAfter	= false;	// the right button has been let go, and the menu event is yet to come

	private pressed(e: PointerEvent) {
		// a press on the drawing keeps a simplification that is shown
		this.endSimplify(true);
		const here = this.local(e), editable = this.canEdit(), at = float2(e.clientX, e.clientY);
		const taken = this.xf ? this.transformDrag(e, here) : this.capture(e, here) ?? this.shapeDrag(here, e);
		if (taken) {
			this.drag = {at, moved: false, custom: {...taken, w: this.toWorld(here)}};
			return;
		}
		const point = editable ? this.pointAt(here, e.altKey) : -1;
		// a point of an outline that cannot be edited says why, instead of nothing happening
		if (!editable && this.points() && this.pointAt(here) >= 0)
			this.refuse(this.readOnlyReason());
		this.drag = {at, moved: false};
		if (point >= 0) {
			if (e.shiftKey && this.selection.has(point)) {
				this.selection.delete(point);
				if (this.picked === point)
					this.picked = -1;
				this.outlined = false;
				this.drag.kept = true;
			} else if (e.shiftKey) {
				this.selection.add(point);
				this.picked = point;
				this.outlined = false;
				this.groupDrag(here);
			} else if (this.selection.has(point) && this.selection.size > 1 && !this.outlined) {
				// (one of those selected drags them all, and a click on it selects it alone)
				this.picked = point;
				this.groupDrag(here, [point]);
			} else {
				this.selectPoints([], point);
				this.drag.point = point;
				this.drag.link = this.linkOf(point);
			}
			this.draw();
			return;
		}
		// a contour is picked by its outline, and is then dragged as a whole (with the rest of what is selected, if it is selected already)
		const hit = editable ? (e.target as Element).closest<SVGElement>('[data-contour]') : null;
		if (hit) {
			const c = this.contourOf(+hit.dataset.contour!), all = range(c.s, c.e), was = this.whole(c);
			if (e.shiftKey && was) {
				all.forEach(i => this.selection.delete(i));
				if (all.includes(this.picked))
					this.picked = -1;
				this.outlined = false;
				this.drag.kept = true;
			} else if (e.shiftKey) {
				all.forEach(i => this.selection.add(i));
				this.outlined = false;
				this.groupDrag(here);
			} else if (was && this.selection.size > all.length) {
				this.groupDrag(here, all);
			} else {
				this.pickContour(c.s);
				this.groupDrag(here);
			}
			this.draw();
			return;
		}
		// the page may change what is selected in taking the press, which clears a drag
		const drag = this.drag, handler = this.grab(e, here);
		this.drag = drag;
		if (handler)
			drag.custom = {...handler, w: this.toWorld(here)};
		else if (e.shiftKey && this.tool === 'select')
			drag.custom = {...this.marqueeDrag(here), w: this.toWorld(here)};
	}

	// what is selected dragged by a press at a place on the screen; `only` is what a click there (one that does not move) selects
	private groupDrag(sp: float2, only?: number[]) {
		const at = this.carried(), p = this.points()!;
		this.drag!.group = {at, orig: at.map(i => ({...p[i]})), w: this.toWorld(sp), only};
	}

	private dragTo(e: PointerEvent) {
		const here = this.local(e), drag = this.drag;
		// how far the pointer has gone from the press, as the sum of the two ways
		const travel = () => { const d = drag!.at.sub(float2(e.clientX, e.clientY)); return Math.abs(d.x) + Math.abs(d.y); };
		if (drag?.point !== undefined) {
			if (travel() > 2)
				drag.moved = true;
			if (drag.moved) {
				const p = this.points()!, other = this.weldTarget(drag.point, here);
				// (taken to a point it can be welded to, it lands on it, which is shown, and they are welded when it is let go)
				const to = other !== undefined ? vec(p[other]) : this.snapped(here);
				if (other !== drag.weld) {
					drag.weld = other;
					this.hover = other ?? -1;
				}
				const q = p[drag.point], d = to.sub(vec(q));
				q.x = to.x;
				q.y = to.y;
				this.handlesOf(drag.point).forEach(i => this.shift(i, d));
				// Alt breaks the link for the rest of the drag, as letting go of it just before the button would re-join them
				if (e.altKey)
					drag.link = undefined;
				if (drag.link)
					this.keepStraight(drag.link, q);
				this.draw();
			}
			return;
		}
		if (drag?.custom) {
			if (drag.custom.raw || travel() > 3)
				drag.moved = true;
			if (drag.moved) {
				let d = roundTo(this.toWorld(here).sub(drag.custom.w), drag.custom.raw ? 0 : this.snapStep());
				if (drag.custom.box && !drag.custom.raw)
					d = this.snapMove(d, drag.custom.box);
				drag.custom.move(float2(clean(d.x), clean(d.y)), e);
				this.draw();
			}
			return;
		}
		if (drag?.group) {
			if (travel() > 2)
				drag.moved = true;
			if (drag.moved) {
				this.dragGroup(drag.group, this.toWorld(here), e.altKey, e.shiftKey);
				this.draw();
			}
			return;
		}
	}

	// what is under the pointer, and the cursor for it: a cross on a point, which moves it; a four-way arrow along a curve, which moves the
	// whole contour; an arrow over something the page can drag (a fill); a hand elsewhere, which moves the view
	private hovered(e: PointerEvent) {
		const here = this.local(e);
		if (this.hasRulers()) {
			let guide: string | undefined;
			const view = this.guideView(), sets = this.guideSets();
			if (Guides.stripAt(view, here))
				guide = sets.map(g => g.hoverStrip(view, here, false)).find(Boolean) ?? this.shownGuides()?.hoverStrip(view, here);
			else if (this.takesGuide(e, here))
				guide = sets.map(g => g.hoverGuide(view, here)).find(Boolean);

			if (guide) {
				if (this.hover >= 0) {
					this.hover = -1;
					this.draw();
				}
				return guide;
			}
		}
		if (this.xf) {
			const xf = this.xf;
			return xf.box.cursor(xf.box.part(this.toWorld(here), this.handleRadius()));
		}
		if (this.tool === 'line' && (this.lineStart || this.lineContinues())) {
			this.lineHover = {p: this.snapWorld(this.toWorld(here)), shift: e.shiftKey};
			this.draw();
		}
		const mine = this.hoverCursor(here);
		if (mine)
			return mine;
		const at = this.pointAt(here);
		if (at !== this.hover) {
			this.hover = at;
			this.draw();
		}
		return at >= 0 ? 'crosshair' : (e.target as Element).closest('[data-contour]') ? 'move' : this.draggable(e.target as Element) ? 'default' : e.shiftKey && this.tool === 'select' ? 'crosshair' : 'grab';
	}

	private released(e: PointerEvent) {
		const drag = this.drag;
		this.drag = undefined;
		if (drag?.custom)
			drag.custom.end(drag.moved);
		else if (drag?.point !== undefined && drag.moved && drag.weld !== undefined)
			this.weld(drag.point, drag.weld);
		else if (drag?.point !== undefined && drag.moved)
			this.commit('Move point');
		else if (drag?.group) {
			const only = drag.group.only;
			if (drag.moved)
				this.commit(`${drag.rotated ? 'Rotate' : 'Move'} ${this.selectionName()}`);
			else if (only) {
				if (only.length > 1)
					this.pickContour(only[0]);
				else
					this.selectPoints([], only[0]);
				this.draw();
			}
		} else if (drag?.kept) {
			this.draw();
		}
	}

	// a click on empty ground (the press, which the view took hold of) picks the point there, or on nothing selects nothing (but with
	// Shift leaves what is selected)
	private emptyClick(e: PointerEvent) {
		const here = this.local(e), k = this.pointAt(here, e.altKey);
		if (k >= 0)
			this.selectPoints([], k);
		else if (!e.shiftKey)
			this.selectPoints([]);
		this.draw();
		if (k < 0 && !e.shiftKey)
			this.clicked(e, here);
	}

	// A `contextmenu` event: the menu, unless it is the right button's, which brings it up when it is let go without having moved the view
	// (the event comes with the press, or after the release, as the system has it).
	private menuEvent(e: MouseEvent) {
		if (this.rightDown)
			this.menuSeen = true;
		else if (this.menuAfter)
			this.menuAfter = false;
		else {
			this.prepareMenu(e);
			this.showMenu(e.clientX, e.clientY);
		}
		return true;
	}

	// what the menu is of: a ruler's, or the point or outline under the pointer (which is picked), or the whole element
	private prepareMenu(e: {clientX: number, clientY: number, target: EventTarget | null}) {
		const here = this.local(e);
		this.menuCurve = undefined;
		// (on a ruler, the menu is the guides')
		this.menuRuler = this.hasRulers() ? Guides.stripAt(this.guideView(), here) : undefined;
		if (this.menuRuler) {
			this.menuAt = here;
			return;
		}
		if (this.canEdit()) {
			const at = this.pointAt(here);
			const hit = (e.target as Element).closest<SVGElement>('[data-contour]');
			this.menuScope = at >= 0 || hit ? 'points' : 'element';
			// (over what is selected, the menu is for all of it)
			if (at >= 0 && this.selection.has(at)) {
				this.picked = at;
			} else if (at >= 0) {
				this.selectPoints([], at);
			} else if (hit) {
				this.menuCurve = this.curveAt(here);
				const c = this.contourOf(+hit.dataset.contour!);
				if (!this.whole(c))
					this.pickContour(c.s);
			}
			this.draw();
		} else
			this.menuScope = 'element';
		this.menuAt = here;
	}

	//--- transforming ---------------------------------------------------------------

	private modeItem(): CascadeItem {
		// Choosing one begins the transform, if it is not under way. (A transform of its own cannot distort or warp.) A warp begins again,
		// to cut the outline finer, and one that has been bent is applied before another mode is begun.
		const affine = this.xf ? this.xf.box.affine : this.menuScope === 'element' && !!this.beginElementTransform();
		return choiceItem({
			caption: 'Mode',
			get: () => this.xfMode,
			set: v	=> {
				this.xfMode = v;
				if (!this.xf || (v === 'warp' && this.xf.box.mode !== 'warp') || !this.xf.box.setMode(v))
					this.startTransform();
			},
			main: {id: 'transform-mode'}
		}, modeChoices(affine ? 'affine' : 'any'));
	}
	private xfMode: TransformMode = 'free';

	private handleRadius() {
		return HANDLE * (window.devicePixelRatio || 1) / this.view.s;
	}

	// What is selected, when it is more than a point (with the handles of the points on-curve), or else all the points, with the box round
	// them in the world. For a warp, the contours of what is carried are cut finer, and are carried whole.
	private transformSet(mode = this.xfMode): TransformSet | undefined {
		const p = this.points() ?? [];
		// from the menu over the element (not its points or outline) a page that can carries it by a transform of its own, all of it
		const element	= this.menuScope === 'element' ? this.beginElementTransform() : undefined;
		if (!element && (!p.length || !this.canEdit()))
			return;
		const at		= !element && this.menuScope === 'points' && this.selection.size > 1 ? this.carried() : range(0, p.length);
		const box		= (element && this.elementBounds()) ?? (at.length ? float2.extent.from(at.map(i => this.matrix.mulPos(vec(p[i])))) : undefined);
		const size		= box?.size();
		if (!box || !size || size.x < 1e-6 || size.y < 1e-6) {
			this.refuse('there is no area to transform');
			return;
		}
		const xf		= new BoxTransform(box, mode, element ? 'affine' : 'any');
		if (element)
			return {box: xf, at: [], orig: [], element};
		if (xf.mode === 'warp' && this.canStructure()) {
			const before = p.map(v => ({...v})), fine: number[] = [];
			let moved = 0;
			for (const c of this.contours().filter(c => at.some(i => i >= c.s && i < c.e))) {
				const s = c.s + moved, cut = this.refined(p.slice(s, c.e + moved));
				p.splice(s, c.e - c.s, ...cut);
				fine.push(...range(s, s + cut.length));
				moved += cut.length - (c.e - c.s);
			}
			return {box: xf, at: fine, orig: fine.map(i => ({...p[i]})), before};
		}
		return {box: xf, at, orig: at.map(i => ({...p[i]}))};
	}

	// Contours cut finer for a warp to bend: each piece of them into WARP_CUTS, as curves (cubics, or where there are none quadratics),
	// so that even what is straight bends as the warp does
	private refined(p: curveVertex[]) {
		const out: curveVertex[] = [];
		for (let c = 0; c < p.length;) {
			const {e} = contourRange(p, c), contour = p.slice(c, e), all = pieces(contour), open = contour[contour.length - 1].flags === ON_END;
			c = e;
			if (!all.length) {
				out.push(...contour);
				continue;
			}
			out.push(this.vertex(all[0].points[0], ON_BEGIN));
			all.forEach(({points}, n) => {
				const [a, b] = [points[0], points[points.length - 1]];
				const curve = points.length === 4 ? curveOf({points, at: []}) as bezier3<float2>
					: points.length === 3 ? curveOf({points, at: []}) as bezier2<float2>
					: this.cubic ? new bezier3(a, lerp(a, b, 1 / 3), lerp(a, b, 2 / 3), b) : new bezier2(a, lerp(a, b, 0.5), b);
				for (let k = 0; k < WARP_CUTS; k++) {
					const sub = curve.slice(k / WARP_CUTS, (k + 1) / WARP_CUTS);
					if (sub instanceof bezier3)
						out.push(this.vertex(sub.c1, OFF_BEZ3), this.vertex(sub.c2, OFF_BEZ3));
					else
						out.push(this.vertex(sub.c1, OFF_BEZ2));
					// (a closed contour goes back to where it began without its last point)
					const last = n === all.length - 1 && k === WARP_CUTS - 1;
					if (!last || open)
						out.push(this.vertex(sub instanceof bezier3 ? sub.c3 : sub.c2, last ? ON_END : ON_CURVE));
				}
			});
		}
		return out;
	}

	startTransform() {
		this.endTransform(true);
		this.endChain();
		const xf = this.transformSet();
		if (xf) {
			this.xf = xf;
			// (what is selected and cut finer for a warp is all of what it was cut into)
			if (xf.before)
				this.selectPoints(this.selection.size > 1 ? xf.at : []);
			else
				this.picked = -1;
			this.draw();
		}
	}

	// the points as the box carries them: each from where it was, so that nothing builds up. A mirror turns the contours the
	// other way round, which the outline's fill goes by, so those that close are put back to run as they did.
	private carry(xf: TransformSet, label?: string) {
		if (xf.element) {
			xf.element(affineOf(xf.box.matrix), label);
			return;
		}
		const p			= this.points()!, inv = this.matrix.inverse(), carry = xf.box.carry;
		const area		= (q: float2[]) => q.reduce((a, c, i) => a + c.x * q[(i + 1) % 4].y - q[(i + 1) % 4].x * c.y, 0);
		const mirrored	= area(xf.box.corners) * area(xf.box.box.corners()) < 0;
		const moved		= xf.orig.map(v => {
			const t = carryPoint(carry, this.matrix.mulPos(vec(v)));
			if (isFinite(t.x) && isFinite(t.y)) {
				const {x, y} = this.landed(inv.mulPos(t));
				return {...v, x, y};
			}
		});
		if (mirrored && this.structural()) {
			// (of contours carried whole: the begin stays where it is, and the rest come back round; a point that could not be carried is
			// left as it was)
			const where = new Map(xf.at.map((k, i) => [k, i]));
			for (const {s, e} of this.contours()) {
				const i = where.get(s);
				if (i === undefined || where.get(e - 1) !== i + e - 1 - s)
					continue;
				const contour = moved.slice(i, i + e - s);
				if (contour[contour.length - 1]?.flags !== ON_END && contour.every(v => v)) {
					moved.splice(i, e - s, ...reverseCurve(contour as curveVertex[]));
				}
			}
		}
		moved.forEach((v, i) => Object.assign(p[xf.at[i]], v));
	}

	private transformDrag(e: PointerEvent, sp: float2): DragHandler | undefined {
		const xf	= this.xf!, start = this.toWorld(sp);
		const part	= xf.box.part(start, this.handleRadius());
		if (e.detail === 2 && (part.kind === 'inside' || part.kind === 'surface')) {
			this.endTransform(true);
			return {move() {}, end() {}};
		}
		const bounds	= float2.extent.from(xf.box.quad);
		const to		= xf.box.drag(part, start, d => this.snapMove(roundTo(d, this.snapStep()), bounds));
		const q			= xf.box.quad;
		const handle	= part.kind === 'corner' ? q[part.i] : part.kind === 'edge' ? mid(q[part.i], q[(part.i + 1) % 4]) : part.kind === 'grid' ? xf.box.grid?.[part.i] : undefined;
		const off		= handle?.sub(start);	// (the handle is what lands on a guide, not the pointer)
		return {
			raw: true,
			move: (d, ev) => {
				const p = off ? this.snapWorld(start.add(d).add(off), 0).sub(off) : start.add(d);
				if (to(p, ev))
					this.carry(xf);
			},
			end: () => {},
		};
	}

	// apply it (as an edit) or not
	endTransform(apply: boolean) {
		const xf = this.xf;
		if (xf) {
			this.xf = undefined;
			const moved		= xf.box.moved;
			if (apply && moved && xf.element)
				this.carry(xf, 'Transform');
			else if (apply && moved)
				this.commit('Transform');
			else if (moved && xf.element)
				xf.element(float2x3.identity());
			else if (!xf.element) {
				// (and what was cut finer for a warp, as it was before)
				const p = this.points();
				if (p && xf.before) {
					p.splice(0, p.length, ...xf.before);
					this.selectPoints([]);
				} else if (p)
					xf.orig.forEach((v, i) => Object.assign(p[xf.at[i]], v));
			}
			this.draw();
		}
	}

	// a move of the corners of the box by a function of the middle of the box and the point, done at once
	private quickTransform(label: string, f: (centre: float2, p: float2) => float2) {
		const xf = this.transformSet('free');
		if (xf) {
			const c = xf.box.box.centre();
			xf.box.quad = xf.box.quad.map(p => f(c, p));
			if (xf.element)
				this.carry(xf, label);
			else {
				this.carry(xf);
				this.commit(label);
			}
			this.draw();
		}
	}

	// the box, as lines through it in thirds and its handles, in screen units
	private transformMarkup() {
		const xf = this.xf;
		if (!xf)
			return '';

		const screen	= (p: float2) => xy(this.worldToScreen(p));
		const {edge: corners, lines, handles} = xf.box.outline();

		const r			= 4;
		const grid		= lines.map(([a, b]) => `M${screen(a)}L${screen(b)}`).join('');
		const marks		= handles.map(h => {
			const {x, y} = this.worldToScreen(h);
			return `<rect class="insp-xf-handle" x="${num(x) - r}" y="${num(y) - r}" width="${r * 2}" height="${r * 2}"/>`;
		}).join('');
		return `<path class="insp-xf-grid" d="${grid}"/><path class="insp-xf-box" d="M${corners.map(screen).join('L')}Z"/>${marks}`;
	}

	//--- the menu -------------------------------------------------------------------


	// the menu when it is the whole menu: the guides' on a ruler, a transform under way, or what the page makes of where it came up (a gradient's)
	protected only(): CascadeItem[] | undefined {
		if (this.menuRuler) {
			const view = this.guideView(), redraw = () => this.draw(), horizontal = this.menuRuler === 'left', w = this.toWorld(this.menuAt);
			return [
				...this.bands().flatMap(b => b.markItems(view, redraw, this.menuRuler!, this.menuAt)),
				...this.rulerItems(horizontal, horizontal ? w.y : w.x),
				...this.guides!.items(view, redraw, this.menuRuler, this.menuAt),
			];
		}
		const only = this.menuOnly(this.menuAt);
		if (only)
			return only;
		if (this.xf)
			return [
				op('transform-apply', icons.transform, 'Apply the transform (Enter)', () => this.endTransform(true)),
				op('transform-cancel', icons.deletePoint, 'Cancel the transform (Esc)', () => this.endTransform(false)),
				this.modeItem(),
			];
	}

	/** The editor's items: the page's, the tools, the editing of points and the View item. They are the menu on a page of its own, or
	 *  are merged into the page's (see mergeItems). */
	items(): CascadeItem[] {
		const at = this.menuAt;
		if (!this.active())
			return [];

		const items = this.pageItems(at);
		if (this.canDraw()) {
			const face = (icon: string) => svgFace(icon);
			const shapes: Record<ShapeKind, ToolChoice> = {
				rect:		{value: 'rect', face: face('<rect x="2" y="4" width="12" height="8"/>'), caption: 'Rectangle (drag; Shift square, Alt from centre)'},
				ellipse:	{value: 'ellipse', face: face('<ellipse cx="8" cy="8" rx="6" ry="4.5"/>'), caption: 'Ellipse (drag; Shift circle, Alt from centre)'},
				line:		{value: 'line', face: face('<path d="M3 13L13 3"/>'), caption: 'Line (drag; Shift to 45 degrees, Alt from centre)'},
			};
			const tools: ToolChoice[] = [
				{value: 'select', face: face('<path d="M4 2L12 8L8 9L6 13Z"/>'), caption: 'Select'},
				...this.shapeKinds().map(k => shapes[k]),
				...this.extraTools(),
			];
			items.push(choiceItem({
				caption: 'Tool',
				get: () => this.tool,
				set: v => { this.setTool(v); return false; },
				main: {id: 'tool'}
			}, tools));
		}

		const element = this.menuScope === 'element' && !!this.beginElementTransform();
		if (element || (this.canEdit() && this.points()?.length))
			items.push({
				id:			'transform',
				face:		() => svgFace(icons.transform),
				caption:	() => element ? 'Transform shape' : this.selection.size < 2 ? 'Transform outline' : this.selectionName() === 'contour' ? 'Transform contour' : 'Transform selection',
				children:	() => [
					{...op('transform-free', transformIcons.free, 'Free Transform (Enter applies, Esc cancels)', () => this.startTransform()), children: () => [this.modeItem()]},
					op('flip-h', transformIcons.flipH, 'Flip Horizontal', () => this.quickTransform('Flip horizontal', (c, p) => float2(2 * c.x - p.x, p.y))),
					op('flip-v', transformIcons.flipV, 'Flip Vertical', () => this.quickTransform('Flip vertical', (c, p) => float2(p.x, 2 * c.y - p.y))),
					op('rotate-cw', transformIcons.rotateCW, 'Rotate 90° Clockwise', () => this.quickTransform('Rotate clockwise', (c, p) => float2(c.x - (p.y - c.y), c.y + (p.x - c.x)))),
					op('rotate-acw', transformIcons.rotateACW, 'Rotate 90° Anticlockwise', () => this.quickTransform('Rotate anticlockwise', (c, p) => float2(c.x + (p.y - c.y), c.y - (p.x - c.x)))),
				],
			});

		if (this.canStructure())
			items.push({
				id:			'edit',
				face:		() => svgFace(icons.editPoints),
				caption:	() => 'Edit points',
				children:	() => {
					const one = this.lone(), some = this.selection.size > 0;
					const out: CascadeItem[] = [];
					const curve = this.menuCurve;
					if (curve) {
						out.push(op('insert-here', icons.insert, 'Insert on-curve point here', () => this.insertAt(curve.piece, curve.t)));
						if (this.canRaise(curve.piece))
							out.push(op('insert-control', icons.insertControl, 'Insert off-curve point here', () => this.insertControl(curve.piece)));
					}
					if (one >= 0) {
						out.push(op('delete-point', icons.deletePoint, 'Delete point (Del)', () => this.deletePoint()));
						if (this.oppositeOf(one))
							out.push(op('align', icons.align, 'Align opposite handle', () => this.alignOpposite()));
						out.push(op('toggle', icons.toggle, 'Toggle on-curve / off-curve (T)', () => this.togglePoint()));
					} else if (some && this.selectionName() === 'points') {
						out.push(op('delete-point', icons.deletePoint, 'Delete points (Del)', () => this.deletePoint()));
						out.push(op('toggle', icons.toggle, 'Toggle on-curve / off-curve (T)', () => this.togglePoint()));
					}
					if (some)
						out.push(op('delete-contour', icons.deleteContour, this.selectedContours().length > 1 ? 'Delete contours' : 'Delete contour', () => this.deleteContour()));
					if (this.simplifyPoints)
						out.push(this.simplifyItem());
					return out;
				},
			});

		items.push(this.viewItem());
		return items;
	}

	private viewItem(): CascadeItem {
		return {id: 'view', face: () => svgFace(icons.view), caption: () => 'View', children: () => [
			op('fit', icons.fit, 'Fit (0)', () => this.fit()),
			...this.options.keys.map(n => ({
				...toggleItem({caption: this.options.label(n), face: this.options.icon(n), get: () => this.option(n), set: v => { this.options.set(n, v); this.draw(); }}),
				id: 'view-' + n,
			})),
			...this.hasRulers() ? [this.guides!.viewItem(() => this.draw())] : [],
		]};
	}

	//--- the keyboard ---------------------------------------------------------------

	// the keys of editing and of the view; true when one was used
	key(e: KeyboardEvent): boolean {
		// (Cmd or Ctrl A selects all the points)
		if (this.canEdit() && !this.xf && (e.metaKey || e.ctrlKey) && e.key === 'a' && this.points()?.length) {
			this.selectPoints(range(0, this.points()!.length));
			this.draw();
			return true;
		}
		if (this.canEdit() && !this.xf && this.selection.size) {
			const d = e.shiftKey ? 10 : 1;
			switch (e.key) {
				case 'ArrowLeft':	this.nudge(float2(-d, 0)); 			return true;
				case 'ArrowRight':	this.nudge(float2(d, 0)); 			return true;
				case 'ArrowUp':		this.nudge(float2(0, -d)); 			return true;
				case 'ArrowDown':	this.nudge(float2(0, d)); 			return true;
				case 'Delete': case 'Backspace': this.deletePoint(); 	return true;
				case 't':			this.togglePoint(); 				return true;
			}
		}

		const apply = e.key === 'Enter';
		switch (e.key) {
			case 'Enter': case 'Escape':
				if (this.simplifying)
					this.endSimplify(apply);
				else if (this.xf)
					this.endTransform(apply);
				else if (this.endChain())
					this.draw();
				else if (!apply && this.tool !== 'select')
					this.setTool('select');
				else
					return false;
				return true;
			case '+': case '=':	this.zoom(1.5); 	return true;
			case '-':			this.zoom(1 / 1.5); return true;
			case '0':			this.fit(); 		return true;
		}
		return false;	
	}
}

// The view of an outline editor which has its own: a zoom and an offset (screen = world * s + t, in the drawing's pixels), the point of
// the drawing under the pointer held to it by a drag, and the wheel zooming about it. (An editor over a picture uses the picture's.)
class ViewPan extends Navigate<float2, NavigateHooks, SVGSVGElement> implements View {
	t = float2(0, 0);
	s = 1;

	private local(e: {clientX: number, clientY: number}) {
		const r = this.canvas.getBoundingClientRect();
		return float2(e.clientX - r.left, e.clientY - r.top);
	}
	protected anchorAt(clientX: number, clientY: number) {
		return this.local({clientX, clientY}).sub(this.t).scale(1 / this.s);
	}
	protected grab(anchor: float2) {
		return (e: At) => {
			this.t = this.local(e).sub(anchor.scale(this.s));
			this.hooks.redraw();
		};
	}
	protected zoom(anchor: float2, factor: number, event: At) {
		this.s = Math.max(0.005, Math.min(this.s * factor, 4000));
		this.t = this.local(event).sub(anchor.scale(this.s));
	}
	// (a pinch comes as the wheel with Ctrl held, in smaller steps)
	protected override wheelFactor(e: WheelEvent) {
		return Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.002));
	}
}
