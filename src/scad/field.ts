// The field back end: a .scad file as a field (sdf.ts), built from the tree evaluate.ts interprets it into (evaluate(), with the
// builders at the end), and what the scad viewer makes of it -- the modules there are to run, the raymarcher generated for the
// field, its labels, and the objects of a mesh exported from it. solids.ts is the same for View Solids. What the
// viewer's page is sent of that is for the caller to say. No `vscode` here (the extension's ScadViewer and a web page's host both call it);
// `files` is what `use`, `include`, surface() and import() read through, and runs `run` (which reads through it) until it has what it asked for.
import { parse, type UserModule, type SourceFile } from './parser';
import { interpretFile, the, extension, joinCurves, dxfRender, MAX_FACETED_SIDES, type Ctx, type Warner, type CsgNode, type Curve, type Camera, type Value, type Part } from './evaluate';
import * as SDF from './sdf';
import { empty, curvePath2,
	bounds2,	verticesOf2, weightedPoints2, weightedHull2, is2d,
	hullVertices3,	hullBody, verticesOf3, polytopeOfIntersection, sameRadiusSpheres, hullOfCylinders, weightedPoints3, weightedHull3,
	isConformal, projection, heightmap, type Wrap, type Sdf, type Support,
	sameMaterial, DEFAULT_MATERIAL, inverseOrIdentity, type Material,
	trimesh, type HeightmapNode, Box3, withoutPart
} from './sdf';
import { compileField, compileColor, compileDisplacement, FnError, SlopeMap } from './fnsurface';
import { findFont, layoutText } from '../fonts';
import { float2, float3, float3x3, float3x4, float2x3, normalise } from '@isopodlabs/maths/vector';
import { parseSVG } from '@isopodlabs/binary_fonts';
import { transformCurve, bezier2Curve, curveVertex, convexHull } from '@isopodlabs/planar';
import * as bitmap from '@isopodlabs/binary_bitmaps';
import * as meshes from '@isopodlabs/binary_meshes';
import * as dwg from '@isopodlabs/dwg';
import type { TextPos } from '@isopodlabs/tison';
import type { SyncFiles } from '../filereader';
import { components, submesh, volume, type Mesh } from '@isopodlabs/binary_meshes';

// the field of a text, with the raymarcher generated for it
export interface Model {
	code:		string;							// the GLSL of map(), with the functions it uses
	data:		Float32Array;
	center:		float3;
	half:		float3;
	info:		string;
	warnings:	string[];
	labels:		Label[];
}

// a part of the model the viewer names over the picture (see SDF.labelledParts): where on it the label hangs, and the call that drew it
export interface Label {
	name:		string;
	anchor:		float3;
	loc?:		CallLoc;
}

// a call's place as the page gets it: plain data, since a position holds its whole file and line/col are computed on read
export interface CallLoc { filename: string, line: number, col: number }
const callLoc = (at?: TextPos): CallLoc | undefined => at && {filename: at.source.name!, line: at.line, col: at.col};

// more than this many parts side by side are not labelled: the names would cover the picture
const MOST_LABELS = 40;

export interface Rendered {
	run?:		string;							// the module asked to run, unless the text no longer has it
	names:		string[];						// the modules there are to run
	drawn:		boolean;						// whether the text draws anything of itself (a text that does not is waiting for a module to be run)
	warnings:	string[];						// what the evaluator had to say, which is all there is to show of a text that draws nothing
	camera:		Camera;							// the view the text asks for, where it does
	model?:		Model;							// not there when the text draws nothing, or has been changed since (`signal`)
	field?:		SDF.Sdf;						// the field with its parts, which the page does not need but asks about (see partsAt)
}

// what the surface at a point of a rendered field is part of, outermost first
export function partsAt(field: SDF.Sdf, p: {x: number, y: number, z: number}) {
	return SDF.partsAt(field, float3(p.x, p.y, p.z)).map(part => ({name: part.name, loc: callLoc(part.loc)}));
}

// `signal` is looked at once the field is generated, for a caller whose text may have changed meanwhile (aborted: no model)
export async function renderScad(source: string, name: string, files: SyncFiles, run?: string, signal?: AbortSignal): Promise<Rendered> {
	const file		= await files.with(() => parse(source, name, files));
	const modules	= [...file.scope.modules.values()];
	const callable	= (m: UserModule) => m.parameters.every(p => p.expr);
	const names		= [...modules.filter(callable), ...modules.filter(m => !callable(m))].map(m => m.name);

	if (run && !names.includes(run))
		run = undefined;

	const {sdf, warnings, box, camera} = await files.with(() => evaluate(file, name, files, {$preview: true, $entry: run}));

	const drawn = !!box;

	if (!box || !Number.isFinite(box.min.x) || !Number.isFinite(box.min.y) || !Number.isFinite(box.min.z))
		return {run, names, drawn, warnings, camera};

	const center	= box.max.add(box.min).scale(0.5);
	const size		= box.max.sub(box.min);
	
	let stripped = false;
	let sdf2 = sdf.walk((sdf, process) => {
		switch (sdf.k) {
			case 'circle2': case 'square2': case 'polygon2': case 'curvepath2': case 'stadium2':
				stripped = true;
				return SDF.empty;
			case 'offset': case 'extrude': case 'revolve':
				return sdf;			// these are what a 2-D shape is for
			default:
				return process(sdf);
		}
	});

	if (stripped) {
		warnings.push('a 2-D shape (circle, square or polygon) outside linear_extrude/rotate_extrude, which the viewer draws as a flat sheet and an export leaves out');

		const thickness = Math.max(size.x, size.y, size.z) * 1e-3;
		const sheet = (body: SDF.Sdf): SDF.Sdf => ({k: 'extrude', h: thickness, center: true, body});

		const flat = sdf.walk((s, process) => {
			switch (s.k) {
				case 'circle2': case 'square2': case 'polygon2': case 'curvepath2': case 'stadium2': case 'offset':
					return sheet(s);
				case 'union':
					// one sheet for a union of shapes, as one extrude takes them, so a big union is still one the batch can hold
					return s.children.every(SDF.is2d) ? sheet(s) : process(s);
				case 'intersection':
					return s.children.every(SDF.is2d) ? sheet(s) : SDF.empty;
				case 'difference':
					return SDF.is2d(s.base) ? sheet(s) : SDF.empty;
				case 'domain':
					return SDF.is2d(s.body) ? sheet(s) : SDF.empty;
				case 'material':
					return process(s);
				default:
					return SDF.empty;
			}
		});
		
		sdf2 = SDF.union([sdf2, flat]);
	}

	const palette	= SDF.materials(sdf2);

	const {helpers, body, data} = SDF.emitGlsl(sdf2);
	// map() returns the distance and the material together, so both come out of the one evaluation
	const code		= [...helpers, 'vec2 map(vec3 p) {', ...body, '\treturn d;', '}'].join('\n');
	const count		= SDF.countPrimitives(sdf2);
	const model		= signal?.aborted ? undefined : {
		code, data, center,
		half:		size.scale(0.5).add(float3(1e-3, 1e-3, 1e-3)),
		info:		`${count} primitives, ${size._values.map(v => v.toFixed(1)).join(' x ')} mm, ${helpers.length} generated functions${palette.length > 1 ? `, ${palette.length - 1} material${palette.length === 2 ? '' : 's'}` : ''}`,
		warnings,
		labels:		labelsOf(sdf2),
	};

	return {run, names, drawn, warnings, camera, model, field: sdf2};
}

// The labels of a field's parts, each where it can be seen from above; one with nowhere to hang from (all cut away) is left out
function labelsOf(field: SDF.Sdf): Label[] {
	const {parts} = SDF.labelledParts(field);
	if (parts.length > MOST_LABELS)
		return [];
	return parts.flatMap(part => {
		const anchor = SDF.labelAnchor(field, part);
		return anchor ? [{name: part.part.name, anchor, loc: callLoc(part.part.loc)}] : [];
	});
}

