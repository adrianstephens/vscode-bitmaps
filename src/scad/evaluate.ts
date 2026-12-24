// Evaluates a parsed .scad file. The interpreter executes what OpenSCAD's language demands -- variables, module
// instantiation, for/if/let/children -- into a tree of nodes, each a built-in with its arguments as values and what they
// mean (CsgShape). That tree is all it makes, and the .csg text written from it: what is drawn is built from the tree by
// each back end -- the field of sdf.ts (field.ts) and View Solids' solids (solids.ts).
import {
	parse, getLoc, IfElseModuleInstantiation,
	type SourceFile, type Assignment, type Expr, type LocalScope as Scope,
	ModuleInstantiation as Inst, type UserModule, type FunctionDefinition
} from './parser';
import { Texture, INTERPOLATIONS, type Interpolation, type Resolver } from './fnsurface';
import type { SyncFiles } from '../filereader';
import { random, colors } from '@isopodlabs/utilities';
import * as bitmap from '@isopodlabs/binary_bitmaps';
import * as meshes from '@isopodlabs/binary_meshes';
import * as path from 'path';
import type { TextPos } from '@isopodlabs/tison';
import { float2, float3, float3x3, float3x4, float2x3, safeNormalise } from '@isopodlabs/maths/vector';
import { curveVertex, ON_BEGIN, ON_CURVE, OFF_BEZ3 } from '@isopodlabs/planar';
import * as dwg from '@isopodlabs/dwg';

export const extension = (full: string) => path.extname(full).toLowerCase();

export interface Warner { warn(message: string): void; }

export class Ctx implements Warner {
	private seen = new Map<string, number>();

	warn(message: string) {
		this.seen.set(message, (this.seen.get(message) ?? 0) + 1);
	}

	get warnings(): string[] {
		return [...this.seen].map(([message, count]) => count > 1 ? `${message} (x${count})` : message);
	}

	children	= [] as { scope: Scope, env: Env }[];
	// user-defined modules currently instantiating, outermost first, for $parent_modules/parent_module() -- a
	// builtin module (translate(), difference(), ...) is not one of OpenSCAD's own either, so it is not pushed here
	moduleStack	= [] as string[];
	constructor(public files: SyncFiles, public filename: string) {}

	// What `reader` makes of the file a call names, found as OpenSCAD finds it (beside the file the call is written in,
	// then the library path); undefined, reported, when it cannot be. The result is shared by every call and every
	// evaluation that names the file under `key`, so the reader is to make only what the bytes say (see FileReader),
	// and a format it does not read is for it to throw on.
	openFile<T>(module: string, written: string, from: string, key: string, reader: (bytes: Uint8Array)=>T | Promise<T>): T | undefined {
		const full = this.files ? this.files.resolve(written, path.dirname(from)) : written;
		if (!full) {
			this.warn(`${module}(): '${written}' was not found`);
			return undefined;
		}
		try {
			return this.files.read(full, key, reader);
		} catch (error: any) {
			this.warn(`${module}(): '${written}' could not be read (${error?.message ?? String(error)})`);
			return undefined;
		}
	}

}
const rad		= (deg: number) => deg * Math.PI / 180;
const deg		= (rad: number) => rad * 180 / Math.PI;
const affine	= (m: float3x3) => m.to3x4();
const scaling	= (v: float3) => affine(float3.scale(v));
const atan2Degrees = (y: number, x: number) => deg(Math.atan2(y, x));

// OpenSCAD's rotate([x, y, z]) turns about x first, then y, then z
function rotation({x, y, z}: float3) {
	return affine(float3.rotateZ(rad(z)).matmul(float3.rotateY(rad(y))).matmul(float3.rotateX(rad(x))));
}
// rotate(a, v): a degrees about the axis v
function rotationAxis(angle: number, axis: float3) {
	return affine(float3.rotate(safeNormalise(axis, float3(0, 0, 0)), rad(angle)));
}

// mirror across the plane through the origin with normal v
function mirroring(v: float3) {
	return affine(float3.mirror(safeNormalise(v, float3(0, 0, 0))));
}

//-----------------------------------------------------------------------------
// values
//-----------------------------------------------------------------------------

// What a scad expression evaluates to: a number, a string, a boolean, undef, or a (possibly nested) vector.
// a function literal is the one value that is not data: it can only be called, or compiled by surface_fn()/implicit_fn()
export type Value = number | string | boolean | undefined | Value[] | Closure;


// a function value: `function(x, y) ...`, with what it closes over, or a texture() to be looked up as img(u, v)
export interface Closure {
	closure:	true;
	definition:	FunctionDefinition;
	resolver:	Resolver;
	call:		(env: Env, args: Assignment[]) => Value;
	texture?:	Texture;
}

const isClosure = (v: Value | FunctionDefinition): v is Closure => typeof v === 'object' && v !== null && (v as Closure).closure === true;
const isList	= (v: Value): v is Value[] => Array.isArray(v);

function truthy(v: Value): boolean {
	switch (typeof v) {
		case 'undefined':	return false;
		case 'boolean':		return v;
		case 'number':		return v !== 0;
		case 'string':		return v.length > 0;
		default:			return isClosure(v) || v.length > 0;
	}
}

function num(v: Value, warn?: Warner, what?: string): number | undefined {
	switch (typeof v) {
		case 'number':		return v;
		case 'boolean':		return v ? 1 : 0;
		case 'undefined':	break;
		default:			if (warn) warn.warn(`${what} is not a number`);
	}
	return undefined;
}

function maybe<T>(convert: (v: Value, warn: Warner, what?: string)=> T | undefined) {
	return (v: Value, warn: Warner, what?: string) => v === undefined ? undefined : convert(v, warn, what);
}

// a point of the plane: polygon() takes [x, y], and ignores any third component
function vec2(v: Value, warn: Warner, what?: string): float2 | undefined {
	if (!isList(v))
		return undefined;
	const x = num(v[0], warn, 'a 2d point');
	const y = num(v[1], warn, 'a 2d point');
	if (x !== undefined && y !== undefined)
		return float2(x, y);
	if (warn)
		warn.warn(`${what} is not a 2-vector`);
	return undefined;
}

function vec3(v: Value, warn?: Warner, what?: string): float3 | undefined {
	if (typeof v === 'number')
		return float3(v, v, v);
	if (isList(v)) {
		const n = v.map(x => num(x, warn, what));
		if (n.length >= 3 && n.every(x => x !== undefined))
			return float3(n[0]!, n[1]!, n[2]!);
		if (n.length === 2 && n.every(x => x !== undefined))
			return float3(n[0]!, n[1]!, 0);
	}
	if (warn)
		warn.warn(`${what} is not a 3-vector`);
	return undefined;
}

function show(v: Value): string {
	switch (typeof v) {
		case 'undefined':	return 'undef';
		case 'string':		return JSON.stringify(v);
		case 'number':		return String(v);
		case 'boolean': 	return v ? 'true' : 'false';
		default:			return isClosure(v) ? 'function' : `[${v.map(show).join(', ')}]`;
	}
}

//-----------------------------------------------------------------------------
// arguments
//-----------------------------------------------------------------------------

// the positional arguments of an instantiation, in order
const positional	= (args: Assignment[]) => args.filter(a => !a.name);
const named			= (args: Assignment[], name: string) => args.find(a => a.name === name);

const argGetter = (args: Assignment[], env: Env) => {
	const ctx	= env.ctx;
	const p		= positional(args);
	// each argument is worked out once, however often it is read (the .csg text and the shape both read them, and rands() must agree)
	const known	= new Map<Expr, Value>();
	const eva	= (e: Expr|undefined) => {
		if (!e)
			return env.evalExpr(e);
		if (!known.has(e))
			known.set(e, env.evalExpr(e));
		return known.get(e);
	};
	const get	= (name: string, index = -1) => {
		const byName = named(args, name);
		return byName ? eva(byName.expr) : index >= 0 && index < p.length ? eva(p[index].expr) : undefined;
	};

	return {
		positional: p,
		env,
		ctx,
		raw:		args,
		eval:		eva,
		filename:	() => getLoc(args[0]?.expr)?.source.name ?? ctx.filename,
		warn:		(w: string) => ctx.warn(w),
		get,

		num: (name: string, index = -1) => {
			const v = get(name, index);
			return v === undefined ? undefined : num(v, ctx, `the '${name}' argument`);
		},
		vec3: (name: string, index = -1) => {
			const v = get(name, index);
			return v === undefined ? undefined : vec3(v, ctx, `the '${name}' argument`);
		},
		vec2: (name: string, index = -1) => {
			return vec2(get(name, index), ctx);
		},
		bool: (name: string, index = -1) => {
			const v = get(name, index);
			return v === undefined ? undefined : truthy(v);
		},
		str: (name: string, index = -1) => {
			const v = get(name, index);
			return typeof v === 'string' ? v : '';
		},
		enum: <T extends string>(name: string, index: number, values: T[]): T => {
			const v = get(name, index);
			if (v === undefined)
				return values[0];
			if (values.every(i => i !== v)) {
				ctx.warn(`unrecognised ${name} (${JSON.stringify(v)}), using "${values[0]}"`);
				return values[0];
			}
			return v as T;
		},
		special: (name: string) => {
			const byName = named(args, name);
			return byName ? eva(byName.expr) : env.get(name);
		},
		arity:			(name: string, count: number) => {
			const extra = p.length - count;
			if (extra > 0)
				ctx.warn(`${name}() takes ${count} argument${count === 1 ? '' : 's'}, so ${extra} of them ${extra === 1 ? 'is' : 'are'} ignored`);
		}

	}
}
type argGetter = ReturnType<typeof argGetter>;

// let()'s bindings are sequential (let* in Scheme terms, not the order-independent style a module/file scope's
// variables use): each one sees every binding before it in the same let(), so it evaluates each expression in
// `target` itself -- which accumulates them one at a time -- rather than in the outer `env` a plain module-call
// argument list would use, where the arguments cannot see each other at all.
function bindArguments(args: Assignment[], target: Env) {
	for (const a of args)
		if (a.name)
			target.values.set(a.name, target.evalExpr(a.expr));
}


// The surface the `$` variables ask for here, where they ask for any. OpenSCAD ignores them, and this viewer reads them exactly
// the way it reads $fn -- including their dynamic scope, so a module can set one and everything it instantiates sees it. That is
// what keeps a file that uses them a valid scad file, which a material() module of our own would not be.
export interface Ambient { specular?: number, roughness?: number, ior?: number, metallic?: number, translucency?: number }

function ambientOf(env: Env): Ambient | undefined {
	const number	= (name: string) => num(env.get(name), env.ctx, name);
	const given		= Object.entries({
		specular:	number('$specular'),
		roughness:	number('$roughness'),
		ior:		number('$ior') ?? number('$refractive_index'),
		metallic:	number('$metallic'),
		translucency: number('$translucency'),
	}).filter(([, v]) => v !== undefined);
	return given.length ? Object.fromEntries(given) : undefined;
}

function getColor(c: Value, alpha: number | undefined, warn: Warner) {
	let rgba: [number, number, number, number] | undefined;
	if (c === undefined) {
		warn.warn('a color() with no colour, so it tints nothing');
		
	} else if (typeof c === 'string') {
		rgba = colors.lookupColor(c);
		if (!rgba) {
			warn.warn(c.toLowerCase().startsWith('xkcd:')
				? 'an xkcd: colour name, which this viewer does not carry over'
				: `a colour name or hex value it does not know: '${c}'`);
		}
	} else if (isList(c)) {
		rgba = [1, 1, 1, 1];
		for (let i = 0; i < Math.min(4, c.length); i++)
			rgba[i] = num(c[i], warn, 'a component of a color()') ?? 0;
		if (rgba.some(v => v < 0 || v > 1))
			warn.warn('a color() component outside 0..1');
	} else {
		warn.warn('a color() whose colour is neither a name nor a vector');
	}

	if (rgba && alpha !== undefined) {
		if (alpha < 0 || alpha > 1)
			warn.warn('a color() alpha outside 0..1');
		rgba[3] = alpha;
	}
	return rgba;
}

