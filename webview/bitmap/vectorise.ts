import { Pixels } from '../common/pixels.ts';
import { RGB } from '../common/colour.ts';
import { curveVertex, reverseCurve, ON_BEGIN, ON_CURVE, ON_END, medialAxis, centreLines } from '@isopodlabs/planar';
import { traceEdges } from '../common/vectorise2.ts';
import { float2 } from '@isopodlabs/maths/vector';
import { signedDistance, type ShadePass } from './raster.ts';
import { part, type Progress } from '@isopodlabs/utilities/progress';

const flattenPass = (u_mode: number, grow = 0, extra: Record<string, any> = {}, float = true): ShadePass => ({uniforms: {u_mode, ...extra}, float, grow: [grow, grow]});

/** What runs a shader's passes on an image (and how far each pixel looks round it): the pixels it makes, which take a while (nothing where there is no GPU) */
export type ShadeRun = (image: Pixels<4>, passes: ShadePass[], reach: number) => Pixels<4> | undefined | Promise<Pixels<4> | undefined>;

// The picture smoothed without crossing edges, by flatten.frag (three times: each look is 2 pixels, so the first two passes draw 4 and 2 more than is wanted)
export async function smoothedWith(run: ShadeRun, image: Pixels<4>) {
	return await run(image, [flattenPass(0, 4), flattenPass(0, 2), flattenPass(0, 0, {}, false)], 6);
}

// The picture as `colours` flat colours with clean edges, which is what makes it small as vector shapes: first smoothed without crossing edges
// (a bilateral filter, which takes the grain and texture out of an area), then every pixel given the nearest of the colours k-means finds in
// it, then the specks and ragged edges that leaves tidied by taking the commonest colour round each pixel. Transparency is kept. The pixels
// are all done by flatten.frag; `run` gives it an image and its passes (and how far each pixel looks round it), and the colours are found
// here, from a sample of the smoothed picture. Nothing where there is no GPU.
export async function flattenWith(run: ShadeRun, image: Pixels<4>, colours: number): Promise<Pixels<4> | undefined> {
	const {width: W, height: H} = image, n = W * H, k = Math.max(2, Math.min(64, Math.round(colours)));
	// (the last pass of a run is bytes, which is what it is read as)
	const mode = flattenPass;

	const smooth = await smoothedWith(run, image);
	if (!smooth)
		return undefined;
	const cur = smooth.data as Uint8ClampedArray;

	// the colours: k-means on a sample of the opaque pixels, started by k-means++ (each new centre likely to be far from those so far)
	const opaque: number[] = [], stride = Math.max(1, Math.floor(n / 20000));
	for (let i = 0; i < n; i += stride)
		if (cur[i * 4 + 3] >= 128)
			opaque.push(i);
	if (!opaque.length)
		return image;
	const centres = new Float32Array(k * 3), near = new Float64Array(opaque.length).fill(Infinity);
	let seed = 12345;
	const random = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
	const dist = (i: number, c: number) => (cur[i * 4] - centres[c * 3]) ** 2 + (cur[i * 4 + 1] - centres[c * 3 + 1]) ** 2 + (cur[i * 4 + 2] - centres[c * 3 + 2]) ** 2;
	for (let c = 0; c < k; c++) {
		let pick = opaque[Math.floor(random() * opaque.length)];
		if (c) {
			let t = random() * near.reduce((p, d) => p + d, 0);
			for (let j = 0; j < opaque.length; j++)
				if ((t -= near[j]) <= 0) {
					pick = opaque[j];
					break;
				}
		}
		centres.set([cur[pick * 4], cur[pick * 4 + 1], cur[pick * 4 + 2]], c * 3);
		opaque.forEach((p, j) => near[j] = Math.min(near[j], dist(p, c)));
	}
	for (let iter = 0; iter < 10; iter++) {
		const sum = new Float64Array(k * 3), count = new Float64Array(k);
		for (const p of opaque) {
			let best = 0, bd = Infinity;
			for (let c = 0; c < k; c++) {
				const d = dist(p, c);
				if (d < bd) {
					bd = d;
					best = c;
				}
			}
			sum[best * 3] += cur[p * 4];
			sum[best * 3 + 1] += cur[p * 4 + 1];
			sum[best * 3 + 2] += cur[p * 4 + 2];
			count[best]++;
		}
		for (let c = 0; c < k; c++)
			if (count[c])
				for (let j = 0; j < 3; j++)
					centres.set([sum[c * 3 + j] / count[c]], c * 3 + j);
	}

	// every pixel's colour, tidied twice (so a label is looked at 4 pixels round), and made the colour
	const table = new Float32Array(192);
	table.set(centres.map(Math.round));
	const using = {u_centres: table, u_count: k};
	return await run(smooth, [mode(1, 4, using), mode(2, 2), mode(2), mode(3, 0, using, false)], 4);
}