// The separate solids of a mesh, each named for the outermost part of the field (see SDF.Part) that it is in and no other solid is (so a
// module drawn through one helper is named for itself, not the helper), or for its innermost part if it shares them all, or `name` when
// it is in none. A piece of the surface that is inside out is round a hollow, and goes with the smallest solid round it. They are the objects a
// 3MF is written with, which a slicer places, and colours, one by one.
export function solidsOf(mesh: Mesh, field: SDF.Sdf, name: string): {name: string, mesh: Mesh}[] {
	const pieces = components(mesh);
	const boxOf = (faces: number[]) => {
		const points = faces.flatMap(f => mesh.faces[f].map(v => mesh.points[v]));
		return {min: points.reduce((a, p) => a.min(p)), max: points.reduce((a, p) => a.max(p))};
	};
	const all = pieces.map(faces => ({faces, box: boxOf(faces), volume: pieces.length > 1 ? volume(submesh(mesh, faces)) : 0}));
	const solids = all.filter(p => p.volume >= 0);
	for (const hollow of all.filter(p => p.volume < 0)) {
		const round = solids.filter(s => s.box.min.x <= hollow.box.min.x && s.box.min.y <= hollow.box.min.y && s.box.min.z <= hollow.box.min.z
			&& s.box.max.x >= hollow.box.max.x && s.box.max.y >= hollow.box.max.y && s.box.max.z >= hollow.box.max.z)
			.sort((a, b) => a.volume - b.volume)[0];
		if (round)
			round.faces = round.faces.concat(hollow.faces);
		else
			solids.push(hollow);
	}

	// what a solid is in, asked at a few of its faces: the parts nine in ten of them are in, outermost first (parts that touch are one
	// solid, and in the part they are both in)
	const SAMPLES = 24;
	const within = solids.map(({faces}) => {
		const count = new Map<Part, {n: number, depth: number}>();
		const step = Math.max(1, Math.floor(faces.length / SAMPLES));
		let asked = 0;
		for (let i = 0; i < faces.length; i += step, asked++) {
			const f = mesh.faces[faces[i]];
			const centre = f.reduce((a, v) => a.add(mesh.points[v]), mesh.points[f[0]].scale(0)).scale(1 / f.length);
			SDF.partsAt(field, centre).forEach((part, depth) => {
				const c = count.get(part) ?? count.set(part, {n: 0, depth}).get(part)!;
				c.n++;
			});
		}
		return [...count].filter(([, c]) => c.n * 10 >= asked * 9).sort((a, b) => a[1].depth - b[1].depth).map(([part]) => part);
	});
	const solidsIn = new Map<Part, number>();
	for (const parts of within)
		for (const part of parts)
			solidsIn.set(part, (solidsIn.get(part) ?? 0) + 1);

	return solids.map(({faces}, i) => {
		const part = within[i].find(p => solidsIn.get(p) === 1) ?? within[i][within[i].length - 1];
		return {name: part?.name ?? name, mesh: solids.length > 1 ? submesh(mesh, faces) : mesh};
	});
}

//-----------------------------------------------------------------------------
// The field a tree draws (see evaluate.ts's interpreter): each built-in's node made the field algebra of sdf.ts, placed by the
// frame its transforms make
//-----------------------------------------------------------------------------

const linear	= (m: float3x4) => float3x3(m.x, m.y, m.z);

// the material a node is drawn in: the viewer's own, with what the $ variables ask for where it is written
const materialOf = (n: CsgNode): Material => ({...DEFAULT_MATERIAL, ...n.ambient});

// A frame the geometry is built in: the transform from the current space to the model's, and the factor a
// distance measured inside it has to be multiplied by to stay a lower bound outside.
interface Frame { m: float3x4, scale: number }

const identityFrame: Frame = {m: float3x4.identity(), scale: 1};


// A primitive is placed where its frame puts it: the transform from the space it is written in to the model's,
// and the factor that keeps its distance a lower bound once the transform has stretched it. This is the only
// place a transform reaches a leaf, so every construct that changes the frame ends up in the field.
function place(frame: Frame, body: Sdf): Sdf {
	const m = frame.m;
	if (m.eq(float3x4.identity()))
		return body;

	// A frame that only turns and scales evenly carries distances through unchanged apart from its scale, so the
	// shape can stay where it is written. One that stretches an axis does not: scaling the shape's distance by its
	// smallest factor is a bound, not the distance, and a Minkowski operand reads that distance's *gradient* to aim
	// its support function -- so a hexagon under scale(sqrt(2),1,1) rounds in the wrong direction. A polyhedron can
	// simply be moved into the parent frame instead, where it measures its own distance properly.
	if (isConformal(m))
		return {k: 'domain', m, scale: frame.scale, body};

	// Move a polyhedron's faces into the frame: a plane {n.q = d} becomes {p : (L^-t n).p = d + (L^-t n).t}, divided
	// through by |L^-t n| so it is a distance again, and the face polygons move as points. Cheaper than rebuilding
	// through hullBody below, and it keeps the face structure as given (a box's 6 quads stay 6 quads rather than
	// a fresh triangulation), so a body already in this form takes this path first.
	if (body.k === 'planes' && Math.abs(m.det()) >= 1e-12) {
		const inv = linear(m).inverse().transpose();

		// w = L^-t n, which is the columns of L^-1 against n (inv here is already transposed)
		const planes = body.planes.map(pl => {
			const w = inv.mul(pl.n);
			const scale = w.len();
			if (scale < 1e-12)
				return pl;
			return {n: w.scale(1 / scale), d: (pl.d + w.dot(m.w)) / scale};
		});
		return {
			k: 'planes',
			planes,
			points:	body.points.map(p => m.mulPos(p)),
			faces:	body.faces.map(face => face.map(p => m.mulPos(p))),
		};
	}

	// A mesh moves its corners too, wound the other way if the frame turns it inside out; it is no hull of them.
	if (body.k === 'trimesh' && Math.abs(m.det()) >= 1e-12) {
		const mirrors = m.det() < 0;
		const faces: number[][] = [];
		for (let t = 0; t < body.tris.length; t += 3)
			faces.push(mirrors ? [body.tris[t], body.tris[t + 2], body.tris[t + 1]] : [body.tris[t], body.tris[t + 1], body.tris[t + 2]]);
		return trimesh(body.points.map(p => m.mulPos(p)), faces) ?? empty;
	}
	

	// Any other body with a known finite vertex set -- a box, an n-gon prism -- is always convex, so the transform
	// of its hull is the hull of its transformed corners: it has no face structure of its own to move, so this
	// rebuilds one through hullBody instead. A singular or otherwise degenerate transform (an axis flattened to
	// nothing) falls through to the domain wrap below, the same as a 'planes' body that det3x3 rejected above.
	if (body.k !== 'planes') {
		const corners = verticesOf3(body);
		if (corners) {
			const hull = hullBody(corners.map(p => m.mulPos(p)));
			if (hull)
				return hull;
		}
	}

	// The 2-D form: a shape of the plane moves as its vertices, not as a scaled distance, or an offset() of a
	// stretched hexagon would be wrong by several millimetres. Only a transform that keeps the plane mapping to
	// itself qualifies -- no z in the x/y columns, no x/y in the z column; one that turns the shape out of the
	// plane has no 2-D vertices left to move.
	if (Math.hypot(m.x.z, m.y.z, m.z.x, m.z.y) <= 1e-12) {
		const trans	= float2x3(m.x.xy, m.y.xy, m.w.xy);
		const move	= (p: float2) => trans.mulPos(p);
		// polygon2 moves path by path -- verticesOf2 flattens every path into one point set for hull purposes, which
		// would fuse a hole's loop into the outline's, so a polygon2 body is moved directly instead of through it.
		if (body.k === 'polygon2')
			return {k: 'polygon2', paths: body.paths.map(path => path.map(move))};
		// a curvepath2 moves its control points along with its corners -- a Bezier curve under an affine map is
		// exactly the Bezier curve of the transformed control points, so this is exact, not an approximation
		if (body.k === 'curvepath2')
			return curvePath2(transformCurve(body.paths, trans));
		const pts = verticesOf2(body);
		if (pts)
			return {k: 'polygon2', paths: [pts.map(move)]};
	}
	return {k: 'domain', m: frame.m, scale: frame.scale, body};	// a sphere or a smooth circle under a stretch is an ellipse/ellipsoid, which no polygon or polyhedron describes
}

// the operands of an intersection(), or of an intersection_for(), whose iterations the interpreter makes them
function combineIntersection(children: Sdf[]): Sdf {
	if (children.length <= 1)
		return children.length === 0 ? empty : children[0];
	// A convex polyhedron built by hand as the intersection of half-spaces (rotated boxes, most often) is turned
	// into an explicit polyhedron here: see polytopeOfIntersection's own comment for why that is what lets
	// minkowski() round it correctly, rather than just pushing its faces outward. Anything else about the
	// intersection -- what encloses it, whether it is cut afterwards -- is unaffected.
	return polytopeOfIntersection(children) ?? {k: 'intersection', children};
}


//-----------------------------------------------------------------------------
// polyhedra
//-----------------------------------------------------------------------------

// import()'s mesh formats, by extension as OpenSCAD decides; AMF and 3MF may be zipped, which only reads asynchronously,
// so these are read as files are loaded (see FileReader)
const MESH_READERS: Record<string, (bytes: Uint8Array) => meshes.Model|Promise<meshes.Model>> = {
	'.stl': meshes.STL.read,
	'.off': meshes.OFF.read,
	'.dxf': meshes.DXF.read,
	'.amf': meshes.AMF.read,
	'.3mf': meshes.ThreeMF.read,
	'.obj': meshes.OBJ.read,
};

// A polyhedron's faces as half-spaces, whose furthest is the polyhedron itself only when it is convex -- which this
// says, so that one that is not can be drawn from its triangles instead (see solidOf).
function facePlanes(points: float3[], faces: number[][]): {planes: {n: float3, d: number}[], faces: float3[][], convex: boolean} | undefined {
	if (points.length < 4 || faces.length < 4)
		return undefined;

	const centre = points.reduce((a, b) => a.add(b), float3(0, 0, 0)).scale(1 / points.length);

	const planes: {n: float3, d: number}[] = [], loops: float3[][] = [];
	for (const face of faces) {
		const [i0, i1, i2] = face;
		const p0 = points[i0], p1 = points[i1], p2 = points[i2];
		if (!p0 || !p1 || !p2)
			continue;
		let n = p1.sub(p0).cross(p2.sub(p0));
		if (n.len() < 1e-12)
			continue;
		n = normalise(n);
		let d = n.dot(p0);
		if (n.dot(centre) > d) {
			n = n.neg();
			d = -d;
		}
		planes.push({n, d});
		// the whole polygon: its region is where the face is the nearest thing, so a corner left out is a bite taken out of it
		loops.push(face.map(i => points[i]).filter(Boolean));
	}
	if (planes.length === 0)
		return undefined;

	let size = 0;
	for (const p of points)
		size = Math.max(size, Math.abs(p.x), Math.abs(p.y), Math.abs(p.z));
	const eps = size * 1e-6;
	return {planes, faces: loops, convex: points.every(p => planes.every(pl => pl.n.dot(p) - pl.d <= eps))};
}