// Walks a for's nested ranges (`for (i = a, j = b)` nests as `for (i = a) for (j = b)`, so a later range may read
// an earlier loop variable, and the whole nest shares one iteration cap rather than each level getting its own),
// calling leaf(innerEnv) once fully bound for each iteration: the interpreter's for and intersection_for.
function forEachIteration(args: argGetter, leaf: (inner: Env) => void) {
	let count = 0, truncated = false;
	const recurse = (i: number, inner: Env) => {
		if (count >= 10000) {
			truncated = true;
		} else if (i >= args.raw.length) {
			count++;
			leaf(inner);
		} else {
			const loop	= args.raw[i];
			const range	= inner.evalExpr(loop.expr);
			for (const value of isList(range) ? range : [range]) {
				const next = new Env(inner);
				next.values.set(loop.name || 'i', value);
				recurse(i + 1, next);
				if (truncated)
					return;
			}
		}
	};
	if (args.raw.length > 0)
		recurse(0, args.env);
	if (truncated)
		args.warn('a for loop with more than 10000 iterations, which is cut short');
}

//-----------------------------------------------------------------------------
// curves
//-----------------------------------------------------------------------------
// A run of curve vertices from a begin to an end, as the curve format has them (see curveVertex): the first vertex
// begins it, the last is on the curve, and between are lines' on-curve points and cubics' two off-curve points.
export type Curve = curveVertex[];

// Curves joined at their ends into outlines, as DxfData joins them: ends are snapped to a grid (to an occupied
// neighbouring cell if there is one, which is how nearly-meeting ends meet), open paths are walked from their loose
// ends first, and whatever is left forms closed loops. A closed loop does not repeat its first point, as the format
// closes a contour itself.
export function joinCurves(curves: Curve[], GRID = 0.0009765625): {curve: Curve, closed: boolean}[] {
	const cells = new Map<string, number[]>();
	const snap	= (p: {x: number, y: number}) => {
		let ix = Math.round(p.x / GRID), iy = Math.round(p.y / GRID);
		if (!cells.has(`${ix},${iy}`)) {
			let best = 10;
			for (let jx = ix - 1; jx <= ix + 1; jx++)
				for (let jy = iy - 1; jy <= iy + 1; jy++)
					if (cells.has(`${jx},${jy}`) && Math.abs(ix - jx) + Math.abs(iy - jy) < best) {
						best = Math.abs(ix - jx) + Math.abs(iy - jy);
						[ix, iy] = [jx, jy];
					}
		}
		return {key: `${ix},${iy}`, at: float2(ix * GRID, iy * GRID)};
	};

	const lines = curves.filter(c => c.length >= 2).map((curve, i) => {
		const ends = [snap(curve[0]), snap(curve[curve.length - 1])];
		for (const e of ends)
			cells.set(e.key, [...cells.get(e.key) ?? [], i]);
		return {curve, ends};
	});

	const done = new Array<boolean>(lines.length).fill(false);
	// the curve of `line`, from its end `from`, with both its ends where they snapped to
	const oriented = (line: number, from: number) => {
		const {curve, ends} = lines[line];
		const out = curve.slice();
		if (from !== 0)
			out.reverse();
		out[0]				= curveVertex(ends[from].at.x, ends[from].at.y, ON_BEGIN);
		out[out.length - 1] = curveVertex(ends[1 - from].at.x, ends[1 - from].at.y, ON_CURVE);
		return out;
	};
	const walk = (line: number, from: number, closed: boolean) => {
		const out = oriented(line, from);
		for (let l: number | undefined = line, f = from; ; ) {
			const end: {key: string, at: float2} = lines[l].ends[1 - f];
			done[l] = true;
			const next: number | undefined = cells.get(end.key)!.find(k => !done[k]);
			if (next === undefined)
				break;
			f = lines[next].ends[0].key === end.key ? 0 : 1;
			out.push(...oriented(next, f).slice(1));
			l = next;
		}
		if (closed)
			out.pop();
		return {curve: out, closed};
	};

	const paths: {curve: Curve, closed: boolean}[] = [];
	// an open path starts at an end no other line shares, and which is not its own other end
	for (let again = true; again; ) {
		again = false;
		for (let i = 0; i < lines.length && !again; i++)
			for (let j = 0; j < 2 && !done[i] && !again; j++)
				if (lines[i].ends[0].key !== lines[i].ends[1].key && cells.get(lines[i].ends[j].key)!.every(k => k === i || done[k])) {
					paths.push(walk(i, j, false));
					again = true;
				}
	}

	lines.forEach((_, i) => {
		if (!done[i])
			paths.push(walk(i, 0, true));
	});
	return paths;
}

function loadDXF(module: string, args: argGetter) {
	const written = args.str('file');
	if (typeof written !== 'string') {
		args.warn(`${module}() without a file name`);
		return undefined;
	}
	return args.ctx.openFile(module, written, args.filename(), 'dxf', bytes => {
		const model = meshes.DXF.read(bytes);
		return model.extras.document as dwg.DXF;
	});
}

// dxf_dim(): the measurement of the DIMENSION of that name (the first, without one), worked out from its points as
// OpenSCAD's dxfdim.cc does
function dxfDim(args: argGetter): Value {
	const doc	= loadDXF('dxf_dim', args);
	if (!doc)
		return undefined;

	const name	= args.str('name');
	const layer = args.str('layer');

	const dim = doc.entities.filter(e => e instanceof dwg.Dimension).find(e => (!layer || e.layer === layer) && (!name || name === (e.user_text ?? '')));
	if (!dim) {
		args.warn(`dxf_dim(): no dimension '${name}'`);
		return undefined;
	}

	const origin	= args.vec2('origin') ?? float2(0, 0);
	const scale		= args.num('scale') ?? 1;
	const at		= (p?: dwg.Vec2) => p ? float2((p.x - origin.x) * scale, (p.y - origin.y) * scale) : float2(0, 0);

	const lines		= dim instanceof dwg.DRW_DIMENSION_LINEAR || dim instanceof dwg.DRW_DIMENSION_ALIGNED || dim instanceof dwg.DRW_DIMENSION_ORDINATE;
	const angular	= dim instanceof dwg.DRW_DIMENSION_ANG_LN2 || dim instanceof dwg.DRW_DIMENSION_ANG_PT3;
	const defpoint	= at(lines || angular || dim instanceof dwg.DRW_DIMENSION_RADIUS || dim instanceof dwg.DRW_DIMENSION_DIAMETER ? dim.defpoint : undefined);
	const def1		= at(lines || angular ? dim.def1 : undefined);
	const def2		= at(lines || angular ? dim.def2 : undefined);
	const centre	= at(angular ? dim.centrePoint : dim instanceof dwg.DRW_DIMENSION_RADIUS || dim instanceof dwg.DRW_DIMENSION_DIAMETER ? dim.circlePoint : undefined);
	const angle		= deg(dim instanceof dwg.DRW_DIMENSION_LINEAR ? dim.angle : 0);

	const dx = def2.x - def1.x, dy = def2.y - def1.y;
	switch (dim.tflags & 7) {
		case 0:	return Math.abs(dx * Math.cos(angle * Math.PI / 180) + dy * Math.sin(angle * Math.PI / 180));
		case 1:	return Math.hypot(dx, dy);
		// as dxfdim.cc has it, x before y
		case 2:	return Math.abs(atan2Degrees(defpoint.x - centre.x, defpoint.y - centre.y) - atan2Degrees(dx, dy));
		case 3: case 4:	return Math.hypot(centre.x - defpoint.x, centre.y - defpoint.y);
		case 6:	return dim.tflags & 64 ? def1.x : def1.y;
	}
	args.warn(`dxf_dim(): dimension '${name}' is of a type OpenSCAD does not measure`);
	return undefined;
}

// What a drawing's entity amounts to as curves, each point carried through `mat` (the placement of the entity's own
// space in the result's, so a block's entities compose the INSERT's into it). An arc or an ellipse is cubic pieces of
// at most an eighth of a turn -- exact to a millionth of its size, and exact under any `mat`, a shear or an unequal
// scale included. An entity OpenSCAD cannot draw is reported through `warn`, when there is one.
export function dxfRender(doc: dwg.DXF, e: dwg.Obj, curves: Curve[], mat: float2x3, warn?: (message: string) => void, depth = 0) {
	const to2	= (p: {x: number, y: number}) => mat.mulPos(float2(p.x, p.y));
	const vert	= (p: float2, flags: number) => curveVertex(p.x, p.y, flags);

	// the ellipse centre + major cos(t) + minor sin(t), from t = from over `sweep` radians
	const ellipse = (centre: float2, major: float2, minor: float2, from: number, sweep: number) => {
		const at	= (t: number) => centre.add(major.scale(Math.cos(t))).add(minor.scale(Math.sin(t)));
		const slope	= (t: number) => minor.scale(Math.cos(t)).sub(major.scale(Math.sin(t)));
		const n		= Math.max(1, Math.ceil(Math.abs(sweep) / (Math.PI / 4) - 1e-9));
		const step	= sweep / n, k = 4 / 3 * Math.tan(step / 4);
		const curve: Curve = [vert(mat.mulPos(at(from)), ON_BEGIN)];
		for (let i = 0; i < n; i++) {
			const t0 = from + step * i, t1 = t0 + step;
			curve.push(
				vert(mat.mulPos(at(t0).add(slope(t0).scale(k))), OFF_BEZ3),
				vert(mat.mulPos(at(t1).sub(slope(t1).scale(k))), OFF_BEZ3),
				vert(mat.mulPos(at(t1)), ON_CURVE),
			);
		}
		curves.push(curve);
	};

	if (e instanceof dwg.DRW_LINE) {
		curves.push([vert(to2(e.point1), ON_BEGIN), vert(to2(e.point2), ON_CURVE)]);

	} else if (e instanceof dwg.DRW_LWPOLYLINE) {
		const verts = e.vertlist.map(to2);
		if (e.closed && verts.length > 1)
			verts.push(verts[0]);
		curves.push(verts.map((p, i) => vert(p, i ? ON_CURVE : ON_BEGIN)));

	} else if (e instanceof dwg.DRW_ARC) {
		let end = e.angle1;
		while (e.angle0 > end)
			end += 2 * Math.PI;
		const r = e.radius;
		ellipse(float2(e.centre.x, e.centre.y), float2(r, 0), float2(0, r), e.angle0, end - e.angle0);

	} else if (e instanceof dwg.DRW_CIRCLE) {
		const r = e.radius;
		ellipse(float2(e.centre.x, e.centre.y), float2(r, 0), float2(0, r), 0, 2 * Math.PI);

	} else if (e instanceof dwg.DRW_ELLIPSE) {
		let end = e.angle1;
		while (e.angle0 > end)
			end += 2 * Math.PI;
		// point2 is the major axis from the centre, and ratio the minor's share of it
		const major = float2(e.point2.x, e.point2.y);
		ellipse(float2(e.point1.x, e.point1.y), major, float2(-major.y, major.x).scale(e.ratio), e.angle0, end - e.angle0);

	} else if (e instanceof dwg.DRW_INSERT) {
		const block = doc.blocks.get(e.block_name ?? '');
		// a block drawn inside itself would never end; OpenSCAD cannot see one, as it reads blocks in file order
		if (!block || depth > 32)
			return;

		const a		= e.angle, s = e.scale;
		const inner = mat.mulAffine(float2x3(
			float2(Math.cos(a) * s.x, Math.sin(a) * s.x),
			float2(-Math.sin(a) * s.y, Math.cos(a) * s.y),
			float2(e.base_point.x, e.base_point.y)
		));
		for (const b of block.entities)
			dxfRender(doc, b, curves, inner, warn, depth + 1);

	} else if (warn && !/^DRW_(DIM|TEXT|MTEXT|POINT)/.test(e.constructor.name)) {
		warn(`import(): a ${e.constructor.name.replace(/^DRW_/, '')} in the drawing, which is not drawn`);
	}
}

