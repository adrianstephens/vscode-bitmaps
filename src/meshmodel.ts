// A mesh model as the mesh viewer's page takes it, and the work on it that the application around it asks for: reading a file, simplifying
// to a tolerance, and writing a format. No `vscode` here (the extension's MeshViewer and a web page's host both use it).
import * as bitmap from '@isopodlabs/binary_bitmaps';
import { progress as makeProgress, type Progress } from '@isopodlabs/utilities/progress';
import { float2, float3, float4, float3x4 } from '@isopodlabs/maths/vector';
import { Model, Mesh, Material, Attribute, type Beads, placed, transform, faceTriangles, formatOf, STL, OBJ, PLY, GLB, GLTF, ThreeMF, smoothNormals, progressive, type Progression, GCode, slice, gcode, SliceCache, solid, type SliceSettings, type Printer, arrangeOnBed, type Arranged } from '@isopodlabs/binary_meshes';
import type { RenderData, MeshData, InstanceData, TextureData, SliceMenuValues, SolidData } from '../webview/meshEditor';
import { adhesions, type CuraQuality } from './slicing';

const DEFAULT_COLOR = [0.72, 0.76, 0.82, 1];

// an attribute's value at corner k of face f, whose vertex is v, or undefined where it has none
function valueAt<T>(a: Attribute<T> | undefined, f: number, k: number, v: number): T | undefined {
	if (!a)
		return undefined;
	const i = a.per === 'corner' ? a.indices[f][k] : a.indices ? a.indices[a.per === 'vertex' ? v : f] : a.per === 'vertex' ? v : f;
	return i >= 0 ? a.values[i] : undefined;
}

// each of a list of what things are, in words, as an index into the different words
function labelled(parts: Iterable<string[]>) {
	const labels: string[] = [], index = new Map<string, number>();
	const faceLabels = Uint32Array.from(parts, p => {
		const label = p.join(', ');
		if (!index.has(label))
			index.set(label, labels.push(label) - 1);
		return index.get(label)!;
	});
	return {labels, faceLabels};
}

// what a face is: its material, and the face sets (layers, groups, volumes...) it is in
function faceLabels(mesh: Mesh, materials: Material[]) {
	const parts: string[][] = mesh.faces.map((_, f) => {
		const m = mesh.faceMaterials?.[f] ?? -1;
		return m >= 0 ? [`material ${materials[m]?.name ?? m}`] : [];
	});
	for (const [kind, sets] of Object.entries(mesh.faceSets ?? {}))
		for (const [name, faces] of Object.entries(sets))
			faces.forEach(f => parts[f].push(`${kind} ${name}`));
	return labelled(parts);
}

const rgba8 = (c: number[]) => c.map(x => Math.round(Math.min(1, Math.max(0, x)) * 255));