//-----------------------------------------------------------------------------
// gradient regions
//-----------------------------------------------------------------------------

/** A picture as regions in each of which the colour is a plane over the picture, which is a linear gradient in a vector picture. A region
 *  is a set of cells (squares of `cell` pixels). */
export interface GradientRegions {
	cell:		number;
	gw:			number;				// the cells across and down
	gh:			number;
	labels:		Int32Array;			// of each cell, its region (-1 where it has nothing opaque)
	planes:		Float32Array;		// of each region, nine numbers: for each of red, green and blue its value at the centre, and its slope along x and along y
	scale:		number;				// x and y in the planes are from the picture's centre, in units of this many pixels
	size:		Int32Array;			// of each region, its pixels
	tolerance:	number;				// what they were fitted to (levels, as a root mean square)
}

// the sums a region's fit is made from, which add up as regions merge: n, x, y, xx, xy, yy, and for each channel c, x c, y c, cc
const SUMS = 18;

// the sum of squares of what a plane leaves (over the channels) from the sums at `o`, and its planes in `beta` (nine numbers) if asked for
function planeFit(s: Float64Array, o: number, beta?: Float32Array, bo = 0) {
	const n = s[o], sx = s[o + 1], sy = s[o + 2], ridge = 1e-6 * n;
	const a = n, b = sx, c = sy, d = s[o + 3] + ridge, e = s[o + 4], f = s[o + 5] + ridge;
	// the inverse of [[a b c] [b d e] [c e f]], by its cofactors
	const A = d * f - e * e, B = c * e - b * f, C = b * e - c * d, D = a * f - c * c, E = b * c - a * e, F = a * d - b * b;
	const det = a * A + b * B + c * C;
	let total = 0;
	for (let ch = 0; ch < 3; ch++) {
		const k = o + 6 + ch * 4, sc = s[k], sxc = s[k + 1], syc = s[k + 2], scc = s[k + 3];
		if (!(det > 0)) {
			total += Math.max(0, scc - sc * sc / n);
			beta?.set([sc / n, 0, 0], bo + ch * 3);
			continue;
		}
		const b0 = (A * sc + B * sxc + C * syc) / det, b1 = (B * sc + D * sxc + E * syc) / det, b2 = (C * sc + E * sxc + F * syc) / det;
		total += Math.max(0, scc - (b0 * sc + b1 * sxc + b2 * syc));
		beta?.set([b0, b1, b2], bo + ch * 3);
	}
	return total;
}

/** The regions of (a smoothed) picture: squares of it are merged, the pair which costs the least in how far their colours stray from one
 *  plane first, for as long as the union is within `tolerance` (the most its colours may stray from the plane, as a root mean square, in
 *  levels of 255). Regions too small to be of use are then merged into the neighbour which fits them best. */
