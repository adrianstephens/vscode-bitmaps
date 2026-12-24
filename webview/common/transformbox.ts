// The box a free transform is dragged by, which the bitmap editor (transform.ts) and the outline editor (pathedit.ts) share:
// a rectangle taken to a quadrilateral, whose corners and edge middles are handles. Dragging one makes a new quadrilateral
// from the one the drag began with, by the mode: scale (and inside it move, outside it rotate); slide an edge along itself;
// move a corner anywhere; move a corner and its partner across the box the other way. Or it is bent by a warp (warp.ts), a grid of
// points pulled about. BoxTransform is one such transform under way, apart from what it carries and how it is drawn, which are its
// owner's.

import { float2, float3, float2x3, float3x3, normalise } from '@isopodlabs/maths/vector';
import { bezier3, bezierPatchFind } from '@isopodlabs/maths/geometry';
import { svgFace } from './cascade.js';
import { command } from './navigate.js';

export type TransformMode = 'free' | 'skew' | 'distort' | 'perspective' | 'warp';

// the box's corners (top left, top right, bottom right, bottom left), the middles of its edges (the top first), inside it, or outside;
// or for a warp, one of its grid's points, or somewhere on it (across and down it)
export type QuadPart = {kind: 'corner', i: number} | {kind: 'edge', i: number} | {kind: 'inside'} | {kind: 'outside'};
export type TransformPart = QuadPart | {kind: 'grid', i: number} | {kind: 'surface', t: float2};

export const transformIcons = {
	flipH:		'<path d="M8 1.5v13" stroke-dasharray="1.5 1.5"/><path d="M6 4L2 12h4zM10 4l4 8h-4z"/>',
	flipV:		'<path d="M1.5 8h13" stroke-dasharray="1.5 1.5"/><path d="M4 6l8-4v4zM4 10l8 4v-4z"/>',
	rotateCW:	'<path d="M12.5 8.5A4.5 4.5 0 1 1 10.5 4.5"/><path d="M10 1.5l1 3-3 1"/>',
	rotateACW:	'<path d="M3.5 8.5A4.5 4.5 0 1 0 5.5 4.5"/><path d="M6 1.5l-1 3 3 1"/>',
	free:		'<rect x="4.5" y="4.5" width="7" height="7"/><path d="M2 7a6 6 0 0 1 5-5"/><path d="M5.5 1.5l1.5.5-.5 1.5"/>',
	skew:		'<path d="M5.5 3.5h9l-4 9h-9z"/>',
	distort:	'<path d="M2.5 3l11 1.5-2 9-8-2z"/>',
	perspective:'<path d="M5.5 3.5h5l3.5 9H2z"/>',
	warp:		'<path d="M2.5 4.5C5.5 2 10 6 13.5 3.5v8C10 14 5.5 10 2.5 12.5z"/><path d="M6.5 3.7v8.2M9.8 4.4v8" stroke-width="0.8"/>',
};

export const HANDLE		= 7;			// how near a handle the pointer must be (css pixels)
export const cornerUV	= [[0, 0], [1, 0], [1, 1], [0, 1]];
export const edgeUV		= [[0.5, 0], [1, 0.5], [0.5, 1], [0, 0.5]];

export const rotateCursor = (() => {
	const glyph = '<path d="M12 8a4 4 0 1 1-1.2-2.8"/><path d="M11.5 2.5v3h-3"/>';
	const style = 'fill="none" stroke-linejoin="round" stroke-linecap="round"';
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 16 16"><g ${style} stroke="#fff" stroke-width="3">${glyph}</g><g ${style} stroke="#000" stroke-width="1.2">${glyph}</g></svg>`;
	return `url("data:image/svg+xml,${encodeURIComponent(svg)}") 12 12, alias`;
})();

// where a point goes, and whether it goes anywhere (behind the horizon it does not)
export function applyHV(m: float3x3, x: float2): float3 {
	const p = m.mul(x.extend(1));
	return float3(p.x / p.z, p.y / p.z, p.z);
}
export function applyH(m: float3x3, x: number, y: number): float3 {
	const p = m.mul(float3(x, y, 1));
	return float3(p.x / p.z, p.y / p.z, p.z);
}

