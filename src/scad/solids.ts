// A .scad file's solids, for the mesh viewer's View Solids (src/MeshViewer.tsx). The file is evaluated as the .csg export sees it
// (evaluate.ts), and its primitives, transforms and booleans made @isopodlabs/binary_meshes solids: each thing it draws at the
// top level is an object. They are packed as the page draws them (SolidData), with the files it read, which the viewer watches.
import { solid } from '@isopodlabs/binary_meshes';
import { OP, Curve, discHull, curveFlatten, type Disc } from '@isopodlabs/planar';
import { float2, float3, float2x3, float3x4, normalise } from '@isopodlabs/maths/vector';
import { affine3d, plane3d, bezier3 } from '@isopodlabs/maths/geometry';
import { part, isAbort, type Progress } from '@isopodlabs/utilities/progress';
import type { SolidData, SolidFace } from '../../webview/meshEditor';
import { evaluateCsgTree, MAX_FACETED_SIDES, type CsgNode } from './evaluate';
import { tracking, type SyncFiles } from '../filereader';
import { findFont, layoutText, localFonts } from '../fonts';

type Solid	= solid.Solid;
type Face	= solid.Face;

// how far a solid may reach past the hull the headset's physics has of it (mm, or a hundredth of its size if that is less), and the most
// balls and points that is made of
const HULL_TOLERANCE = 0.5, HULL_MOST = 64;

const KINDS = ['plane', 'sphere', 'cylinder', 'cone', 'torus'];

// A trim segment's pieces over which x and y are each monotone, as the page takes them: three texels a piece, the control points
// and then [degree, weight]; a line is degree 1, an arc (of an ellipse) the rational quadratic it is, which is what the page solves
// outright: a cubic (which planar's own fits no longer make) is made conics within a millionth of the trim's size
function trimPieces(trim: Curve): number[][] {
	const out: number[][] = [], tol = 1e-6 * trim.bounds().size().len();
	const put = (degree: number, points: float2[], w = 1) => {
		const p = [...points, ...points.slice(-1).flatMap(q => Array(4 - points.length).fill(q))];
		out.push([...p.flatMap(q => [q.x, q.y]), degree, w, 0, 0]);
	};
	const sink = {
		Line:		(a: float2, b: float2)						=> put(1, [a, b]),
		Bezier2:	(a: float2, b: float2, c: float2)			=> put(2, [a, b, c]),
		Bezier3:	(a: float2, b: float2, c: float2, d: float2)	=> {
			const cubic = new bezier3(a, b, c, d);
			Curve.fit(t => ({p: cubic.evaluate(t), d: cubic.tangent(t)}), 0, 1, tol).monotone().run({...sink, Bezier3: () => {}});
		},
		Conic:		(a: float2, b: float2, c: float2, w: number)	=> put(2, [a, b, c], w),
	};
	trim.monotone().run(sink);
	return out;
}

// A piece of trimPieces' at t, and its far end's index in it
function piecePoint(p: number[], t: number) {
	if (p[8] < 1.5)
		return float2(p[0] + (p[2] - p[0]) * t, p[1] + (p[3] - p[1]) * t);
	const s = 1 - t, a = s * s, b = 2 * s * t * p[9], c = t * t, d = a + b + c;
	return float2((p[0] * a + p[2] * b + p[4] * c) / d, (p[1] * a + p[3] * b + p[5] * c) / d);
}
const pieceEnd = (p: number[]) => p[8] < 1.5 ? 2 : 4;

// A side of an edge of a trim, as a function of (u, v) that is 0 along the edge and positive on the trim's side of it (its left, the way
// its loop goes), and as the page works it out (see solid.frag's side): a texel [type, ...] kept in each cell that has it, and for those that
// need more, texels kept once for the face, their first put in the texel's second number
interface Side {at: (q: float2) => number, texel: number[], more?: number[]}

// a piece of trimPieces' as a side: the line, or the whole conic, it is part of
function pieceSide(p: number[]): Side {
	const p0 = float2(p[0], p[1]), e = pieceEnd(p), p2 = float2(p[e], p[e + 1]), along = normalise(p2.sub(p0));
	const p1 = float2(p[2], p[3]), D = p1.sub(p0).cross(p2.sub(p0));
	if (e === 2 || Math.abs(D) < 1e-12 * p2.sub(p0).lensq()) {
		const a = -along.y, b = along.x, c = -(a * p0.x + b * p0.y);
		return {at: q => a * q.x + b * q.y + c, texel: [0, a, b, c]};
	}
	// b² - 4 w² a c in the barycentric coordinates (a, b, c) of its control points, positive on p1's side; as a quadratic round its middle
	const o = piecePoint(p, 0.5), k = 4 * p[9] * p[9];
	const linear = (r: float2, s: float2) => [(r.y - s.y) / D, (s.x - r.x) / D, r.sub(o).cross(s.sub(o)) / D];
	const [ax, ay, a0] = linear(p1, p2), [bx, by, b0] = linear(p2, p0), [cx, cy, c0] = linear(p0, p1);
	const f = [bx * bx - k * ax * cx, 2 * bx * by - k * (ax * cy + ay * cx), by * by - k * ay * cy, 2 * bx * b0 - k * (ax * c0 + a0 * cx), 2 * by * b0 - k * (ay * c0 + a0 * cy), b0 * b0 - k * a0 * c0];
	const scale = (D > 0 ? -1 : 1) / Math.hypot(f[3], f[4]), [A, B, C, E, F, G] = f.map(x => x * scale);
	return {
		at:		q => {
			const x = q.x - o.x, y = q.y - o.y;
			return (A * x + B * y + E) * x + (C * y + F) * y + G;
		},
		texel:	[1, 0, 0, 0],
		more:	[o.x, o.y, A, B, C, E, F, G],
	};
}

// The side of an edge that is where the surface of the face across it passes through this one: which side of that surface the point is.
// Only where it passes through all along (where the two are tangent, it does not change sign) and is the edge, as near as the pieces are
function acrossSide(pieces: number[][], evaluate: (q: float2) => float3, s: solid.Surface, size: number): Side | undefined {
	if (!(s instanceof plane3d || s instanceof affine3d))
		return;
	const kind = s instanceof plane3d ? 0 : KINDS.indexOf(s.shape.kind), minor = s instanceof plane3d ? 0 : s.shape.minor ?? 0;
	const {x, y, z, w} = s.iframe;
	const value = (q: float2) => {
		const p = s.iframe.mulPos(evaluate(q)), r = p.x * p.x + p.y * p.y;
		return kind === 0 ? p.z : kind === 1 ? r + p.z * p.z - 1 : kind === 2 ? r - 1 : kind === 3 ? r - p.z * p.z : (Math.sqrt(r) - 1) ** 2 + p.z * p.z - minor * minor;
	};
	const step = 1e-4 * size;
	let sign = 0;
	for (const p of pieces) {
		for (const t of [0.02, 0.25, 0.5, 0.75, 0.98]) {
			const q = piecePoint(p, t), d = normalise(piecePoint(p, t + 0.01).sub(piecePoint(p, t - 0.01))), left = float2(-d.y, d.x).scale(step);
			const l = value(q.add(left)), r = value(q.sub(left)), here = value(q);
			// (tangent, it is on one side both ways, or bends more than it slopes)
			if (l * r >= 0 || Math.abs(l + r) > 0.2 * Math.abs(l - r) || Math.abs(here) * 2 * step > 1e-6 * size * Math.abs(l - r) || sign * l < 0)
				return;
			sign = Math.sign(l);
		}
	}
	const rows = [[x.x, y.x, z.x, w.x], [x.y, y.y, z.y, w.y], [x.z, y.z, z.z, w.z]];
	return {at: q => sign * value(q), texel: [2 + kind, 0, sign, minor], more: kind === 0 ? rows[2] : rows.flat()};
}