export function meshData(mesh: Mesh, materials: Material[], textures: (TextureData | undefined)[]): MeshData {
	const material = (f: number) => materials[mesh.faceMaterials?.[f] ?? -1];
	// a face is textured when its material has a texture that could be decoded and the mesh gives texture coordinates
	const textureOf = (f: number) => {
		const t = material(f)?.texture;
		return mesh.uvs && t !== undefined && textures[t] ? t : -1;
	};
	const order = mesh.faces.map((_, f) => f).sort((a, b) => textureOf(a) - textureOf(b));
	// a triangle's sides that are sides of the file's face too, not cuts across it, as bits 0, 1, 2 for v0-v1, v1-v2, v2-v0
	const corners = order.flatMap(f => {
		const n = mesh.faces[f].length, side = (a: number, b: number) => (b - a + n) % n === 1 || (a - b + n) % n === 1;
		return faceTriangles(mesh.points, mesh.faces[f]).flatMap(([a, b, c]) => {
			const edges = (side(a, b) ? 1 : 0) | (side(b, c) ? 2 : 0) | (side(c, a) ? 4 : 0);
			return [a, b, c].map(k => ({f, k, edges}));
		});
	});

	const n			= corners.length;
	const positions	= new Float32Array(n * 3);
	// a normal per face is what the page works out from the face itself; only one that varies across a face is sent
	// (a file without normals gets them worked out, smooth except across sharp edges)
	const smooth	= mesh.normals ? (mesh.normals.per === 'face' ? undefined : mesh.normals) : smoothNormals(mesh);
	const normals	= smooth && new Float32Array(n * 3);
	const colors	= new Uint8Array(n * 4);
	const textured	= order.some(f => textureOf(f) >= 0);
	const uvs		= textured ? new Float32Array(n * 2) : undefined;
	const faces		= new Float32Array(n);
	const edges		= new Float32Array(n);
	corners.forEach(({f, k, edges: e}, i) => {
		edges[i] = e;
		const v = mesh.faces[f][k], p = mesh.points[v];
		positions.set([p.x, p.y, p.z], i * 3);
		const normal = valueAt(smooth, f, k, v);
		if (normals && normal)
			normals.set([normal.x, normal.y, normal.z], i * 3);
		const c = valueAt(mesh.colors, f, k, v);
		const rgba = c ? [c.x, c.y, c.z, c.w] : material(f)?.color ? [material(f).color!.x, material(f).color!.y, material(f).color!.z, material(f).color!.w] : DEFAULT_COLOR;
		colors.set(rgba8(rgba), i * 4);
		const uv = uvs && valueAt(mesh.uvs, f, k, v);
		if (uv)
			uvs!.set([uv.x, uv.y], i * 2);
		faces[i] = f;
	});

	// runs of corners that share a texture, in the order the faces were sorted into
	const runs: MeshData['runs'] = [];
	corners.forEach(({f}, i) => {
		const texture = textureOf(f);
		if (runs.at(-1)?.texture === texture)
			runs.at(-1)!.count++;
		else
			runs.push({texture, first: i, count: 1});
	});

	const lines = new Float32Array((mesh.lines ?? []).flatMap(l => l.slice(1).flatMap((v, j) => [l[j], v])).flatMap(v => [mesh.points[v].x, mesh.points[v].y, mesh.points[v].z]));
	return {positions, normals, colors, uvs, faces, edges, runs, lines, ...faceLabels(mesh, materials)};
}

// A 3D print's extruded moves as they are, for the page to draw each as its true shape, and its travel moves as lines;
// labelled by material, layer and (when there are several) tool, as the G-code reader's mesh labels its faces
function beadData(beads: Beads, travels: Float64Array, travelAt: Uint32Array | undefined, materials: Material[]): MeshData {
	const n = beads.layers.length, colors = new Uint8Array(n * 4), tools = new Set(beads.tools).size > 1;
	const colour = materials.map(m => rgba8(m.color ? [m.color.x, m.color.y, m.color.z, m.color.w] : DEFAULT_COLOR));
	beads.materials.forEach((m, i) => colors.set(colour[m] ?? rgba8(DEFAULT_COLOR), i * 4));
	const parts = Array.from({length: n}, (_, i) => [
		`material ${materials[beads.materials[i]]?.name ?? beads.materials[i]}`, `layer ${beads.layers[i] + 1}`, ...(tools ? [`tool ${beads.tools[i]}`] : [])
	]);
	return {
		positions: new Float32Array(0), colors: new Uint8Array(0), faces: new Float32Array(0), edges: new Float32Array(0), runs: [],
		lines: new Float32Array(travels), travelAt,
		beads: {ends: new Float32Array(beads.ends), sizes: new Float32Array(beads.sizes), colors},
		...labelled(parts),
	};
}

// a texture's pixels, by what its bytes say it is
async function decode(data: Uint8Array): Promise<TextureData> {
	const image = bitmap.PNG.check(data) ? await bitmap.PNG.load(data)
		: data[0] === 0xFF && data[1] === 0xD8 ? bitmap.JPEG.load(data)
		: data[0] === 0x42 && data[1] === 0x4D ? bitmap.BMP.load(data)
		: data[0] === 0x47 && data[1] === 0x49 ? bitmap.GIF.load(data)
		: bitmap.WebP.check(data) ? bitmap.WebP.load(data)
		: bitmap.HEIC.check(data) ? bitmap.HEIC.load(data)
		: bitmap.TGA.load(data);
	const {width, height, pixels} = await image.getPixels({plane: 'RGBA'});
	return {width, height, data: new Uint8ClampedArray(pixels)};
}

