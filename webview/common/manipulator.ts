// A handle for moving, turning and scaling things in a 3D view, drawn over it (a 2D canvas the owner gives it) about a pivot, the same
// size on the screen however far away it is:
//   the arrows move along the world's axes, the squares between them across a plane of two, the dot in the middle across the view;
//   the boxes past the arrows' tips scale along an axis, the circle round it all scales evenly;
//   the rings turn about an axis.
// Shift while dragging snaps: a move to steps of `step`, a turn to 15°, a scale to twentieths.
// What a drag makes is a transform of the world (about the pivot, for a turn or a scale), from where the drag began; the owner applies it.
import { float2, float3, float3x3, float3x4 } from '@isopodlabs/maths/vector';
import type { Orbit } from './orbit.js';
import type { Drag } from './navigate.js';

export type Part =
	| {kind: 'move' | 'scale' | 'rotate', axis: number}
	| {kind: 'plane', axis: number}		// the plane across the other two axes
	| {kind: 'free' | 'uniform'};

export interface ManipulatorDrag {
	change(by: float3x4, what: string): void;	// the transform so far, from where the drag began, and what it is in words
	end(commit: boolean): void;					// let go (commit), or given up with Escape
}

const LENGTH	= 80;		// how long an arrow is, in css pixels
const KNOB		= 1.25;		// where a scale box is, along an axis, as a part of an arrow's length
const RING		= 1.5;		// a ring's radius
const OUTER		= 1.75;		// the even scale's circle's radius
const NEAR		= 7;		// how near (in css pixels) the pointer must be to a part to take it
const AXES		= [float3(1, 0, 0), float3(0, 1, 0), float3(0, 0, 1)];
const COLOURS	= ['#e5534b', '#57ab5a', '#539bf5'];
const HOVER		= '#f0d060';
const SNAP_TURN	= Math.PI / 12;
const SNAP_SCALE = 0.05;

// the point nearest to p of the segment from a to b, and how far it is
function toSegment(p: float2, a: float2, b: float2) {
	const ab = b.sub(a), t = Math.max(0, Math.min(1, p.sub(a).dot(ab) / Math.max(ab.dot(ab), 1e-12)));
	return p.sub(a.add(ab.scale(t))).len();
}

const same = (a?: Part, b?: Part) => !!a && !!b && a.kind === b.kind && ('axis' in a ? a.axis === (b as {axis: number}).axis : true);
const snap = (v: number, step: number) => Math.round(v / step) * step;
const translation = (v: float3) => float3x4(AXES[0], AXES[1], AXES[2], v);

export class Manipulator {
	pivot?:		float3;					// where it is; none: it is not shown
	hovered?:	Part;
	step		= 1;					// what a move snaps to
	private dragging?:	{part: Part, cancel(): void};

	constructor(private canvas: HTMLCanvasElement, private orbit: Orbit) {}

	// a point of the world on the canvas, in css pixels from its corner; and how far in front of the camera it is
	private toScreen(p: float3) {
		const v = this.orbit.toview().mulPos(p), rect = this.canvas.getBoundingClientRect();
		const depth = Math.max(-v.z, 1e-9), f = this.orbit.fovy;
		return {at: float2((1 + v.x * f * rect.height / rect.width / depth) * rect.width / 2, (1 - v.y * f / depth) * rect.height / 2), depth};
	}
	private local(e: {clientX: number, clientY: number}) {
		const rect = this.canvas.getBoundingClientRect();
		return float2(e.clientX - rect.left, e.clientY - rect.top);
	}
	// how long a css pixel is, in the world, at the pivot
	private pixel() {
		return 2 * this.toScreen(this.pivot!).depth / (this.orbit.fovy * this.canvas.getBoundingClientRect().height);
	}
	// the ray through a point of the window, in the world: from the eye, unnormalised
	private ray(e: {clientX: number, clientY: number}) {
		return this.orbit.basis.mul(this.orbit.ray(e.clientX, e.clientY));
	}

