// A picture seen in 3D: its layers (or an array's slices) as sheets in a stack, and its depth standing out of them. Two settings say what
// it is. The spread puts the sheets apart, one behind another, the top layer nearest, seen from the side so that the sheets behind show
// beyond the front one: each can be pointed at, chosen, and dragged by its handle to another place in the order. The relief stands a
// picture with a depth out of its plane: a grid of cells over it, each pushed back by how far the depth says its pixels are, cut where the
// depth changes sharply -- the edge of an object -- and not stretched across it, so what the picture never showed behind it shows as a gap.
// With both, each sheet stands out by its depth where it lies in the stack.
//
// It is one model, with one view and one projection: the picture over its longest side (so it is at most 1 across), x across, y down,
// the front sheet's plane at z = 0 and those behind it along +z, layer i at z = (n - 1 - i) * gap. A point of a sheet with a depth goes
// back from its plane by (1 - nearness) * relief, along its line from the camera that stood in front of the picture, so that from there
// it is still where the flat picture has it; spread, by relief less, so that its farthest rests on its sheet and its nearest stands out. The camera is an Orbit (orbit.ts), which the user moves as in the other 3D views; it starts
// in front of the picture, or, spread, from a pose found by hand (below). It opens from the flat picture by blending from its matrix.
//
// The depth is a layer's nearness (a layer's Depth, in the layer strip, gives it one), 1 the nearest. Spread, each sheet is drawn with the
// depth the layer is drawn on in the picture: its own, or that of the layer with one below it that it is composed over (the host's
// surfaces). Not spread, the picture is drawn as the layers compose it, which a stack of sheets cannot (blend modes, adjustments): a
// surface for each layer with a depth, each over those below it. What lies behind the near edges (a layer's Depth > Fill behind) is one
// of them, a layer below with a nearness of its own, which shows where the picture is cut. The tools draw on the current layer, where
// its sheet is; a press on another sheet, off the current one, chooses it.
//
// A stereo pair is the picture seen by two eyes either side of the home camera, each drawn as big as the picture: what is at the depth that is
// in focus is where it is in the picture for both, what is nearer or farther moves apart. Where an eye sees behind a near edge, it sees what
// is below (the fill, if there is one), or else the bottom surface stretched across its edges. (View > 3D view > Stereo makes them; the view need not be shown.)
// A magic eye (an autostereogram) is the depth seen from the home camera, as a pattern (random dots, or a picture tiled) repeated across each
// row, the nearer the closer together: seen with the eyes parallel, past the picture, each eye's repeat falls on the other's and the depth stands out.

import { createElement } from '@isopodlabs/vscode_utils/webview/shared.js';
import { Canvas3D, ShaderProgram, type Offscreen, type TextureFormat } from '../common/opengl.js';
import type { Pixels } from '../common/pixels.js';
import { Orbit } from '../common/orbit.js';
import { Input, Place, InputLayer } from '../common/navigate.js';
import { float2, float3, float3x3, float4, float4x4, lerp, normalise, matmulExt } from '@isopodlabs/maths/vector';
import { shader, shrunk } from './raster.js';

/** How a stereo pair is seen: how much further apart the eyes see the farthest than the nearest (a part of the picture's width), and the
 *  depth both eyes see where the picture has it (0 the nearest, 1 the farthest), what is nearer standing out of the picture; and what a magic
 *  eye repeats (a picture, tiled; random dots without one) */
export interface Stereo {separation: number, focus: number, pattern?: Pixels<4>}
/** What a stereo picture is: a pair, one for each eye; an anaglyph, both in one (for red and cyan glasses); or a magic eye */
export type StereoKind	= 'pair' | 'anaglyph' | 'magic';
export type StereoOutput = 'anaglyph' | 'magic' | 'side' | 'cross';

export type DepthPixels = Pixels<1, Float32Array<ArrayBuffer>> & {channels: 1};	// (one that says it is a mask, as the constructors make it, so that it goes where Pixels<1 | 4> is taken)
export interface Surface { texture: WebGLTexture, depthtex: WebGLTexture }	// (the picture drawn, and its depth: as big as the picture)

// where a sheet is, and how it is to be drawn, as the view lays it out
export interface Placement {
	matrix:		float4x4;		// from the model's measure to clip space: the same for every sheet, which differ only in how deep they lie
	depth:		number;			// how deep this one lies
	open:		number;			// how far it is shown as a sheet (its veil and outline): 0 not at all, 1 open and spread
	sheet:		float2.extent;	// the whole sheet, in the model's own measure (the longest side is 1)
	current:	boolean;		// it is the one chosen
	hovered:	boolean;		// it is the one pointed at
	outline:	[number, number, number, number];	// the colour of its outline, premultiplied and faded in as the stack opens
	edge(css: number): number;	// an outline this many window pixels wide, in the model's measure at this depth
	longest:	number;			// the picture's longest side, in its own pixels
	relief:		number;			// how far its depth's nearest lies in front of its farthest, in the model's measure, as it is shown now
	lift:		number;			// how much of that lies in front of its plane (0: its nearest is on it; 1, spread: its farthest is)
	home:		float3;			// the camera in front of the picture that its points slide back from (relief.glsl), as its plane (z = 0) has it
	cells:		number;			// the most cells across (or down) of the grid it is stood out on
}

export interface View3DHost {
	width:		number;			// of each sheet, in the picture's pixels
	height:		number;
	count:		number;
	current:	number;			// the sheet chosen
	redraw():	void;	// something has changed: the picture is to be drawn again (by the mode, which draws the view while it is up)
	tip(text: string | undefined, clientX: number, clientY: number): void;	// the name of what the pointer is over, near it; or nothing
	opened(open: boolean): void;	// it has come up, or gone away: the rest of what is drawn on the picture makes way
	flatView(i: number):	float4x4;	// where sheet `i` is in the flat picture, which the view opens from
	bounds(i: number):	float2.extent | undefined;	// where on its sheet its pixels lie (all of it, if undefined)
	drawSheet(i: number, at: Placement): void;	// the sheet, and its outline
	sheetName(i: number):	string;
	choose(i: number):	void;
	reorderer(i: number): {begin(): void, to(index: number): void, drop(): void} | undefined;	// moving it to another place in the order
	sheetMenu(i: number | undefined, clientX: number, clientY: number): void;	// a right click (not a drag, which turns the camera), over a sheet if it is
	// What is drawn while the sheets lie together, bottom first, each on a grid of its own depth over those below it whatever their depths: none
	// if nothing has a depth. Without it, and without a picture, the sheets are drawn even then.
	surfaces?(): Surface[];
	picture?(): WebGLTexture | undefined;	// the picture as the layers compose it: drawn flat while they lie together, if there are no surfaces
}