// the handles: the box's corners, and the middles of its edges as the transform has them
function boxEdges(box: float2.extent, m: float3x3) {
	const size = box.size();
	return edgeUV.map(([u, v]: number[]) => m.project(box.min.add(float2(u, v).mul(size))));
}

function centroid(p: float2[]) {
	return p.reduce((s, p) => s.add(p.scale(1 / 4)), float2(0, 0));
}
function inside(p: float2[], x: float2) {
	let a = p.at(-1)!;
	for (const b of p) {
		if (b.sub(a).cross(x.sub(a)) < 0)
			return false;
		a = b;
	}
	return true;
}

// is a quadrilateral one a picture can be put on: convex, turning the same way all round, and not flat
function convex(p: float2[]) {
	let sign = 0;
	let a = p.at(-2)!, b = p.at(-1)!;
	for (const c of p) {
		const cross = b.sub(a).cross(c.sub(b));
		if (Math.abs(cross) < 1e-6 || (sign && Math.sign(cross) !== sign))
			return false;
		sign = Math.sign(cross);
		[a, b] = [b, c];
	}
	return true;
}
const parallelogram = (q: float2[]) => q[0].sub(q[1]).add(q[2]).sub(q[3]).len() < 1e-6 * (1 + q[0].len());

/** What a transform may make of its box: any quadrilateral or a warp ('any'), a quadrilateral ('projective', for what a homography can carry: text), or
 *  only a parallelogram ('affine'). */
export type TransformLimit = 'any' | 'projective' | 'affine';

// the modes, for a menu's choice of them: only those that keep the box a quadrilateral, or a parallelogram, for what is limited to that
export function modeChoices(limit: TransformLimit = 'any') {
	return ([
		{value: 'free',			face: svgFace(transformIcons.free),			caption: 'Scale and rotate'},
		{value: 'skew',			face: svgFace(transformIcons.skew),			caption: 'Skew'},
		{value: 'distort',		face: svgFace(transformIcons.distort),		caption: 'Distort'},
		{value: 'perspective',	face: svgFace(transformIcons.perspective),	caption: 'Perspective'},
		{value: 'warp',			face: svgFace(transformIcons.warp),			caption: 'Warp: drag the corners, the handles beside them, or anywhere on the grid'},
	] as {value: TransformMode, face: string, caption: string}[]).slice(0, limit === 'affine' ? 2 : limit === 'projective' ? 4 : 5);
}

// A warp's handles, of its grid of 16 points (four rows of four): the corners and the points beside them, which bend its edges. The four
// in the middle are moved by dragging the grid anywhere.
const WARP_HANDLES = [0, 1, 2, 3, 4, 7, 8, 11, 12, 13, 14, 15];
const WARP_CORNERS = [0, 3, 15, 12];	// (as the box's are: top left, top right, bottom right, bottom left)
const besideCorner: Record<number, number[]> = {0: [1, 4], 3: [2, 7], 12: [8, 13], 15: [11, 14]};

// What a transform carries something by: a homography (a free transform, skew, distort or perspective), or a warp, where a box is
// bent by a bicubic patch. Only geometry: the pixels are carried by raster.ts, on the GPU.

/** What carries the points of a box elsewhere, as a mesh over it is carried (raster.ts's meshWarp, and drawQuad): in JS (`at`), and the
 *  same in GLSL for the vertex shaders that draw by it (`vs`): its uniforms and a function `vec3 carry(vec2 p)` from a point of the box to
 *  where it goes (homogeneous). `vs` is the same for every warp of a kind (a program is made with it once), and `uniforms` are what make
 *  this one what it is. */
export abstract class MeshWarp {
	abstract readonly box: float2.extent;
	abstract at(p: float2): float2;
	abstract readonly vs: string;
	abstract uniforms(): Record<string, any>;
}

