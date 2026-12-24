// The mesh viewer's page: it draws the meshes the extension read from a file, each where the file places it, the solids and the
// field (sphere traced, see sdf.frag) a .scad file makes, over the floor, and says what is under the cursor.
import { vscode, RPC, handleResult, createElement } from '@isopodlabs/vscode_utils/webview/shared.js';
import { Canvas3D, ShaderProgram, Offscreen, rectGeometry, createVertexArray } from './common/opengl.js';
import { Pixels } from './common/pixels.js';
import { Orbit, DEFAULT_FOVY } from './common/orbit.js';
import { Input, Place, command } from './common/navigate.js';
import { Gizmo } from './common/gizmo.js';
import { Manipulator, type ManipulatorDrag } from './common/manipulator.js';
import { Labels, type Label } from './common/labels.js';
import { Cascade, CascadeItem, svgFace, choiceItem, toggleItem, sliderItem, valueItem, opItem, valueFace, icons as commonIcons } from './common/cascade.js';
import { float3, float4, float3x3, float3x4, float4x4, matmul, matmulExt, normalise } from '@isopodlabs/maths/vector';
import { GlassBackdrop } from './common/glass.js';
import { working, isAbort, type CancelablePromise } from './common/work.js';

// one mesh as the page draws it: a vertex per corner of each triangle, in runs that share a texture
export interface MeshData {
	positions:	Float32Array;		// 3 a corner
	normals?:	Float32Array;		// 3 a corner, when the file has normals
	colors:		Uint8Array;			// rgba a corner
	uvs?:		Float32Array;		// 2 a corner, when a run is textured
	faces:		Float32Array;		// the face of the file's mesh each corner is of
	edges:		Float32Array;		// per corner, which sides of its triangle are sides of the file's face (bits 0, 1, 2)
	runs:		{texture: number, first: number, count: number}[];	// texture -1: none
	lines:		Float32Array;		// 3 an end, two ends a segment
	labels:		string[];			// what a face is, as faceLabels names it
	faceLabels:	Uint32Array;		// per face of the file's mesh (or per bead), an index into labels
	travelAt?:	Uint32Array;		// per segment of lines, how many beads (moves) the print has made when it travels
	beads?:		Beads;				// a 3D print's extruded moves, drawn as their true shape (see bead.frag)
}

export interface Beads {
	ends:		Float32Array;		// 6 a move: the top of its centre line at its start and its end
	sizes:		Float32Array;		// 2 a move: its width and height
	colors:		Uint8Array;			// rgba a move
}

export interface InstanceData {
	mesh:		number;
	transform:	float3x4;			// 12: the columns of a 3x4 matrix
	object:		string;
}

export type TextureData = Pixels<4>;

// a face of a solid (binary_meshes' solid), drawn from its surface and trim (solid.vert, solid.frag)
export interface SolidFace {
	kind:		number;				// 0 plane, 1 sphere, 2 cylinder, 3 cone, 4 torus: a unit shape placed by frame
	minor?:		number;				// a torus's tube radius (its ring's is 1)
	frame:		number[];			// 12: the columns of the 3x4 matrix that places the unit shape
	domain:		number[];			// the (u0, v0, u1, v1) of the unit shape's own parameters it spans, which the rest are in
	rect:		number[];			// the part of it the trim reaches
	flip:		boolean;			// its outside is against du x dv
	cover:		[number, number, number];	// its trim in the solid's trims texture, on a grid of cells over the box round it: the box's
											// texel, and the cells across u and v (see solids.ts's packTrim)
	curvature:	[number, number, number];	// the most it bends: the largest lengths of its second derivatives uu, uv, vv
	speed:		[number, number];	// the least lengths of its first, du and dv
	box:		number[];			// what it is in: min x y z, max x y z
	enclosure?:	[number, number];	// its first corner in the solid's enclosures, and how many (see solid.vert)
	colour?:	number[];			// rgba, if it has its own (a .scad file's color()); else the solid's
	material?:	{specular?: number, roughness?: number, metallic?: number, ior?: number};	// what the file says of how it shines
}

export interface SolidData {
	name:		string;
	faces:		SolidFace[];
	trims:		Float32Array;		// three texels a piece of trim: its control points, then its degree and weight
	enclosures:	Float32Array;		// the triangles the faces that have them are drawn as, four numbers a corner: its point and the face
	hull:		{balls: Float32Array, planes: Float32Array};	// its convex hull, which the headset's physics meets things with: the balls
											// it is the hull of (centre and radius, 0 for a point), and its flat faces (a unit normal and how far along it)
	transform?:	number[];			// where it is placed (12: the columns), when it can be moved
}

// A .scad file's field as the page draws it (see scad/field.ts's Model): the GLSL of its map(), spliced into sdf.frag, and the numbers
// the bigger unions keep in a texture, the box it is in, and its parts' names
export interface FieldData {
	code:		string;
	data:		Float32Array;
	center:		{x: number, y: number, z: number};
	half:		{x: number, y: number, z: number};
	info:		string;
	labels:		LabelInfo[];
	transform?:	number[];			// where it is placed (12: the columns)
}

// where a call is written, and the parts it is, as the extension says them (see sdf.ts's Part)
export interface CallLoc { filename: string, line: number, col: number }
export interface PartInfo { name: string, loc?: CallLoc }
// a part named over the picture, hung from a point on it
export interface LabelInfo extends PartInfo { anchor: {x: number, y: number, z: number} }

// The view a .scad file asks for with $vpt, $vpr, $vpd and $vpf, each only where it does (see scad/evaluate.ts's interpretFile)
export interface ScriptCamera { vpt?: {x: number, y: number, z: number}, vpr?: {x: number, y: number, z: number}, vpd?: number, vpf?: number }

export interface GlyphAtlas {
	chars: string, width: number, height: number, cellW: number, data: Uint8Array<ArrayBuffer>,
	pitch: number, spread: number, cellX0: number, cellY0: number, cellWEm: number, cellHEm: number, capHeight: number,
	advances?: number[],		// each character's, in ems (each is centred in a cell of the pitch)
}

export interface RenderData {
	meshes:		MeshData[],
	instances:	InstanceData[],
	textures:	(Pixels<4> | undefined)[],
	info:		string,
	warnings:	string[],
	unit:		string,
	up:			'y' | 'z',
	solids?:	SolidData[],
	field?:		FieldData,
	// The .scad file they are made again from as it changes: what it is drawn as (its field, or its solids), the modules it offers to run,
	// with the one running, the view it asks for, and whether it is placed away from where the file has it (Move onto the bed)
	follows?:	{file: string, draws?: 'field' | 'solids', modules?: {names: string[], running?: string}, camera?: ScriptCamera, placed?: boolean},
}

// the slicer settings the menu changes, named as the settings (bitmaps.slice) are
export interface SliceMenuSettings {
	layerHeight:	number;
	walls:			number;
	infillDensity:	number;		// percent
	infillPattern:	'lines' | 'zigzag' | 'grid' | 'triangles' | 'cubic' | 'concentric' | 'gyroid';
	topLayers:		number;
	bottomLayers:	number;
	adhesion:		'none' | 'skirt' | 'brim' | 'raft';
	brimWidth:		number;		// mm, as the next but the skirt's loops
	skirtLines:		number;
	skirtGap:		number;
	raftMargin:		number;		// out past the part
	raftAirGap:		number;		// between it and the part
	support:		boolean;
	curvedTops:		boolean;	// tops laid along the part's surface rather than in steps
	adaptiveLayers:	boolean;	// layer heights by the part's slopes and flats
	seam:			'nearest' | 'random' | 'back' | 'corner';	// where wall loops begin
	gapFill:		boolean;	// walls fitted to the space, gaps filled by beads as wide as they are
	pairWalls:		boolean;	// two layers' outer walls laid one straight after the other
	scarf:			number;		// outer walls' seams as scarf joints this long (mm), 0 none
}
export interface SliceMenuValues extends SliceMenuSettings {
	quality?:		string;		// Cura's quality type the settings are in, and those Cura offers (none without Cura)
	qualities?:		{type: string, name: string, height?: number}[];
	own?:			string[];	// the settings that are set (the rest are Cura's, shown as such)
	cura?:			SliceMenuSettings;	// Cura's (or with no Cura the slicer's own), what those set would be if not
}

export type MessageOut =
	| {command: 'ready'}
	| {command: 'error', message: string}
	| {command: 'getShaders', type?: 'glass' | 'xrdepth' | 'weave'}		// the viewer's (Shaders), the menu's glass ({vert, frag}), the room's depth in AR or a Lume Pad's weave ({frag})
	| {command: 'getGlyphs'}
	| {command: 'getSlice'}											// replied to with SliceMenuValues, or null for G-code that has nothing to slice
	| {command: 'setSlice', key: keyof SliceMenuValues, value?: SliceMenuValues[keyof SliceMenuValues]}	// the same, as changed (no value: set no more, Cura's again)
	| {command: 'sliceNow'}
	| {command: 'toBed'}											// the meshes moved to stand in the middle of the printer's bed (then sent again)
	| {command: 'toOrigin'}									// a .scad file following its text put where the file has it (then sent again)
	| {command: 'draw', as: 'field' | 'solids'}				// a .scad file drawn as its field or its solids (then sent again)
	| {command: 'run', name: string | undefined}				// a .scad file's module run after its text, or none (then sent again)
	| {command: 'partsAt', p: {x: number, y: number, z: number}}	// answered with the parts of the field the surface there is in, outermost first (PartInfo[])
	| {command: 'reveal', loc: CallLoc}						// where a call is written, shown in an editor
	| {command: 'arrange'}										// the objects placed apart for the head to print them in turn (then their placements sent)
	| {command: 'place', label: string, placements: {instance: number, transform: number[]}[]}	// instances given new transforms (12: the columns), an edit
	| {command: 'simplify', maxError: number}		// replied to with every mesh, as MeshData in the model's order
	| {command: 'xr', mode?: 'immersive-vr' | 'immersive-ar' | 'lume-pad', drawing?: boolean, room?: string};	// in a headset (or in 3D on a Lume Pad): a session begun (drawing once its first frame is), or ended; in AR, how the room's depth is had ('' for not)

export type MessageIn =
	| ({command: 'model'} & RenderData)
	| {command: 'error', message: string}
	| {command: 'fitToWindow', file?: string}			// (file: from the headset, the file it shows now)
	| {command: 'slice', values: SliceMenuValues}		// the settings changed from outside the page
	| {command: 'placements', transforms: number[][]}	// every instance's transform (12: the columns), as undo or redo left them
	| {command: 'tolerance', maxError: number}		// the simplification set from outside the page
	| {command: 'cascadeOptions', size: number, magnify: number, glass?: boolean};

interface Shaders { vert: string, frag: string, beadVert: string, beadFrag: string, solidVert: string, solidFrag: string, floorVert: string, floorFrag: string, fieldFrag: string }

const $			= <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const post		= (message: MessageOut) => vscode.postMessage(message);

const canvas	= $<HTMLCanvasElement>('viewport');
const tooltip	= $<HTMLElement>('scad-tooltip');
const infoBox	= $<HTMLElement>('scad-info');
const errorBox	= $<HTMLElement>('scad-error');

// (the drawing buffer kept, when the menu is drawn as glass, for the glass to take the view as a texture whenever it likes)
// (made ready for a headset from the start, where the browser has WebXR: made so later, a context can be lost and made again)
const canvas3d	= new Canvas3D(canvas, {onError: message => post({command: 'error', message}), context: 'xr' in navigator ? {xrCompatible: true} as WebGLContextAttributes : undefined});
//const gl		= canvas3d.gl;
const glFloat	= canvas3d.gl.getExtension('EXT_color_buffer_float');

//--- matrices ----------------------------------------------------------------

// a 3x4 matrix's columns, as the extension sends them, made square
const affine	= (m: number[]) => new Float32Array([m[0], m[1], m[2], 0, m[3], m[4], m[5], 0, m[6], m[7], m[8], 0, m[9], m[10], m[11], 1]);

//--- the model ---------------------------------------------------------------

interface GpuMesh {
	vao:		WebGLVertexArrayObject;
	lines?:		{vao: WebGLVertexArrayObject, count: number};
	beads?:		{vao: WebGLVertexArrayObject, count: number};
	data:		MeshData;
}
interface Thing {
	transform:	float3x4;
	box:		float3.extent;
	name:		string;
	movable:	boolean;
	mesh?:		number;			// the mesh it places, in gpuMeshes
	solid?:		GpuSolid;
	field?:		FieldData;
}

let program:		ShaderProgram | undefined;
let beadProgram:	ShaderProgram | undefined;
let solidProgram:	ShaderProgram | undefined;
let flatProgram:	ShaderProgram | undefined;	// solid.frag for flat faces, whose depth is their quads' own (see RASTER_DEPTH)
let floorProgram:	ShaderProgram | undefined;
let gpuMeshes:		GpuMesh[] = [];
let gpuTextures:	(WebGLTexture | undefined)[] = [];
let model:			RenderData | undefined;
let up:				'y' | 'z' = 'z';
let floorOn			= true;

// how the model is drawn, which the menu changes
const view = {
	display:	'solid' as 'solid' | 'wire' | 'edges',		// edges: all of it, with the edges over
	shading:	'smooth' as 'smooth' | 'flat' | 'unlit' | 'backlit',	// backlit: smooth, in a dark room with a light box behind (a translucent material glows through)
	colours:	true,
	lines:		true,
	backs:		'tint' as 'tint' | 'plain' | 'hide',
};
let center			= float3(0, 0, 0);
let half			= float3(1, 1, 1);
const size			= () => half.len();

// What is drawn is objects, each placed (in the file's frame) and in a box of its own frame: a mesh placed (an instance of one of the
// model's meshes; a G-code's beads are one, which stays where the print is), a solid, or a .scad file's field. They are numbered in
// that order, as picking and the extension number them; one the extension sends a placement for can be moved.
let objects:		Thing[] = [];

const orbit: Orbit = new Orbit(canvas, {
	anchor:		(x, y): float3 => pickAt(x, y)?.pos ?? floorAt(x, y) ?? orbit.along(x, y, center, size()),
	size,
	redraw:		() => { moving(); render(); },
	dragStart:	() => hideTooltip(),
	zoomed:		(x, y) => schedulePick(x, y),
	contextMenu:(x, y) => { hideTooltip(); menu.open(x, y); draw(); }

});
Input.on(canvas).add(orbit);
const gizmo = new Gizmo(canvas, orbit.gizmoHooks());


// what stands the file's world up as the view has it (z up): a y up file's world turned, after its own placements
const Y_UP		= float3x3(float3(1, 0, 0), float3(0, 0, 1), float3(0, -1, 0));
const inv_Y_UP	= float3x3(float3(1, 0, 0), float3(0, 0, -1), float3(0, 1, 0));		// z up made y up, the front (-y) toward +z
const placedMatrix = (transform: float3x4) => up === 'z' ? transform : Y_UP.to3x4().mulAffine(transform);


//--- the floor's numbers -----------------------------------------------------

let glyphs:			GlyphAtlas | undefined;
let glyphTexture:	WebGLTexture | null = null;

function setGlyphs(atlas: GlyphAtlas) {
	glyphs = atlas;
	glyphTexture = canvas3d.createTexture(atlas.width, atlas.height, atlas.data, {format: 'r8', min: 'linear', mag: 'linear'});
}

// the room's depth for the model's shaders: none unless the camera is an eye in AR. (And no picture of the room for reflections, nor
// depth scan, which only the native viewer has: their samplers are given units of their own, as samplers of different types may not
// share one.)
const ROOM_UNIT = 3, ENVIRONMENT_UNIT = 5, DISTANCE_UNIT = 6, SCAN_UNIT = 7;
// The lights the models and the floor are lit by (assets/lights.glsl): two in the camera's own frame, so a model stays lit as it is
// turned, and light from all round. Backlit is a dark room with a light box just behind the model: the lights turned down, and what
// comes through a translucent material (sdf.frag) the box's, bright enough that the thinnest part of a lithophane (0.6 mm at α 0.78),
// with what is left of the room's light, just reaches white. (The native headset viewer sends the same: xrviewer/src/engine.cpp.)
function lightUniforms() {
	const room = view.shading === 'backlit' ? 0.15 : 1;
	return {
		u_keyLight:		[-0.4, 0.6, 0.7, room],
		u_fillLight:	[0.7, -0.2, 0.5, 0.35 * room],
		u_ambient:		0.25 * room,
		u_lightBox:		view.shading === 'backlit' ? 1.4 : 0,
	};
}