const OPEN_MS		= 260;		// how long it takes to open (or close), or to spread (or come together)
const SLIDE_MS		= 140;		// a sheet making way for one being moved takes this long to go one place
// The camera the spread stack starts from, as it was posed by hand and read off. All in
// the model's own measure (the picture's longest side is 1), with x across, y down, the front sheet's top left corner at
// the origin and the layers behind it along +z.
const FOCAL			= 1.732;	// the cotangent of half the field of view (a field of 60 degrees)
const EYE			= {x: 0.6834, y: 0.1147, z: -0.6704};	// where the eye is, as offsets from the middle of the front sheet
const YAW			= -0.558;	// how far the camera stands round to the right, so it looks back and to the left (radians)
const PITCH			= -0.09;	// and how far it is tipped (radians)
const DEFAULT_GAP	= 0.08;		// how far one layer lies behind the next
const ASPECT		= 1330 / 1475;	// the window's width over its height when the camera was posed (1330 x 1475)

/** A distance (in pixels) about as far as a near edge of a picture's depth is soft over: neural.ts's fill behind them grows by half of it,
 *  for wisps of hair beyond the depth's edge, and joins its cuts across gaps of as much */
export const depthReach = (width: number, height: number) => Math.max(6, Math.round(Math.max(width, height) * 0.03));

const CELLS		= 512;		// the grid's cells across (or down, if the picture is taller than it is wide)
export const CUT	= 0.08;		// a cell across which the depth (0..1) changes by more than this is an edge
const SHEET_CELLS	= 64;		// the least a spread sheet's grid has across (they share CELLS squared between them)
const STEREO_CELLS	= 1024;	// the grid's cells across (or down) for a stereo pair, which is kept
const WIGGLE		= 150;		// how long each eye is shown for, the eyes shown in turn (ms)

/** The grid the view draws a picture of this size on: its cells across and down. */
export function gridCells(width: number, height: number, most = CELLS) {
	const scale = Math.min(1, most / Math.max(width, height));
	return [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))];
}
/** How near the corners of the grid's cell (c, r) are (top left, top right, bottom left, bottom right) as depth.vert has them, of a depth over a
 *  picture W x H: the shader's texture(), clamped to the depth's rectangle, then between the four texels about it. The cell is cut (not drawn)
 *  if they differ by more than CUT. */
export function cellCorners(d: {width: number, height: number, data: ArrayLike<number>}, W: number, H: number, cx: number, cy: number, c: number, r: number) {
	const at = (x: number, y: number) => {
		const s = Math.min(1, Math.max(0, (x * W) / d.width)) * d.width - 0.5, t = Math.min(1, Math.max(0, (y * H) / d.height)) * d.height - 0.5;
		const x0 = Math.floor(s), y0 = Math.floor(t), fx = s - x0, fy = t - y0;
		const i0 = Math.max(0, x0), i1 = Math.min(d.width - 1, x0 + 1), j0 = Math.max(0, y0) * d.width, j1 = Math.min(d.height - 1, y0 + 1) * d.width;
		const top = d.data[j0 + i0] * (1 - fx) + d.data[j0 + i1] * fx, bottom = d.data[j1 + i0] * (1 - fx) + d.data[j1 + i1] * fx;
		return top * (1 - fy) + bottom * fy;
	};
	const ax = c / cx, ay = r / cy, bx = (c + 1) / cx, by = (r + 1) / cy;
	return [at(ax, ay), at(bx, ay), at(ax, by), at(bx, by)];
}

// where a point of the model lands, in canvas pixels
function project(mvp: float4x4, x: number, y: number, z: number, size: float2): float2 {
	const clip = mvp.mul(float4(x, y, z, 1));
	return float2((clip.x / clip.w + 1) / 2 * size.x, (1 - clip.y / clip.w) / 2 * size.y);
}

function corners(rect: float2.extent, depth: number, mvp: float4x4, size: float2): float2[] {
	const p = (x: number, y: number) => project(mvp, x, y, depth, size);
	return [p(rect.min.x, rect.min.y), p(rect.max.x, rect.min.y), p(rect.max.x, rect.max.y), p(rect.min.x, rect.max.y)];
}

// the point inside the convex polygon
function inside(convex: float2[], p: float2) {
	let sign = 0;
	for (let i = 0; i < 4; i++) {
		const a = convex[i], b = convex[(i + 1) % 4];
		const cross = b.sub(a).cross(p.sub(a));
		if (cross !== 0) {
			if (sign && (cross > 0) !== (sign > 0))
				return false;
			sign = cross;
		}
	}
	return sign !== 0;		// (a polygon with no area, as of a layer with no pixels, holds nothing)
}

const smooth = (t: number) => t * t * (3 - 2 * t);
const mix4 = (a: float4x4, b: float4x4, s: number) => s >= 1 ? b : float4x4(lerp(a.x, b.x, s), lerp(a.y, b.y, s), lerp(a.z, b.z, s), lerp(a.w, b.w, s));

interface Pose { basis: float3x3, eye: float3 }

export class View3D {
	spread	= DEFAULT_GAP;		// how far one layer lies behind the next, when they are spread
	relief	= 0.3;				// how far the nearest lies in front of the farthest, as a part of the picture's longest side
	private t		= 0;		// how far open: 0 closed, 1 open
	private target	= 0;
	private apart	= 0;		// how far spread: 0 together, 1 apart
	private spreadOn: boolean | undefined;	// (decided when it first opens)
	private blend:	{from: float4x4, k: number} | undefined;	// the camera on its way from where it was (k from 0 to 1), as the stack spreads or comes together
	private moved	= false;	// the user has moved the camera since it was put where it starts (so spreading leaves it be)
	private frame 	= 0;
	private last 	= 0;

	private quads: float2[][] 	= [];		// where each layer's pixels were drawn, in canvas pixels
	private frames: float2[][] 	= [];		// and the whole sheet at its depth, which the layers lie on like sheets in a stack
	private hover: number | undefined;
	private handle: HTMLElement | undefined;	// what the sheet under the pointer is taken hold of by to move it in the order
	private grab: number | undefined;			// that sheet
	private dragIndex = -1;				// where the one being moved is
	private pos:	number[]	= [];		// where each sheet is drawn, in places from the back (fractional while it slides or is carried)
	private slotFrames: float2[][] = [];	// the places in the stack, as the sheets lie in them at rest
	private slotPts: float2[]	= [];		// the handle at each
	private order:	number[]	= [];		// the sheets from the back, as they are drawn
	private slideFrame			= 0;
	private slideTime			= 0;

	private off:	InputLayer | undefined;	// the camera's, under the tools (the hand, and the right button, turn it): how it gives the pointer back
	private chooser: InputLayer | undefined;	// and over everything, a press on a sheet that is not the current one
	private orbit:	Orbit;				// the camera, which the user moves about the stack
	private dims	= {u: 1, v: 1, n: 1};	// the stack as the model has it: each sheet u across and v down, n of them
	private homeEye	= float3(0.5, 0.5, -3);	// the camera straight in front of the picture, which the relief slides points from
	private program: ShaderProgram | undefined;	// what the surfaces are drawn with
	private flat:	WebGLTexture | undefined;	// a depth with nothing standing out, for a picture that has none
	private at:		float2 | undefined;		// the point of the picture the pointer was last over
	private pair?:	{textures: WebGLTexture[], eye: number, timer?: ReturnType<typeof setInterval>};	// a stereo pair shown in place of the picture
	private pairAsked = 0;			// which showing of one is the latest asked for

