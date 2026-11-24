// The bitmap editor's selection: a coverage mask (0..255 a pixel) inside a box of whole pixels, so a selection can have any
// perimeter -- a rectangle, an ellipse, a freehand or polygonal lasso, a closed curve (curveVertex[]), or what the magic wand
// finds -- with soft (antialiased) edges, and can be added to, taken from, intersected and inverted.
// Nothing here touches the DOM, so it can be run (and tested) outside a webview.

import { float2, float3x3 } from '@isopodlabs/maths/vector';
import { curveFlatten, curveVertex } from '@isopodlabs/binary_fonts/curves';

import { Pixels, imageRect, readRect } from '../common/opengl.ts';
import { clamp } from '../common/colour.ts';
import { Shape, signedDistance, roundOut, warpPixels } from './raster.ts';
import { type Carry, carriedBounds, shiftCarry } from '../common/transformbox.ts';

// how a new selection joins the one there is
export type SelectMode = 'replace' | 'add' | 'subtract' | 'intersect';

const SUB = 4;	// sub-scanlines a pixel row is sampled at, for antialiasing

export class Selection extends Shape {
	private loops?: number[][];

	// `mask` is the coverage of each pixel of the box, row by row; without one the whole box is selected
	constructor(area: float2.extent, mask?: Uint8ClampedArray<ArrayBuffer>) {
		super(area, mask);
	}

	bounds() {
		return this;
	}

	clippedAt(x: number, y: number) {
		return this.mask ? this.mask[(y - this.min.y) * this.width + (x - this.min.x)] : 255;
	}

	//-------------------------------------------------------------------------
	// making selections
	//-------------------------------------------------------------------------

	static fromFunc(area: float2.extent, fn: (i: number) => number) {
		const size		= area.size();
		const length	= size.x * size.y;
		const out		= new Uint8ClampedArray(length);
		for (let i = 0; i < length; i++)
			out[i] = fn(i);		// (which the array clamps to 0..255, and rounds)
		return new Selection(area, out).trimmed();
	}
	static fromFunc2(area: float2.extent, fn: (x: number, y: number) => number) {
		const size		= area.size();
		const length	= size.x * size.y;
		const out		= new Uint8ClampedArray(length);
		for (let y = 0, i = 0; y < size.y; y++)
			for (let x = 0; x < size.x; x++)
				out[i++] = fn(x, y);		// (which the array clamps to 0..255, and rounds)
		return new Selection(area, out).trimmed();
	}

	// the inside of closed polygons (a pixel is inside where the winding number is not zero, so holes need the opposite
	// direction), within a width x height image; undefined if nothing is
	static fromPolygons(contours: ArrayLike<float2>[], size: float2) {
		const {x: width, y: height} = size;
		type Edge = {x0: number, y0: number, x1: number, y1: number, dir: number};
		const edges: Edge[] = [];
		const box = new float2.extent;
		for (const c of contours) {
			for (let i = 0; i < c.length; i++) {
				const a = c[i], b = c[(i + 1) % c.length];
				box.add(a);
				if (a.y !== b.y)
					edges.push(a.y < b.y ? {x0: a.x, y0: a.y, x1: b.x, y1: b.y, dir: 1} : {x0: b.x, y0: b.y, x1: a.x, y1: a.y, dir: -1});
			}
		}
		const area = roundOut(box).intersect(new float2.extent(float2(0, 0), size));
		const {x: l, y: t} = area.min, {x: r, y: b} = area.max;
		if (!(r > l && b > t))
			return undefined;

		edges.sort((p, q) => p.y0 - q.y0);
		const w = r - l, mask = new Uint8ClampedArray(w * (b - t));
		const acc = new Float32Array(w + 2), diff = new Float32Array(w + 2);
		let next = 0, active: Edge[] = [];

		for (let y = t; y < b; y++) {
			acc.fill(0);
			diff.fill(0);
			let any = false;
			for (let s = 0; s < SUB; s++) {
				const sy = y + (s + 0.5) / SUB;
				while (next < edges.length && edges[next].y0 <= sy)
					active.push(edges[next++]);
				active = active.filter(e => e.y1 > sy);

				const xs = active.map(e => ({x: e.x0 + (sy - e.y0) * (e.x1 - e.x0) / (e.y1 - e.y0), dir: e.dir})).sort((p, q) => p.x - q.x);
				let winding = 0;
				for (let i = 0; i < xs.length - 1; i++) {
					winding += xs[i].dir;
					if (!winding)
						continue;
					// the span from xs[i] to xs[i + 1], clipped to the box: partial pixels at the ends, whole ones between
					const xa = Math.max(l, xs[i].x) - l, xb = Math.min(r, xs[i + 1].x) - l;
					if (xb <= xa)
						continue;
					any = true;
					const ia = Math.floor(xa), ib = Math.floor(xb);
					if (ia === ib) {
						acc[ia] += xb - xa;
					} else {
						acc[ia] += ia + 1 - xa;
						acc[ib] += xb - ib;
						diff[ia + 1]++;
						diff[ib]--;
					}
				}
			}
			if (!any)
				continue;
			let run = 0;
			const row = (y - t) * w;
			for (let x = 0; x < w; x++) {
				run += diff[x];
				mask[row + x] = Math.min(255, Math.round((acc[x] + run) * 255 / SUB));
			}
		}
		return new Selection(new float2.extent(float2(l, t), float2(r, b)), mask).trimmed();
	}