// the model as the page takes it; y up for the formats whose files are usually drawn so
export async function renderData(model: Model, format: string): Promise<RenderData> {
	const warnings: string[] = [];
	const textures = await Promise.all(model.textures.map(async (t, i) => {
		if (!t.data) {
			warnings.push(`texture ${t.path ?? i} not found`);
			return undefined;
		}
		try {
			return await decode(t.data);
		} catch (error: any) {
			warnings.push(`texture ${t.path ?? i} could not be decoded (${error?.message ?? error})`);
			return undefined;
		}
	}));

	// (a G-code's beads are drawn as they are, so its mesh, made when first read, is not)
	const beads = model.extras.beads as Beads | undefined;
	const meshes = new Map<Mesh, number>(), data: MeshData[] = beads ? [beadData(beads, model.extras.travels as Float64Array, model.extras.travelAt as Uint32Array | undefined, model.materials)] : [];
	const instances: InstanceData[] = beads ? [{mesh: 0, transform: float3x4.identity(), object: model.objects[0].name ?? ''}] : placed(model.build).map(({mesh, transform: m}) => {
		if (!meshes.has(mesh)) {
			meshes.set(mesh, data.length);
			data.push(meshData(mesh, model.materials, textures));
		}
		return {mesh: meshes.get(mesh)!, transform: m, object: model.objects.find(o => o.mesh === mesh)?.name ?? ''};
	});

	// what of the file is not drawn: a CAD drawing's other entities, and what its reader could not read
	for (const [key, what] of [['entities', 'not drawn'], ['unsupported', 'not read']] as const) {
		const counts = model.extras[key];
		const list: [string, number][] = counts instanceof Map ? [...counts] : counts ? Object.entries(counts) : [];
		if (list.length)
			warnings.push(`${list.reduce((n, [, k]) => n + k, 0)} ${what} (${list.map(([k, n]) => `${n} ${k}`).join(', ')})`);
	}

	// where a print sliced here has nothing to hold it up
	for (const [key, what] of [['hangs in air', ', consider support'], ['hangs in air despite support', ' even with its support']] as const) {
		const at = model.metadata?.[key];
		if (typeof at === 'string')
			warnings.push(`hangs in air ${at.replace(/-/g, '–')} mm up${what}`);
	}

	const triangles	= data.reduce((n, d) => n + d.faces.length / 3, 0);
	const moves		= data.reduce((n, d) => n + (d.beads?.sizes.length ?? 0) / 2, 0);
	const segments	= data.reduce((n, d) => n + d.lines.length / 6, 0);
	const drawn		= instances.reduce((n, i) => n + data[i.mesh].faces.length / 3, 0);
	return {
		meshes:		data,
		instances,
		textures,
		unit:		model.unit ?? '',
		up:			format === '.obj' || format === '.ply' || format === '.gltf' || format === '.glb' ? 'y' : 'z',
		info:		[
			format.slice(1).toUpperCase(),
			`${data.length} mesh${data.length === 1 ? '' : 'es'}${instances.length !== data.length ? `, ${instances.length} placed` : ''}`,
			moves ? `${moves.toLocaleString()} extruded moves` : `${triangles.toLocaleString()} triangles${drawn !== triangles ? ` (${drawn.toLocaleString()} drawn)` : ''}`,
			segments ? `${segments.toLocaleString()} line segments` : '',
			model.materials.length ? `${model.materials.length} material${model.materials.length === 1 ? '' : 's'}` : '',
			model.unit ?? '',
			printTime(model.metadata),
		].filter(Boolean).join(' · '),
		warnings,
	};
}

// A G-code file's print time, as its slicer wrote it: PrusaSlicer, Orca, Bambu and this one's slicer as `1d 2h 3m 4s`, Cura as TIME
// in seconds
function printTime(metadata?: Record<string, unknown>) {
	const prusa = metadata?.['estimated printing time (normal mode)'], cura = metadata?.TIME;
	let seconds = typeof cura === 'string' && /^\d+(\.\d*)?$/.test(cura.trim()) ? Number(cura) : NaN;
	if (typeof prusa === 'string' && /\d\s*[dhms]/.test(prusa))
		seconds = [...prusa.matchAll(/(\d+)\s*([dhms])/g)].reduce((t, [, n, unit]) => t + Number(n) * {d: 86400, h: 3600, m: 60, s: 1}[unit as 'd' | 'h' | 'm' | 's'], 0);
	if (!Number.isFinite(seconds))
		return '';
	const s = Math.round(seconds), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
	return `prints in ${h ? `${h} h ${m} min` : m ? `${m} min ${s % 60} s` : `${s} s`}`;
}