	constructor(private host: View3DHost, private canvas3d: Canvas3D) {
		this.orbit = new Orbit(canvas3d.canvas, {
			anchor:	(x, y) => this.pick(x, y) ?? this.orbit.along(x, y, this.centre(), this.size()),
			size:	() => this.size(),
			redraw: () => { this.moved = true; host.redraw(); },
			home:	() => this.resetCamera(),
			click:	(x, y) => {
				const i = this.layerAt(canvas3d.toCanvas(x, y));
				if (i >= 0)
					host.choose(i);
			},
			contextMenu: (x, y) => {
				const i = this.layerAt(canvas3d.toCanvas(x, y));
				host.sheetMenu(i >= 0 ? i : undefined, x, y);
			},
		});
	}

	// shown, or on its way to be
	get on() {
		return !!this.target;
	}
	// drawn (it may be closing)
	get active() {
		return this.t > 0;
	}
	// the sheets are spread apart, or are on their way to be
	get spreading() {
		return !!this.spreadOn;
	}

	// what moves it
	get navigation() {
		return this.orbit;
	}

	// as it is shown now: how far open, how far spread, how far apart the sheets, how far the depth stands out
	private get shown() {
		const s = smooth(this.t), apart = smooth(this.apart);
		return {s, apart, gap: s * apart * (this.dims.n > 1 ? this.spread : 0), relief: s * this.relief};
	}

	// The stack comes up from the flat picture, or goes back to it. The first time, it is spread unless the picture has a depth.
	show(on: boolean) {
		if (on === !!this.target)
			return;
		this.target = on ? 1 : 0;		// (on, before the host is told: what it does then asks)
		if (on) {
			this.spreadOn ??= !this.host.surfaces?.().length;
			this.apart	= this.spreadOn ? 1 : 0;
			this.blend	= undefined;
			this.home();
			this.off ??= Input.on(this.canvas3d.canvas).add({
				holds:	true,
				press:	e => this.orbit.press(e) ?? true,
				wheel:	e => (this.orbit.wheel(e), true),
				pinch:	from => this.orbit.pinch(from),
				menu:	e => (this.orbit.menu(e), true),
			}, Place.view);
			// (spread, a press on a sheet that is not the current one, and off the current one, is the camera's: a click chooses it, a drag moves the
			// camera; and Escape, before the tools have it, puts the view away)
			this.chooser ??= Input.on(this.canvas3d.canvas).add({
				press:	e => this.choosable(e) ? this.orbit.press(e) ?? true : undefined,
				hover:	e => this.pointerMove(e),
				leave:	() => this.pointerLeft(),
				key:	e => e.key === 'Escape' && (this.show(false), true),
			}, Place.fan);
			this.host.opened(true);
			if (!this.program)
				shader('depth').then(program => {
					this.program = program;
					this.host.redraw();
				});
		}
		this.animate();
	}

	// The sheets put apart, or together; the camera goes with them to where it starts for that, unless the user has moved it.
	spreadOut(on: boolean) {
		if (on === !!this.spreadOn)
			return;
		this.spreadOn = on;
		if (this.target) {
			if (!this.moved) {
				this.blend = {from: this.camera(), k: 0};
				this.home();
			}
			this.animate();
		} else {
			this.apart = on ? 1 : 0;
		}
	}

	// the camera put back where it starts
	resetCamera() {
		if (this.target) {
			this.blend = undefined;
			this.home();
			this.host.redraw();
		}
	}

	// a sheet picked out (white outline) from elsewhere, as the pointer resting on its icon in the menu
	highlight(index: number | undefined) {
		if (index === this.hover)
			return;
		this.hover = index;
		this.host.redraw();
	}

	// it is done with (with the mode it is part of, which is being left: so nothing is told)
	dispose() {
		cancelAnimationFrame(this.frame);
		this.frame = 0;
		this.target = this.t = 0;
		this.off?.remove();
		this.chooser?.remove();
		this.off = this.chooser = undefined;
		this.handle?.remove();
		this.dropPair();
		if (this.flat)
			this.canvas3d.deleteTexture(this.flat);
		this.flat = undefined;
	}

	// it is gone, at once
	reset() {
		cancelAnimationFrame(this.frame);
		this.frame = 0;
		this.target = 0;
		this.t = 0;
		this.release();
	}

	private animate() {
		if (this.frame)
			return;
		this.last = performance.now();
		const toward = (v: number, to: number, step: number) => to > v ? Math.min(to, v + step) : Math.max(to, v - step);
		const step = (now: number) => {
			const dt = (now - this.last) / OPEN_MS;
			this.last = now;
			this.t		= toward(this.t, this.target, dt);
			this.apart	= toward(this.apart, this.spreadOn ? 1 : 0, dt);
			if (this.blend && (this.blend.k = Math.min(1, this.blend.k + dt)) === 1)
				this.blend = undefined;
			this.frame = 0;
			if (this.t === 0 && !this.target)
				this.release();
			this.host.redraw();
			if (this.t !== this.target || this.apart !== (this.spreadOn ? 1 : 0) || this.blend)
				this.frame = requestAnimationFrame(step);
		};
		this.frame = requestAnimationFrame(step);
	}

	private release() {
		this.clearSheets();
		cancelAnimationFrame(this.slideFrame);
		this.slideFrame = 0;
		this.hover = undefined;
		this.blend = undefined;
		this.at = undefined;
		this.handle?.remove();
		this.handle = undefined;
		this.host.tip(undefined, 0, 0);
		this.off?.remove();
		this.chooser?.remove();
		this.off = this.chooser = undefined;
		this.host.opened(false);
	}

	private clearSheets() {
		this.quads = [];
		this.frames = [];
		this.pos = [];
		this.order = [];
		this.grab = undefined;
		this.dragIndex = -1;
	}

	//-------------------------------------------------------------------------
	// the sheets, pointed at and moved
	//-------------------------------------------------------------------------

	// The layer under the point, while they are spread: the one drawn last which has drawn there, or whose sheet covers it. The layers are
	// drawn in the order they are stacked in the picture, so the top layer of the picture is the one in front.
	private layerAt(p: float2) {
		if (!this.shown.gap)
			return -1;
		for (let k = this.order.length - 1; k >= 0; k--) {
			const i = this.order[k];
			if ((this.quads[i]?.length && inside(this.quads[i], p)) || (this.frames[i]?.length && inside(this.frames[i], p)))
				return i;
		}
		return -1;
	}