// The signed crossings of a piece with the line v = q.v from q's u to `to`, as solid.frag's crossing has them (d 1: u and v swapped)
function crossing(p: number[], q: float2, to: number, d: number) {
	const e = pieceEnd(p), x = d ? 1 : 0, y = 1 - x, qx = d ? q.y : q.x, qy = d ? q.x : q.y;
	const y0 = p[y], y1 = p[e + y], up = y1 > y0;
	if (up ? qy < y0 || qy >= y1 : qy < y1 || qy >= y0)
		return 0;
	let lo = 0, hi = 1;
	for (let i = 0; i < 50; i++) {
		const m = (lo + hi) / 2, r = piecePoint(p, m);
		if (((d ? r.x : r.y) < qy) === up)
			lo = m;
		else
			hi = m;
	}
	const r = piecePoint(p, (lo + hi) / 2), at = p[x] === p[e + x] ? p[x] : d ? r.y : r.x;
	return at > Math.min(qx, to) && at <= Math.max(qx, to) ? (up === to > qx ? 1 : -1) : 0;
}

// A face's trim, as the page tests a point against it (see solid.frag's within): the box round it on a grid of cells, each one wholly
// out of the trim, wholly in it, or crossed by its edges. A crossed cell is, where it can be, the points on the trim's side of every one of
// its edges, or of any one of them (a corner of the trim is the one or the other, as it is convex or not): each edge then a sign to find,
// however many pieces it is of. Failing that it has the pieces that pass through it, and a point in it that none does with the trim's
// winding there: a pixel counts the pieces it crosses going straight across to that point's u, then along to it, a path inside the cell,
// so they are among the cell's own, and they and the point's winding are the pixel's.
// An edge of one line or conic is that; one of more was fitted, where the surface across it passes through this one, and is the side of that.
// The grid is `least` cells a side (more for a face that is more of its solid, whose many pixels each tested would cost the more) and
// made finer, up to MOST_CELLS a side, while its crossed cells hold more than CELL_SIDES sides each, on average.
// What the page needs to find it: a texel of the box; one for each cell, [code, first texel, how many]: code 0 out, 1 crossed, by pieces, 2
// in, 3 in where every side is, 4 where any is; and what those are: a texel a side, or the point and winding, then three texels a piece
const MOST_CELLS = 128, CELL_SIDES = 4, MOST_SIDES = 8;

function packTrim(trim: Curve, edges: {curve: Curve, across?: solid.Surface}[], evaluate: (q: float2) => float3, out: number[], least: number): Pick<SolidFace, 'cover'> {
	const box = trim.bounds(), size = box.size(), first = out.length / 4;
	if (!(size.x > 0 && size.y > 0)) {
		out.push(box.min.x, box.min.y, box.max.x, box.max.y, 0, 0, 0, 0);
		return {cover: [first, 1, 1]};
	}
	// the pieces, and the side each is of
	const pieces: number[][] = [], sides: Side[] = [], sideOf: number[] = [];
	for (const {curve, across} of edges) {
		const own = trimPieces(curve), from = sides.length, of: number[] = [];
		for (const p of own) {
			// (the arcs one circle was cut into are one side)
			const checks = [0, 0.3, 0.7, 1].map(t => piecePoint(p, t)), side = pieceSide(p), m = piecePoint(p, 0.5), e = pieceEnd(p);
			const inward = m.add(float2(p[1] - p[e + 1], p[e] - p[0]).scale(1e-3));
			let k = p[8] < 1.5 ? from : 0;
			while (k < sides.length && !(sides[k].texel[0] === side.texel[0] && checks.every(q => Math.abs(sides[k].at(q)) < 1e-9 * size.len()) && sides[k].at(inward) > 0))
				k++;
			if (k === sides.length)
				sides.push(side);
			of.push(k);
		}
		if (across && new Set(of).size > 1) {
			const side = acrossSide(own, evaluate, across, size.len());
			if (side) {
				sides.length = from;
				of.fill(sides.push(side) - 1);
			}
		}
		pieces.push(...own);
		sideOf.push(...of);
	}

	// the cells each piece passes through, a twentieth of a cell either way (a pixel rounded into the next cell has its pieces there):
	// for each column its u reaches, the rows its v reaches over the part of it in that column (it is monotone, so that is the v of
	// where it enters and leaves the column, found by halving)
	const cellsOf = (n: number) => {
		const cw = size.x / n, ch = size.y / n, slack = 0.05, lists: number[][] = Array.from({length: n * n}, () => []);
		const index = (x: number, d: number, extra: number) => Math.max(0, Math.min(n - 1, Math.floor((x - (d ? box.min.y : box.min.x)) / (d ? ch : cw) + extra)));
		pieces.forEach((p, k) => {
			const e = pieceEnd(p), x0 = Math.min(p[0], p[e]), x1 = Math.max(p[0], p[e]), rising = p[e] > p[0];
			// the t where the piece's u is x
			const at = (x: number) => {
				if (x <= x0)
					return rising ? 0 : 1;
				if (x >= x1)
					return rising ? 1 : 0;
				let lo = 0, hi = 1;
				for (let i = 0; i < 40; i++) {
					const m = (lo + hi) / 2;
					if ((piecePoint(p, m).x < x) === rising)
						lo = m;
					else
						hi = m;
				}
				return (lo + hi) / 2;
			};
			for (let i = index(x0, 0, -slack), i1 = index(x1, 0, slack); i <= i1; i++) {
				const ta = at(box.min.x + (i - slack) * cw), tb = at(box.min.x + (i + 1 + slack) * cw);
				const ya = piecePoint(p, ta).y, yb = piecePoint(p, tb).y;
				for (let j = index(Math.min(ya, yb), 1, -slack), j1 = index(Math.max(ya, yb), 1, slack); j <= j1; j++)
					lists[j * n + i].push(k);
			}
		});
		const crossed = lists.filter(l => l.length);
		return {n, cw, ch, lists, mean: crossed.reduce((m, l) => m + new Set(l.map(k => sideOf[k])).size, 0) / Math.max(crossed.length, 1)};
	};
	let grid = cellsOf(least);
	while (grid.mean > CELL_SIDES && grid.n < MOST_CELLS)
		grid = cellsOf(grid.n * 2);
	const {n, cw, ch, lists} = grid;

	// the cells no piece passes through, in or out as the trim's winding is at one of each run of them that touch
	const codes = new Uint8Array(n * n).fill(255);
	lists.forEach((l, k) => l.length && (codes[k] = 1));
	for (let start = 0; start < n * n; start++) {
		if (codes[start] !== 255)
			continue;
		const c = float2(box.min.x + (start % n + 0.5) * cw, box.min.y + (Math.floor(start / n) + 0.5) * ch);
		const code = trim.windingNumber(c) > 0 ? 2 : 0, todo = [start];
		codes[start] = code;
		while (todo.length) {
			const k = todo.pop()!, i = k % n, j = (k - i) / n;
			for (const m of [i > 0 ? k - 1 : -1, i < n - 1 ? k + 1 : -1, j > 0 ? k - n : -1, j < n - 1 ? k + n : -1]) {
				if (m >= 0 && codes[m] === 255) {
					codes[m] = code;
					todo.push(m);
				}
			}
		}
	}

	const near = pieces.map(p => Array.from({length: 9}, (_, i) => piecePoint(p, i / 8)));
	const cells: number[] = [], runs: number[] = [], shared = new Map<number, number>();
	const next = () => first + 1 + n * n + runs.length / 4;
	lists.forEach((l, k) => {
		if (!l.length) {
			cells.push(codes[k], 0, 0, 0);
			return;
		}
		// its point: of a few spread over it, the one farthest from its pieces (as points along them), so the winding there is sure, and no
		// piece's end shares its u or v
		const i = k % n, j = (k - i) / n, at = (fx: number, fy: number) => float2(box.min.x + (i + fx) * cw, box.min.y + (j + fy) * ch);
		let r = float2(0, 0), far = -1;
		for (const fx of [0.3, 0.5, 0.7])
			for (const fy of [0.3, 0.5, 0.7]) {
				const q = at(fx, fy);
				let d = Infinity;
				for (const m of l)
					for (const r of near[m])
						d = Math.min(d, Math.abs(r.x - q.x) / cw + Math.abs(r.y - q.y) / ch);
				if (d > far) {
					far = d;
					r = q;
				}
			}
		const winding = trim.windingNumber(r);

		// whether it is where every side is in, or any, tried at points all over it and close to either side of its pieces and its lines
		const own = [...new Set(l.map(m => sideOf[m]))];
		if (own.length <= MOST_SIDES) {
			const tries: float2[] = [];
			for (let a = 0; a < 100; a++)
				tries.push(at((a % 10 + 0.5) / 10, (Math.floor(a / 10) + 0.5) / 10));
			const beside = (q: float2, d: float2) => {
				const x = (q.x - box.min.x) / cw - i, y = (q.y - box.min.y) / ch - j, l = Math.hypot(d.x / cw, d.y / ch) || 1;
				if (x > -0.04 && x < 1.04 && y > -0.04 && y < 1.04)
					for (const e of [1e-3, -1e-3])
						tries.push(float2(q.x - e * d.y / ch / l * cw, q.y + e * d.x / cw / l * ch));
			};
			for (const m of l) {
				const p = pieces[m];
				for (let a = 0; a < 24; a++)
					beside(piecePoint(p, (a + 0.5) / 24), piecePoint(p, (a + 1) / 24).sub(piecePoint(p, a / 24)));
				if (p[8] < 1.5) {
					// (the line it is of, on across the cell)
					const p0 = float2(p[0], p[1]), d = normalise(float2(p[2], p[3]).sub(p0)), c = r.sub(p0).dot(d), reach = Math.hypot(cw, ch);
					for (let a = -12; a <= 12; a++)
						beside(p0.add(d.scale(c + reach * a / 12)), d);
				}
			}
			let every = true, any = true;
			for (const q of tries) {
				const inside = l.reduce((w, m) => w + crossing(pieces[m], q, r.x, 0) + crossing(pieces[m], r, q.y, 1), winding) > 0;
				every &&= own.every(m => sides[m].at(q) > 0) === inside;
				any &&= own.some(m => sides[m].at(q) > 0) === inside;
				if (!every && !any)
					break;
			}
			if (every || any) {
				for (const m of own) {
					const more = sides[m].more;
					if (more && !shared.has(m)) {
						shared.set(m, next());
						more.forEach(x => runs.push(x));
					}
				}
				cells.push(every ? 3 : 4, next(), own.length, 0);
				for (const m of own) {
					const [type, ...rest] = sides[m].texel;
					runs.push(type, ...(sides[m].more ? [shared.get(m)!, ...rest.slice(1)] : rest));
				}
				return;
			}
		}
		cells.push(1, next(), l.length, 0);
		runs.push(r.x, r.y, winding, 0);
		for (const m of l)
			runs.push(...pieces[m]);
	});
	out.push(box.min.x, box.min.y, box.max.x, box.max.y);
	cells.forEach(x => out.push(x));
	runs.forEach(x => out.push(x));
	return {cover: [first, n, n]};
}