// The meshes placed, as one: their points where they are placed, and the materials of their faces. Where they have names, the faces
// of each named one are a set of faceSets.object, which the writers that have objects make one of again (a name used
// twice is numbered, as a set's name has to be its own).
function combine(parts: (Mesh & {name?: string})[]): Mesh {
	const points: Mesh['points'] = [], faces: number[][] = [], faceMaterials: number[] = [];
	const named = parts.some(m => m.name);
	const objects: Record<string, number[]> = {};
	const repeated = new Set(parts.map(m => m.name).filter((n, i, all) => n && all.indexOf(n) !== i));
	const count = new Map<string, number>();
	// (pushed one at a time: a spread of a large mesh's points is more arguments than the stack holds)
	for (const m of parts) {
		const base = points.length, first = faces.length;
		for (const p of m.points)
			points.push(p);
		m.faces.forEach((f, i) => {
			faces.push(base ? f.map(v => v + base) : f);
			faceMaterials.push(m.faceMaterials?.[i] ?? -1);
		});
		if (named && m.name) {
			const n = (count.get(m.name) ?? 0) + 1;
			count.set(m.name, n);
			objects[repeated.has(m.name) ? `${m.name} ${n}` : m.name] = m.faces.map((_, i) => first + i);
		}
	}
	return {points, faces, ...(faceMaterials.some(m => m >= 0) ? {faceMaterials} : {}), ...(named ? {faceSets: {object: objects}} : {})};
}

// what a web page's host reaches for to slice (the extension takes these from the packages and slicing.ts itself)
export { GCode, SliceCache } from '@isopodlabs/binary_meshes';
export { overrideSliceSettings, defaultSliceSettings, defaultPrinterSettings } from './slicing';

/** The quality the slicer's settings are in (Cura's own, or one asked for in its place), Cura's own, and those Cura offers */
export interface SliceQuality {
	quality?:	string;
	cura?:		string;
	qualities:	CuraQuality[];
}

// the slicer settings the page's menu shows, as the settings (bitmaps.slice) name them, and the qualities to choose from when Cura's are read
export function sliceMenuValues(settings: SliceSettings, quality?: SliceQuality): SliceMenuValues {
	const	a = settings.adhesion, {skirt, brim, raft} = {...adhesions, [a.type]: a} as typeof adhesions;		// (those not in use as they would be)
	return {
		...(quality?.qualities.length ? {quality: quality.quality, qualities: quality.qualities} : {}),
		layerHeight:	settings.height,
		walls:			settings.walls,
		infillDensity:	Math.round(settings.density * 100),
		infillPattern:	settings.pattern,
		topLayers:		settings.top,
		bottomLayers:	settings.bottom,
		adhesion:		settings.adhesion.type,
		brimWidth:		brim.lines * settings.width,
		skirtLines:		skirt.lines,
		skirtGap:		skirt.gap,
		raftMargin:		raft.margin,
		raftAirGap:		raft.airgap,
		support:		!!settings.support,
		curvedTops:		!!settings.curvedTops,
		adaptiveLayers:	!!settings.adaptive,
		seam:			!settings.seam ? 'nearest' : settings.seam.type === 'at' ? 'back' : settings.seam.type,
		gapFill:		settings.gapFill !== false,
		pairWalls:		!!settings.pairWalls,
		scarf:			settings.scarf?.length ?? 0,
	};
}

// a part (a mesh, solids, or a field) sliced to a G-code program, written as text only when it is saved (GCode.write); its model() is what
// is drawn. `cache` keeps what is worked out on the way, for slicing the same part with other settings
export async function sliceToGcode(name: string, part: Parameters<typeof slice>[0], settings: SliceSettings, printer: Printer, cache?: SliceCache, progress?: Progress) {
	const layers = await slice(part, settings, cache, progress);
	if (!layers.length)
		throw new Error(`${name} has nothing to slice`);
	return gcode(layers, settings, printer).gcode;
}