// A solid given by its corners and faces (a polyhedron(), an import()ed mesh): its half-spaces when it is convex and has
// few enough faces to unroll in the shader (testing that is corners times faces), and its triangles otherwise.
const PLANES_MAX = 256;

function solidOf(points: float3[], faces: number[][], warn: Warner): Sdf {
	const shape = faces.length <= PLANES_MAX ? facePlanes(points, faces) : undefined;
	if (shape?.convex)
		return {k: 'planes', planes: shape.planes, points, faces: shape.faces};
	const solid = trimesh(points, faces);
	if (solid && !solid.closed)
		warn.warn('a mesh that is not closed (an edge not shared by exactly two faces, or faces wound differently), so which side of it is inside is a guess near its gaps');
	return solid ?? empty;
}


// Contours as a flat shape, kept as curves as a font's glyphs are -- a circle or an arc is exact up to a tolerance, not
// segments. `curves` are cubics and lines (see Curve); the fill is even-odd, so an outline inside another is a hole.
function curvePath(curves: Curve, center: boolean): Sdf {
	const box	= float2.extent.from(curves.map(v => float2(v.x, v.y)));
	let curve	= bezier2Curve(curves, 1e-4 * Math.max(box.max.x - box.min.x, box.max.y - box.min.y, 1e-3));
	if (center) {
		const mid = box.centre();
		curve = curve.map(v => curveVertex(v.x - mid.x, v.y - mid.y, v.flags));
	}
	return curvePath2(curve);
}


//-----------------------------------------------------------------------------
// a Minkowski operand, from the expression it is written as
//-----------------------------------------------------------------------------

// Maximum singular value (largest scale) of a 3x3 matrix
export function maxSingularValue(m: float3x3): number {
	const mT = m.transpose();
	let v = float3(1, 1, 1);
	for (let i = 0; i < 12; i++) {
		const w = m.mul(mT.mul(v)), len = w.len() || 1;
		v = w.scale(1 / len);
	}
	const wv = m.mul(mT.mul(v));
	return Math.sqrt(Math.max(0, v.dot(wv)));
}

// The support function of an operand, which is what growing by it means: a sphere under transforms reaches r*|A n| + t.n, where A
// is its linear part. A union of them (and a group, a for loop, a module that draws only spheres) is each sphere separately, since
// Minkowski distributes over union, body ⊕ (S1 ∪ S2) = (body⊕S1) ∪ (body⊕S2) -- every term returned separately rather than combined
// into one support the way sibling minkowski operands, separate terms of the *same* sum, are (see the 'minkowski' builder). The
// operand is read from its node, not from a shape built of it: a zero-scale flat brush (scale([1,1,0]) sphere(r), the "flat disc on a
// cube" pattern below) is only ever valid *as* a minkowski operand, and built as an ordinary shape it is empty (see 'scale'), so
// reading it off a built Sdf would lose it. undefined when the operand is not spheres.
function supportsOf(n: CsgNode, frame: Frame, own: float3x4 = float3x4.identity(), depth = 0): (Support & {shift: float3})[] | undefined {
	if (depth > 64)
		return undefined;
	const s = n.shape;
	if (s?.k === 'sphere') {
		// the operand's own transform is what it is displaced and stretched by; the frame it happens to sit in
		// is not part of its support, or the shape it is summed with would be moved by it a second time
		const world = linear(frame.m.mulAffine(own));
		const q		= world.matmul(world.transpose());
		// The operand's own displacement, in the directions of the frame but without the frame's own origin:
		// the body it is summed with was placed by the same frame, so only what the operand moved by itself
		// separates them. This is what the body is shifted by; the support itself stays centred.
		const shift = frame.m.mulDir(own.w);
		const round = isConformal(world);		// A*Aᵗ is a multiple of the identity exactly when A only turns and scales evenly

		// a round operand is a ball whatever the direction, so its scale goes into the radius; otherwise q carries it
		return [{
			r: round ? s.r * world.x.len() : s.r,
			q: round ? null : q,
			shift,
			bound: s.r * maxSingularValue(world) + shift.len(),
		}];
	}
	const inner = s?.k === 'transform' ? own.mulAffine(s.m) : n.name === 'group' || n.name === 'union' ? own : undefined;
	if (!inner || !n.children)
		return undefined;
	const out: (Support & {shift: float3})[] = [];
	for (const c of n.children) {
		const v = supportsOf(c, frame, inner, depth + 1);
		if (!v)
			return undefined;
		out.push(...v);
	}
	return out;
}

// The 2-D form of supportsOfSdf: a smooth circle, possibly transformed or unioned the same way. offset()'s field
// has no direction-dependent term the way dilate's q does -- there is no anisotropic offset -- so a circle stood
// on its side by a transform that is not a 2-D-plane-preserving similarity (an ellipse, not a circle any more) is
// correctly not one, and comes back undefined.
function circleSupportsOfSdf(s: Sdf, frame: Frame, own: float3x4 = float3x4.identity()): {r: number, shift: float2}[] | undefined {
	switch (s.k) {
		case 'material':
			return circleSupportsOfSdf(s.body, frame, own);
		case 'union': {
			const out: {r: number, shift: float2}[] = [];
			for (const c of s.children) {
				const v = circleSupportsOfSdf(c, frame, own);
				if (!v)
					return undefined;
				out.push(...v);
			}
			return out;
		}
		case 'domain':
			return circleSupportsOfSdf(s.body, frame, own.mulAffine(s.m));
		case 'circle2': {
			if (s.n)
				return undefined;			// an n-gon is not a disk: it has no single radius to grow by
			const world = frame.m.mulAffine(own);
			// only a similarity of the xy plane keeps a circle a circle: no z mixed into x/y or x/y into z, and an
			// even scale, exactly the conditions place() itself uses to keep a 2-D shape's own vertices exact
			if (Math.hypot(world.x.z, world.y.z, world.z.x, world.z.y) > 1e-9 || !isConformal(world))
				return undefined;
			const shiftW = frame.m.mulDir(own.w);
			return [{r: s.r * world.x.len(), shift: float2(shiftW.x, shiftW.y)}];
		}
		default:
			return undefined;
	}
}


function polygonConvexity(points: float2[]): {ccw: boolean} | undefined {
	const n = points.length;
	if (n < 3)
		return undefined;
	let sign = 0;
	for (let i = 0; i < n; i++) {
		const a = points[(i + n - 1) % n], b = points[i], c = points[(i + 1) % n];
		const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
		if (Math.abs(cross) < 1e-12)
			continue;			// a straight (180 degree) vertex -- doesn't break convexity either way
		const s = Math.sign(cross);
		if (sign === 0)
			sign = s;
		else if (s !== sign)
			return undefined;	// a turn the other way: concave, or the order doesn't trace a simple boundary
	}
	return sign ? {ccw: sign > 0} : undefined;
}

// Whether every edge of a mitred result still points the same way as the edge it came from -- the check the caller
// runs to catch a delta that shrinks a convex polygon past itself. A shrink that far can still (by coincidence, for
// a symmetric shape) come back round to a result that is itself convex and correctly wound, so re-checking
// polygonConvexity on the output is not enough on its own; an edge that has reversed, gone to zero length, or
// swung round more than a right angle from where it started is what actually says the mitre construction broke.
function offsetPreservesEdges(points: float2[], mitred: float2[]): boolean {
	const n = points.length;
	for (let i = 0; i < n; i++) {
		const orig = points[(i + 1) % n].sub(points[i]);
		const moved = mitred[(i + 1) % n].sub(mitred[i]);
		if (orig.dot(moved) <= 0)
			return false;
	}
	return true;
}

// The exact mitred offset of a convex polygon by delta (outward for delta > 0): each edge's own offset line moves
// out along its normal by delta, and each new vertex is where its two adjacent edges' offset lines meet -- the
// textbook construction, valid here because a convex polygon's edges can never fold back on each other as they
// move, PROVIDED delta does not shrink an edge past where it would disappear; undefined when two adjacent edges are
// parallel (a redundant straight vertex, so no single mitre point exists). A delta so negative the polygon
// collapses past itself is instead caught by the caller with offsetPreservesEdges on the result.
function mitredOffset2(points: float2[], delta: number, ccw: boolean): float2[] | undefined {
	const n = points.length;
	const side = ccw ? 1 : -1;
	const outward = (a: float2, b: float2): float2 | undefined => {
		const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy);
		return len > 1e-12 ? float2(side * dy / len, -side * dx / len) : undefined;
	};
	const out: float2[] = [];
	for (let i = 0; i < n; i++) {
		const prev = points[(i + n - 1) % n], cur = points[i], next = points[(i + 1) % n];
		const n0 = outward(prev, cur), n1 = outward(cur, next);
		if (!n0 || !n1)
			return undefined;
		const c0 = n0.x * prev.x + n0.y * prev.y + delta;
		const c1 = n1.x * cur.x + n1.y * cur.y + delta;
		const det = n0.x * n1.y - n0.y * n1.x;
		if (Math.abs(det) < 1e-9)
			return undefined;	// the two edges are parallel (a straight vertex) -- no single mitre point
		out.push(float2((c0 * n1.y - c1 * n0.y) / det, (n0.x * c1 - n1.x * c0) / det));
	}
	return out;
}