// How a face's surface bends and stretches over the part of its domain its trim reaches, from differences on a grid: the largest
// lengths of its second derivatives (uu, uv, vv), which the page turns into a grid fine enough for the pixels it covers, and the
// least of its first (u, v), which turns a few pixels into a step in (u, v)
function measure(surface: solid.Surface, r: float2.extent) {
	const N = 8, hu = (r.max.x - r.min.x) / N, hv = (r.max.y - r.min.y) / N;
	const uvAt	= (i: number, j: number) => float2(r.min.x + i * hu, r.min.y + j * hv);
	const at	= (i: number, j: number) => surface.evaluate(uvAt(i, j));
	const len	= (a: float3, b: float3, c: float3, d: float3) => a.sub(b).sub(c).add(d).len();
	let uu = 0, uv = 0, vv = 0, su = Infinity, sv = Infinity;
	for (let i = 0; i <= N; i++) {
		for (let j = 0; j <= N; j++) {
			const p = at(i, j);
			if (hu && i > 0 && i < N)
				uu = Math.max(uu, len(at(i + 1, j), p, p, at(i - 1, j)) / (hu * hu));
			if (hv && j > 0 && j < N)
				vv = Math.max(vv, len(at(i, j + 1), p, p, at(i, j - 1)) / (hv * hv));
			if (hu && hv && i < N && j < N)
				uv = Math.max(uv, len(at(i + 1, j + 1), at(i + 1, j), at(i, j + 1), p) / (hu * hv));
			su = Math.min(su, surface.du(uvAt(i, j)).len());
			sv = Math.min(sv, surface.dv(uvAt(i, j)).len());
		}
	}
	// (a grid's samples miss the peaks between them)
	return {curvature: [uu * 1.25, uv * 1.25, vv * 1.25] as [number, number, number], speed: [su, sv] as [number, number]};
}

// What a curved face (a sphere's, cylinder's, cone's or torus's) is drawn as (see solid.vert): closed convex meshes it is wholly inside,
// which the page draws with their backs culled, finding in each pixel exactly where the ray meets the surface. The face's domain on a grid of cells
// that each turn through at most ENCLOSE_TURN radians of its curve (the most it bends over how fast it moves), in pieces that turn
// through at most PIECE_TURN (a hull of more would span the hollow inside it); the cells the trim reaches (those it passes through, and
// those wholly inside it); in each piece the hull of those cells' corners, each moved either way along the normal by as far as a cell's
// chord can stray from the surface. Triangles, anticlockwise from outside, as four numbers a corner: its point and the face's number.
const ENCLOSE_TURN = 0.26, PIECE_TURN = 0.8, MOST_SAMPLES = 64, MOST_PIECES = 8;