	// where the parts are on the screen
	private layout() {
		const pivot = this.pivot!, length = LENGTH * this.pixel(), centre = this.toScreen(pivot).at;
		const ring = (axis: number, r: number) => {
			const u = AXES[(axis + 1) % 3], v = AXES[(axis + 2) % 3];
			return Array.from({length: 65}, (_, i) => {
				const t = i / 64 * 2 * Math.PI, p = pivot.add(u.scale(Math.cos(t) * r * length)).add(v.scale(Math.sin(t) * r * length));
				return {at: this.toScreen(p).at, front: p.sub(pivot).dot(this.orbit.basis.z) >= 0};
			});
		};
		return {
			centre,
			axes:	AXES.map((a, i) => ({
				from:	this.toScreen(pivot.add(a.scale(0.2 * length))).at,
				tip:	this.toScreen(pivot.add(a.scale(length))).at,
				knob:	this.toScreen(pivot.add(a.scale(KNOB * length))).at,
				// an axis seen end on has no direction on the screen to move or scale along
				seen:	this.toScreen(pivot.add(a.scale(length))).at.sub(centre).len() > 12,
				ring:	ring(i, RING),
				plane:	[0.3, 0.55].flatMap(s => [0.3, 0.55].map(t => this.toScreen(pivot.add(AXES[(i + 1) % 3].scale(s * length)).add(AXES[(i + 2) % 3].scale(t * length))).at)),
			})),
			outer:	OUTER * LENGTH,
		};
	}

	// the part under a point of the window, if any
	hit(e: {clientX: number, clientY: number}): Part | undefined {
		if (!this.pivot)
			return undefined;
		const p = this.local(e), l = this.layout();
		let best: Part | undefined, near = NEAR;
		const take = (part: Part, d: number) => {
			if (d < near) {
				near = d;
				best = part;
			}
		};
		take({kind: 'free'}, p.sub(l.centre).len() - 2);
		for (const [axis, a] of l.axes.entries()) {
			if (a.seen) {
				take({kind: 'scale', axis}, Math.max(Math.abs(p.x - a.knob.x), Math.abs(p.y - a.knob.y)) - 3);
				take({kind: 'move', axis}, toSegment(p, a.from, a.tip));
			}
			// inside the square across the plane: corners 0 (near), 1, 3 (far), 2
			const [c0, c1, c2, c3] = a.plane, inside = [[c0, c1], [c1, c3], [c3, c2], [c2, c0]].map(([u, v]) => v.sub(u).cross(p.sub(u)));
			if (inside.every(s => s >= 0) || inside.every(s => s <= 0))
				take({kind: 'plane', axis}, 1);
			for (let i = 1; i < a.ring.length; i++)
				take({kind: 'rotate', axis}, toSegment(p, a.ring[i - 1].at, a.ring[i].at) + (a.ring[i].front ? 0 : 1.5));
		}
		take({kind: 'uniform'}, Math.abs(p.sub(l.centre).len() - l.outer));
		return best;
	}