// dxf_cross(): where the first two single lines of the layer cross
function dxfCross(args: argGetter): Value {
	const doc	= loadDXF('dxf_cross', args);
	if (!doc)
		return undefined;

	const pieces: Curve[] = [];

	const origin	= args.vec2('origin') ?? float2(0, 0);
	const scale		= args.num('scale') ?? 1;
	const top		= float2x3(float2(scale, 0), float2(0, scale), origin.scale(-scale));
	const layer		= args.str('layer');

	for (const e of doc.entities.filter(e => !layer || (e instanceof dwg.Entity && e.layer === layer)))
		dxfRender(doc, e, pieces, top);

	// the lines that stand alone
	const [a, b]	= joinCurves(pieces).filter(p => !p.closed && p.curve.length === 2).map(p => p.curve.map(v => float2(v.x, v.y)));
	const dem		= b && (b[1].y - b[0].y) * (a[1].x - a[0].x) - (b[1].x - b[0].x) * (a[1].y - a[0].y);
	if (!dem) {
		args.warn('dxf_cross(): no two lines that cross');
		return undefined;
	}
	const ua = ((b[1].x - b[0].x) * (a[0].y - b[0].y) - (b[1].y - b[0].y) * (a[0].x - b[0].x)) / dem;
	return [a[0].x + ua * (a[1].x - a[0].x), a[0].y + ua * (a[1].y - a[0].y)];
}

//-----------------------------------------------------------------------------
// expressions
//-----------------------------------------------------------------------------

function numerical(args: argGetter, fn: (...a: number[]) => number, what: string) {
	const numbers = args.raw.map(a => num(args.eval(a.expr), args, what));
	if (numbers.some(n => n === undefined))
		return undefined;
	return fn(...(numbers as number[]));
}

// rands() with no seed goes on from wherever the last call left the generator, as OpenSCAD's one shared engine does;
// with a seed it starts again from that seed, so a seeded call always gives the same numbers
// rands(min, max, count, seed), reproducing OpenSCAD's own numbers for a given seed so a file that seeds it -- to get
// the same tree, or the same scatter, every time -- draws the same thing here. OpenSCAD (core/builtin_functions.cc)
// seeds a std::mt19937 (random.MT19937) with a hash of the seed number, and draws through std::uniform_real_distribution<double>.

// Python's numeric hash of a float, taken modulo 2^31 - 1, as OpenSCAD's hash_floating_point does (geometry/linalg.cc),
// then cast to the 32-bit seed. Two seeds that are close as numbers (1 and 1.0000001) land far apart.
export function seedOf(v: number): number {
	const BITS = 31, MODULUS = 0x7fffffff;
	if (!Number.isFinite(v))
		return Number.isNaN(v) ? 0 : (v > 0 ? 314159 : -314159) >>> 0;
	let sign = 1, e = 0, m = Math.abs(v);
	if (v < 0)
		sign = -1;
	if (m !== 0) {			// frexp: m in [0.5, 1), v = m * 2^e
		e = Math.floor(Math.log2(m)) + 1;
		m = m / 2 ** e;
		if (m >= 1) { m /= 2; e++; }
		if (m < 0.5) { m *= 2; e--; }
	}
	let x = 0;
	while (m) {
		x = (((x << 28) & MODULUS) | (x >>> (BITS - 28))) >>> 0;
		m *= 268435456;				// 2^28
		e -= 28;
		const y = Math.floor(m);
		m -= y;
		x += y;
		if (x >= MODULUS)
			x -= MODULUS;
	}
	e = e >= 0 ? e % BITS : BITS - 1 - ((-1 - e) % BITS);
	x = (((x << e) & MODULUS) | (x >>> (BITS - e))) >>> 0;
	return (x * sign) >>> 0;
}

let sharedRng: random.MT19937 | undefined;

const builtin_functions: Record<string, (args: argGetter) => Value> = {
	// texture("file.png", repeat = true, interpolate = "linear", size = undef): an image as a function of (u, v), each 0..1
	// across it with v up the image, that gives [r, g, b, a] there between the pixels' centres -- beyond 0..1 the image
	// repeats, or holds its edges; "smooth" or "cubic" read between the pixels with a cubic instead (see Texture). It is
	// called as any function value is, and inside a colour, surface or displace() function the shader reads the image itself.
	// size resamples it as it is read, so only that many pixels are kept, looked up and put in the shader: a number is the
	// longest side (an image already that small is left alone), [w, h] the pixels across and up, either undef for the
	// image's own proportion.
	texture: (args) => {
		const written = args.get('file', 0);
		if (typeof written !== 'string') {
			args.warn('texture() without a file name');
			return undefined;
		}
		const textures = args.ctx.openFile('texture', written, args.filename(), 'texture', async bytes => {
			let format: {load(a: Uint8Array): bitmap.Image | Promise<bitmap.Image>} | undefined;
			switch (extension(written)) {
				case '.png':	format = bitmap.PNG; break;
				case '.jpg':
				case '.jpeg':	format = bitmap.JPEG; break;
				case '.bmp':	format = bitmap.BMP; break;
				default:		throw new Error('not an image texture() reads (png, jpeg or bmp)');
			}
			const image = await (await format.load(bytes)).getPixels({plane: 'RGBA', array: Float32Array});
			// one Texture for each way of reading it, so that one used twice is one lookup and one copy in the shader, and
			// one set of pixels for each size
			const sized = new Map<string, Float32Array>(), made = new Map<string, Texture>();
			return {width: image.width, height: image.height, make: (repeat: boolean, interpolate: Interpolation, w: number, h: number) => {
				const key = `${repeat}:${interpolate}:${w}x${h}`;
				let t = made.get(key);
				if (!t) {
					let rgba = sized.get(`${w}x${h}`);
					if (!rgba) {
						// rows from the bottom up, so v runs up the image as y does up a surface()
						const pixels = bitmap.resample(image, w, h).pixels as Float32Array, row = w * 4;
						rgba = new Float32Array(w * h * 4);
						for (let j = 0; j < h; j++)
							rgba.set(pixels.subarray((h - 1 - j) * row, (h - j) * row), j * row);
						sized.set(`${w}x${h}`, rgba);
					}
					made.set(key, t = new Texture(w, h, rgba, repeat, interpolate));
				}
				return t;
			}};
		});
		if (!textures)
			return undefined;
		let interpolate = args.get('interpolate') ?? 'linear';
		if (!INTERPOLATIONS.includes(interpolate as Interpolation)) {
			args.warn(`texture()'s interpolate is one of ${INTERPOLATIONS.map(i => `"${i}"`).join(', ')}`);
			interpolate = 'linear';
		}
		const {width, height} = textures;
		let w = width, h = height;
		const size = args.get('size');
		const whole = (n: Value) => typeof n === 'number' && Number.isFinite(n) && Math.round(n) >= 1;
		if (whole(size)) {
			const scale = Math.min(1, Math.round(size as number) / Math.max(width, height));
			w = Math.max(1, Math.round(width * scale));
			h = Math.max(1, Math.round(height * scale));
		} else if (isList(size) && size.length === 2 && size.every(n => n === undefined || whole(n)) && size.some(n => n !== undefined)) {
			const [sw, sh] = size as (number | undefined)[];
			w = sw !== undefined ? Math.round(sw) : Math.max(1, Math.round(width * sh! / height));
			h = sh !== undefined ? Math.round(sh) : Math.max(1, Math.round(height * sw! / width));
		} else if (size !== undefined) {
			args.warn('texture()\'s size is the longest side, or [width, height] with either undef, in whole pixels');
		}
		const tex = textures.make(args.bool('repeat') ?? true, interpolate as Interpolation, w, h);
		const ident = (name: string): Expr => ({type: 'identifier', name} as Expr);
		return {
			closure:	true,
			texture:	tex,
			// what it is as a function, for the compiler: function(u, v) texture(u, v), that name meaning this image
			definition:	{parameters: [{name: 'u'}, {name: 'v'}], expr: {type: 'call', callee: ident('texture'), arguments: [{name: '', expr: ident('u')}, {name: '', expr: ident('v')}]} as Expr},
			resolver:	{get: () => undefined, findFunction: name => name === 'texture' ? tex : undefined},
			call: (env, call) => {
				const pos = positional(call).map(a => env.evalExpr(a.expr));
				const uv = pos.length === 1 && isList(pos[0]) ? pos[0] : pos;
				const u = num(uv[0], args.ctx, 'the u of a texture'), v = num(uv[1], args.ctx, 'the v of a texture');
				return u === undefined || v === undefined ? undefined : tex.at(u, v);
			},
		};
	},
	rands:		(args) => {
		const a = args.raw.map(x => args.eval(x.expr));
		if (a.length < 3 || a.length > 4 || a.some(v => typeof v !== 'number')) {
			args.warn('rands() takes (min, max, count) or (min, max, count, seed), all numbers');
			return undefined;
		}
		let [min, max] = a as number[];
		const huge = Number.MAX_VALUE / 2;
		if (!Number.isFinite(min)) { args.warn('rands() range min cannot be infinite'); min = -huge; }
		if (!Number.isFinite(max)) { args.warn('rands() range max cannot be infinite'); max = huge; }
		if (max < min)
			[min, max] = [max, min];
		const wanted = Math.abs(a[2] as number);
		if (!Number.isFinite(wanted)) {
			args.warn('rands() cannot create an infinite number of results');
			return [];
		}
		const count = Math.min(Math.floor(wanted), 10_000_000);
		if (a.length === 4)
			sharedRng = new random.MT19937(seedOf(a[3] as number));
		sharedRng ??= new random.MT19937((Date.now() ^ (Math.random() * 0x100000000)) >>> 0);
		const rng = sharedRng;
		return Array.from({length: count}, () => min >= max ? min : rng.uniform(min, max));
	},
	len:		(args) => {
		const v = args.eval(args.raw[0].expr);
		return isList(v) ? v.length : num(v, args, 'len');
	},
	concat:		(args) => {
		const out: Value[] = [];
		for (const a of args.raw) {
			const v = args.eval(a.expr);
			if (isList(v))
				out.push(...v);
			else if (v !== undefined)
				out.push(v);
		}
		return out;
	},
	// a string is used as it is; anything else (a number, a vector, which quotes the strings inside it) is shown as echo shows it
	str:		(args) => args.raw.map(a => { const v = args.eval(a.expr); return typeof v === 'string' ? v : show(v); }).join(''),
	norm:	(args) => {
		const v = vec3(args.eval(args.raw[0]?.expr), args, 'norm()');
		return v ? v.len() : undefined;
	},
	dot:		(args) => {
		const a = vec3(args.eval(args.raw[0]?.expr), args, 'dot()');
		const b = vec3(args.eval(args.raw[1]?.expr), args, 'dot()');
		return a && b ? a.dot(b) : undefined;
	},
	dxf_dim:	(args) => dxfDim(args),
	dxf_cross:	(args) => dxfCross(args),
	cross:		(args) => {
		const x = args.eval(args.raw[0]?.expr), y = args.eval(args.raw[1]?.expr);
		// two 2-D vectors give their cross product's z alone, a number, as OpenSCAD's own cross() does -- the
		// signed area the shoelace formula sums
		if (isList(x) && isList(y) && x.length === 2 && y.length === 2) {
			const [ax, ay, bx, by] = [x[0], x[1], y[0], y[1]].map(v => num(v, args, 'cross'));
			return ax === undefined || ay === undefined || bx === undefined || by === undefined ? undefined : ax * by - ay * bx;
		}
		const a = vec3(x, args, 'cross');
		const b = vec3(y, args, 'cross');
		if (!a || !b)
			return undefined;
		const c = a.cross(b);
		return [c.x, c.y, c.z];
	},
	is_undef:	(args) => args.eval(args.raw[0]?.expr) === undefined,
	is_num:		(args) => typeof args.eval(args.raw[0]?.expr) === 'number',
	is_bool:	(args) => typeof args.eval(args.raw[0]?.expr) === 'boolean',
	is_string:	(args) => typeof args.eval(args.raw[0]?.expr) === 'string',
	is_list:	(args) => isList(args.eval(args.raw[0]?.expr)),

	sqrt:		(args) => numerical(args, Math.sqrt, 'sqrt'),
	abs:		(args) => numerical(args, Math.abs, 'abs'),
	sign:		(args) => numerical(args, Math.sign, 'sign'),
	floor:		(args) => numerical(args, Math.floor, 'floor'),
	ceil:		(args) => numerical(args, Math.ceil, 'ceil'),
	// halves round away from zero, as C's round() (and so OpenSCAD's) does, where Math.round takes -2.5 to -2
	round:		(args) => numerical(args, a => Math.sign(a) * Math.round(Math.abs(a)), 'round'),
	exp:		(args) => numerical(args, Math.exp, 'exp'),
	ln:			(args) => numerical(args, Math.log, 'log'),
	log:		(args) => numerical(args, Math.log, 'log'),

	sin:		(args) => numerical(args, a => Math.sin(rad(a)), 'sin'),
	cos:		(args) => numerical(args, a => Math.cos(rad(a)), 'cos'),
	tan:		(args) => numerical(args, a => Math.tan(rad(a)), 'tan'),
	asin:		(args) => numerical(args, a => deg(Math.asin(a)), 'asin'),
	acos:		(args) => numerical(args, a => deg(Math.acos(a)), 'acos'),
	atan:		(args) => numerical(args, a => deg(Math.atan(a)), 'atan'),
	atan2:		(args) => numerical(args, (y, x) => deg(Math.atan2(y, x)), 'atan2'),
	pow:		(args) => numerical(args, Math.pow, 'pow'),
	min:		(args) => numerical(args, Math.min, 'min'),
	max:		(args) => numerical(args, Math.max, 'max'),

	// parent_module(0) is the immediate caller, so it sits one below the top of the stack -- the top is this call
	// itself, pushed by the interpreter (statement()) before the body (and so this function call) runs. Indexing past either end
	// of the stack is a plain out-of-range array read, which JS already gives back as undefined.
	parent_module: (args) => {
		const n = num(args.eval(args.raw[0]?.expr), args, 'parent_module()');
		return n === undefined ? undefined : args.ctx.moduleStack[args.ctx.moduleStack.length - 2 - Math.floor(n)];
	},
};