function enclose(face: Face, s: affine3d, trimmed: float2.extent, uu: number, uv: number, vv: number, su: number, sv: number, index: number, out: number[]) {
	const	tw		= trimmed.max.x - trimmed.min.x, th = trimmed.max.y - trimmed.min.y;
	// (how far its normal turns across the trim's box, along each way: the most of any row of samples)
	const	N		= 16, normals: float3[] = [];
	for (let j = 0; j <= N; j++)
		for (let i = 0; i <= N; i++) {
			const q = float2(trimmed.min.x + tw * i / N, trimmed.min.y + th * j / N), n = s.du(q).cross(s.dv(q));
			normals.push(n.scale(1 / (n.len() || 1)));
		}
	const	angle	= (a: float3, b: float3) => Math.atan2(a.cross(b).len(), a.dot(b));
	let		turnU	= 0, turnV = 0;
	for (let k = 0; k <= N; k++) {
		let along = 0, across = 0;
		for (let m = 0; m < N; m++) {
			along	+= angle(normals[k * (N + 1) + m], normals[k * (N + 1) + m + 1]);
			across	+= angle(normals[m * (N + 1) + k], normals[(m + 1) * (N + 1) + k]);
		}
		turnU = Math.max(turnU, along);
		turnV = Math.max(turnV, across);
	}
	const	pu		= Math.min(MOST_PIECES, Math.max(1, Math.ceil(turnU / PIECE_TURN))), pv = Math.min(MOST_PIECES, Math.max(1, Math.ceil(turnV / PIECE_TURN)));
	const	ku		= Math.max(1, Math.ceil(Math.min(MOST_SAMPLES / pu, turnU / pu / ENCLOSE_TURN))), kv = Math.max(1, Math.ceil(Math.min(MOST_SAMPLES / pv, turnV / pv / ENCLOSE_TURN)));
	const	nu		= pu * ku, nv = pv * kv;
	// (Taylor's remainder along a cell's diagonal; and a little for rounding)
	const	size	= s.slice(trimmed).bounds().size().len();
	const	bound	= (cu: number, cv: number) => 1.25 * (uu * cu * cu + 2 * uv * cu * cv + vv * cv * cv) / 8 + 1e-6 * size;
	// (past the trim's box by as far again as that and a hundredth of the face, so that neighbouring faces' enclosures overlap along the
	// edge they meet at, where a ray may pass through one and meet the other's surface; not past a cone's tip, its other nappe beyond)
	const	margin	= bound(tw / nu, th / nv) + 1e-2 * size;
	const	cone	= s.shape.kind === 'cone';
	const	g		= trimmed.grow(float2(su > 0 ? Math.min(margin / su, tw / nu) : tw / nu * 1e-3, sv > 0 ? Math.min(margin / sv, th / nv) : th / nv * 1e-3));
	const	rect	= float2.extent.from([
		float2(g.min.x, cone && trimmed.min.y >= 0 ? Math.max(g.min.y, 0) : g.min.y),
		float2(g.max.x, cone && trimmed.max.y <= 0 ? Math.min(g.max.y, 0) : g.max.y),
	]);
	const	w		= rect.max.x - rect.min.x, h = rect.max.y - rect.min.y, cu = w / nu, cv = h / nv;
	const	uvAt	= (i: number, j: number) => float2(rect.min.x + i * cu, rect.min.y + j * cv);
	const	away	= bound(cu, cv);

	// the cells the trim reaches: those whose middles are within it, and every one its edges pass through
	const	kept	= new Uint8Array(nu * nv);
	for (let j = 0; j < nv; j++)
		for (let i = 0; i < nu; i++)
			if (face.trim.windingNumber(uvAt(i + 0.5, j + 0.5)) > 0)
				kept[j * nu + i] = 1;
	const	walk	= (a: float2, b: float2) => {
		const x0 = (a.x - rect.min.x) / cu, y0 = (a.y - rect.min.y) / cv, dx = (b.x - rect.min.x) / cu - x0, dy = (b.y - rect.min.y) / cv - y0;
		const di = Math.sign(dx), dj = Math.sign(dy), ie = Math.floor(x0 + dx), je = Math.floor(y0 + dy);
		let i = Math.floor(x0), j = Math.floor(y0);
		let tx = dx ? ((di > 0 ? i + 1 : i) - x0) / dx : Infinity, ty = dy ? ((dj > 0 ? j + 1 : j) - y0) / dy : Infinity;
		for (let n = nu + nv + 2; n--;) {
			if (i >= 0 && i < nu && j >= 0 && j < nv)
				kept[j * nu + i] = 1;
			if (i === ie && j === je)
				break;
			if (tx < ty) {
				i += di;
				tx += Math.abs(1 / dx);
			} else {
				j += dj;
				ty += Math.abs(1 / dy);
			}
		}
	};
	for (const loop of curveFlatten(face.trim, Math.min(cu, cv) * 1e-4))
		loop.forEach((a, k) => walk(a, loop[(k + 1) % loop.length]));

	for (let pj = 0; pj < pv; pj++) {
		for (let pi = 0; pi < pu; pi++) {
			const corners = new Set<number>();
			for (let j = pj * kv; j < (pj + 1) * kv; j++)
				for (let i = pi * ku; i < (pi + 1) * ku; i++)
					if (kept[j * nu + i])
						[0, 1, nu + 1, nu + 2].forEach(c => corners.add(j * (nu + 1) + i + c));
			if (!corners.size)
				continue;
			const points: float3[] = [];
			for (const c of corners) {
				const i = c % (nu + 1), j = (c - i) / (nu + 1), uv2 = uvAt(i, j), p = s.evaluate(uv2);
				const n = s.du(uv2).cross(s.dv(uv2)), l = n.len();
				const off = l > 0 ? n.scale(away / l) : float3(0, 0, 0);
				points.push(p.add(off), p.sub(off));
			}
			const hull = solid.convexHull(points);
			if (!hull)
				continue;
			for (const f of hull.faces)
				for (let k = 1; k + 1 < f.length; k++)
					for (const v of [f[0], f[k], f[k + 1]]) {
						const q = hull.points[v];
						out.push(q.x, q.y, q.z, index);
					}
		}
	}
}

// What a flat face is drawn as (see solid.vert): a quad in its own plane over the trim's box and a hundredth of the face past it (as the
// curved faces' enclosures reach past theirs), anticlockwise seen from the face's outside, so a pass can leave out the side it does not
// draw by culling. Two triangles, as enclose() gives them.
function encloseFlat(face: Face, s: plane3d, trimmed: float2.extent, su: number, sv: number, index: number, out: number[]) {
	const	margin	= 1e-2 * s.slice(trimmed).bounds().size().len();
	const	r		= trimmed.grow(float2(su > 0 ? margin / su : 0, sv > 0 ? margin / sv : 0));
	const	corners	= [float2(r.min.x, r.min.y), float2(r.max.x, r.min.y), float2(r.max.x, r.max.y), float2(r.min.x, r.max.y)].map(q => s.evaluate(q));
	// (anticlockwise round du × dv, the outside unless the face is flipped)
	const	order	= face.flip ? [0, 3, 2, 0, 2, 1] : [0, 1, 2, 0, 2, 3];
	for (const k of order)
		out.push(corners[k].x, corners[k].y, corners[k].z, index);
}