export function fitGradients(image: Pixels<4>, tolerance: number): GradientRegions {
	const {width: W, height: H} = image, src = image.data as Uint8ClampedArray;
	const cell = Math.max(3, Math.ceil(Math.sqrt(W * H / 120000))), gw = Math.ceil(W / cell), gh = Math.ceil(H / cell), cells = gw * gh;
	const scale = Math.max(W, H) / 2;

	// each square's sums, over the pixels in it which are opaque
	const sums = new Float64Array(cells * SUMS), alive = new Uint8Array(cells), ver = new Int32Array(cells), fit = new Float64Array(cells);
	for (let cy = 0; cy < gh; cy++) {
		for (let cx = 0; cx < gw; cx++) {
			const o = (cy * gw + cx) * SUMS;
			for (let y = cy * cell; y < Math.min(H, (cy + 1) * cell); y++) {
				const ys = (y + 0.5 - H / 2) / scale;
				for (let x = cx * cell; x < Math.min(W, (cx + 1) * cell); x++) {
					const i = (y * W + x) * 4;
					if (src[i + 3] < 128)
						continue;
					const xs = (x + 0.5 - W / 2) / scale;
					sums[o]++;
					sums[o + 1] += xs;
					sums[o + 2] += ys;
					sums[o + 3] += xs * xs;
					sums[o + 4] += xs * ys;
					sums[o + 5] += ys * ys;
					for (let c = 0; c < 3; c++) {
						const v = src[i + c], k = o + 6 + c * 4;
						sums[k] += v;
						sums[k + 1] += xs * v;
						sums[k + 2] += ys * v;
						sums[k + 3] += v * v;
					}
				}
			}
			if (sums[o]) {
				alive[cy * gw + cx] = 1;
				fit[cy * gw + cx] = planeFit(sums, o);
			}
		}
	}

	const parent = Int32Array.from({length: cells}, (_, i) => i), opaque = alive.slice();
	const find = (r: number) => { while (parent[r] !== r) r = parent[r] = parent[parent[r]]; return r; };

	// which regions touch, and the merges to try, the cheapest first (a merge is dropped if either region has changed since it was priced)
	const near: Set<number>[] = Array.from({length: cells}, () => new Set<number>());
	const heap: {cost: number, a: number, b: number, va: number, vb: number}[] = [];
	const push = (item: typeof heap[number]) => {
		let i = heap.push(item) - 1;
		while (i > 0) {
			const up = (i - 1) >> 1;
			if (heap[up].cost <= item.cost)
				break;
			heap[i] = heap[up];
			i = up;
		}
		heap[i] = item;
	};
	const pop = () => {
		const top = heap[0], last = heap.pop()!;
		if (heap.length) {
			let i = 0;
			for (;;) {
				let child = 2 * i + 1;
				if (child >= heap.length)
					break;
				if (child + 1 < heap.length && heap[child + 1].cost < heap[child].cost)
					child++;
				if (heap[child].cost >= last.cost)
					break;
				heap[i] = heap[child];
				i = child;
			}
			heap[i] = last;
		}
		return top;
	};
	const joined = new Float64Array(SUMS);
	const unionFit = (a: number, b: number) => {
		for (let k = 0; k < SUMS; k++)
			joined[k] = sums[a * SUMS + k] + sums[b * SUMS + k];
		return planeFit(joined, 0);
	};
	const offer = (a: number, b: number) => push({cost: unionFit(a, b) - fit[a] - fit[b], a, b, va: ver[a], vb: ver[b]});
	const limit = tolerance * tolerance * 3;		// (the sum of squares a pixel may leave, over its channels)

	for (let cy = 0; cy < gh; cy++) {
		for (let cx = 0; cx < gw; cx++) {
			const a = cy * gw + cx;
			if (!alive[a])
				continue;
			for (const b of [cx + 1 < gw ? a + 1 : -1, cy + 1 < gh ? a + gw : -1]) {
				if (b >= 0 && alive[b]) {
					near[a].add(b);
					near[b].add(a);
					offer(a, b);
				}
			}
		}
	}

	const merge = (a: number, b: number) => {
		for (let k = 0; k < SUMS; k++)
			sums[a * SUMS + k] += sums[b * SUMS + k];
		alive[b] = 0;
		parent[b] = a;
		ver[a]++;
		ver[b]++;
		fit[a] = planeFit(sums, a * SUMS);
		near[a].delete(b);
		for (const x of near[b]) {
			if (x !== a) {
				near[x].delete(b);
				near[x].add(a);
				near[a].add(x);
			}
		}
		near[b].clear();
		for (const x of near[a])
			offer(a, x);
	};

	while (heap.length) {
		const {a, b, va, vb} = pop();
		if (!alive[a] || !alive[b] || ver[a] !== va || ver[b] !== vb)
			continue;
		const left = unionFit(a, b);
		if (left <= limit * (sums[a * SUMS] + sums[b * SUMS]))
			merge(a, b);
	}

	// the specks: a region of a few squares goes into the neighbour it suits best
	const tiny = 4 * cell * cell;
	const small: number[] = [];
	for (let r = 0; r < cells; r++)
		if (alive[r] && sums[r * SUMS] < tiny)
			small.push(r);
	small.sort((p, q) => sums[p * SUMS] - sums[q * SUMS]);
	for (const r of small) {
		if (!alive[r] || sums[r * SUMS] >= tiny)
			continue;
		let best = -1, cost = Infinity;
		for (const x of near[r]) {
			const c = unionFit(r, x) - fit[r] - fit[x];
			if (c < cost) {
				cost = c;
				best = x;
			}
		}
		if (best >= 0)
			merge(best, r);
	}

	// the regions as they are now, numbered, with their planes, and each square labelled with the region its own was merged into
	const root = new Int32Array(cells).fill(-1);
	let count = 0;
	for (let r = 0; r < cells; r++)
		if (alive[r])
			root[r] = count++;
	const planes = new Float32Array(count * 9), size = new Int32Array(count), labels = new Int32Array(cells).fill(-1);
	for (let r = 0; r < cells; r++) {
		if (alive[r]) {
			planeFit(sums, r * SUMS, planes, root[r] * 9);
			size[root[r]] = sums[r * SUMS];
		}
		if (opaque[r])
			labels[r] = root[find(r)];
	}
	return {cell, gw, gh, labels, planes, scale, size, tolerance};
}