	// a press there is on a sheet that is not the current one, and not on the current one's (which the tools draw on)
	private choosable(e: {clientX: number, clientY: number}) {
		const p = this.canvas3d.toCanvas(e.clientX, e.clientY), i = this.layerAt(p), current = this.frames[this.host.current];
		return i >= 0 && i !== this.host.current && !(current?.length && inside(current, p));
	}

	// the sheet the pointer is over, picked out and named beside it (a click chooses it); and the cursor for that, if it is not the current one
	private pointerMove(e: PointerEvent) {
		if (!this.t || e.buttons)
			return undefined;
		const at = this.layerAt(this.canvas3d.toCanvas(e.clientX, e.clientY)), over = at >= 0 ? at : undefined;
		const choosable = over !== undefined && this.choosable(e);
		const moved = this.grab !== over, hover = choosable ? over : undefined;
		this.grab = over;
		if (hover !== this.hover || moved) {
			this.hover = hover;
			this.host.redraw();		// (the outline, and the handle, go to the sheet)
		}
		this.host.tip(choosable ? this.host.sheetName(over!) : undefined, e.clientX, e.clientY);
		return choosable ? 'pointer' : undefined;
	}
	private pointerLeft() {
		if (this.hover !== undefined || this.grab !== undefined) {
			this.hover = this.grab = undefined;
			this.host.redraw();
		}
		this.host.tip(undefined, 0, 0);
	}

	// Where a sheet is taken hold of: the corner of it that the sheets in front are least likely to cover. Those in front are
	// shifted on the window, relative to the ones behind, one way; so it is the corner furthest the other way, whichever
	// way the stack is seen from.
	private handlePoint(i: number): float2 | undefined {
		const f = this.frames[i];
		return f?.length ? this.handleCorner(f, this.slotFrames[0], this.slotFrames[this.slotFrames.length - 1]) : undefined;
	}

	private handleCorner(f: float2[], first?: float2[], last?: float2[]): float2 {
		const centre = (q: float2[]) => float2((q[0].x + q[2].x) / 2, (q[0].y + q[2].y) / 2);
		const d = first?.length && last?.length ? centre(first).sub(centre(last)) : float2(0, 0);
		if (d.x * d.x + d.y * d.y < 1)
			return f[0];
		const c = centre(f);
		let best = f[0], bestD = -Infinity;
		for (const q of f) {
			const dot = q.sub(c).dot(d);
			if (dot > bestD) {
				bestD = dot;
				best = q;
			}
		}
		return best;
	}