// A face packed in its unit shape's own parameters, which the page evaluates it in (see surface.glsl): its (u, v) over the unit
// square spans the rectangle `domain` of them. A plane's are its (u, v) themselves, and its domain the box round its trim
function packFace(face: Face, index: number, trims: number[], enclosures: number[], solidSize: number, look?: Look): SolidFace {
	const s = face.surface;
	if (!(s instanceof plane3d || s instanceof affine3d))
		throw new Error(`a surface of a kind the viewer does not draw (${s?.constructor?.name})`);
	const flat	= s instanceof plane3d, rect = solid.trimDomain(face), d = flat ? rect : s.span;
	const box	= s.slice(rect).bounds(), k = flat ? float2(1, 1) : d.size(), toShape = flat ? float2x3.identity() : float2x3.toBox(d);
	const r0	= toShape.mulPos(rect.min), r1 = toShape.mulPos(rect.max), {x, y, z, w} = s.frame;
	const {curvature: [uu, uv, vv], speed: [su, sv]} = measure(s, rect);
	const edges	= face.loops.flat().map(u => ({curve: u.curve.transform(toShape), across: u.edge.uses.find(o => o.face !== face)?.face.surface}));
	const first = enclosures.length / 4;
	if (s instanceof affine3d)
		enclose(face, s, rect, uu, uv, vv, su, sv, index, enclosures);
	else
		encloseFlat(face, s, rect, su, sv, index, enclosures);
	return {
		kind:		flat ? 0 : KINDS.indexOf(s.shape.kind),
		...(!flat && s.shape.minor !== undefined ? {minor: s.shape.minor} : {}),
		frame:		[x, y, z, w].flatMap(c => [c.x, c.y, c.z]),
		domain:		[d.min.x, d.min.y, d.max.x, d.max.y],
		rect:		[r0.x, r0.y, r1.x, r1.y],
		flip:		face.flip,
		...packTrim(face.trim.transform(toShape), edges, q => s.frame.mulPos(flat ? q.extend() : s.shape.evaluate(q)), trims, Math.max(1, Math.min(16, Math.ceil(16 * box.size().len() / solidSize)))),
		curvature:	[uu / (k.x * k.x), uv / (k.x * k.y), vv / (k.y * k.y)],
		speed:		[su / k.x, sv / k.y],
		box:		[box.min.x, box.min.y, box.min.z, box.max.x, box.max.y, box.max.z],
		...(enclosures.length / 4 > first ? {enclosure: [first, enclosures.length / 4 - first] as [number, number]} : {}),
		colour:		look?.colour,
		material:	look?.material,
	};
}

export function packSolid(name: string, faces: Face[], lookOf?: (face: Face) => Look | undefined): SolidData {
	const trims: number[] = [], enclosures: number[] = [], ext = new float3.extent();
	for (const f of faces)
		ext.combine(f.surface.slice(solid.trimDomain(f)).bounds());
	const packed = faces.map((f, i) => packFace(f, i, trims, enclosures, ext.size().len(), lookOf?.(f)));
	const size = ext.size().len(), hull = solid.solidHull(faces, Math.min(HULL_TOLERANCE, size / 100), HULL_MOST);
	return {
		name, faces: packed, trims: new Float32Array(trims), enclosures: new Float32Array(enclosures),
		hull: {
			balls:	new Float32Array(hull.balls.flatMap(({p, r}) => [p.x, p.y, p.z, r])),
			planes:	new Float32Array(hull.planes.flatMap(({n, d}) => [n.x, n.y, n.z, d])),
		},
	};
}

//-----------------------------------------------------------------------------
// .scad
//-----------------------------------------------------------------------------

// how a face is drawn, where the file says: color()'s colour, and the material properties given with it or set by their $ variables
type Look = Pick<SolidFace, 'colour' | 'material'> & {ambient?: CsgNode['ambient']};

// The look within a node: a $ variable's material where the node sets it anew (every node inside has it too, and must not put it
// back over a color()'s argument), and over that the arguments of a color()
function lookAt(n: CsgNode, look: Look | undefined, given: SolidFace['material'] = {}): Look | undefined {
	const material = {...look?.material};
	for (const k of ['specular', 'roughness', 'metallic', 'ior'] as const) {
		const set = n.ambient?.[k], v = given[k] ?? (set !== look?.ambient?.[k] ? set : undefined);
		if (v !== undefined)
			material[k] = v;
	}
	return Object.keys(material).length ? {...look, material, ambient: n.ambient} : look;
}

// whether a face of a solid lies on another's, as where two that touch do (a boolean parts it where the other's edges are, so all of it
// does if a point inside it does)
function liesOn(face: Face, other: Solid) {
	const rect = solid.trimDomain(face), size = rect.size(), near = 1e-6 * face.surface.slice(rect).bounds().size().len();
	const inside = (f: Face, q: float2) => f.trim.windingNumber(q) > 0;
	for (const n of [1, 5, 25])
		for (let j = 0; j < n; j++)
			for (let i = 0; i < n; i++) {
				const q = float2(rect.min.x + size.x * (i + 0.5) / n, rect.min.y + size.y * (j + 0.5) / n);
				if (inside(face, q)) {
					const p = face.surface.evaluate(q);
					return other.some(f => {
						if (!f.surface.slice(solid.trimDomain(f)).bounds().grow(float3(near, near, near)).contains(p))
							return false;
						const at = f.surface.closestParam(p);
						return f.surface.evaluate(at).sub(p).len() <= near && inside(f, at);
					});
				}
			}
	return false;
}

// What a node draws, a body for each material that is kept apart from the rest: the opaque things, all in one, and what is made of each
// clear one, which light goes through and so meets what is inside. They do not overlap (see combine), the ones that displace others first
interface Body {
	solid:		Solid;
	clear?:		string;		// what tells a clear material from another: its colour and its index of refraction (none: it is opaque)
}

// (as the page has it: isGlass)
const clearOf = (look?: Look) => (look?.colour?.[3] ?? 1) < 0.999 ? JSON.stringify([look!.colour, look!.material?.ior]) : undefined;

const TWO_D = new Set(['square', 'circle', 'polygon', 'text', 'offset']);