// A vector literal's items are not all plain expressions: `for`, `if` and `each` inside `[...]` each contribute zero
// or more values instead of exactly one, and OpenSCAD lets them sit alongside ordinary items (`[1, for (i=...) i, 2]`
// is one vector, not three). This pushes whatever `expr` contributes onto `out`, recursing for the constructs that
// nest -- a `for` inside a `for`, an `if` inside a `for`'s body -- and falling back to a single evalExpr() for
// anything else, which is what an ordinary item is.
function pushComprehension(expr: Expr, env: Env, out: Value[]): void {
	const LIMIT = 100000;
	switch (expr.type) {
		case 'lcfor': {
			// multiple ranges nest, exactly as the module-instantiation `for` statement's do (see case 'for' below):
			// `for (i = a, j = b)` is `for (i = a) for (j = b)`, and a later range may read an earlier variable
			const recurse = (i: number, inner: Env) => {
				if (out.length >= LIMIT)
					return;
				if (i >= expr.args.length) {
					pushComprehension(expr.expr, inner, out);
					return;
				}
				const loop = expr.args[i];
				const range = inner.evalExpr(loop.expr);
				for (const value of isList(range) ? range : [range]) {
					if (out.length >= LIMIT)
						return;
					const next = new Env(inner);
					if (loop.name)
						next.values.set(loop.name, value);
					recurse(i + 1, next);
				}
			};
			recurse(0, env);
			return;
		}
		case 'lcforc': {
			// the C-style form: init once, then test/body/step -- the loop variables are mutated in place (the step
			// reads the value the body saw), not rebound each turn, which is what lets `i = i + 1` mean what it says
			const inner = new Env(env);
			for (const a of expr.args)
				if (a.name)
					inner.values.set(a.name, inner.evalExpr(a.expr));
			let n = 0;
			while (truthy(inner.evalExpr(expr.cond)) && n++ < LIMIT && out.length < LIMIT) {
				pushComprehension(expr.expr, inner, out);
				for (const a of expr.incrargs)
					if (a.name)
						inner.values.set(a.name, inner.evalExpr(a.expr));
			}
			return;
		}
		case 'lcif':
			if (truthy(env.evalExpr(expr.cond)))
				pushComprehension(expr.ifexpr, env, out);
			else if (expr.elseexpr !== undefined)
				pushComprehension(expr.elseexpr, env, out);
			return;
		case 'lceach': {
			// `each` splices a list in rather than nesting it one level deeper; a non-list value is just added, as
			// OpenSCAD's own `each` does for one that turns out not to be a list
			const v = env.evalExpr(expr.expr);
			if (isList(v))
				out.push(...v);
			else if (v !== undefined)
				out.push(v);
			return;
		}
		case 'lcletp': {
			const inner = new Env(env);
			for (const a of expr.args)
				if (a.name)
					inner.values.set(a.name, env.evalExpr(a.expr));
			pushComprehension(expr.expr, inner, out);
			return;
		}
		case 'let': {
			// the parser gives a comprehension's own `let` (`[let (n = 3) for (i = [0:n]) i]`, or one between a `for`
			// and its `if`) as the ordinary let expression, so its body may be a for/if/each that has to be expanded
			// here rather than handed to evalExpr() -- bound sequentially, as the expression form is
			const inner = new Env(env);
			bindArguments(expr.arguments, inner);
			pushComprehension(expr.expr, inner, out);
			return;
		}
		default:
			out.push(env.evalExpr(expr));
	}
}


function eq(l: Value, r: Value): boolean {
	if (isList(l) && isList(r))
		return l.length === r.length && l.every((v, i) => eq(v, r[i]));
	return l === r;
}

function le(l: Value, r: Value, warn: Warner): boolean|undefined {
	const a = num(l, warn, `the left of '<='`), b = num(r, warn, `the right of '<='`);
	return a === undefined || b === undefined ? undefined : a <= b;
}

function binary(op: string, l: Value, r: Value, warn: Warner): Value {
	switch (op) {
		case '==':	return eq(l, r);
		case '!=':	return !eq(l, r);
		case '<':	return !le(r, l, warn);
		case '>':	return !le(l, r, warn);
		case '<=':	return le(l, r, warn);
		case '>=':	return le(r, l, warn);
		// + and - between vectors are componentwise, not concat() -- OpenSCAD has no vector meaning for `+` beyond
		// that. Recursing per component, rather than requiring the elements be numbers, is what makes this the same
		// operation for a matrix (a vector of vectors) with no separate case.
		case '+': case '-': {
			if (isList(l) || isList(r)) {
				if (!isList(l) || !isList(r) || l.length !== r.length) {
					warn.warn(`'${op}' between mismatched vectors`);
					return undefined;
				}
				return l.map((lv, i) => binary(op, lv, r[i], warn));
			}
			break;
		}
		case '*': {
			if (isList(l) && isList(r)) {
				// A "matrix" here is a list of equal-length rows; a plain vector stands in for a single row on the left or a single
				// column on the right, which is what turns OpenSCAD's four shapes of `*` -- vector.vector, matrix*vector,
				// vector*matrix, matrix*matrix -- into one rule: rows of the left against columns of the right. Which sides were
				// plain vectors decides how much of the result to unwrap afterwards: both collapses to a scalar (a dot product),
				// either one collapses that side's dimension of the result down to a flat vector, and neither leaves a matrix.
				const row = (v: Value, what: string): number[] | undefined => {
					if (!isList(v) || v.some(isList)) {
						warn.warn(`'*': ${what} is not a row of numbers`);
						return undefined;
					}
					const out = v.map(x => num(x, warn, "an element of '*'"));
					return out.some(x => x === undefined) ? undefined : out as number[];
				};
				const asRows = (v: Value[], isMatrix: boolean, side: string): number[][] | undefined => {
					const rows = isMatrix ? v.map((x, i) => row(x, `row ${i} of the ${side} of '*'`)) : [row(v, `the ${side} of '*'`)];
					if (rows.some(a => !a))
						return undefined;
					if (!rows.every(a => a!.length === rows[0]!.length)) {
						warn.warn(`'*' with a matrix on the ${side} whose rows are not all the same length`);
						return undefined;
					}
					return rows as number[][];
				};

				const lIsMatrix = l.some(isList), rIsMatrix = r.some(isList);
				const lRows = asRows(l, lIsMatrix, 'left');
				const rRows = asRows(r, rIsMatrix, 'right');
				if (!lRows || !rRows)
					return undefined;

				// r's columns: its rows transposed if it is a matrix, or its one row read as the one column if it is a vector
				const cols: number[][] = rIsMatrix
					? Array.from({length: rRows[0].length}, (_, j) => rRows.map(rr => rr[j]))
					: [rRows[0]];

				if (lRows[0].length !== cols[0].length) {
					warn.warn("'*' between a matrix/vector and one of the wrong size");
					return undefined;
				}
				const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0);
				const out = lRows.map(lr => cols.map(c => dot(lr, c)));

				return !lIsMatrix && !rIsMatrix ? out[0][0]	// vector . vector: a scalar
					: !lIsMatrix ? out[0]					// vector * matrix: one row
					: !rIsMatrix ? out.map(orow => orow[0])	// matrix * vector: one column, flattened
					: out;									// matrix * matrix
			}
			// a number times a vector (either side) scales it componentwise; two lists is linear-algebra `*` -- a dot
			// product, a matrix against a vector, or two matrices -- so `*` is the one operator whose vector form is
			// not just "do it componentwise"
			if (isList(l) || isList(r)) {
				const vec		= isList(l) ? l : r as Value[];
				const scalar	= num(isList(l) ? r : l, warn, "the scalar side of '*'");
				return scalar === undefined ? undefined : vec.map(v => binary('*', v, scalar, warn));
			}
			break;
		}
		// a vector divides only by a number, componentwise; a number divided by a vector is not defined
		case '/': {
			if (isList(l)) {
				const scalar = num(r, warn, "the right of '/'");
				return scalar === undefined ? undefined : l.map(v => binary('/', v, scalar, warn));
			}
			if (isList(r)) {
				warn.warn("a number divided by a vector");
				return undefined;
			}
			break;
		}
	}
	const a = num(l, warn, `the left of '${op}'`), b = num(r, warn, `the right of '${op}'`);
	if (a === undefined || b === undefined)
		return undefined;

	switch (op) {
		case '+': return a + b;
		case '-': return a - b;
		case '*': return a * b;
		case '/': return a / b;
		case '%': return a % b;
		case '^': return Math.pow(a, b);
		case '&': return a & b;
		case '|': return a | b;
		case '<<': return a << b;
		case '>>': return a >> b;
		default:
			warn.warn(`the operator '${op}'`);
			return undefined;
	}
}