	// a sheet's handle taken hold of: the sheet is carried along the stack with the pointer, and goes to the place it is nearest,
	// the sheets between sliding up to make room
	private startDrag(handle: HTMLElement, down: PointerEvent) {
		const index = this.grab ?? -1;
		const mover = index >= 0 ? this.host.reorderer(index) : undefined;
		if (!mover)
			return;
		handle.setPointerCapture(down.pointerId);
		const n = this.host.count;
		// where the pointer is along the stack, in places: the line through the handles of the first and last place
		const along = (e: PointerEvent) => {
			const a = this.slotPts[0], b = this.slotPts[n - 1];
			if (!a || !b)
				return index;
			const d = b.sub(a), len2 = d.dot(d);
			return len2 < 1 ? index : this.canvas3d.toCanvas(e.clientX, e.clientY).sub(a).dot(d) / len2 * (n - 1);
		};
		const grab = along(down) - index;
		let moved = false;
		const move = (e: PointerEvent) => {
			if (!moved) {
				if (Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) < 4)
					return;
				moved = true;
				this.dragIndex = index;
				mover.begin();
			}
			const at = Math.max(0, Math.min(n - 1, along(e) - grab)), best = Math.round(at);
			if (best !== this.dragIndex) {
				const [p] = this.pos.splice(this.dragIndex, 1);
				this.pos.splice(best, 0, p);
				this.dragIndex = best;
				mover.to(best);
			}
			this.grab = this.dragIndex;	// (the handle stays with the sheet, not the place)
			this.pos[this.dragIndex] = at;
			this.host.redraw();
		};
		const up = () => {
			handle.removeEventListener('pointermove', move);
			handle.removeEventListener('pointerup', up);
			handle.removeEventListener('pointercancel', up);
			if (moved)
				mover.drop();
			this.dragIndex = -1;
			this.host.redraw();
		};
		handle.addEventListener('pointermove', move);
		handle.addEventListener('pointerup', up);
		handle.addEventListener('pointercancel', up);
	}

	// the handle, at a corner of the sheet under the pointer (or the one being moved), while they are spread; there is no other
	private placeHandle(fade: number) {
		const canvas = this.canvas3d.canvas;
		const index = this.dragIndex >= 0 ? this.dragIndex : this.grab ?? -1;
		const p = index >= 0 && fade > 0 ? this.handlePoint(index) : undefined;
		if (!p) {
			this.handle?.remove();
			this.handle = undefined;
			return;
		}
		if (!this.handle) {
			const h = this.handle = createElement('div', {className: 'fan-handle', title: 'Drag to move this layer in the stack', innerHTML: '<svg viewBox="0 0 28 14"><path d="M1 7 8 1.5V5H20V1.5L27 7 20 12.5V9H8V12.5Z"/></svg>'});
			h.addEventListener('pointerdown', e => {
				if (e.button === 0) {
					e.preventDefault();
					e.stopPropagation();
					this.startDrag(h, e);
				}
			});
			// the pointer on the handle is still over the stack: it goes on to whatever sheet it moves over
			h.addEventListener('pointermove', e => this.pointerMove(e));
			canvas.parentElement!.append(h);
		}
		const dpr = window.devicePixelRatio || 1;
		const margin = 16;	// (kept within the window, where a sheet reaches past it)
		this.handle.style.left = `${Math.max(margin, Math.min(canvas.width / dpr - margin, p.x / dpr))}px`;
		this.handle.style.top = `${Math.max(margin, Math.min(canvas.height / dpr - margin, p.y / dpr))}px`;
		this.handle.style.opacity = String(fade);
		// along the stack: the way the sheets lie one behind another on the window
		const a = this.slotPts[0], b = this.slotPts[this.slotPts.length - 1];
		if (a && b && a.sub(b).dot(a.sub(b)) >= 1)
			this.handle.style.setProperty('--angle', `${b.sub(a).atan2()}rad`);
		this.handle.classList.toggle('dragging', this.dragIndex >= 0);
	}

	//-------------------------------------------------------------------------
	// the camera
	//-------------------------------------------------------------------------

	// (between the nearest of the front sheet, which spread stands out in front of it, and the farthest of the back one)
	private centre() {
		const {gap, relief, apart} = this.shown;
		return float3(this.dims.u / 2, this.dims.v / 2, ((this.dims.n - 1) * gap + relief * (1 - 2 * apart)) / 2);
	}

	private size() {
		const {gap, relief} = this.shown;
		return Math.max(this.dims.u, this.dims.v, (this.dims.n - 1) * gap + relief);
	}

	private measure() {
		const {width, height, count} = this.host, longest = Math.max(width, height);
		this.dims = {u: width / longest, v: height / longest, n: count};
		return this.dims;
	}

	// The camera put where it starts: in front of the picture, or, spread, where the stack's was posed (frontPose, spreadPose); and the camera in
	// front of it, which the relief slides points from, as the window now is
	private home() {
		this.measure();
		const front = this.frontPose(), pose = this.spreadOn ? this.spreadPose() : front;
		this.homeEye		= front.eye;
		this.orbit.basis	= pose.basis;
		this.orbit.eye		= pose.eye;
		this.orbit.fovy		= FOCAL;
		this.moved			= false;
	}

	// straight in front of the picture, from as far as shows all of it; the picture's y runs down, so the camera's up is -y
	private frontPose(): Pose {
		const {u, v} = this.dims, canvas = this.canvas3d.canvas, aspect = canvas.width / canvas.height;
		return {basis: float3x3(float3(1, 0, 0), float3(0, -1, 0), float3(0, 0, -1)), eye: float3(u / 2, v / 2, -Math.max(v / 2, u / 2 / aspect) * FOCAL * 1.05)};
	}

	// As posed by hand (above), turned a little about its own up axis if the window is of another shape than it was posed in. A window which
	// shows more or less across carries everything across with it from the middle; this puts the front sheet's right edge back at the same
	// part of the window's width.
	private spreadPose(): Pose {
		const {u, v} = this.dims;
		// The camera looks down its own -z, as the projection expects: right, up, and back along the way it faces.
		const f		= float3(Math.sin(YAW) * Math.cos(PITCH), Math.sin(PITCH), Math.cos(YAW) * Math.cos(PITCH));
		const r		= normalise(f.cross(float3(0, -1, 0)));
		const basis	= float3x3(r, r.cross(f), f.neg());
		const eye	= float3(u / 2 + EYE.x, v / 2 + EYE.y, EYE.z);
		const edge	= float3(u, v / 2, 0).sub(eye);
		const where	= (b: float3x3, aspect: number) => FOCAL / aspect * edge.dot(b.x) / -edge.dot(b.z);	// across the window, -1 to 1
		const canvas = this.canvas3d.canvas;
		const want	= where(basis, ASPECT), aspect = canvas.width / canvas.height;
		const turned = (angle: number) => float3.rotate(basis.y, angle).matmul(basis) as float3x3;
		let lo = -0.8, hi = 0.8, result = basis;
		const glo = where(turned(lo), aspect) - want, ghi = where(turned(hi), aspect) - want;
		if (Number.isFinite(glo) && Number.isFinite(ghi) && glo * ghi < 0) {
			for (let i = 0; i < 40; i++) {
				const mid = (lo + hi) / 2;
				if ((where(turned(mid), aspect) - want) * glo > 0)
					lo = mid;
				else
					hi = mid;
			}
			result = turned((lo + hi) / 2);
		}
		return {basis: result, eye};
	}

	// from the model to clip space, as the camera is drawn now: on its way from where it was, if it is
	private camera() {
		const now = matmulExt(this.orbit.projection(this.centre()), this.orbit.toview());
		return this.blend ? mix4(this.blend.from, now, smooth(this.blend.k)) : now;
	}
	// and for a sheet, which opens from where it is in the flat picture
	private sheetMatrix(i: number) {
		const s = smooth(this.t);
		return mix4(this.host.flatView(i), this.camera(), s);
	}
	// how deep a sheet lies, as it is drawn now
	private sheetDepth(i: number) {
		return (this.dims.n - 1 - (this.pos[i] ?? i)) * this.shown.gap;
	}

	// where the camera's ray through a point of the window meets the nearest sheet's plane
	private pick(clientX: number, clientY: number): float3 | undefined {
		const o = this.orbit, {u, v, n} = this.dims, dir = o.basis.mul(o.ray(clientX, clientY));
		let best: float3 | undefined, bestT = Infinity;
		for (let i = 0; i < n; i++) {
			const z = this.sheetDepth(i), t = (z - o.eye.z) / dir.z;
			if (!(t > 0 && t < bestT))
				continue;
			const x = o.eye.x + dir.x * t, y = o.eye.y + dir.y * t;
			if (x >= 0 && x <= u && y >= 0 && y <= v) {
				bestT	= t;
				best	= float3(x, y, z);
			}
		}
		return best;
	}

	//-------------------------------------------------------------------------
	// drawing
	//-------------------------------------------------------------------------

	// what is drawn while the sheets lie together, if it is not the sheets: the surfaces with a depth, or else the picture on no depth
	private together(): Surface[] | undefined {
		const surfaces = this.host.surfaces?.();
		if (surfaces?.length)
			return surfaces;
		const texture = this.host.picture?.();
		if (!texture)
			return undefined;
		this.flat ??= this.canvas3d.createTexture(1, 1, new Float32Array([1]));		// (as a surface's depth is made: one channel of floats)
		return [{texture, depthtex: this.flat}];
	}

	draw() {
		const host = this.host, canvas3d = this.canvas3d, {canvas, gl} = canvas3d;
		const {n, u, v} = this.measure(), longest = Math.max(host.width, host.height);
		const {s, apart, gap, relief} = this.shown;
		const together = this.together();

		if (!apart && together) {
			this.clearSheets();
			this.placeHandle(0);
			if (this.program)
				this.drawSurfaces(this.program, together, this.sheetMatrix(host.current).flat(), this.homeEye, this.cells(), relief, false);
			return;
		}

		const size = float2(canvas.width, canvas.height), dpr = window.devicePixelRatio || 1;
		const fade = s * (together ? apart : 1);		// (shown as sheets: where the picture is drawn together, as they come apart)
		const wasDepth = gl.isEnabled(gl.DEPTH_TEST);
		gl.disable(gl.DEPTH_TEST);

		this.quads		= [];
		this.frames		= [];
		const sheet		= new float2.extent(float2(0, 0), float2(u, v));
		const mvp		= this.sheetMatrix(host.current);

		// the places in the stack, and where each sheet is drawn: in its place, or on its way there from the one it left
		this.slotFrames	= Array.from({length: n}, (_, k) => corners(sheet, (n - 1 - k) * gap, mvp, size));
		this.slotPts	= this.slotFrames.map(f => this.handleCorner(f, this.slotFrames[0], this.slotFrames[n - 1]));
		if (this.pos.length !== n)
			this.pos = Array.from({length: n}, (_, i) => i);
		const now = performance.now(), dt = Math.min(50, now - this.slideTime);
		this.slideTime = now;
		let sliding = this.dragIndex >= 0;
		this.pos = this.pos.map((p, i) => {
			if (i === this.dragIndex)
				return p;
			const step = dt / SLIDE_MS;
			if (Math.abs(i - p) <= step)
				return i;
			sliding = true;
			return p + Math.sign(i - p) * step;
		});
		if (sliding && !this.slideFrame)
			this.slideFrame = requestAnimationFrame(() => { this.slideFrame = 0; this.host.redraw(); });
		this.order = this.pos.map((_, i) => i).sort((a, b) => this.pos[a] - this.pos[b]);

		// in the order they are stacked in the picture: the bottom sheet first, so the top one -- the nearest -- is the
		// one drawn over the rest
		const cells = Math.max(SHEET_CELLS, Math.round(CELLS / Math.sqrt(n)));
		for (const i of this.order) {
			const depth = this.sheetDepth(i), mvp = this.sheetMatrix(i);
			this.frames[i] = corners(sheet, depth, mvp, size);
			const b = host.bounds(i);
			this.quads[i] = !b ? this.frames[i] : corners(b.scale(1 / longest), depth, mvp, size);

			const current = i === host.current, hovered = i === this.hover;
			// one of the model's pixels, on the window, at this depth: what an outline of so many pixels of the window is
			const perPixel = Math.abs(this.frames[i][2].y - this.frames[i][1].y) / Math.max(1e-6, v);
			const o = current ? [0.1, 0.45, 0.9, 1] : hovered ? [0.95, 0.95, 0.95, 0.95] : [0.75, 0.75, 0.75, 0.6];
			host.drawSheet(i, {
				matrix: mvp, depth, open: fade, sheet, current, hovered, longest, relief, lift: apart, home: this.homeEye, cells,
				outline:	[o[0] * o[3] * fade, o[1] * o[3] * fade, o[2] * o[3] * fade, o[3] * fade],
				edge:		css => css * dpr * longest / Math.max(1e-6, perPixel),
			});
		}
		if (wasDepth)
			gl.enable(gl.DEPTH_TEST);
		this.placeHandle(gap ? fade : 0);
	}

	// the grid's cells across and down
	private cells(most = CELLS) {
		return gridCells(this.host.width, this.host.height, most);
	}

	// The surfaces, each over what is below it (with `stretch`, the bottom one also stretched across its edges behind it all), as a camera sees
	// them (`mvp`, from the model to clip space, by columns) into what is being drawn into; with `near`, how near they are, not the picture
	private drawSurfaces(program: ShaderProgram, surfaces: Surface[], mvp: number[], home: float3, cells: number[], relief: number, stretch: boolean, near = false) {
		const [base, ...over] = surfaces;
		if (!base)
			return false;
		const canvas3d = this.canvas3d, {gl} = canvas3d;
		const uniforms = {
			u_mvp:			new Float32Array(mvp),
			u_texture:		0,
			u_depth:		1,
			u_picture:		[this.host.width, this.host.height],
			u_model:		[this.dims.u, this.dims.v],
			u_cells:		cells,
			u_home:			[home.x, home.y, home.z],
			u_relief:		relief,
			u_near:			near ? 1 : 0,
		};
		gl.enable(gl.DEPTH_TEST);
		canvas3d.clear(false, true);

		// (the textures are made before any is bound: making one binds it)
		canvas3d.bindTexture2D(base.texture, 0);
		canvas3d.bindTexture2D(base.depthtex, 1);
		if (stretch)
			program.draw({...uniforms, u_cut: 2, u_wall: CUT}, cells[0] * cells[1]);
		program.draw({...uniforms, u_cut: CUT, u_wall: 0}, cells[0] * cells[1]);

		// (each over what is below it however near that is, but in depth with itself, and as much as it covers it)
		for (const s of over) {
			canvas3d.clear(false, true);
			canvas3d.bindTexture2D(s.texture, 0);
			canvas3d.bindTexture2D(s.depthtex, 1);
			program.draw({...uniforms, u_cut: CUT, u_wall: 0}, cells[0] * cells[1]);
		}
		return true;
	}

	//-------------------------------------------------------------------------
	// a stereo pair
	//-------------------------------------------------------------------------

	/** What the host draws flat in place of the picture while a stereo picture is shown (showStereo): the eye seen now, or the one picture. */
	get eye() {
		return this.pair?.textures[this.pair.eye];
	}

	/** A stereo picture shown in place of the picture (`eye`), a pair as the eyes in turn (which shows the depth without glasses), until it is
	 *  given none. A showing asked for replaces the one before. */
	showStereo(s: Stereo | undefined, format: TextureFormat = 'rgba8', kind: StereoKind = 'pair') {
		const asked = this.dropPair();
		if (!s)
			return this.host.redraw();
		this.stereo(s, format, kind).then(textures => {
			if (!textures || asked !== this.pairAsked)
				return textures?.forEach(t => this.canvas3d.deleteTexture(t));
			const pair = this.pair = {textures, eye: 0, timer: textures.length > 1 ? setInterval(() => {
				pair.eye ^= 1;
				this.host.redraw();
			}, WIGGLE) : undefined};
			this.host.redraw();
		});
	}
	// (one being made is not shown when it is: it is the next asked for, whose number this is)
	private dropPair() {
		if (this.pair) {
			clearInterval(this.pair.timer);
			this.pair.textures.forEach(t => this.canvas3d.deleteTexture(t));
			this.pair = undefined;
		}
		return ++this.pairAsked;
	}

	/** The picture as the left and the right eye see it, each drawn into a texture as big as the picture (rgba, not premultiplied, the first row
	 *  on top, in `format`); or as an anaglyph, both into one, the left eye's red and the right's green and blue; or a magic eye, its pattern
	 *  repeated a ninth of the width apart where it is farthest, and `separation` of the width closer where it is nearest (`focus` plays no part;
	 *  a pattern picture is made as wide as that ninth). The sheets lie together, and the depth stands out as far as the relief says.
	 *  Drawn now, whether or not the view is shown; the textures are the caller's to delete. Undefined if there is no depth. */
	async stereo(s: Stereo, format: TextureFormat = 'rgba8', kind: StereoKind = 'pair'): Promise<WebGLTexture[] | undefined> {
		const program = this.program ??= await shader('depth');
		const host = this.host, {width: W, height: H} = host;
		const surfaces = host.surfaces?.() ?? [];		// (made now if they have to be: making them draws elsewhere, as an eye is being drawn)
		if (!surfaces.length)
			return undefined;
		const {u, v} = this.measure(), relief = this.relief;
		// (a camera straight in front of the picture, from as far as shows all of it: it is the same picture from wherever it is, but how far
		// away it is changes a little how the depth is spread over the disparity)
		const D = v / 2 * FOCAL * 1.05, home = float3(u / 2, v / 2, -D);
		// how far apart the eyes are, for the farthest to be `separation` of the width further apart than the nearest; and where what is in
		// focus is seen (a depth z, by an eye e to one side, is seen e * z / (z + D) to that side of where the picture has it)
		const e = s.separation * u * (relief + D) / relief, zf = s.focus * relief;
		const eye = (side: number) => this.stereoMatrix(home, side * e / 2, side * e / 2 * zf / (zf + D), relief);

		const canvas3d = this.canvas3d, {gl} = canvas3d, cells = this.cells(STEREO_CELLS), made: Offscreen[] = [];
		let drawn = true, near: Float32Array | undefined;
		const see = (side: number, nearness = false) => { drawn &&= this.drawSurfaces(program, surfaces, eye(side), home, cells, relief, true, nearness); };
		const into = (fmt: TextureFormat, draw: () => void) => {
			const offscreen = canvas3d.createOffscreen(W, H, fmt, true);
			made.push(offscreen);
			offscreen.begin();
			canvas3d.clearColour(0, 0, 0, 0);
			draw();
			offscreen.end();
			return offscreen;
		};
		try {
			if (kind === 'anaglyph') {
				into(format, () => {
					gl.colorMask(true, false, false, true);
					see(-1);
					gl.colorMask(false, true, true, true);
					see(+1);
				});
			} else if (kind === 'magic') {
				// (how near what is seen from the front is: nothing seen is the farthest)
				const o = into('rgba32f', () => see(0, true));
				near = drawn ? o.readPixels() as Float32Array : undefined;
			} else {
				into(format, () => see(-1));
				into(format, () => see(+1));
			}
		} catch (e) {
			drawn = false;
			throw e;
		} finally {
			gl.colorMask(true, true, true, true);
			for (const o of made)
				o.delete(drawn && !near);
			canvas3d.initViewport();
			host.redraw();
		}
		if (!drawn)
			return undefined;
		if (near) {
			const dots = magicEye(near, W, H, s.separation, s.pattern);
			return [canvas3d.createTexture(W, H, format === 'rgba8' ? dots : Float32Array.from(dots, v => v / 255), {format})];
		}
		return made.map(o => o.texture);
	}

	// From the model to clip space (by columns) for an eye `side` across from the home camera, onto the picture's rectangle (first row at the
	// bottom, as a texture has it), moved back across by `shift` for what is in focus to be where the picture has it. A point P is seen by the
	// eye E on the plane of the picture (z = 0, where the home camera sees all of it) at E + (P - E) * D / (P.z + D), D the home camera's
	// distance: times w = P.z / D + 1, that is P + E * P.z / D across and down, which a matrix can say.
	private stereoMatrix(home: float3, side: number, shift: number, relief: number) {
		const {u, v} = this.dims, D = -home.z, ex = home.x + side, ey = home.y, k = 2 * shift / u + 1;
		// (depth from -0.9 at the nearest to 0.9 at the farthest)
		const near = -0.9, far = 0.9, a = (far * (relief + D) / D - near) / relief;
		return [
			2 / u,					0,						0,		0,
			0,						2 / v,					0,		0,
			2 / u * ex / D - k / D,	2 / v * ey / D - 1 / D,	a,		1 / D,
			-k,						-1,						near,	1,
		];
	}

	//-------------------------------------------------------------------------
	// where the tools are on it
	//-------------------------------------------------------------------------
	// (on the current layer's sheet: where it lies in the stack, standing out by the depth it is drawn on, `d`; flat without one)

	// How the current sheet stands, as it is drawn now: where its plane is, how far its depth stands out (nothing without one), and how much
	// of that is in front of the plane (spread, its farthest rests on its sheet; together, its nearest is where the flat picture is)
	private standing(d: DepthPixels | undefined) {
		const {relief, apart} = this.shown;
		return {z0: this.sheetDepth(this.host.current), relief: d ? relief : 0, lift: apart};
	}
	// how far behind its plane a nearness puts a point of it
	private behind(near: number, at: {relief: number, lift: number}) {
		return (1 - near - at.lift) * at.relief;
	}

	// How near a depth has a point of the picture (g: 0..1 across and down) as the grid draws it: from the corners of the cell it is in, as
	// depth.vert has them (the texture linearly filtered); and how much it changes across the cell, which is not drawn if that is too much
	private cellAt(d: DepthPixels | undefined, gx: number, gy: number) {
		if (!d)
			return {near: 1, step: 0};
		const {width: W, height: H} = this.host, [cx, cy] = this.cells();
		const c = Math.min(cx - 1, Math.max(0, Math.floor(gx * cx))), r = Math.min(cy - 1, Math.max(0, Math.floor(gy * cy)));
		const [d00, d10, d01, d11] = cellCorners(d, W, H, cx, cy, c, r);
		const fx = Math.min(1, Math.max(0, gx * cx - c)), fy = Math.min(1, Math.max(0, gy * cy - r));
		return {
			near: (d00 * (1 - fx) + d10 * fx) * (1 - fy) + (d01 * (1 - fx) + d11 * fx) * fy,
			step: Math.max(d00, d10, d01, d11) - Math.min(d00, d10, d01, d11),
		};
	}

	// Where a point of the picture is in the model, at a nearness: as relief.glsl's slid() puts it, from the current sheet's plane
	private place(gx: number, gy: number, near: number, at: ReturnType<View3D['standing']>) {
		const h = this.homeEye, {u, v} = this.dims, z = this.behind(near, at), s = (z - h.z) / -h.z;
		return float3(h.x + (gx * u - h.x) * s, h.y + (gy * v - h.y) * s, z + at.z0);
	}
	// and the other way: the point of the picture a point of the model is on the line of
	private unplace(p: float3, at: {z0: number}) {
		const h = this.homeEye, {u, v} = this.dims, s = (p.z - at.z0 - h.z) / -h.z;
		return float2((h.x + (p.x - h.x) / s) / u, (h.y + (p.y - h.y) / s) / v);
	}

	// How far along a ray (from the eye, of length 1) it first meets the current sheet as a depth stands it out, and where on the picture;
	// skipping the cells that are not drawn (whose depth changes by more than `cut`)
	private march(eye: float3, dir: float3, d: DepthPixels | undefined, cut: number) {
		const at = this.standing(d), size = this.size();
		// (the surface lies between the planes where its nearest and its farthest are)
		const near = at.z0 + this.behind(1, at), far = at.z0 + this.behind(0, at);
		let t0 = 0, t1 = size * 20;
		if (Math.abs(dir.z) > 1e-9) {
			const ta = (near - 1e-4 - eye.z) / dir.z, tb = (far + 1e-4 - eye.z) / dir.z;
			t0 = Math.max(0, Math.min(ta, tb));
			t1 = Math.min(t1, Math.max(ta, tb));
		} else if (eye.z < near || eye.z > far) {
			return undefined;
		}
		const [cx, cy] = this.cells(), dt = 0.5 * Math.min(this.dims.u / cx, this.dims.v / cy);
		const f = (t: number) => {
			const g = this.unplace(eye.add(dir.scale(t)), at);
			if (!(g.x >= 0 && g.x <= 1 && g.y >= 0 && g.y <= 1))
				return undefined;
			const c = this.cellAt(d, g.x, g.y);
			return {g, f: eye.z + dir.z * t - at.z0 - this.behind(c.near, at), cut: c.step > cut};
		};
		let prev = f(t0), pt = t0;
		for (let t = t0 + dt; t <= t1 + dt; t += dt) {
			const cur = f(Math.min(t, t1));
			if (prev && cur && (prev.f < 0) !== (cur.f < 0)) {
				// (where between, to a small part of a cell)
				let a = pt, b = Math.min(t, t1), fa = prev.f, mid = cur;
				for (let i = 0; i < 12; i++) {
					const m = (a + b) / 2, fm = f(m);
					if (!fm)
						break;
					mid = fm;
					if ((fm.f < 0) === (fa < 0)) {
						a = m;
						fa = fm.f;
					} else {
						b = m;
					}
				}
				if (!mid.cut)
					return {t: (a + b) / 2, g: mid.g};
			}
			prev = cur;
			pt = t;
		}
		return undefined;
	}

	// where the ray through a point of the window meets the surface the tools draw on (whether or not one drawn over it hides it there, as a
	// layer under others is drawn on in the flat picture)
	private hit(clientX: number, clientY: number, d: DepthPixels | undefined) {
		const host = this.host, o = this.orbit, ray = o.basis.mul(o.ray(clientX, clientY));
		const at = this.march(o.eye, ray.scale(1 / ray.len()), d, CUT);
		return at && float2(at.g.x * host.width, at.g.y * host.height);
	}

	/** The point of the picture under a point of the window, on the surface the tools draw on. Off it, it is where the pointer is on the plane,
	 *  facing the home camera, of the last point it was over. */
	toImage(clientX: number, clientY: number, d: DepthPixels | undefined) {
		const hit = this.hit(clientX, clientY, d);
		if (hit)
			return this.at = hit;
		const last = this.at;
		if (last) {
			const {width: W, height: H} = this.host, at = this.standing(d), z = at.z0 + this.behind(this.cellAt(d, last.x / W, last.y / H).near, at);
			const o = this.orbit, dir = o.basis.mul(o.ray(clientX, clientY));
			const t = Math.abs(dir.z) > 1e-9 ? (z - o.eye.z) / dir.z : -1;
			if (t > 0) {
				const g = this.unplace(o.eye.add(dir.scale(t)), at);
				return float2(g.x * W, g.y * H);
			}
		}
		return last ?? float2(0, 0);
	}

	/** A point of the picture, on the surface the tools draw on, in the canvas's pixels */
	toScreen(p: float2, d: DepthPixels | undefined) {
		const {width: W, height: H} = this.host, canvas = this.canvas3d.canvas;
		const gx = p.x / W, gy = p.y / H, q = this.place(gx, gy, this.cellAt(d, gx, gy).near, this.standing(d));
		const clip = this.sheetMatrix(this.host.current).mul(float4(q.x, q.y, q.z, 1)), w = Math.max(1e-6, clip.w);
		return float2((clip.x / w + 1) / 2 * canvas.width, (1 - clip.y / w) / 2 * canvas.height);
	}

	// how long a pixel of the picture is on the canvas there, across and down
	private lengths(p: float2, d: DepthPixels | undefined) {
		const a = this.toScreen(p, d);
		return [this.toScreen(p.add(float2(1, 0)), d).sub(a).len(), this.toScreen(p.add(float2(0, 1)), d).sub(a).len()];
	}
	/** How long a pixel of the canvas is, in the picture's pixels, where the pointer was last on it (a mean of across and down, which differ
	 *  where it is seen at a slant) */
	pixelSize(d: DepthPixels | undefined) {
		const [x, y] = this.lengths(this.at ?? float2(this.host.width / 2, this.host.height / 2), d);
		return 1 / Math.max(1e-3, Math.sqrt(x * y));
	}

	/** A stroke at `last` that the pointer has gone on from: if it has slid off a near edge on to what is behind it (it moved much further
	 *  over the picture than over the canvas), where it is now, the stroke not drawn across to there. */
	crossTo(clientX: number, clientY: number, last: float2, d: DepthPixels | undefined) {
		const hit = this.hit(clientX, clientY, d);
		if (!hit)
			return undefined;
		const moved = this.toScreen(hit, d).sub(this.toScreen(last, d)).len(), shortest = Math.max(1e-3, Math.min(...this.lengths(hit, d)));
		return hit.sub(last).len() > 3 * moved / shortest + 4 ? hit : undefined;
	}
}