function roomUniforms(cam: Camera) {
	const room = cam.room;
	if (room?.depth)
		canvas3d.bindTexture2D(room.depth, ROOM_UNIT);
	return {
		u_room:				ROOM_UNIT,
		u_roomView:			room?.viewport ?? [0, 0, 0, 0],
		u_roomDepth:		room?.depth ? 1 : 0,
		u_roomNearFar:		[XR_NEAR, XR_FAR],
		u_roomUnproject:	room?.unproject ?? IDENTITY,
		u_roomEye:			room?.eye ?? [0, 0, 0],
		u_hands:			hands.joints,
		u_handOn:			room ? hands.on : [0, 0],
		u_roomScan:			SCAN_UNIT,
		u_environment:		ENVIRONMENT_UNIT,
		u_envDistance:		DISTANCE_UNIT,
		u_envOn:			0,
	};
}

function glyphUniforms() {
	if (!glyphs)
		return {u_glyphInfo: [0, 0, 0, 0]};
	canvas3d.bindTexture2D(glyphTexture, 1);
	return {
		u_glyphs:		1,
		u_glyphCell:	[glyphs.cellX0, glyphs.cellY0, glyphs.cellWEm, glyphs.cellHEm],
		u_glyphInfo:	[glyphs.pitch, glyphs.spread, glyphs.chars.length, glyphs.capHeight],
	};
}

//--- meshes  ------------------------------------------------------------------

// Each instance of each mesh; global.u_pick as mesh.frag has it (0 the picture)
function drawMeshes(cam: Camera, global: Record<string, any>) {
	const gl = canvas3d.gl;
	const p = program!;
	p.use(global);

	for (const [index, object] of objects.entries()) {
		if (object.mesh === undefined)
			continue;
		const mesh = gpuMeshes[object.mesh], m = placedMatrix(object.transform), mirrored = m.det() < 0;
		const local = {
			u_model:	affine(m.flat()),
			u_viewProj: cam.viewProj.flat(),
			u_instance: index,
			u_mirrored: mirrored ? 1 : 0, u_lit: 1,
			u_selected:	selected.has(index) ? 1 : 0,
		};
		p.use(local);
		if (view.backs === 'hide')
			gl.enable(gl.CULL_FACE);
		else
			gl.disable(gl.CULL_FACE);
		
		//if (view.backs === 'hide')
			gl.frontFace(mirrored ? gl.CW : gl.CCW);
		gl.bindVertexArray(mesh.vao);
		for (const run of mesh.data.runs) {
			const texture = run.texture >= 0 ? gpuTextures[run.texture] : undefined;
			if (texture)
				canvas3d.bindTexture2D(texture, 0);
			p.use({u_textured: texture ? 1 : 0, u_texture: 0});
			gl.drawArrays(gl.TRIANGLES, run.first, run.count);
		}
		if (mesh.beads) {
			beadProgram!.use({
				...global,
				...local,
				u_normals:	float3x3(m.x, m.y, m.z).inverse().transpose().flat(),
				u_eye:		m.inverse().mulPos(cam.eye)._values,
				u_shade:	view.shading === 'unlit' ? 2 : 0,
				u_plain:	view.colours ? 0 : 1,
			});
			gl.enable(gl.CULL_FACE);
			gl.cullFace(gl.FRONT);
			//gl.frontFace(mirrored ? gl.CW : gl.CCW);
			gl.bindVertexArray(mesh.beads.vao);
			gl.drawElementsInstanced(gl.TRIANGLES, CUBE_FACES.length, gl.UNSIGNED_BYTE, 0, Math.min(mesh.beads.count, Math.floor(sequence)));
			gl.cullFace(gl.BACK);
		}
		if (mesh.lines && !global.u_pick && view.lines) {
			p.use({u_lit: 0, u_textured: 0, u_selected: 0});
			gl.disable(gl.CULL_FACE);
			gl.bindVertexArray(mesh.lines.vao);
			gl.vertexAttrib4f(gl.getAttribLocation(p.program, 'a_color'), 0.85, 0.87, 0.9, 1);
			gl.drawArrays(gl.LINES, 0, travelsMade(mesh));
		}
	}
	gl.disable(gl.CULL_FACE);
	gl.bindVertexArray(null);
}

//--- beads  ------------------------------------------------------------------

// The drawing sequence of a print: how many of its moves are drawn, from the first (everything, when not less than all of them)
let sequence = Infinity;
let playing = false;
const totalMoves = () => gpuMeshes.reduce((n, m) => n + (m.beads?.count ?? 0), 0);

// the vertices of a print's travel lines made by the moves drawn: travelAt rises, so a search finds where the rest begin
function travelsMade(mesh: GpuMesh) {
	const at = mesh.data.travelAt, lines = mesh.lines!;
	if (!at || !mesh.beads || sequence >= mesh.beads.count)
		return lines.count;
	let lo = 0, hi = at.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (at[mid] <= sequence)
			lo = mid + 1;
		else
			hi = mid;
	}
	return lo * 2;
}

function play() {
	playing = !playing;
	if (!playing)
		return;
	const total = totalMoves();
	if (sequence >= total)
		sequence = 0;
	// the whole print takes about 20 seconds, however long it is
	let last = performance.now();
	const step = (now: number) => {
		if (!playing)
			return;
		sequence = Math.min(total, sequence + (now - last) / 20000 * total);
		last = now;
		if (sequence >= total)
			playing = false;
		menu.refresh();
		draw();
		if (playing)
			requestAnimationFrame(step);
	};
	requestAnimationFrame(step);
}

// The cube from -1 to 1 by its corners (bit 0 x, 1 y, 2 z), and its faces wound outward, so that each move's box
// shades its 8 corners and not 36: the varyings of every vertex are written out on a tiling GPU
const CUBE_CORNERS	= new Float32Array([0, 1, 2, 3, 4, 5, 6, 7].flatMap(i => [i & 1 ? 1 : -1, i & 2 ? 1 : -1, i & 4 ? 1 : -1]));
const CUBE_FACES	= new Uint8Array([0, 4, 6, 0, 6, 2,  1, 3, 7, 1, 7, 5,  0, 1, 5, 0, 5, 4,  2, 6, 7, 2, 7, 3,  0, 2, 3, 0, 3, 1,  4, 5, 7, 4, 7, 6]);

// Which moves carry on from the one before (it ended where this starts), as that one's direction, and whether a path stops
// at the end of each: bead.frag draws a round end only where these leave one showing
function joins(ends: Float32Array) {
	const n = ends.length / 6, out = new Float32Array(n * 3);
	const joined = (i: number) => i > 0 && i < n && ends[i * 6] === ends[i * 6 - 3] && ends[i * 6 + 1] === ends[i * 6 - 2] && ends[i * 6 + 2] === ends[i * 6 - 1];
	for (let i = 0; i < n; i++) {
		if (joined(i)) {
			const dx = ends[i * 6 - 3] - ends[i * 6 - 6], dy = ends[i * 6 - 2] - ends[i * 6 - 5], len = Math.hypot(dx, dy);
			out[i * 3]		= dx / len;
			out[i * 3 + 1]	= dy / len;
		}
		out[i * 3 + 2] = joined(i + 1) ? 0 : 1;
	}
	return out;
}

// a cube for each move, placed by its ends and size
function makeGpuBeads(beads: Beads) {
	const gl = canvas3d.gl;
	const ends = gl.createBuffer()!;
	gl.bindBuffer(gl.ARRAY_BUFFER, ends);
	gl.bufferData(gl.ARRAY_BUFFER, beads.ends, gl.STATIC_DRAW);
	const vao = createVertexArray(gl, beadProgram!.program, {
		a_corner:	{size: 3, data: CUBE_CORNERS},
		a_from:		{size: 3, buffer: ends, stride: 24, offset: 0, divisor: 1},
		a_to:		{size: 3, buffer: ends, stride: 24, offset: 12, divisor: 1},
		a_size:		{size: 2, data: beads.sizes, divisor: 1},
		a_color:	{size: 4, data: beads.colors, divisor: 1},
		a_join:		{size: 3, data: joins(beads.ends), divisor: 1},
	});
	gl.bindVertexArray(vao);
	gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
	gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, CUBE_FACES, gl.STATIC_DRAW);
	gl.bindVertexArray(null);
	return {vao, count: beads.sizes.length / 2};
}

//--- solids ------------------------------------------------------------------

interface GpuSolid {
	data:		SolidData;
	trims:		WebGLTexture;
	faces:		WebGLTexture;		// what each face is, as surface.glsl reads it (see packFaces)
	enclosures:	{vao: WebGLVertexArrayObject, buffer: WebGLBuffer, ranges: Range[][]};	// ranges[glass][curved]: [first, count] of their corners
}
type Range = [number, number];

const TRIM_WIDTH	= 1024;		// as solid.frag reads the trims, and surface.glsl its faces and the faces drawn
const FACE_TEXELS	= 9;
const FACES_UNIT	= 8;

// a colour for each object, the first the meshes' own grey
const SOLID_COLOURS = [[0.72, 0.76, 0.82], [0.86, 0.62, 0.38], [0.5, 0.74, 0.56], [0.62, 0.6, 0.86], [0.86, 0.52, 0.6], [0.5, 0.76, 0.84]];

// numbers as an RGBA32F texture, TRIM_WIDTH texels to a row
function tableTexture(numbers: ArrayLike<number>) {
	const rows = Math.max(Math.ceil(numbers.length / 4 / TRIM_WIDTH), 1), padded = new Float32Array(TRIM_WIDTH * rows * 4);
	padded.set(numbers);
	return canvas3d.createTexture(TRIM_WIDTH, rows, padded, {format: 'rgba32f', min: 'nearest', mag: 'nearest'})!;
}

// what each face is, FACE_TEXELS texels a face as surface.glsl's loadFace reads them: kind, minor, ior, flip; the frame's 12 numbers (its
// columns); domain; one not used (the trim's bands were there, and the headset's app still puts them there); colour (its own, or the
// solid's); material (the defaults are the field's; all 0 where the file gives none); cover
function packFaces(data: SolidData, colour: number[]) {
	const out = new Float32Array(data.faces.length * FACE_TEXELS * 4);
	data.faces.forEach((f, i) => out.set([
		f.kind, f.minor ?? 0, f.material?.ior ?? 1.5, f.flip ? 1 : 0,
		...f.frame,
		...f.domain,
		0, 0, 0, 0,
		...(f.colour ? [f.colour[0], f.colour[1], f.colour[2], f.colour[3] ?? 1] : colour),
		...(f.material ? [f.material.specular ?? 0.25, f.material.roughness ?? 0.4, f.material.metallic ?? 0, 1] : [0, 0, 0, 0]),
		...f.cover, 0,
	], i * FACE_TEXELS * 4));
	return out;
}

function makeGpuSolid(data: SolidData, index: number): GpuSolid {
	// (the enclosures' corners, a_enclosure at location 0 as solid.vert has it: the opaque faces' before the glass's, the flat before the
	// curved, each run drawn at once)
	const gl = canvas3d.gl, ordered = new Float32Array(data.enclosures.length), ranges: Range[][] = [];
	let at = 0;
	for (const glass of [false, true]) {
		const runs: Range[] = [];
		for (const curved of [false, true]) {
			const first = at;
			for (const f of data.faces) {
				if (f.enclosure && isGlass(f) === glass && (f.kind !== 0) === curved) {
					ordered.set(data.enclosures.subarray(f.enclosure[0] * 4, (f.enclosure[0] + f.enclosure[1]) * 4), at * 4);
					at += f.enclosure[1];
				}
			}
			runs.push([first, at - first]);
		}
		ranges.push(runs);
	}
	const vao = gl.createVertexArray()!, buffer = gl.createBuffer()!;
	gl.bindVertexArray(vao);
	gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
	gl.bufferData(gl.ARRAY_BUFFER, ordered, gl.STATIC_DRAW);
	gl.enableVertexAttribArray(0);
	gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);
	gl.bindVertexArray(null);
	return {
		data,
		trims:		tableTexture(data.trims),
		faces:		tableTexture(packFaces(data, [...SOLID_COLOURS[index % SOLID_COLOURS.length], 1])),
		enclosures:	{vao, buffer, ranges},
	};
}

// every face of every solid, from its enclosure (see solid.vert); `pick` as drawMeshes has it, the instance being the solid's number after the meshes'
// Faces whose colour is transparent are glass: picked as the rest are, but in the picture drawn after everything opaque (see drawGlass)
const isGlass = (face: SolidFace) => (face.colour?.[3] ?? 1) < 0.999;

// glass: the opaque faces alone (false); the glass's far sides then near ones, blended over what is behind them ('blend'); its far
// sides into the exits picture ('exits'); its near sides, seen through ('refract'). Glass leaves the depth as it was.
type GlassPass = false | 'blend' | 'exits' | 'refract';
const GLASS_SIDES = {blend: [1, 2], exits: [1], refract: [2]};

function drawSolids(cam: Camera, global: Record<string, any>, glass: GlassPass = false) {
	const gl = canvas3d.gl;
	if (!solidProgram || !flatProgram || !objects.some(o => o.solid && (!glass || o.solid.data.faces.some(isGlass))))
		return;
	const picture = !global.u_pick, programs = [flatProgram, solidProgram];
	if (glass && glass !== 'exits')
		gl.depthMask(false);
	for (const p of programs) p.use({...global,
		u_viewProj: cam.viewProj.flat(),
		u_pixel:	cam.pixel,
		u_trims:	0,
		u_faces:	FACES_UNIT,
		u_glass:	glass === 'exits' ? 1 : glass === 'refract' ? 2 : 0,
	});
	gl.enable(gl.CULL_FACE);
	for (const [index, {solid, transform}] of objects.entries()) {
		if (!solid)
			continue;
		// each where it is placed: the camera taken into its own frame
		// (with the camera outside the solid's box, the backs of its faces are hidden behind their fronts: solid.frag leaves them out,
		// where an edge's two faces might otherwise both miss a pixel by a hair and show one's back through)
		const m = placedMatrix(transform), eye = m.inverse().mulPos(cam.eye), e = eye._values, faces = solid.data.faces;
		const outside = [0, 1, 2].some(i => faces.every(f => f.box[i] > e[i]) || faces.every(f => f.box[i + 3] < e[i]));
		for (const p of programs) p.use({
			u_model: affine(m.flat()), u_normals: float3x3(m.x, m.y, m.z).inverse().transpose().flat(), u_eye: e,
			u_instance: index, u_selected: selected.has(index) ? 1 : 0, u_backs: outside ? 2 : global.u_backs ?? 0,
		});
		// (the enclosures' fronts are outwards, which a mirror turns round)
		gl.frontFace(m.x.dot(m.y.cross(m.z)) < 0 ? gl.CW : gl.CCW);
		canvas3d.bindTexture2D(solid.trims, 0);
		canvas3d.bindTexture2D(solid.faces, FACES_UNIT);
		gl.bindVertexArray(solid.enclosures.vao);
		// all its faces drawn at once, for each side a pass keeps (a glass's far sides before its near ones): the flat faces first, which
		// the depth test can pass over before their pixels are worked out, their quads culled to the side the pass keeps (both where the
		// eye may see their backs); then the curved, their enclosures' backs culled (a ray to any point enters through a front)
		const runs = !picture ? solid.enclosures.ranges : [solid.enclosures.ranges[glass ? 1 : 0]];
		for (const sides of glass ? GLASS_SIDES[glass] : [0]) {
			for (const curved of [0, 1]) {
				const cull = curved ? gl.BACK : sides === 1 ? gl.FRONT : sides === 2 || outside ? gl.BACK : 0;
				if (cull)
					gl.cullFace(cull);
				else
					gl.disable(gl.CULL_FACE);
				programs[curved].use({u_sides: sides});
				for (const run of runs) {
					const [first, count] = run[curved];
					if (count)
						gl.drawArrays(gl.TRIANGLES, first, count);
				}
				gl.enable(gl.CULL_FACE);
			}
		}
	}
	gl.disable(gl.CULL_FACE);
	gl.bindVertexArray(null);
	gl.depthMask(true);
	gl.frontFace(gl.CCW);
}