	// a closed curve (each contour of it), as curve vertices; arcs and beziers are flattened to within `tolerance` pixels
	static curve(curve: curveVertex[], size: float2, tolerance = 0.1) {
		return Selection.fromPolygons(curveFlatten(curve, tolerance), size);
	}

	//-------------------------------------------------------------------------
	// changing them
	//-------------------------------------------------------------------------

	// this joined with `other` as `mode` says; undefined if nothing is left selected
	static combine(current: Selection | undefined, other: Selection | undefined, mode: SelectMode) {
		if (mode === 'replace' || !current)
			return mode === 'subtract' || mode === 'intersect' ? undefined : other;
		if (!other)
			return mode === 'intersect' ? undefined : current;

		let ext	= mode === 'add' ? current.union(other) : mode === 'intersect' ? current.intersect(other) : current;
		if (ext.empty())
			return undefined;

		const {x: w, y: h} = ext.size();
		const mask = new Uint8ClampedArray(w * h);
		for (let y = 0; y < h; y++) {
			const y1 = y + ext.min.y;
			for (let x = 0; x < w; x++) {
				const x1 = x + ext.min.x;
				const a = current.at(x1, y1), c = other.at(x1, y1);
				mask[y * w + x] = mode === 'add' ? Math.max(a, c) : mode === 'subtract' ? Math.round(a * (255 - c) / 255) : Math.min(a, c);
			}
		}
		return new Selection(ext, mask).trimmed();
	}

	// everything in a width x height image that this is not
	invert(size: float2) {
		const {x: width, y: height} = size;
		const mask = new Uint8ClampedArray(width * height);
		for (let y = 0; y < height; y++)
			for (let x = 0; x < width; x++)
				mask[y * width + x] = 255 - this.at(x, y);
		return new Selection(imageRect({width, height}), mask).trimmed();
	}

	// the coverage of each pixel as `cover` makes it from the signed distance of its centre from the edge (negative inside)
	reshape(r: number, size: float2, cover: (signed: number) => number) {
		const reach = Math.ceil(Math.abs(r)) + 2;
		const box	= this.padded(reach, size);
		const {width, height, mask} = box;
		const signed = signedDistance(i => mask![i] >= 128, width, height);
		return Selection.fromFunc(box, i => cover(signed[i]) * 255);
	}