const oneOf = (list: Sdf[]): Sdf => list.length === 0 ? empty : list.length === 1 ? list[0] : {k: 'union', children: list};

// What each built-in draws from its node -- what it is (its shape, read from its arguments by the interpreter below) and its
// children, which `b` builds -- placed by `frame`
const builders: Record<string, (n: CsgNode, frame: Frame, b: Builder) => Sdf> = {
	color: (n, frame, b) => {
		const s		= the(n, 'color')!;
		const body	= oneOf(b.each(n, frame));
		let colorFn: Material['colorFn'];
		if (s.fn) {
			// a colour that is a function of the point, in the frame this color() is written in: its inverse takes a point of
			// the model to one of that frame (its columns are x, y, z and w, so a row of the map takes one component of each),
			// and the frame's own transpose takes a normal there
			try {
				const inv = inverseOrIdentity(frame.m), m = frame.m, xyz = ['x', 'y', 'z'] as const;
				colorFn = compileColor(s.fn.definition, s.fn.resolver, xyz.map(k => [inv.x[k], inv.y[k], inv.z[k], inv.w[k]]), xyz.map(k => [m[k].x, m[k].y, m[k].z]));
			} catch (e) {
				if (!(e instanceof FnError))
					throw e;
				b.warn(`color(): ${e.message}`);
				return body;
			}
		}
		const rgba = colorFn ? [0.62, 0.66, 0.72, s.alpha ?? 1] : s.rgba;
		if (!rgba)
			return body;

		// an explicit argument wins over the `$` variable, which is what setting one for a scope and another for one object means
		const ambient	= materialOf(n);
		const mat = {
			...ambient,
			rgb:		float3(rgba[0], rgba[1], rgba[2]),
			opacity:	rgba[3],
			specular:	s.specular ?? ambient.specular,
			roughness:	s.roughness ?? ambient.roughness,
			ior:		s.ior ?? ambient.ior,
			metallic:	s.metallic ?? ambient.metallic,
			translucency: s.translucency ?? ambient.translucency,
			colorFn,
		};

		// a color() that changes nothing is not a node: the common case stays exactly as it was
		return !sameMaterial(mat, ambient) ? {k: 'material', mat, body} : body;
	},

	circle: (n, frame) => {
		const {r, sides} = the(n, 'circle')!;
		return place(frame, {k: 'circle2', r, n: sides});
	},

	square: (n, frame) => {
		const {size, center} = the(n, 'square')!;
		return place(frame, {k: 'square2', size, center});
	},

	polygon: (n, frame) => {
		const s = the(n, 'polygon');
		return s ? place(frame, {k: 'polygon2', paths: s.loops}) : empty;
	},

	text: (n, frame, b) => {
		const s		= the(n, 'text');
		const font	= s && findFont(s.family, s.style, b.ctx.files, m => b.warn(m));
		if (s && font) {
			const glyphs	= layoutText({font, text: s.text, size: s.size, halign: s.halign, valign: s.valign, spacing: s.spacing}, b.ctx.files, m => b.warn(m));
			if (glyphs.length === 0)
				return empty;

			const children = glyphs.map(curvePath2);
			return place(frame, children.length === 1 ? children[0] : {k: 'union', children});
		}
		return empty;
	},

	offset: (n, frame, b) => {
		// offset(r) grows the shape by that radius with round joins, which is exactly its distance minus r.
		// offset(delta) mitres the corners instead: exact when the body is one simple convex polygon (a
		// square, a $fn-sided circle, or a convex polygon()), by moving each edge's own line out by delta
		// and meeting adjacent edges at their new intersection -- everything else (concave, multiple paths,
		// a union, a smooth circle) still draws the round approximation, honestly reported.
		const {d, round} = the(n, 'offset')!;		// (d is r, or delta where r is not given)
		// children are placed in the *local* frame: `frame` is applied once, below, to the offset node as a
		// whole. Placing them in `frame` here too would double-apply it -- e.g. a translate() above an
		// offset() would move the result twice.
		const children = b.each(n, identityFrame);
		const body = children.length === 1 ? children[0] : children.length === 0 ? empty : {k: 'union' as const, children};
		if (!is2d(body))
			b.warn('an offset() of something that is not 2-D, which OpenSCAD rejects');
		if (!round && d !== 0) {
			const shape = withoutPart(body);
			const verts = shape.k === 'square2' || shape.k === 'circle2' || (shape.k === 'polygon2' && shape.paths.length === 1)
				? verticesOf2(shape) : undefined;
			const convexity = verts && polygonConvexity(verts);
			const mitred	= convexity && verts && mitredOffset2(verts, d, convexity.ccw);
			if (mitred && offsetPreservesEdges(verts!, mitred))
				return place(frame, {k: 'polygon2', paths: [mitred]});
			b.warn('an offset(delta), whose mitred corners are drawn round here -- exact mitring only works for a single convex outline (a square, a $fn-sided circle, or a convex polygon())');
		}
		return place(frame, {k: 'offset', r: d, body});
	},

	linear_extrude: (n, frame, b) => {
		const {height, center, twist, scale, slices} = the(n, 'linear_extrude')!;
		if (twist || scale.x !== 1 || scale.y !== 1)
			b.warn(`a linear_extrude ${twist ? 'twist' : 'scale'}, which this viewer does not vary along its height`);
		if (slices !== undefined)
			b.warn('a linear_extrude slices, which this viewer has no use for');

		// children are placed in the *local* frame, as offset()'s are (see the comment there): `frame` is
		// applied once, below, to the extruded solid as a whole.
		const children	= b.each(n, identityFrame);
		const body		= children.length === 1 ? children[0] : children.length === 0 ? empty : {k: 'union' as const, children};
		if (!is2d(body) && body.k !== 'empty')
			b.warn('a linear_extrude of something that is not a 2-D shape (circle, square or polygon)');
		return place(frame, {k: 'extrude', h: height, center, body});
	},

	projection: (n, frame, b) => {
		// the solid's shadow on the xy plane, or with cut = true its slice there -- worked out once as 2-D
		// shapes (see projection() in sdf.ts); children are placed in the local frame, as offset()'s are
		const {cut}		= the(n, 'projection')!;
		const children	= b.each(n, identityFrame);
		const body		= children.length === 1 ? children[0] : children.length === 0 ? empty : {k: 'union' as const, children};
		if (is2d(body))
			b.warn('a projection() of a 2-D shape, which OpenSCAD ignores');
		const {sdf, traced} = projection(body, cut);
		if (traced !== undefined)
			b.warn(`a projection() whose outline is not known exactly (a cut, an intersection, a minkowski, a rotate_extrude or a mesh), so it is traced to about ${Number(traced.toPrecision(2))} units`);
		return place(frame, sdf);
	},

	rotate_extrude: (n, frame, b) => {
		// the 2-D shape is the profile: its x is the radius and its y becomes the axis, so this is exact for a
		// full turn and a wedge cut for a partial one
		const {angle}	= the(n, 'rotate_extrude')!;
		// children are placed in the *local* frame, as offset()'s are (see the comment there).
		const children	= b.each(n, identityFrame);
		const body		= children.length === 1 ? children[0] : children.length === 0 ? empty : {k: 'union' as const, children};
		if (!is2d(body))
			b.warn('a rotate_extrude of something that is not a 2-D shape (circle, square or polygon)');
		return place(frame, {k: 'revolve', angle, body});
	},

	group: (n, frame, b) => b.scope(n, frame),
	union: (n, frame, b) => b.scope(n, frame),

	difference: (n, frame, b) => {
		const children = b.each(n, frame);
		return children.length === 0 ? empty
			: children.length === 1 ? children[0]
			: {k: 'difference', base: children[0], cuts: children.slice(1)};
	},

	intersection: (n, frame, b) => {
		return combineIntersection(b.each(n, frame));
	},

	minkowski: (n, frame, b) => {
		// Minkowski sum is commutative and associative, so which operand is "the shape" and which are
		// "what it is grown by" is not fixed by write order: every operand is checked the same way (still
		// structurally, via supportsOf/circleSupportsOfSdf -- see supportsOf's own comment for
		// why nothing is built to find this out), and exactly one not resolving to a sphere/circle is
		// what makes the body, in whatever position it is written, not just the first. Zero or
		// two-or-more such operands falls back to anchoring on the first, as this always has.
		const insts = n.children ?? [];
		if (insts.length === 0)
			return empty;
		// insts[0], built once, real frame and all: whichever operand turns out to be the body is always
		// built this same way, in one step (never identityFrame then place() on top), because a rotated
		// flat-brush operand's dilate needs findPlaneBrush to recognise the body's faces to the epsilon it
		// checks them to (see below), and composing a transform in two baked steps instead of one, while
		// mathematically the same field, is not bit-for-bit the same floating point, which is enough to
		// miss that epsilon. Reused directly as the body when it needs no other frame than this one.
		const probe = b.build(insts[0], frame);

		if (is2d(probe)) {
			// A 2-D Minkowski sum's useful case is a sum with circles, which is exactly offset(r) -- what
			// OpenSCAD's own 2-D minkowski of a circle is too. Every operand is built again here, with no
			// frame of its own (identityFrame): that is what circleSupportsOfSdf's own `own` parameter
			// reads back off the resulting domain nodes, and place(frame, ...) on it is exactly what a
			// real-frame build would have been -- offset() has no equivalent of findPlaneBrush's precision
			// sensitivity, so building insts[0] a second time this way, only when it is not the body, costs
			// nothing but a little work.
			const built			= insts.map(i => b.build(i, identityFrame));
			const resolved		= built.map(b => circleSupportsOfSdf(b, frame));
			const unresolved	= resolved.map((r, i) => r ? -1 : i).filter(i => i >= 0);
			const bodyIndex		= unresolved.length === 1 ? unresolved[0] : 0;
			const body			= bodyIndex === 0 ? probe : place(frame, built[bodyIndex]);

			let base = {r: 0, shift: float2(0, 0)};
			const branches: {r: number, shift: float2}[][] = [];
			for (let i = 0; i < insts.length; i++) {
				if (i === bodyIndex)
					continue;
				const terms = resolved[i];
				if (terms && terms.length > 1) {
					branches.push(terms);				// a union/for of circles: distribute, not sum
					continue;
				}
				let term = terms?.[0];
				if (!term) {
					b.warn(is2d(built[i])
						? 'a 2-D minkowski operand that is not a circle, which this viewer cannot sum'
						: 'a 2-D minkowski operand that is a 3-D shape, which this viewer cannot sum');
					const box = bounds2(place(frame, built[i]));
					const radius = box ? Math.max(Math.abs(box.min.x), Math.abs(box.min.y), Math.abs(box.max.x), Math.abs(box.max.y)) : 0;
					term = {r: radius, shift: float2(0, 0)};
				}
				base = {r: base.r + term.r, shift: base.shift.add(term.shift)};
			}
			// at most the first union/for operand distributes exactly; a second one (rare) is folded into
			// one term by summing its own branches first, the same approximation multiple non-circle
			// operands already made
			for (const extra of branches.slice(1)) {
				const summed = extra.reduce((a, b) => ({r: a.r + b.r, shift: a.shift.add(b.shift)}));
				base = {r: base.r + summed.r, shift: base.shift.add(summed.shift)};
			}
			const offsetAt = (term: {r: number, shift: float2}) => {
				const combined = {r: base.r + term.r, shift: base.shift.add(term.shift)};
				const shifted = combined.shift.x || combined.shift.y
					? place({m: float3.translate(float3(combined.shift.x, combined.shift.y, 0)), scale: 1}, body)
					: body;
				return {k: 'offset' as const, r: combined.r, body: shifted};
			};
			if (branches.length === 0)
				return offsetAt({r: 0, shift: float2(0, 0)});
			const children = branches[0].map(offsetAt);
			return children.length === 1 ? children[0] : {k: 'union', children};
		} else {
			//3D
			const resolved		= insts.map(i => supportsOf(i, frame));
			const unresolved	= resolved.map((r, i) => r ? -1 : i).filter(i => i >= 0);
			const bodyIndex		= unresolved.length === 1 ? unresolved[0] : 0;
			const body			= bodyIndex === 0 ? probe : b.build(insts[bodyIndex], frame);

			// `base` starts as "no growth operand seen yet", not a zero support, so that a single non-round
			// operand (the flat-brush pattern above, most often) keeps its q exactly: addSupport() is only
			// ever asked to combine two *actual* supports, and only then is dropping q to a warning rather
			// than an error, since the Minkowski sum of two differently-shaped non-ball operands is not
			// itself a single ball or ellipsoid in general.
			let base: (Support & {shift: float3}) | undefined;
			const branches: (Support & {shift: float3})[][] = [];
			const addSupport = (s: Support & {shift: float3}, t: Support & {shift: float3}): Support & {shift: float3} => {
				if (s.q || t.q)
					b.warn('a minkowski sum of several operands where one is not a ball (a non-uniformly-scaled sphere), which this viewer sums by radius only, dropping the direction it is not round in');
				return {r: s.r + t.r, q: null, shift: s.shift.add(t.shift), bound: s.bound + t.bound};
			};
			for (let i = 0; i < insts.length; i++) {
				if (i === bodyIndex)
					continue;
				const terms = resolved[i];
				if (terms && terms.length > 1) {
					branches.push(terms);					// a union/for of spheres: distribute, not sum
					continue;
				}
				let term = terms?.[0];
				if (!term) {
					// not a sphere: grow by the bounding sphere of what it is, and say so. A 2-D operand is not
					// a solid at all, and growing a solid by its flat bounding sphere is not what the file meant.
					const built = i === 0 ? probe : b.build(insts[i], frame);
					b.warn(is2d(built)
						? 'a minkowski operand that is a 2-D shape, which is not a solid to grow by'
						: 'a minkowski operand that is not a sphere, so it is grown by its bounding sphere');
					const box = new SDF.SDF(built).bounds();
					const radius = box ? Math.max(Math.abs(box.min.x), Math.abs(box.min.y), Math.abs(box.min.z), Math.abs(box.max.x), Math.abs(box.max.y), Math.abs(box.max.z)) : 0;
					term = {r: radius, q: null, shift: float3(0, 0, 0), bound: radius};
				}
				base = base ? addSupport(base, term) : term;
			}
			for (const extra of branches.slice(1)) {
				const summed = extra.reduce(addSupport);
				base = base ? addSupport(base, summed) : summed;
			}

			const dilateAt = (term: Support & {shift: float3}) => {
				const combined = base ? addSupport(base, term) : term;
				const shifted = combined.shift.x || combined.shift.y || combined.shift.z
					? place({m: float3.translate(combined.shift), scale: 1}, body)
					: body;
				return {k: 'dilate' as const, body: shifted, support: {r: combined.r, q: combined.q, bound: combined.bound}};
			};
			if (branches.length === 0) {
				if (!base)
					return body;
				const shifted = base.shift.x || base.shift.y || base.shift.z
					? place({m: float3.translate(base.shift), scale: 1}, body)
					: body;
				return {k: 'dilate', body: shifted, support: {r: base.r, q: base.q, bound: base.bound}};
			}
			const children = branches[0].map(dilateAt);
			return children.length === 1 ? children[0] : {k: 'union', children};
		}
	},

	hull: (n, frame, b) => {
		// Exact where it can be: in 2-D any mix of corners and circles (weightedHull2); in 3-D, cheapest first, corners alone, balls
		// alike, cylinders alike standing on one plane, then any mix of corners and balls. Anything else is drawn as the union.
		const body = b.scope(n, frame);

		if (is2d(body)) {
			const discs	= weightedPoints2(body);
			const hull	= discs && weightedHull2(discs);
			if (hull)
				return hull;
			b.warn('a 2-D hull this viewer cannot build exactly -- a cut shape or a curve other than a circle among its children -- drawn as a union of its children');
			return body;

		} else {
			//3D
			const verts	= hullVertices3(body);
			const hull	= verts && hullBody(verts);
			if (hull)
				return hull;
			const round = sameRadiusSpheres(body);
			if (round) {
				if (round.centres.length === 1)
					return body;						// hull of one sphere is that sphere, already
				if (round.centres.length === 2)
					return {k: 'capsule', a: round.centres[0], b: round.centres[1], r: round.r};
				const hull = hullBody(round.centres);
				if (hull)
					return {k: 'dilate', body: hull, support: {r: round.r, q: null, bound: round.r}};
			}
			// Smooth cylinders that are alike and stand on one plane: a rounded polygon extruded (the corners of a rounded box)
			const rods = hullOfCylinders(body);
			if (rods)
				return rods;
			// A mix of sharp corners and spheres of any and varying radii -- a sailboat hull of boxes
			// and a bow sphere is exactly this -- reduces to a list of weighted points (a sharp corner is r = 0)
			// and builds an exact hull from them: offset faces, capsules/round cones along the edges, tried only
			// after the two faster exact cases above, which it would otherwise needlessly outdo in cost.
			const weighted	= weightedPoints3(body);
			const mixedHull	= weighted && weightedHull3(weighted);
			if (mixedHull)
				return mixedHull;
			b.warn('a hull this viewer cannot build exactly -- a curved side other than a sphere, a cut shape, or a sphere large enough to change which points are on the hull -- drawn as a union of its children');
			return body;
		}
	},

	render:	(n, frame, b) => b.scope(n, frame),

	translate:	(n, frame, b) => b.transformed(n, frame),
	rotate:		(n, frame, b) => b.transformed(n, frame),
	mirror:		(n, frame, b) => b.transformed(n, frame),
	multmatrix:	(n, frame, b) => b.transformed(n, frame),

	scale: (n, frame, b) => {
		// A zero factor does not make a thinner solid, it makes a flat one, and a field cannot describe that:
		// there is no distance from a point to a plane of zero thickness. As a Minkowski operand it means
		// something else entirely -- an offset in the other axes, which is how a shape is rounded in one plane
		// only -- and that path reads the operand itself, so it is unaffected by this.
		const {m, scale} = the(n, 'transform')!;
		if (!(scale > 0) || ![m.x.x, m.y.y, m.z.z].every(Number.isFinite)) {
			b.warn('scale() with a zero factor, which flattens the shape: the viewer draws it only as a minkowski operand');
			return empty;
		}
		return b.transformed(n, frame);
	},

	cube: (n, frame) => {
		const {size, center} = the(n, 'cube')!;
		return place(frame, {k: 'box', size, center});
	},

	sphere: (n, frame) => place(frame, {k: 'sphere', r: the(n, 'sphere')!.r}),

	cylinder: (n, frame) => {
		const {h, r1: baseR1, r2: baseR2, center, sides} = the(n, 'cylinder')!;
		const tapered	= Math.abs(baseR1 - baseR2) > 1e-9;
		const straight	= (baseR1 + baseR2) / 2;		// only used by the untapered paths below

		// A cylinder with $fn is not a round shape approximated: it is that polyhedron, so it is built as one.
		// That keeps its own distance exact at its vertical edges (which a set of face planes only bounds), and
		// lets a frame that stretches an axis move it rather than scale it. A high $fn is left as the analytic
		// shape, where the difference is a fraction of a percent and the polyhedron would be far more work --
		// except when tapered, where there is no analytic frustum formula for an arbitrary side count to fall
		// back to, so a faceted taper is always built as the exact polyhedron it is, however many sides it has.
		if (sides && (sides <= MAX_FACETED_SIDES || tapered)) {
			const z0 = center ? -h / 2 : 0, z1 = center ? h / 2 : h, points: float3[] = [];
			for (let i = 0; i < sides; i++) {
				const a = 2 * Math.PI * i / sides;			// OpenSCAD's generate_circle starts at angle 0
				points.push(float3(baseR1 * Math.cos(a), baseR1 * Math.sin(a), z0), float3(baseR2 * Math.cos(a), baseR2 * Math.sin(a), z1));
			}
			const prism = [
				Array.from({length: sides}, (_, i) => 2 * i),
				Array.from({length: sides}, (_, i) => 2 * i + 1),
				...Array.from({length: sides}, (_, i) => [2 * i, 2 * ((i + 1) % sides), 2 * ((i + 1) % sides) + 1, 2 * i + 1]),
			];
			const shape = facePlanes(points, prism);
			if (shape)
				return place(frame, {k: 'planes', planes: shape.planes, points, faces: shape.faces});
		}
		return tapered
			? place(frame, {k: 'cone', r1: baseR1, r2: baseR2, h, center})
			: place(frame, sides ? {k: 'ngonPrism', r: straight, h, center, n: sides} : {k: 'cylinder', r: straight, h, center});
	},

	polyhedron: (n, frame, b) => {
		const s = the(n, 'polyhedron');
		return s ? place(frame, solidOf(s.points, s.faces, b)) : empty;
	},

	import: (n, frame, b) => {
		const s = the(n, 'import');
		if (!s)
			return empty;
		const {file: written, center, scale, from} = s;

		// a drawing is 2-D: its entities on one layer (or all), joined into outlines and filled even-odd, as
		// OpenSCAD's own dxf import does
		if (extension(written) === '.dxf') {
			const dxf = b.ctx.openFile('import', written, from, 'dxf', bytes => meshes.DXF.read(bytes).extras.document as dwg.DXF);
			if (!dxf)
				return empty;

			const layer			= s.layer;
			const origin		= s.origin ?? float2(0, 0);

			// the origin comes off before the scale is applied
			const top			= float2x3(float2(scale, 0), float2(0, scale), origin.scale(-scale));
			const pieces:		Curve[] = [];
			for (const e of dxf.entities.filter(e => layer === undefined || (e instanceof dwg.Entity && e.layer === layer)))
				dxfRender(dxf, e, pieces, top, m => b.warn(m));

			// an open path is closed by the fill, and a lone line encloses nothing
			const joined = joinCurves(pieces).flatMap(p => p.curve.length >= 3 ? p.curve : []);
			return joined.length ? place(frame, curvePath(joined, center)) : empty;
		}

		// a drawing in SVG is 2-D too: OpenSCAD's own import takes its y upward, from the page's lower left,
		// and its pixels at `dpi` (96 unless told) to millimetres
		if (extension(written) === '.svg') {
			const svg = b.ctx.openFile('import', written, from, 'svg', bytes => parseSVG(new TextDecoder('utf-8').decode(bytes)));
			if (!svg)
				return empty;
			for (const w of svg.warnings)
				b.warn(`import(): an SVG with ${w}`);

			const {id, layer} = s;
			const dpi		= s.dpi ?? 96;
			const shapes	= svg.shapes.filter(sh => (id === undefined || sh.ids.includes(String(id))) && (layer === undefined || sh.layer === layer));

			// user units to millimetres: the size the document gives itself, over its view box, or else pixels
			const unit = (text: string | undefined) => {
				const m = /^\s*[-+]?[\d.]+(?:[eE][-+]?\d+)?\s*([a-z%]*)/.exec(text ?? '');
				const perUnit: Record<string, number> = {'': 25.4 / dpi, px: 25.4 / dpi, mm: 1, cm: 10, in: 25.4, pt: 25.4 / 72, pc: 25.4 / 6};
				return m && m[1] in perUnit ? perUnit[m[1]] : undefined;
			};
			const size	= (text: string | undefined) => text === undefined ? undefined : Number(/[-+]?[\d.]+(?:[eE][-+]?\d+)?/.exec(text)?.[0]);
			const vb	= svg.viewBox;
			const w		= size(svg.width), h = size(svg.height);
			const sx	= vb && w && unit(svg.width) !== undefined && !/%/.test(svg.width!) ? w * unit(svg.width)! / vb.width : 25.4 / dpi;
			const sy	= vb && h && unit(svg.height) !== undefined && !/%/.test(svg.height!) ? h * unit(svg.height)! / vb.height : 25.4 / dpi;
			const all	= shapes.flatMap(sh => sh.curve);
			const top	= vb ? vb.y + vb.height : h ?? all.reduce((m, v) => Math.max(m, v.y), 0);
			const left	= vb ? vb.x : 0;
			const curves = shapes.map(sh => sh.curve.map(v => curveVertex((v.x - left) * sx * scale, (top - v.y) * sy * scale, v.flags)));
			return curves.length ? place(frame, curvePath(curves.flat(), center)) : empty;
		}

		const result	= b.ctx.openFile('import', written, from, 'import', async bytes => {
			const read = MESH_READERS[extension(written)];
			if (!read)
				throw new Error('not a format import() reads');
			return {model: await read(bytes), solid: undefined as Sdf | undefined};
		});
		if (result) {
			if (!result.solid) {
				const {points, faces} = meshes.flatten(result.model);
				result.solid = solidOf(points, faces, b);
			}

			if (center || scale !== 1) {
				const mesh 		= meshes.flatten(result.model);
				const mid		= mesh.points.reduce((a, p) => a.min(p)).add(mesh.points.reduce((a, p) => a.max(p))).scale(0.5);
				const frame2	= {m: frame.m.mulAffine(float3.translate(mid.neg())), scale: frame.scale * scale };
				return place(frame2, result.solid)
			}

			return place(frame, result.solid);
		}
		return empty;
	},

	// surface_fn(function(x, y) <height>, x = [x0, x1], y = [y0, y1], bottom, zmax, slope): the surface z = f(x, y)
	// over that rectangle, solid down to `bottom`, kept as a function rather than sampled. The one thing it has to
	// find out is how high the surface gets, for the box the raymarcher starts from -- by looking, so `zmax` says
	// so where a narrow peak is missed. `slope` is a bound on the gradient, replacing the one worked out from f.
	surface_fn: (n, frame, b) => {
		const s = the(n, 'surface_fn');
		if (!s)
			return empty;
		const {f, x: xr, y: yr, slope} = s;
		try {
			let fn = compileField(f.definition, f.resolver, {kind: 'height', bound: slope});
			// The slope here is no bound on the slope nearby, so look at it over the rectangle: how steep it is in each place, which
			// a ray or a cube can divide the field by there, where one bound for the whole would be that of its steepest corner.
			if (slope === undefined) {
				const flat = fn;
				const map = new SlopeMap(new float2.extent(float2(xr.x, yr.x), float2(xr.y, yr.y)), (x, y) => flat.lipschitz(x, y, 0), (x, y) => -flat.value(x, y, 0));
				fn = compileField(f.definition, f.resolver, {kind: 'height', map});
			}

			// the heights over a lattice, which is where the surface can be found without being drawn
			const N = 48;
			let lo = Infinity, hi = -Infinity, steepest = 0, previous: number[] = [];
			for (let j = 0; j <= N; j++) {
				const row: number[] = [];
				for (let i = 0; i <= N; i++) {
					const h = -fn.value(xr.x + (xr.y - xr.x) * i / N, yr.x + (yr.y - yr.x) * j / N, 0);
					row.push(h);
					if (Number.isFinite(h)) {
						lo = Math.min(lo, h);
						hi = Math.max(hi, h);
						for (const q of [row[i - 1], previous[i]])
							if (q !== undefined && Number.isFinite(q))
								steepest = Math.max(steepest, Math.abs(h - q));
					}
				}
				previous = row;
			}
			if (!Number.isFinite(lo)) {
				b.warn('surface_fn(): the function is not a number anywhere in the rectangle');
				return empty;
			}
			// what the lattice can have stepped over: a rise as steep as the steepest step it saw, half a cell on
			const bottom = s.bottom ?? lo - 1;
			const top = s.zmax ?? hi + Math.max((hi - lo) * 0.05, steepest * 0.5, 1e-3);
			return place(frame, {k: 'fnfield', fn, box: new Box3(float3(xr.x, yr.x, Math.min(bottom, top)), float3(xr.y, yr.y, top))});
		} catch (e) {
			if (!(e instanceof FnError))
				throw e;
			b.warn(`surface_fn(): ${e.message}`);
			return empty;
		}
	},

	// implicit_fn(function(x, y, z) <field>, x = [..], y = [..], z = [..], lipschitz): the solid where the field is
	// negative, inside that box: a gyroid is `sin(x)*cos(y) + sin(y)*cos(z) + sin(z)*cos(x)`. `lipschitz` bounds how
	// fast the field changes, replacing the estimate from its gradient where that is not safe to step by.
	implicit_fn: (n, frame, b) => {
		const s = the(n, 'implicit_fn');
		if (!s)
			return empty;
		const {f, x: xr, y: yr, z: zr, lipschitz} = s;
		try {
			let fn = compileField(f.definition, f.resolver, {kind: 'implicit', bound: lipschitz});
			// The gradient at the point is no bound on how fast the field changes nearby: where it dies away (a saddle
			// of a gyroid, with the field not yet zero) the step it gives is far too long, and the ray goes through the
			// surface. The steepest it gets in the box, with room for what the lattice missed, is a step that is safe.
			if (lipschitz === undefined) {
				const steepest = fn.steepest([xr.x, yr.x, zr.x], [xr.y, yr.y, zr.y], 24);
				if (steepest !== undefined && steepest > 0)
					fn = compileField(f.definition, f.resolver, {kind: 'implicit', bound: steepest * 1.25, size: Math.max(xr.y - xr.x, yr.y - yr.x, zr.y - zr.x) / 2});
			}
			return place(frame, {k: 'fnfield', fn, box: new Box3(float3(xr.x, yr.x, zr.x), float3(xr.y, yr.y, zr.y))});
		} catch (e) {
			if (!(e instanceof FnError))
				throw e;
			b.warn(`implicit_fn(): ${e.message}`);
			return empty;
		}
	},

	surface: (n, frame, b) => {
		const s = the(n, 'surface');
		if (!s)
			return empty;
		const written	= s.file;
		const grid		= b.ctx.openFile('surface', written, s.from, 'surface', async bytes => {
			let format: {load(a: Uint8Array): bitmap.Image | Promise<bitmap.Image>} | undefined;
			switch (extension(written)) {
				case '.png':	format = bitmap.PNG; break;
				case '.jpg':
				case '.jpeg':	format = bitmap.JPEG; break;
				case '.bmp':	format = bitmap.BMP; break;
			}
			if (format) {
				const {width, height, pixels} = await (await format.load(bytes)).getPixels({plane: 'Y', array: Float32Array, luma: 'rec709'});
				return {image: true, cols: width, rows: height, values: pixels.map(i => i * 100)};
			}

			const rows: number[][] = [];
			for (const raw of new TextDecoder().decode(bytes).split(/\r?\n/)) {
				const line = raw.trim();
				if (!line || line.startsWith('#'))
					continue;
				rows.push(line.split(/[ \t]+/).map(token => {
					const v = Number(token);
					if (!Number.isFinite(v))
						throw new Error(`a value that is not a number: '${token}'`);
					return v;
				}));
			}
			const cols		= rows.reduce((n, r) => Math.max(n, r.length), 0);
			const values	= new Float64Array(cols * rows.length);
			rows.forEach((r, j) => r.forEach((v, i) => values[j * cols + i] = v));
			return {image: false, cols, rows: rows.length, values};
		});


		if (grid) {
			const {invert, tiled} = s;

			const {image, cols, rows, values} = grid;
			const heights	= new Float64Array(cols * rows);
			let lowest		= image ? Infinity : 1;
			for (let y = 0; y < rows; y++) {
				for (let x = 0; x < cols; x++) {
					// an image is a height of 0 to 100 by brightness, its top row furthest along y
					const z = invert ? -values[y * cols + x] : values[y * cols + x];
					heights[(image ? rows - 1 - y : y) * cols + x] = z;
					lowest = Math.min(lowest, z);
				}
			}

			if (cols >= 2 && rows >= 2) {
				const map = heightmap(cols, rows, heights, lowest - 1, undefined, tiled);
				// OpenSCAD's centre is the flat grid's own middle, in x and y only
				return place(s.center ? {m: frame.m.mulAffine(float3.translate(float3(-(map.cols - 1) / 2, -(map.rows - 1) / 2, 0))), scale: frame.scale} : frame, map);
			}
			
			b.warn(`surface(): '${written}' has fewer than two rows or columns, so there is no surface`);
		}

		return empty;
	},

	resize: (n, frame, b) => {
		b.warn('resize, which is drawn at its own size');
		return b.scope(n, frame);
	},

	// displace(function(x, y, z) h), or function(x, y, z, nx, ny, nz) h to be given the surface's unit normal too: what is
	// inside it with its surface moved out along its normal by h, or in where h is negative, x, y, z and the normal being in
	// the frame displace() is written in. It is how a height map goes on any shape: h looks the point up in a texture() by
	// whatever projection suits the shape. h is read at the point of the body's surface that is moved, as a mesh's
	// displacement is; `base = false` reads it where the moved point is instead, which is the same for a projection that
	// does not change along the normal (atan2(y, x) and z on a cylinder, say) and cheaper. Being a field rather than a
	// mesh, a deep displacement cannot fold through itself; it fills in, and where a displaced face meets one that is not,
	// in a corner, it is cut off half way between them -- displace only what is to move, and union the rest outside.
	// `slope` bounds how fast h changes, replacing the steepest found by looking.
	displace: (n, frame, b) => {
		const {f, base, slope: given} = the(n, 'displace')!;
		const children = b.each(n, identityFrame);
		const body = children.length === 1 ? children[0] : children.length === 0 ? empty : {k: 'union' as const, children};
		if (!f)
			return place(frame, body);
		const sdf = new SDF.SDF(body), box = sdf.bounds();
		if (!box || is2d(body)) {
			b.warn(is2d(body) ? 'displace(): a 2-D shape, which has no surface to move' : 'displace() of nothing');
			return empty;
		}
		try {
			const fn = compileDisplacement(f.definition, f.resolver);
			// What h is and how steep it gets where the surface is: on a lattice, at the points within reach of the body's
			// surface -- first the body's own, then again as far out as h was found to move it. Between lattice points h can
			// be at most the slope times half a step further out.
			const size = box.size(), N = 32, eps = Math.max(size.x, size.y, size.z) * 1e-4;
			let lo = 0, hi = 0, steepest = 0, step = 0;
			for (let pass = 0; pass < 2; pass++) {
				const grow = Math.max(-lo, hi) * 1.1, min = box.min.sub(float3(grow, grow, grow)), span = box.size().add(float3(2 * grow, 2 * grow, 2 * grow));
				step = span.len() / N;
				for (let i = 0; i <= N; i++)
					for (let j = 0; j <= N; j++)
						for (let k = 0; k <= N; k++) {
							const p = float3(min.x + span.x * i / N, min.y + span.y * j / N, min.z + span.z * k / N);
							const d = sdf.eval(p);
							if (Math.abs(d) > step + grow)
								continue;
							const n = fn.normal || base ? sdf.normal(p, eps) : float3(0, 0, 0);
							const q = base ? p.sub(n.scale(d)) : p;
							const h = fn.value(q.x, q.y, q.z, n.x, n.y, n.z), g = fn.slope(q.x, q.y, q.z, n.x, n.y, n.z);
							if (Number.isFinite(h)) {
								lo = Math.min(lo, h);
								hi = Math.max(hi, h);
							}
							if (Number.isFinite(g))
								steepest = Math.max(steepest, g);
						}
			}
			// and with room for what lies between the lattice's points (as steep as h can be, half a step on); then no wider than h
			// can be anywhere its estimate asks for it: within the reach of the shell that makes, and as far again from there for the
			// base point (and where a steep h is bounded, a texture's pixels say, much the narrower)
			const slope = given ?? steepest * 1.25;
			lo -= slope * step / 2;
			hi += slope * step / 2;
			const reach = (base ? 2 : 1) * (Math.max(-lo, hi) + (slope > 0 ? (hi - lo) / slope : 0));
			const [least, most] = fn.range(new Box3(box.min.sub(float3(reach, reach, reach)), box.max.add(float3(reach, reach, reach))));
			lo = Math.max(lo, Math.min(least, 0));
			hi = Math.min(hi, Math.max(most, 0));
			const out = Math.max(hi, 0);
			return place(frame, {k: 'displace', fn, lo, hi, slope, base, eps, body,
				box: new Box3(box.min.sub(float3(out, out, out)), box.max.add(float3(out, out, out)))});
		} catch (e) {
			if (!(e instanceof FnError))
				throw e;
			b.warn(`displace(): ${e.message}`);
			return place(frame, body);
		}
	},

	// wrap("cylinder"/"sphere", r = <radius>) bends what is inside it into a revolution about z: its x
	// becomes an arc of r, its y a height up the axis or a latitude, and its z a thickness standing out
	// from the surface of radius r. A cylinder can be given the length of its axis too (h) -- r and h being
	// the surface's two dimensions, as a cylinder primitive has them -- and then the body's own height is
	// fitted to it rather than being it. Being a wrapper is the point: a transform *inside* it is applied to
	// the flat shape before the bend, so `wrap("sphere", r = 50) scale([1, 1, 0.1]) surface("map.png")`
	// thins the relief and leaves the sphere alone, where a scale outside it would flatten the sphere.
	wrap: (n, frame, b) => {
		const s = the(n, 'wrap');
		if (s) {
			const {kind: how, r, h} = s;
			// children are placed in the *local* frame, as offset()'s and rotate_extrude()'s are: `frame` is
			// applied once, below, to the whole bend. Placing them in `frame` here too would not merely move
			// the result twice -- a bent body's z *is* the radius it stands off r, so the frame's own
			// translate would be folded into that radius, and a translate above the wrap would resize it.
			const children = b.each(n, identityFrame);
			let body = children.length === 1 ? children[0] : children.length === 0 ? empty : {k: 'union' as const, children};
			// A flat height field is a whole surface already -- its columns are a ring and its rows reach the
			// poles -- so it is bent as the grid it is: fitted to the turn, seamless, and tighter than the
			// general bend. Scaled across, though -- x anywhere, or y too on a sphere -- it is a piece of a
			// surface rather than the whole of one, and the general bend takes it, its own width being the
			// arc it covers. A scale in z is only how thick the shell stands off r, and one along a
			// cylinder's y only how much of its axis the rows cover: neither makes it a piece. That axis is
			// what h names instead, when the bend was given one -- the length the rows are then fitted to, or
			// repeat over, rather than the length the grid's own scale asks for.
			//
			// A tiled grid is the exception, and the reason for tiling: there the scale sets the size of the
			// tile, not how much of the surface is covered, so the fused path still applies and the mapping
			// is the grid's own arc (see wrappedHeightmapDistance). That is also what keeps a scaled sphere
			// sane at its poles, where the general bend's stretch falls to nothing.

			// (what the general bend takes is the body with all that is done to it: below, `body` is what is under its scales)
			const whole = body;
			let scale = float3(1, 1, 1), turned = false;
			while (body.k === 'material' || body.k === 'domain') {
				if (body.k === 'domain') {
					const m = body.m;
					// a turned grid is not the grid it is, which only the general bend can take
					if (Math.hypot(m.x.y, m.x.z, m.y.x, m.y.z, m.z.x, m.z.y) > 1e-12) {
						turned = true;
						break;
					}
					scale = float3(scale.x * m.x.x, scale.y * m.y.y, scale.z * m.z.z);
				}
				body = body.body;
			}

			if (!turned && body.k === 'heightmap' && !body.wrap) {
				const tiled = body.tiled;
				// A scaled grid that is not tiled is a piece of the surface its own width asks for: its columns
				// end where the grid does, of the arc (cols - 1) * sx, and a meridian through each end is a face
				// of the solid. It is bent on the fused path, which carries that scale exactly. The general bend
				// cannot: it folds a non-uniform scale into its distance by the smallest axis alone (see place),
				// so a relief a hundredth as thick as the grid is wide comes out with a gradient a hundredth of
				// the distance's -- the surface still where it should be, but shaded as the flat sheet that
				// gradient describes. That is what a scaled sphere's poles and its every cliff suffered too.
				//
				// A sphere's rows are fitted to the whole meridian by that map, so a piece of one has to be a grid
				// tall enough to span pole to pole; a cylinder's rows are a length up the axis, which the grid's
				// own height or h gives, so its piece needs nothing but its width.

				const full_horz = (body.cols - 1) * Math.abs(scale.x) >= 2 * Math.PI * r;
				const full_vert = how === 'cylinder' || (body.rows - 1) * Math.abs(scale.y) >= Math.PI * r;

				const part = !tiled
					&& Math.abs(scale.x) > 0 && Math.abs(scale.x - 1) >= 1e-9
					&& !full_horz
					&& full_vert;

				// The other side of the same case: a scaled grid at least a circumference wide is fitted to the
				// whole turn rather than ending at a meridian, so it is a whole surface again and the scale stops
				// saying how much of it is covered -- exactly as an untiled grid with no scale at all is. The
				// general bend fits it too, but it can only carry the scale of the thinnest of the three axes
				// (see place), so a relief a hundredth as thick as the grid is wide is shaded flat; the fused map
				// is where the columns are a whole turn over cols and the scale is carried exactly.
				const fitted = !tiled && !part
					&& Math.abs(scale.x - 1) >= 1e-9
					&& full_horz
					&& full_vert;

				if (tiled || part || fitted || (Math.abs(scale.x - 1) < 1e-9 && (how === 'cylinder' || Math.abs(scale.y - 1) < 1e-9))) {
					const H		= body.rows - 1;
					const axis	= h ?? H * Math.abs(scale.y);
					const wrap: Wrap = {
						kind:	how,
						r,
						row:	how === 'cylinder' ? axis / Math.max(H, 1) : 1,
						part,
						sx:		Math.abs(scale.x),
						sy:		Math.abs(scale.y),
						tileX:	tiled?.x,
						tileY:	tiled?.y
					};
//					const heights = scaleHeightmap(body, scale.z, (!!tiled?.x || part || fitted) && scale.x < 0, how === 'cylinder' && scale.y < 0);
					const heights = Float64Array.from(body.heights, v => scale.z * v);
					if ((!!tiled?.x || part || fitted) && scale.x < 0) {
						for (let j = 0; j < body.rows; j++)
							for (let i = 0; i < body.cols >> 1; i++) {
								const k = j * body.cols + i, k2 = j * body.cols + body.cols - 1 - i;
								[heights[k], heights[k2]] = [heights[k2], heights[k]];
							}
					}
					if (how === 'cylinder' && scale.y < 0) {
						for (let j = 0; j < body.rows >> 1; j++)
							for (let i = 0; i < body.cols; i++) {
								const k = j * body.cols + i, k2 = (body.rows - 1 - j) * body.cols + i;
								[heights[k], heights[k2]] = [heights[k2], heights[k]];
							}
					}
					return place(frame, heightmap(body.cols, body.rows, heights, scale.z * body.bottom, wrap));
				}
			}
			const box = new SDF.SDF(whole).bounds();
			if (box)
				return place(frame, {k: 'warp', kind: how, r, box, body: whole, axis: how === 'cylinder' ? h : undefined});

			b.warn(is2d(whole) ? 'wrap(): a 2-D shape, which wants an extrude before it can be bent' : 'wrap() of nothing');
		}
		return empty;
	}

};