const PATCH_VS = `
uniform vec2	u_patch[16];	// four rows (down the box) of four control points (across it)
uniform vec4	u_patchBox;		// the box: left, top, right, bottom

vec4 bernstein(float t) {
	float u = 1.0 - t;
	return vec4(u * u * u, 3.0 * t * u * u, 3.0 * t * t * u, t * t * t);
}
vec3 carry(vec2 p) {
	vec2 t = (p - u_patchBox.xy) / (u_patchBox.zw - u_patchBox.xy);
	vec4 bu = bernstein(t.x), bv = bernstein(t.y);
	vec2 q = vec2(0.0);
	for (int k = 0; k < 16; k++)
		q += u_patch[k] * bu[k & 3] * bv[k >> 2];
	return vec3(q, 1.0);
}
`;

// A box bent by a patch: the point of the box at (u, v) across and down it goes where the patch has it. The patch's rows run down
// the box (v) and each row across it (u), so it is evaluated at v first
export class Warp extends MeshWarp {
	constructor(readonly box: float2.extent, readonly patch: bezier3<bezier3<float2>>) {
		super();
	}

	readonly vs = PATCH_VS;
	uniforms() {
		const {min, max} = this.box;
		return {
			u_patch:	new Float32Array(this.patch.control.flatMap(row => row.control.flatMap(c => [c.x, c.y]))),
			u_patchBox:	[min.x, min.y, max.x, max.y],
		};
	}

	// the patch that leaves a box as it is, carried by a homography (exactly, if that is affine)
	static grid(box: float2.extent, m = float3x3.identity()) {
		const size	= box.size();
		return Array.from({length: 16}, (_, k) => m.project(box.min.add(float2((k & 3) / 3, (k >> 2) / 3).mul(size))).xy);
	}

	// where a point of the box is across and down it, and back
	param(p: float2) {
		return p.sub(this.box.min).div(this.box.size());
	}
	point(t: float2) {
		return this.box.min.add(t.mul(this.box.size()));
	}

	// where a point of the box goes
	at(p: float2) {
		const t = this.param(p);
		return this.patch.evaluate(t.y).evaluate(t.x);
	}

	// The same warp of what is `before` away from where the box is, which goes `after` further: p goes to at(p + before) + after
	shifted(before: float2, after = float2(0, 0)) {
		return new Warp(this.box.translate(before.neg()), this.patch.map(row => row.map(c => c.add(after))));
	}

	// Where across and down the patch a point it carries comes from (the nearest of a grid of its points, then Newton's method), if
	// it is on it
	find(p: float2): float2 | undefined {
		return bezierPatchFind(this.patch, p);
	}

	// what it carries part of the box to: the extent of the bent part (from a grid of its points), if it has any of the box
	bounds(r = this.box) {
		const part = r.intersect(this.box);
		return part.min.x < part.max.x && part.min.y < part.max.y ? sampledExtent(part, p => this.at(p)) : undefined;
	}
}

const loadPatch = (p: float2[]) => new bezier3(
	new bezier3(p[0], p[1], p[2], p[3]),
	new bezier3(p[4], p[5], p[6], p[7]),
	new bezier3(p[8], p[9], p[10], p[11]),
	new bezier3(p[12], p[13], p[14], p[15])
);
const bernstein3 = (t: number) =>
	[(1 - t) ** 3, 3 * t * (1 - t) ** 2, 3 * t * t * (1 - t), t ** 3];


export type Carry = float3x3 | Warp;

// where a point goes
export function carryPoint(c: Carry, p: float2): float2 {
	return c instanceof Warp ? c.at(p) : c.project(p).xy;
}

// the same carry of what is `before` away, which goes `after` further: p goes to carry(p + before) + after
export function shiftCarry(c: Carry, before: float2, after = float2(0, 0)): Carry {
	return c instanceof Warp ? c.shifted(before, after) : float3x3.translate(after).matmul(c).matmul(float3x3.translate(before));
}

// the whole pixels a rectangle is carried over, if it is carried anywhere (not behind the horizon)
export function carriedBounds(c: Carry, r: float2.extent): float2.extent | undefined {
	const ext	= c instanceof Warp ? c.bounds(r) : c.transformExtent(r);
	if (!ext)
		return undefined;
	const e		= 1e-6;
	return new float2.extent(
		float2(Math.floor(ext.min.x + e), Math.floor(ext.min.y + e)),
		float2(Math.ceil(ext.max.x - e), Math.ceil(ext.max.y - e))
	);
}