/** Solids as a model of meshes, one object each named as its SolidData is, each face's triangles in the colour the SolidData gives it */
export function solidsModel(parts: solid.Solid[], data: SolidData[]): Model {
	const	hex = (v: number) => Math.round(Math.min(Math.max(v, 0), 1) * 255).toString(16).padStart(2, '0');
	const	materials: Material[] = [], index = new Map<string, number>();
	const	materialOf = (c?: number[]) => {
		if (!c)
			return -1;
		const	key = c.join();
		if (!index.has(key))
			index.set(key, materials.push({name: `#${hex(c[0])}${hex(c[1])}${hex(c[2])}`, color: float4(c[0], c[1], c[2], c[3] ?? 1), properties: {}}) - 1);
		return index.get(key)!;
	};
	const	meshes = parts.map((p, i) => {
		const	mesh = solid.tessellate(p), faceMaterials = new Array<number>(mesh.faces.length).fill(-1);
		for (const [face, triangles] of Object.entries(mesh.faceSets?.group ?? {})) {
			const	m = materialOf(data[i]?.faces[+face]?.colour);
			for (const t of triangles)
				faceMaterials[t] = m;
		}
		return {...mesh, faceMaterials};
	});
	const	objects = meshes.map((mesh, i) => ({name: data[i]?.name, mesh: materials.length ? mesh : {...mesh, faceMaterials: undefined}, children: [], metadata: {}, properties: {}}));
	return {metadata: {}, materials, textures: [], objects, build: objects.map(object => ({object})), extras: {}};
}

/** One thing to arrange or put on the bed, whatever it is drawn as (a mesh file's object, a solid, a field): what places it, by the
 *  numbers its placements have (as the page numbers its objects), its box where they put it, and points whose hull is its footprint there */
export interface Placing {
	at:			Map<number, float3x4>;
	box:		float3.extent;
	footprint:	() => float2[];
}

/** Things arranged on a printer's bed (see arrangeOnBed): their placements' new transforms, by their numbers, with how many there are,
 *  whether they are apart and whether they overrun the bed */
export function arrange(things: Placing[], settings: SliceSettings, bed: float2): Arranged | undefined {
	const arranged = arrangeOnBed(things.map(t => t.footprint()), settings, bed);
	if (!arranged)
		return undefined;
	const transforms = new Map<number, float3x4>();
	things.forEach((t, i) => t.at.forEach((m, n) => transforms.set(n, arranged.moves[i].mulAffine(m))));
	return {...arranged, transforms};
}

/** How far to move things for them to stand together on a printer's bed: the middle of their box at (x, y), the lowest of them at z = 0 */
export function onBed(boxes: float3.extent[], x: number, y: number): float3 | undefined {
	const box = boxes.reduce((e, b) => e.union(b), new float3.extent());
	return box.max.z >= box.min.z ? float3(x - (box.min.x + box.max.x) / 2, y - (box.min.y + box.max.y) / 2, -box.min.z) : undefined;
}

export class MeshModel {
	model?: Model;
	// how far the meshes may stray from the file's; 0 is the file as it is
	tolerance = 0;
	// each mesh's collapses, found on the first simplify and kept until the model is replaced, so a tolerance is a replay
	private progressions?: Promise<Progression[]>;
	private building?: AbortController;		// aborted when the model is replaced, which gives up its progressions

	// the model of a file's bytes (`file` reads the files it names: an OBJ's .mtl, the images of its textures)
	async read(bytes: Uint8Array, ext: string, file: (name: string) => Promise<Uint8Array | undefined>) {
		const format = formatOf(ext);
		if (!format)
			throw new Error(`${ext} is not a mesh format this reads`);
		return this.use(await format.read(bytes, {file}));
	}

	// a model that was made, not read
	use(model: Model) {
		this.building?.abort();
		this.building = undefined;
		this.model = model;
		this.progressions = undefined;
		this.tolerance = 0;
		return model;
	}

	// each mesh the build places, once, simplified to `maxError` and as the page takes them. The collapses are built a little at a time
	// and shared by every call, so they are given up (rejecting with an AbortError) only when the model is replaced; the caller's
	// `progress` aborting (it no longer wants this tolerance) only stops the replay, leaving what was built for the next call.
	simplify(maxError: number, progress?: Progress): Promise<MeshData[]> {
		const model = this.model;
		if (!model)
			return Promise.resolve([]);
		if (!this.progressions) {
			const building = this.building = new AbortController();
			const shared = makeProgress({signal: building.signal});
			this.progressions = Promise.all([...new Set(placed(model.build).map(p => p.mesh))].map(m => progressive(m, {}, shared)));
		}
		const building = this.building!;
		return this.progressions.then(async prog => {
			// the replay keeps everything else from running, so a request waits a turn first: the cancels (and newer requests) that came in
			// while the last replay went on are then seen, and only the latest of a drag's requests is replayed
			await new Promise(resolve => setTimeout(resolve));
			building.signal.throwIfAborted();
			progress?.signal?.throwIfAborted();
			return prog.map(p => meshData(p.within(maxError), model.materials, []));
		});
	}