class Builder implements Warner {
	constructor(public ctx: Ctx) {}

	warn(message: string) {
		this.ctx.warn(message);
	}

	// a node as the one shape it draws, placed by `frame`; a part if it is one
	build(n: CsgNode, frame: Frame): Sdf {
		const body = n.via === 'for' ? oneOf(this.each(n, frame))
			: n.name === 'group' ? this.scope(n, frame)
			: builders[n.name]?.(n, frame, this) ?? empty;
		return n.part && body.k !== 'empty' ? {k: 'material', part: n.part, body} : body;
	}

	// each child as a shape of its own: the operands of a difference(), say
	each(n: CsgNode, frame: Frame): Sdf[] {
		return (n.children ?? []).map(c => this.build(c, frame));
	}

	// the children as the one shape a scope draws
	scope(n: CsgNode, frame: Frame): Sdf {
		return this.all(n.children ?? [], frame);
	}

	// the children in the frame the node's transform makes
	transformed(n: CsgNode, frame: Frame): Sdf {
		const {m, scale} = the(n, 'transform')!;
		return this.scope(n, {m: frame.m.mulAffine(m), scale: frame.scale * scale});
	}

	all(nodes: CsgNode[], frame: Frame): Sdf {
		return oneOf(this.pieces(nodes, frame));
	}