// where a map takes a rectangle, as near as the extent of where it takes a grid of points over it (`across` by `down` cells) comes
export function sampledExtent(r: float2.extent, at: (p: float2) => float2, across = 32, down = across) {
	const out = new float2.extent, size = r.size();
	for (let j = 0; j <= down; j++)
		for (let i = 0; i <= across; i++)
			out.add(at(r.min.add(float2(i / across, j / down).mul(size))));
	return out;
}

// the homography, and the warp done before it (if there is one): what a shader carries a plane by
export function planar(c: Carry): [float3x3, Warp | undefined] {
	return c instanceof Warp ? [float3x3.identity(), c] : [c, undefined];
}

// A free transform under way: a box (in whatever space its owner works in) taken to a quadrilateral, or bent by a warp. One that is to stay
// affine cannot be distorted or warped (by its mode, or by Ctrl/Command on a corner): its quadrilateral is always a parallelogram. One that is
// to stay projective cannot be warped.
export class BoxTransform {
	quad:	float2[];
	grid:	float2[] | undefined;		// the warp's control points, while it is a warp
	private current: TransformMode = 'free';
	private bent	= false;			// the warp has been dragged: it is more than the quadrilateral

	readonly affine: boolean;

	constructor(readonly box: float2.extent, mode: TransformMode = 'free', private limit: TransformLimit = 'any') {
		this.affine = limit === 'affine';
		this.quad = box.corners();
		this.setMode(mode);
	}

	get mode() {
		return this.current;
	}

	// Change the mode, which keeps what it has been made so far; false if it cannot be changed in place, as a warp that has been bent is
	// more than a quadrilateral: the owner is to apply it, and begin another
	setMode(mode: TransformMode) {
		if (this.affine && mode !== 'skew')
			mode = 'free';
		else if (this.limit === 'projective' && mode === 'warp')
			mode = 'distort';
		if (mode === 'warp') {
			this.grid ??= Warp.grid(this.box, this.matrix);
		} else if (this.grid) {
			if (this.bent)
				return false;
			this.grid = undefined;
		}
		this.current = mode;
		return true;
	}

	// what takes the box to the quadrilateral
	get matrix() {
		return float3x3.toQuad(this.quad).matmul(float2x3.toBox(this.box).to3x3().inverse());
	}

	// what it carries the box by
	get carry(): Carry {
		return this.grid ? new Warp(this.box, loadPatch(this.grid)) : this.matrix;
	}

	// where the box's corners have gone (top left, top right, bottom right, bottom left)
	get corners() {
		return this.grid ? WARP_CORNERS.map(k => this.grid![k]) : this.quad;
	}

	// whether it is anywhere but where it began
	get moved() {
		const same = (a: float2[], b: float2[]) => a.every((p, i) => Math.abs(p.x - b[i].x) <= 1e-9 && Math.abs(p.y - b[i].y) <= 1e-9);
		return this.grid ? !same(this.grid, Warp.grid(this.box)) : !same(this.quad, this.box.corners());
	}

	// what a point is on, within `radius` of a handle
	part(p: float2, radius: number): TransformPart {
		const near = (h: float2) => h.sub(p).len() <= radius;
		if (!this.grid) {
			let i = this.quad.findIndex(near);
			if (i >= 0)
				return {kind: 'corner', i};
			i = boxEdges(this.box, this.matrix).findIndex(e => near(e.xy));
			if (i >= 0)
				return {kind: 'edge', i};
			return inside(this.quad, p) ? {kind: 'inside'} : {kind: 'outside'};
		}
		const i = WARP_HANDLES.find(k => near(this.grid![k]));
		if (i !== undefined)
			return {kind: 'grid', i};
		const t = bezierPatchFind(loadPatch(this.grid), p);
		return t ? {kind: 'surface', t} : {kind: 'outside'};
	}