//-----------------------------------------------------------------------------
// What a built-in's arguments mean, as OpenSCAD reads them: one reading for every back end -- the SDF builtins below, and the
// CSG tree's shapes, which the .csg export and View Solids (solids.ts) build from
//-----------------------------------------------------------------------------

/** A round shape with a $fn up to this many sides is drawn as the polygon or prism it is; above it, as the round shape */
export const MAX_FACETED_SIDES = 16;

// the sides $fn gives a round shape, or 0 for none
function sidesOf(args: argGetter) {
	const fn = num(args.special('$fn'), args, '$fn') ?? 0;
	return fn >= 3 ? Math.max(3, Math.round(fn)) : 0;
}

// a transform's matrix, and the least factor it scales by (what keeps a distance a bound); undefined if `name` is not one
function transformOf(name: string, args: argGetter): {m: float3x4, scale: number} | undefined {
	switch (name) {
		case 'translate':
			args.arity('translate', 1);
			return {m: float3.translate(args.vec3('v', 0) ?? float3(0, 0, 0)), scale: 1};
		case 'rotate': {
			const first = args.get('a', 0);
			return typeof first === 'number' || typeof first === 'string'
				? {m: rotationAxis(num(first, args, 'rotate()') ?? 0, args.vec3('v', 1) ?? float3(0, 0, 1)), scale: 1}
				: {m: rotation(vec3(first, args, 'rotate()') ?? float3(0, 0, 0)), scale: 1};
		}
		case 'scale': {
			args.arity('scale', 1);
			const v = args.vec3('v', 0) ?? float3(1, 1, 1);
			return {m: scaling(v), scale: Math.min(Math.abs(v.x), Math.abs(v.y), Math.abs(v.z))};
		}
		case 'mirror':
			args.arity('mirror', 1);
			return {m: mirroring(args.vec3('v', 0) ?? float3(1, 0, 0)), scale: 1};
		case 'multmatrix': {
			const rows = args.get('m', 0);
			if (!isList(rows)) {
				args.warn('multmatrix with something other than a matrix');
				return {m: float3x4.identity(), scale: 1};
			}
			const at = (r: number, c: number) => (isList(rows[r]) ? num((rows[r] as Value[])[c], args) : undefined) ?? (r === c ? 1 : 0);
			// OpenSCAD's transforms are affine: the fourth row is ignored
			return {m: float3x4(
				float3(at(0, 0), at(1, 0), at(2, 0)),
				float3(at(0, 1), at(1, 1), at(2, 1)),
				float3(at(0, 2), at(1, 2), at(2, 2)),
				float3(at(0, 3), at(1, 3), at(2, 3)),
			), scale: 1};
		}
	}
}

const cubeOf = (args: argGetter) => ({size: args.vec3('size', 0) ?? float3(1, 1, 1), center: args.bool('center', 1) ?? false});

function sphereOf(args: argGetter) {
	const d = num(args.get('d', 2), args, 'sphere()');
	return {r: d !== undefined ? d / 2 : args.num('r', 0) ?? 1};
}

// The argument rules are OpenSCAD's own (primitives.cc): positionally it is (h, r1, r2, center), and r, d, d1 and d2 can only be
// named. A diameter beats the radius of the same name, r / d set both ends, and r1 / r2 (or d1 / d2) then override one end each --
// so cylinder(40, 1, 1) is a 1-radius mast, and cylinder(10, 5) is a taper from 5 down to the default 1, not a straight cylinder.
function cylinderOf(args: argGetter) {
	const radius = (dName: string, rName: string, position: number): number | undefined => {
		const d = num(args.get(dName), args, `cylinder()'s ${dName}`);
		if (d !== undefined)
			return d / 2;
		return num(position >= 0 ? args.get(rName, position) : args.get(rName), args, `cylinder()'s ${rName}`);
	};
	const r = radius('d', 'r', -1), r1 = radius('d1', 'r1', 1), r2 = radius('d2', 'r2', 2);
	if (r !== undefined && (r1 !== undefined || r2 !== undefined))
		args.warn('a cylinder() given both r or d and r1/r2 or d1/d2, which OpenSCAD calls ambiguous (r1/r2 win for their own end)');
	return {h: args.num('h', 0) ?? 1, r1: r1 ?? r ?? 1, r2: r2 ?? r ?? 1, center: args.bool('center', 3) ?? false};
}

function circleOf(args: argGetter) {
	const d = args.num('d', 2);
	return {r: d !== undefined ? d / 2 : args.num('r', 0) ?? 1};
}

function squareOf(args: argGetter) {
	const v = args.get('size', 0);
	let size: float2;
	if (v === undefined) {
		size = float2(1, 1);
	} else if (typeof v === 'number') {
		size = float2(v, v);
	} else if (isList(v) && v.length >= 2) {
		size = float2(num(v[0], args, "square()'s x") ?? 0, num(v[1], args, "square()'s y") ?? 0);
	} else if (isList(v) && v.length === 1) {
		args.warn('a square() with one size, taken as a square of it');
		size = float2(num(v[0], args, "square()'s size") ?? 0, num(v[0], args, "square()'s size") ?? 0);
	} else {
		args.warn('a square() whose size is neither a number nor a vector, so 1 x 1 is used');
		size = float2(1, 1);
	}
	return {size, center: args.bool('center', 1) ?? false};
}

// points= is the shared vertex pool; paths= is a list of loops of indices into it (a hole is just another loop: polygons fill
// even-odd). Omitting paths= means one loop, the points in the order given. Undefined, said, if it has no usable loop
function polygonOf(args: argGetter): float2[][] | undefined {
	const points: float2[] = [];
	const v = args.get('points', 0);
	if (isList(v)) {
		for (const p of v) {
			const q = vec2(p, args);
			if (!q)
				break;
			points.push(q);
		}
	}
	if (points.length < 3) {
		args.warn('a polygon() with fewer than three readable points, so nothing is drawn');
		return undefined;
	}
	const pathsArg = args.get('paths', 1);
	if (!isList(pathsArg) || pathsArg.length === 0)
		return [points];
	const paths: float2[][] = [];
	for (const path of pathsArg) {
		if (!isList(path))
			continue;
		const loop: float2[] = [];
		for (const idx of path) {
			const i = num(idx, args, "polygon()'s path index");
			if (i === undefined || i < 0 || i >= points.length)
				continue;
			loop.push(points[Math.round(i)]);
		}
		if (loop.length >= 3)
			paths.push(loop);
	}
	if (paths.length === 0) {
		args.warn('a polygon() whose paths described no usable loop, so nothing is drawn');
		return undefined;
	}
	return paths;
}

// a polygon's loops each turned to hold what the even-odd fill gives on its left: an outline anticlockwise, a hole in it
// clockwise, a loop in that hole anticlockwise again (loops with no area are dropped)
function orientedLoops(loops: float2[][]): float2[][] {
	const area = (l: float2[]) => l.reduce((sum, p, i) => sum + p.cross(l[(i + 1) % l.length]), 0) / 2;
	const inside = (q: float2, l: float2[]) => {
		let w = false;
		l.forEach((p, i) => {
			const r = l[(i + 1) % l.length];
			if ((p.y > q.y) !== (r.y > q.y) && q.x < p.x + (q.y - p.y) * (r.x - p.x) / (r.y - p.y))
				w = !w;
		});
		return w;
	};
	const kept = loops.filter(l => area(l));
	return kept.map((l, i) => {
		const depth = kept.filter((other, j) => j !== i && inside(l[0], other)).length;
		return (area(l) > 0) === (depth % 2 === 0) ? l : [...l].reverse();
	});
}

// points and faces as given (each face clockwise seen from outside, as OpenSCAD has them); undefined, said, if unreadable
function polyhedronOf(args: argGetter): {points: float3[], faces: number[][]} | undefined {
	const points0	= args.get('points', 0);
	const faces0	= args.get('faces', 1);
	if (!isList(points0) || !isList(faces0)) {
		args.warn('polyhedron without readable points and faces');
		return undefined;
	}
	const points: float3[] = [];
	for (const p of points0) {
		const point = vec3(p, args, 'a polyhedron point');
		if (!point)
			break;
		points.push(point);
	}
	const faces: number[][] = [];
	for (const face of faces0) {
		if (!isList(face))
			break;
		faces.push(face.map(x => (typeof x === 'number' ? Math.round(x) : NaN)));
	}
	return {points, faces};
}

// offset(r) grows round; offset(delta) mitres (chamfered if asked). r is the first positional argument or the named 'r'; delta
// is named only, since OpenSCAD parses the signature as offset(r) with delta as a separate name
function offsetOf(args: argGetter) {
	const r = args.num('r', 0), delta = args.num('delta');
	if (r !== undefined && delta !== undefined)
		args.warn('an offset() given both r and delta, which OpenSCAD resolves to r');
	return {r, delta, chamfer: args.bool('chamfer', 2) ?? false};
}

function extrudeOf(args: argGetter) {
	const s = args.get('scale', 5);
	const scale = typeof s === 'number' ? float2(s, s) : vec2(s, args, "linear_extrude()'s scale") ?? float2(1, 1);
	return {height: args.num('height', 0) ?? 100, center: args.bool('center', 1) ?? false, twist: args.num('twist', 3) ?? 0, scale, slices: args.num('slices', 4)};
}

// The colour, which is a name, a vector or a function of the point (fn), and the material properties given with it: each named,
// or set by its $ variable for this one call (refractive_index is ior's other name)
function colorOf(args: argGetter) {
	if (args.positional.length > 2)
		args.warn('a color() with more than two positional arguments: the material properties are named');
	// alpha is the second argument, not the first: color([r,g,b,a]) passes its alpha inside `c`
	const c		= args.get('c', 0);
	const alpha	= args.num('alpha', 1);
	const fn	= isClosure(c) ? c : undefined;
	const own	= (name: string) => args.num(name) ?? args.num(`$${name}`);
	return {
		rgba:		fn ? undefined : getColor(c, alpha, args),
		fn, alpha,
		specular:	own('specular'),
		roughness:	own('roughness'),
		metallic:	own('metallic'),
		ior:		own('ior') ?? own('refractive_index'),
		translucency: own('translucency'),
	};
}

// undefined, said, when the text is not a string
function textOf(args: argGetter) {
	const text = args.get('text', 0);
	if (typeof text !== 'string') {
		if (text !== undefined)
			args.warn('a text() whose text is not a string, so nothing is drawn');
		return undefined;
	}
	const spec	= args.str('font', 2);
	const m		= /^(.*?):style=(.*)$/i.exec(spec);
	if (args.get('direction', 6) !== undefined || args.get('language', 7) !== undefined || args.get('script', 8) !== undefined)
		args.warn("a text() with direction=/language=/script=, which this viewer does not use -- left to right, in the font's own default script");
	return {
		text,
		family:		m ? m[1].trim() : spec.trim(),
		style:		m?.[2].trim(),
		size:		args.num('size', 1) ?? 10,
		halign:		args.enum('halign', 3, ['left', 'center']),
		valign:		args.enum('valign', 4, ['baseline', 'top', 'center', 'bottom']),
		spacing:	args.num('spacing', 5) ?? 1,
	};
}