/** Each pixel's region (-1 where it is transparent): the one round its square whose plane fits its own colour best, so that the regions'
 *  edges are where the picture's are and not on the squares' grid. */
export function labelPixels(image: Pixels<4>, fit: GradientRegions): Int32Array {
	const {width: W, height: H} = image, src = image.data as Uint8ClampedArray, out = new Int32Array(W * H).fill(-1);
	const {cell, gw, gh, labels, planes, scale} = fit, near: number[] = [];
	for (let cy = 0; cy < gh; cy++) {
		for (let cx = 0; cx < gw; cx++) {
			// the regions of this square and those next to it
			near.length = 0;
			for (let y = Math.max(0, cy - 1); y <= Math.min(gh - 1, cy + 1); y++)
				for (let x = Math.max(0, cx - 1); x <= Math.min(gw - 1, cx + 1); x++) {
					const l = labels[y * gw + x];
					if (l >= 0 && !near.includes(l))
						near.push(l);
				}
			if (!near.length)
				continue;
			for (let y = cy * cell; y < Math.min(H, (cy + 1) * cell); y++) {
				const ys = (y + 0.5 - H / 2) / scale;
				for (let x = cx * cell; x < Math.min(W, (cx + 1) * cell); x++) {
					const i = (y * W + x) * 4, xs = (x + 0.5 - W / 2) / scale;
					if (src[i + 3] < 128)
						continue;
					let best = near[0], bd = Infinity;
					for (const l of near) {
						const p = l * 9;
						let d = 0;
						for (let c = 0; c < 3; c++) {
							const e = src[i + c] - (planes[p + c * 3] + planes[p + c * 3 + 1] * xs + planes[p + c * 3 + 2] * ys);
							d += e * e;
						}
						if (d < bd) {
							bd = d;
							best = l;
						}
					}
					out[y * W + x] = best;
				}
			}
		}
	}

	// the edges then made smooth: a pixel on one goes to whichever region round it costs least, in how far its colour is from the region's
	// plane and in how many of its neighbours are of another region (so a step the picture does not insist on is straightened)
	const cost = (i: number, x: number, y: number, l: number) => {
		const p = l * 9, xs = (x + 0.5 - W / 2) / scale, ys = (y + 0.5 - H / 2) / scale;
		let d = 0;
		for (let c = 0; c < 3; c++) {
			const e = src[i * 4 + c] - (planes[p + c * 3] + planes[p + c * 3 + 1] * xs + planes[p + c * 3 + 2] * ys);
			d += e * e;
		}
		return d;
	};
	const lambda = fit.tolerance * fit.tolerance * 0.3;		// (more and the edges stay on the squares' grid where the colour changes slowly)
	const DX = [-1, 1, 0, 0, -1, 1, -1, 1], DY = [0, 0, -1, 1, -1, -1, 1, 1], WT = [1, 1, 1, 1, Math.SQRT1_2, Math.SQRT1_2, Math.SQRT1_2, Math.SQRT1_2];
	const others = new Int32Array(8);
	// (a pixel's choice rests only on its neighbours, so after the first pass only those next to a change are looked at again)
	let todo = Int32Array.from({length: W * H}, (_, i) => i);
	const marked = new Uint8Array(W * H);
	for (let pass = 0; pass < 8 && todo.length; pass++) {
		const next: number[] = [];
		const back = pass & 1;		// (each way in turn, so that the edges are not pushed one way)
		for (let k = 0; k < todo.length; k++) {
			const i = todo[back ? todo.length - 1 - k : k], own = out[i], x = i % W, y = (i - x) / W;
			marked[i] = 0;
			if (own < 0)
				continue;
			near.length = 0;
			for (let j = 0; j < 8; j++) {
				const nx = x + DX[j], ny = y + DY[j];
				const l = nx >= 0 && ny >= 0 && nx < W && ny < H ? out[ny * W + nx] : -1;
				others[j] = l;
				if (l >= 0 && l !== own && !near.includes(l))
					near.push(l);
			}
			if (!near.length)
				continue;
			let best = own, bd = Infinity;
			for (let c = -1; c < near.length; c++) {
				const l = c < 0 ? own : near[c];
				let d = cost(i, x, y, l);
				for (let j = 0; j < 8; j++)
					if (others[j] >= 0 && others[j] !== l)
						d += lambda * WT[j];
				if (d < bd) {
					bd = d;
					best = l;
				}
			}
			if (best !== own) {
				out[i] = best;
				for (let j = -1; j < 8; j++) {
					const nx = j < 0 ? x : x + DX[j], ny = j < 0 ? y : y + DY[j];
					if (nx >= 0 && ny >= 0 && nx < W && ny < H && !marked[ny * W + nx]) {
						marked[ny * W + nx] = 1;
						next.push(ny * W + nx);
					}
				}
			}
		}
		todo = Int32Array.from(next).sort();
	}
	return out;
}