	// the cursor over a part (`inside` is the owner's to say, as it may be that nothing moves)
	cursor(part: TransformPart, inside = 'move') {
		const resize = (h: float2) => {
			const a = h.sub(centroid(this.quad)).atan2();
			return ['ew-resize', 'nwse-resize', 'ns-resize', 'nesw-resize'][Math.round(a / (Math.PI / 4) + 4) % 4];
		}

		return part.kind === 'grid' ? 'crosshair'
			: part.kind === 'surface' ? 'move'
			: this.grid ? 'default'
			: part.kind === 'inside' ? inside
			: part.kind === 'outside' ? rotateCursor
			: this.mode === 'distort' || this.mode === 'perspective' ? 'crosshair'
			: part.kind === 'corner' ? resize(this.quad[part.i])
			: resize(boxEdges(this.box, this.matrix)[part.i].xy)
	}

	// A drag begun at `start` on a part: for each place the pointer comes to after, with the keys held then, the quadrilateral (or the
	// warp's grid) is made anew from the one the drag began with; whether it changed (a quadrilateral the box cannot be leaves it as it
	// was). `move` is how a move of the whole box is made of the pointer's: rounded, say.
	drag(part: TransformPart, start: float2, move?: (d: float2) => float2): (p: float2, e: {shiftKey: boolean, altKey: boolean, ctrlKey: boolean, metaKey: boolean}) => boolean {
		if (this.grid) {
			const g0 = this.grid.map(p => p.dup());
			//const patch = loadPatch(g0);

			// a handle (and a corner, the two beside it, so its edges' bends go with it), or the surface: the least change to the points but
			// the corners (which stay where they are) that takes the point of it under the pointer with the pointer
			let weight: (k: number) => number;
			if (part.kind === 'grid') {
				const moved = [part.i, ...besideCorner[part.i] ?? []];
				weight = k => moved.includes(k) ? 1 : 0;
			} else if (part.kind === 'surface') {
				const bu = bernstein3(part.t.x), bv = bernstein3(part.t.y);
				const w = (k: number) => WARP_CORNERS.includes(k) ? 0 : bu[k & 3] * bv[k >> 2];
				const sum = g0.reduce((s, _, k) => s + w(k) ** 2, 0);
				weight = k => w(k) / sum;
			} else {
				return () => false;
			}
			return p => {
				const d = p.sub(start);
				this.grid = g0.map((c, k) => c.add(d.scale(weight(k))));
				this.bent = true;
				return true;
			};
		}
	
		const q0 = this.quad.map(p => p.dup());
		return (p, e) => {
			if (part.kind === 'surface' || part.kind === 'grid')
				return false;

			// the mode a drag is in: Ctrl, or Command on a Mac, makes it distort for a corner and skew for an edge
			const shift = e.shiftKey, alt = e.altKey, ctrl = command(e);
			const mode	= ctrl && (part.kind === 'corner' || part.kind === 'edge') ? (part.kind === 'corner' ? 'distort' : 'skew') : this.mode;

			let d = p.sub(start);
			let q: float2[] | undefined;

			if (part.kind === 'inside') {
				if (move)
					d = move(d);
				if (shift)
					d = Math.abs(d.x) > Math.abs(d.y) ? float2(d.x, 0) : float2(0, d.y);
				q = q0.map(c => c.add(d));

			} else if (part.kind === 'outside') {
				const c = centroid(q0);
				let a = p.sub(c).atan2() - start.sub(c).atan2();
				if (shift)
					a = Math.round(a / (Math.PI / 12)) * (Math.PI / 12);
				const {x: cos, y: sin} = float2.cossin(a);
				q = q0.map(k => float2(c.x + (k.x - c.x) * cos - (k.y - c.y) * sin, c.y + (k.x - c.x) * sin + (k.y - c.y) * cos));

			} else if (mode === 'free') {
				// scaled in the plane the box is in now, from the opposite side (or with Alt, the middle)
				const h0	= float3x3.toQuad(q0), inv0 = h0.inverse();
				const u		= applyHV(inv0, p);
				if (u.z <= 0)
					return false;

				const h		= float2.load((part.kind === 'corner' ? cornerUV : edgeUV)[part.i]);
				const a		= alt ? float2(0.5, 0.5) : float2(1 - h.x, 1 - h.y);
				let s		= float2(
					h.x === 0.5 ? 1 : (u.x - a.x) / (h.x - a.x),
					h.y === 0.5 ? 1 : (u.y - a.y) / (h.y - a.y)
				);
				if (shift && part.kind === 'corner')
					s = float2(Math.sign(s.x) || 1, Math.sign(s.y) || 1).scale(Math.max(Math.abs(s.x), Math.abs(s.y)));
				q = cornerUV.map(([cu, cv]) => applyH(h0, (a.x + (cu - a.x) * s.x), (a.y + (cv - a.y) * s.y)).xy);

			} else if (part.kind === 'edge') {
				const a = part.i, b = (part.i + 1) % 4;
				q = q0.map(c => c.dup());
				if (mode === 'distort') {
					q[a] = q0[a].add(d);
					q[b] = q0[b].add(d);
				} else {
					// skew, and perspective too: along the edge
					const along = normalise(q0[b].sub(q0[a])), t = d.dot(along);
					q[a] = q0[a].add(along.scale(t));
					q[b] = q0[b].add(along.scale(t));
				}

			} else {
				const i = part.i;
				q = q0.map(c => c.dup());
				if (mode === 'distort') {
					q[i] = q0[i].add(d);
				} else {
					// along whichever of the corner's edges the drag is more along
					const [j, along, t] = [(i + 3) % 4, (i + 1) % 4]
						.map(j => { const u = normalise(q0[i].sub(q0[j])); return [j, u, d.dot(u)] as const; })
						.reduce((a, b) => Math.abs(b[2]) > Math.abs(a[2]) ? b : a);
					q[i] = q0[i].add(along.scale(t));
					if (mode === 'perspective')
						q[j] = q0[j].add(along.scale(-t));
					else
						q[(i + 2) % 4] = q0[(i + 2) % 4].add(along.scale(-t));		// (skew: the opposite corner goes the other way, so the box stays a parallelogram, which is affine)
				}
			}

			if (q.every(c => isFinite(c.x) && isFinite(c.y)) && convex(q) && (!this.affine || parallelogram(q))) {
				this.quad = q;
				return true;
			}
			return false;
		};
	}