// The glass, drawn last: seen through, bent at both its sides (solid.frag's glassThrough), where float pictures can be drawn into; else
// blended over what is behind it, unbent. What was drawn before it is copied (u_behind), and its far sides drawn into the exits picture,
// both the size of the view being drawn into.
const BEHIND_UNIT = 10, EXITS_UNIT = 11;
let glassPictures: {width: number, height: number, behind: Offscreen, exits: Offscreen} | undefined;
let refracts: boolean | undefined;
const linear = (o: Offscreen) => {
	const gl = canvas3d.gl;
	gl.bindTexture(gl.TEXTURE_2D, o.texture);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
	gl.bindTexture(gl.TEXTURE_2D, null);
	return o;
};

function drawGlass(cam: Camera, global: Record<string, any>) {
	const gl = canvas3d.gl;
	if (!solidProgram || !objects.some(o => o.solid?.data.faces.some(isGlass)))
		return;
	refracts ??= !!gl.getExtension('EXT_color_buffer_float');
	const [x, y, width, height] = gl.getParameter(gl.VIEWPORT) as Int32Array;
	const target = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
	if (refracts && (glassPictures?.width !== width || glassPictures.height !== height)) {
		glassPictures?.behind.delete();
		glassPictures?.exits.delete();
		glassPictures = undefined;
		try {
			glassPictures = {width, height, behind: linear(canvas3d.createOffscreen(width, height, 'rgba8')), exits: canvas3d.createOffscreen(width, height, 'rgba32f', true)};
		} catch {
			refracts = false;
		}
		gl.bindFramebuffer(gl.FRAMEBUFFER, target);
	}
	if (!refracts || !glassPictures) {
		drawSolids(cam, global, 'blend');
		return;
	}
	const {behind, exits} = glassPictures;
	gl.bindFramebuffer(gl.READ_FRAMEBUFFER, target);
	gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, behind.framebuffer);
	gl.blitFramebuffer(x, y, x + width, y + height, 0, 0, width, height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
	if (gl.getError() !== gl.NO_ERROR) {
		// (a view whose picture cannot be copied: a multisampled one of another format)
		refracts = false;
		gl.bindFramebuffer(gl.FRAMEBUFFER, target);
		drawSolids(cam, global, 'blend');
		return;
	}
	const clear = gl.getParameter(gl.COLOR_CLEAR_VALUE) as Float32Array;
	exits.begin();
	gl.disable(gl.BLEND);
	gl.clearColor(0, 0, 0, 0);
	gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
	gl.clearColor(clear[0], clear[1], clear[2], clear[3]);
	drawSolids(cam, global, 'exits');
	gl.bindFramebuffer(gl.FRAMEBUFFER, target);
	gl.viewport(x, y, width, height);
	gl.enable(gl.BLEND);
	canvas3d.bindTexture2D(behind.texture, BEHIND_UNIT);
	canvas3d.bindTexture2D(exits.texture, EXITS_UNIT);
	drawSolids(cam, {...global, u_behind: BEHIND_UNIT, u_exits: EXITS_UNIT, u_behindDecoded: 0}, 'refract');
	canvas3d.bindTexture2D(null, BEHIND_UNIT);
	canvas3d.bindTexture2D(null, EXITS_UNIT);
}

//--- a .scad file's field ----------------------------------------------------
//
// Sphere traced by sdf.frag with the file's map() spliced in, as one more thing in the scene: it writes the depth of where each ray
// meets the surface, and nothing where it meets nothing. It is an object as the others are, last, placed where the extension puts it
// (on the bed, if it keeps it there), but not moved by hand: it is what the file's text says, and follows it.

let shaders:		Shaders | undefined;
let fieldProgram:	ShaderProgram | undefined;
let fieldCode		= '';
let debug			= 0;		// h: 0 the picture, 1 the marching steps taken per pixel

// The big unions the generator does not unroll (see sdf.ts's emitBatch) keep their leaves in a float texture, one RGBA32F texel to four
// numbers and 1024 texels to a row, which sdBatch() walks
const BATCH_UNIT	= 2;
let batchTexture:	WebGLTexture | null = null;

// the field's shader made for its code, unless it is the one there is; its numbers sent up whatever they are
function setField(field: FieldData | undefined) {
	if (batchTexture)
		canvas3d.deleteTexture(batchTexture);
	batchTexture = null;
	if (!field || !shaders) {
		fieldProgram	= undefined;
		fieldCode		= '';
		return;
	}
	if (field.code !== fieldCode || !fieldProgram) {
		fieldProgram	= undefined;
		fieldCode		= field.code;
		// (a shader that will not compile is said so, and nothing is drawn of the field)
		fieldProgram	= canvas3d.createProgram(shaders.floorVert, shaders.fieldFrag.replace('//@sdf', field.code), rectGeometry);
	}
	if (field.data.length) {
		const rows = Math.ceil(field.data.length / 4 / 1024), padded = new Float32Array(rows * 1024 * 4);
		const most = canvas3d.gl.getParameter(canvas3d.gl.MAX_TEXTURE_SIZE) as number;
		if (rows > most)
			post({command: 'error', message: `The field's data needs ${rows} rows of 1024 texels; this GPU allows ${most} (a texture() too big?)`});
		padded.set(field.data);
		batchTexture = canvas3d.createTexture(1024, rows, padded, {format: 'rgba32f', min: 'nearest', mag: 'nearest'});
	}
}

// the box of a field in its own frame
const fieldBox = ({center: c, half: h}: FieldData) => float3.extent.from([float3(c.x - h.x, c.y - h.y, c.z - h.z), float3(c.x + h.x, c.y + h.y, c.z + h.z)]);
// a point of the view's world in the field's frame, where the extension finds its parts
const fieldPoint = ({transform}: Thing, p: float3) => placedMatrix(transform).inverse().mulPos(p);

// How long one draw call of a band of rows may take, and how many rows the first has. A field can cost seconds a frame (a big union whose
// boxes all overlap prunes nothing), and one call that long is what the GPU's watchdog kills the whole GPU process for. So on the screen
// it is drawn in bands of rows, each followed by a one-pixel read-back that waits for it, a band made larger only while those so far
// were quick.
const BAND_MS		= 30;
const FIRST_BAND	= 8;