	// the same selection in the smallest box that holds it; undefined if it holds nothing
	trimmed(): Selection | undefined {
		const mask = this.mask;
		if (!mask)
			return this.empty() ? undefined : this;
		const w = this.width, h = this.height;
		let x0 = w, y0 = h, x1 = 0, y1 = 0;
		for (let y = 0; y < h; y++)
			for (let x = 0; x < w; x++)
				if (mask[y * w + x]) {
					x0 = Math.min(x0, x); x1 = Math.max(x1, x + 1);
					y0 = Math.min(y0, y); y1 = Math.max(y1, y + 1);
				}
		if (x1 <= x0)
			return undefined;
		if (x0 === 0 && y0 === 0 && x1 === w && y1 === h)
			return this;
		const part = new float2.extent(float2(x0, y0), float2(x1, y1));
		return new Selection(part.translate(this.min), readRect(Pixels(mask, w, h, 1), part));
	}

	// A selection that is a whole box (no pixel of it partly selected)
	get isRect() {
		return !this.mask || this.mask.every(v => v === 255);
	}

	// The selection with what it selects carried by `m` (from the image's coordinates)
	async transform(m: float3x3) {
		const box	= m.transformExtent(this);
		if (box) {
			const ext		= roundOut(box, 1e-6);
			const coverage	= this.mask ?? new Uint8ClampedArray(this.width * this.height).fill(255);
			const warped	= await warpPixels(Pixels(coverage, this.width, this.height, 1), m.matmul(float3x3.translate(this.min)), ext);	// (the coverage's own coordinates start at the box's corner)
			return new Selection(ext, warped.data as Uint8ClampedArray<ArrayBuffer>).trimmed();
		}
	}

	async warp(carry: Carry, within: float2.extent) {
		const area = carriedBounds(carry, this.bounds())?.intersect(within);
		if (!area || area.empty())
			return undefined;
		const coverage	= this.mask ?? new Uint8ClampedArray(this.width * this.height).fill(255);
		const warped	= await warpPixels(Pixels(coverage, this.width, this.height, 1), shiftCarry(carry, this.min), area);
		return new Selection(area, warped.data as Uint8ClampedArray<ArrayBuffer>).trimmed();
	}
	

	// The edge between what is more than half selected and what is not, as closed loops of pixel corners: [x0, y0, x1, y1, ...]
	outline() {
		if (this.loops)
			return this.loops;
		if (!this.mask)
			return this.loops = [[this.min.x, this.min.y, this.max.x, this.min.y, this.max.x, this.max.y, this.min.x, this.max.y]];

		const {x: l, y: t} = this.min, w = this.width, h = this.height, mask = this.mask;
		const inside = (x: number, y: number) => x >= 0 && y >= 0 && x < w && y < h && mask[y * w + x] >= 128;
		const stride = w + 1;
		// edges run clockwise (on screen) around inside pixels: right = 1, down = 2, left = 4, up = 8, from each corner
		const out = new Map<number, number>();
		const add = (x: number, y: number, dir: number) => out.set(y * stride + x, (out.get(y * stride + x) ?? 0) | dir);
		for (let y = 0; y < h; y++)
			for (let x = 0; x < w; x++) {
				if (!inside(x, y))
					continue;
				if (!inside(x, y - 1)) add(x, y, 1);
				if (!inside(x + 1, y)) add(x + 1, y, 2);
				if (!inside(x, y + 1)) add(x + 1, y + 1, 4);
				if (!inside(x - 1, y)) add(x, y + 1, 8);
			}

		const dx = [0, 1, 0, -1, 0], dy = [0, 0, 1, 0, -1];
		const loops: number[][] = [];
		for (const [key] of out) {
			while (out.get(key)) {
				const loop: number[] = [];
				let x = key % stride, y = Math.floor(key / stride), last = 0;
				for (;;) {
					const dirs = out.get(y * stride + x) ?? 0;
					if (!dirs)
						break;
					// keep going the way we were if we can (so crossings of diagonal pixels do not tangle), else the first way out
					const pick = last && (dirs & last) ? last : dirs & -dirs;
					out.set(y * stride + x, dirs & ~pick);
					if (pick !== last)
						loop.push(l + x, t + y);
					last = pick;
					const d = 1 + Math.log2(pick);
					x += dx[d]; y += dy[d];
				}
				if (loop.length)
					loops.push(loop);
			}
		}
		return this.loops = loops;
	}
}