/** The picture the regions describe: each pixel the plane of its region. Transparency is the picture's own. */
export function paintGradients(image: Pixels<4>, fit: GradientRegions): Pixels<4> {
	const {width: W, height: H} = image, src = image.data as Uint8ClampedArray, out = new Uint8ClampedArray(src.length);
	const {planes, scale} = fit, labels = labelPixels(image, fit);
	for (let y = 0; y < H; y++) {
		const ys = (y + 0.5 - H / 2) / scale;
		for (let x = 0; x < W; x++) {
			const i = (y * W + x) * 4, l = labels[y * W + x], xs = (x + 0.5 - W / 2) / scale;
			if (l < 0) {
				out.set(src.subarray(i, i + 4), i);
				continue;
			}
			const p = l * 9;
			for (let c = 0; c < 3; c++)
				out[i + c] = planes[p + c * 3] + planes[p + c * 3 + 1] * xs + planes[p + c * 3 + 2] * ys;
			out[i + 3] = src[i + 3];
		}
	}
	return Pixels(out, W, H, 4);
}

/** The picture reduced to regions of smooth colour, each a linear gradient, where the colours stray from a region's plane by no more than
 *  `tolerance` levels; nothing where there is no GPU (which does the smoothing it starts with). */
export async function gradientsWith(run: ShadeRun, image: Pixels<4>, tolerance: number): Promise<Pixels<4> | undefined> {
	const smooth = await smoothedWith(run, image);
	return smooth && paintGradients(smooth, fitGradients(smooth, tolerance));
}