// the field, with the camera's uniforms; `pick` as drawMeshes has it
function drawField(cam: Camera, pick: number) {
	const index = objects.findIndex(o => o.field), object = objects[index], field = object?.field;
	if (!fieldProgram || !field)
		return;
	const c = field.center, h = field.half;
	if (batchTexture)
		canvas3d.bindTexture2D(batchTexture, BATCH_UNIT);
	// the camera in the field's frame, where it is marched: its axes (for the light) and the clip plane, at its distance in the view's
	// units, there too
	const m = placedMatrix(object.transform), inverse = m.inverse(), toClip = matmulExt(cam.viewProj, m);
	const axis = (v: float3) => normalise(inverse.mulDir(v)), ahead = cam.basis.z.neg();
	const uniforms = {
		u_center:		[c.x, c.y, c.z],
		u_half:			[h.x, h.y, h.z],
		u_origin:		inverse.mulPos(cam.eye)._values,
		u_basis:		float3x3(axis(cam.basis.x), axis(cam.basis.y), axis(cam.basis.z)).flat(),
		u_viewProj:		toClip.flat(),
		u_unproject:	toClip.inverse().flat(),
		u_model:		affine(m.flat()),
		u_cut:			[m.x.dot(ahead), m.y.dot(ahead), m.z.dot(ahead), ahead.dot(m.w.sub(cam.eye)) - cam.near],
		u_floorOn:		floorOn ? 1 : 0,
		u_debug:		pick ? 0 : debug,
		u_near:			cam.near,
		u_band:			size() * 0.01,
		u_pick:			pick,
		u_instance:		index,
		u_plain:		view.colours ? 0 : 1,
		...lightUniforms(),
		u_pixel:		cam.pixel,
		u_labelPixel:	cam.pixel,
		u_batch:		BATCH_UNIT,
		...glyphUniforms(),
		...roomUniforms(cam),
	};
	// (in one call where a read-back would not wait for it alone: the picker's one pixel, a headset's frame)
	const gl = canvas3d.gl, target = gl.getParameter(gl.FRAMEBUFFER_BINDING);
	if (pick || (target && target !== lumeViews?.framebuffer)) {
		fieldProgram.draw(uniforms);
		return;
	}
	const [x, y0, width, rows] = gl.getParameter(gl.VIEWPORT) as Int32Array;
	const pixel = new Uint8Array(4);
	let band = FIRST_BAND, worst = 0;
	gl.enable(gl.SCISSOR_TEST);
	for (let y = 0; y < rows;) {
		const n = Math.min(band, rows - y);
		gl.scissor(x, y0 + y, width, n);
		const t0 = performance.now();
		fieldProgram.draw(uniforms);
		gl.readPixels(x, y0 + y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
		worst = Math.max(worst, (performance.now() - t0) / n);
		y += n;
		band = Math.max(1, Math.min(band * 2, Math.floor(BAND_MS / Math.max(worst, 1e-3))));
	}
	gl.disable(gl.SCISSOR_TEST);
}

// While the view is being moved a field is drawn at a fraction of the size, and at full size once it has been still for a moment: the
// cost of a frame is the pixels in it
const MOVING_SCALE	= 0.5;
const SETTLE_MS		= 180;
let renderScale		= 1;
let settle:			number | undefined;
function moving() {
	if (!fieldProgram)
		return;
	renderScale = MOVING_SCALE;
	clearTimeout(settle);
	settle = setTimeout(() => {
		renderScale = 1;
		render();
	}, SETTLE_MS);
}

// the box everything placed is in, from each object's own box turned by where it is placed
function measure() {
	const ext = new float3.extent;
	objects.forEach((_, i) => cornersOf(i).forEach(p => ext.add(p)));
	const empty = ext.min.x > ext.max.x;
	center	= empty ? float3(0, 0, 0) : ext.centre();
	half	= empty ? float3(1, 1, 1) : ext.size().scale(0.5).max(float3(1e-6, 1e-6, 1e-6));
	scheduleLabels();
}


//--- the objects' names ------------------------------------------------------

// The names of the objects over the view, as the scad viewer names its parts, when the model has several named (a model the scad
// viewer made, a 3MF of named objects); not more than this many, which would cover the picture
const MOST_LABELS = 40;
// (a field's parts name where they are called, which a click on one shows)
const labels = new Labels(orbit, {
	seen:	(x, y) => pickAt(x, y)?.pos,
	click:	label => {
		const loc = (label as Label & PartInfo).loc;
		if (loc)
			post({command: 'reveal', loc});
	},
});

// (found once the picture is up and the model has stopped changing, not in the way of showing it: a meshed model is millions of triangles)
let labelTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleLabels() {
	clearTimeout(labelTimer);
	labelTimer = setTimeout(() => { labels.set(labelsOf()); render(); }, 300);
}

// Where each named object's label hangs: over the middle of its box's top. (A point the model hides from the view is dimmed by the labels.)
// A field's are its parts', where the extension put them.
function labelsOf(): Label[] {
	const field = objects.find(o => o.field);
	if (field) {
		const m = placedMatrix(field.transform);
		return field.field!.labels.map(l => ({...l, anchor: m.mulPos(float3(l.anchor.x, l.anchor.y, l.anchor.z)), title: l.loc ? `${where(l)}: click to show the call` : l.name}));
	}
	const named = objects.flatMap((o, i) => o.name ? [i] : []);
	if (named.length < 2 || named.length > MOST_LABELS)
		return [];
	return named.flatMap(i => {
		const box = new float3.extent;
		cornersOf(i).forEach(p => box.add(p));
		const mid = box.centre();
		return box.min.x > box.max.x ? [] : [{name: objects[i].name, anchor: {x: mid.x, y: mid.y, z: box.max.z}}];
	});
}

//--- choosing objects, and moving, turning and scaling them --------------------
//
// A click on an object chooses it (Shift adds or takes it away), a click on nothing chooses none, Cmd/Ctrl+A every one. What is chosen
// is drawn tinted, in its box, with a handle (manipulator.ts) at the middle of them all; dragging one of them moves them all across the
// floor, and the handle moves, turns and scales them. Escape gives up a drag, or else chooses none. A transform is the page's own while
// it is dragged, then sent to the extension as an edit, which keeps the model's placements and undoes them.

const selected	= new Set<number>();
const overlay	= createElement('canvas', { id: 'overlay', style: {position: 'absolute', inset: '0', width: '100%', height: '100%', pointerEvents: 'none'}});
canvas.after(overlay);
const manipulator = new Manipulator(canvas, orbit);

function choose(instance: number | undefined, add: boolean) {
	if (!add)
		selected.clear();
	if (instance !== undefined) {
		if (add && selected.has(instance))
			selected.delete(instance);
		else
			selected.add(instance);
	}
	changedSelection();
}
function chooseAll() {
	selected.clear();
	objects.forEach((o, i) => o.movable && selected.add(i));
	changedSelection();
}
function changedSelection() {
	showInfo();
	menu.refresh();
	render();
}

// the corners of an object's box where it is placed, in the view's world (z up)
function cornersOf(i: number) {
	const {box, transform} = objects[i], m = placedMatrix(transform);
	return !box || box.min.x > box.max.x ? [] : Array.from({length: 8}, (_, c) => m.mulPos(float3(c & 1 ? box.max.x : box.min.x, c & 2 ? box.max.y : box.min.y, c & 4 ? box.max.z : box.min.z)));
}
function selectionBox() {
	const box = new float3.extent;
	for (const i of selected)
		for (const p of cornersOf(i))
			box.add(p);
	return box.min.x > box.max.x ? undefined : box;
}

// a transform of the view's world made one of the file's (the frame the instances' transforms are in)
function fileFrame(by: float3x4) {
	return up == 'z' ? by : inv_Y_UP.to3x4().mulAffine(by).mulAffine(Y_UP);
}
const columns = (a: number[]) => float3x4(float3(a[0], a[1], a[2]), float3(a[3], a[4], a[5]), float3(a[6], a[7], a[8]), float3(a[9], a[10], a[11]));

// the chosen instances given transforms, an edit the extension keeps
function place(label: string, transforms: Map<number, float3x4>) {
	for (const [i, t] of transforms)
		objects[i].transform = t;
	post({command: 'place', label, placements: [...transforms].map(([instance, t]) => ({instance, transform: t.flat()}))});
	measure();
	render();
}

// What a drag of the handle, or of the objects, does to them: each is transformed from where it was when the drag began, and the
// whole is one edit when it is let go. `click`: what a press that did not move does instead.
function transforming(label: string, click?: () => void): ManipulatorDrag {
	const from = new Map([...selected].map(i => [i, objects[i].transform]));
	let changed = false;
	return {
		change: (by, what) => {
			const f = fileFrame(by);
			for (const [i, t] of from)
				objects[i].transform = f.mulAffine(t);
			changed = true;
			showTip(what);
			render();
		},
		end: commit => {
			hideTooltip();
			if (commit && changed) {
				place(label, new Map([...from.keys()].map(i => [i, objects[i].transform])));
				return;
			}
			for (const [i, t] of from)
				objects[i].transform = t;
			render();
			if (!commit)
				click?.();
		},
	};
}
const labelOf = (kind: string) => kind === 'rotate' ? 'Rotate' : kind === 'scale' || kind === 'uniform' ? 'Scale' : 'Move';

// what a move snaps to: a round number about a twentieth of the model
function snapStep() {
	const s = size() / 20, p = 10 ** Math.floor(Math.log10(s)), k = s / p;
	return (k < 2 ? 1 : k < 5 ? 2 : 5) * p;
}

// the chosen lowered or raised to stand on the floor, together (each as it is, the lowest of them at 0)
function toFloor() {
	let lowest = Infinity;
	for (const i of selected) {
		// a mesh by its corners; a solid or a field by its box (which a solid's curved face may make a little low)
		const {mesh, transform} = objects[i], p = mesh !== undefined ? gpuMeshes[mesh].data.positions : undefined, m = placedMatrix(transform);
		if (!p) {
			lowest = Math.min(lowest, ...cornersOf(i).map(p => p.z));
			continue;
		}
		for (let j = 0; j < p.length; j += 3)
			lowest = Math.min(lowest, m.mulPos(float3(p[j], p[j + 1], p[j + 2])).z);
	}
	if (Number.isFinite(lowest) && Math.abs(lowest) > 1e-9) {
		const f = fileFrame(float3x4(float3(1, 0, 0), float3(0, 1, 0), float3(0, 0, 1), float3(0, 0, -lowest)));
		place('Lay on the floor', new Map([...selected].map(i => [i, f.mulAffine(objects[i].transform)])));
	}
}

function showTip(text: string) {
	tooltip.textContent = text;
	const c = manipulator.pivot && orbit.toview().mulPos(manipulator.pivot);
	const rect = canvas.getBoundingClientRect();
	const x = c ? (1 + c.x * orbit.fovy * rect.height / rect.width / -c.z) * rect.width / 2 : rect.width / 2;
	const y = c ? (1 - c.y * orbit.fovy / -c.z) * rect.height / 2 : rect.height / 2;
	tooltip.style.left	= `${x + 16}px`;
	tooltip.style.top	= `${y + 16}px`;
	tooltip.classList.remove('hidden');
}

// the boxes of the chosen and the handle, over the picture
function drawOverlay() {
	const ratio = window.devicePixelRatio || 1, w = Math.round(canvas.clientWidth * ratio), h = Math.round(canvas.clientHeight * ratio);
	if (overlay.width !== w || overlay.height !== h) {
		overlay.width = w;
		overlay.height = h;
	}
	const ctx = overlay.getContext('2d')!;
	ctx.setTransform(1, 0, 0, 1, 0, 0);
	ctx.clearRect(0, 0, w, h);
	for (const i of [...selected])
		if (!objects[i]?.movable)
			selected.delete(i);
	const box = selectionBox();
	manipulator.pivot	= box?.centre();
	manipulator.step	= snapStep();
	if (!box)
		return;
	ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
	const toView = orbit.toview(), rect = canvas.getBoundingClientRect();
	const screen = (p: float3) => {
		const v = toView.mulPos(p);
		return v.z >= 0 ? undefined : {x: (1 + v.x * orbit.fovy * rect.height / rect.width / -v.z) * rect.width / 2, y: (1 - v.y * orbit.fovy / -v.z) * rect.height / 2};
	};
	ctx.strokeStyle = 'rgba(255, 170, 60, 0.85)';
	ctx.lineWidth = 1;
	ctx.setLineDash([4, 3]);
	ctx.beginPath();
	for (const i of selected) {
		const corners = cornersOf(i).map(screen);
		for (let c = 0; c < 8; c++)
			for (const bit of [1, 2, 4]) {
				const a = corners[c], b = corners[c | bit];
				if (!(c & bit) && a && b) {
					ctx.moveTo(a.x, a.y);
					ctx.lineTo(b.x, b.y);
				}
			}
	}
	ctx.stroke();
	ctx.setLineDash([]);
	manipulator.draw(ctx);
}

// over the view in the pointer's stack: the handle, and presses on the objects
Input.on(canvas).add({
	press: e => {
		if (e.button !== 0 || !model || menu.isOpen)
			return undefined;
		const part = manipulator.hit(e);
		if (part) {
			hideTooltip();
			return manipulator.drag(part, e, transforming(labelOf(part.kind)));
		}
		const hit = pickAt(e.clientX, e.clientY), instance = hit && objects[hit.instance]?.movable ? hit.instance : undefined;
		if (instance !== undefined && selected.has(instance) && !e.shiftKey) {
			hideTooltip();
			return manipulator.dragOnPlane(hit!.pos, float3(0, 0, 1), e, transforming('Move', () => choose(instance, false)));
		}
		// anywhere else a drag pans the view, as it would without this, and a click chooses
		const hold = orbit.hold(e);
		return {
			move:	hold?.move,
			end:	(up, moved) => {
				hold?.end?.(up, moved);
				if (!moved)
					choose(instance, e.shiftKey);
			},
		};
	},
	hover: e => {
		const part = manipulator.hit(e);
		if (JSON.stringify(part) !== JSON.stringify(manipulator.hovered)) {
			manipulator.hovered = part;
			render();
		}
		return part ? 'pointer' : undefined;
	},
	leave: () => {
		if (manipulator.hovered) {
			manipulator.hovered = undefined;
			render();
		}
	},
	key: e => {
		if (e.altKey)
			return false;

		switch (e.key.toLowerCase()) {
			case 'escape':
				if (manipulator.cancel())
					return true;
				if (selected.size) {
					choose(undefined, false);
					return true;
				}
				break;
			case 'a':
				if (command(e)) {
					chooseAll();
					e.preventDefault();
					return true;
				}
				break;
			case 'g':
				floorOn = !floorOn;
				menu.refresh();
				render();
				return true;
			case 'u':
				setUp(up === 'z' ? 'y' : 'z');
				return true;
			case 'l':
				labels.on = !labels.on;
				render();
				return true;
			case 'h':
				if (!fieldProgram)
					return false;
				debug = debug ? 0 : 1;
				showInfo();
				render();
				return true;
			case 'w':
				view.display = view.display === 'solid' ? 'edges' : view.display === 'edges' ? 'wire' : 'solid';
				menu.refresh();
				render();
				return true;
			case 'p':
				benchmark();
				return true;
		}
		return false;
	},
}, Place.editor);

function home() {
	// (and in a headset, in front of the eyes again)
	placedInRoom = false;
	// from in front, to the right and above, whatever is drawn, but for what a .scad file asks for itself, drawn as its field or its
	// solids (all of which are then placed alike, and what it looks at with them)
	const cam = model?.follows?.camera ?? {}, rad = (deg: number) => deg * Math.PI / 180;
	const turn = cam.vpr ? float3.rotateZ(rad(cam.vpr.z)).matmul(float3.rotateY(rad(cam.vpr.y))).matmul(float3.rotateX(rad(cam.vpr.x)))
		: float3.rotateZ(rad(25)).matmul(float3.rotateX(rad(55)));
	orbit.fovy = cam.vpf === undefined ? DEFAULT_FOVY : 1 / Math.tan(rad(cam.vpf) / 2);
	orbit.look(cam.vpt && objects.length ? placedMatrix(objects[0].transform).mulPos(float3(cam.vpt.x, cam.vpt.y, cam.vpt.z)) : center, cam.vpd ?? size() / Math.sin(Math.atan(1 / orbit.fovy)) * 1.1, turn as float3x3);
}

let frame = 0;
function render() {
	frame ||= requestAnimationFrame(() => {
		frame = 0;
		draw();
	});
}

// the near clip, as a percentage of the way from the model's nearest to its farthest extent along the view; 0 for none
let near = 0;
function nearDistance() {
	if (!near)
		return 0;
	const m = orbit.toview();
	const s = size(), nearest = -m.mulPos(center).z - s;
	return nearest + near / 100 * 2 * s;
}
// What a picture is drawn from: the camera in the model's world (z up), on the screen (screenCamera) or one eye of a headset
interface Camera {
	viewProj:	float4x4;
	eye:		float3;
	basis:		float3x3;			// its right, up and back axes
	pixel:		number;				// how wide a pixel is, one unit from the camera
	near:		number;				// the clip plane's distance in front of it, 0 for none
	room?:		EyeRoom;			// in AR, what of the room hides the model from this eye (see roomdepth.glsl)
}
function screenCamera(): Camera {
	const near = nearDistance();
	return {
		viewProj:	matmulExt(orbit.projection(center, near || undefined), orbit.toview()),
		eye:		orbit.eye,
		basis:		orbit.basis,
		pixel:		2 / (orbit.fovy * canvas.height),
		near,
	};
}

// the model and the floor, into the framebuffer and viewport that are bound
function drawScene(cam: Camera, floor = floorOn) {
	canvas3d.gl.depthMask(true);
	const global = {
		u_origin:	cam.eye._values,
		u_basis:	cam.basis.flat(),
		u_near:		cam.near,
		u_band:		size() * 0.01,
		u_shade:	view.shading === 'smooth' || view.shading === 'backlit' ? 0 : view.shading === 'flat' ? 1 : 2,
		u_wire:		view.display === 'solid' ? 0 : view.display === 'edges' ? 1 : 2,
		u_plain:	view.colours ? 0 : 1,
		u_backs:	view.backs === 'tint' ? 0 : 1,
		...lightUniforms(),
		u_pick:		0,//pick,
		...roomUniforms(cam)
	};

	drawMeshes(cam, global);
	drawSolids(cam, global);
	drawField(cam, 0);
	if (floor)
		floorProgram!.draw({
			u_half:			half._values,
			u_origin:		cam.eye._values,
			u_basis:		cam.basis.flat(),
			u_viewProj:		cam.viewProj.flat(),
			u_unproject:	cam.viewProj.inverse().flat(),
			u_near:			cam.near,
			u_band:			size() * 0.01,
			u_pixel:		cam.pixel,
			// (the floor's numbers keep their size on the screen while the picture is drawn small)
			u_labelPixel:	cam.pixel * (cam === screen ? renderScale : 1),
			...glyphUniforms(),
			...lightUniforms(),
		});
	drawGlass(cam, global);
}

let screen: Camera | undefined;		// the camera of the picture on the screen being drawn
function draw() {
	gizmo.show(true);
	const full = canvas3d.resize();
	if (renderScale !== 1 && fieldProgram && !lumeWeave) {
		canvas.width	= Math.max(1, Math.floor(full.x * renderScale));
		canvas.height	= Math.max(1, Math.floor(full.y * renderScale));
	}
	canvas3d.initViewport();
	const gl = canvas3d.gl;
	gl.bindFramebuffer(gl.FRAMEBUFFER, null);

	gl.clearColor(0.08, 0.09, 0.11, 1);
	gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
	if (!program || !floorProgram)
		return;
	if (lumeWeave) {
		drawLume(lumeWeave);
	} else {
		drawScene(screen = screenCamera());
		screen = undefined;
	}

	drawOverlay();
	if (menu.isOpen)
		menu.openBackdrop?.draw();
	labels.place();
}

new ResizeObserver(draw).observe(canvas);

//--- what is under the cursor ------------------------------------------------

let pickTarget: Offscreen | undefined;

// what turns clip space so the pixel under (ndcX, ndcY) fills the viewport: for drawing that one pixel alone
function pickWindow(ndcX: number, ndcY: number, width: number, height: number): float4x4 {
	return float4x4(
		float4(width, 0, 0, 0),
		float4(0, height, 0, 0),
		float4(0, 0, 1, 0),
		float4(-ndcX * width, -ndcY * height, 0, 1)
	);
}

// The mesh under a point of the canvas, drawn again for that one pixel: its position and instance, then its face and
// its colour, each a pass since a pass has one vec4 to give. undefined where there is no mesh.
function pickAt(clientX: number, clientY: number, full = false) {
	if (!program || !model)
		return undefined;
	pickTarget ??= canvas3d.createOffscreen(1, 1, 'rgba32f', true);
	const rect	= canvas.getBoundingClientRect();
	const ndcX	= ((clientX - rect.left) / rect.width) * 2 - 1, ndcY = 1 - ((clientY - rect.top) / rect.height) * 2;
	
	const cam = {...screenCamera(), viewProj: matmul(pickWindow(ndcX, ndcY, rect.width, rect.height), matmulExt(orbit.projection(center, rect.width / rect.height), orbit.toview()))};
	const gl = canvas3d.gl;
	gl.disable(gl.BLEND);

	const read = (mode: number) => {
		const global = {
			u_origin:	cam.eye._values,
			u_basis:	cam.basis.flat(),
			u_near:		cam.near,
			u_band:		size() * 0.01,
			u_shade:	view.shading === 'smooth' || view.shading === 'backlit' ? 0 : view.shading === 'flat' ? 1 : 2,
			u_wire:		view.display === 'solid' ? 0 : view.display === 'edges' ? 1 : 2,
			u_plain:	view.colours ? 0 : 1,
			u_backs:	view.backs === 'tint' ? 0 : 1,
			u_pick:		mode,
			...lightUniforms(),
			...roomUniforms(cam)
		};
		pickTarget!.begin();
		gl.clearColor(0, 0, 0, -1);
		gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
		drawMeshes(cam, global);
		drawSolids(cam, global);
		drawField(cam, mode);
		const pixels = pickTarget!.readPixels();
		pickTarget!.end();
		return [...pixels];
	};
	const first = read(1);
	const result = first[3] < 0 ? undefined : {
		pos:		float3.load(first),
		instance:	Math.round(first[3]),
		face:		full ? Math.round(read(2)[0]) : -1,
		colour:		full ? float4.load(read(3)) : undefined,
	};
	gl.enable(gl.BLEND);
	return result;
}

// where the cursor's ray meets the floor, when the floor is drawn and in front
function floorAt(clientX: number, clientY: number) {
	const rd = orbit.basis.mul(orbit.ray(clientX, clientY));
	const t = -orbit.eye.z / rd.z;
	return floorOn && t > 0 && Number.isFinite(t) ? orbit.eye.add(rd.scale(t)) : undefined;
}

function hideTooltip() {
	tooltip.classList.add('hidden');
}

const SURFACE_NAMES = ['plane', 'sphere', 'cylinder', 'cone', 'torus'];

function pick(clientX: number, clientY: number) {
	const hit = pickAt(clientX, clientY, true);
	if (!manipulator.hovered)
		canvas.style.cursor = hit && selected.has(hit.instance) ? 'move' : '';
	if (!hit || !model) {
		hideTooltip();
		return;
	}
	const object	= objects[hit.instance];
	if (object?.field) {
		pickField(hit, object, clientX, clientY);
		return;
	}
	const solid		= object?.solid?.data;
	const data		= object?.mesh !== undefined ? gpuMeshes[object.mesh].data : undefined;
	const p3		= (v: float3) => `${v.x.toFixed(3)}, ${v.y.toFixed(3)}, ${v.z.toFixed(3)}`;
	const label		= data && hit.face >= 0 ? data.labels[data.faceLabels[hit.face]] : solid ? SURFACE_NAMES[solid.faces[hit.face]?.kind] : '';
	const c			= hit.colour!;
	tooltip.textContent = [
		`(${p3(hit.pos)})${model.unit ? ` ${model.unit}` : ''}`,
		`${hit.pos.sub(orbit.eye).len().toFixed(2)} from the camera`,
		`${object?.name || 'object'}, ${data?.beads ? 'move' : 'face'} ${hit.face}${label ? `: ${label}` : ''}`,
		`rgb(${[c.x, c.y, c.z].map(v => Math.round(v * 255)).join(', ')})${c.w < 0.99 ? `, alpha ${c.w.toFixed(2)}` : ''}`,
	].join('\n');
	const rect = canvas.getBoundingClientRect();
	tooltip.style.left	= `${clientX - rect.left + 14}px`;
	tooltip.style.top	= `${clientY - rect.top + 14}px`;
	tooltip.classList.remove('hidden');
}

// What the tooltip says of a point of the field: where it is, its material, and the parts of the file it is in, which the extension (which
// has the field) answers. Until it does, the tooltip keeps those of the last point answered, rather than going without and the text
// jumping as the pointer moves; an answer replaces them if it is for a later point than theirs.
let picks = 0;
let partsShown: {which: number, lines: string[]} = {which: 0, lines: []};
let pointLines: string[] = [];
const showParts = () => tooltip.textContent = [...partsShown.lines, ...pointLines].join('\n');

function pickField(hit: {pos: float3, face: number, colour?: float4}, object: Thing, clientX: number, clientY: number) {
	const which = ++picks, c = hit.colour!;
	const p3 = (v: float3) => `${v.x.toFixed(2)}, ${v.y.toFixed(2)}, ${v.z.toFixed(2)}`;
	pointLines = [
		`(${p3(hit.pos)}) mm`,
		`${hit.pos.sub(orbit.eye).len().toFixed(1)} mm from the camera`,
		`material ${hit.face}: rgb(${[c.x, c.y, c.z].map(v => Math.round(v * 255)).join(', ')})${c.w < 0.99 ? `, opacity ${c.w.toFixed(2)}` : ''}`,
	];
	showParts();
	const rect = canvas.getBoundingClientRect();
	tooltip.style.left	= `${clientX - rect.left + 14}px`;
	tooltip.style.top	= `${clientY - rect.top + 14}px`;
	tooltip.classList.remove('hidden');
	askParts(fieldPoint(object, hit.pos), parts => {
		if (which < partsShown.which)
			return;
		partsShown = {which, lines: [chain(parts), where(innermost(parts))].filter(Boolean)};
		if (!tooltip.classList.contains('hidden'))
			showParts();
	});
}

// where a part's call is in the tooltip and a label's title: the file and line
const where = (part?: PartInfo) => part?.loc ? `${part.loc.filename.split(/[\\/]/).pop()}:${part.loc.line}` : '';
// the parts' names, outermost first, a name called in itself (a recursive module) once with how many deep
function chain(parts: PartInfo[]) {
	const runs: {name: string, n: number}[] = [];
	for (const {name} of parts) {
		const last = runs[runs.length - 1];
		if (last?.name === name)
			last.n++;
		else
			runs.push({name, n: 1});
	}
	return runs.map(r => r.n > 1 ? `${r.name} \u00d7${r.n}` : r.name).join(' \u203a ');
}
// the innermost of the parts at a point whose call is written somewhere (one run from the menu is not)
const innermost = (parts: PartInfo[]) => [...parts].reverse().find(p => p.loc);

// One question about parts is out at a time, and of those asked meanwhile only the last is asked next: the pointer moves faster than a
// big field is walked
let partsBusy = false;
let partsNext: (() => void) | undefined;
function askParts(p: float3, answer: (parts: PartInfo[]) => void) {
	const ask = () => {
		partsBusy = true;
		RPC<PartInfo[]>({command: 'partsAt', p: {x: p.x, y: p.y, z: p.z}}).then(answer, () => {}).finally(() => {
			partsBusy = false;
			const next = partsNext;
			partsNext = undefined;
			next?.();
		});
	};
	if (partsBusy)
		partsNext = ask;
	else
		ask();
}

// a double click on the field shows where the innermost call that drew the point is written
canvas.addEventListener('dblclick', event => {
	const hit = pickAt(event.clientX, event.clientY), object = hit && objects[hit.instance];
	if (object?.field)
		askParts(fieldPoint(object, hit!.pos), parts => {
			const loc = innermost(parts)?.loc;
			if (loc)
				post({command: 'reveal', loc});
		});
});

// one pick a frame, for the last position the pointer reached
let pickPending: {x: number, y: number} | undefined;
let pickFrame = 0;
function schedulePick(clientX: number, clientY: number) {
	pickPending = {x: clientX, y: clientY};
	pickFrame ||= requestAnimationFrame(() => {
		pickFrame = 0;
		if (pickPending)
			pick(pickPending.x, pickPending.y);
	});
}

// (not over the handle, nor while anything is dragged: a drag of the handle says what it is doing there)
canvas.addEventListener('pointermove', event => {
	if (manipulator.hovered)
		hideTooltip();
	else if (!Input.on(canvas).dragging)
		schedulePick(event.clientX, event.clientY);
});
canvas.addEventListener('pointerleave', () => {
	pickPending = undefined;
	hideTooltip();
});

//--- the menu ----------------------------------------------------------------

const icons = {
	sequence:	'<path d="M2 12c3 0 3-8 6-8s3 8 6 8"/><circle cx="8" cy="4" r="1.5" fill="currentColor"/>',
	play:		'<path d="M5 3l8 5-8 5z" fill="currentColor" fill-opacity=".4"/>',
	pause:		'<path d="M5 3v10M11 3v10"/>',
	solid:		'<path d="M8 2l5.5 3v6L8 14l-5.5-3V5z" fill="currentColor" fill-opacity=".35"/><path d="M2.5 5L8 8l5.5-3M8 8v6"/>',
	edges:		'<path d="M8 2l5.5 3v6L8 14l-5.5-3V5z" fill="currentColor" fill-opacity=".35"/><path d="M2.5 5L8 8l5.5-3M8 8v6M5.2 3.5l5.6 3M10.8 3.5l-5.6 3"/>',
	wire:		'<path d="M8 2l5.5 3v6L8 14l-5.5-3V5zM2.5 5L8 8l5.5-3M8 8v6"/>',
	smooth:		'<circle cx="8" cy="8" r="5.5" fill="currentColor" fill-opacity=".3"/><path d="M4.5 6.5c1-1.5 3-2 4.5-1.5"/>',
	flat:		'<path d="M8 2l5 3.5-1.5 6L8 14l-3.5-2.500L3 5.500z" fill="currentColor" fill-opacity=".3"/><path d="M8 2v5l5-1.500M8 7l-5-1.500M8 7l3.5 4.500M8 7l-3.5 4.5"/>',
	unlit:		'<circle cx="8" cy="8" r="5.5"/><path d="M8 2.5v11"/>',
	backlit:	'<path d="M2 3h12v10H2z" fill="currentColor" fill-opacity=".6"/><circle cx="8" cy="8" r="3.5" fill="currentColor" fill-opacity=".15"/>',
	colours:	'<circle cx="6" cy="6" r="3.5" fill="currentColor" fill-opacity=".25"/><circle cx="10" cy="6" r="3.5" fill="currentColor" fill-opacity=".25"/><circle cx="8" cy="10" r="3.5" fill="currentColor" fill-opacity=".25"/>',
	lines:		'<path d="M2 12L7 4l3 5 4-6"/>',
	tint:		'<path d="M3 4h10v8H3z" fill="currentColor" fill-opacity=".3"/><path d="M3 4l10 8"/>',
	plain:		'<path d="M3 4h10v8H3z"/>',
	hide:		'<path d="M3 4h10v8H3z" stroke-dasharray="2 2"/>',
	floor:		'<path d="M2 11l3-5h6l3 5zM6 6l-1 5M10 6l1 5M3.5 8.500h9"/>',
	up:			'<path d="M8 14V3M4.5 6.500L8 3l3.5 3.5"/>',
	fit:		'<path d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4"/>',
	clip:		'<path d="M2.5 5L8 2l5.500 3V8" stroke-dasharray="2 1.500"/><path d="M2.5 8v3L8 14l5.500-3V8M2.500 8L8 11l5.500-3L8 5z" fill="currentColor" fill-opacity=".35"/><path d="M2.500 8L8 11l5.500-3L8 5z" fill="currentColor" fill-opacity=".35"/>',
	labels:		'<path d="M2 2.500h5.500l6.500 6.500-5 5-6.500-6.500zM5 5.500h.01"/>',
	slice:		'<path d="M2 13h12M3 10h10M4 7h8M5 4h6"/>',
	support:	'<path d="M3 3h10M5 3v10M8 3v10M11 3v10M3 13h10"/>',
	curvedTops:	'<path d="M2 13h12M2 13V9c4 0 7-2 12-6v10"/>',
	gapFill:	'<path d="M3 2v12M13 2v12"/><path d="M8 2c-2 3 2 5 0 8s2 3 0 4" stroke-width="1.6"/>',
	pairWalls:	'<path d="M2 12h9M14 7H5"/><path d="M11 12c3 0 3-5 0-5"/>',
	scarf:		'<path d="M2 12h12M2 8h12"/><path d="M4 12l8-4" stroke-width="1.6"/>',
	adaptive:	'<path d="M2 14h12M2 11h12M2 9h12M2 7.500h12M2 6.500h12M2 5.700h12M2 3h12"/>',
	toBed:		'<path d="M2 12l2-3h8l2 3z"/><path d="M8 2v5M5.5 4.5L8 7l2.5-2.5"/>',
	origin:		'<path d="M8 2v12M2 8h12"/><circle cx="8" cy="8" r="2.5"/>',
	arrange:	'<rect x="1.5" y="1.5" width="4" height="4"/><rect x="10.5" y="1.5" width="4" height="4"/><rect x="1.5" y="10.5" width="4" height="4"/><rect x="10.5" y="10.5" width="4" height="4"/><path d="M7 3.5h2M7 12.5h2M3.5 7v2M12.5 7v2"/>',
	objects:	'<path d="M2 6.5L6 4.5l4 2v4l-4 2-4-2z" fill="currentColor" fill-opacity=".3"/><path d="M10 6.5V4.500l2.5-1.250L15 4.5v3l-2.5 1.250"/><path d="M2 6.5l4 2 4-2M6 8.5v4"/>',
	all:		'<path d="M2 2h5v5H2zM9 2h5v5H9zM2 9h5v5H2zM9 9h5v5H9z" fill="currentColor" fill-opacity=".3"/>',
	none:		'<path d="M2 2h5v5H2zM9 2h5v5H9zM2 9h5v5H2zM9 9h5v5H9z" stroke-dasharray="1.5 1.500"/>',
	floorDrop:	'<path d="M2 14h12"/><path d="M5 4h6v6H5z" fill="currentColor" fill-opacity=".3"/><path d="M8 10v2.5M6.5 11.5L8 13l1.500-1.5"/>',
	simplify:	'<path d="M2 12C5 3 11 3 14 12"/><rect x="1" y="11" width="3" height="3"/><rect x="12" y="11" width="3" height="3"/>',
	steps:		'<path d="M2 13h3V9h3V5h3V2h3"/>',
	run:		'<path d="M4 2.500v11l9-5.500z"/>',
	field:		'<circle cx="8" cy="8" r="5.5" fill="currentColor" fill-opacity=".3"/><path d="M2.5 8h11" stroke-dasharray="1.5 1.5"/>',
};

// How far the drawn meshes may stray from the file's, simplified by the extension; 0 draws the file's own. Only one request is out
// at a time (the extension's work on one cannot be interrupted): the tolerance set while it is out is asked for when it comes back,
// so a drag shows a result about as often as the extension can make one. Only none cancels it.
let asking: CancelablePromise<MeshData[]> | undefined;
let wanted: number | undefined;
let tolerance	= 0;

async function simplifyTo(tolerance: number) {
	if (!model)
		return;

	if (tolerance == 0) {
		wanted = undefined;
		asking?.cancel();
		setMeshes(model.meshes);
		draw();
		showInfo();
		return;
	}

	wanted = tolerance;
	if (asking)
		return;		// (asked for when it comes back)

	try {
		while (wanted !== undefined) {
			const asked: RenderData | undefined = model, maxError: number = wanted;
			wanted = undefined;
			try {
				asking = working('preparing simplification', progress => RPC<MeshData[]>({command: 'simplify', maxError}, progress));
				const meshes = await asking;
				if (model === asked) {
					setMeshes(meshes);
					draw();
				}
			} catch (error: any) {
				if (isAbort(error))
					continue;		// (cancelled by none, or the loop ends as nothing is wanted)
				if (model === asked) {
					errorBox.textContent = `simplify: ${error?.message ?? error}`;
					errorBox.classList.remove('hidden');
				}
				break;
			}
			showInfo();
		}
	} finally {
		asking = undefined;
		showInfo();
	}
}

// 1, 2 or 5 times a power of ten, the least not below x
function niceUp(x: number) {
	const p = 10 ** Math.floor(Math.log10(x));
	return [1, 2, 5, 10].map(m => m * p).find(v => v >= x * (1 - 1e-9))!;
}

// The tolerance, on a slider that is logarithmic across three powers of ten up to a hundredth of the model's diagonal
// (from hardly changed to a few dozen triangles), with none at its start. What the slider holds is the place along it.
// How far through its drawing a print is shown: a slider over its moves, in the order they are made, and a play button
function sequenceItem(): CascadeItem {
	const total = totalMoves(), at = () => Math.min(total, Math.floor(sequence));
	return {
		id:			'sequence',
		face:		() => svgFace(icons.sequence) + (at() < total ? `<small>${at()}</small>` : ''),
		caption:	() => 'Drawing sequence',
		children:	() => [
			opItem(svgFace(playing ? icons.pause : icons.play), playing ? 'Pause' : 'Play the print being drawn', () => { play(); return true; }, 'sequence-play'),
			sliderItem({
				label:		'move',
				caption:	'Moves drawn, of ' + total,
				get:		at,
				set:		v => { playing = false; sequence = v >= total ? Infinity : v; draw(); },
				min:		0,
				max:		total,
				markers:	[0, total / 4, total / 2, total * 3 / 4, total],
				resolution:	0,
				format:		v => String(Math.round(v)),
				step:		(v, steps) => v + steps * Math.max(1, total / 500),
			}),
		],
	};
}

function simplifyItem(): CascadeItem {
	const DECADES	= 3;
	const top			= niceUp(2 * size() / 100);
	const toleranceAt	= (s: number) => s > 0 ? top * 10 ** (DECADES * (s - 1)) : 0;
	const placeOf		= (t: number) => t > 0 ? 1 + Math.log10(t / top) / DECADES : 0;
	const format		= (t: number) => t ? `${+t.toPrecision(2)}${model?.unit ? ` ${model.unit}` : ''}` : 'off';
	return sliderItem({
		label:		'tol',
		caption:	'Simplify, staying within',
		get:		() => placeOf(tolerance),
		set:		s => { tolerance = toleranceAt(s); simplifyTo(tolerance); },
		min:		0,
		max:		1,
		// a notch is a quarter more or less, and the last below the slider's start is none
		step:		(s, steps) => {
			const next = s + steps / 30;
			return next < 1 / 60 ? 0 : next;
		},
		markers:	[0, 1 / 3, 2 / 3, 1],
		resolution:	1 / 300,
		format:		s => format(toleranceAt(s)),
		main:  {
			id:			'simplify',
			face:		() => tolerance ? valueFace('tol', `${+tolerance.toPrecision(2)}`) : svgFace(icons.simplify),
		}
	});
}

// The slicer's settings that are changed here (as the extension keeps them, in VS Code's settings), and then sliced
let slicing: SliceMenuValues | undefined;
// A drag of a slider sets a value many times, and the extension takes a while over each (it writes VS Code's settings, and the change
// is announced back as 'slice'), so what the page shows is its own until the extension has caught up: one write at a time, the latest
// value of each key, and what comes back is taken only once nothing is waiting.
const unsent = new Map<keyof SliceMenuValues, SliceMenuValues[keyof SliceMenuValues] | undefined>();
let sending = false;

function setSlice<K extends keyof SliceMenuValues>(key: K, value: SliceMenuValues[K] | undefined) {
	if (slicing) {
		if (value === undefined)
			slicing.own = slicing.own?.filter(k => k !== key);
		else {
			slicing[key] = value;
			if (!slicing.own?.includes(key))
				slicing.own = [...slicing.own ?? [], key];
		}
		unsent.set(key, value);
		if (!sending) {
			sending = true;
			(async () => {
				let values: SliceMenuValues | null | undefined;
				try {
					while (unsent.size) {
						const [key, value] = unsent.entries().next().value!;
						unsent.delete(key);
						values = await RPC<SliceMenuValues | null>({command: 'setSlice', key, value});
					}
				} catch {
					values = undefined;
				}
				sending = false;
				if (values !== undefined) {
					slicing = values ?? undefined;
					menu.refresh();
				}
			})()
		}
	}
}

type KeysOfNumbers<T> = keyof {
	[K in keyof T as Required<T>[K] extends number ? K : never]: T[K];
}

function sliceItem(): CascadeItem {
	const s = () => slicing!;
	// a setting that is Cura's unless it is set: Cura's shown greyed, and an icon for Cura's first in its strip, which unsets it
	const cura = <K extends keyof SliceMenuSettings>(key: K) => ({
		get:		() => s().own?.includes(key) ? s()[key] : undefined,
		set:		(v: SliceMenuSettings[K]) => setSlice(key, v),
		default:	{label: 'Cura', caption: "Cura's", get: () => s().cura?.[key] ?? s()[key], unset: () => setSlice(key, undefined)},
		main:		{id: key},
	});
	const count = (key: KeysOfNumbers<SliceMenuSettings>/*'walls' | 'topLayers' | 'bottomLayers'*/, label: string, caption: string, max: number) => valueItem({
		label, caption, min: 0, max, presets: Array.from({length: max + 1}, (_, i) => i), ...cura(key),
	});
	const text = (value: string) => valueFace('', value);
	const mm = (v: number) => `${+v.toFixed(2)}`;
	// a size of the adhesion in use: setting it leaves the kind as it is (Cura's, if it is), and the menu open
	const size = (key: KeysOfNumbers<SliceMenuSettings>, label: string, caption: string, min: number, max: number, presets: number[], resolution = 1) => {
		const c = cura(key);
		return valueItem({
			label, caption, min, max, presets, resolution, format: mm, get: c.get, main: c.main,
			set:		v => { c.set(v); return true; },
			default:	{...c.default, unset: () => { c.default.unset(); return true; }},
		});
	};
	return {
		id:			'slice',
		face:		() => svgFace(icons.slice),
		caption:	() => 'Slice',
		select:		() => { post({command: 'sliceNow'}); },
		children:	() => [
			// what can be moved (not a G-code's beads, which are where they are made); a .scad file following its text is put there by an
			// offset, which it keeps as the text changes, and can be taken away
			...(objects.some(o => o.movable) || model?.follows ? [
				toggleItem({caption: 'Move onto the bed', face: svgFace(icons.toBed), 
					get: () => !!model?.follows?.placed,
					set: v=> { RPC({command: v ? 'toBed' : 'toOrigin'}).then(() => home());	}
				})
			] : []),
//			...(model?.following && model.offset?.some(v => v) ? [opItem(svgFace(icons.origin), `Back to ${model.following}'s own origin`, () => { RPC({command: 'toOrigin'}).then(() => home(), () => {}); }, 'to-origin')] : []),
			// two or more objects: apart, so each prints in turn under the head
			...(objects.filter(o => o.movable).length > 1 ? [opItem(svgFace(icons.arrange), 'Arrange for the head', () => { RPC({command: 'arrange'}).then(() => home(), () => {}); }, 'arrange')] : []),
			// a quality sets the layer heights (and whatever else Cura's profile for it does)
			...(s().qualities?.length ? [choiceItem({caption: 'Quality', get: () => s().quality, set: v => setSlice('quality', v)},
				s().qualities!.map(q => ({value: q.type, face: text(q.height !== undefined ? `${q.height}` : q.type), caption: q.name.replace(/ Quality$/, '')})))] : []),
			// the rest in three strips, each's icon its main value
			{
				id:			'layers',
				face:		() => valueFace('layers', `${+s().layerHeight.toFixed(2)}`),
				caption:	() => `Layers: ${+s().layerHeight.toFixed(2)} mm${s().adaptiveLayers ? ', adaptive' : ''}${s().curvedTops ? ', curved tops' : ''}`,
				children:	() => [
					valueItem({
						label: 'layer', caption: 'Layer height', min: 0.05, max: 0.4, resolution: 0.01, presets: [0.08, 0.12, 0.16, 0.2, 0.28, 0.32],
						format: v => `${+v.toFixed(2)}`, ...cura('layerHeight'),
					}),
					count('topLayers', 'top', 'Top layers', 10),
					count('bottomLayers', 'bot', 'Bottom layers', 10),
					// not Cura's: the slicer's own, adaptive layers on and curved tops off unless set
					toggleItem({caption: 'Adaptive layers', get: () => s().adaptiveLayers, set: v => setSlice('adaptiveLayers', v), face: svgFace(icons.adaptive), main: {id: 'adaptiveLayers'}}),
					toggleItem({caption: 'Curved tops', get: () => s().curvedTops, set: v => setSlice('curvedTops', v), face: svgFace(icons.curvedTops), main: {id: 'curvedTops'}}),
				],
			},
			{
				id:			'wallsGroup',
				face:		() => valueFace('walls', `${s().walls}`),
				caption:	() => `Walls: ${s().walls}, seam ${s().seam}${s().pairWalls ? ', in pairs' : ''}${s().scarf ? ', scarfed' : ''}`,
				children:	() => [
					count('walls', 'walls', 'Walls', 8),
					choiceItem({caption: 'Seam', ...cura('seam')}, ([
						['nearest', 'Nearest the head'], ['back', 'At the back'], ['corner', 'Sharpest corner'], ['random', 'Random'],
					] as const).map(([value, caption]) => ({value, face: text(value === 'nearest' ? 'near' : value === 'random' ? 'rand' : value), caption}))),
					// not Cura's: the slicer's own unless set
					toggleItem({caption: 'Gap fill', get: () => s().gapFill, set: v => setSlice('gapFill', v), face: svgFace(icons.gapFill), main: {id: 'gapFill'}}),
					toggleItem({caption: 'Outer walls in pairs of layers', get: () => s().pairWalls, set: v => setSlice('pairWalls', v), face: svgFace(icons.pairWalls), main: {id: 'pairWalls'}}),
					valueItem({
						label: 'scarf', caption: 'Scarf seam length', min: 1, max: 20, off: true, presets: [2, 4, 8, 12],
						format: v => `${+v.toFixed(1)}`, get: () => s().scarf, set: v => setSlice('scarf', v || undefined), main: {id: 'scarf'},
					}),
				],
			},
			{
				id:			'infill',
				face:		() => valueFace('infill', `${Math.round(s().infillDensity)}%`),
				caption:	() => `Infill: ${Math.round(s().infillDensity)}% ${s().infillPattern}`,
				children:	() => [
					valueItem({
						label: 'infill', caption: 'Infill density', min: 0, max: 100, presets: [0, 10, 15, 20, 30, 50, 100],
						format: v => `${Math.round(v)}%`, ...cura('infillDensity'),
					}),
					choiceItem({caption: 'Infill pattern', ...cura('infillPattern')}, (['lines', 'zigzag', 'grid', 'triangles', 'cubic', 'concentric', 'gyroid'] as const).map(value => ({value, face: text(value), caption: value}))),
				],
			},
			choiceItem({
				caption: 'Adhesion', ...cura('adhesion'),
				// the icon of the one in use shows its size, its strip setting that (with an id of its own, so an open strip takes it in
				// place of the plain icon)
				children: v => v !== s().adhesion ? {}
					: v === 'brim' ? size('brimWidth', 'brim', 'Brim width', 1, 30, [2, 4, 6, 8, 12, 20])
					: v === 'skirt' ? {
						id:			'skirtGroup',
						face:		() => valueFace('skirt', mm(s().skirtGap)),
						caption:	() => `Skirt: ${mm(s().skirtGap)} mm away, ${s().skirtLines} loop${s().skirtLines === 1 ? '' : 's'} or more`,
						children:	() => [
							size('skirtGap', 'gap', 'Distance from the part', 0, 20, [1, 2, 3, 5, 10]),
							size('skirtLines', 'loops', 'Loops at least', 1, 10, [1, 2, 3, 4, 5]),
						],
					} : v === 'raft' ? {
						id:			'raftGroup',
						face:		() => valueFace('raft', mm(s().raftMargin)),
						caption:	() => `Raft: ${mm(s().raftMargin)} mm past the part, ${mm(s().raftAirGap)} mm under it`,
						children:	() => [
							size('raftMargin', 'margin', 'Margin past the part', 0, 30, [2, 5, 8, 10, 15, 20]),
							size('raftAirGap', 'air', 'Air gap under the part', 0, 0.6, [0.1, 0.15, 0.2, 0.25, 0.3, 0.4], 0.01),
						],
					} : {},
			}, (['none', 'skirt', 'brim', 'raft'] as const).map(value => ({value, face: text(value), caption: value}))),
			toggleItem({caption: 'Support', ...cura('support'), face: svgFace(icons.support)}),
		],
	};
}

// choosing the objects, and what is done to those chosen beyond what the handle does
function objectsItem(): CascadeItem {
	return {
		face:		() => svgFace(icons.objects) + (selected.size ? `<small>${selected.size}</small>` : ''),
		caption:	() => selected.size ? `${selected.size} object${selected.size === 1 ? '' : 's'} chosen` : 'Objects (click one to choose it)',
		children:	() => [
			opItem(svgFace(icons.all), 'Choose every object (Cmd/Ctrl+A)', () => { chooseAll(); }, 'choose-all'),
			...(selected.size ? [
				opItem(svgFace(icons.none), 'Choose none (Escape)', () => { choose(undefined, false); }, 'choose-none'),
				opItem(svgFace(icons.floorDrop), 'Lay on the floor', () => { toFloor(); }, 'to-floor'),
			] : []),
		],
	};
}

function setUp(value: 'y' | 'z') {
	up = value;
	measure();
	home();
	showInfo();
	render();
}

const menu = new Cascade($('main'), (): CascadeItem[] => [
	{
		id:			'view',
		face:		() => svgFace(commonIcons.view),
		caption:	() => 'View',
		children:	() => [
			choiceItem({caption: 'Display', get: () => view.display, set: v => { view.display = v; render(); } }, [
				{value: 'solid' as const,	face: svgFace(icons.solid),		caption: 'Solid'},
				{value: 'edges' as const,	face: svgFace(icons.edges),		caption: 'Solid with edges'},
				{value: 'wire' as const,	face: svgFace(icons.wire),		caption: 'Wireframe'},
			]),
			choiceItem({caption: 'Shading', get: () => view.shading, set: v => { view.shading = v; render(); }}, [
				{value: 'smooth' as const,	face: svgFace(icons.smooth),	caption: 'Smooth'},
				{value: 'flat' as const,	face: svgFace(icons.flat),		caption: 'Flat'},
				{value: 'unlit' as const,	face: svgFace(icons.unlit),		caption: 'Unlit'},
				{value: 'backlit' as const,	face: svgFace(icons.backlit),	caption: 'Backlit (translucent materials glow)'},
			]),
			toggleItem({caption: 'File colours and textures', face: svgFace(icons.colours), get: () => view.colours, set: v => { view.colours = v; render(); }}),
			toggleItem({caption: 'File lines', face: svgFace(icons.lines), get: () => view.lines, set: v => { view.lines = v; render(); }}),
			choiceItem({caption: 'Back faces', get: () => view.backs, set: v => { view.backs = v; render(); }}, [
				{value: 'tint' as const,	face: svgFace(icons.tint),		caption: 'Tinted'},
				{value: 'plain' as const,	face: svgFace(icons.plain),		caption: 'As front faces'},
				{value: 'hide' as const,	face: svgFace(icons.hide),		caption: 'Hidden'},
			]),
			toggleItem({caption: 'Floor', face: svgFace(icons.floor), get: () => floorOn, set: v => { floorOn = v; render(); }}),
			...(fieldProgram ? [toggleItem({caption: 'Marching steps per pixel', face: svgFace(icons.steps), get: () => !!debug, set: v => { debug = v ? 1 : 0; showInfo(); render(); }})] : []),
			...(labels.count ? [toggleItem({caption: 'Labels', face: svgFace(icons.labels), get: () => labels.on, set: v => { labels.on = v; render(); }})] : []),
			choiceItem({caption: 'Up axis', get: () => up, set: setUp}, [
				{value: 'z' as const,	face: svgFace(icons.up) + '<small>Z</small>',	caption: 'Z up'},
				{value: 'y' as const,	face: svgFace(icons.up) + '<small>Y</small>',	caption: 'Y up'},
			]),
			{
				face:		() => svgFace(icons.fit),
				caption:	() => 'Fit to window',
				select:		() => { home(); render(); },
			},
			sliderItem({
				label:		'near',
				caption:	'Near clip',
				get:		() => near,
				set:		s => {near = s; draw(); },
				min:		0,
				max:		100,
				markers:	10,
				resolution:	0,
				format:		v => v ? `${Math.round(v)}%` : 'off',
				main:  {
					face:		() => svgFace(icons.clip),
				}
			})
		]
	},
	// a .scad file: drawn as its field (quick, and all of it) or its solids (exact, as they are sliced)
	...(model?.follows?.draws ? [choiceItem({caption: 'Draw', get: () => model!.follows!.draws!, set: v => { post({command: 'draw', as: v}); }}, [
		{value: 'field' as const,	face: svgFace(icons.field),		caption: 'The field (sphere traced)'},
		{value: 'solids' as const,	face: svgFace(icons.solid),		caption: 'The solids (exact surfaces)'},
	])] : []),
	...(model?.follows?.modules?.names.length ? [{
		face:		() => svgFace(icons.run),
		caption:	() => model?.follows?.modules?.running ? `Running ${model.follows.modules.running}()` : 'Run a module',
		children:	() => (model?.follows?.modules?.names ?? []).map(name => ({
			face:		() => `<span class="cascade-value">${name}</span>`,
			caption:	() => `${name}()`,
			active:		() => name === model?.follows?.modules?.running,
			// choosing the one running again goes back to the file as it was
			select:		() => { post({command: 'run', name: name === model?.follows?.modules?.running ? undefined : name}); },
		})),
	}] : []),
	...(objects.some(o => o.movable) ? [objectsItem()] : []),
	...(totalMoves() ? [sequenceItem()] : []),
	...(model?.meshes.length ? [simplifyItem()] : []),
	...(model && slicing ? [sliceItem()] : []),
	{
		face:		() => svgFace(commonIcons.timer),
		caption:	() => 'Time a frame',
		select:		() => { benchmark(); },
	},
]);
menu.backdrop = new GlassBackdrop(canvas, () => RPC<{vert: string, frag: string}>({command: 'getShaders', type: 'glass'}));

// How long a frame takes, as the scad viewer times one: each draw followed by reading a pixel back, which waits for the
// GPU; the median of several, after some thrown away while the GPU's clock comes up
let perfNote = '';
function benchmark() {
	if (!program)
		return;
	const pixel = new Uint8Array(4), samples: number[] = [];
	for (let i = 0; i < 28; i++) {
		const t0 = performance.now();
		draw();
		const gl = canvas3d.gl;
		gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
		if (i >= 12)
			samples.push(performance.now() - t0);
	}
	perfNote = `${canvas.width}\u00d7${canvas.height}: ${samples.sort((a, b) => a - b)[samples.length >> 1].toFixed(1)} ms a frame`;
	showInfo();
}

function showInfo() {
	const triangles	= gpuMeshes.reduce((n, m) => n + m.data.faces.length / 3, 0);
	const simplified = asking ? ' · simplifying…' : tolerance ? ` · simplified to ${triangles.toLocaleString()} triangles` : '';
	const shown		= objects.filter(o => o.solid), faces = shown.reduce((n, o) => n + o.solid!.data.faces.length, 0);
	const solids	= shown.length ? `${shown.length} solid${shown.length > 1 ? 's' : ''}, ${faces} face${faces === 1 ? '' : 's'}` : '';
	const chosen	= selected.size ? ` · ${selected.size} chosen` : '';
	const info		= objects.find(o => o.field)?.field!.info, field = info ? `${info}${debug ? ' · steps' : ''}` : '';
	if (model)
		infoBox.textContent = `${[model.info, solids, field].filter(x => x).join(' · ')}${simplified}${chosen} · ${up} up${perfNote ? ` · ${perfNote}` : ''}${model.warnings.length ? ` — ${model.warnings.join('; ')}` : ''}`;
}

//--- in a headset ------------------------------------------------------------
//
// Where the browser has WebXR (a Quest's, opening the page the extension serves it: src/headset.ts), buttons over the view enter VR, or
// AR over the room's passthrough. The model then stands in the room: at its true size when its unit says what that is and it is a
// size to hold, else a third of a metre across; in front, a little below the eyes. Either hand's trigger or grip (a pinch, with bare
// hands) holds it, and it follows the hand; held in both it moves, turns about the vertical and grows or shrinks with them. A or X
// puts it back in front; B or Y shows or hides the floor (in AR: whether the room hides what is behind it, from the start); a thumbstick
// pressed goes from VR to AR and back. What the page is sent meanwhile (a new model, objects moved) is drawn as it comes.
//
// Where the headset can do AR, VR is an AR session drawn opaque, so the two are one session and can be gone between (a session's mode is
// fixed, and a new one needs a press on the page). In AR the headset is asked for the room's depth (WebXR depth sensing), made millimetres
// across each eye's view (assets/xrdepth.frag), which the model's shaders weigh (roomdepth.glsl): so a table or a wall in front of the
// model hides it, fading at the edges. The hands hide it as hand tracking has them this frame (hands.glsl), since the sensed depth
// lags them: around them it is left out.

interface XRFrame2 extends XRFrame {
	fillPoses?(spaces: Iterable<XRSpace>, base: XRSpace, transforms: Float32Array): boolean;
	fillJointRadii?(spaces: Iterable<XRSpace>, radii: Float32Array): boolean;
}
interface XRDepthInformation2 extends XRDepthInformation {
	texture:					WebGLTexture;
	textureType?:				'texture' | 'texture-array';
	imageIndex?:				number | null;
	depthNear?:					number;		// (a Quest's: its texels are depth buffer values between these)
	depthFar?:					number;
	isValid?:					boolean;
}

const xr = (navigator as {xr?: {isSessionSupported(mode: string): Promise<boolean>, requestSession(mode: string, options?: {optionalFeatures?: string[], depthSensing?: object}): Promise<XRSession>}}).xr;

let		xrSession:	XRSession | undefined;
let		xrSpace:	XRReferenceSpace | undefined;
let		room		= float3x4.identity();		// the model's world (its units, z up) in the room's (metres, y up)
let		placedInRoom = false;					// false: placed in front of the eyes afresh at the next frame
// What the hands hold: each holding source with where it was when it took hold, and where the model was then. Both hands: their
// middle and the line between them at the start, which the model keeps to.
const	holding		= new Map<XRInputSource, float3x4>();
let		heldFrom	= room;
let		pressed		= new Set<XRInputSource>();
let		regripping	= false;
// How the session looks: over the room (AR), or not (VR); and what VS Code is told of it
let		arSupported	= false;
let		seeRoom		= false;
let		xrFailed	= false;
let		xrDrawn		= false;
const	XR_NEAR		= 0.02, XR_FAR = 200;

// The room's depth: how the headset gives it (what its texture is, what its texels hold) learnt from the first it gives, and said in VS Code
let		depthBinding:	XRWebGLBinding | undefined;
let		depthShader:	Promise<string> | undefined;
let		depthFrag:		string | undefined;
const	depthPrograms	= new Map<string, ShaderProgram>();
let		depthUnsigned:	boolean | undefined;		// which sampler reads the texture: undefined until one has, or both have been tried and failed
let		depthTried		= 0;						// the samplers tried (1, 2), and none to be tried again (3: neither read it)
let		roomDepthOn		= true;
let		roomReport:		string | undefined;			// how the room's depth is had, '' for not at all; undefined until known
const	roomViews:		Offscreen[] = [];	// each eye's room, in millimetres (see xrdepth.frag)

const IDENTITY		= new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
const loadAffine	= (m: Float32Array) => float3x4(float3(m[0], m[1], m[2]), float3(m[4], m[5], m[6]), float3(m[8], m[9], m[10]), float3(m[12], m[13], m[14]));
const METRES: Record<string, number> = {mm: 0.001, cm: 0.01, m: 1, in: 0.0254, inch: 0.0254, inches: 0.0254, ft: 0.3048};

function tellSession(drawing?: boolean) {
	post({command: 'xr', mode: seeRoom ? 'immersive-ar' : 'immersive-vr', ...drawing ? {drawing} : {}, ...seeRoom && roomReport !== undefined ? {room: roomReport} : {}});
}

function poseOf(frame: XRFrame2, source: XRInputSource) {
	const pose = frame.getPose(source.gripSpace ?? source.targetRaySpace, xrSpace!);
	return pose && loadAffine(pose.transform.matrix);
}

function followHands(frame: XRFrame2) {
	if (regripping) {
		// (each holding hand's pose taken again, and the model's, when a hand takes hold or lets go, so the model does not jump)
		for (const source of holding.keys()) {
			const pose = poseOf(frame, source);
			if (pose)
				holding.set(source, pose);
		}
		heldFrom = room;
		regripping = false;
	}
	const hands = [...holding].slice(0, 2).map(([source, from]) => ({from, now: poseOf(frame, source)}));
	if (hands.some(h => !h.now))
		return;
	if (hands.length === 1) {
		room = hands[0].now!.mulAffine(hands[0].from.inverse()).mulAffine(heldFrom);
	} else if (hands.length === 2) {
		const [a, b] = hands, a0 = a.from.w, b0 = b.from.w, a1 = a.now!.w, b1 = b.now!.w;
		const d0 = b0.sub(a0), d1 = b1.sub(a1);
		const scale = d1.len() / (d0.len() || 1), turn = Math.atan2(-d1.z, d1.x) - Math.atan2(-d0.z, d0.x);
		const mid0 = a0.add(b0).scale(0.5), mid1 = a1.add(b1).scale(0.5);
		room = float3.translate(mid1).mulAffine(float3.rotateY(turn)).mulAffine(float3.scale(scale)).mulAffine(float3.translate(mid0.neg())).mulAffine(heldFrom);
	}
}

// A and X put the model back in front; B and Y show or hide the floor, or in AR whether the room hides the model; a thumbstick goes between
// VR and AR (on a press, not while held)
function buttons(session: XRSession, over: boolean) {
	const now = new Set<XRInputSource>();
	for (const source of session.inputSources) {
		const b = source.gamepad?.buttons;
		if (b?.[4]?.pressed) {
			now.add(source);
			if (!pressed.has(source))
				placedInRoom = false;
		}
		if (b?.[5]?.pressed) {
			now.add(source);
			if (!pressed.has(source)) {
				if (over) {
					roomDepthOn = !roomDepthOn;
				} else {
					floorOn = !floorOn;
					menu.refresh();
				}
			}
		}
		if (b?.[3]?.pressed) {
			now.add(source);
			if (!pressed.has(source) && session.environmentBlendMode === 'alpha-blend') {
				seeRoom = !seeRoom;
				tellSession(true);
			}
		}
	}
	pressed = now;
}

// What hides the model from one eye in AR: the room's depth from it (if there is any this frame), and what roomdepth.glsl needs to see the
// hands from it
interface EyeRoom {
	depth?:		WebGLTexture;
	viewport:	number[];
	unproject:	number[];			// its clip space to the reference space
	eye:		number[];
}

// The hands as tracking has them this frame, in the reference space: each one's 25 joints then its forearm's end (xyz and radius), for
// hands.glsl; and how near them the room's depth is taken to be theirs and left out, as it lags them: as far as each has lately moved
// in HAND_LAG (with WebXR's hand input; held controllers have no hands)
const HAND_LAG = 0.15, HAND_MARGIN = 0.02, FOREARM = 0.25, FOREARM_RADIUS = 0.035;
const hands = {
	joints:	new Float32Array(52 * 4),
	on:		[0, 0],
	margin:	[HAND_MARGIN, HAND_MARGIN],
	last:	[undefined, undefined] as ({at: float3, time: number, speed: number} | undefined)[],
};
const handPoses = new Float32Array(25 * 16), handRadii = new Float32Array(25);

function trackHands(session: XRSession, frame: XRFrame2, time: number) {
	const was = [...hands.on];
	hands.on = [0, 0];
	for (const source of session.inputSources) {
		const slot = source.handedness === 'left' ? 0 : source.handedness === 'right' ? 1 : -1;
		if (slot < 0 || !source.hand)
			continue;
		const joints = [...source.hand.values()];
		if (joints.length !== 25 || !frame.fillPoses?.(joints, xrSpace!, handPoses) || !frame.fillJointRadii?.(joints, handRadii))
			continue;
		const base = slot * 26 * 4, p = handPoses;
		let sum = float3(0, 0, 0);
		for (let j = 0; j < 25; j++) {
			const h = float3(p[j * 16 + 12], p[j * 16 + 13], p[j * 16 + 14]);
			hands.joints.set([...h._values, handRadii[j]], base + j * 4);
			sum = sum.add(h);
		}
		// (the forearm back from the wrist, along the wrist's +z: a joint's -z points along the hand)
		hands.joints.set([p[12] + p[8] * FOREARM, p[13] + p[9] * FOREARM, p[14] + p[10] * FOREARM, FOREARM_RADIUS], base + 25 * 4);
		// how fast it has lately moved: the fastest, fading over HAND_LAG
		const at	= sum.scale(1 / 25), last = was[slot] ? hands.last[slot] : undefined, dt = last ? (time - last.time) / 1000 : 0;
		const speed	= last && dt > 0 ? Math.max(at.sub(last.at).len() / dt, last.speed * Math.exp(-dt / HAND_LAG)) : 0;
		hands.last[slot]	= {at, time, speed};
		hands.margin[slot]	= HAND_MARGIN + Math.min(HAND_LAG * speed, 0.3);
		hands.on[slot]		= 1;
	}
}

// The room's depth from one eye, made millimetres across its view in a texture of its own (leaving that bound to draw into): undefined
// where there is none this frame
function roomDepthTexture(session: XRSession, view: XRView, eye: number) {
	if (!depthBinding || !depthFrag || depthTried === 3)
		return;

	let info: XRDepthInformation2 | null | undefined;
	try {
		info = depthBinding.getDepthInformation(view);
		if (!info?.texture || info.isValid === false)
			return;
	} catch {
		return;			// (none this frame: depth sensing paused, or not yet going)
	}
	
	const kind		= (info.depthNear ?? 0) > 0 ? 0 : session.depthDataFormat === 'luminance-alpha' ? 1 : 2;
	const array		= info.textureType === 'texture-array' || (info.textureType === undefined && typeof info.imageIndex === 'number');

	const unsigned	= depthUnsigned ?? (depthTried === 0 ? session.depthDataFormat === 'unsigned-short' && kind !== 0 : session.depthDataFormat !== 'unsigned-short' || kind === 0);
	const defines	= `${array ? '#define ARRAY\n' : ''}${unsigned ? '#define USHORT\n' : ''}`;

	let program = depthPrograms.get(defines);
	if (!program)
		depthPrograms.set(defines, program = canvas3d.createProgram(shaders!.floorVert, depthFrag.replace(/^#version 300 es\n/, `#version 300 es\n${defines}`), rectGeometry));

	// (as coarse as the headset's: the model's shaders weigh it over the texels around each pixel)
	let target = roomViews[eye];
	if (!target || target.width !== info.width || target.height !== info.height) {
		target?.delete();
		roomViews[eye] = target = canvas3d.createOffscreen(info.width, info.height, 'rgba8');
	}
	const gl = canvas3d.gl;
	gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
	gl.viewport(0, 0, info.width, info.height);
	canvas3d.bindTexture(array ? gl.TEXTURE_2D_ARRAY : gl.TEXTURE_2D, info.texture, 2);
	const learning = depthUnsigned === undefined;
	if (learning)
		while (gl.getError() !== gl.NO_ERROR);		// (what an earlier draw left, not to be taken as this one's)
	
	program.draw({
		u_depth:		2,
		u_layer:		info.imageIndex ?? 0,
		u_kind:			kind,
		u_fromView:		info.normDepthBufferFromNormView?.matrix ?? IDENTITY,
		u_rawToMetres:	info.rawValueToMeters,
		u_nearFar:		[info.depthNear ?? 0, Number.isFinite(info.depthFar) ? info.depthFar! : 0],
		u_unprojectView: float4x4.load(view.projectionMatrix).inverse().flat(),
		u_eyeToRef:		view.transform.matrix,
		u_hands:		hands.joints,
		u_handOn:		hands.on,
		u_handMargin:	hands.margin,
	});
	canvas3d.bindTexture(array ? gl.TEXTURE_2D_ARRAY : gl.TEXTURE_2D, null, 2);

	// (a texture the sampler cannot read is refused, the draw with it: so the other sampler is tried, and with neither, the room has no depth)
	if (learning) {
		if (gl.getError() !== gl.NO_ERROR) {
			if (++depthTried === 2) {
				depthTried	= 3;
				roomReport	= '';
				post({command: 'error', message: `AR: the room's depth could not be read`});
				tellSession(true);
			}
			return;
		}
		depthUnsigned	= unsigned;
		tellSession(true);
	}
	return target.texture;
}

function drawFrame(session: XRSession, views: readonly XRView[], layer: XRWebGLLayer, over: boolean) {
	// over the room's passthrough, only the model: the floor would hide the room's own
	const gl = canvas3d.gl;
	gl.bindFramebuffer(gl.FRAMEBUFFER, layer.framebuffer);
	if (over)
		gl.clearColor(0, 0, 0, 0);
	else
		gl.clearColor(0.08, 0.09, 0.11, 1);
	gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
	if (!program || !floorProgram)
		return;

	for (const [eye, view] of views.entries()) {
		const v = layer.getViewport(view);
		if (!v)
			continue;

		// One eye's camera in the model's world: the room's view and projection, through where the model is in the room
		const m			= loadAffine(view.transform.matrix);
		const proj		= float4x4.load(view.projectionMatrix).matmul(float4x4.load(view.transform.inverse.matrix));
		const basis		= room.inverse().mulAffine(m);
		const camera: Camera = {
			viewProj:	matmulExt(proj, room),
			eye:		basis.w,
			basis:		float3x3(basis.x, basis.y, basis.z),
			pixel:		2 / (proj.y.y/*view.projectionMatrix[5]*/ * v.height),
			near:		0,
			room:		over && roomDepthOn ? {
				depth:		roomDepthTexture(session, view, eye),
				viewport:	[v.x, v.y, v.width, v.height],
				eye:		m.w._values,
				unproject:	proj.inverse().flat(),
			} : undefined
		};

		gl.bindFramebuffer(gl.FRAMEBUFFER, layer.framebuffer);
		gl.viewport(v.x, v.y, v.width, v.height);
		drawScene(camera, floorOn && !over);
	}
	if (!xrDrawn) {
		xrDrawn = true;
		tellSession(true);
	}
}

// (not while in one)
const enterButtons = (show: boolean) => document.getElementById('xr-enter')?.style.setProperty('display', show ? 'flex' : 'none');

function xrFrame(time: number, frame: XRFrame2) {
	const session = xrSession, space = xrSpace;
	if (!session || !space)
		return;

	session.requestAnimationFrame(xrFrame);

	try {
		const pose = frame.getViewerPose(space), layer = session.renderState.baseLayer;
		if (!pose || !layer)
			return;

		const	over = seeRoom && session.environmentBlendMode === 'alpha-blend';

		buttons(session, over);

		if (!placedInRoom) {
			// the model in front of the head, a little below the eyes and facing it
			const head		= pose.transform;
			const across	= 2 * size(), metres = METRES[model?.unit ?? ''];
			const scale		= metres && across * metres > 0.03 && across * metres < 1.5 ? metres : 0.35 / across;
			const m			= head.matrix, forward = float3(-m[8], 0, -m[10]), f = forward.scale(1 / (forward.len() || 1));
			const at		= float3(head.position.x, head.position.y - 0.3, head.position.z).add(f.scale(0.45 + across * scale / 2));
			room = float3.translate(at).mulAffine(float3.rotateY(Math.atan2(-f.x, -f.z))).mulAffine(inv_Y_UP).mulAffine(float3.scale(scale)).mulAffine(float3.translate(center.neg()));
			placedInRoom	= true;
			regripping		= true;
		}

		followHands(frame);
		trackHands(session, frame, time);
		drawFrame(session, pose.views, layer, over);

	} catch (error: any) {
		// (said once a session: it would be said every frame)
		if (!xrFailed) {
			xrFailed = true;
			post({command: 'error', message: `headset frame: ${error?.stack ?? error}`});
		}
	}
}

async function enterHeadset(mode: 'immersive-vr' | 'immersive-ar') {
	if (xrSession || !xr)
		return;
	let session: XRSession | undefined;
	try {
		// (VR in an AR session where there can be one, so as to go between them; in AR, the room's depth if it can be had: its texture, in
		// any form the spec has)
		const ar = arSupported;
		session = await xr.requestSession(ar ? 'immersive-ar' : mode, ar
			? {optionalFeatures: ['local-floor', 'hand-tracking', 'depth-sensing'], depthSensing: {usagePreference: ['gpu-optimized'], dataFormatPreference: ['luminance-alpha', 'float32', 'unsigned-short']}}
			: {optionalFeatures: ['local-floor', 'hand-tracking']});
		seeRoom		= mode === 'immersive-ar';
		roomReport	= undefined;
		post({command: 'error', message: `session features: ${session.enabledFeatures?.join(', ')}`});
		tellSession();
		// The context is made compatible from the start where there is WebXR, so this is only asked to be sure, and a refusal (a Quest's
		// browser has refused it, with the context compatible) is not the end: making the layer is what says whether it can be drawn into.
		const gl = canvas3d.gl;
		if (!(gl.getContextAttributes() as {xrCompatible?: boolean} | null)?.xrCompatible)
			await (gl as WebGL2RenderingContext & {makeXRCompatible(): Promise<void>}).makeXRCompatible().catch(() => {});
		session.updateRenderState({baseLayer: new XRWebGLLayer(session, gl), depthNear: XR_NEAR, depthFar: XR_FAR});

		xrSpace			= await session.requestReferenceSpace('local-floor').catch(() => session!.requestReferenceSpace('local'));
		depthBinding	= undefined;
		depthUnsigned	= undefined;
		depthTried		= 0;
		roomDepthOn		= true;
		if (ar && session.enabledFeatures?.includes('depth-sensing') && session.depthUsage === 'gpu-optimized' && XRWebGLBinding) {
			depthBinding = new XRWebGLBinding(session, gl);
			depthFrag ??= await (depthShader ??= RPC<{frag: string}>({command: 'getShaders', type: 'xrdepth'}).then(s => s.frag));
		} else {
			roomReport = '';
		}

		xrSession		= session;
		placedInRoom	= false;
		xrFailed		= xrDrawn = false;
		holding.clear();

		const take = (e: Event) => {
			holding.set((e as Event & {inputSource: XRInputSource}).inputSource, float3x4.identity());
			regripping = true;
		};
		const release = (e: Event) => {
			if (holding.delete((e as Event & {inputSource: XRInputSource}).inputSource))
				regripping = true;
		};
		session.addEventListener('selectstart', take);
		session.addEventListener('squeezestart', take);
		session.addEventListener('selectend', release);
		session.addEventListener('squeezeend', release);
		session.addEventListener('end', () => {
			xrSession = xrSpace = undefined;
			holding.clear();
			for (const v of roomViews.splice(0))
				v.delete();
			enterButtons(true);
			post({command: 'xr'});
			render();
		});

		session.requestAnimationFrame(xrFrame);
		enterButtons(false);
	} catch (error: any) {
		// (a session begun and then failed is ended, rather than left open showing nothing)
		if (session) {
			session.end().catch(() => {});
			post({command: 'xr'});
		}
		const message = `${mode === 'immersive-ar' ? 'AR' : 'VR'}: ${error?.message ?? error}`;
		errorBox.textContent = message;
		errorBox.classList.remove('hidden');
		post({command: 'error', message});
	}
}


// the buttons, only where the browser can enter one: a headset's (VS Code's webview has WebXR, but no headset to show it in); or a Lume Pad's
const ENTER_STYLE = {font: '18px sans-serif', padding: '12px 24px', borderRadius: '8px', border: '1px solid #888', background: '#2a2d33', color: '#eee'};
(async () => {
	const bar = createElement('div', {
		id:		'xr-enter',
		style:	{position: 'absolute', left: '50%', bottom: '24px', transform: 'translateX(-50%)', display: 'flex', gap: '12px', zIndex: '5'}
	});
	if (await isLumePad()) {
		bar.append(...lumeButtons());
		$('main').append(bar);
		return;
	}
	const modes		= (['immersive-vr', 'immersive-ar'] as const);
	const supported	= await Promise.all(modes.map(mode => xr?.isSessionSupported(mode).catch(() => false) ?? false));
	if (supported.some(s => s)) {
		arSupported = supported[1];
		bar.append(...modes.filter((_, i) => supported[i]).map(mode => {
			const button = createElement('button', {
				textContent: mode === 'immersive-vr' ? 'Enter VR' : 'Enter AR (passthrough)',
				style: ENTER_STYLE
			});
			button.onclick = () => enterHeadset(mode);
			return button;
		}));
		$('main').append(bar);
	}
})();

//--- on a Lume Pad ------------------------------------------------------------
//
// The 2020 Lume Pad's screen shows four views, each seen from a little further to the right, so that each eye has its own (it does not
// follow the eyes). In 3D the model is drawn from four cameras in a row, all looking at the screen as a window at the model's middle, and
// woven (assets/weave.frag). VS Code switches the tablet's backlight, which parts the views (src/headset.ts).

const	LUME_VIEWS		= 4;
// The most depth, about the most that was comfortable to look at: how far apart neighbouring views show the nearest of the model, as a part
// of the screen's width, and how far apart their cameras are, as a part of how far off the model is (for one small on the screen)
const	LUME_SHIFT		= 0.1, LUME_APART = 0.355;
let		lumeWeave:		ShaderProgram | undefined;		// while in 3D
let		lumeViews:		Offscreen | undefined;			// the four, two by two
let		lumeDepth		= 0.5;							// a part of the most

function drawLume(weave: ShaderProgram) {
	const gl = canvas3d.gl;
	// each twice as fine as the screen shows it, which smooths its edges; or as fine, while a field is being moved
	const scale	= 2 * renderScale / LUME_VIEWS;
	const width = Math.max(1, Math.round(canvas.width * scale)), height = Math.max(1, Math.round(canvas.height * scale));
	if (lumeViews?.width !== width * 2 || lumeViews.height !== height * 2) {
		lumeViews?.delete();
		lumeViews = linear(canvas3d.createOffscreen(width * 2, height * 2, 'rgba8', true));
	}
	gl.bindFramebuffer(gl.FRAMEBUFFER, lumeViews.framebuffer);
	gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

	const camera	= screenCamera(), toView = orbit.toview(), projection = orbit.projection(center, camera.near || undefined);
	const away		= Math.max(-toView.mulPos(center).z, size() * 0.2), nearest = Math.max(away - size(), away * 0.4);
	const across	= 2 * away * canvas.width / canvas.height / orbit.fovy;
	const apart		= lumeDepth * Math.min(LUME_SHIFT * across / (away / nearest - 1), LUME_APART * away);
	for (let i = 0; i < LUME_VIEWS; i++) {
		// to the side, and leaning back so that what is as far off as the model's middle stays where it is on the screen
		const side = (i - (LUME_VIEWS - 1) / 2) * apart;
		const lean = float3x4(float3(1, 0, 0), float3(0, 1, 0), float3(-side / away, 0, 1), float3(-side, 0, 0));
		gl.viewport((i & 1) * width, (i >> 1) * height, width, height);
		drawScene({
			...camera,
			viewProj:	matmulExt(projection, lean.mulAffine(toView)),
			eye:		camera.eye.add(camera.basis.x.scale(side)),
			pixel:		2 / (orbit.fovy * height),
		});
	}

	gl.bindFramebuffer(gl.FRAMEBUFFER, null);
	canvas3d.initViewport();
	canvas3d.bindTexture2D(lumeViews.texture);
	weave.draw({
		u_views:	0,
		u_size:		[canvas.width, canvas.height],
		u_column:	Math.round(canvas.getBoundingClientRect().left * devicePixelRatio) & 3,
	});
	canvas3d.bindTexture2D(null);
}

// whether this is one: as VS Code opened it (?lume), or its browser says so, or says so when asked (one asking for desktop sites does not)
async function isLumePad() {
	const {userAgent, userAgentData} = navigator as Navigator & {userAgentData?: {getHighEntropyValues(hints: string[]): Promise<{model?: string}>}};
	return location.search === '?lume' || /LPD-10W/.test(userAgent) || (await userAgentData?.getHighEntropyValues(['model']).catch(() => undefined))?.model === 'LPD-10W';
}

// its button, and in 3D the depth beside it (kept by the browser)
function lumeButtons() {
	const kept	= parseFloat(localStorage.getItem('lume-depth') ?? '');
	lumeDepth	= kept >= 0 && kept <= 1 ? kept : lumeDepth;
	const button	= createElement('button', {textContent: '3D', style: ENTER_STYLE});
	const depth		= createElement('input', {type: 'range', min: '0', max: '1', step: '0.05', value: String(lumeDepth), title: 'Depth', style: {display: 'none', width: '240px'}});
	const tell		= () => post(lumeWeave && !document.hidden ? {command: 'xr', mode: 'lume-pad', drawing: true} : {command: 'xr'});
	let frag:		Promise<string> | undefined;
	button.onclick = async () => {
		if (!lumeWeave && shaders) {
			const source = await (frag ??= RPC<{frag: string}>({command: 'getShaders', type: 'weave'}).then(s => s.frag));
			lumeWeave = canvas3d.createProgram(shaders.floorVert, source, rectGeometry);
		} else {
			lumeWeave = undefined;
			lumeViews?.delete();
			lumeViews = undefined;
		}
		button.textContent	= lumeWeave ? '2D' : '3D';
		depth.style.display	= lumeWeave ? '' : 'none';
		tell();
		render();
	};
	depth.oninput = () => {
		lumeDepth = +depth.value;
		localStorage.setItem('lume-depth', depth.value);
		render();
	};
	// (other pages and apps are flat: the backlight is 2D's while this is not in front)
	document.addEventListener('visibilitychange', () => lumeWeave && tell());
	return [button, depth];
}

//--- messages ----------------------------------------------------------------

function fixFloat3({x, y, z}: float3) { return float3(x, y, z); }
function fixFloat3x4({x, y, z, w}: float3x4) { return float3x4(fixFloat3(x), fixFloat3(y), fixFloat3(z), fixFloat3(w)); }

// what is drawn of each of the model's meshes: the file's own, or simplified; each mesh's box (its corners', lines' and beads') given to
// the objects that place it
function setMeshes(meshes: MeshData[]) {
	const gl = canvas3d.gl;
	for (const m of gpuMeshes) {
		gl.deleteVertexArray(m.vao);
		if (m.lines)
			gl.deleteVertexArray(m.lines.vao);
		if (m.beads)
			gl.deleteVertexArray(m.beads.vao);
	}
	gpuMeshes = meshes.map(data => ({
		vao:	createVertexArray(gl, program!.program, {
			a_position:	{size: 3, data: data.positions},
			a_normal:	data.normals && {size: 3, data: data.normals},
			a_color:	{size: 4, data: data.colors},
			a_uv:		data.uvs && {size: 2, data: data.uvs},
			a_face:		{size: 1, data: data.faces},
			a_edges:	{size: 1, data: data.edges},
		}),
		lines: data.lines.length ? {vao: createVertexArray(gl, program!.program, {a_position: {size: 3, data: data.lines}}), count: data.lines.length / 3} : undefined,
		beads: data.beads && makeGpuBeads(data.beads),
		data
	}));
}

// The objects of a model: its meshes placed, its solids, and its field once its shader is made (one that will not compile is not drawn)
function setModel(m: RenderData) {
	const placed = (t?: number[]) => t ? columns(t) : float3x4.identity();
	if (m.instances.length + (m.solids?.length ?? 0) + (m.field ? 1 : 0) !== objects.length)
		selected.clear();
	model		= m;
	up			= m.up;
	tolerance	= 0;
	perfNote	= '';
	gpuTextures.forEach(t => t && canvas3d.deleteTexture(t));
	gpuTextures	= m.textures.map(t => t && canvas3d.createTexture(t.width, t.height, t.data, {min: 'linear', mag: 'linear'}));

	objects.forEach(o => {
		if (o.solid) {
			canvas3d.deleteTexture(o.solid.trims);
			canvas3d.deleteTexture(o.solid.faces);
			canvas3d.gl.deleteVertexArray(o.solid.enclosures.vao);
			canvas3d.gl.deleteBuffer(o.solid.enclosures.buffer);
		}
	});
	setMeshes(m.meshes);

	const meshBoxes = m.meshes.map(({positions, lines, beads}) => {
		const ext = new float3.extent;
		for (const a of [positions, lines, beads?.ends ?? []])
			for (let i = 0; i < a.length; i += 3)
				ext.add(float3(a[i], a[i + 1], a[i + 2]));
		return ext;
	});

	objects		= [
		...m.instances.map(i => ({
			transform: fixFloat3x4(i.transform),
			box:		meshBoxes[i.mesh],
			name:		i.object,
			movable: 	!m.meshes[i.mesh].beads,
			mesh:		i.mesh,
		})),
		...(m.solids ?? []).map((data, i) => ({
			transform: placed(data.transform),
			box:		data.faces.reduce((e, {box: b}) => e.union(float3.extent.from([float3(b[0], b[1], b[2]), float3(b[3], b[4], b[5])])), new float3.extent()),
			name:		data.name,
			movable:	!!data.transform,
			solid:		makeGpuSolid(data, i)
		})),
	];
	try {
		setField(m.field);
		if (m.field && fieldProgram)
			objects.push({transform: placed(m.field.transform), box: fieldBox(m.field), name: '', movable: false, field: m.field});
	} finally {
		measure();
	}
}

window.addEventListener('message', event => {
	if (handleResult(event.data))
		return;
	const message = event.data as MessageIn;
	switch (message.command) {
		case 'model':
			if (program) {
				const first = !model;
				try {
					setModel(message);
				} catch (error: any) {
					// a field whose shader will not compile: said so, and the rest drawn
					menu.refresh();
					showInfo();
					draw();
					errorBox.textContent = String(error?.message ?? error);
					errorBox.classList.remove('hidden');
					break;
				}
				menu.refresh();
				RPC<SliceMenuValues | null>({command: 'getSlice'}).then(values => { slicing = values ?? undefined; menu.refresh(); }, () => {});
				if (first)
					home();
				errorBox.classList.add('hidden');
				hideTooltip();
				showInfo();
				draw();
			}
			break;
		case 'error':
			errorBox.textContent = message.message;
			errorBox.classList.remove('hidden');
			break;
		case 'cascadeOptions':
			menu.setOptions(message);
			break;
		case 'placements':
			if (model && message.transforms.length === objects.length) {
				message.transforms.forEach((t, i) => objects[i].transform = columns(t));
				measure();
				render();
			}
			break;
		case 'slice':
			if (!sending) {
				slicing = message.values;
				menu.refresh();
			}
			break;
		case 'tolerance':
			simplifyTo(message.maxError);
			break;
		case 'fitToWindow':
			home();
			render();
			break;
	}
});

RPC<GlyphAtlas | undefined>({command: 'getGlyphs'})
	.then(atlas => {
		if (atlas) {
			setGlyphs(atlas);
			render();
		}
	})
	.catch(() => {});		// no numbers on the floor is not worth an error

RPC<Shaders>({command: 'getShaders'})
	.then(given => {
		shaders			= given;
		const gl = canvas3d.gl;
		program			= new ShaderProgram(gl, given.vert, given.frag);
		beadProgram		= new ShaderProgram(gl, given.beadVert, given.beadFrag);
		solidProgram	= new ShaderProgram(gl, given.solidVert, given.solidFrag);
		flatProgram		= new ShaderProgram(gl, given.solidVert, given.solidFrag.replace(/^#version 300 es\n/, '#version 300 es\n#define RASTER_DEPTH\n'));
		floorProgram	= canvas3d.createProgram(given.floorVert, given.floorFrag, rectGeometry);
		post({command: 'ready'});
	})
	.catch(error => {
		errorBox.textContent = String(error?.message ?? error);
		errorBox.classList.remove('hidden');
		post({command: 'error', message: String(error?.message ?? error)});
	});