// a file's name is found beside the file the call is written in (`from`); undefined, said, without one
function importOf(args: argGetter) {
	const file = args.get('file', 0) ?? args.get('filename');
	if (typeof file !== 'string') {
		args.warn('import() without a file name');
		return undefined;
	}
	return {
		file,
		from:	args.filename(),
		center:	args.bool('center') ?? false,
		scale:	num(args.get('scale', 4), args, "import()'s scale") ?? 1,
		layer:	args.get('layer', 1) ?? args.get('layername'),
		origin:	args.vec2('origin'),							// (a drawing's)
		id:		args.get('id'),									// (an SVG's)
		dpi:	num(args.get('dpi'), args, "import()'s dpi"),	// (an SVG's)
	};
}

function surfaceOf(args: argGetter) {
	const file = args.get('file', 0);
	if (typeof file !== 'string') {
		args.warn('surface() without a file name');
		return undefined;
	}
	const v = args.get('tiled');
	const t = isList(v)
		? {x: truthy(v[0]), y: v.length > 1 ? truthy(v[1]) : false}
		: {x: truthy(v), y: truthy(v)};
	return {file, from: args.filename(), invert: args.bool('invert') ?? false, tiled: t.x || t.y ? t : undefined, center: args.bool('center', 1) ?? false};
}

function surfaceFnOf(args: argGetter) {
	const f = args.get('f', 0);
	if (!isClosure(f)) {
		args.warn('surface_fn() needs a function: surface_fn(function(x, y) ..., x = [x0, x1], y = [y0, y1])');
		return undefined;
	}
	return {f, x: args.vec2('x') ?? float2(-10, 10), y: args.vec2('y') ?? float2(-10, 10), slope: args.num('slope'), bottom: args.num('bottom'), zmax: args.num('zmax')};
}

function implicitFnOf(args: argGetter) {
	const f = args.get('f', 0);
	if (!isClosure(f)) {
		args.warn('implicit_fn() needs a function: implicit_fn(function(x, y, z) ..., x = [x0, x1], y = [y0, y1], z = [z0, z1])');
		return undefined;
	}
	return {f, x: args.vec2('x') ?? float2(-10, 10), y: args.vec2('y') ?? float2(-10, 10), z: args.vec2('z') ?? float2(-10, 10), lipschitz: args.num('lipschitz')};
}

// (with no function, what is inside is drawn as it is)
function displaceOf(args: argGetter) {
	const f = args.get('f', 0);
	if (!isClosure(f))
		args.warn('displace() needs a function: displace(function(x, y, z) ...)');
	return {f: isClosure(f) ? f : undefined, base: args.bool('base') ?? true, slope: args.num('slope')};
}

// undefined, said, when it is not a bend that can be made
function wrapOf(args: argGetter) {
	const kind	= args.str('kind', 0);
	const r		= args.num('r') ?? (args.num('d') ?? 0) / 2;
	const h		= args.num('h');
	if (kind !== 'cylinder' && kind !== 'sphere')
		args.warn(`wrap(): "${kind}", which is neither "cylinder" nor "sphere"`);
	else if (!(r > 0))
		args.warn(`wrap(): "${kind}" needs a positive r or d`);
	// a sphere's meridian is a half turn of r whatever its grid, so it has no second dimension to give
	else if (h !== undefined && kind === 'sphere')
		args.warn(`wrap(): h, which is the length of a cylinder's axis; a sphere's meridian is pi * r`);
	else if (h !== undefined && !(h > 0))
		args.warn('wrap(): h, which should be a positive length');
	else
		return {kind: kind as 'cylinder' | 'sphere', r, h};
}

// What a node is, from its arguments: every transform a matrix, sizes and radii worked out from their defaults and aliases, a
// polygon's loops turned to hold what they fill on their left, a polyhedron's faces anticlockwise seen from outside. sides is what
// $fn gives a round shape (0 for none). The built-ins that only draw their children, and the interpreter's own groups, have none.
export type CsgShape =
	| {k: 'transform', m: float3x4, scale: number}			// (scale: the least factor it scales by)
	| {k: 'color'} & ReturnType<typeof colorOf>				// (rgba: none for a colour that is a function, or not one)
	| {k: 'cube', size: float3, center: boolean}
	| {k: 'sphere', r: number, sides: number}
	| {k: 'cylinder', h: number, r1: number, r2: number, center: boolean, sides: number}
	| {k: 'circle', r: number, sides: number}
	| {k: 'square', size: float2, center: boolean}
	| {k: 'polygon', loops: float2[][]}
	| {k: 'polyhedron', points: float3[], faces: number[][]}
	| {k: 'offset', d: number, round: boolean, chamfer: boolean}
	| {k: 'linear_extrude', height: number, center: boolean, twist: number, scale: float2, slices?: number}
	| {k: 'rotate_extrude', angle: number}
	| {k: 'projection', cut: boolean}
	| {k: 'text'} & NonNullable<ReturnType<typeof textOf>>
	| {k: 'import'} & NonNullable<ReturnType<typeof importOf>>
	| {k: 'surface'} & NonNullable<ReturnType<typeof surfaceOf>>
	| {k: 'surface_fn'} & NonNullable<ReturnType<typeof surfaceFnOf>>
	| {k: 'implicit_fn'} & NonNullable<ReturnType<typeof implicitFnOf>>
	| {k: 'displace'} & ReturnType<typeof displaceOf>
	| {k: 'wrap'} & NonNullable<ReturnType<typeof wrapOf>>;

function shapeOf(name: string, args: argGetter): CsgShape | undefined {
	const transform = transformOf(name, args);
	if (transform)
		return {k: 'transform', ...transform};
	const with_ = <K extends string, T extends object>(k: K, v: T | undefined) => v && {k, ...v};
	switch (name) {
		case 'color':			return {k: 'color', ...colorOf(args)};
		case 'cube':			return {k: 'cube', ...cubeOf(args)};
		case 'sphere':			return {k: 'sphere', ...sphereOf(args), sides: sidesOf(args)};
		case 'cylinder':		return {k: 'cylinder', ...cylinderOf(args), sides: sidesOf(args)};
		case 'circle':			return {k: 'circle', ...circleOf(args), sides: sidesOf(args)};
		case 'square':			return {k: 'square', ...squareOf(args)};
		case 'polygon': {
			const loops = polygonOf(args);
			return loops && {k: 'polygon', loops: orientedLoops(loops)};
		}
		case 'polyhedron': {
			const given = polyhedronOf(args);
			return given && {k: 'polyhedron', points: given.points, faces: given.faces.map(f => [...f].reverse())};
		}
		case 'offset': {
			const {r, delta, chamfer} = offsetOf(args);
			return {k: 'offset', d: r ?? delta ?? 0, round: r !== undefined, chamfer};
		}
		case 'linear_extrude':	return {k: 'linear_extrude', ...extrudeOf(args)};
		case 'rotate_extrude':	return {k: 'rotate_extrude', angle: args.num('angle', 0) ?? 360};
		case 'projection':		return {k: 'projection', cut: args.bool('cut', 0) ?? false};
		case 'text':			return with_('text', textOf(args));
		case 'import':			return with_('import', importOf(args));
		case 'surface':			return with_('surface', surfaceOf(args));
		case 'surface_fn':		return with_('surface_fn', surfaceFnOf(args));
		case 'implicit_fn':		return with_('implicit_fn', implicitFnOf(args));
		case 'displace':		return {k: 'displace', ...displaceOf(args)};
		case 'wrap':			return with_('wrap', wrapOf(args));
	}
}

// a node's shape, if it is of that kind
export const the = <K extends CsgShape['k']>(n: CsgNode, k: K) => (n.shape?.k === k ? n.shape : undefined) as Extract<CsgShape, {k: K}> | undefined;

//-----------------------------------------------------------------------------
// Env
// A module body's variables, and the modules and functions visible in it. Definitions are hoisted: a module can
// call one defined later in the same scope, as OpenSCAD allows.
//-----------------------------------------------------------------------------


class Env {
	ctx:		Ctx;
	parent?:	Env;
	values		= new Map<string, Value>();
	// A scope's own assignments, registered up front by declare() but not yet evaluated: OpenSCAD's variables are
	// not sequentially scoped the way a JS block's are, so a module instantiation earlier in the same scope than a
	// variable's assignment still sees its value, and two assignments to the same name in one scope resolve to
	// whichever is textually last, regardless of where any use of the name appears. Resolving lazily on first use
	// (via get()/has(), memoized into `values`) is what gives both of those without evaluating a scope's assignments
	// in some order other than the one that would come from just asking for each name as it's needed.
	pending		= new Map<string, Expr | undefined>();
	modules		= new Map<string, UserModule>();
	functions	= new Map<string, NonNullable<ReturnType<Scope['functions']['get']>>>();

	constructor(parent: Ctx | Env) {
		if (parent instanceof Env) {
			this.ctx = parent.ctx;
			this.parent = parent;
		} else {
			this.ctx = parent;
		}
	}

	// Deleting from `pending` before evaluating (rather than after) is what keeps a self-referential assignment
	// (x = x + 1, or two names that refer to each other) from recursing forever: the inner lookup no longer finds
	// the name pending -- it isn't resolved yet either -- so it falls out as an honest "used before it is assigned"
	// rather than a stack overflow, the same outcome a genuinely-absent name gets.
	private resolvePending(name: string): Value {
		const expr = this.pending.get(name);
		this.pending.delete(name);
		const value = this.evalExpr(expr);
		this.values.set(name, value);
		return value;
	}
	get(name: string): Value {
		for (let e: Env | undefined = this; e; e = e.parent) {
			// `pending` (a scope's own assignment) is checked before `values` (what the frame started with) because
			// a module body's assignment may share a name with one of the call's parameters and must win: MCAD's
			// gears, for one, write `clearance = (clearance != undef ? clearance : 0.25 * circular_pitch / pi)`, and
			// that right-hand side has to see the parameter while the assignment replaces it for every later use.
			// OpenSCAD does the same thing by construction -- UserModuleContext applies the arguments first, then
			// ScopeContext::init() runs the body's assignments over them. resolvePending removes the pending entry
			// before evaluating it, so the right-hand side still sees `values`.
			if (e.pending.has(name))
				return e.resolvePending(name);
			if (e.values.has(name))
				return e.values.get(name);
		}
		return undefined;
	}
	getT<T>(name: string, convert: (v: Value, warn: Warner, what: string) => T | undefined) {
		return convert(this.get(name), this.ctx, name);
	}

	has(name: string): boolean {
		for (let e: Env | undefined = this; e; e = e.parent)
			if (e.values.has(name) || e.pending.has(name))
				return true;
		return false;
	}
	findModule(name: string): UserModule | undefined {
		for (let e: Env | undefined = this; e; e = e.parent) {
			const m = e.modules.get(name);
			if (m)
				return m;
		}
	}
	// What a call by name means, as OpenSCAD's lookup_function finds it: the nearest scope that has one, and within a
	// scope a `function name(...)` before a variable of that name holding a function literal. A variable that holds
	// anything else is not callable and the search goes on outward.
	findCallable(name: string): FunctionDefinition | Closure | undefined {
		for (let e: Env | undefined = this; e; e = e.parent) {
			const f = e.functions.get(name);
			if (f)
				return f;
			if (e.values.has(name) || e.pending.has(name)) {
				const v = e.get(name);
				if (isClosure(v))
					return v;
			}
		}
	}