	// The model moved by an offset: its placements moved, so its meshes, and what simplifying them has worked out, stay as they are.
	// The model is a new one (what was made of the old, a slice say, is of the old).
	move(offset: float3) {
		const model = this.model;
		if (model) {
			const by = float3x4(float3(1, 0, 0), float3(0, 1, 0), float3(0, 0, 1), offset);
			this.model = {...model, build: model.build.map(i => ({...i, transform: by.mulAffine(i.transform ?? float3x4.identity())}))};
		}
	}

	// where each mesh the build places is placed, in the order the page numbers its instances (placed()'s)
	placements(): float3x4[] {
		return this.model ? placed(this.model.build).map(p => p.transform) : [];
	}

	// The placed meshes put where `transforms` says (by their numbers, as placements has them; one not given stays). The build is made
	// flat, a placement of each mesh with its own object, so that each can be placed on its own however the file shared them. The
	// meshes, and what simplifying them has worked out, stay as they are; the model is a new one.
	place(transforms: Map<number, float3x4>) {
		const model = this.model;
		if (model) {
			this.model = {...model, build: placed(model.build).map(({mesh, transform: m, object}, i) => ({
				object:		{...object, mesh, children: []},
				transform:	transforms.get(i) ?? m,
			}))};
		}
	}

	// its objects (the build's own, each with all it holds), as arrange and onBed take them
	objects(): Placing[] {
		let next = 0;
		return (this.model?.build ?? []).map(i => placed([i])).filter(o => o.length).map(o => ({
			at:			new Map(o.map(p => [next++, p.transform])),
			box:		o.reduce((e, {mesh, transform: m}) => e.union(float3.extent.from(transform(mesh, m).points)), new float3.extent()),
			footprint:	() => o.flatMap(({mesh, transform: m}) => mesh.points.map(p => m.mulPos(p).xy)),
		}));
	}

	// the meshes of the model, simplified to the tolerance, placed and made one
	async mesh(): Promise<Mesh> {
		const model = this.model;
		if (!model)
			throw new Error('the file has not been read');
		const originals = [...new Set(placed(model.build).map(p => p.mesh))];
		const simplified = this.tolerance && this.progressions ? (await this.progressions).map(p => p.within(this.tolerance)) : originals;
		return combine(placed(model.build).map(({mesh, transform: m, object}) => ({...transform(simplified[originals.indexOf(mesh)], m), faceMaterials: simplified[originals.indexOf(mesh)].faceMaterials, name: object.name})));
	}

	// the model as a file of a name would hold it (and the .mtl beside an OBJ, when it has materials); `scad` when it was made by a .scad, in
	// millimetres and Z up, where glTF is metres and Y up
	async encode(name: string, scad = false): Promise<{main: Uint8Array, mtl?: Uint8Array}> {
		const dot = name.lastIndexOf('.'), ext = name.slice(dot < 0 ? name.length : dot).toLowerCase(), base = name.slice(name.lastIndexOf('/') + 1, dot < 0 ? name.length : dot);
		const mesh = await this.mesh(), materials = this.model!.materials;
		switch (ext) {
			case '.stl':	return {main: STL.save(mesh, base)};
			case '.obj':	return {main: OBJ.save(mesh, materials, materials.length ? base + '.mtl' : undefined), mtl: materials.length ? OBJ.saveMtl(materials) : undefined};
			case '.ply':	return {main: PLY.save(mesh, materials)};
			case '.glb':	return {main: GLB.save(mesh, materials, scad ? {metresPerUnit: 0.001, yUp: true} : undefined)};
			case '.gltf':	return {main: GLTF.saveText(mesh, materials, scad ? {metresPerUnit: 0.001, yUp: true} : undefined)};
			case '.3mf':	return {main: await ThreeMF.save(mesh, scad ? 'millimeter' : undefined, materials)};
		}
		const format = formatOf(ext);
		if (!format?.save)
			throw new Error(`${ext} files cannot be written; use Save As to write another format`);
		return {main: await format.save(mesh)};
	}
}