//-----------------------------------------------------------------------------
// tracing regions as vector shapes
//-----------------------------------------------------------------------------

/** A picture traced as shapes and strokes, in its pixels (y down) */
export interface Traced {
	width:		number;
	height:		number;
	shapes:		{curve: curveVertex[], fill: TracedFill}[];		// closed contours (its holes among them), which its neighbours meet exactly
	strokes:	{curve: curveVertex[], width: number}[];		// ink lines, in black: open or closed contours (a dot is an open one of two points at the same place)
}
/** A shape's paint: a colour, or a linear gradient from one colour to another */
export type TracedFill = RGB | {from: {x: number, y: number}, to: {x: number, y: number}, stops: [RGB, RGB]};

/** Runs of points (x, y in pairs), each closed or not, as curves which follow them, each one contour; the ends of a run which is not closed
 *  are kept */
export type FitRuns = (runs: Float32Array[], closed: boolean[]) => Promise<curveVertex[][]>;

/** The regions as shapes: each its outlines, which its neighbours meet exactly, with a linear gradient (or a colour, where it changes little) */
export async function gradientShapes(image: Pixels<4>, fit: GradientRegions, fitRuns: FitRuns, progress?: Progress): Promise<Traced['shapes']> {
	const {width: W, height: H} = image, {planes, scale} = fit;
	const labels = labelPixels(image, fit);
	await progress?.(0.3);
	const {runs, closed, regions} = traceEdges(labels, W, H);
	await progress?.(0.5);
	const fitted = await fitRuns(runs, closed);
	await progress?.(0.9);

	// each region's outlines as closed contours, made of the runs' curves (which its neighbours share): each run goes on from where the one
	// before it ends, and the last ends where the first begins; a hole goes the other way round from the outline it is in, as filling
	// what is wound round (not only what is crossed an odd number of times) needs
	const curves = regions.map(outlines => outlines.flatMap(outline => {
		const out: curveVertex[] = [];
		for (const {run, reversed: back} of outline) {
			const c = back ? reverseCurve(fitted[run]) : fitted[run];
			if (!c.length)
				continue;
			for (let i = out.length ? 1 : 0; i < c.length; i++)
				out.push(c[i].flags === ON_END ? curveVertex(c[i].x, c[i].y, ON_CURVE) : c[i]);
		}
		if (out.length > 1 && !closed[outline[0].run])
			out.pop();
		return out.length > 2 ? out : [];
	}));

	// each region's centre, where its gradient is taken from
	const middle = new Float64Array(regions.length * 3);
	for (let y = 0; y < H; y++)
		for (let x = 0; x < W; x++) {
			const l = labels[y * W + x];
			if (l >= 0) {
				middle[l * 3] += x + 0.5;
				middle[l * 3 + 1] += y + 0.5;
				middle[l * 3 + 2]++;
			}
		}

	const shapes: Traced['shapes'] = [];
	for (let l = 0; l < regions.length; l++) {
		const n = middle[l * 3 + 2];
		if (!curves[l].length || !n)
			continue;
		const b = planes.subarray(l * 9, l * 9 + 9), mx = middle[l * 3] / n, my = middle[l * 3 + 1] / n;

		// a gradient has one direction: that of the colour's steepest change (the rank-one part of its slopes), as far as the region goes;
		// what changes across it is lost, which is nothing on average when it is measured from the region's centre
		let sxx = 0, sxy = 0, syy = 0;
		for (let c = 0; c < 3; c++) {
			const gx = b[c * 3 + 1] / scale, gy = b[c * 3 + 2] / scale;
			sxx += gx * gx;
			sxy += gx * gy;
			syy += gy * gy;
		}
		const angle = Math.atan2(2 * sxy, sxx - syy) / 2, ux = Math.cos(angle), uy = Math.sin(angle);
		let lo = Infinity, hi = -Infinity;
		for (const v of curves[l]) {
			const t = (v.x - mx) * ux + (v.y - my) * uy;
			lo = Math.min(lo, t);
			hi = Math.max(hi, t);
		}
		const xs = (mx - W / 2) / scale, ys = (my - H / 2) / scale;
		const mid = [0, 1, 2].map(c => b[c * 3] + b[c * 3 + 1] * xs + b[c * 3 + 2] * ys);
		const v = [0, 1, 2].map(c => (b[c * 3 + 1] * ux + b[c * 3 + 2] * uy) / scale);		// the colour's change a pixel along (ux, uy)
		const at = (t: number) => { const [r, g, b] = [0, 1, 2].map(c => Math.max(0, Math.min(255, Math.round(mid[c] + v[c] * t)))); return {r, g, b}; };
		shapes.push({curve: curves[l], fill: Math.max(...v.map(Math.abs)) * (hi - lo) < 2 ? at(0)
			: {from: {x: mx + ux * lo, y: my + uy * lo}, to: {x: mx + ux * hi, y: my + uy * hi}, stops: [at(lo), at(hi)]}});
	}
	return shapes;
}