	// What is drawn of it: its edge (a closed outline), lines through it in thirds (and for a warp, from its corners to the handles beside
	// them), and its handles (the corners, then the middles of its edges; or the warp's)
	outline(): {edge: float2[], lines: [float2, float2][], handles: float2[]} {
		const grid = this.grid;
		if (grid) {
			const patch		= loadPatch(grid), N = 24;
			const curve		= (f: (s: number) => float2) => Array.from({length: N + 1}, (_, i) => f(i / N));
			const segments	= (pts: float2[]) => pts.slice(1).map((p, i) => [pts[i], p] as [float2, float2]);
			const v0 = patch.evaluate(0), v1 = patch.evaluate(1);
			const u0 = patch.map(c => c.c0), u1 = patch.map(c => c.c3);
			return {
				edge:		[
					...curve(s => v0.evaluate(s)),
					...curve(s => u1.evaluate(s)).slice(1),
					...curve(s => v1.evaluate(1 - s)).slice(1),
					...curve(s => u0.evaluate(1 - s)).slice(1),
				],
				lines:		[
					...[1 / 3, 2 / 3].flatMap(t => [...segments(curve(s => patch.evaluate(s).evaluate(t))), ...segments(curve(s => patch.evaluate(t).evaluate(s)))]),
					...Object.entries(besideCorner).flatMap(([c, beside]) => beside.map(k => [grid[+c], grid[k]] as [float2, float2])),
				],
				handles:	WARP_HANDLES.map(k => grid[k]),
			};
		}
		const m		= this.matrix, o = this.box.min, size = this.box.size();
		const at	= (u: number, v: number) => m.project(o.add(float2(u, v).mul(size))).xy;
		const edges = boxEdges(this.box, m);
		return {
			edge:		this.quad,
			lines:		[1 / 3, 2 / 3].flatMap(t => [[at(t, 0), at(t, 1)], [at(0, t), at(1, t)]] as [float2, float2][]),
			handles:	[...this.quad, ...edges.map(e => e.xy)],
		};
	}
}