// A magic eye (an autostereogram, Thimbleby, Inglis and Witten's way) of a nearness (in the first of four channels, rows first, 0 the farthest
// and 1 the nearest), as bytes: each pixel tied to the one as far to its right as the eyes, seeing past the picture, see the depth there apart
// (`far` at the farthest, `separation` of the width less at the nearest, though no less than half that), which has its colour; those tied to
// none are the pattern's, tiled `far` across (so what is farthest is the pattern as it is), or random dots without one. (The same dots every
// time: what is shown is what is made.)
function magicEye(near: Float32Array, W: number, H: number, separation: number, pattern?: Pixels<4>) {
	const far = Math.max(4, Math.round(W / 9)), least = Math.max(far - separation * W, far / 2);
	const out = new Uint8ClampedArray(W * H * 4), same = new Int32Array(W);
	const th = pattern && Math.max(1, Math.round(pattern.height * far / pattern.width));
	const tile = pattern && shrunk(pattern, 0, 0, far, th!, far, th!).getContext('2d')!.getImageData(0, 0, far, th!).data;
	let seed = 12345;
	const random = () => (seed = seed * 16807 % 2147483647) % 256;
	for (let y = 0; y < H; y++) {
		for (let x = 0; x < W; x++)
			same[x] = x;
		for (let x = 0; x < W; x++) {
			const z = Math.min(1, Math.max(0, near[(y * W + x) * 4])), apart = Math.round(far - z * (far - least));
			let left = x - ((apart + (apart & y & 1)) >> 1), right = left + apart;
			if (left < 0 || right >= W)
				continue;
			// (each pixel tied to one to its right only: where one already is, to that, or that to this)
			for (let k = same[left]; k !== left && k !== right; k = same[left]) {
				if (k < right) {
					left = k;
				} else {
					same[left] = right;
					left = right;
					right = k;
				}
			}
			same[left] = right;
		}
		for (let x = W - 1, row = y * W * 4; x >= 0; x--) {
			const i = row + x * 4;
			if (same[x] === x) {
				if (tile)
					out.set(tile.subarray(((y % th!) * far + x % far) * 4, ((y % th!) * far + x % far) * 4 + 3), i);
				else
					out.set([random(), random(), random()], i);
				out[i + 3] = 255;
			} else
				out.copyWithin(i, row + same[x] * 4, row + same[x] * 4 + 4);
		}
	}
	return out;
}