	evalExpr(expr: Expr | undefined): Value {
		if (expr === undefined || expr === null)
			return undefined;

		switch (expr.type) {
			case 'literal':
				return expr.value;// as Value;

			case 'identifier': {
				const name = expr.name;
				if (!this.has(name) && !name.startsWith('$'))
					this.ctx.warn(`'${name}' is used before it is assigned`);
				return this.get(name);
			}

			case 'vector': {
				const out: Value[] = [];
				for (const x of expr.value)
					pushComprehension(x, this, out);
				return out;
			}

			case 'funcdef':
				return {closure: true, 
					definition:	expr,
					resolver: {
						get: (name: string) => this.get(name),
						findFunction: (name: string) => {
							const f = this.findCallable(name);
							return f && isClosure(f) ? f.texture ?? f.definition : f;
						}
					},
					call: (env: Env, args: Assignment[]): Value => {
						const call = new Env(this);
						let pi = 0;
						const pos = positional(args);
						for (const p of expr.parameters) {
							const named = args.find(a => a.name === p.name);
							call.values.set(p.name, named ? env.evalExpr(named.expr)
								: pi < pos.length ? env.evalExpr(pos[pi++].expr)
								: p.expr ? call.evalExpr(p.expr) : undefined);
						}
						return call.evalExpr(expr.expr);
					}
				};

			case 'range': {
				const begin = num(this.evalExpr(expr.begin), this.ctx, 'a range bound') ?? 0;
				const end	= num(this.evalExpr(expr.end), this.ctx, 'a range bound') ?? 0;
				const step	= expr.step === undefined ? 1 : num(this.evalExpr(expr.step), this.ctx, 'a range step') ?? 1;
				const out: Value[] = [];
				if (step === 0)
					return out;
				for (let v = begin; step > 0 ? v <= end + 1e-9 : v >= end - 1e-9; v += step) {
					if (out.length > 100000)
						break;
					out.push(v);
				}
				return out;
			}

			case 'unary': {
				const v = this.evalExpr(expr.operand);
				if (expr.operator === '!')
					return !truthy(v);
				// a vector negates componentwise, recursing so a matrix does too
				if (isList(v) && expr.operator !== '~')
					return expr.operator === '-' ? binary('*', v, -1, this.ctx) : v;
				const n = num(v, this.ctx, `the operand of '${expr.operator}'`);
				if (n === undefined)
					return undefined;
				return expr.operator === '-' ? -n : expr.operator === '+' ? n : ~n;
			}

			case 'binary': {
				const left = this.evalExpr(expr.left);
				if (expr.operator === '&&')
					return truthy(left) && truthy(this.evalExpr(expr.right));
				if (expr.operator === '||')
					return truthy(left) || truthy(this.evalExpr(expr.right));
				return binary(expr.operator, left, this.evalExpr(expr.right), this.ctx);
			}

			case 'conditional':
				return truthy(this.evalExpr(expr.test)) ? this.evalExpr(expr.consequent) : this.evalExpr(expr.alternate);

			case 'let': {
				const inner = new Env(this);
				bindArguments(expr.arguments, inner);
				return inner.evalExpr(expr.expr);
			}

			case 'echo': case 'assert': {
				const values = (expr.arguments ?? []).map(x => this.evalExpr(x.expr));
				if (expr.type === 'echo')
					console.log('ECHO:', values.map(show).join(' '));
				return expr.expr === undefined ? undefined : this.evalExpr(expr.expr);
			}

			case 'arraylookup': {
				const array = this.evalExpr(expr.array), index = this.evalExpr(expr.index);
				if (!isList(array))
					return undefined;
				const i = num(index, this.ctx, 'an index');
				return i === undefined ? undefined : array[i < 0 ? array.length + i : i];
			}

			case 'call': {
				const name = expr.callee.type === 'identifier' ? expr.callee.name : undefined;
				if (name !== undefined)
					return this.callFunction(name, expr.arguments ?? []);
				const callee = this.evalExpr(expr.callee);
				if (isClosure(callee))
					return callee.call(this, expr.arguments ?? []);
				this.ctx.warn('a call to something other than a named function');
				return undefined;
			}

			case 'functioncall':
				return this.callFunction(expr.name, expr.arguments ?? []);

			case 'memberlookup': {
				// v.x, v.y, v.z of a vector, as OpenSCAD has them (undef past its end); a texture's size, [width, height] in pixels
				const v = this.evalExpr(expr.expr);
				if (isList(v)) {
					const i = 'xyz'.indexOf(expr.member);
					if (i >= 0)
						return v[i];
				} else if (isClosure(v) && v.texture && expr.member === 'size') {
					return [v.texture.width, v.texture.height];
				}
				this.ctx.warn(`'.${expr.member}' of something that has no such member`);
				return undefined;
			}

			default:
				this.ctx.warn(`'${(expr as {type: string}).type}' is not evaluated`);
				return undefined;
		}
	}

	private callFunction(name: string, args: Assignment[]): Value {
		const found = this.findCallable(name);
		if (found && isClosure(found))
			return found.call(this, args);
		const user = found;
		if (user) {
			const call = new Env(this);
			let pi = 0;
			const pos = positional(args);
			for (const p of user.parameters) {
				const named = args.find(a => a.name === p.name);
				call.values.set(p.name, named ? this.evalExpr(named.expr)
					: pi < pos.length ? this.evalExpr(pos[pi++].expr)
					: p.expr ? call.evalExpr(p.expr) : undefined);
			}
			return call.evalExpr(user.expr);
		}
		const builtin = builtin_functions[name];
		if (builtin)
			return builtin(argGetter(args, this));
		this.ctx.warn(`the function '${name}'`);
		return undefined;
	}

	// A scope's modules and functions, and its assignments (registered lazily), made visible; returns its module
	// instantiations in the order written.
	//
	// OpenSCAD evaluates a scope's assignments before any of its instantiations (ScopeContext::init), so a variable is
	// its last assignment in the scope wherever it is read from, and a $variable is no exception: `$fn = 3; sphere();
	// $fn = 64; sphere();` makes both spheres smooth. Resolving each name lazily on first use (Env.get/resolvePending)
	// gives that, and lets one assignment read another written below it. The parser has already merged two
	// assignments to a name into one, so there is nothing here to order.
	declare(scope: Scope): Inst[] {
		for (const [name, mod] of scope.modules)
			this.modules.set(name, mod);
		for (const [name, fn] of scope.functions)
			this.functions.set(name, fn);
		for (const a of scope.assignments)
			this.pending.set(a.name, a.expr);
		return scope.moduleInstantiations;
	}
}

//-----------------------------------------------------------------------------
// The interpreter: what a file's statements build, as a tree of nodes, each with its arguments as values and what it is (see
// CsgShape). It is the one place a scad file is executed -- variables, modules, for/if/let/children -- and everything is built
// from it: the field (field.ts), the .csg export, and View Solids (solids.ts).
//-----------------------------------------------------------------------------

// A node of the tree: a built-in with its arguments as values (as the .csg text writes them), what it is (shape: for the built-ins
// that have one), and its children (none for a leaf). A call of a module the file defines is a group() of what its body builds,
// which names the module; the interpreter's own groups say what made them (via), and are written into the .csg text as what is in
// them, as OpenSCAD's export has them, except a for loop's. part is the part the node draws (see Part), and ambient the surface
// the $ variables ask for where it is written, if they ask for one.
export interface CsgNode {
	name:		string;
	args:		[string, Value][];
	shape?:		CsgShape;
	mark?:		'!' | '#' | '%';
	module?:	string;
	via?:		'for' | 'iteration' | 'if' | 'let' | 'echo' | 'assert' | 'children';
	part?:		Part;
	ambient?:	Ambient;
	children?:	CsgNode[];
}

const group = (via: CsgNode['via'], children: CsgNode[]): CsgNode => ({name: 'group', args: [], via, children});

// What a scope's statements build, a node each in the order written (none for a module that is not known)
function interpretScope(env: Env, scope: Scope): CsgNode[] {
	const out: CsgNode[] = [];
	for (const inst of env.declare(scope)) {
		const n = interpret(env, inst);
		if (n)
			out.push(n);
	}
	return out;
}

// What one statement builds, with the material its $ variables give it
function interpret(env: Env, inst: Inst): CsgNode | undefined {
	const ambient	= ambientOf(env);
	const n			= statement(env, inst);
	if (n && ambient)
		n.ambient = ambient;
	return n;
}

// A call that drew what is inside it: a module of the file's own, named for it, or any call given a $label, named that. It
// changes nothing about what is drawn, but says what a point of the surface is part of, what to label, and what an export's
// objects are.
export interface Part {
	name:	string;
	loc?:	TextPos;		// where the call is written
}

// What a call draws is a part, named by its $label, or for a module of the file's own, by the module's name. $label is the call's
// own argument, not one inherited, so a module's name is not given to everything inside it.
function partOf(env: Env, inst: Inst, module?: string): Part | undefined {
	const given = inst.args?.find(a => a.name === '$label');
	const label = given && env.evalExpr(given.expr);
	if (given && typeof label !== 'string')
		env.ctx.warn('a $label that is not a string');
	const name = typeof label === 'string' ? label : module;
	return name ? {name, loc: getLoc(inst)} : undefined;
}

// The built-in modules that draw, which every back end builds: the rest of OpenSCAD's (for, let, children(), ...) are the
// interpreter's own
export const BUILTIN_MODULES = new Set([
	'cube', 'sphere', 'cylinder', 'polyhedron', 'circle', 'square', 'polygon', 'text', 'import', 'surface',
	'translate', 'rotate', 'mirror', 'multmatrix', 'scale', 'resize', 'color', 'offset',
	'group', 'union', 'difference', 'intersection', 'minkowski', 'hull', 'render',
	'linear_extrude', 'rotate_extrude', 'projection',
	'surface_fn', 'implicit_fn', 'displace', 'wrap',
]);