	draw(ctx: CanvasRenderingContext2D) {
		if (!this.pivot)
			return;
		const l = this.layout(), active = this.dragging?.part ?? this.hovered;
		const colour = (part: Part, base: string) => same(part, active) ? HOVER : base;
		ctx.save();
		ctx.lineCap = ctx.lineJoin = 'round';

		ctx.lineWidth	= 1.5;
		ctx.strokeStyle	= colour({kind: 'uniform'}, 'rgba(200, 205, 215, 0.7)');
		ctx.beginPath();
		ctx.arc(l.centre.x, l.centre.y, l.outer, 0, 2 * Math.PI);
		ctx.stroke();

		// the rings, the halves behind the pivot fainter
		for (const [axis, a] of l.axes.entries()) {
			ctx.strokeStyle = colour({kind: 'rotate', axis}, COLOURS[axis]);
			for (const front of [false, true]) {
				ctx.globalAlpha	= front ? 0.95 : 0.35;
				ctx.lineWidth	= front ? 2 : 1.5;
				ctx.beginPath();
				for (let i = 1; i < a.ring.length; i++) {
					if (a.ring[i].front === front || a.ring[i - 1].front === front) {
						ctx.moveTo(a.ring[i - 1].at.x, a.ring[i - 1].at.y);
						ctx.lineTo(a.ring[i].at.x, a.ring[i].at.y);
					}
				}
				ctx.stroke();
			}
		}
		ctx.globalAlpha = 1;

		for (const [axis, a] of l.axes.entries()) {
			const [c0, c1, c2, c3] = a.plane;
			ctx.fillStyle	= colour({kind: 'plane', axis}, COLOURS[axis]);
			ctx.globalAlpha	= same({kind: 'plane', axis}, active) ? 0.7 : 0.3;
			ctx.beginPath();
			ctx.moveTo(c0.x, c0.y);
			ctx.lineTo(c1.x, c1.y);
			ctx.lineTo(c3.x, c3.y);
			ctx.lineTo(c2.x, c2.y);
			ctx.fill();
		}
		ctx.globalAlpha = 1;

		// the arrows, those nearest the viewer last
		const order = [0, 1, 2].sort((i, j) => AXES[i].dot(this.orbit.basis.z) - AXES[j].dot(this.orbit.basis.z));
		for (const axis of order) {
			const a = l.axes[axis];
			if (!a.seen)
				continue;
			const d = a.tip.sub(a.from), n = d.scale(1 / d.len()), side = float2(-n.y, n.x);
			ctx.strokeStyle = ctx.fillStyle = colour({kind: 'move', axis}, COLOURS[axis]);
			ctx.lineWidth = 2.5;
			ctx.beginPath();
			ctx.moveTo(a.from.x, a.from.y);
			ctx.lineTo(a.tip.x - n.x * 8, a.tip.y - n.y * 8);
			ctx.stroke();
			ctx.beginPath();
			ctx.moveTo(a.tip.x, a.tip.y);
			ctx.lineTo(a.tip.x - n.x * 11 + side.x * 4.5, a.tip.y - n.y * 11 + side.y * 4.5);
			ctx.lineTo(a.tip.x - n.x * 11 - side.x * 4.5, a.tip.y - n.y * 11 - side.y * 4.5);
			ctx.fill();

			ctx.strokeStyle = ctx.fillStyle = colour({kind: 'scale', axis}, COLOURS[axis]);
			ctx.lineWidth = 1.5;
			ctx.beginPath();
			ctx.moveTo(a.tip.x, a.tip.y);
			ctx.lineTo(a.knob.x, a.knob.y);
			ctx.stroke();
			ctx.fillRect(a.knob.x - 4, a.knob.y - 4, 8, 8);
		}

		ctx.fillStyle	= colour({kind: 'free'}, 'rgba(235, 238, 242, 0.95)');
		ctx.strokeStyle	= 'rgba(0, 0, 0, 0.5)';
		ctx.lineWidth	= 1;
		ctx.beginPath();
		ctx.arc(l.centre.x, l.centre.y, 4.5, 0, 2 * Math.PI);
		ctx.fill();
		ctx.stroke();
		ctx.restore();
	}

	// Escape: the drag under way given up, the thing put back where it was
	cancel() {
		if (!this.dragging)
			return false;
		this.dragging.cancel();
		return true;
	}