	// A scope's statements as the shapes they draw, before they are combined: a for loop's iterations and an if's branch are
	// spliced in as separate siblings, and each is in the material its $ variables give it (a scope that sets none adds no node).
	pieces(nodes: CsgNode[], frame: Frame): Sdf[] {
		const out: Sdf[] = [];
		for (const n of nodes) {
			const spliced = n.via === 'if' || n.via === 'for' || n.via === 'iteration';
			const mat = materialOf(n);
			for (const body of spliced ? this.pieces(n.children ?? [], frame) : [this.build(n, frame)])
				out.push(sameMaterial(mat, DEFAULT_MATERIAL) || (body.k === 'material' && body.mat) ? body : {k: 'material', mat, body});
		}
		return out;
	}
}


// A parsed file's field, with its box (none when it draws nothing), warnings and the camera it asks for: what the file draws, or when it draws
// nothing itself, what the module $entry names does. `values` are set before it runs (see interpretFile).
export function evaluate(file: SourceFile, filename: string, files: SyncFiles, values: Record<string, Value>) {
	const {ctx, nodes, run, camera} = interpretFile(file, filename, files, values);
	const build	= new Builder(ctx);
	const sdf	= new SDF.SDF(build.all(nodes, identityFrame));
	let box		= sdf.bounds();
	if (!box && values.$entry) {
		const n	= run(values.$entry as string);
		sdf.root = n ? build.build(n, identityFrame) : empty;
		box		= sdf.bounds();
	}
	return {sdf, box, warnings: ctx.warnings, camera: camera()};
}