function statement(env: Env, inst: Inst): CsgNode | undefined {
	// if / else: only the branch taken is built, so a dead branch cannot fail on what it mentions
	if (inst instanceof IfElseModuleInstantiation) {
		const taken = truthy(env.evalExpr(inst.expr)) ? inst.scope : inst.else_scope;
		return group('if', taken ? interpretScope(new Env(env), taken) : []);
	}

	const ctx		= env.ctx;
	const name		= inst.modname ?? '';
	const scope		= inst.scope;
	const args		= argGetter(inst.args ?? [], env);
	const mark: CsgNode['mark'] = inst.tag_root ? '!' : inst.tag_highlight ? '#' : inst.tag_background ? '%' : undefined;
	const node		= (n: CsgNode) => {
		const part = partOf(env, inst, n.module);
		return {...n, ...(mark && {mark}), ...(part && {part})};
	};

	// a module the file defines itself
	const user = env.findModule(name);
	if (user) {
		const call	= new Env(env);
		const p		= args.positional;
		let pi = 0;
		for (const param of user.parameters)
			call.values.set(param.name, args.get(param.name) ?? (pi < p.length ? env.evalExpr(p[pi++].expr) : param.expr ? call.evalExpr(param.expr) : undefined));

		// $children is the count children() sees for *this* call -- set directly on the call's own env, the
		// same as a parameter, so it is visible throughout the body without going through the identifier lookup
		// that would otherwise treat a name starting with $ as silently optional and never assigned
		call.values.set('$children', scope.moduleInstantiations.length);
		// $parent_modules is how many of these are already open above this one; parent_module() reads the
		// stack itself, so it is pushed only once the count for *this* call has been taken
		call.values.set('$parent_modules', ctx.moduleStack.length);
		ctx.children.push({scope, env});
		ctx.moduleStack.push(name);
		const children = interpretScope(call, user.body);
		ctx.moduleStack.pop();
		ctx.children.pop();
		return node({name: 'group', args: [], module: name, children});
	}

	switch (name) {
		case 'for': {
			const iterations: CsgNode[] = [];
			forEachIteration(args, inner => iterations.push(group('iteration', interpretScope(inner, scope))));
			return node(group('for', iterations));
		}

		// real OpenSCAD gives it its own node type (an AbstractIntersectionNode, not for's usual GroupNode) precisely so each
		// iteration becomes its own operand, the way it reads like it should but plain `for` never does
		case 'intersection_for': {
			const iterations: CsgNode[] = [];
			forEachIteration(args, inner => iterations.push(group(undefined, interpretScope(inner, scope))));
			return node({name: 'intersection', args: [], children: iterations});
		}

		case 'let': {
			const inner = new Env(env);
			for (const a of args.raw)
				if (a.name)
					inner.values.set(a.name, env.evalExpr(a.expr));
			return node(group('let', interpretScope(inner, scope)));
		}

		case 'echo': case 'assert':
			console.log(name.toUpperCase() + ':', args.positional.map(a => show(args.eval(a.expr))).join(' '));
			return node(group(name, interpretScope(new Env(env), scope)));

		case 'children': {
			const outer = ctx.children.at(-1);
			if (!outer) {
				ctx.warn('children() outside a module call');
				return undefined;
			}
			// the children were written where the module was called, so their own children() belong to that call's
			ctx.children.pop();
			const inner = new Env(outer.env);
			let children: CsgNode[];
			if (args.positional.length === 0 && !named(args.raw, 'index')) {
				children = interpretScope(inner, outer.scope);
			} else {
				const chosen	= inner.declare(outer.scope)[args.num('index', 0) ?? 0];
				const one		= chosen && interpret(inner, chosen);
				children = one ? [one] : [];
			}
			ctx.children.push(outer);
			return node(group('children', children));
		}
	}

	if (!BUILTIN_MODULES.has(name)) {
		ctx.warn(`the module '${name}', which is not drawn`);
		return undefined;
	}

	const shape = shapeOf(name, args);

	// the arguments as the .csg text writes them: named, with the $fn/$fa/$fs of those that read them
	const given: [string, Value][] = [];
	const fragments = () => {
		if (CSG_FRAGMENTS.has(name))
			for (const [f, d] of [['$fn', 0], ['$fa', 12], ['$fs', 2]] as const)
				given.push([f, args.special(f) ?? d]);
	};

	switch (name) {
		case 'cube': {
			const size = args.get('size', 0);
			given.push(['size', typeof size === 'number' ? [size, size, size] : size ?? [1, 1, 1]], ['center', args.bool('center', 1) ?? false]);
			break;
		}
		case 'square': {
			const size = args.get('size', 0);
			given.push(['size', typeof size === 'number' ? [size, size] : size ?? [1, 1]], ['center', args.bool('center', 1) ?? false]);
			break;
		}
		case 'sphere': case 'circle':
			fragments();
			given.push(['r', (shape as Extract<CsgShape, {k: 'sphere' | 'circle'}>).r]);
			break;
		case 'cylinder': {
			fragments();
			const {h, r1, r2, center} = shape as Extract<CsgShape, {k: 'cylinder'}>;
			given.push(['h', h], ['r1', r1], ['r2', r2], ['center', center]);
			break;
		}
		default: {
			fragments();
			const params = [...CSG_PARAMS[name] ?? []];
			for (const a of args.raw)
				if (a.name && !a.name.startsWith('$') && !params.includes(a.name))
					params.push(a.name);
			params.forEach((p, i) => {
				const v = args.get(p, i);
				if (v !== undefined)
					given.push([p, v]);
			});
			// positional arguments past the parameters are ignored by OpenSCAD too
		}
	}
	given.sort(([a], [b]) => +!a.startsWith('$') - +!b.startsWith('$'));

	return node({name, args: given, shape, children: CSG_LEAVES.has(name) ? undefined : interpretScope(new Env(env), scope)});
}

//-----------------------------------------------------------------------------
// entry
//-----------------------------------------------------------------------------

// The view the file asks for with $vpt, $vpr, $vpd and $vpf, where it does
export interface Camera {
	vpt?: 		float3;
	vpr?: 		float3;
	vpd?: 		number;
	vpf?: 		number;
}

// `use <file>` makes a library's modules and functions available without drawing its geometry or importing its
// variables, unlike `include <file>` -- which the parser already splices in as if typed in place, so it needs no
// handling here. `file.usedlibs` holds each used path already resolved against the file that named it (or, if it
// could not be found, the path as written, which `files.read` below then fails on and this reports as a warning).
// A library's own `use`s are loaded too, each path read at most once; a name already bound -- by this file, or by
// a library asked for earlier -- is left alone, so the first (most local) definition wins.
function loadUsedLibraries(file: {path: string, usedlibs: string[]}, files: SyncFiles | undefined, env: Env, seen: Set<string>) {
	if (!files)
		return;
	for (const path of file.usedlibs) {
		if (seen.has(path))
			continue;
		seen.add(path);
		let text: string;
		try {
			text = files.read(path, 'text', bytes => new TextDecoder('utf-8').decode(bytes)) ?? '';
		} catch {
			env.ctx.warn(`a use<>d library that could not be read: ${path}`);
			continue;
		}
		const lib = parse(text, path, files);
		lib.warnings.forEach(w => env.ctx.warn(w));
		loadUsedLibraries(lib, files, env, seen);
		for (const [name, mod] of lib.scope.modules)
			if (!env.modules.has(name))
				env.modules.set(name, mod);
		for (const [name, fn] of lib.scope.functions)
			if (!env.functions.has(name))
				env.functions.set(name, fn);
	}
}

// The defaults OpenSCAD itself starts these at, kept on a synthetic parent of the real root env: a nested read
// that never finds its own assignment falls through to these exactly as it would any other outer scope's, while
// `env`'s own `values` (checked directly, not through this parent) stays clean for topLevel() to test.
function rootDefaults(ctx: Ctx, values: Record<string, Value>): Env {
	const defaults = new Env(ctx);
	defaults.values = new Map(Object.entries({
		'PI':		Math.PI,
		'$fn':		0,
		'$fa': 		12,
		'$fs': 		2,
		'$t': 		0,
		...values,
		//'$vpt': 	[0, 0, 0],
		//'$vpr': 	[55, 0, 25],
		//'$vpd': 	140,
		//'$vpf': 	22.5,
	}));
	return defaults;
}

// A parsed file interpreted, with `values` set before it runs (as $preview, $t or $entry): the tree it builds, and what a back end
// needs besides -- the context its builders warn and read files through, a module run on its own (the viewer's $entry, for a
// file that draws nothing itself), and the camera the file asks for. Read the warnings once whatever is built from it is built.
export function interpretFile(file: SourceFile, filename: string, files: SyncFiles, values: Record<string, Value>) {
	const ctx	= new Ctx(files, filename);
	file.warnings.forEach(w => ctx.warn(w));
	const env	= new Env(rootDefaults(ctx, values));
	loadUsedLibraries(file, files, env, new Set([filename]));
	return {
		ctx,
		nodes:	interpretScope(env, file.scope),
		run:	(module: string) => interpret(env, new Inst(module)),
		camera:	(): Camera => {
			// (a distance with no field of view is meant for OpenSCAD's own)
			const vpd = env.getT('$vpd', num);
			return {vpt: env.getT('$vpt', maybe(vec3)), vpr: env.getT('$vpr', maybe(vec3)), vpd, vpf: env.getT('$vpf', num) ?? (vpd === undefined ? undefined : 22.5)};
		},
	};
}

//-----------------------------------------------------------------------------
// CSG export: the evaluated tree as text, in the form of OpenSCAD's own .csg -- modules expanded, for loops unrolled,
// if/else resolved and every argument a value, with each built-in's arguments named
//-----------------------------------------------------------------------------

// the parameters of each built-in that takes them, in positional order; a primitive with defaults or aliases (cube,
// sphere, cylinder, circle, square) is written out by the interpreter itself
const CSG_PARAMS: Record<string, string[]> = {
	polygon:			['points', 'paths', 'convexity'],
	polyhedron:			['points', 'faces', 'convexity'],
	translate:			['v'],
	rotate:				['a', 'v'],
	scale:				['v'],
	mirror:				['v'],
	multmatrix:			['m'],
	resize:				['newsize', 'auto', 'convexity'],
	color:				['c', 'alpha'],
	offset:				['r', 'delta', 'chamfer'],
	linear_extrude:		['height', 'center', 'convexity', 'twist', 'slices', 'scale'],
	rotate_extrude:		['angle', 'convexity'],
	projection:			['cut'],
	import:				['file', 'layer', 'convexity'],
	surface:			['file', 'center', 'invert', 'convexity'],
	surface_fn:			['f', 'x', 'y', 'bottom', 'zmax', 'slope'],
	implicit_fn:		['f', 'x', 'y', 'z', 'lipschitz'],
	displace:			['f', 'base', 'slope'],
	text:				['text', 'size', 'font', 'halign', 'valign', 'spacing', 'direction', 'language', 'script'],
	wrap:				['kind', 'r', 'd', 'h'],
	minkowski:			['convexity'],
	render:				['convexity'],
	hull:				[],
	union:				[],
	difference:			[],
	intersection:		[],
	group:				[],
};
// the ones that read $fn/$fa/$fs, which OpenSCAD writes out with their values
const CSG_FRAGMENTS = new Set(['sphere', 'cylinder', 'circle', 'rotate_extrude', 'offset', 'text']);
// the ones that stand alone, with no children to put braces round
const CSG_LEAVES = new Set(['cube', 'sphere', 'cylinder', 'circle', 'square', 'polygon', 'polyhedron', 'text', 'import', 'surface', 'surface_fn', 'implicit_fn']);

function csgNumber(n: number) {
	return Number.isNaN(n) ? 'nan' : !Number.isFinite(n) ? (n < 0 ? '-inf' : 'inf') : String(parseFloat(n.toPrecision(12)));
}

function csgValue(v: Value): string {
	return typeof v === 'number'	? csgNumber(v)
		: typeof v === 'string'		? JSON.stringify(v)
		: typeof v === 'boolean'	? String(v)
		: isList(v)					? '[' + v.map(csgValue).join(', ') + ']'
		: isClosure(v)				? 'function'
		: 'undef';
}

// the groups the interpreter makes that OpenSCAD's own export leaves out, what is in them in their place
const CSG_INLINE = new Set<CsgNode['via']>(['if', 'let', 'echo', 'assert', 'children', 'iteration']);
const inlined = (nodes: CsgNode[]): CsgNode[] => nodes.flatMap(n => CSG_INLINE.has(n.via) ? inlined(n.children ?? []) : [n.children ? {...n, children: inlined(n.children)} : n]);

function csgText(nodes: CsgNode[], out: string[], depth: number) {
	const pad = '\t'.repeat(depth);
	for (const n of nodes) {
		const head = `${pad}${n.mark ?? ''}${n.name}(${n.args.map(([k, v]) => `${k} = ${csgValue(v)}`).join(', ')})`;
		if (!n.children) {
			out.push(`${head};`);
		} else {
			out.push(`${head} {`);
			csgText(n.children, out, depth + 1);
			out.push(`${pad}}`);
		}
	}
}

// The tree evaluate() would build, with every value worked out: what the .csg export writes, and what View Solids
// builds its solids from (solids.ts)
export function evaluateCsgTree(code: string, filename: string, files: SyncFiles) {
	const {ctx, nodes, camera} = interpretFile(parse(code, filename, files), filename, files, {$preview: false});
	return {nodes: inlined(nodes), warnings: ctx.warnings, camera: camera()};
}

// The tree evaluate() would build, as .csg text: OpenSCAD's own export of the same file.
export function evaluateCsg(code: string, filename: string, files: SyncFiles) {
	const {nodes, warnings} = evaluateCsgTree(code, filename, files);
	const out: string[] = [];
	csgText(nodes, out, 0);
	return {csg: out.join('\n') + '\n', warnings};
}