	// A drag of a part of the handle
	drag(part: Part, down: PointerEvent, hooks: ManipulatorDrag): Drag {
		const pivot = this.pivot!, start = this.local(down), centre = this.toScreen(pivot).at, eye = this.orbit.eye;
		const about = (m: float3x3) => float3x4(m.x, m.y, m.z, pivot.sub(m.mul(pivot)));
		const view = this.orbit.basis.z;

		let follow: (e: PointerEvent) => {by: float3x4, what: string} | undefined;
		switch (part.kind) {
			case 'move': {
				// along the axis, by the point of its line nearest the pointer's ray
				const a = AXES[part.axis];
				const along = (e: PointerEvent) => {
					const d = this.ray(e), w = eye.sub(pivot), b = a.dot(d), c = d.dot(d), den = c - b * b;
					return Math.abs(den) < 1e-9 * c ? undefined : (c * a.dot(w) - b * d.dot(w)) / den;
				};
				const t0 = along(down);
				follow = e => {
					const t = along(e);
					if (t === undefined || t0 === undefined)
						return undefined;
					const by = e.shiftKey ? snap(t - t0, this.step) : t - t0;
					return {by: translation(a.scale(by)), what: `move ${'xyz'[part.axis]} ${fmt(by)}`};
				};
				break;
			}
			case 'plane':
			case 'free': {
				const normal = part.kind === 'plane' ? AXES[part.axis] : view;
				return this.dragOnPlane(pivot, normal, down, hooks);
			}
			case 'rotate': {
				// turned as far round the pivot (on the screen) as the pointer goes; positive about an axis towards the viewer is anticlockwise
				const angle = (p: float2) => Math.atan2(-(p.y - centre.y), p.x - centre.x);
				const a = AXES[part.axis], sign = a.dot(view) >= 0 ? 1 : -1, a0 = angle(start);
				follow = e => {
					let t = angle(this.local(e)) - a0;
					t = Math.atan2(Math.sin(t), Math.cos(t)) * sign;
					if (e.shiftKey)
						t = snap(t, SNAP_TURN);
					return {by: about(float3.rotate(a, t)), what: `rotate ${'xyz'[part.axis]} ${fmt(t * 180 / Math.PI)}°`};
				};
				break;
			}
			case 'scale': {
				// by how far along the axis (on the screen) the pointer is from the pivot, to where it began
				const a = AXES[part.axis], tip = this.toScreen(pivot.add(a.scale(this.pixel() * LENGTH))).at, u = tip.sub(centre).scale(1 / tip.sub(centre).len());
				const s0 = start.sub(centre).dot(u) || 1;
				follow = e => {
					let s = Math.max(this.local(e).sub(centre).dot(u) / s0, 0.01);
					if (e.shiftKey)
						s = Math.max(snap(s, SNAP_SCALE), SNAP_SCALE);
					const k = [1, 1, 1];
					k[part.axis] = s;
					return {by: about(float3x3(AXES[0].scale(k[0]), AXES[1].scale(k[1]), AXES[2].scale(k[2]))), what: `scale ${'xyz'[part.axis]} ×${fmt(s)}`};
				};
				break;
			}
			case 'uniform': {
				const r0 = start.sub(centre).len() || 1;
				follow = e => {
					let s = Math.max(this.local(e).sub(centre).len() / r0, 0.01);
					if (e.shiftKey)
						s = Math.max(snap(s, SNAP_SCALE), SNAP_SCALE);
					return {by: about(float3x3(AXES[0].scale(s), AXES[1].scale(s), AXES[2].scale(s))), what: `scale ×${fmt(s)}`};
				};
				break;
			}
		}
		return this.follow(part, follow, hooks);
	}

	// A drag across a plane through a point, with the point under the pointer kept under it (what dragging a thing itself does, across
	// the floor); across the view instead, where the plane is seen nearly edge on
	dragOnPlane(through: float3, normal: float3, down: PointerEvent, hooks: ManipulatorDrag, part: Part = {kind: 'free'}): Drag {
		const eye = this.orbit.eye, view = this.orbit.basis.z;
		if (Math.abs(this.ray(down).dot(normal)) < 0.15 * this.ray(down).len())
			normal = view;
		const onPlane = (e: PointerEvent) => {
			const d = this.ray(e), den = d.dot(normal);
			const t = Math.abs(den) < 1e-9 ? undefined : through.sub(eye).dot(normal) / den;
			return t === undefined || t < 0 ? undefined : eye.add(d.scale(t));
		};
		const p0 = onPlane(down) ?? through;
		return this.follow(part, e => {
			const p = onPlane(e);
			if (!p)
				return undefined;
			let by = p.sub(p0);
			if (e.shiftKey)
				by = float3(snap(by.x, this.step), snap(by.y, this.step), snap(by.z, this.step));
			return {by: translation(by), what: `move ${fmt(by.x)}, ${fmt(by.y)}, ${fmt(by.z)}`};
		}, hooks);
	}

	private follow(part: Part, follow: (e: PointerEvent) => {by: float3x4, what: string} | undefined, hooks: ManipulatorDrag): Drag {
		let cancelled = false;
		const dragging = this.dragging = {part, cancel: () => {
			cancelled = true;
			this.dragging = undefined;
			hooks.end(false);
		}};
		return {
			move: e => {
				const now = cancelled ? undefined : follow(e);
				if (now)
					hooks.change(now.by, now.what);
			},
			end: (_e, moved) => {
				if (this.dragging === dragging)
					this.dragging = undefined;
				if (!cancelled)
					hooks.end(moved);
			},
		};
	}
}

const fmt = (v: number) => `${+v.toFixed(Math.abs(v) >= 100 ? 1 : Math.abs(v) >= 1 ? 2 : 3)}`;
