//-----------------------------------------------------------------------------
// tracing regions as vector shapes
//-----------------------------------------------------------------------------

// Corners (x, y in pairs) with their pixel steps taken out: each corner is cut back along both its sides, by up to `cut` pixels (half
// a short side, so that a staircase is a slope); the ends of a run that is not closed stay where they are
function softened(corners: number[], closed: boolean, cut = 2.5): Float32Array {
	const n = corners.length / 2, sides = closed ? n : n - 1, out: number[] = closed ? [] : [corners[0], corners[1]];
	for (let i = 0; i < sides; i++) {
		const j = (i + 1) % n, x0 = corners[i * 2], y0 = corners[i * 2 + 1], x1 = corners[j * 2], y1 = corners[j * 2 + 1];
		const L = Math.abs(x1 - x0) + Math.abs(y1 - y0), ux = Math.sign(x1 - x0), uy = Math.sign(y1 - y0);
		const a = closed || i > 0 ? Math.min(L / 2, cut) : 0, b = closed || i < sides - 1 ? Math.min(L / 2, cut) : 0;
		if (a > 0)
			out.push(x0 + ux * a, y0 + uy * a);
		if (L > a + b)
			out.push(x1 - ux * b, y1 - uy * b);
	}
	return Float32Array.from(out);
}

/** The edges between the regions of a labelled picture (-1 for none), each traced once, so that neighbours made of them meet exactly */
export interface TracedEdges {
	runs:		Float32Array[];		// points (x, y in pairs, the pixels' steps taken out) from one place where three or more regions meet to the next,
	closed:		boolean[];			// or round a region within another, which go back to where they began
	regions:	{run: number, reversed: boolean}[][][];		// of each region, its outlines (its holes among them), each the runs round it in turn
}

/** The edges between the regions of a labelled picture. An outline goes clockwise (on the screen) round a region's outer edge, and the other
 *  way round a hole; pixels which meet only at a corner are not joined. */
export function traceEdges(labels: Int32Array, W: number, H: number): TracedEdges {
	const V = W + 1, at = (x: number, y: number) => x < 0 || y < 0 || x >= W || y >= H ? -1 : labels[y * W + x];
	let count = 0;
	for (let i = 0; i < labels.length; i++)
		if (labels[i] >= count)
			count = labels[i] + 1;

	// an edge goes from a corner of the pixels (v) one way (d: right, down, left, up), with its region on its right and another on its left
	const DX = [1, 0, -1, 0], DY = [0, 1, 0, -1];
	const right = (v: number, d: number) => { const x = v % V, y = (v - x) / V; return at(x - (d === 1 || d === 2 ? 1 : 0), y - (d >= 2 ? 1 : 0)); };
	const left = (v: number, d: number) => { const x = v % V, y = (v - x) / V; return at(x - (d >= 2 ? 1 : 0), y - (d === 0 || d === 3 ? 1 : 0)); };
	const edge = (v: number, d: number) => { const r = right(v, d); return r >= 0 && r !== left(v, d) ? r : -1; };
	const ahead = (v: number, d: number) => v + DX[d] + DY[d] * V;
	// where runs end: a corner with three or more regions round it, or two that meet only at the corner, or a corner of the picture (kept square)
	const junction = (v: number) => {
		const x = v % V, y = (v - x) / V, a = at(x - 1, y - 1), b = at(x, y - 1), c = at(x - 1, y), d = at(x, y);
		const n = 1 + +(b !== a) + +(c !== a && c !== b) + +(d !== a && d !== b && d !== c);
		return n > 2 || (n === 2 && a === d && b === c) || ((x === 0 || x === W) && (y === 0 || y === H));
	};

	const runs: Float32Array[] = [], closed: boolean[] = [], regions: TracedEdges['regions'] = Array.from({length: count}, () => []);
	const owner = new Int32Array(V * (H + 1) * 4), walked = new Uint8Array(owner.length);		// (of each edge, its run + 1, negative if reversed)

	// a run made of edges (v, d in pairs), which its other side shares, reversed
	const made = (edges: number[], ring: boolean) => {
		const id = runs.length, corners: number[] = [];
		for (let k = 0; k < edges.length; k += 2) {
			const v = edges[k], d = edges[k + 1];
			if (k === 0 ? !ring || d !== edges[edges.length - 1] : d !== edges[k - 1])
				corners.push(v % V, Math.trunc(v / V));
			owner[v * 4 + d] = id + 1;
			owner[ahead(v, d) * 4 + ((d + 2) & 3)] = -(id + 1);
		}
		if (!ring) {
			const v = ahead(edges[edges.length - 2], edges[edges.length - 1]);
			corners.push(v % V, Math.trunc(v / V));
		}
		runs.push(softened(corners, ring));
		closed.push(ring);
		return id;
	};

	for (let v0 = 0; v0 < V * (H + 1); v0++) {
		for (let d0 = 0; d0 < 4; d0++) {
			const l = edge(v0, d0);
			if (l < 0 || walked[v0 * 4 + d0])
				continue;
			// the outline round: at each corner on to the edge of the same region that turns most to the right
			const edges: number[] = [];
			let v = v0, d = d0;
			do {
				walked[v * 4 + d] = 1;
				edges.push(v, d);
				v = ahead(v, d);
				d = [(d + 1) & 3, d, (d + 3) & 3].find(n => edge(v, n) === l)!;
			} while (v !== v0 || d !== d0);

			// cut into runs where it passes a junction, begun at one
			const n = edges.length / 2;
			let first = -1;
			for (let k = 0; k < n && first < 0; k++)
				if (junction(edges[k * 2]))
					first = k;
			const outline: {run: number, reversed: boolean}[] = [];
			const piece = (part: number[], ring: boolean) => {
				const o = owner[part[0] * 4 + part[1]];
				outline.push(o ? {run: Math.abs(o) - 1, reversed: o < 0} : {run: made(part, ring), reversed: false});
			};
			if (first < 0) {
				piece(edges, true);
			} else {
				let part: number[] = [];
				for (let k = 0; k < n; k++) {
					const i = ((first + k) % n) * 2;
					if (part.length && junction(edges[i])) {
						piece(part, false);
						part = [];
					}
					part.push(edges[i], edges[i + 1]);
				}
				piece(part, false);
			}
			regions[l].push(outline);
		}
	}
	return {runs, closed, regions};
}