/** Ink lines (black on white, as inkWith makes them) as strokes: the ink's centre lines (planar's medialAxis and centreLines, from points round
 *  its edges, with its signed distance saying what is inside), joined through junctions where a line runs straight on, each as wide as the
 *  ink was along it, on average. Specks are left out; a blob too short to be a line is a dot. */
export async function inkStrokes(ink: Pixels<4>, fitRuns: FitRuns): Promise<Traced['strokes']> {
	const {width: W, height: H} = ink, src = ink.data as Uint8ClampedArray;
	const on = (i: number) => src[i * 4] < 128 && src[i * 4 + 3] >= 128;
	const sdf = signedDistance(on, W, H);
	// inside where the signed distance, between the pixels' middles, is below zero (its zero is on the pixels' edges); nothing beyond the picture
	const inside = (p: float2) => {
		if (!(p.x > 0 && p.y > 0 && p.x < W && p.y < H))
			return false;
		const x = Math.min(Math.max(p.x - 0.5, 0), W - 1), y = Math.min(Math.max(p.y - 0.5, 0), H - 1);
		const x0 = Math.floor(x), y0 = Math.floor(y), x1 = Math.min(x0 + 1, W - 1), y1 = Math.min(y0 + 1, H - 1), fx = x - x0, fy = y - y0;
		const top = sdf[y0 * W + x0] * (1 - fx) + sdf[y0 * W + x1] * fx, bottom = sdf[y1 * W + x0] * (1 - fx) + sdf[y1 * W + x1] * fx;
		return top * (1 - fy) + bottom * fy < 0;
	};

	// points round the ink's edges (traced, the pixels' steps taken out), closer together than the thinnest line is wide
	const EDGE = 0.5;
	const {runs, closed} = traceEdges(Int32Array.from({length: W * H}, (_, i) => on(i) ? 0 : -1), W, H);
	const edge: float2[] = [];
	runs.forEach((run, r) => {
		const n = run.length / 2, last = closed[r] ? n : n - 1;
		for (let k = 0; k < last; k++) {
			const a = float2(run[k * 2], run[k * 2 + 1]), b = float2(run[(k + 1) % n * 2], run[(k + 1) % n * 2 + 1]), m = Math.max(1, Math.ceil(b.sub(a).len() / EDGE));
			for (let j = 0; j < m; j++)
				edge.push(a.add(b.sub(a).scale(j / m)));
		}
	});
	if (edge.length < 3)
		return [];

	const SPACING = 1;
	const lines = centreLines(medialAxis(edge, inside), {spacing: SPACING, prune: 1.6, straight: 40, corner: 120, reach: 2, spur: 4, merge: 2, cover: 0.5});
	const strokes: Traced['strokes'] = [], kept: {line: float2[], closed: boolean, width: number}[] = [];
	for (const line of lines) {
		const centres = line.map(d => d.centre), width = Math.round(4 * line.reduce((t, d) => t + d.radius, 0) / line.length) / 2;
		const length = centres.slice(1).reduce((t, c, i) => t + c.sub(centres[i]).len(), 0);
		if (length < Math.max(2, width)) {
			// (too short to be a line: a dot where it is wider than a speck)
			const c = centres[centres.length >> 1], r = Math.max(...line.map(d => d.radius));
			if (r >= 1)
				strokes.push({curve: [curveVertex(c.x, c.y, ON_BEGIN), curveVertex(c.x, c.y, ON_END)], width: Math.round(4 * r) / 2});
			continue;
		}
		const shut = line.length > 3 && centres[0].sub(centres[centres.length - 1]).len() <= 1.5 * SPACING;
		kept.push({line: shut ? centres.slice(0, -1) : centres, closed: shut, width: Math.max(1, width)});
	}
	const fitted = await fitRuns(kept.map(k => Float32Array.from(k.line.flatMap(c => [c.x, c.y]))), kept.map(k => k.closed));
	kept.forEach((k, i) => strokes.push({curve: fitted[i], width: k.width}));
	return strokes.filter(s => s.curve.length);
}