// The solids a .scad file draws, one for each thing at its top level (or just the one marked !), with the look of each face
// and what could not be made a solid said. 2D shapes are regions bounded by lines and exact arcs (planar's segments), combined and
// offset in the plane, and linear_extrude() sweeps one into a prism. A boolean of solids is worked out only where the boxes of what
// it combines meet: elsewhere the faces are simply put together. minkowski() and hull() are made of convex polyhedra, grown by a
// ball (or a flat disc) where one is given.
// Each top-level object has its share of progress, which its booleans report within. text() finds its font through `files`, among
// the fonts localFonts() has found.
export async function scadSolids(nodes: CsgNode[], warn: (message: string) => void, progress?: Progress, files?: SyncFiles) {
	let each: Progress | undefined = progress;
	// the fonts are read as the file's other files were, in a run of their own (which loads what it missed and runs again), so that
	// they are there when the letters are made (what they warn of is said then)
	const fonts = (ns: CsgNode[]): void => ns.forEach(n => {
		if (n.shape?.k === 'text')
			findFont(n.shape.family, n.shape.style, files, () => {});
		fonts(n.children ?? []);
	});
	await files?.with(() => fonts(nodes));

	const looks		= new Map<unknown, Look>();		// by surface, which a boolean keeps for the pieces of a face
	const dressed	= (s: Solid, look?: Look) => {
		if (look)
			s.forEach(f => looks.set(f.surface, look));
		return s;
	};
	const placed	= (s: Solid, m: float3x4) => {
		const out = solid.transform(s, m);
		out.forEach((f, i) => looks.has(s[i].surface) && looks.set(f.surface, looks.get(s[i].surface)!));
		return out;
	};
	const unit		= float3x4.identity();

	// 2D shapes are regions: curves of lines and arcs that hold what they bound on their left
	const none		= new Curve([]);
	// how many sides a round shape is drawn with: the polygon its $fn makes, up to as many as the SDF viewer draws so, else round (0)
	const faceted	= (sides: number) => sides <= MAX_FACETED_SIDES ? sides : 0;
	const ngon		= (r: number, sides: number) => Array.from({length: sides}, (_, i) => float2.cossin(2 * Math.PI * i / sides).scale(r));
	const moved		= (region: Curve, m: float3x4) => region.transform(float2x3(m.x.xy, m.y.xy, m.w.xy));
	const regionCombine = async (name: string, parts: Curve[]): Promise<Curve> =>
		parts.length <= 1 && name !== 'intersection' ? parts[0] ?? none
		: Curve.booleanAsync(parts, name === 'difference' ? ([a, ...rest]) => a && !rest.some(b => b) : name === 'intersection' ? inside => inside.every(b => b) : inside => inside.some(b => b), {progress: each});

	// the shapes under a node's transforms, groups (module calls and for loops among them), unions and colours, each with the
	// transforms that lead to it: what a hull is of, since the hull of a union is the hull of its parts
	type Leaf = {m: float3x4, c: CsgNode};
	const leavesOf = (n: CsgNode, m = unit): Leaf[] => {
		if (n.mark === '%')
			return [];
		const shape = n.shape, m2 = shape?.k === 'transform' ? m.mulAffine(shape.m) : m;
		return shape?.k === 'transform' || n.name === 'group' || n.name === 'union' || n.name === 'render' || n.name === 'color'
			? (n.children ?? []).flatMap(c => leavesOf(c, m2))
			: [{m, c: n}];
	};
	// a node that is one shape under its transforms, as that shape
	const leafOf = (n: CsgNode): Leaf | undefined => {
		const leaves = leavesOf(n);
		return leaves.length === 1 ? leaves[0] : undefined;
	};
	// a ball (or a disc flat in z, as scale([1, 1, 0]) makes one) under its transforms, and where it is
	const ballOf = (leaf: Leaf | undefined): {at: float3, r: number, flat: boolean} | undefined => {
		if (!leaf)
			return;
		const {m, c} = leaf;
		if (c.shape?.k !== 'sphere')
			return;
		const r = c.shape.r, sx = m.x.len(), same = (u: float3, v: float3) => Math.abs(u.len() - sx) <= 1e-12 * sx && Math.abs(u.dot(v)) <= 1e-12 * sx * sx;
		if (same(m.y, m.x) && same(m.z, m.x) && same(m.x, m.y))
			return {at: m.w, r: r * sx, flat: false};
		if (same(m.y, m.x) && !m.x.z && !m.y.z && !m.z.len())
			return {at: m.w, r: r * sx, flat: true};
	};
	// a round circle under transforms that keep it one, as a disc in the plane
	const discOf = ({m, c}: Leaf): Disc | undefined => {
		const x = m.x.xy, y = m.y.xy, sx = x.len();
		if (c.shape?.k === 'circle' && !faceted(c.shape.sides) && Math.abs(y.len() - sx) <= 1e-12 * sx && Math.abs(x.dot(y)) <= 1e-12 * sx * sx)
			return {centre: m.w.xy, radius: c.shape.r * sx};
	};

	// what a 2D node holds, placed by m within its plane
	const region = async (n: CsgNode, m: float3x4): Promise<Curve> => {
		if (n.mark === '%')
			return none;
		await each?.();
		const children = async (m2 = m) => {
			const out: Curve[] = [];
			for (const child of n.children ?? []) {
				const r = await region(child, m2);
				if (!r.empty)
					out.push(r);
			}
			return out;
		};
		const shape = n.shape;
		switch (shape?.k) {
			case 'transform':
				return regionCombine('union', await children(m.mulAffine(shape.m)));
			case 'color':
				return regionCombine('union', await children());
			case 'offset':
				return moved(await (await regionCombine('union', await children(unit))).offsetAsync(shape.d, shape.round ? 'round' : shape.chamfer ? 'chamfer' : 'mitre', {progress: each}), m);
			case 'square': {
				const s = shape.size, o = shape.center ? s.scale(-0.5) : float2.zero();
				return s.x > 0 && s.y > 0 ? moved(Curve.polygons([float2.extent.fromSize(o, s).corners()]), m) : none;
			}
			case 'circle': {
				const sides = faceted(shape.sides);
				return !(shape.r > 0) ? none : moved(sides ? Curve.polygons([ngon(shape.r, sides)]) : Curve.circle(float2.zero(), shape.r), m);
			}
			case 'polygon':
				return moved(Curve.polygons(shape.loops), m);
			case 'text': {
				// each letter its own outline, filled by the non-zero rule (its counters are holes whichever way its font runs them), and
				// the letters unioned. As polygons within 1/2000 of the size, as OpenSCAD draws text: an extruded side is a flat face
				if (!files) {
					warn('text(): letters are drawn only where their font can be read, so it is left out');
					return none;
				}
				const font		= findFont(shape.family, shape.style, files, warn);
				const letters	= font ? layoutText({font, text: shape.text, size: shape.size, halign: shape.halign, valign: shape.valign, spacing: shape.spacing}, files, warn) : [];
				const outline	= (letter: typeof letters[number]) => Curve.polygons(curveFlatten(letter, shape.size / 2000).map(loop => loop.at(-1)!.sub(loop[0]).lensq() === 0 ? loop.slice(0, -1) : loop));
				return letters.length ? moved(await Curve.booleanAsync(letters.map(outline), inside => inside.some(b => b), {progress: each}), m) : none;
			}
		}
		switch (n.name) {
			case 'group': case 'union': case 'render': case 'difference': case 'intersection':
				return regionCombine(n.name, await children());
			case 'polygon':
				return none;		// (unreadable: evaluate said why)
			case 'hull': {
				// round circles, and other regions as their corners (discs of radius 0)
				const discs: Disc[] = [];
				for (const leaf of (n.children ?? []).flatMap(c => leavesOf(c))) {
					const disc = discOf(leaf), corners = disc ? [] : (await region(leaf.c, leaf.m)).corners();
					if (!corners) {
						warn(`hull(): only of polygons and round circles is made a 2D region yet (${leaf.c.part?.name ?? leaf.c.name} has other curves), so it is left out`);
						return none;
					}
					discs.push(...disc ? [disc] : corners.map(centre => ({centre, radius: 0})));
				}
				const hull = discHull(discs);
				return hull ? moved(hull.outline, m) : none;
			}
		}
		warn(`${n.name}(): not made a 2D region yet, so it is left out`);
		return none;
	};

	const one	= (s: Solid, look?: Look): Body[] => s.length ? [{solid: s, clear: clearOf(look)}] : [];
	// what the 2D shapes an extrusion is of hold together
	const regionOf = async (n: CsgNode) => {
		const parts: Curve[] = [];
		for (const child of n.children ?? []) {
			const r = await region(child, unit);
			if (!r.empty)
				parts.push(r);
		}
		return regionCombine('union', parts);
	};
	const ball = (r: number, m: float3x4, look?: Look) => dressed(placed(solid.sphere(), m.mulAffine(float3.scale(r))), look);

	// an upright linear_extrude() (no twist or scale, under transforms that keep it upright) as its outline in the plane, its height
	// and where its floor is
	const extrudeOf = async (leaf: Leaf | undefined): Promise<{region: Curve, h: number, z0: number} | undefined> => {
		const shape = leaf?.c.shape;
		if (shape?.k !== 'linear_extrude' || shape.twist || shape.scale.x !== 1 || shape.scale.y !== 1)
			return;
		const {m, c} = leaf!;
		if (m.x.z || m.y.z || m.z.x || m.z.y || !(m.z.z > 0))
			return;
		const h = shape.height * m.z.z;
		return {region: moved(await regionOf(c), m), h, z0: m.w.z - (shape.center ? h / 2 : 0)};
	};

	// minkowski() of convex polyhedra and balls or flat discs, of an upright linear_extrude() of a convex outline and balls, and hull()
	// of polyhedra: anything else is said and left out
	const minkowski = async (n: CsgNode, m: float3x4, look?: Look): Promise<Solid> => {
		let points: float3[] | undefined, at = float3.zero(), r = 0, flat = 0;
		let extruded: {region: Curve, h: number, z0: number} | undefined;
		for (const child of n.children ?? []) {
			const leaf = leafOf(child), ball = ballOf(leaf);
			if (ball) {
				at = at.add(ball.at);
				if (ball.flat)
					flat += ball.r;
				else
					r += ball.r;
				continue;
			}
			const prism = await extrudeOf(leaf);
			if (prism || extruded) {
				if (extruded || points) {
					warn('minkowski(): a linear_extrude is made a solid only with balls yet, so it is left out');
					return [];
				}
				extruded = prism;
				continue;
			}
			const s = await whole(await build(child, unit)), ps = s.length ? solid.polyhedronCorners(s) : [];
			if (!ps || (s.length && !solid.isConvex(s, ps))) {
				warn(`minkowski(): only of convex polyhedra and a ball or a flat disc is made a solid yet (${child.part?.name ?? child.name} is ${ps ? 'not convex' : 'curved'}), so it is left out`);
				return [];
			}
			if (ps.length)
				points = !points ? ps : solid.convexHull(points.flatMap(p => ps.map(q => p.add(q))))?.points ?? [];
		}
		if (extruded) {
			const s = flat > 0 ? undefined : r > 0 ? solid.roundedPrism(extruded.region, extruded.h, r) : solid.prism(extruded.region, extruded.h);
			if (!s) {
				warn(`minkowski(): a linear_extrude is made a solid with a ball only where its outline is one convex shape of lines and circular arcs${flat > 0 ? ', and with no flat disc' : ''} yet, so it is left out`);
				return [];
			}
			return dressed(placed(s, m.mulAffine(float3.translate(at.add(float3(0, 0, extruded.z0))))), look);
		}
		if (flat > 0 && (r > 0 || !points)) {
			warn('minkowski(): a flat disc is made a solid only with polyhedra alone yet, so it is left out');
			return [];
		}
		if (!points)
			return r > 0 ? ball(r, m.mulAffine(float3.translate(at)), look) : [];
		const placedAt = (s: Solid | undefined) => s ? dressed(placed(s, m.mulAffine(float3.translate(at))), look) : [];
		if (!flat)
			return placedAt(solid.roundedHull(points, r));
		// a flat disc grows an upright prism's outline, as offset(r) does
		const hull = solid.convexHull(points);
		if (!hull || hull.faces.some(f => {
			const ps = f.map(i => hull.points[i]), z = normalise(ps[1].sub(ps[0]).cross(ps[2].sub(ps[0]))).z;
			return Math.abs(z) > 1e-12 && Math.abs(Math.abs(z) - 1) > 1e-12;
		})) {
			warn('minkowski(): a flat disc is made a solid only with an upright prism yet, so it is left out');
			return [];
		}
		const zs = hull.points.map(p => p.z), z0 = Math.min(...zs), z1 = Math.max(...zs);
		const top = hull.faces.find(f => f.every(i => hull.points[i].z === z1))!;
		return dressed(placed(solid.prism(await Curve.polygons([top.map(i => hull.points[i].xy)]).offsetAsync(flat, 'round', {progress: each}), z1 - z0), m.mulAffine(float3.translate(at.add(float3(0, 0, z0))))), look);
	};

	const apply = async (name: string, a: Solid, b: Solid): Promise<Solid> => {
		const op = name === 'difference' ? OP.DIFFERENCE : name === 'intersection' ? OP.INTERSECT : OP.UNION;
		try {
			return await solid.solidBoolean(a, b, op, {progress: each});
		} catch (error: any) {
			if (isAbort(error))
				throw error;
			warn(`${name}(): the package's solidBoolean failed (${error?.message ?? error}), so ${op === OP.UNION ? 'its parts are drawn overlapping' : op === OP.DIFFERENCE ? 'a part it takes away is not taken away' : 'a part it intersects with is left out'}`);
			return op === OP.UNION ? [...a, ...b] : a;
		}
	};
	const joinAll = async (solids: Solid[]): Promise<Solid> => {
		let out = solids[0] ?? [];
		for (const s of solids.slice(1))
			out = await apply('union', out, s);
		return out;
	};
	// bodies as the one solid they fill
	const whole = (bodies: Body[]) => joinAll(bodies.map(b => b.solid));

	// A union keeps its materials apart, as the field does (see opMedia in sdflib.glsl): what is opaque displaces what is clear, and of two
	// clear materials the one written first displaces the other. A difference or an intersection is of its first part's materials.
	const combine = async (name: string, parts: Body[][]): Promise<Body[]> => {
		if (parts.length < 2)
			return parts[0] ?? [];
		if (name === 'difference' || name === 'intersection') {
			// as OpenSCAD has it, the first less the union of the rest: one boolean, where the rest seldom meet each other
			const rest = name === 'difference' ? [await joinAll(parts.slice(1).flat().map(b => b.solid))] : [];
			if (name === 'intersection')
				for (const part of parts.slice(1))
					rest.push(await whole(part));
			const out: Body[] = [];
			for (const body of parts[0]) {
				let s = body.solid;
				for (const r of rest)
					s = await apply(name, s, r);
				if (s.length)
					out.push({...body, solid: s});
			}
			return out;
		}
		// each material's bodies, with which parts they are from: those of one part do not overlap already
		const kinds = new Map<string | undefined, {solids: Solid[], from: Set<number>}>([[undefined, {solids: [], from: new Set()}]]);
		parts.forEach((part, i) => part.forEach(({solid: s, clear}) => {
			const kind = kinds.get(clear) ?? kinds.set(clear, {solids: [], from: new Set()}).get(clear)!;
			kind.solids.push(s);
			kind.from.add(i);
		}));
		const out: (Body & {from: Set<number>})[] = [];
		for (const [clear, {solids, from}] of kinds) {
			let s = await joinAll(solids);
			for (const over of out)
				if (s.length && new Set([...from, ...over.from]).size > 1)
					s = await apply('difference', s, over.solid);
			if (s.length)
				out.push({solid: s, clear, from});
		}
		return out.map(({solid, clear}) => ({solid, clear}));
	};

	// what a node draws, placed by m
	async function build(n: CsgNode, m: float3x4, look?: Look): Promise<Body[]> {
		if (n.mark === '%')
			return [];
		await each?.();
		look = lookAt(n, look);
		const children = async (m2 = m, inner = look) => {
			const out: Body[][] = [];
			for (const child of n.children ?? []) {
				const s = await build(child, m2, inner);
				if (s.length)
					out.push(s);
			}
			return out;
		};
		const shape = n.shape;
		if (shape?.k === 'transform')
			return combine('union', await children(m.mulAffine(shape.m)));
		if (TWO_D.has(n.name)) {
			warn(`${n.name}(): a 2D shape is drawn as a solid only inside linear_extrude(), so it is left out`);
			return [];
		}
		switch (shape?.k) {
			case 'color':
				return combine('union', await children(m, lookAt(n, shape.rgba ? {...look, colour: shape.rgba} : look, shape)));
			case 'linear_extrude': {
				const {height: h, twist, scale} = shape;
				if (twist || scale.x !== 1 || scale.y !== 1) {
					warn('linear_extrude() with a twist or a scale is not drawn as a solid yet, so it is left out');
					return [];
				}
				const r = await regionOf(n);
				return h > 0 ? one(dressed(placed(solid.prism(r, h), m.mulAffine(float3.translate(float3(0, 0, shape.center ? -h / 2 : 0)))), look), look) : [];
			}
			case 'rotate_extrude': {
				// the outline's x out from the axis and its y up it, on one side of the axis or the other
				let r = await regionOf(n);
				const {min, max} = r.bounds(), near = 1e-6 * (max.x - min.x);
				if (!r.empty && min.x < -near) {
					if (max.x > near) {
						warn('rotate_extrude(): of a shape on both sides of its axis, which OpenSCAD does not allow, so it is left out');
						return [];
					}
					r = r.transform(float2x3(float2(-1, 0), float2(0, 1), float2(0, 0)));
				}
				return one(dressed(placed(solid.revolve(r, shape.angle * Math.PI / 180), m), look), look);
			}
			case 'cube': {
				const s = shape.size;
				if (!(s.x > 0 && s.y > 0 && s.z > 0))
					return [];
				return one(dressed(placed(solid.cube(), m.mulAffine(float3.translate(shape.center ? s.scale(-0.5) : float3.zero())).mulAffine(float3.scale(s))), look), look);
			}
			case 'sphere':
				return shape.r > 0 ? one(ball(shape.r, m, look), look) : [];
			case 'cylinder': {
				const {h, r1, r2} = shape, z0 = shape.center ? -h / 2 : 0, sides = faceted(shape.sides);
				if (!(h > 0) || !(r1 >= 0 && r2 >= 0 && r1 + r2 > 0))
					return [];
				if (!sides)
					return one(dressed(placed(solid.cylinder(h, r1, r2), m.mulAffine(float3.translate(float3(0, 0, z0)))), look), look);
				// as OpenSCAD builds it with $fn sides: rings at the bottom and top, joined (a ring of no radius is a point)
				const ring = (r: number, z: number) => ngon(r, sides).map(p => p.extend(z));
				const points = [...ring(r1, z0), ...ring(r2, z0 + h)];
				const faces = [
					Array.from({length: sides}, (_, i) => sides - 1 - i),
					Array.from({length: sides}, (_, i) => sides + i),
					...Array.from({length: sides}, (_, i) => [i, (i + 1) % sides, sides + (i + 1) % sides, sides + i]),
				];
				return one(dressed(placed(solid.polyhedron(points, faces), m), look), look);
			}
			case 'polyhedron':
				return one(dressed(placed(solid.polyhedron(shape.points, shape.faces), m), look), look);
		}
		switch (n.name) {
			case 'group': case 'union': case 'render': case 'difference': case 'intersection':
				return combine(n.name, await children());
			case 'minkowski': case 'hull': {
				const leaves = n.name === 'hull' ? (n.children ?? []).flatMap(c => leavesOf(c)) : [];
				if ((n.name === 'hull' ? leaves : n.children ?? []).length === 1)
					return combine('union', await children());
				if (n.name === 'minkowski')
					return one(await minkowski(n, m, look), look);
				// balls, and polyhedra as their corners (balls of radius 0)
				const balls: solid.Ball[] = [];
				for (const leaf of leaves) {
					const ball = ballOf(leaf), corners = ball && !ball.flat ? [] : solid.polyhedronCorners(await whole(await build(leaf.c, leaf.m)));
					if (!corners) {
						warn(`hull(): only of polyhedra and balls is made a solid yet (${leaf.c.part?.name ?? leaf.c.name} is curved), so it is left out`);
						return [];
					}
					balls.push(...ball && !ball.flat ? [{p: ball.at, r: ball.r}] : corners.map(p => ({p, r: 0})));
				}
				const hull = solid.roundedHull(balls.map(b => b.p), balls.map(b => b.r));
				return hull ? one(dressed(placed(hull, m), look), look) : [];
			}
			case 'polyhedron':
				return [];		// (unreadable: evaluate said why)
		}
		warn(`${n.name}(): not made a solid yet, so it is left out`);
		return [];
	}

	// as OpenSCAD has it, one thing marked ! is all that is drawn
	const rooted = (ns: CsgNode[]): CsgNode | undefined => {
		for (const n of ns) {
			const found = n.mark === '!' ? n : rooted(n.children ?? []);
			if (found)
				return found;
		}
	};
	const root		= rooted(nodes);
	const named		= new Map<string, number>();
	const objects: {name: string, solid: Solid, drawn: Solid}[] = [];
	const tops		= root ? [root] : nodes;
	for (const [i, n] of tops.entries()) {
		each = part(progress, i / tops.length, (i + 1) / tops.length);
		await each(0);
		const bodies = await build(n, unit), faces = bodies.flatMap(b => b.solid);
		if (!faces.length)
			continue;
		// named by what it is, under its transforms and colour: the part it is (its $label, or the module it calls), or the shape or boolean
		let at = n;
		while (!at.part && at.children?.length === 1 && (at.shape?.k === 'transform' || at.name === 'color' || at.name === 'group' || at.name === 'linear_extrude'))
			at = at.children[0];
		const base = at.part?.name ?? at.name, count = (named.get(base) ?? 0) + 1;
		named.set(base, count);
		// (where two bodies touch, the one that displaced the other has the face that is drawn)
		objects.push({name: count > 1 ? `${base} ${count}` : base, solid: faces, drawn: bodies.flatMap((b, i) => b.clear && i ? b.solid.filter(f => !bodies.slice(0, i).some(o => liesOn(f, o.solid))) : b.solid)});
	}
	return {objects, lookOf: (f: Face) => looks.get(f.surface)};
}

// the solids of a .scad file's text (as an editor has it, saved or not), packed for the page and as they are (for slicing), what it reads
// found through `reader` (the extension's: beside the file, then the library path), and every file it read or looked for and did not find
export async function scadFileSolids(text: string, file: string, reader: SyncFiles, progress?: Progress) {
	const {files, read, missing} = tracking(reader, file);
	await localFonts();
	const {nodes, warnings, camera} = await files.with(() => evaluateCsgTree(text, file, files));
	const more = new Set<string>();
	const {objects, lookOf} = await scadSolids(nodes, message => more.add(message), progress, files);
	return {solids: objects.map(o => packSolid(o.name, o.drawn, lookOf)), parts: objects.map(o => o.solid), warnings: [...warnings, ...more], camera, files: [...read, ...missing]};
}