/** The picture traced: `shapes`, its regions of smooth colour with gradients, within `tolerance` levels, and `lines`, its ink lines at
 *  `contrast`, as strokes over them; nothing where there is no GPU (which does the smoothing and the ink). */
export async function traceWith(image: Pixels<4>, fitRuns: FitRuns,
	shapes?: {run: ShadeRun, tolerance: number},
	lines?: {run: ShadeRun, contrast: number},
	progress?: Progress
): Promise<Traced | undefined> {
	const traced: Traced = {width: image.width, height: image.height, shapes: [], strokes: []};
	// (the shapes are most of the work, where there are both)
	const split = !shapes ? 0 : !lines ? 1 : 0.85;
	if (shapes) {
		const smooth = await smoothedWith(shapes.run, image);
		if (!smooth)
			return;
		await progress?.(split * 0.05);
		const fit = fitGradients(smooth, shapes.tolerance);
		await progress?.(split * 0.4);
		traced.shapes = await gradientShapes(smooth, fit, fitRuns, part(progress, split * 0.4, split));
	}
	if (lines) {
		const ink = await inkWith(lines.run, image, lines.contrast);
		if (!ink)
			return;
		await progress?.(split + (1 - split) * 0.2);
		traced.strokes = await inkStrokes(ink, fitRuns);
	}
	await progress?.(1);
	return traced;
}

//-----------------------------------------------------------------------------
// ink lines
//-----------------------------------------------------------------------------

/** The picture as ink lines on white (the picture's transparency kept), by ink.frag: a pixel is as dark as it is darker than what is round it,
 *  by more than `contrast` levels of 255, at the scale of `sigma` pixels (the lines are about that wide). Nothing where there is no GPU. */
export async function inkWith(run: ShadeRun, image: Pixels<4>, contrast: number, sigma = 1.4): Promise<Pixels<4> | undefined> {
	const radius = Math.min(32, Math.ceil(3 * 1.6 * sigma)), using = {u_radius: radius, u_sigma: sigma, u_contrast: contrast / 255};
	const pass = (u_mode: number, grow: number, float = true): ShadePass => ({uniforms: {u_mode, ...using}, float, grow: [grow, grow]});
	return await run(image, [pass(0, radius), pass(1, 0), pass(2, 0, false)], radius);
}
