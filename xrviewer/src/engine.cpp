// The model VS Code's mesh viewer shows, from its messages (link.h): its meshes (each instance where it is placed), its exact solids
// and a .scad file's field, drawn through the engine with the viewer's own shaders (assets/mesh.*, solid.*, sdf.*, asked for with
// getShaders) as its page in a headset's browser draws them (webview/meshEditor.ts): in front of you, a little below the eyes, at its
// true size when its unit says what that is and it is a size to hold, else a third of a metre across. Its textures, lines and a G-code's
// beads too (assets/bead.*), and in VR the floor with its numbers (assets/meshfloor.frag, the glyphs asked for with getGlyphs). In AR
// what solids reflect and a field's rays see when they leave it is the room, as the passthrough camera has seen it (environment.cpp),
// and what of the model is behind something in the room fades out, by the headset's depth scan (assets/roomdepth.glsl).
#include "engine.h"
#include "link.h"
#include "matrices.h"
#include "environment.h"
#include "hands.h"
#include "physics.h"
#include "host.h"
#include "gpu.h"
#include "graphics.h"
#include "base/strings.h"
#include "extra/json.h"
#include "base/algorithm.h"

using namespace iso;

namespace iso {
	// the GL context is made current by the platform before anything here runs, on the one thread that draws
	bool OpenGLThreadInit() { return true; }
}

namespace {

// a corner of a triangle (the meshes are not indexed), its arrays from the message interleaved
struct Vertex {
	float3p		position;
	float3p		normal;		// zero where the file gives none: the shader then takes the face's own
	rgba8		colour;
	float2p		uv;
	float		face;		// the face of the file's it is of (for picking)
	float		edges;		// which sides of its triangle are the face's edges (bits)
};

// a corner of the rectangle over the whole view that the field is sphere traced on
struct Corner {
	float2p		position;
};

}
namespace iso {
template<> const VertexElements ve<Vertex> = (const VertexElement[]) {
	{&Vertex::position,	"position"_usage},
	{&Vertex::normal,	"normal"_usage},
	{&Vertex::colour,	"colour"_usage},
	{&Vertex::uv,		"texcoord"_usage},
	{&Vertex::face,		"texcoord1"_usage},
	{&Vertex::edges,	"texcoord2"_usage},
};
template<> const VertexElements ve<Corner> = (const VertexElement[]) {
	{&Corner::position,	"position"_usage},
};
}
namespace {

// the shaders' inputs have WebGL's names
const ShaderInput inputs[] = {
	{"a_position",	"position"_usage},
	{"a_normal",	"normal"_usage},
	{"a_color",		"colour"_usage},
	{"a_uv",		"texcoord"_usage},
	{"a_face",		"texcoord1"_usage},
	{"a_edges",		"texcoord2"_usage},
};

// a stretch of a mesh's corners with one texture (-1 none)
struct Run {
	int			texture;
	uint32		first, count;
};

// A print's moves, each drawn as a cube that bead.frag carves into the bead's true shape: their numbers in GL buffers (per move: its
// ends, size, colour and how it joins the one before), and the vertex array that reads them for the bead program, made once there is
// one. Not the engine's: it has no instanced drawing (see engine-notes.md). Released by hand (copies share them).
struct Beads {
	GLuint		ends = 0, sizes = 0, colours = 0, joins = 0;
	GLuint		vao = 0;
	uint32		count = 0;
	void		release();
};


struct Mesh {
	VertexBuffer<Vertex>	vb;
	dynamic_array<Run>		runs;
	VertexBuffer<Vertex>	lines;		// its line segments' ends, drawn unlit in the page's grey
	Beads					beads;
	float3					lo, hi;		// its box (lo above hi when it has nothing)
	dynamic_array<float3>	hull;		// the furthest of its corners in each of the physics' directions (physicsDirections)
};

// (each object, an instance, a solid or the field, is drawn at moved * placedMatrix(transform): `moved` is where the physics or a hand
// has taken it, in the view's world, from where its transform puts it)
struct Instance {
	int			mesh;
	float3x4	transform;				// in the file's frame
	float3x4	moved = float3x4(identity);
};

// a face of a solid, as SolidFace in webview/meshEditor.ts (drawn from its surface and trim by solid.vert and solid.frag)
struct Face {
	int			kind;					// 0 plane, 1 sphere, 2 cylinder, 3 cone, 4 torus
	float		minor;					// a torus's tube radius (its ring's is 1)
	float		ior;					// the refractive index, for glass
	float		frame[12];				// the columns of the 3x4 matrix that places the unit shape
	float		domain[4], rect[4];
	bool		flip;
	int			trim[2];
	float		bands[2], curvature[3], speed[2];
	float3		lo, hi;
	float		colour[4];				// its own, or the solid's
	float		material[4];			// specular, roughness, metallic, and 1 when the file gives any
	float		cover[3];				// which cells of the trim's box are out, crossed or in, in the trims: its first texel, cells across u and v
	int			enclosure[2];			// its mesh around it, in the solid's enclosures: first vertex, how many
};

struct Solid {
	dynamic_array<Face>	faces;
	Texture				trims;			// its trims' pieces, three texels each, 1024 to a row
	Texture				table;			// what each face is, as surface.glsl reads it (see faceTable)
	float3x4			transform;
	float3x4			moved = float3x4(identity);
	float3				lo, hi;
	bool				glass = false;	// any face transparent
	dynamic_array<float4>	hull, flats;	// the balls its convex hull is the hull of: centre and radius (0: a point); and its flat faces: normal and how far along it
	GLuint				enclosed = 0, enclosures = 0;	// the enclosures' vertex array and buffer: the opaque faces', then the glass's
	int					runs[2][2][2] = {};			// [glass][curved]: the first vertex and how many, the flat faces' before the curved
	void release() {
		if (enclosed)
			glDeleteVertexArrays(1, &enclosed);
		if (enclosures)
			glDeleteBuffers(1, &enclosures);
		enclosed = enclosures = 0;
	}
};

// a .scad file's field: the GLSL of its map() spliced into sdf.frag, the numbers its bigger unions keep in a texture, its box
struct Field {
	bool				present;
	string				code;
	Texture				batch;
	float3				center, half;
	float3x4			transform;
	float3x4			moved = float3x4(identity);
};

dynamic_array<Mesh>		meshes;
dynamic_array<Texture>	textures;		// (one not given or not RGBA left empty)
dynamic_array<Instance>	instances;
dynamic_array<Solid>	solids;
Field					field;
float					metres;			// the model's unit, in metres (0 for none)
bool					y_up;			// the file's up is y (else z, the view's)
float3					centre, extent;	// the objects' boxes, placed: the middle, and half the size

// The view: the world (z up, the file's units), whose objects each have their own place in it (moved, then placed by their transform),
// in the headset's space (metres, y up). The world has no turn of its own: things fall down its z. In AR the view is the room's: z = 0
// on the room's floor, at true size, and bringing the objects in front moves them onto what is there. In VR it is yours to move: a hand
// pinching the floor (at `ground`) drags it, and bringing the objects in front (or the file's anchor) moves it
float3x4				view = float3x4(identity);
float					floor_height = -1.6f;	// the room's floor in the headset's space (its stage's; till it is known, a head's height down)
float					ground;		// VR's floor, the world's ground there: the height (its z, in the file's units) of what the objects were over in AR

// The world in metres, as the physics has it (its frame, its units made metres: the file's, or millimetres when it gives none), and
// from that into the headset's space
float3x4 physical() {
	float u = metres > 0 ? metres : 0.001f;
	return float3x4(float3{u, 0, 0}, float3{0, u, 0}, float3{0, 0, u}, float3(zero));
}
// whether a view (or any frame) is of use: all numbers, of some size, not of an absurd one
bool usable(const float3x4 &m) {
	for (float3 v : {m.x, m.y, m.z, m.w})
		if (!all(abs(v) < 1e20f))		// (false for a NaN too)
			return false;
	float s = len(m.x);
	return s > 1e-9f && s < 1e9f;
}

float3x4 toHeadset() {
	return view * get_inverse(physical());
}
// AR's view: the world's ground on the room's floor, below where the headset's space starts, at true size
float3x4 roomView() {
	float u = len(physical().x);
	return float3x4(float3{u, 0, 0}, float3{0, 0, -u}, float3{0, u, 0}, float3{0, floor_height, 0});
}
// In AR the view is the room's, as the objects were put in it: where the world is in the room's frame (turned about its up and moved,
// no scale), so the objects, never moved by it, are on what is there in front of the head; kept through switches to VR and back
float3x4				room_place = float3x4(identity);
bool					room_placed;	// whether room_place has been chosen
float3x4 arView() {
	return roomView() * room_place;
}
bool					room_set;		// whether `room` has been set (the model placed) since VS Code started showing its file
bool					placed;			// false: placed in front of the head afresh at the next frame
bool					keep_placed;	// and kept there in the room (it was asked for, not VS Code showing another file)
bool					left;			// the model let go, or brought in front, since engineLeft was last asked
char					shown_file[512];		// the file shown (VS Code's uri)
bool					over_room = true;	// drawn over the passthrough (AR), else opaque (VR)
bool					floor_on = true;	// the floor drawn, in VR
bool					physics_on = true;	// let go, an object falls and rests on the room's things and the others (physics.h); else it stays
bool					soft_on = true;		// the meshes and solids soft: they squash, sway and wobble, and spring back (physicsSoft)

// What the hands hold: which hands, the object each holds, where each hand was when it took hold, and where its object was then (its
// physics pose) and the view. Both hands on one object, or on the view, move it: the points each took hold of stay in that hand.
bool					holding[2];
int						held_object[2];
float3x4				held_at[2], held_pose[2], held_from;
float3x4				held_turn;		// held by both: how the line between them has turned since they took hold (in steps: no half turn is ever one)
float3					held_line;		// and that line as it was last
// One hand alone holding an object near its edge (with the physics on) hangs it from where it holds: that point in the object's own
// frame (the physics'), and where the hand has it this frame (the world's); near its middle, or with both hands, it is held firm
bool					hung[2];
float3					hung_point[2], hung_at[2];
const float				HANG_FROM = 2.f / 3;	// how far from its middle toward its box's side (or past it) a hold hangs it
bool					refused[2];		// a bare hand that pinched away from every object, until it lets go
int						wanted[2];		// what each hand's press took hold of when it began (an object, the view or nothing)
double					released[2];	// when each hand last let go (its fingers, still in what it held, would hold it up)
const double			RELEASE_TIME = 0.5;	// seconds after letting go that a hand pushes nothing
const float				REACH = 0.015f;	// metres from an object's hull a bare hand's pinch takes hold within (about a finger's tip)
const float				AWAY = 0.1f;	// and a controller's grip (in the fist, not at its front); a pinch between the two is a near miss, which brings nothing in front
const float				GROUND_ABOVE = 0.03f, GROUND_BELOW = 0.1f;	// metres above and below the floor a hand takes hold of the view at, in VR
// how far below the eyes VR first looks at the objects (as the page's home: from 55° off the vertical)
const float				LOOK_DOWN_SIN = 0.5736f, LOOK_DOWN_COS = 0.8192f;
const float				AR_AWAY = 0.6f;		// metres in front of the head (across the floor) AR puts the objects down
// a pinch away from the model held still for a while brings the model in front of the head (where it is when it is lost)
double					refused_since[2];	// when each refused pinch began (0: summoned already, until let go)
float3					refused_at[2];		// and where the hand was
const double			SUMMON_TIME = 0.8;	// seconds
const float				SUMMON_STILL = 0.05f;	// metres the hand may move meanwhile

// The programs, each with the registers of the uniforms set from here (the rest are left 0, as the page leaves them for a headset: no
// picking, selection, clip plane, wireframe or tracked hands), and where its sampler of the room's scan is (a type the engine gives
// no unit)
#define DECLARE(name)	ShaderReg name = 0u;
#define FIND(name)		name = FindShaderParameter(shader, #name);
#define ROOM(X)			X(u_roomView) X(u_roomDepth) X(u_roomUnproject) X(u_roomEye) X(u_roomScanProj) X(u_roomScanNearFar) X(u_roomScanLayer)
#define LIGHTS(X)		X(u_keyLight) X(u_fillLight) X(u_ambient)
#define COMMON(X)		X(u_viewProj) X(u_model) X(u_origin) X(u_basis) X(u_band) X(u_instance) ROOM(X) LIGHTS(X)
#define SOFT(X)			X(u_soft) X(u_cageLo) X(u_cageSize) X(u_cage)
#define MESH(X)			COMMON(X) SOFT(X) X(u_lit) X(u_mirrored) X(u_textured) X(u_texture)
#define BEAD(X)			COMMON(X) X(u_normals) X(u_eye)
#define FLOOR(X)		X(u_viewProj) X(u_origin) X(u_basis) X(u_band) X(u_half) X(u_unproject) X(u_pixel) X(u_labelPixel) LIGHTS(X) \
						X(u_glyphs) X(u_glyphCell) X(u_glyphInfo)
#define SOLID(X)		COMMON(X) SOFT(X) X(u_normals) X(u_eye) X(u_pixel) X(u_trims) X(u_faces) X(u_drawn) X(u_drawnBase) X(u_drawnCount) X(u_sides) X(u_glass) X(u_backs) \
						X(u_behindDecoded) ENVIRONMENT(X)
#define FIELD(X)		COMMON(X) X(u_center) X(u_half) X(u_unproject) X(u_cut) X(u_floorOn) X(u_pixel) X(u_labelPixel) X(u_batch) X(u_effort) \
						ENVIRONMENT(X)
#define ENVIRONMENT(X)	X(u_environment) X(u_envDistance) X(u_envOn) X(u_envFrame) X(u_envExposure)

struct Program		{ OGLShader shader; GLint u_roomScan = -1; void findScan() { u_roomScan = glGetUniformLocation(shader, "u_roomScan"); } };
struct MeshProgram	: Program { MESH(DECLARE)	void find() { MESH(FIND) findScan(); } };
struct SolidProgram	: Program { SOLID(DECLARE)	void find() { SOLID(FIND) findScan(); } };
struct BeadProgram	: Program { BEAD(DECLARE)	void find() { BEAD(FIND) findScan(); } };
struct FloorProgram	: Program { FLOOR(DECLARE)	void find() { FLOOR(FIND) } };
struct FieldProgram	: Program { FIELD(DECLARE)	void find() { FIELD(FIND) findScan(); } };

MeshProgram				mesh_program;
SolidProgram			solid_programs[2][2];	// solid.frag: rigid then bent (SOFT), each for flat faces (RASTER_DEPTH) then curved
BeadProgram				bead_program;
FloorProgram			floor_program;
FieldProgram			field_program;
string					field_vert, field_frag, field_made;		// the field's shaders, and the code its program was made for
bool					shaders_asked, shaders_stale;		// (asked again at each connection and file shown: the page's own, as they are now)

// the floor's numbers: a signed-distance atlas of the digits (see fonts.ts's digitAtlas), where a cell is, and how they are spaced
// (u_glyphInfo; zero for no numbers)
Texture					glyphs;
float					glyph_cell[4], glyph_info[4];

VertexBuffer<Corner>	view_rect;				// two triangles over the whole view
const VertexDescription	no_vertices(VertexElements(nullptr, 0), 0);	// (a solid's grid is made from the vertex's number alone)

// the headset's depth scan of the room this frame (none: no scan, or not over the room), on a texture unit of its own
RoomScan				scan;
bool					scanned;
const int				SCAN_UNIT = 9;

GraphicsContext			ctx;
Surface					depth;
point					depth_size;
bool					srgb_write_control;

// the file's y up made the view's z up (the front, -z, toward -y)
const float3x4			Y_UP(float3{1, 0, 0}, float3{0, 0, 1}, float3{0, -1, 0}, float3(zero));

float		det(const float3x4 &m)				{ return dot(cross(m.x, m.y), m.z); }
float3x4	placedMatrix(const float3x4 &t)		{ return y_up ? Y_UP * t : t; }
template<typename T> float3x4 movedMatrix(const T &object)	{ return object.moved * placedMatrix(object.transform); }

//-----------------------------------------------------------------------------
// what VS Code says
//-----------------------------------------------------------------------------

// the bytes a typed array in the message's JSON ({"\u0000": index, "t": type}) stands for: none if it is not one
const_memory_block arrayOf(const LinkMessage &m, const JSONval &v) {
	if (v.type == JSONval::OBJECT && (v / "t")) {
		int i = v[0].get(-1);		// (the members are sorted by name, so "\u0000" is first)
		if (i >= 0 && i < m.arrays.size())
			return m.arrays[i];
	}
	return none;
}

float3 vector3(const JSONval &v) {
	return float3{(v / "x").get(0.f), (v / "y").get(0.f), (v / "z").get(0.f)};
}
// the columns of a 3x4 matrix: as an object ({x, y, z, w} of {x, y, z}), or 12 numbers
float3x4 transformOf(const JSONval &v) {
	if (v.type == JSONval::ARRAY && v.size() == 12) {
		float f[12];
		for (int i = 0; i < 12; i++)
			f[i] = v[i].get(0.f);
		return float3x4(float3{f[0], f[1], f[2]}, float3{f[3], f[4], f[5]}, float3{f[6], f[7], f[8]}, float3{f[9], f[10], f[11]});
	}
	return float3x4(vector3(v / "x"), vector3(v / "y"), vector3(v / "z"), vector3(v / "w"));
}

// Object k (the instances, then the solids, then the field: the page's order): what moves it, where its transform places it, its box
struct ObjectOf {
	float3x4	*moved;
	float3x4	placed;
	float3		lo, hi;
};
int objectCount() {
	return int(instances.size() + solids.size()) + (field.present ? 1 : 0);
}
ObjectOf objectOf(int k) {
	int ni = int(instances.size()), ns = int(solids.size());
	if (k < ni) {
		auto &i = instances[k];
		return {&i.moved, placedMatrix(i.transform), meshes[i.mesh].lo, meshes[i.mesh].hi};
	}
	if (k < ni + ns) {
		auto &s = solids[k - ni];
		return {&s.moved, placedMatrix(s.transform), s.lo, s.hi};
	}
	return {&field.moved, placedMatrix(field.transform), field.center - field.half, field.center + field.half};
}

// every object put back where its transform puts it, floating (the model put somewhere afresh)
void unmove() {
	for (auto &i : instances)
		i.moved = float3x4(identity);
	for (auto &s : solids)
		s.moved = float3x4(identity);
	field.moved = float3x4(identity);
	physicsPlaced();
}

// everything back where it started: the objects where the file has them, on the ground, put in front afresh
void reset() {
	unmove();
	ground		= 0;
	placed		= false;
	keep_placed	= true;
}

// The frame the physics turns an object in: its placed transform's turn (made square, without its scale) and place
float3x4 frameOf(const float3x4 &placed) {
	// (a transform of no size along an axis, or two axes the same way: the others' turn, or none)
	float3	x = placed.x, y = placed.y - x * (dot(x, placed.y) / max(dot(x, x), 1e-30f));
	if (len(x) < 1e-9f)
		x = len(y) > 1e-9f ? cross(y, len(cross(y, float3{1, 0, 0})) > 1e-9f ? float3{1, 0, 0} : float3{0, 1, 0}) : float3{1, 0, 0};
	x = normalise(x);
	if (len(y) < 1e-9f)
		y = cross(len(cross(x, float3{0, 0, 1})) > 1e-6f ? float3{0, 0, 1} : float3{0, 1, 0}, x);
	y = normalise(y - x * dot(x, y));
	return float3x4(x, y, cross(x, y), placed.w);
}
// where an object is in the world, as the physics has it (that frame's, in metres), and taking it there
float3x4 poseOf(int k) {
	ObjectOf o = objectOf(k);
	return physical() * *o.moved * frameOf(o.placed);
}
void setPose(int k, const float3x4 &pose) {
	ObjectOf o = objectOf(k);
	*o.moved = get_inverse(physical()) * pose * get_inverse(frameOf(o.placed));
}

// The furthest of an object's points in each of the physics' directions, in its physics frame
struct HullPoints {
	float	best[PHYSICS_DIRECTIONS];
	float3	at[PHYSICS_DIRECTIONS];
	dynamic_array<float3>	points;		// and those given whichever way they are
	float	round = 0;				// what they are to be grown by
	HullPoints() {
		for (auto &b : best)
			b = -infinity;
	}
	// The hull of balls (see SolidData's), placed by m: that of balls as much smaller as the least of them, grown by it (unless m would not
	// keep a ball one). So balls all of a size are points; of the rest, the corners of its flat faces (where the balls touch them; as many
	// as leave room for the rest), and each way the ball that reaches furthest, at its point that does
	void balls(const float3x4 &m, dynamic_array<float4> balls, const dynamic_array<float4> &flats) {
		const float	scale = len(m.x), near = 1e-4f * scale;
		float		least = infinity;
		for (auto &b : balls)
			least = min(least, b.w);
		if (!balls.size() || iso::abs(len(m.y) - scale) > near || iso::abs(len(m.z) - scale) > near
			|| max(max(iso::abs(dot(m.x, m.y)), iso::abs(dot(m.y, m.z))), iso::abs(dot(m.z, m.x))) > near * scale)
			least = 0;
		round = least * scale;
		for (auto &b : balls) {
			b.w = b.w - least > 1e-4f * least ? b.w - least : 0;
			if (!b.w)
				points.push_back(m * position3(b.xyz));
		}
		for (auto &f : flats) {
			for (auto &b : balls) {
				if (b.w && points.size() < PHYSICS_POINTS - PHYSICS_DIRECTIONS && f.w - least - dot(b.xyz, f.xyz) - b.w < 1e-5f * (iso::abs(f.w) + len(b.xyz) + b.w))
					points.push_back(m * position3(b.xyz + f.xyz * b.w));
			}
		}
		const float3 *d = physicsDirections();
		for (int i = 0; i < PHYSICS_DIRECTIONS; i++) {
			float3	back = normalise(float3{dot(m.x, d[i]), dot(m.y, d[i]), dot(m.z, d[i])});
			for (auto &b : balls)
				take(m * position3(b.xyz + back * b.w));
		}
	}
	void take(float3 p) {
		const float3 *d = physicsDirections();
		for (int i = 0; i < PHYSICS_DIRECTIONS; i++) {
			float along = dot(p, d[i]);
			if (along > best[i]) {
				best[i]	= along;
				at[i]	= p;
			}
		}
	}
	void corners(const float3x4 &m, float3 a, float3 b) {
		if (any(a > b))
			return;
		for (int c = 0; c < 8; c++)
			take(m * position3(float3{c & 1 ? b.x : a.x, c & 2 ? b.y : a.y, c & 4 ? b.z : a.z}));
	}
	void give(int k) {
		for (int i = 0; i < PHYSICS_DIRECTIONS; i++) {
			if (best[i] == -infinity)
				continue;
			bool again = false;
			for (auto &p : points)
				again |= all(p == at[i]);
			if (!again)
				points.push_back(at[i]);
		}
		physicsShape(k, points.begin(), int(points.size()), round);
	}
};

// The meshes' instances and the solids soft (each a cage over its box, in its physics frame), or rigid; the field is always rigid (it is
// traced, not drawn from points that could be bent)
void soften() {
	for (int k = 0, n = int(instances.size() + solids.size()); k < n; k++) {
		ObjectOf	o		= objectOf(k);
		float3		size	= o.hi - o.lo;
		float3x4	cage	= get_inverse(frameOf(o.placed)) * o.placed * float3x4(float3{size.x, 0, 0}, float3{0, size.y, 0}, float3{0, 0, size.z}, o.lo);
		physicsSoft(k, soft_on && all(size >= 0) ? &cage : nullptr);
	}
}

// Each object's shape for meeting the room and the others (physics.h), from its mesh's hull, its solid's (made with it, from its exact
// faces) or the field's box's corners (all that is known of its shape here); and each put back where its transform
// puts it, floating
void shapeObjects() {
	physicsObjects(objectCount());
	auto	frame = [](const float3x4 &placed) { return get_inverse(frameOf(placed)) * placed; };
	int		k = 0;
	for (auto &i : instances) {
		auto		&mesh	= meshes[i.mesh];
		float3x4	m		= frame(placedMatrix(i.transform));
		HullPoints	hull;
		if (!mesh.hull.size())
			hull.corners(m, mesh.lo, mesh.hi);
		for (auto &p : mesh.hull)
			hull.take(m * position3(p));
		hull.give(k++);
	}
	for (auto &s : solids) {
		HullPoints	hull;
		hull.balls(frame(placedMatrix(s.transform)), s.hull, s.flats);
		hull.give(k++);
	}
	if (field.present) {
		HullPoints hull;
		hull.corners(frame(placedMatrix(field.transform)), field.center - field.half, field.center + field.half);
		hull.give(k++);
	}
	soften();
	unmove();
}

// the objects' boxes, placed, as one
void measure() {
	float3	lo(+infinity), hi(-infinity);
	auto	add = [&](const float3x4 &t, float3 a, float3 b) {
		if (any(a > b))
			return;
		float3x4 m = placedMatrix(t);
		for (int c = 0; c < 8; c++) {
			float3 p = m * position3(float3{c & 1 ? b.x : a.x, c & 2 ? b.y : a.y, c & 4 ? b.z : a.z});
			lo = min(lo, p);
			hi = max(hi, p);
		}
	};
	for (auto &i : instances)
		add(i.transform, meshes[i.mesh].lo, meshes[i.mesh].hi);
	for (auto &s : solids)
		add(s.transform, s.lo, s.hi);
	if (field.present)
		add(field.transform, field.center - field.half, field.center + field.half);
	bool empty	= any(lo > hi);
	centre		= empty ? float3(zero) : (lo + hi) * 0.5f;
	extent		= empty ? float3(one) : max((hi - lo) * 0.5f, float3(1e-6f));
	shapeObjects();
}

// the objects' boxes where they are now (as moved), as one: the middle, and half the size
void objectsBox(float3 &middle, float3 &half) {
	float3	lo(+infinity), hi(-infinity);
	for (int k = 0, n = objectCount(); k < n; k++) {
		ObjectOf o = objectOf(k);
		if (any(o.lo > o.hi))
			continue;
		float3x4 m = *o.moved * o.placed;
		for (int c = 0; c < 8; c++) {
			float3 p = m * position3(float3{c & 1 ? o.hi.x : o.lo.x, c & 2 ? o.hi.y : o.lo.y, c & 4 ? o.hi.z : o.lo.z});
			lo = min(lo, p);
			hi = max(hi, p);
		}
	}
	bool empty	= any(lo > hi);
	middle		= empty ? centre : (lo + hi) * 0.5f;
	half		= empty ? extent : max((hi - lo) * 0.5f, float3(1e-6f));
}

// a GL buffer of `data` (the engine's binding of GL_ARRAY_BUFFER, which it keeps track of, put back as it was)
GLuint arrayBuffer(const void *data, size_t size) {
	GLint	was = 0;
	GLuint	b	= 0;
	glGetIntegerv(GL_ARRAY_BUFFER_BINDING, &was);
	glGenBuffers(1, &b);
	glBindBuffer(GL_ARRAY_BUFFER, b);
	glBufferData(GL_ARRAY_BUFFER, size, data, GL_STATIC_DRAW);
	glBindBuffer(GL_ARRAY_BUFFER, was);
	return b;
}

void Beads::release() {
	GLuint b[] = {ends, sizes, colours, joins};
	glDeleteBuffers(4, b);
	if (vao)
		glDeleteVertexArrays(1, &vao);
	*this = Beads();
}

// A print's moves from the message, and which carry on from the one before (it ended where this starts), as that one's direction,
// and whether a path stops at the end of each (joins in webview/meshEditor.ts): bead.frag draws a round end only where these leave
// one showing. Their ends count in the mesh's box.
Beads makeBeads(const LinkMessage &m, const JSONval &data, float3 &lo, float3 &hi) {
	auto	ends	= arrayOf(m, data / "ends");
	auto	sizes	= arrayOf(m, data / "sizes");
	auto	colours	= arrayOf(m, data / "colors");
	uint32	n		= uint32(ends.size() / 24);
	Beads	beads;
	if (!n || sizes.size() != n * 8 || colours.size() != n * 4)
		return beads;
	auto	e		= (const float*)ends.p;
	auto	joined	= [e, n](uint32 i) { return i > 0 && i < n && e[i * 6] == e[i * 6 - 3] && e[i * 6 + 1] == e[i * 6 - 2] && e[i * 6 + 2] == e[i * 6 - 1]; };
	dynamic_array<float> joins(n * 3);
	for (uint32 i = 0; i < n; i++) {
		float	*j = &joins[i * 3];
		j[0] = j[1] = 0;
		if (joined(i)) {
			float	dx = e[i * 6 - 3] - e[i * 6 - 6], dy = e[i * 6 - 2] - e[i * 6 - 5], d = iso::sqrt(dx * dx + dy * dy);
			j[0] = dx / d;
			j[1] = dy / d;
		}
		j[2] = joined(i + 1) ? 0 : 1;
		for (int k = 0; k < 2; k++) {
			float3 at{e[i * 6 + k * 3], e[i * 6 + k * 3 + 1], e[i * 6 + k * 3 + 2]};
			lo = min(lo, at);
			hi = max(hi, at);
		}
	}
	beads.ends		= arrayBuffer(ends.p, ends.size());
	beads.sizes		= arrayBuffer(sizes.p, sizes.size());
	beads.colours	= arrayBuffer(colours.p, colours.size());
	beads.joins		= arrayBuffer(joins.begin(), n * 12);
	beads.count		= n;
	return beads;
}

// The cube from -1 to 1 by its corners (bit 0 x, 1 y, 2 z), and its faces wound outward, as the page has them
const float CUBE_CORNERS[8][3] = {{-1, -1, -1}, {1, -1, -1}, {-1, 1, -1}, {1, 1, -1}, {-1, -1, 1}, {1, -1, 1}, {-1, 1, 1}, {1, 1, 1}};
const uint8 CUBE_FACES[36] = {0, 4, 6, 0, 6, 2,  1, 3, 7, 1, 7, 5,  0, 1, 5, 0, 5, 4,  2, 6, 7, 2, 7, 3,  0, 2, 3, 0, 3, 1,  4, 5, 7, 4, 7, 6};

// the vertex array that reads a print's moves for the bead program: the cube's corners and faces, and a move's numbers for each cube
// (made with the engine's bindings put back as they were: the vertex array it draws with, and its array buffer)
void makeBeadArray(Beads &b) {
	GLuint	program = bead_program.shader;
	GLint	was_vao = 0, was_buffer = 0;
	glGetIntegerv(GL_VERTEX_ARRAY_BINDING, &was_vao);
	glGetIntegerv(GL_ARRAY_BUFFER_BINDING, &was_buffer);
	glGenVertexArrays(1, &b.vao);
	glBindVertexArray(b.vao);
	GLuint	corners, faces;
	glGenBuffers(1, &corners);
	glBindBuffer(GL_ARRAY_BUFFER, corners);
	glBufferData(GL_ARRAY_BUFFER, sizeof(CUBE_CORNERS), CUBE_CORNERS, GL_STATIC_DRAW);
	glGenBuffers(1, &faces);
	glBindBuffer(GL_ELEMENT_ARRAY_BUFFER, faces);		// (the vertex array's own)
	glBufferData(GL_ELEMENT_ARRAY_BUFFER, sizeof(CUBE_FACES), CUBE_FACES, GL_STATIC_DRAW);
	auto attribute = [program](const char *name, GLuint buffer, int size, GLenum type, bool normalise, int stride, int offset, int divisor) {
		GLint at = glGetAttribLocation(program, name);
		if (at < 0)
			return;
		glBindBuffer(GL_ARRAY_BUFFER, buffer);
		glEnableVertexAttribArray(at);
		glVertexAttribPointer(at, size, type, normalise, stride, (const void*)uintptr_t(offset));
		glVertexAttribDivisor(at, divisor);
	};
	attribute("a_corner",	corners,	3, GL_FLOAT,			false,	0,	0,	0);
	attribute("a_from",		b.ends,		3, GL_FLOAT,			false,	24,	0,	1);
	attribute("a_to",		b.ends,		3, GL_FLOAT,			false,	24,	12,	1);
	attribute("a_size",		b.sizes,	2, GL_FLOAT,			false,	0,	0,	1);
	attribute("a_color",	b.colours,	4, GL_UNSIGNED_BYTE,	true,	0,	0,	1);
	attribute("a_join",		b.joins,	3, GL_FLOAT,			false,	0,	0,	1);
	glBindVertexArray(was_vao);
	glBindBuffer(GL_ARRAY_BUFFER, was_buffer);
	// (the vertex array keeps them)
	glDeleteBuffers(1, &corners);
	glDeleteBuffers(1, &faces);
}

// the furthest of a mesh's corners in each direction (every so many of a big one's)
dynamic_array<float3> hullOf(const Vertex *verts, uint32 n) {
	const float3 *directions = physicsDirections();
	float	best[PHYSICS_DIRECTIONS];
	uint32	at[PHYSICS_DIRECTIONS] = {};
	for (auto &b : best)
		b = -infinity;
	for (uint32 v = 0, step = max(n / 200000u, 1u); v < n; v += step) {
		float3 p = verts[v].position;
		for (int i = 0; i < PHYSICS_DIRECTIONS; i++) {
			float d = dot(p, directions[i]);
			if (d > best[i]) {
				best[i]	= d;
				at[i]	= v;
			}
		}
	}
	dynamic_array<float3> hull;
	for (int i = 0; i < PHYSICS_DIRECTIONS; i++) {
		bool again = false;
		for (int j = 0; j < i && !again; j++)
			again = at[j] == at[i];
		if (!again)
			hull.push_back(float3(verts[at[i]].position));
	}
	return hull;
}

Mesh makeMesh(const LinkMessage &m, const JSONval &data) {
	Mesh	mesh;
	auto	positions	= arrayOf(m, data / "positions");
	auto	normals		= arrayOf(m, data / "normals");
	auto	colours		= arrayOf(m, data / "colors");
	auto	uvs			= arrayOf(m, data / "uvs");
	auto	faces		= arrayOf(m, data / "faces");
	auto	edges		= arrayOf(m, data / "edges");
	auto	lines		= arrayOf(m, data / "lines");
	uint32	n			= uint32(positions.size() / 12);
	auto	&runs		= data / "runs";
	for (int i = 0, k = int(runs.size()); i < k; i++) {
		int		first = (runs[i] / "first").get(0), count = (runs[i] / "count").get(0);
		if (first >= 0 && count > 0 && uint32(first + count) <= n)
			mesh.runs.push_back(Run{(runs[i] / "texture").get(-1), uint32(first), uint32(count)});
	}

	auto	p	= (const float*)positions.p;
	auto	nn	= normals.size() == n * 12 ? (const float*)normals.p : nullptr;
	auto	c	= colours.size() == n * 4 ? (const uint8*)colours.p : nullptr;
	auto	uv	= uvs.size() == n * 8 ? (const float*)uvs.p : nullptr;
	auto	f	= faces.size() == n * 4 ? (const float*)faces.p : nullptr;
	auto	e	= edges.size() == n * 4 ? (const float*)edges.p : nullptr;

	dynamic_array<Vertex>	verts(n);
	float3	lo(+infinity), hi(-infinity);
	for (uint32 i = 0; i < n; i++) {
		Vertex	&v	= verts[i];
		float3	at{p[i * 3], p[i * 3 + 1], p[i * 3 + 2]};
		v.position	= at;
		v.normal	= nn ? float3{nn[i * 3], nn[i * 3 + 1], nn[i * 3 + 2]} : float3(zero);
		// (as bytes: rgba8 made from numbers takes them to be from 0 to 1)
		if (c)
			memcpy(&v.colour, c + i * 4, 4);
		else
			memset(&v.colour, 255, 4);
		v.uv		= uv ? float2{uv[i * 2], uv[i * 2 + 1]} : float2(zero);
		v.face		= f ? f[i] : 0;
		v.edges		= e ? e[i] : 7;
		lo = min(lo, at);
		hi = max(hi, at);
	}
	// its lines, which count in its box (as its beads do), as the page has it
	uint32	nl = uint32(lines.size() / 12) & ~1u;
	if (nl) {
		dynamic_array<Vertex>	ends(nl);
		auto	q = (const float*)lines.p;
		for (uint32 i = 0; i < nl; i++) {
			Vertex	&v = ends[i];
			float3	at{q[i * 3], q[i * 3 + 1], q[i * 3 + 2]};
			clear(v);
			v.position	= at;
			v.edges		= 7;
			const uint8 grey[4] = {217, 222, 230, 255};		// (0.85, 0.87, 0.9)
			memcpy(&v.colour, grey, 4);
			lo = min(lo, at);
			hi = max(hi, at);
		}
		mesh.lines.Init(ends.begin(), nl);
	}
	if (auto &beads = data / "beads")
		mesh.beads = makeBeads(m, beads, lo, hi);
	if (n) {
		mesh.vb.Init(verts.begin(), n);
		mesh.hull = hullOf(verts.begin(), n);
	}
	if (!mesh.runs.size() && n)
		mesh.runs.push_back(Run{-1, 0, n});
	mesh.lo = lo;
	mesh.hi = hi;
	return mesh;
}

// numbers from a JSON array, as many as there are room for (the rest left as they are)
void numbers(const JSONval &v, float *to, int n) {
	for (int i = 0, k = min(n, int(v.size())); i < k; i++)
		to[i] = v[i].get(0.f);
}

// RGBA32F texels, 1024 to a row, read with texelFetch (nearest: a float texture cannot be filtered)
Texture floatTexture(const_memory_block data) {
	int		texels = max(int(data.size() / 16), 1), rows = (texels + 1023) / 1024;
	GLint	most = 0;
	glGetIntegerv(GL_MAX_TEXTURE_SIZE, &most);
	if (rows > most)
		LOGI("%d rows of 1024 texels are needed; this GPU allows %d", rows, most);
	malloc_block padded(rows * 1024 * 16);
	memset(padded, 0, padded.size());
	memcpy(padded, data.p, data.size());
	// (on the active unit, which the engine keeps track of, put back as it was)
	GLint	bound = 0;
	glGetIntegerv(GL_TEXTURE_BINDING_2D, &bound);
	Texture	t;
	t.Init(TEXF_R32G32B32A32F, 1024, rows, 1, 1, MEM_DEFAULT, padded, 1024 * 16);
	glBindTexture(GL_TEXTURE_2D, t);
	glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
	glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
	glBindTexture(GL_TEXTURE_2D, bound);
	return t;
}

// What each face of a solid is, FACE_TEXELS texels a face as surface.glsl's loadFace reads them (as packFaces in webview/meshEditor.ts):
// kind, minor, ior, flip; the frame's 12 numbers (its columns); domain; trim, bands; colour; material; cover
const int	FACE_TEXELS = 9, DRAWN_TEXELS = 3, TABLE_WIDTH = 1024;
int			debug_solids = 0;		// TEMP-DEBUG: see solidsDebug
struct Solid;
Texture faceTable(const Solid &solid);

// a colour for each solid, as the page has them
const float SOLID_COLOURS[][3] = {{0.72f, 0.76f, 0.82f}, {0.86f, 0.62f, 0.38f}, {0.5f, 0.74f, 0.56f}, {0.62f, 0.6f, 0.86f}, {0.86f, 0.52f, 0.6f}, {0.5f, 0.76f, 0.84f}};

Solid makeSolid(const LinkMessage &m, const JSONval &data, int index) {
	Solid	solid;
	auto	&t = data / "transform";
	solid.transform = t ? transformOf(t) : float3x4(identity);
	solid.trims		= floatTexture(arrayOf(m, data / "trims"));
	solid.lo		= float3(+infinity);
	solid.hi		= float3(-infinity);
	auto	&faces	= data / "faces";
	for (int i = 0, n = int(faces.size()); i < n; i++) {
		auto	&f = faces[i];
		Face	face;
		float	box[6] = {}, trim[2] = {};
		face.kind	= (f / "kind").get(0);
		face.minor	= (f / "minor").get(0.f);
		face.flip	= (f / "flip").get(false);
		numbers(f / "frame", face.frame, 12);
		numbers(f / "domain", face.domain, 4);
		numbers(f / "rect", face.rect, 4);
		numbers(f / "trim", trim, 2);
		numbers(f / "bands", face.bands, 2);
		memset(face.cover, 0, sizeof face.cover);		// (none: every pixel tests the trim)
		numbers(f / "cover", face.cover, 3);
		numbers(f / "curvature", face.curvature, 3);
		numbers(f / "speed", face.speed, 2);
		numbers(f / "box", box, 6);
		float	enclosure[2] = {0, 0};
		numbers(f / "enclosure", enclosure, 2);
		face.enclosure[0] = int(enclosure[0]);
		face.enclosure[1] = int(enclosure[1]);
		face.trim[0] = int(trim[0]);
		face.trim[1] = int(trim[1]);
		face.lo = float3{box[0], box[1], box[2]};
		face.hi = float3{box[3], box[4], box[5]};
		auto &c = SOLID_COLOURS[index % 6];
		float colour[4] = {c[0], c[1], c[2], 1};
		numbers(f / "colour", colour, 4);		// (transparent: glass, drawn last)
		memcpy(face.colour, colour, sizeof(colour));
		solid.glass |= colour[3] < 0.999f;
		// (the defaults are the field's)
		auto &material = f / "material";
		float given[4] = {0, 0, 0, 0};
		if (material) {
			given[0] = (material / "specular").get(0.25f);
			given[1] = (material / "roughness").get(0.4f);
			given[2] = (material / "metallic").get(0.f);
			given[3] = 1;
		}
		memcpy(face.material, given, sizeof(given));
		face.ior = material ? (material / "ior").get(1.5f) : 1.5f;
		solid.lo = min(solid.lo, face.lo);
		solid.hi = max(solid.hi, face.hi);
		solid.faces.push_back(face);
	}
	solid.table = faceTable(solid);
	auto	fours	= [&m](const JSONval &v, dynamic_array<float4> &to) {
		auto	given = arrayOf(m, v);
		for (auto f = (const float*)given.p, e = f + given.size() / 16 * 4; f < e; f += 4)
			to.push_back(float4{f[0], f[1], f[2], f[3]});
	};
	fours(data / "hull" / "balls", solid.hull);
	fours(data / "hull" / "planes", solid.flats);
	// the enclosures (4 floats a vertex: x, y, z, face), the opaque faces' first, then the glass's, each the flat faces' (quads in their
	// planes) then the curved's, read at solid.vert's location 0
	auto	given = arrayOf(m, data / "enclosures");
	const float	*from = (const float*)given.p;
	int		have = int(given.size() / 16);
	dynamic_array<float>	vertices;
	for (int glass = 0; glass < 2; glass++) {
		for (int curved = 0; curved < 2; curved++) {
			int first = int(vertices.size() / 4);
			for (auto &f : solid.faces) {
				if ((f.colour[3] < 0.999f) != (glass == 1) || (f.kind != 0) != (curved == 1) || f.enclosure[1] <= 0 || f.enclosure[0] + f.enclosure[1] > have)
					continue;
				for (int i = f.enclosure[0] * 4, e = (f.enclosure[0] + f.enclosure[1]) * 4; i < e; i++)
					vertices.push_back(from[i]);
			}
			solid.runs[glass][curved][0] = first;
			solid.runs[glass][curved][1] = int(vertices.size() / 4) - first;
		}
	}
	if (vertices.size()) {
		GLint	was_vao = 0;
		glGetIntegerv(GL_VERTEX_ARRAY_BINDING, &was_vao);
		solid.enclosures = arrayBuffer(vertices.begin(), vertices.size() * sizeof(float));
		glGenVertexArrays(1, &solid.enclosed);
		glBindVertexArray(solid.enclosed);
		GLint	was_buffer = 0;
		glGetIntegerv(GL_ARRAY_BUFFER_BINDING, &was_buffer);
		glBindBuffer(GL_ARRAY_BUFFER, solid.enclosures);
		glEnableVertexAttribArray(0);
		glVertexAttribPointer(0, 4, GL_FLOAT, false, 0, nullptr);
		glBindVertexArray(was_vao);
		glBindBuffer(GL_ARRAY_BUFFER, was_buffer);
	}
	return solid;
}

Texture faceTable(const Solid &solid) {
	dynamic_array<float>	t(max(int(solid.faces.size()), 1) * FACE_TEXELS * 4);
	float	*o = t.begin();
	for (auto &f : solid.faces) {
		float	head[4] = {float(f.kind), f.minor, f.ior, f.flip ? 1.f : 0.f}, trim[4] = {float(f.trim[0]), float(f.trim[1]), f.bands[0], f.bands[1]};
		memcpy(o, head, 16);
		memcpy(o + 4, f.frame, 48);
		memcpy(o + 16, f.domain, 16);
		memcpy(o + 20, trim, 16);
		memcpy(o + 24, f.colour, 16);
		memcpy(o + 28, f.material, 16);
		memcpy(o + 32, f.cover, 12);
		if (debug_solids & 2)		// TEMP-DEBUG
			memset(o + 32, 0, 12);
		o += FACE_TEXELS * 4;
	}
	return floatTexture(const_memory_block(t.begin(), t.size() * sizeof(float)));
}

// The faces drawn by each draw of solids, DRAWN_TEXELS texels each as surface.glsl reads them (the grid's rect; its cells and a cell's size;
// the face and its first vertex), in one texture, each draw's from the start of a row after the last's, round and round: a draw's texels
// are not changed while a draw that reads them, of this frame or the last, may not yet have been done (the texture is many draws big)
Texture			drawn_table;
int				drawn_rows, drawn_row;

// a draw's faces into the table: the texel they start at
int sendDrawn(const dynamic_array<float> &drawn) {
	int		rows = max((int(drawn.size()) / 4 + TABLE_WIDTH - 1) / TABLE_WIDTH, 1);
	// (on the active unit, which the engine keeps track of, put back as it was)
	GLint	bound = 0;
	glGetIntegerv(GL_TEXTURE_BINDING_2D, &bound);
	if (drawn_row + rows > drawn_rows) {
		drawn_row = 0;
		if (rows * 16 > drawn_rows) {
			// (made bigger: what was in the old one stays for the draws already given it)
			drawn_rows = max(rows * 32, 64);
			drawn_table.DeInit();
			drawn_table.Init(TEXF_R32G32B32A32F, TABLE_WIDTH, drawn_rows);
		}
	}
	malloc_block padded(rows * TABLE_WIDTH * 16);
	memset(padded, 0, padded.size());
	memcpy(padded, drawn.begin(), drawn.size() * sizeof(float));
	glBindTexture(GL_TEXTURE_2D, drawn_table);
	glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
	glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
	glTexSubImage2D(GL_TEXTURE_2D, 0, 0, drawn_row, TABLE_WIDTH, rows, GL_RGBA, GL_FLOAT, padded);
	glBindTexture(GL_TEXTURE_2D, bound);
	int		base = drawn_row * TABLE_WIDTH;
	drawn_row += rows;
	return base;
}

// the field's program made for its code, unless it is the one there is
void makeFieldProgram() {
	if (!field.present || !field_frag.length() || field_made == field.code)
		return;
	field_made = field.code;
	field_program.shader.DeInit();
	// sdf.frag with the file's map() where it says //@sdf
	const char	*frag	= field_frag, *at = strstr(frag, "//@sdf");
	size_t		before	= at ? at - frag : strlen(frag), code = field.code.length(), after = at ? strlen(at + 6) : 0;
	malloc_block source(before + code + after + 1);
	char		*p = source;
	memcpy(p, frag, before);
	memcpy(p + before, (const char*)field.code, code);
	memcpy(p + before + code, at ? at + 6 : "", after);
	p[before + code + after] = 0;
	if (field_program.shader.Init(field_vert, p, inputs)) {
		field_program.find();
		LOGI("field shader made (%u characters)", unsigned(before + code + after));
	} else {
		LOGI("the field's shader did not compile");
	}
}

void setModel(const LinkMessage &m, const JSONval &model) {
	static const struct { const char *name; float metres; } units[] = {
		{"mm", 0.001f}, {"cm", 0.01f}, {"m", 1}, {"in", 0.0254f}, {"inch", 0.0254f}, {"inches", 0.0254f}, {"ft", 0.3048f},
	};
	const char *unit = (model / "unit").get("");
	metres = 0;
	for (auto &u : units) {
		if (strcmp(u.name, unit) == 0)
			metres = u.metres;
	}
	y_up = strcmp((model / "up").get(""), "y") == 0;

	textures.clear();
	auto &given_textures = model / "textures";
	for (int i = 0, n = int(given_textures.size()); i < n; i++) {
		auto	&t		= given_textures[i];
		int		width	= (t / "width").get(0), height = (t / "height").get(0);
		auto	data	= arrayOf(m, t / "data");
		Texture	&texture = textures.push_back();
		if (width > 0 && height > 0 && data.size() == size_t(width) * height * 4)
			texture.Init(TEXF_R8G8B8A8, width, height, 1, 1, MEM_DEFAULT, data.p, width * 4);
		else if (t.type == JSONval::OBJECT)
			LOGI("texture %d is not RGBA bytes (%dx%d, %u bytes): not drawn", i, width, height, unsigned(data.size()));
	}

	for (auto &mesh : meshes)
		mesh.beads.release();
	meshes.clear();
	auto &list = model / "meshes";
	for (int i = 0, n = int(list.size()); i < n; i++)
		meshes.push_back(makeMesh(m, list[i]));

	instances.clear();
	auto &given = model / "instances";
	for (int i = 0, n = int(given.size()); i < n; i++) {
		int mesh = (given[i] / "mesh").get(-1);
		if (mesh >= 0 && mesh < meshes.size())
			instances.push_back(Instance{mesh, transformOf(given[i] / "transform")});
	}

	for (auto &s : solids)
		s.release();
	solids.clear();
	auto &given_solids = model / "solids";
	for (int i = 0, n = int(given_solids.size()); i < n; i++)
		solids.push_back(makeSolid(m, given_solids[i], i));

	auto &f = model / "field";
	field.present = f.type == JSONval::OBJECT;
	field.batch.DeInit();
	if (field.present) {
		auto &t = f / "transform";
		field.code		= (f / "code").get("");
		field.center	= vector3(f / "center");
		field.half		= vector3(f / "half");
		field.transform	= t ? transformOf(t) : float3x4(identity);
		auto data		= arrayOf(m, f / "data");
		if (data.size())
			field.batch = floatTexture(data);
		makeFieldProgram();
	}
	measure();

	uint32 corners = 0, faces = 0, moves = 0, lines = 0;
	for (auto &mesh : meshes) {
		corners += mesh.vb.Count();
		moves	+= mesh.beads.count;
		lines	+= mesh.lines.Count() / 2;
	}
	for (auto &s : solids)
		faces += s.faces.size32();
	LOGI("model: %d meshes (%u corners, %u lines, %u beads, %d textures), %d instances, %d solids (%u faces), %s, unit '%s', %s up",
		int(meshes.size()), corners, lines, moves, int(textures.size()), int(instances.size()),
		int(solids.size()), faces, field.present ? "a field" : "no field", unit, y_up ? "y" : "z");
}

template<typename P> void makeProgram(P &program, const char *vert, const char *frag, const char *what) {
	program.shader.DeInit();
	if (!vert || !frag || !*vert || !*frag) {
		LOGI("VS Code sent no %s shaders", what);
	} else if (program.shader.Init(vert, frag, inputs)) {
		program.find();
		LOGI("%s shaders made", what);
	} else {
		LOGI("the %s shaders did not compile", what);
	}
}

// a shader's source with lines defined after its #version (none if it has no #version line first)
string defined(const char *source, const char *defines) {
	const char *head = "#version 300 es\n";
	size_t		n = strlen(head);
	if (strncmp(source, head, n) != 0)
		return source;
	dynamic_array<char>	text(strlen(source) + strlen(defines) + 1);
	strcpy(text.begin(), head);
	strcat(text.begin(), defines);
	strcat(text.begin(), source + n);
	return text.begin();
}

// (the meshes made with SOFT, so they can be bent: soft.glsl)
void setShaders(const JSONval &result) {
	const char	*solid_vert = (result / "solidVert").get(""), *solid_frag = (result / "solidFrag").get("");
	makeProgram(mesh_program, defined((result / "vert").get(""), "#define SOFT\n"), (result / "frag").get(""), "mesh");
	// (a program for each kind of face, rigid and bent: what a program could do slows every pixel, done or not)
	makeProgram(solid_programs[0][0], solid_vert, defined(solid_frag, "#define NO_WIRE\n#define RASTER_DEPTH\n"), "flat solid");
	makeProgram(solid_programs[0][1], solid_vert, defined(solid_frag, "#define NO_WIRE\n"), "curved solid");
	makeProgram(solid_programs[1][0], defined(solid_vert, "#define SOFT\n"), defined(solid_frag, "#define NO_WIRE\n#define SOFT\n#define RASTER_DEPTH\n"), "bent flat solid");
	makeProgram(solid_programs[1][1], defined(solid_vert, "#define SOFT\n"), defined(solid_frag, "#define NO_WIRE\n#define SOFT\n"), "bent curved solid");
	makeProgram(bead_program, (result / "beadVert").get(""), (result / "beadFrag").get(""), "bead");
	makeProgram(floor_program, (result / "floorVert").get(""), (result / "floorFrag").get(""), "floor");
	// (the beads' vertex arrays read the old program's inputs: made again when drawn)
	for (auto &mesh : meshes) {
		if (mesh.beads.vao)
			glDeleteVertexArrays(1, &mesh.beads.vao);
		mesh.beads.vao = 0;
	}
	field_vert	= (result / "floorVert").get("");
	field_frag	= (result / "fieldFrag").get("");
	field_made	= "";
	makeFieldProgram();
}

const int SHADERS_REQUEST = 1, GLYPHS_REQUEST = 2;

// The hand menu's buttons: bring the model in front, AR or VR, the floor (in VR). Their icons are xrviewer/icons/*.svg, baked with the
// printable characters (for the captions and the notices) into the app's menu.bin when it is built (tools/menuatlas.ts), so the menu
// needs no connection; the ICON_* order is the Makefile's ICONS order.
enum { ICON_FIT, ICON_FLOOR, ICON_PHYSICS, ICON_ROOM, ICON_SOFT };
const char *CAPTIONS[] = {"Bring in front", "AR: over the room", "VR: the room hidden", "Floor", "AR", "VR", "Physics: falls and rests",
	"Physics off: stays put", "Set up the room (walls, tables)", "Soft: squashes and springs back", "Rigid"};

void setIcons(const LinkMessage &m, const JSONval &result) {
	auto &icons = result / "icons";
	auto data = arrayOf(m, icons / "data");
	int  width = (icons / "width").get(0), height = (icons / "height").get(0);
	if (width > 0 && data.size() == size_t(width) * height)
		menuIcons((const uint8*)data.p, width, height, (icons / "cell").get(0), (icons / "margin").get(0.f), (icons / "spread").get(0.f));
	auto &text = result / "text";
	auto chars = arrayOf(m, text / "data");
	width	= (text / "width").get(0);
	height	= (text / "height").get(0);
	if (width > 0 && chars.size() == size_t(width) * height) {
		auto	&advances = text / "advances";
		float	adv[128];
		int		n = min(int(advances.size()), 128);
		for (int i = 0; i < n; i++)
			adv[i] = advances[i].get(0.f);
		float cell[4] = {(text / "cellX0").get(0.f), (text / "cellY0").get(0.f), (text / "cellWEm").get(0.f), (text / "cellHEm").get(0.f)};
		menuText((const uint8*)chars.p, width, height, (text / "cellW").get(0), cell, (text / "pitch").get(0.f), (text / "spread").get(0.f),
			(text / "chars").get(""), n ? adv : nullptr);
	}
	LOGI("the hand menu's icons and captions: %s", width > 0 ? "come" : "not given");
}

// the hand menu's faces, built into the app (see setIcons)
void loadMenu() {
	LinkMessage	m;
	m.bytes = hostAsset("menu.bin");
	JSONval	j;
	if (m.bytes.size() && messageUnpack(m)) {
		try {
			j = memory_reader((const char*)m.json.p, (const char*)m.json.p + m.json.size()).get();
		} catch (const char *error) {
			LOGI("menu.bin is not JSON: %s", error);
		}
	}
	setIcons(m, j);
}

// the floor's numbers: none if the atlas does not come (as the page has it)
void setGlyphs(const LinkMessage &m, const JSONval &atlas) {
	int		width	= (atlas / "width").get(0), height = (atlas / "height").get(0);
	auto	data	= arrayOf(m, atlas / "data");
	clear(glyph_info);
	glyphs.DeInit();
	if (width <= 0 || height <= 0 || data.size() != size_t(width) * height) {
		LOGI("no glyphs for the floor's numbers");
		return;
	}
	glyphs.Init(TEXF_R8, width, height, 1, 1, MEM_DEFAULT, data.p, width);
	float cell[4] = {(atlas / "cellX0").get(0.f), (atlas / "cellY0").get(0.f), (atlas / "cellWEm").get(0.f), (atlas / "cellHEm").get(0.f)};
	float info[4] = {(atlas / "pitch").get(0.f), (atlas / "spread").get(0.f), float(strlen((atlas / "chars").get(""))), (atlas / "capHeight").get(0.f)};
	memcpy(glyph_cell, cell, sizeof(cell));
	memcpy(glyph_info, info, sizeof(info));
	LOGI("glyphs for the floor's numbers: %dx%d", width, height);
}

void received(const LinkMessage &m) {
	JSONval	j;
	try {
		j = memory_reader((const char*)m.json.p, (const char*)m.json.p + m.json.size()).get();
	} catch (const char *error) {
		LOGI("a message from VS Code is not JSON: %s", error);
		return;
	}
	if (auto &id = j / "resultId") {
		if (id.get(0) == SHADERS_REQUEST) {
			if (auto &error = j / "error")
				LOGI("getShaders: %s", (error / "message").get(""));
			else
				setShaders(j / "result");
		} else if (id.get(0) == GLYPHS_REQUEST) {
			if (auto &error = j / "error")
				LOGI("getGlyphs: %s", (error / "message").get(""));
			else
				setGlyphs(m, j / "result");
		}
		return;
	}

	const char *command = (j / "command").get("");
	if (strcmp(command, "connected") == 0) {
		shaders_asked = false;
		shaders_stale = true;

	} else if (strcmp(command, "model") == 0) {
		setModel(m, j);
		// (asked for once something is shown, which answers it)
		if ((!mesh_program.shader || shaders_stale) && !shaders_asked) {
			char request[64];
			iso::_format(request, sizeof(request), R"({"command":"getShaders","requestId":%d})", SHADERS_REQUEST);
			linkSend(request);
			iso::_format(request, sizeof(request), R"({"command":"getGlyphs","requestId":%d})", GLYPHS_REQUEST);
			linkSend(request);
			shaders_asked = true;
			shaders_stale = false;
		}

	} else if (strcmp(command, "placements") == 0) {
		// (the objects in the page's order: the instances, the solids, the field)
		auto &transforms = j / "transforms";
		for (int i = 0, n = int(transforms.size()), ni = int(instances.size()), ns = int(solids.size()); i < n; i++) {
			float3x4 t = transformOf(transforms[i]);
			if (i < ni)
				instances[i].transform = t;
			else if (i < ni + ns)
				solids[i - ni].transform = t;
			else if (i == ni + ns && field.present)
				field.transform = t;
		}
		measure();

	} else if (strcmp(command, "fitToWindow") == 0) {
		shaders_asked = false;
		shaders_stale = true;
		// another file shown (in front until its anchor, if it has one, is found), or Fit to Window in VS Code (in front, and kept there)
		placed		= false;
		keep_placed	= true;
		if (auto &f = j / "file") {
			keep_placed	= false;
			room_set	= false;
			iso::_format(shown_file, sizeof shown_file, "%s", f.get(""));
		}

	} else if (strcmp(command, "error") == 0) {
		LOGI("VS Code: %s", (j / "message").get(""));
	}
}

}

//-----------------------------------------------------------------------------
// drawing
//-----------------------------------------------------------------------------

void engineInit(const char *data_folder) {
	graphics.Init();
	const Corner corners[6] = {{float2{-1, -1}}, {float2{1, -1}}, {float2{1, 1}}, {float2{-1, -1}}, {float2{1, 1}}, {float2{-1, 1}}};
	view_rect.Init(corners, 6);
	// GL writes an sRGB swapchain's pixels as linear colours made sRGB; the page's shaders give colours already sRGB (as WebXR's
	// framebuffer takes them), so the conversion is turned off where it can be
	const char *extensions = (const char*)glGetString(GL_EXTENSIONS);
	srgb_write_control = extensions && strstr(extensions, "GL_EXT_sRGB_write_control");
	LOGI("sRGB write control: %s", srgb_write_control ? "yes" : "no");
	loadMenu();
	linkStart(8440, data_folder);
}

void engineStop() {
	linkStop();
}

// now, in seconds from some time before
double seconds() {
	auto t = iso::_time::now();
	return t.tv_sec + t.tv_nsec * 1e-9;
}

// the hands in the world, as the physics has it (through the view; their size too)
Hands inWorld(const Hands &hands) {
	Hands		w = hands;
	float3x4	to = toHeadset(), from = get_inverse(to);
	auto		take = [&](float m[16]) {
		float4x4 t = float4x4(from * affine(m));
		memcpy(m, &t, sizeof(float) * 16);
	};
	for (int i = 0; i < 2; i++) {
		take(w.pose[i]);
		take(w.poke[i]);
		for (auto &j : w.joints[i])
			take(j);
		w.scale[i] /= len(to.x);
	}
	return w;
}

// the object nearest a point of the world, within `most` (how far, in metres there, from its hull, or from its box when the physics has
// no shape for it), or -1 when there are none
int nearestObject(float3 at, float most, float &distance) {
	int	nearest = -1;
	distance = infinity;
	for (int k = 0, n = objectCount(); k < n; k++) {
		ObjectOf o = objectOf(k);
		if (any(o.lo > o.hi))
			continue;
		float		d;
		if (!physicsDistance(k, poseOf(k), at, most, d)) {
			float3x4	m = physical() * *o.moved * o.placed;
			float3		p = clamp((get_inverse(m)) * position3(at), o.lo, o.hi);
			d = len((m * position3(p)) - at);
		}
		if (d <= most && d < distance) {
			distance	= d;
			nearest		= k;
		}
	}
	return nearest;
}

bool engineMeets(const float from[3], const float along[3], float most, float at[3]) {
	if (!placed)
		return false;
	// (in the world; the objects are what the physics has of them, their hulls: stepped along by how far the nearest is)
	float3x4	to	= toHeadset(), back = get_inverse(to);
	float		k	= len(to.x);
	float3		start = back * position3(float3{from[0], from[1], from[2]});
	float3		dir	= normalise(back.x * along[0] + back.y * along[1] + back.z * along[2]);
	for (float t = 0, distance; t < most / k; t += distance) {
		float3	p = start + dir * t;
		if (nearestObject(p, most / k - t, distance) < 0)
			return false;
		if (distance * k < 1e-3f) {
			float3	there = to * position3(p);
			at[0] = there.x;
			at[1] = there.y;
			at[2] = there.z;
			return true;
		}
	}
	return false;
}

// what the hands hold: an object, or (in VR, a hand at the floor) the view, or nothing
const int	VIEW = -1, NOTHING = -2;
bool holdingObject(int k) {
	return (holding[0] && held_object[0] == k) || (holding[1] && held_object[1] == k);
}

// A hand takes hold of the object nearest it, within reach, and it follows the hand; held by both hands, the two points they took hold
// of stay in them: it moves with their middle, turns as the line between them does (the least turn, no angles) and grows or shrinks
// with how far apart they are. Out of reach of every object,
// in VR a hand at the floor (pinching the ground) holds the view, which moves the same ways; elsewhere, and in AR (the view is the
// room's), nothing. A bare hand's pinch well away from every object, held still, brings the objects in front.
// (`hands` in the world; `seen` as the headset gives them, which the view follows)
// where a hand holds: a bare hand between its thumb's and forefinger's tips (its pinch), turned as the hand is; a controller its grip.
// (Where its joints are not seen, its pinch where it last was in the hand: the same in the headset's space and the world's, both of
// the hand's frame)
float3	pinch_in_hand[2];
float3x4 grasp(const Hands &h, int i) {
	float3x4 g = affine(h.pose[i]);
	if (!h.bare[i])
		return g;
	if (h.jointed[i])
		pinch_in_hand[i] = (get_inverse(g)) * position3((affine(h.joints[i][5]).w + affine(h.joints[i][10]).w) * 0.5f);
	g.w = g * position3(pinch_in_hand[i]);
	return g;
}

void followHands(const Hands &hands, const Hands &seen) {
	bool	now[2], changed = false;
	float3x4 &whole = view;
	int		takes[2];
	double	time = seconds();
	float	scale = len(toHeadset().x);		// (headset metres a metre of the world)
	for (int i = 0; i < 2; i++) {
		// (held still as the headset gives the hand: dragging the view, the hand stays where it is in the world)
		float3 at = grasp(hands, i).w, still_at = affine(seen.pose[i]).w;
		float  above = at.z - ground * len(physical().x);		// (over VR's floor, in metres of the world)
		if (!hands.held[i]) {
			refused[i]	= false;
			wanted[i]	= NOTHING;
		} else if (!refused[i] && !holding[i] && hands.posed[i]) {
			float	distance;
			int		k = nearestObject(at, AWAY / scale, distance);
			wanted[i] = k >= 0 && distance <= (hands.bare[i] ? REACH : AWAY) / scale ? k : !over_room && above * scale <= GROUND_ABOVE && above * scale >= -GROUND_BELOW ? VIEW : NOTHING;
			if (hands.bare[i] && wanted[i] < 0) {
				refused[i]			= true;
				refused_since[i]	= k < 0 && wanted[i] == NOTHING ? time : 0;
				refused_at[i]		= still_at;
			}
		} else if (refused[i] && refused_since[i] && hands.posed[i]) {
			if (len(still_at - refused_at[i]) > SUMMON_STILL)
				refused_since[i] = 0;		// (moved: a gesture of some other kind)
			else if (time - refused_since[i] > SUMMON_TIME) {
				refused_since[i] = 0;
				placed		= false;
				keep_placed	= true;
				LOGI("brought in front by a pinch held");
			}
		}
	}
	// (both bare hands pinching away from the objects: not a gesture)
	if (refused[0] && refused[1] && hands.held[0] && hands.held[1] && hands.posed[0] && hands.posed[1])
		refused_since[0] = refused_since[1] = 0;
	for (int i = 0; i < 2; i++) {
		takes[i] = holding[i] ? held_object[i] : wanted[i];
		now[i]	= placed && hands.held[i] && hands.posed[i] && takes[i] != NOTHING && (takes[i] != VIEW || !over_room);
		changed	|= now[i] != holding[i] || (now[i] && takes[i] != held_object[i]);
	}
	// (each holding hand's pose taken again, and its object's and the model's, when a hand takes hold or lets go, so nothing jumps)
	if (changed) {
		// let go: the view (kept as it is now, with the file's anchor), or an object (it falls; with the physics off, it stays where it is)
		for (int i = 0; i < 2; i++) {
			if (!holding[i] || (now[i] && takes[i] == held_object[i]))
				continue;
			int other = 1 - i;
			if (held_object[i] == VIEW) {
				if (!(now[other] && takes[other] == VIEW))
					left = true;
			} else if (physics_on && !(now[other] && takes[other] == held_object[i])) {
				physicsLetGo(held_object[i], time);
			}
		}
		for (int i = 0; i < 2; i++) {
			hung[i] = false;
			if (holding[i] && !now[i]) {
				released[i] = time;
				LOGI("%s hand let go of %s %d", i ? "right" : "left", held_object[i] == VIEW ? "the view" : "object", held_object[i]);
			} else if (now[i] && (!holding[i] || takes[i] != held_object[i])) {
				LOGI("%s hand holds %s %d", i ? "right" : "left", takes[i] == VIEW ? "the view" : "object", takes[i]);
			}
			holding[i]		= now[i];
			held_object[i]	= takes[i];
			if (now[i]) {
				held_at[i]		= grasp(takes[i] == VIEW ? seen : hands, i);
				held_pose[i]	= takes[i] == VIEW ? whole : poseOf(takes[i]);
			}
		}
		for (int i = 0; i < 2; i++) {
			int k = held_object[i];
			if (!holding[i] || k == VIEW || !physics_on || (holding[1 - i] && held_object[1 - i] == k))
				continue;
			// (how far toward its box's sides the hand holds it: 1 on them)
			ObjectOf	o	= objectOf(k);
			float3		p	= (get_inverse(physical() * *o.moved * o.placed)) * position3(held_at[i].w);
			float3		q	= abs(p - (o.lo + o.hi) * 0.5f) / max((o.hi - o.lo) * 0.5f, float3(1e-9f));
			if (max(max(q.x, q.y), q.z) > HANG_FROM) {
				hung[i]			= true;
				hung_point[i]	= (get_inverse(held_pose[i])) * position3(held_at[i].w);
				hung_at[i]		= held_at[i].w;
				LOGI("%s hand hangs object %d from where it holds it", i ? "right" : "left", k);
			}
		}
		held_from = whole;
		held_turn = float3x4(identity);
		if (holding[0] && holding[1])
			held_line = held_at[1].w - held_at[0].w;
		return;
	}
	if (holding[0] && holding[1] && held_object[0] == held_object[1]) {
		const Hands &by = held_object[0] == VIEW ? seen : hands;
		float3	a0 = held_at[0].w, b0 = held_at[1].w, a1 = grasp(by, 0).w, b1 = grasp(by, 1).w;
		float3	d0 = b0 - a0, d1 = b1 - a1;
		float	scale	= len(d1) / max(len(d0), 1e-6f);
		if (len(d1) > 1e-4f) {
			// (with its translation given: the engine's float3x4 from a float3x3 leaves it as whatever was there, see engine-notes.md)
			held_turn	= float3x4(float3x3(quaternion::between(normalise(held_line), normalise(d1))), float3(zero)) * held_turn;
			held_line	= d1;
			// (kept a turn: squared up again, as the steps' rounding adds up)
			float3x4 &t	= held_turn;
			t.x	= normalise(t.x);
			t.y	= normalise(t.y - t.x * dot(t.x, t.y));
			t.z	= cross(t.x, t.y);
		}
		float3	mid0	= (a0 + b0) * 0.5f, mid1 = (a1 + b1) * 0.5f;
		float3x4 moved	= translate(mid1) * held_turn * iso::scale(scale) * translate(-mid0);
		if (held_object[0] == VIEW)
			whole = moved * held_from;
		else
			setPose(held_object[0], moved * held_pose[0]);
		return;
	}
	// (the model first: an object held by the other hand stays in that hand)
	for (int i = 0; i < 2; i++) {
		if (holding[i] && held_object[i] == VIEW)
			whole = grasp(seen, i) * get_inverse(held_at[i]) * held_from;
	}
	for (int i = 0; i < 2; i++) {
		if (holding[i] && held_object[i] != VIEW) {
			if (hung[i] && !physics_on) {		// (the physics turned off: held firm, where it is now)
				hung[i]			= false;
				held_at[i]		= grasp(hands, i);
				held_pose[i]	= poseOf(held_object[i]);
			}
			if (hung[i])
				hung_at[i] = grasp(hands, i).w;		// (the physics takes it there)
			else
				setPose(held_object[i], grasp(hands, i) * get_inverse(held_at[i]) * held_pose[i]);
		}
	}
}

// What of the hands pushes the objects (physics.h), and how fast each is going (from where it was last frame): a bare hand's finger tips
// and palm, unless it is about to pinch (reaching to take hold, it would knock the model away), or a controller; not a holding hand
const int	TIPS[] = {0, 5, 10, 15, 20, 25};		// XR_HAND_JOINT_PALM, then each finger's tip
const float	TIP_RADIUS = 0.01f, PALM_RADIUS = 0.035f, CONTROLLER_RADIUS = 0.045f;
const int	MOST_PUSHERS = 2 * 6;
float3		pushed_at[MOST_PUSHERS];
bool		pushed_seen[MOST_PUSHERS];
double		pushed_time;

int pushers(const Hands &hands, double time, Pusher *out) {
	int		n	= 0;
	float	dt	= float(time - pushed_time);
	bool	seen[MOST_PUSHERS] = {};
	pushed_time = time;
	auto	push = [&](int slot, float3 at, float radius) {
		seen[slot] = true;
		float3 v = pushed_seen[slot] && dt > 1e-4f && dt < 0.1f ? (at - pushed_at[slot]) / dt : float3(zero);
		pushed_at[slot] = at;
		out[n++] = Pusher{at, v, radius};
	};
	for (int i = 0; i < 2; i++) {
		if (holding[i] || hands.held[i] || time - released[i] < RELEASE_TIME)
			continue;
		if (hands.bare[i] && hands.jointed[i] && !hands.poised[i]) {
			for (int k = 0; k < 6; k++) {
				const float *m = hands.joints[i][TIPS[k]];
				push(i * 6 + k, float3{m[12], m[13], m[14]}, (k ? TIP_RADIUS : PALM_RADIUS) * hands.scale[i]);
			}
		} else if (!hands.bare[i] && hands.posed[i]) {
			push(i * 6, affine(hands.pose[i]).w, CONTROLLER_RADIUS / len(toHeadset().x));
		}
	}
	memcpy(pushed_seen, seen, sizeof seen);
	return n;
}

Hands	seen_hands;		// this frame's, for drawing the hands in VR
float3	head_at;		// where the head was last frame (the room's walls face it)
bool	room_known;		// whether the room has a Space Setup (its walls, floor and things)

// (the GPU's time for all but the field: see restTimings)
void restTimings();
void restBegin();
void logTimings();
void restEnd();

// Notices from the computer, for whoever wears the headset (what is happening, when it may come off): the setting "say" (adb shell
// setprop debug.xrviewer.say "text"; '|' a new line; up to 91 characters), shown until it is set empty. Read a few times a second.
const char *notice(double now) {
	static char		said[HOST_SETTING];
	static double	read_at = -1;
	if (now - read_at > 0.25) {
		read_at = now;
		hostSetting("say", said);
	}
	return said;
}

// once a frame, before its views: what VS Code has sent taken in, the hands followed, the objects moved on, and the hand menu's presses
// done
static void startFrame(Output &output, const float head[16], const Hands &seen) {
	bool	over = output.OverRoom();
	restTimings();
	seen_hands = seen;
	for (auto &m : linkTake())
		received(m);

	// (into VR the view starts as the page's, looking at the objects where they are: the switch moves no object, and one resting stays
	// so until something moves it, though what it rests on is not there now)
	if (over != over_room && !over) {
		placed		= false;
		keep_placed	= true;
		// (VR's floor where what they are over in the room is: the floor, or a table they are on, under the lowest of them; the physics
		// has the room still)
		float3	lowest(infinity), p, on;
		for (int k = 0, n = objectCount(); k < n; k++) {
			if (physicsLowest(k, p) && p.z < lowest.z)
				lowest = p;
		}
		float	u = len(physical().x);
		float3	from = lowest + float3{0, 0, GROUND_ABOVE};
		bool	found = lowest.z < infinity && physicsGroundUnder(from, on);
		ground = found ? on.z / u : 0;
		char	what[256];
		physicsDescribe(what, sizeof what);
		LOGI("into VR: the objects' bottom at (%.3f %.3f %.3f) m, %s; the floor at %.3f m (%s)", from.x, from.y, from.z - GROUND_ABOVE,
			found ? "over something" : "over nothing", ground * u, what);
	}
	over_room = over;
	if (over) {
		view = arView();
		if (!room_placed && placed) {		// (first into AR: put in front)
			placed		= false;
			keep_placed	= true;
		}
	}
	if (!usable(view) && placed) {
		LOGI("the view was of no use (x %g %g %g, at %g %g %g): put in front again", view.x.x, view.x.y, view.x.z, view.w.x, view.w.y, view.w.z);
		placed		= false;
		keep_placed	= true;
	}
	if (seen.home)
		reset();
	// (B and Y: the floor in VR; in AR the page has them hide the model behind the room, which is not done here)
	if (seen.floor && !over)
		floor_on = !floor_on;

	// The objects in front of the head, at true size, facing it: a file newly shown puts them back where it has them first. No object
	// is moved: in AR the room's frame is put so they are there, on the floor or what is on it (as the page has them, on the ground); in
	// VR the view is, from in front and above as the page looks at them (home in webview/meshEditor.ts), the eyes close above the ground
	if (!placed && (instances.size() || solids.size() || field.present)) {
		if (!keep_placed || !room_set) {
			unmove();
			ground = 0;		// (on the ground, as the file has them)
		}
		float3		middle, half;
		objectsBox(middle, half);
		float3x4	h		= affine(head);
		float3		forward	= float3{-h.z.x, 0, -h.z.z};
		float3		f		= forward / max(len(forward), 1e-6f);
		float		across	= 2 * len(half);
		float		scale	= len(physical().x);
		float		away	= 0.45f + across * scale / 2;
		float3		at;
		if (over) {
			// (their box's bottom on what is there: the floor, or a table)
			at = h.w + f * (AR_AWAY + across * scale / 2);
			float3	on;
			float	top = physicsGroundUnder((physical() * get_inverse(view)) * position3(at), on) ? on.z : 0;
			at.y = floor_height + top + half.z * scale;
		} else {
			at = h.w + float3{0, -away * LOOK_DOWN_SIN, 0} + f * (away * LOOK_DOWN_COS);
		}
		float		turn	= iso::atan2(-f.x, -f.z), c = iso::cos(turn), s = iso::sin(turn);
		// z up made y up, the front (-y) toward +z; then turned about y to face the head
		float3x4	inv_y_up(float3{1, 0, 0}, float3{0, 0, -1}, float3{0, 1, 0}, float3(zero));
		float3x4	turned(float3{c, 0, -s}, float3{0, 1, 0}, float3{s, 0, c}, at);
		float3x4	scaled(float3{scale, 0, 0}, float3{0, scale, 0}, float3{0, 0, scale}, -middle * scale);
		float3x4	shown	= turned * inv_y_up * scaled;
		view = shown;
		if (over) {
			room_place	= get_inverse(roomView()) * shown;
			room_placed	= true;
			physicsPlaced();		// (the room moved about them)
		}
		placed		= true;
		room_set	= true;
		left		= keep_placed;
		for (bool &h : holding)		// (a hand still holding takes hold afresh)
			h = false;
	}
	// (the head and hands in the world, for all but the hand menu and the view)
	Hands	hands	= inWorld(seen);
	head_at = (get_inverse(toHeadset()) * affine(head)).w;
	followHands(hands, seen);

	// an object held goes where the hand takes it; the rest fall, slide, rest, or are pushed (the view dragged, they go on as they were)
	double now = seconds();
	if (placed) {
		int			count = min(objectCount(), PHYSICS_MOST);
		float3x4	poses[PHYSICS_MOST], was[PHYSICS_MOST];
		for (int k = 0; k < count; k++) {
			poses[k] = was[k] = poseOf(k);
			int by = holding[0] && held_object[0] == k ? 0 : holding[1] && held_object[1] == k ? 1 : -1;
			if (by >= 0 && hung[by]) {
				physicsHung(k, hung_point[by], hung_at[by], now);
			} else if (by >= 0) {
				// (where each hand holding it took hold, in its own frame: a soft one is kept to the hands there)
				float3	grips[2];
				int		n = 0;
				for (int i = 0; i < 2; i++) {
					if (holding[i] && held_object[i] == k)
						grips[n++] = (get_inverse(held_pose[i])) * position3(held_at[i].w);
				}
				physicsHeld(k, poses[k], now, grips, n);
			}
		}
		if (physics_on) {
			Pusher	pushing[MOST_PUSHERS];
			int		n = pushers(hands, now, pushing);
			// (what the physics leaves out; said once, to find where it comes from)
			static bool told;
			for (int k = 0; k < count && !told; k++) {
				float3x4 &p = poses[k];
				if (!(all(abs(p.x) < 1e30f) && all(abs(p.y) < 1e30f) && all(abs(p.z) < 1e30f) && all(abs(p.w) < 1e30f))) {
					ObjectOf o = objectOf(k);
					LOGI("physics: object %d of %d has no pose (placed x %g %g %g, y %g %g %g)", k, count, o.placed.x.x, o.placed.x.y, o.placed.x.z, o.placed.y.x, o.placed.y.y, o.placed.y.z);
					told = true;
				}
			}
			for (int i = 0; i < n && !told; i++) {
				if (!(all(abs(pushing[i].at) < 1e30f) && all(abs(pushing[i].velocity) < 1e30f))) {
					LOGI("physics: hand pusher %d of %d is not a number", i, n);
					told = true;
				}
			}
			physicsStep(poses, count, now, pushing, n);
			// (only those moved taken back: the others' moves are kept as they are, not worn by rounding)
			for (int k = 0; k < count; k++) {
				if (memcmp(&poses[k], &was[k], sizeof poses[k]) != 0)
					setPose(k, poses[k]);
			}
		}
	}

	// the hand menu (setting up the room only while it has no Space Setup; the floor only in VR)
	MenuItem items[6] = {
		{ICON_FIT, nullptr, CAPTIONS[0], false},
		{-1, over ? CAPTIONS[4] : CAPTIONS[5], over ? CAPTIONS[1] : CAPTIONS[2], over},
		{ICON_PHYSICS, nullptr, physics_on ? CAPTIONS[6] : CAPTIONS[7], physics_on},
	};
	int		ids[6] = {0, 1, 2}, shown = 3;
	if (physics_on) {
		items[shown]	= MenuItem{ICON_SOFT, nullptr, soft_on ? CAPTIONS[9] : CAPTIONS[10], soft_on};
		ids[shown++]	= 5;
	}
	if (!room_known) {
		items[shown]	= MenuItem{ICON_ROOM, nullptr, CAPTIONS[8], false};
		ids[shown++]	= 4;
	}
	if (!over) {
		items[shown]	= MenuItem{ICON_FLOOR, nullptr, CAPTIONS[3], floor_on};
		ids[shown++]	= 3;
	}
	MenuHands menu_hands = {seen.bare[0] && seen.posed[0], seen.poked[1], affine(seen.pose[0]), affine(seen.poke[1])};
	int		pressed = menuFrame(items, shown, affine(head), menu_hands, now);
	noticeFrame(notice(now), affine(head));
	switch (pressed < 0 ? -1 : ids[pressed]) {
		case 0:
			LOGI("menu: fit");
			placed		= false;
			keep_placed	= true;
			break;
		case 1:
			LOGI("menu: %s", over ? "VR" : "AR");
			output.SwitchRoom();
			break;
		case 4:
			LOGI("menu: set up the room");
			output.SetUpRoom();
			break;
		case 2:
			// (each object stopped where it is, floating; turned on, each floats until let go, pushed or knocked)
			physics_on = !physics_on;
			physicsPlaced();
			LOGI("menu: physics %s", physics_on ? "on" : "off");
			break;
		case 3:
			floor_on = !floor_on;
			LOGI("menu: floor %s", floor_on ? "on" : "off");
			break;
		case 5:
			soft_on = !soft_on;
			soften();
			LOGI("menu: %s", soft_on ? "soft" : "rigid");
			break;
	}
}

// whether the view was let go or moved since the last call, and what it is now (the world in the reference space)
static bool viewLeft(float to[16]) {
	if (!exchange(left, false) || over_room || !usable(view))
		return false;
	float4x4 m = float4x4(view);
	memcpy(to, &m, sizeof(float) * 16);
	return true;
}

// (asked every frame the file's anchor is found, as the headset's tracking settles: in VR the view follows it, the objects staying
// where they are in the world; in AR the view is the room's, and the objects stay where they were put)
static void putView(const float to[16]) {
	if (over_room || holding[0] || holding[1] || physicsMoving())
		return;
	float3x4 kept = affine(to);
	if (!usable(kept)) {		// (an anchor kept with a view of no use)
		static bool told;
		if (!exchange(told, true))
			LOGI("the file's anchor keeps a view of no use (x %g %g %g, at %g %g %g): left out", kept.x.x, kept.x.y, kept.x.z, kept.w.x, kept.w.y, kept.w.z);
		return;
	}
	view	= kept;
	placed	= true;
}

void engineStatus(char *text, size_t size) {
	char	name[64];
	int		at = linkConnected(name, sizeof name)
		? iso::_format(text, size, "VS Code on %s, ", (const char*)name)
		: iso::_format(text, size, "no VS Code, ");
	if (at < int(size))
		at += iso::_format(text + at, size - at, "%d instances, %d solids, %s%s; room picture: %d frames added", int(instances.size()), int(solids.size()),
			field.present ? "a field" : "no field", placed ? "" : " (not placed)", environmentAdded());
	if (at < int(size))
		at += iso::_format(text + at, size - at, "; view x%.3g at (%.2f %.2f %.2f)%s", len(view.x), view.w.x, view.w.y, view.w.z, usable(view) ? "" : " UNUSABLE");
	if (at < int(size))
		at += iso::_format(text + at, size - at, "; %s", physics_on ? "" : "physics off; ");
	if (at < int(size))
		physicsDescribe(text + at, int(size) - at);
}

// The world's ground in VR, which never moves while there: at `ground`, up its z (as a frame on it, the physics' floor: its z up out of it)
const float3	WORLD_UP = {0, 0, 1};

// What the physics has in the world: in VR (the room's things not seen) only its ground; in AR the room's floor and things, and its up,
// brought into the world through the view (they move in it as the view does)
static void setScene(const SceneThing *things, int count, bool floor_known, float floor_y) {
	room_known = count > 0;
	// (the room's floor: the stage's, else the Space Setup's)
	if (floor_known)
		floor_height = floor_y;
	else
		for (int i = 0; i < count; i++) {
			if (things[i].label == SCENE_FLOOR)
				floor_height = things[i].pose[13];
		}
	if (!over_room) {
		float3x4 on_ground(float3{1, 0, 0}, float3{0, 1, 0}, float3{0, 0, 1}, float3{0, 0, ground * len(physical().x)});
		physicsScene(nullptr, 0, placed ? &on_ground : nullptr, WORLD_UP, head_at);
		return;
	}
	float3x4	into = physical() * get_inverse(arView());
	// (each a frame without scale, its sizes scaled instead: the physics measures depths in metres)
	auto		rigid = [&](float3x4 f, float &k) {
		f	= into * f;
		k	= len(f.x);
		f.x	/= k;
		f.y	/= k;
		f.z	/= k;
		return f;
	};
	static SceneThing	in_world[SCENE_MOST];
	int		n = min(count, SCENE_MOST);
	for (int i = 0; i < n; i++) {
		SceneThing	&t = in_world[i] = things[i];
		float		k;
		float4x4	m = float4x4(rigid(affine(t.pose), k));
		memcpy(t.pose, &m, sizeof t.pose);
		for (int c = 0; c < t.corners; c++) {
			t.outline[c][0] *= k;
			t.outline[c][1] *= k;
		}
		for (int a = 0; a < 3; a++) {
			t.lo[a] *= k;
			t.hi[a] *= k;
		}
	}
	// (the stage's floor, where the headset knows its height: a plane there, its z up)
	float		k;
	float3x4	floor = rigid(float3x4(float3{1, 0, 0}, float3{0, 0, -1}, float3{0, 1, 0}, float3{0, floor_y, 0}), k);
	physicsScene(in_world, n, floor_known ? &floor : nullptr, normalise(into.y), head_at);
}

static void setScan(const RoomScan *given) {
	scanned = !!given;
	if (given) {
		scan			= *given;
		restBegin();
		scan.texture	= scanSteadied(given->texture, given->width, given->height, given->proj, given->near_far);
		restEnd();
	}
}

// the picture of the room seen about the model's middle (where it is placed in the room), followed into the room by the scan's
// first layer (the left eye's, like the camera)
static void addCamera(const CameraView &camera) {
	restBegin();
	environmentAdd(ctx, camera, scanned ? &scan : nullptr, (view * position3(centre)));
	restEnd();
}

// What every program is given of the eye: its view and projection, where it is and its axes, all in the view's world; and what of the
// room's depth scan it is given, and how it reaches the room's points from the eye's clip space
struct Eye {
	float4x4	view_proj;
	float3x4	camera;				// the eye's frame (its axes are scaled by the model's placement)
	float		origin[3], basis[9];
	float		pixel;				// how wide a pixel is, one unit from the eye
	float		band;
	float		room_view[4];		// the eye's viewport (none: the room's depth not used)
	float		room_depth, room_layer;
	float4x4	room_unproject;		// the eye's clip space into the room
	float		room_eye[3];
};

void setCommon(const ShaderReg &origin, const ShaderReg &basis, const ShaderReg &band, const Eye &e) {
	ctx.SetShaderConstants(origin, e.origin);
	ctx.SetShaderConstants(basis, e.basis);
	ctx.SetShaderConstants(band, &e.band);
}

// The lights the models and the floor are lit by (assets/lights.glsl), as the page has them (webview/meshEditor.ts lightUniforms, not
// Backlit): two in the camera's own frame, each its direction there and its strength, and light from all round. A program not given
// them would be unlit: a uniform not set is 0.
const float	KEY_LIGHT[4]	= {-0.4f, 0.6f, 0.7f, 1.0f};
const float	FILL_LIGHT[4]	= {0.7f, -0.2f, 0.5f, 0.35f};
const float	AMBIENT			= 0.25f;
template<typename P> void setLights(const P &p) {
	ctx.SetShaderConstants(p.u_keyLight, KEY_LIGHT);
	ctx.SetShaderConstants(p.u_fillLight, FILL_LIGHT);
	ctx.SetShaderConstants(p.u_ambient, &AMBIENT);
}

// what a program is given of the room's depth: its scan, seen from this eye's layer of it
template<typename P> void setRoom(const P &p, const Eye &e) {
	ctx.SetShaderConstants(p.u_roomView, e.room_view);
	ctx.SetShaderConstants(p.u_roomDepth, &e.room_depth);
	ctx.SetShaderConstants(p.u_roomUnproject, &e.room_unproject);
	ctx.SetShaderConstants(p.u_roomEye, e.room_eye);
	ctx.SetShaderConstants(p.u_roomScanLayer, &e.room_layer);
	if (scanned) {
		ctx.SetShaderConstants(p.u_roomScanProj, scan.proj[int(e.room_layer)]);
		ctx.SetShaderConstants(p.u_roomScanNearFar, scan.near_far);
	}
	if (p.u_roomScan >= 0)
		glUniform1i(p.u_roomScan, SCAN_UNIT);
}

// The room's picture, where there is one and the model is over the room: `frame` takes the program's points into the room's (as the
// view's world, its own frame for the field), which the picture's centre is taken from
void setEnvironment(const ShaderReg &environment, const ShaderReg &distances, const ShaderReg &on, const ShaderReg &frame_reg, const ShaderReg &exposure_reg, const float3x4 &frame) {
	const Texture	*cube	= over_room ? environmentCube() : nullptr;
	float			envOn	= cube ? 1 : 0, exposure = environmentExposure();
	float4x4		f		= float4x4(translate(-environmentCentre()) * frame);
	ctx.SetShaderConstants(on, &envOn);
	ctx.SetShaderConstants(exposure_reg, &exposure);
	ctx.SetShaderConstants(frame_reg, &f);
	if (cube) {
		ctx.SetShaderConstants(environment, cube);
		ctx.SetShaderConstants(distances, environmentDistances());
	}
}

// a print's moves, one cube each drawn by its back faces (bead.frag finds the bead inside; the eye can be within the cube)
void drawBeads(const Eye &e, Beads &beads, const float3x4 &m, const float4x4 &model, float instance) {
	auto	&p	= bead_program;
	if (!beads.vao)
		makeBeadArray(beads);
	float3	eye		= (get_inverse(m)) * position3(e.camera.w);
	float	eye3[3]	= {eye.x, eye.y, eye.z};
	float3	nx = cross(m.y, m.z), ny = cross(m.z, m.x), nz = cross(m.x, m.y);
	float	d = dot(m.x, nx), normals[9] = {nx.x / d, nx.y / d, nx.z / d, ny.x / d, ny.y / d, ny.z / d, nz.x / d, nz.y / d, nz.z / d};
	ctx.SetShader(p.shader);
	ctx.SetShaderConstants(p.u_viewProj, &e.view_proj);
	ctx.SetShaderConstants(p.u_model, &model);
	ctx.SetShaderConstants(p.u_normals, normals);
	ctx.SetShaderConstants(p.u_eye, eye3);
	ctx.SetShaderConstants(p.u_instance, &instance);
	setCommon(p.u_origin, p.u_basis, p.u_band, e);
	setRoom(p, e);
	setLights(p);
	ctx.SetBackFaceCull(BFC_FRONT);
	GLint was = 0;
	glGetIntegerv(GL_VERTEX_ARRAY_BINDING, &was);
	glBindVertexArray(beads.vao);
	glDrawElementsInstanced(GL_TRIANGLES, 36, GL_UNSIGNED_BYTE, nullptr, beads.count);
	glBindVertexArray(was);
	ctx.SetBackFaceCull(BFC_NONE);
}

// physicsBent, or (TEMP-DEBUG 2097152) a bend held: a tenth of the object's height, leaning and twisting, more the higher
bool bentBy(int k, float3 *moves) {
	if (!(debug_solids & 2097152))
		return physicsBent(k, moves);
	ObjectOf	o	= objectOf(k);
	float		h	= 0.1f * len((o.placed * float4{0, 0, o.hi.z - o.lo.z, 0}));
	for (int i = 0; i < SOFT_POINTS; i++) {
		float	x = float(i % 4) / 3 - 0.5f, y = float(i / 4 % 4) / 3 - 0.5f, z = float(i / 16) / 3;
		moves[i] = float3{(1 - y) * z * z, x * z, 0.5f * x * z} * h;
	}
	return true;
}

// object k's bend for its program (soft.glsl), where it is soft and bent: its cage's points' moves taken into the model's coordinates, over
// its box; true if it is bent
template<typename P> bool setSoft(const P &p, int k) {
	float3	moves[SOFT_POINTS];
	float	on = bentBy(k, moves) ? 1 : 0;
	ctx.SetShaderConstants(p.u_soft, &on);
	if (!on)
		return false;
	ObjectOf	o		= objectOf(k);
	float3x4	model	= get_inverse(get_inverse(frameOf(o.placed)) * o.placed);	// (its physics frame into the model's)
	float		cage[SOFT_POINTS * 3], lo[3] = {o.lo.x, o.lo.y, o.lo.z}, size[3] = {o.hi.x - o.lo.x, o.hi.y - o.lo.y, o.hi.z - o.lo.z};
	for (int i = 0; i < SOFT_POINTS; i++) {
		float3 m = model * moves[i];
		cage[i * 3 + 0] = m.x;
		cage[i * 3 + 1] = m.y;
		cage[i * 3 + 2] = m.z;
	}
	ctx.SetShaderConstants(p.u_cageLo, lo);
	ctx.SetShaderConstants(p.u_cageSize, size);
	ctx.SetShaderConstants(p.u_cage, cage);
	return true;
}

void drawMeshes(const Eye &e) {
	auto	&p	= mesh_program;
	float	lit	= 1;
	ctx.SetShader(p.shader);
	ctx.SetShaderConstants(p.u_viewProj, &e.view_proj);
	setCommon(p.u_origin, p.u_basis, p.u_band, e);
	setRoom(p, e);
	setLights(p);
	for (int index = 0; index < instances.size(); index++) {
		auto	&i		= instances[index];
		auto	&mesh	= meshes[i.mesh];
		float3x4	m			= movedMatrix(i);
		float4x4	model		= float4x4(m);
		float		mirrored	= det(m) < 0 ? 1 : 0, instance = float(index);
		glFrontFace(mirrored ? GL_CW : GL_CCW);
		ctx.SetShaderConstants(p.u_model, &model);
		ctx.SetShaderConstants(p.u_mirrored, &mirrored);
		ctx.SetShaderConstants(p.u_instance, &instance);
		ctx.SetShaderConstants(p.u_lit, &lit);
		setSoft(p, index);
		if (mesh.vb) {
			ctx.SetVertices(mesh.vb);
			for (auto &run : mesh.runs) {
				Texture	*texture	= run.texture >= 0 && run.texture < textures.size() && textures[run.texture] ? &textures[run.texture] : nullptr;
				float	textured	= texture ? 1 : 0;
				ctx.SetShaderConstants(p.u_textured, &textured);
				if (texture)
					ctx.SetShaderConstants(p.u_texture, texture);
				ctx.DrawVertices(PRIM_TRILIST, run.first, run.count);
			}
		}
		if (mesh.beads.count && bead_program.shader) {
			drawBeads(e, mesh.beads, m, model, instance);
			ctx.SetShader(p.shader);
		}
		if (mesh.lines) {
			float unlit = 0, untextured = 0;
			ctx.SetShaderConstants(p.u_lit, &unlit);
			ctx.SetShaderConstants(p.u_textured, &untextured);
			ctx.SetVertices(mesh.lines);
			ctx.DrawVertices(PRIM_LINELIST, 0, mesh.lines.Count());
		}
	}
	glFrontFace(GL_CCW);
}

// The grid a bent solid's face is drawn on (see solid.vert: its grid's points are drawn, bent, as an enclosure cannot bend): two triangles
// a cell, sized each frame for the pixels where the face is nearest the eye, fine enough that a cell's chord is within a pixel or two of
// the surface, reaching a little past what its trim keeps. Returns how many vertices it is drawn with.
const double MOST_CELLS = 1 << 16;
const float	GRID_PIXELS = 1.6f;

int faceGrid(const Face &f, float3 eye, float pixel, float rect[4], int grid[2], float cell[2], int least = 1) {
	float	w = f.rect[2] - f.rect[0], h = f.rect[3] - f.rect[1];
	float3	away3	= max(max(f.lo - eye, eye - f.hi), float3(zero));
	float	away	= max(len(away3), len(extent) * 1e-3f);
	float	tol		= GRID_PIXELS * pixel * away, reach = 3 * pixel * away;
	double	nu		= max(double(least), iso::ceil(w * iso::sqrt((f.curvature[0] + f.curvature[1]) / (8 * tol))));
	double	nv		= max(double(least), iso::ceil(h * iso::sqrt((f.curvature[2] + f.curvature[1]) / (8 * tol))));
	if (nu * nv > MOST_CELLS) {
		double k = iso::sqrt(MOST_CELLS / (nu * nv));
		nu = max(1.0, iso::floor(nu * k));
		nv = max(1.0, iso::floor(nv * k));
	}
	float	c[2]	= {float(w / nu), float(h / nv)}, margin[2];
	for (int i = 0; i < 2; i++) {
		margin[i] = min(f.speed[i] > 0 ? reach / f.speed[i] : c[i], c[i]);
		if (!(margin[i] > 0))
			margin[i] = 1e-6f;
	}
	rect[0] = f.rect[0] - margin[0];
	rect[1] = f.rect[1] - margin[1];
	rect[2] = f.rect[2] + margin[0];
	rect[3] = f.rect[3] + margin[1];
	// (a cone's height stops at its tip, past which is its other nappe)
	if (f.kind == 3) {
		if (f.domain[1] >= 0)
			rect[1] = max(rect[1], 0.f);
		if (f.domain[3] <= 0)
			rect[3] = min(rect[3], 0.f);
	}
	grid[0] = int(nu);
	grid[1] = int(nv);
	cell[0] = (rect[2] - rect[0]) / grid[0];
	cell[1] = (rect[3] - rect[1]) / grid[1];
	return 6 * grid[0] * grid[1];
}

// every face of every solid, each on its own grid, the solids numbered after the meshes' instances
// Faces whose colour is transparent are glass, as the page has them (see drawGlass): the opaque faces alone (GLASS_NONE); the glass's far
// sides then near ones, blended over what is behind them (GLASS_BLEND); its far sides into the exits picture (GLASS_EXITS); its near
// sides, seen through (GLASS_REFRACT). Glass leaves the depth as it was.
enum Glass { GLASS_NONE, GLASS_BLEND, GLASS_EXITS, GLASS_REFRACT };
void drawSolids(const Eye &e, Glass glass = GLASS_NONE) {
	// (decoded: the Quest's driver linearises the copy of what is behind the glass as it makes it, so it reads back linear even with
	// GL_SKIP_DECODE_EXT set: seen on the Quest 3, its mid greys coming out near black until made sRGB again)
	float			glass_f = glass == GLASS_EXITS ? 1 : glass == GLASS_REFRACT ? 2 : 0, decoded = 1;
	if (glass == GLASS_BLEND || glass == GLASS_REFRACT) {
		ctx.SetBlendEnable(true);
		ctx.SetBlendSeparate(BLENDOP_ADD, BLEND_ONE, BLEND_INV_SRC_ALPHA, BLENDOP_ADD, BLEND_ONE, BLEND_INV_SRC_ALPHA);
		ctx.SetDepthWriteEnable(false);
	}
	for (auto &pair : solid_programs) for (auto &p : pair) {
		if (!p.shader)
			continue;
		ctx.SetShader(p.shader);
		ctx.SetShaderConstants(p.u_glass, &glass_f);
		ctx.SetShaderConstants(p.u_behindDecoded, &decoded);
		ctx.SetShaderConstants(p.u_viewProj, &e.view_proj);
		ctx.SetShaderConstants(p.u_pixel, &e.pixel);
		setCommon(p.u_origin, p.u_basis, p.u_band, e);
		setRoom(p, e);
		setLights(p);
		setEnvironment(p.u_environment, p.u_envDistance, p.u_envOn, p.u_envFrame, p.u_envExposure, view);		// (their points are the view's world's)
	}
	ctx.SetVertexType(no_vertices);
	for (int index = 0; index < solids.size(); index++) {
		auto		&solid	= solids[index];
		if (glass && !solid.glass)
			continue;
		if (debug_solids & (solid.glass ? 1024 : 2048))		// TEMP-DEBUG (1024: no glass solids, 2048: no others)
			continue;
		// each where it is placed: the eye taken into its own frame, which its faces' grids are fine enough for
		float3x4	m		= movedMatrix(solid);
		float4x4	model	= float4x4(m);
		float3		eye		= (get_inverse(m)) * position3(e.camera.w);
		float		eye3[3]	= {eye.x, eye.y, eye.z}, instance = float(instances.size() + index);
		// the inverse transpose of its 3x3: the cofactors over the determinant
		float3		nx = cross(m.y, m.z), ny = cross(m.z, m.x), nz = cross(m.x, m.y);
		float		d = dot(m.x, nx), normals[9] = {nx.x / d, nx.y / d, nx.z / d, ny.x / d, ny.y / d, ny.z / d, nz.x / d, nz.y / d, nz.z / d};
		float3		moves[SOFT_POINTS];
		bool		bent	= bentBy(int(instances.size()) + index, moves);
		auto		&programs = solid_programs[bent];
		for (auto &p : programs) {
			if (!p.shader)
				continue;
			ctx.SetShader(p.shader);
			ctx.SetShaderConstants(p.u_model, &model);
			ctx.SetShaderConstants(p.u_normals, normals);
			ctx.SetShaderConstants(p.u_eye, eye3);
			ctx.SetShaderConstants(p.u_instance, &instance);
			if (bent)
				setSoft(p, int(instances.size()) + index);
		}
		// (bent, its faces on grids fine enough to bend smoothly with the cage: its grid's points are drawn, not the surface found
		// through them; a flat face would otherwise be two triangles. Then which way each flat face faces the eye, + towards it, and how
		// far its box's middle is.)
		float		across	= len(solid.hi - solid.lo);
		int					nfaces = bent ? int(solid.faces.size()) : 0;
		dynamic_array<float>	facing(nfaces), away(nfaces);
		for (int fi = 0; fi < nfaces; fi++) {
			auto	&f = solid.faces[fi];
			float3	w = float3{f.frame[9], f.frame[10], f.frame[11]} - eye;
			float3	n = cross(float3{f.frame[0], f.frame[1], f.frame[2]}, float3{f.frame[3], f.frame[4], f.frame[5]});
			float	l = len(w) * len(n);
			facing[fi]	= f.kind == 0 && l > 0 ? -dot(w, n) * (f.flip ? -1 : 1) / l : 0;
			away[fi]	= len((f.lo + f.hi) * 0.5f - eye);
		}
		// (the enclosures' fronts are outwards, which a mirror turns round; with the eye outside the solid's box, the backs of its faces
		// are hidden behind their fronts: solid.frag leaves them out, where an edge's two faces might otherwise both miss a pixel by a hair
		// and show one's back through)
		glFrontFace(det(m) < 0 ? GL_CW : GL_CCW);
		float		backs	= any(eye < solid.lo) || any(eye > solid.hi) ? 2 : 0;
		// all its faces drawn at once, for each side a pass keeps (a glass's far sides before its near ones): bent, on grids (an enclosure
		// cannot bend), the flat faces first, which the depth test can pass over before their pixels are worked out (the nearer first);
		// else from its enclosures
		int			first = glass == GLASS_NONE ? 0 : glass == GLASS_REFRACT ? 2 : 1, last = glass == GLASS_BLEND ? 2 : first;
		for (int sides = first; sides <= last; sides++) {
			float	sides_f = float(sides);
			for (int k = 0; k < 2 && bent; k++) {
				auto	&p = programs[k];
				if (!p.shader)
					continue;
				dynamic_array<int>	order;
				for (int fi = 0; fi < nfaces; fi++) {
					auto	&f = solid.faces[fi];
					if ((f.kind == 0) != (k == 0) || (f.colour[3] < 0.999f) != (glass != GLASS_NONE))
						continue;
					// (a flat face wholly on the side a pass leaves out is not drawn: one side of the eye's)
					if (sides && f.kind == 0 && (sides == 1 ? facing[fi] > 1e-4f : facing[fi] < -1e-4f))
						continue;
					order.push_back(fi);
				}
				if (k == 0)
					sort(order, [&](int a, int b) { return (facing[a] < 0) != (facing[b] < 0) ? facing[b] < 0 : away[a] < away[b]; });
				dynamic_array<float>	drawn;
				int						vertices = 0;
				for (int fi : order) {
					float	rect[4], cell[2];
					int		grid[2];
					auto	&f = solid.faces[fi];
					int		count = faceGrid(f, eye, e.pixel, rect, grid, cell, bent && across > 0 ? max(2, int(iso::ceil(24 * len(f.hi - f.lo) / across))) : 1);
					float	entry[12] = {rect[0], rect[1], rect[2], rect[3], float(grid[0]), float(grid[1]), cell[0], cell[1], float(fi), float(vertices), 0, 0};
					for (float v : entry)
						drawn.push_back(v);
					vertices += count;
				}
				if (!vertices)
					continue;
				int		base = sendDrawn(drawn), count = int(drawn.size()) / (DRAWN_TEXELS * 4);
				ctx.SetShader(p.shader);
				glUniform1i(glGetUniformLocation(p.shader, "u_debug"), debug_solids);		// TEMP-DEBUG
				ctx.SetShaderConstants(p.u_trims, &solid.trims);
				ctx.SetShaderConstants(p.u_faces, &solid.table);
				ctx.SetShaderConstants(p.u_drawn, &drawn_table);
				ctx.SetShaderConstants(p.u_drawnBase, &base);
				ctx.SetShaderConstants(p.u_drawnCount, &count);
				ctx.SetShaderConstants(p.u_sides, &sides_f);
				ctx.SetShaderConstants(p.u_backs, &backs);
				ctx.DrawVertices(PRIM_TRILIST, 0, vertices);
			}
			// (unbent, every face from its enclosure: the flat faces' quads first, culled to the side the pass keeps (both where
			// the eye may see their backs); the curved's, their backs culled, as a ray to any point enters by a front)
			if (bent)
				continue;
			auto	&runs	= solid.runs[glass == GLASS_NONE ? 0 : 1];
			GLint	was = 0;
			glGetIntegerv(GL_VERTEX_ARRAY_BINDING, &was);
			glBindVertexArray(solid.enclosed);
			for (int curved = 0; curved < 2; curved++) {
				auto	&p		= programs[curved];
				int		from	= runs[curved][0], count = runs[curved][1];
				if (!count || !p.shader)
					continue;
				ctx.SetShader(p.shader);
				glUniform1i(glGetUniformLocation(p.shader, "u_debug"), debug_solids);		// TEMP-DEBUG
				ctx.SetShaderConstants(p.u_trims, &solid.trims);
				ctx.SetShaderConstants(p.u_faces, &solid.table);
				ctx.SetShaderConstants(p.u_sides, &sides_f);
				ctx.SetShaderConstants(p.u_backs, &backs);
				ctx.SetBackFaceCull(curved || sides == 2 || (sides == 0 && backs > 1) ? BFC_BACK : sides == 1 ? BFC_FRONT : BFC_NONE);
				glDrawArrays(GL_TRIANGLES, from, count);
				if (sides != 1 && (debug_solids & 524288)) {		// TEMP-DEBUG (524288: the enclosures shown, over everything)
					glUniform1i(glGetUniformLocation(p.shader, "u_debug"), debug_solids | 1048576);
					ctx.SetBlendEnable(true);
					ctx.SetBlendSeparate(BLENDOP_ADD, BLEND_ONE, BLEND_INV_SRC_ALPHA, BLENDOP_ADD, BLEND_ONE, BLEND_INV_SRC_ALPHA);
					ctx.SetDepthTestEnable(false);
					ctx.SetDepthWriteEnable(false);
					glDrawArrays(GL_TRIANGLES, from, count);
					glUniform1i(glGetUniformLocation(p.shader, "u_debug"), debug_solids);
					ctx.SetDepthTestEnable(true);
					ctx.SetDepthWriteEnable(glass == GLASS_NONE || glass == GLASS_EXITS);
					ctx.SetBlendEnable(glass == GLASS_BLEND || glass == GLASS_REFRACT);
				}
			}
			glBindVertexArray(was);
			ctx.SetBackFaceCull(BFC_NONE);
		}
	}
	glFrontFace(GL_CCW);
	if (glass == GLASS_BLEND || glass == GLASS_REFRACT) {
		ctx.SetDepthWriteEnable(true);
		ctx.SetBlendEnable(false);
	}
}

// The glass, drawn last, as the page's drawGlass draws it: seen through, bent at both its sides (solid.frag's glassThrough). Its far sides
// are drawn into the exits picture before the eye's own pass (as the field's picture is: a tiled GPU pays for each change of target in
// the middle of a pass, by writing the eye's picture out and reading it back), RGBA32F: outward normal and distance from the eye, nearest
// kept. After everything opaque, what is drawn so far is copied (u_behind: the swapchain's own sRGB format, which the
// copy makes linear on the Quest, made the shaders' own colours again by u_behindDecoded) and the near sides drawn. Both only within the glass's box on the screen (the copy with a margin, for the rays
// that bend out of it), as the whole of an eye's picture costs far more than the glass needs. The units are past those the engine hands
// out (and the scan's, the steadied scan's and the field picture's).
GLuint pictureTexture(GLenum format, int width, int height);
const int		BEHIND_UNIT = 14, EXITS_UNIT = 15;
GLuint			glass_behind, glass_exits, glass_depth;
const int		EXITS_MOST = 480;		// pixels a side of the exits picture, at most (chosen by eye, against 640 and the eye's own size)
int				glass_size[2];			// (the eye's)
float			exits_at[4];			// where the eye's view is in the exits picture (solid.frag's u_exitsAt)
bool			glass_refracts = true;

bool anyGlass() {
	for (auto &s : solids)
		if (s.glass)
			return true;
	return false;
}

// the glass's box on the screen, in pixels, widened by `margin` of its size (false: none of it in view)
bool glassBox(const Eye &e, int width, int height, float margin, int r[4]) {
	float	x0 = 1, y0 = 1, x1 = -1, y1 = -1;
	for (auto &s : solids) {
		if (!s.glass)
			continue;
		float4x4	to_clip = e.view_proj * float4x4(movedMatrix(s));
		for (int i = 0; i < 8; i++) {
			float3	c	= float3{i & 1 ? s.hi.x : s.lo.x, i & 2 ? s.hi.y : s.lo.y, i & 4 ? s.hi.z : s.lo.z};
			float4	p	= to_clip.x * c.x + to_clip.y * c.y + to_clip.z * c.z + to_clip.w;
			if (p.w <= 0) {
				x0 = y0 = -1;
				x1 = y1 = 1;
				break;
			}
			float	x	= p.x / p.w, y = p.y / p.w;
			x0 = x < x0 ? x : x0;
			x1 = x > x1 ? x : x1;
			y0 = y < y0 ? y : y0;
			y1 = y > y1 ? y : y1;
		}
	}
	float	mx = (x1 - x0) * margin, my = (y1 - y0) * margin;
	x0 = max(x0 - mx, -1.f);
	y0 = max(y0 - my, -1.f);
	x1 = min(x1 + mx, 1.f);
	y1 = min(y1 + my, 1.f);
	if (!(x1 > x0 && y1 > y0))
		return false;
	r[0] = max(int((x0 * 0.5f + 0.5f) * width) - 2, 0);
	r[1] = max(int((y0 * 0.5f + 0.5f) * height) - 2, 0);
	r[2] = min(int((x1 * 0.5f + 0.5f) * width) + 2, width) - r[0];
	r[3] = min(int((y1 * 0.5f + 0.5f) * height) + 2, height) - r[1];
	return r[2] > 0 && r[3] > 0;
}

// before the eye's pass: the far sides into the exits picture (false: no glass in view, or none can be drawn bent)
bool glassExits(const Eye &e, int width, int height) {
	// (The exits picture holds the glass's box alone, and is of a size however large that is, so it costs no more the closer the glass:
	// with as many pixels as the eye has there while they fit, when the glass is small and what is seen through it fine; else as many as fit)
	int		w		= min(width, EXITS_MOST), h = min(height, EXITS_MOST);
	int		r[4];
	if (!glass_refracts || !glassBox(e, width, height, 0, r))
		return false;
	if (glass_size[0] != width || glass_size[1] != height) {
		GLint	active = 0;
		glGetIntegerv(GL_ACTIVE_TEXTURE, &active);
		if (glass_behind) {
			GLuint t[3] = {glass_behind, glass_exits, glass_depth};
			glDeleteTextures(3, t);
		}
		glActiveTexture(GL_TEXTURE0 + BEHIND_UNIT);
		glass_behind	= pictureTexture(GL_SRGB8_ALPHA8, width, height);
		glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
		glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
		glTexParameteri(GL_TEXTURE_2D, 0x8A48, 0x8A4A);		// GL_TEXTURE_SRGB_DECODE_EXT: GL_SKIP_DECODE_EXT
		glActiveTexture(GL_TEXTURE0 + EXITS_UNIT);
		glass_exits		= pictureTexture(GL_RGBA32F, w, h);
		glass_depth		= pictureTexture(GL_DEPTH_COMPONENT24, w, h);
		glBindTexture(GL_TEXTURE_2D, 0);
		glActiveTexture(active);
		glass_size[0]	= width;
		glass_size[1]	= height;
		if (glGetError() != GL_NO_ERROR) {
			LOGI("glass is drawn unbent: its pictures cannot be made");
			glass_refracts = false;
			return false;
		}
		LOGI("glass: seen through, bent (pictures %dx%d, exits %dx%d)", width, height, w, h);
	}
	// (not read while drawn into)
	GLint	active = 0;
	glGetIntegerv(GL_ACTIVE_TEXTURE, &active);
	glActiveTexture(GL_TEXTURE0 + EXITS_UNIT);
	glBindTexture(GL_TEXTURE_2D, 0);
	glActiveTexture(active);
	ctx.SetRenderTarget(Surface(glass_exits, 0, 0, w, h));
	ctx.SetZBuffer(Surface(glass_depth, 0, 0, w, h));
	// (cleared whole: cleared only in the box, what the picture held before would be read back into the tiles first)
	ctx.Clear(colour(zero), true);
	glEnable(GL_SCISSOR_TEST);
	// the whole view's place in it, whole pixels, so that at the eye's own size its pixels are the eye's
	float	sx	= min(float(w) / r[2], 1.f), sy = min(float(h) / r[3], 1.f);
	int		x	= -int(r[0] * sx), y = -int(r[1] * sy), across = int(iso::ceil(width * sx)), up = int(iso::ceil(height * sy));
	glViewport(x, y, across, up);
	glScissor(0, 0, min(int(iso::ceil(r[2] * sx)) + 1, w), min(int(iso::ceil(r[3] * sy)) + 1, h));
	exits_at[0]	= float(across) / w - 1;
	exits_at[1]	= float(up) / h - 1;
	exits_at[2]	= float(x) / w;
	exits_at[3]	= float(y) / h;
	ctx.SetDepthTestEnable(true);
	ctx.SetDepthWriteEnable(true);
	ctx.SetDepthTest(DT_USUAL);
	ctx.SetBackFaceCull(BFC_NONE);
	ctx.SetBlendEnable(false);
	Eye		coarser	= e;
	coarser.pixel /= min(sx, sy);
	drawSolids(coarser, GLASS_EXITS);
	glDisable(GL_SCISSOR_TEST);
	gpuDropDepth();
	return true;
}

// after everything opaque in the eye's pass: what is drawn copied, and the near sides drawn seen through
void glassSeen(const Eye &e, int width, int height) {
	int		r[4];
	if (!glassBox(e, width, height, 0.25f, r))
		return;
	GLint	active = 0;
	glGetIntegerv(GL_ACTIVE_TEXTURE, &active);
	glActiveTexture(GL_TEXTURE0 + BEHIND_UNIT);
	glBindTexture(GL_TEXTURE_2D, glass_behind);
	glCopyTexSubImage2D(GL_TEXTURE_2D, 0, r[0], r[1], r[0], r[1], r[2], r[3]);
	// (what was copied, by its outer pixels' middles, as it is read smoothed)
	float	behind_in[4]	= {(r[0] + 0.5f) / width, (r[1] + 0.5f) / height, (width - r[0] - r[2] + 0.5f) / width, (height - r[1] - r[3] + 0.5f) / height};
	glActiveTexture(GL_TEXTURE0 + EXITS_UNIT);
	glBindTexture(GL_TEXTURE_2D, glass_exits);
	glActiveTexture(active);
	for (auto &pair : solid_programs) for (auto &p : pair) {
		if (!p.shader)
			continue;
		ctx.SetShader(p.shader);
		glUniform1i(glGetUniformLocation(p.shader, "u_behind"), BEHIND_UNIT);
		glUniform1i(glGetUniformLocation(p.shader, "u_exits"), EXITS_UNIT);
		glUniform4fv(glGetUniformLocation(p.shader, "u_exitsAt"), 1, exits_at);
		glUniform4fv(glGetUniformLocation(p.shader, "u_behindIn"), 1, behind_in);
	}
	drawSolids(e, GLASS_REFRACT);
}

// how much of sdf.frag's full marching a ray does (its effort(): through glass two passes, not eight, and short marches), since a frame
// waits for its slowest pixels, which no scale makes fewer
const float		FIELD_EFFORT	= 0.25f;	// (the least: more when the frame has time for it, see fieldTrace)
float			field_effort	= FIELD_EFFORT;

// the field, sphere traced over the whole of the target set (its picture: see fieldTrace; sdf.frag writes the depth where each ray meets
// it, and nothing where it meets nothing)
void traceField(const Eye &e) {
	auto		&p			= field_program;
	float3x4	m			= movedMatrix(field), inverse = get_inverse(m);
	float4x4	to_clip		= e.view_proj * float4x4(m);
	float4x4	unproject	= get_inverse(to_clip);
	float4x4	model		= float4x4(m);
	// the eye in the field's frame, where it is marched: its axes (for the light) and the clip plane (none) there too
	float3		origin		= inverse * position3(e.camera.w);
	float3		ax = normalise((inverse * e.camera.x)), ay = normalise((inverse * e.camera.y)), az = normalise((inverse * e.camera.z));
	float3		ahead		= -normalise(e.camera.z);
	float		origin3[3]	= {origin.x, origin.y, origin.z};
	float		basis[9]	= {ax.x, ax.y, ax.z, ay.x, ay.y, ay.z, az.x, az.y, az.z};
	float		cut[4]		= {dot(m.x, ahead), dot(m.y, ahead), dot(m.z, ahead), dot(ahead, m.w - e.camera.w)};
	float		centre3[3]	= {field.center.x, field.center.y, field.center.z}, half3[3] = {field.half.x, field.half.y, field.half.z};
	float		instance	= float(instances.size() + solids.size());
	ctx.SetShader(p.shader);
	// (its rays are in its own frame; where they see the room, it stands for the floor too)
	setRoom(p, e);
	setEnvironment(p.u_environment, p.u_envDistance, p.u_envOn, p.u_envFrame, p.u_envExposure, view * m);
	float		floor		= (over_room && environmentCube()) || !floor_on ? 0 : 1;
	ctx.SetShaderConstants(p.u_viewProj, &to_clip);
	ctx.SetShaderConstants(p.u_unproject, &unproject);
	ctx.SetShaderConstants(p.u_model, &model);
	ctx.SetShaderConstants(p.u_origin, origin3);
	ctx.SetShaderConstants(p.u_basis, basis);
	ctx.SetShaderConstants(p.u_band, &e.band);
	ctx.SetShaderConstants(p.u_center, centre3);
	ctx.SetShaderConstants(p.u_half, half3);
	ctx.SetShaderConstants(p.u_cut, cut);
	ctx.SetShaderConstants(p.u_floorOn, &floor);
	ctx.SetShaderConstants(p.u_pixel, &e.pixel);
	setLights(p);
	ctx.SetShaderConstants(p.u_labelPixel, &e.pixel);
	ctx.SetShaderConstants(p.u_instance, &instance);
	if (field.batch)
		ctx.SetShaderConstants(p.u_batch, &field.batch);
	ctx.SetShaderConstants(p.u_effort, &field_effort);
	ctx.SetVertices(view_rect);
	ctx.DrawVertices(PRIM_TRILIST, 0, 6);
}

// The field is traced into a picture of its own, before the eye's pass begins (so that pass is not broken into two on a tiled GPU), and
// at less than the eye's resolution when tracing all of it would cost more of the frame than the rest of the frame leaves (fieldBudget):
// a field's every pixel is a
// march, and through glass (a material with less than full opacity) several, so a model the page draws at speed (in bands, at half its
// resolution while it is turned) can take a headset's GPU far past a frame at the eye's own size (dodecahedron.scad's glass lid: about
// half a second). The GPU's timer says what the tracing costs, which is taken as so much for each pixel of the picture the field's box
// covers (field_cost); each eye's scale is then what keeps that within the budget at the share of the view the box covers now, so the
// model coming into view is not first traced at the size that suited it out of view; and once it is traced at the eye's own size with
// time to spare, its rays march further and through more glass (field_effort). The picture is then drawn into the eye where the
// model is, at the depths its rays met it (the nearest of the four texels around each pixel that met it), so the meshes and solids hide
// it and it them as before, its colour weighed between those texels (premultiplied: the edge is soft, as much as a texel).
const float		FRAME_MS		= 1000 / 72.f;	// the headset's frame (the app asks for no other rate)
const float		FRAME_SHARE		= 0.85f;	// how much of it the app's GPU work may take (the compositor has its own part)
const float		FIRST_BUDGET	= 20.0f;		// milliseconds a frame (both eyes) the tracing may take until the rest of the frame is timed
const float		LEAST_BUDGET	= 10.0f;		// and however much the rest takes (the frame is then missed anyway)
const float		LEAST_SCALE		= 0.125f;	// the least of the eye's width and height the field is traced at
const float		FIRST_SCALE		= 1.00f;	// and what it is traced at until the timer has said what it costs
float			field_cost;					// milliseconds for the whole of one eye's view covered at its own size (0: not yet timed)
int				eyes_drawn		= 2;	// how many views a frame draws: a headset's two eyes, or a window's one
float			field_scale		= FIRST_SCALE;	// what it is traced at, changed only once some way off, so the picture is not forever resized
GLuint			field_colour, field_depth;	// the picture: premultiplied colour, and the depths
point			field_size;					// (the eye's size; the part of the picture traced is field_traced)
point			field_traced;

// the GPU's timer (gpu.h; without it the field is traced at FIRST_SCALE): a query for each eye of the last few frames,
// read once its frame is done, with what each eye traced (the scale squared times the share of the view covered)
bool			timer_tried, has_timer;
const int		TIMED_FRAMES	= 4;
GLuint			timers[TIMED_FRAMES][2];
float			timed_area[TIMED_FRAMES][2];
int				eyes_timed[TIMED_FRAMES];		// which eyes of that frame were timed (bits)
int				timed_frame;
double			timing_logged;
float			last_ms, last_area;			// the last timing taken, and what it traced (the scale squared times the share of the view, both eyes)
int				untimed[3];					// timings left out since the last logged: not yet done, the clock changed, too little traced
bool			gpu_disjoint;				// the GPU's clock changed since the frame before (read once a frame: reading it clears it)

// the rest of the frame's GPU work, timed in pieces around the field's own timer (queries cannot overlap): what each eye draws once the
// field is traced, and over the room the scan's steadying and the camera's frames; what it takes a frame (rest_ms) rises at once and
// falls slowly, so that the field gives way as soon as more is drawn
const int		REST_PIECES		= 8;
GLuint			rest_timers[TIMED_FRAMES][REST_PIECES];
int				rest_used[TIMED_FRAMES];	// how many of that frame's were begun
int				rest_frame;
bool			rest_open;
float			rest_sum; int rest_count;		// TEMP-DEBUG: the rest's mean between logs
float			rest_ms;					// (0: not yet timed)
double			effort_changed;				// when field_effort last changed (it waits for the timings to catch up)

// (each frame, as its first eye is drawn) what the frame TIMED_FRAMES before took, for each pixel traced where the field's box is
void timerReady() {
	if (!timer_tried) {
		timer_tried = true;
		if ((has_timer = gpuTimer())) {
			glGenQueries(TIMED_FRAMES * 2, timers[0]);
			glGenQueries(TIMED_FRAMES * REST_PIECES, rest_timers[0]);
		}
		LOGI("the GPU's timer: %s", has_timer ? "yes" : "no (the field is traced at the eye's own size)");
	}
}

// TEMP-DEBUG: adb shell setprop debug.xrviewer.solids N: 2 no cover, 4 no culling by the cover in solid.vert, 8 none in solid.frag, 16 glass blended
// unbent (no exits picture, no copy), 32 no solids, 1024 no glass solids, 2048 no others, 4096 every pixel discarded, 8192 no shading, 16384
// discarded after the hit, 524288 the enclosures shown over everything, 2097152 a bend held (bentBy)
void solidsDebug() {
	char	v[HOST_SETTING] = "";
	hostSetting("solids", v);
	int		d = atoi(v);
	if (d != debug_solids) {
		debug_solids = d;
		LOGI("TEMP-DEBUG solids debug %d", d);
		for (auto &s : solids) {
			s.table.DeInit();
			s.table = faceTable(s);
		}
	}
}
void restBegin() {
	if (has_timer && rest_used[rest_frame] < REST_PIECES) {
		glBeginQuery(GPU_TIME, rest_timers[rest_frame][rest_used[rest_frame]++]);
		rest_open = true;
	}
}
void restEnd() {
	if (rest_open) {
		glEndQuery(GPU_TIME);
		rest_open = false;
	}
}

// (each frame, before any of its GPU work) what the rest took TIMED_FRAMES frames before
void restTimings() {
	timerReady();
	if (!has_timer)
		return;
	gpu_disjoint	= gpuClockChanged();
	rest_frame		= (rest_frame + 1) % TIMED_FRAMES;
	int			&used	= rest_used[rest_frame];
	GLuint64	total	= 0;
	bool		ready	= used > 0 && !gpu_disjoint;
	for (int i = 0; i < used && ready; i++) {
		GLuint available = 0;
		glGetQueryObjectuiv(rest_timers[rest_frame][i], GL_QUERY_RESULT_AVAILABLE, &available);
		if ((ready = available != 0))
			total += gpuTime(rest_timers[rest_frame][i]);
	}
	used = 0;
	if (ready) {
		float ms = float(total) * 1e-6f;
		rest_sum += ms, rest_count++;		// TEMP-DEBUG
		rest_ms = rest_ms == 0 || ms > rest_ms ? ms : rest_ms + (ms - rest_ms) * 0.1f;
	}
	logTimings();
}

// what the tracing may take a frame, both eyes: what the rest leaves of the app's share
float fieldBudget() {
	return rest_ms > 0 ? max(FRAME_MS * FRAME_SHARE - rest_ms, LEAST_BUDGET) : FIRST_BUDGET;
}

void fieldTimings() {
	timerReady();
	if (!has_timer)
		return;
	timed_frame = (timed_frame + 1) % TIMED_FRAMES;
	int		&eyes	= eyes_timed[timed_frame];
	if (!eyes)
		return;
	GLuint64	total	= 0;
	float		area	= 0;
	for (int i = 0; i < 2; i++) {
		if (!(eyes & (1 << i)))
			continue;
		GLuint available = 0;
		glGetQueryObjectuiv(timers[timed_frame][i], GL_QUERY_RESULT_AVAILABLE, &available);
		if (!available) {
			eyes = 0;
			untimed[0]++;
			return;
		}
		total	+= gpuTime(timers[timed_frame][i]);
		area	+= timed_area[timed_frame][i];
	}
	eyes = 0;
	if (gpu_disjoint || area < 0.002f) {	// (the GPU's clock changed meanwhile, or too little of the field traced to say what a pixel costs)
		untimed[gpu_disjoint ? 1 : 2]++;
		return;
	}

	// (a first draw can take the driver's own compiling of the shader as well: one frame moves the cost only so far up)
	float	ms		= float(total) * 1e-6f;
	float	cost	= ms / area;
	field_cost = field_cost == 0 ? cost : field_cost + (min(cost, field_cost * 3) - field_cost) * 0.3f;
	last_ms		= ms;
	last_area	= area;
}

// (every few seconds) what the timings have said
void logTimings() {
	double now = seconds();
	if (now - timing_logged < 5)
		return;
	timing_logged = now;
	LOGI("the field: traced at %d%% of the eye's size, effort %.2f, in a budget of %.1f ms (the rest of the frame %.1f ms); last timed %.1f ms"
		" a frame for %.4f of a view at its own size (%.0f ms for the whole of every view); timings left out: %d not done, %d the clock changed,"
		" %d too little traced", int(field_scale * 100 + 0.5f), field_effort, fieldBudget(), rest_ms, last_ms, last_area, field_cost * eyes_drawn,
		untimed[0], untimed[1], untimed[2]);
	untimed[0] = untimed[1] = untimed[2] = 0;
	LOGI("TEMP-DEBUG solids %d: the rest of the frame %.2f ms mean over %d frames", debug_solids, rest_count ? rest_sum / rest_count : 0.f, rest_count);
	rest_sum = 0, rest_count = 0;
}

// how much of the eye's view the field's box covers (the box's corners projected, the rectangle around them; all of it when any is
// behind the eye)
float fieldCoverage(const float4x4 &to_clip) {
	float	x0 = 1, y0 = 1, x1 = -1, y1 = -1;
	for (int i = 0; i < 8; i++) {
		float3	c	= field.center + field.half * float3{i & 1 ? 1.f : -1.f, i & 2 ? 1.f : -1.f, i & 4 ? 1.f : -1.f};
		float4	p	= to_clip.x * c.x + to_clip.y * c.y + to_clip.z * c.z + to_clip.w;
		if (p.w <= 0)
			return 1;
		float	x	= p.x / p.w, y = p.y / p.w;
		x0 = x < x0 ? x : x0;
		x1 = x > x1 ? x : x1;
		y0 = y < y0 ? y : y0;
		y1 = y > y1 ? y : y1;
	}
	x0 = x0 < -1 ? -1 : x0;
	y0 = y0 < -1 ? -1 : y0;
	x1 = x1 > 1 ? 1 : x1;
	y1 = y1 > 1 ? 1 : y1;
	return x1 > x0 && y1 > y0 ? (x1 - x0) * (y1 - y0) / 4 : 0;
}

// a texture for the picture, not named as the eye's depth renderbuffer is (the engine tells its targets apart by name alone)
GLuint pictureTexture(GLenum format, int width, int height) {
	GLuint t, spare = 0;
	glGenTextures(1, &t);
	if (t == GLuint(depth.Name())) {
		spare = t;
		glGenTextures(1, &t);
		glDeleteTextures(1, &spare);
	}
	glBindTexture(GL_TEXTURE_2D, t);
	glTexStorage2D(GL_TEXTURE_2D, 1, format, width, height);
	glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
	glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
	glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
	glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
	return t;
}

const int		PICTURE_UNIT	= 12;		// the picture's colour (its depths on the next): past the units the scan and hands use

void fieldTrace(const Eye &eye, int which, int width, int height) {
	if (which == 0)
		fieldTimings();
	if (any(field_size != point{width, height}) || field_depth == GLuint(depth.Name())) {
		GLint active = 0;
		glGetIntegerv(GL_ACTIVE_TEXTURE, &active);
		glActiveTexture(GL_TEXTURE0 + PICTURE_UNIT);
		if (field_colour) {
			GLuint t[2] = {field_colour, field_depth};
			glDeleteTextures(2, t);
		}
		field_colour	= pictureTexture(GL_RGBA8, width, height);
		field_depth		= pictureTexture(GL_DEPTH_COMPONENT24, width, height);
		field_size		= {width, height};
		glActiveTexture(active);
	}
	// the scale that keeps the tracing within the budget, at the share of the view the box covers now (every eye taken to cover as much);
	// at the eye's own size, the effort is raised while the budget would take half as much again, and lowered before the scale is
	float	covered	= fieldCoverage(eye.view_proj * float4x4(movedMatrix(field)));
	if (field_cost > 0 && which == 0) {
		float	room	= covered > 0 ? fieldBudget() / (field_cost * eyes_drawn * covered) : 4;	// (the budget over the cost at the eye's size)
		float	wanted	= clamp(iso::sqrt(room), LEAST_SCALE, 1.0f);
		bool	settled	= seconds() - effort_changed > 0.5;
		if (field_scale == 1 && (room > 1.5f && covered > 0 && field_effort < 1 && settled || room < 1 && field_effort > FIELD_EFFORT)) {
			field_effort	= clamp(field_effort * (room > 1 ? 1.25f : 0.8f), FIELD_EFFORT, 1.0f);
			effort_changed	= seconds();
		} else if (field_effort == FIELD_EFFORT || room >= 1) {
			if (wanted < field_scale || wanted > field_scale * 1.1f)
				field_scale = wanted > 0.95f ? 1 : wanted;
		}
	}
	int		w	= max(int(width * field_scale + 0.5f), 1), h = max(int(height * field_scale + 0.5f), 1);
	field_traced	= {w, h};

	// the eye as the picture's pixels see it
	Eye		e	= eye;
	e.pixel		= eye.pixel * height / h;
	if (e.room_view[2]) {
		e.room_view[2] = float(w);
		e.room_view[3] = float(h);
	}

	ctx.SetRenderTarget(Surface(field_colour, 0, 0, width, height));
	ctx.SetZBuffer(Surface(field_depth, 0, 0, width, height));
	ctx.SetWindow(rect(point(zero), point{w, h}));
	ctx.Clear(colour(zero), true);
	ctx.SetDepthTestEnable(true);
	ctx.SetDepthWriteEnable(true);
	ctx.SetDepthTest(DT_USUAL);
	ctx.SetBackFaceCull(BFC_NONE);
	ctx.SetBlendEnable(false);
	bool timing = has_timer && !(eyes_timed[timed_frame] & (1 << which));
	if (timing)
		glBeginQuery(GPU_TIME, timers[timed_frame][which]);
	traceField(e);
	if (timing) {
		glEndQuery(GPU_TIME);
		eyes_timed[timed_frame] |= 1 << which;
		timed_area[timed_frame][which] = field_scale * field_scale * covered;
	}
}

// the picture into the eye
const char *const COMPOSE_VERT = R"(#version 300 es
out vec2 v_uv;
void main() {
	vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
	v_uv = p * 0.5 + 0.5;
	gl_Position = vec4(p, 0.0, 1.0);
}
)";
const char *const COMPOSE_FRAG = R"(#version 300 es
precision highp float;
uniform sampler2D			u_colour;
uniform highp sampler2D		u_depth;
uniform vec2				u_size;		// the part traced, in texels
in vec2 v_uv;
out vec4 fragColor;
void main() {
	vec2	t		= v_uv * u_size - 0.5;
	ivec2	first	= ivec2(floor(t)), last = ivec2(u_size) - 1;
	vec2	f		= t - vec2(first);
	vec4	c		= vec4(0.0);
	float	d		= 1.0;
	for (int j = 0; j < 2; j++) {
		for (int i = 0; i < 2; i++) {
			ivec2	at	= clamp(first + ivec2(i, j), ivec2(0), last);
			float	w	= (i == 0 ? 1.0 - f.x : f.x) * (j == 0 ? 1.0 - f.y : f.y);
			float	z	= texelFetch(u_depth, at, 0).r;
			c += w * texelFetch(u_colour, at, 0);
			if (z < 1.0)
				d = min(d, z);
		}
	}
	if (d >= 1.0 || c.a <= 0.0)
		discard;
	gl_FragDepth = d;
	fragColor = c;
}
)";

GLuint			compose_program, compose_vao;
GLint			cu_size;
bool			compose_tried;

bool makeCompose() {
	compose_tried = true;
	GLuint vs = compile_shader(COMPOSE_VERT, GL_VERTEX_SHADER), fs = compile_shader(COMPOSE_FRAG, GL_FRAGMENT_SHADER);
	GLuint program = glCreateProgram();
	glAttachShader(program, vs);
	glAttachShader(program, fs);
	glLinkProgram(program);
	glDeleteShader(vs);
	glDeleteShader(fs);
	GLint ok = 0;
	glGetProgramiv(program, GL_LINK_STATUS, &ok);
	if (!ok) {
		LOGI("the field's compose shader did not link");
		return false;
	}
	GLint was = 0;
	glGetIntegerv(GL_CURRENT_PROGRAM, &was);
	glUseProgram(program);
	glUniform1i(glGetUniformLocation(program, "u_colour"), PICTURE_UNIT);
	glUniform1i(glGetUniformLocation(program, "u_depth"), PICTURE_UNIT + 1);
	glUseProgram(was);
	cu_size			= glGetUniformLocation(program, "u_size");
	compose_program	= program;
	glGenVertexArrays(1, &compose_vao);
	return true;
}

void drawField() {
	if (!compose_tried)
		makeCompose();
	if (!compose_program)
		return;
	// what the engine keeps track of, to be put back
	GLint		prog, array, active, src_rgb, dst_rgb, src_a, dst_a, func;
	GLboolean	mask;
	glGetIntegerv(GL_CURRENT_PROGRAM, &prog);
	glGetIntegerv(GL_VERTEX_ARRAY_BINDING, &array);
	glGetIntegerv(GL_ACTIVE_TEXTURE, &active);
	glGetIntegerv(GL_BLEND_SRC_RGB, &src_rgb);
	glGetIntegerv(GL_BLEND_DST_RGB, &dst_rgb);
	glGetIntegerv(GL_BLEND_SRC_ALPHA, &src_a);
	glGetIntegerv(GL_BLEND_DST_ALPHA, &dst_a);
	glGetIntegerv(GL_DEPTH_FUNC, &func);
	glGetBooleanv(GL_DEPTH_WRITEMASK, &mask);
	GLboolean	blend = glIsEnabled(GL_BLEND), tested = glIsEnabled(GL_DEPTH_TEST);

	glUseProgram(compose_program);
	glUniform2f(cu_size, float(field_traced.x), float(field_traced.y));
	glActiveTexture(GL_TEXTURE0 + PICTURE_UNIT);
	glBindTexture(GL_TEXTURE_2D, field_colour);
	glActiveTexture(GL_TEXTURE0 + PICTURE_UNIT + 1);
	glBindTexture(GL_TEXTURE_2D, field_depth);
	glEnable(GL_BLEND);
	glBlendFuncSeparate(GL_ONE, GL_ONE_MINUS_SRC_ALPHA, GL_ONE, GL_ONE_MINUS_SRC_ALPHA);
	glEnable(GL_DEPTH_TEST);
	glDepthFunc(GL_LEQUAL);
	glDepthMask(GL_TRUE);
	glBindVertexArray(compose_vao);
	glDrawArrays(GL_TRIANGLES, 0, 3);

	glBindVertexArray(array);
	glActiveTexture(active);
	glUseProgram(prog);
	glBlendFuncSeparate(src_rgb, dst_rgb, src_a, dst_a);
	glDepthFunc(func);
	glDepthMask(mask);
	if (!blend)
		glDisable(GL_BLEND);
	if (!tested)
		glDisable(GL_DEPTH_TEST);
}

// the floor (z = 0) under the model, with lines and their numbers, over the whole view: each pixel's ray meeting the plane, at the
// depth where it does
void drawFloor(const Eye &e) {
	auto		&p			= floor_program;
	// (the shader's floor is at z = 0: it is given the world with the ground there)
	float4x4	view_proj	= e.view_proj * float4x4(float3x4(translate(float3{0, 0, ground})));
	float4x4	unproject	= get_inverse(view_proj);
	float		half3[3]	= {extent.x, extent.y, extent.z};
	float		origin[3]	= {e.origin[0], e.origin[1], e.origin[2] - ground};
	ctx.SetShader(p.shader);
	ctx.SetShaderConstants(p.u_viewProj, &view_proj);
	ctx.SetShaderConstants(p.u_unproject, &unproject);
	ctx.SetShaderConstants(p.u_origin, origin);
	ctx.SetShaderConstants(p.u_basis, e.basis);
	ctx.SetShaderConstants(p.u_band, &e.band);
	ctx.SetShaderConstants(p.u_half, half3);
	ctx.SetShaderConstants(p.u_pixel, &e.pixel);
	setLights(p);
	ctx.SetShaderConstants(p.u_labelPixel, &e.pixel);
	ctx.SetShaderConstants(p.u_glyphCell, glyph_cell);
	ctx.SetShaderConstants(p.u_glyphInfo, glyph_info);
	if (glyphs)
		ctx.SetShaderConstants(p.u_glyphs, &glyphs);
	ctx.SetVertices(view_rect);
	// (translucent, as the page draws it: its colour is premultiplied, and what is under it shows through, the hands too; drawn last,
	// its depth is not kept)
	ctx.SetBlendEnable(true);
	ctx.SetBlendSeparate(BLENDOP_ADD, BLEND_ONE, BLEND_INV_SRC_ALPHA, BLENDOP_ADD, BLEND_ONE, BLEND_INV_SRC_ALPHA);
	ctx.SetDepthWriteEnable(false);
	ctx.DrawVertices(PRIM_TRILIST, 0, 6);
	ctx.SetDepthWriteEnable(true);
	ctx.SetBlendEnable(false);
}

// a fixed eye for timing (with the setting "fixed" set): the left (0) or right one, looking at the objects from in front, above and to
// one side, whatever the head does; false when not set
static bool fixedEye(int which, float eye[16]) {
	char		v[HOST_SETTING] = "";
	hostSetting("fixed", v);
	static bool	was;
	int			set = atoi(v);
	bool		fixed = set != 0;
	if (fixed && !was && which == 0)		// (each time it starts: everything back where it started)
		reset();
	was = fixed;
	if (!fixed)
		return false;
	// (from in front (-y), a little to the right and above the objects where they are, at twice their sphere's radius (or, set to more than 1, as many tenths of it): then into the
	// headset's space, its axes made unit)
	float3	middle, half;
	objectsBox(middle, half);
	float3	from	= middle + normalise(float3{0.4f, -0.8f, 0.6f}) * len(half) * (set > 1 ? set * 0.1f : 2.2f);
	float3	at		= view * position3(middle), from_h = view * position3(from);
	float3	up		= normalise(view.z);
	float3	back	= normalise(from_h - at);
	float3	right	= normalise(cross(up, back));
	up				= cross(back, right);
	store(eye, float3x4(right, up, back, from_h + right * (which ? 0.032f : -0.032f)));
	return true;
}

static void drawView(int which, const View &to) {
	int			width = to.width, height = to.height;
	const float	*projection = to.projection;
	if (any(depth_size != point{width, height})) {
		depth		= Surface(TEXF_D24S8, width, height);
		depth_size	= {width, height};
	}

	graphics.BeginScene(ctx);

	// (in VR the hands are not seen through the passthrough, so they are drawn: after the model, before the floor, which tints them
	// where they go below it)
	float3x4 pose = affine(to.eye);
	float4x4 to_clip = matrix(projection) * float4x4(get_inverse(pose));
	auto hands = [&]() {
		if (over_room)
			return;
		const float (*joints[2])[16] = {seen_hands.jointed[0] ? seen_hands.joints[0] : nullptr, seen_hands.jointed[1] ? seen_hands.joints[1] : nullptr};
		handsDraw(to_clip, pose.w, joints, seen_hands.scale);
	};

	// the eye in the view's world, and its view and projection through where the model is in the room
	Eye			e;
	float3x4	shown = view;
	if (placed) {
		e.camera	= get_inverse(shown) * pose;
		e.view_proj	= matrix(projection) * float4x4(get_inverse(pose) * shown);
		e.pixel		= 2 / (projection[5] * height);
		e.band		= len(extent) * 0.01f;
		float3x4	&c	= e.camera;
		float		basis[9] = {c.x.x, c.x.y, c.x.z, c.y.x, c.y.y, c.y.z, c.z.x, c.z.y, c.z.z};
		memcpy(e.basis, basis, sizeof(basis));
		e.origin[0] = c.w.x;
		e.origin[1] = c.w.y;
		e.origin[2] = c.w.z;
		// over the room, what of the model is behind it fades, by this eye's layer of the scan (bound on its own unit, the active one,
		// which the engine keeps track of, put back)
		bool		occlude	= over_room && scanned;
		float		view[4]	= {0, 0, occlude ? float(width) : 0, float(height)};
		memcpy(e.room_view, view, sizeof(view));
		e.room_depth		= occlude ? 2 : 0;
		e.room_layer		= float(which);
		e.room_unproject	= get_inverse(matrix(projection) * float4x4(get_inverse(pose)));
		e.room_eye[0]		= pose.w.x;
		e.room_eye[1]		= pose.w.y;
		e.room_eye[2]		= pose.w.z;
		if (occlude) {
			GLint active = 0;
			glGetIntegerv(GL_ACTIVE_TEXTURE, &active);
			glActiveTexture(GL_TEXTURE0 + SCAN_UNIT);
			glBindTexture(GL_TEXTURE_2D_ARRAY, scan.texture);
			glActiveTexture(active);
		}
	}
	if (which == 0)
		solidsDebug();		// TEMP-DEBUG
	bool field_drawn = placed && field_program.shader && field.present;
	if (field_drawn)
		fieldTrace(e, which, width, height);
	restBegin();
	bool glass = placed && solid_programs[0][1].shader && anyGlass() && !(debug_solids & 32), glass_bent = false;		// TEMP-DEBUG (32)
	if (glass && !(debug_solids & 16)) {		// TEMP-DEBUG (16: glass blended, unbent)
		glass_bent = glassExits(e, width, height);
	}

	ctx.SetRenderTarget(Surface(to.image, 0, 0, width, height));
	ctx.SetZBuffer(depth);
	if (srgb_write_control)
		glDisable(0x8DB9);			// GL_FRAMEBUFFER_SRGB_EXT
	// in AR transparent where nothing is drawn, so the passthrough shows through; in VR the page's background
	ctx.Clear(over_room ? colour(zero) : colour(float3{0.08f, 0.09f, 0.11f}, one), true);

	if (placed) {
		ctx.SetDepthTestEnable(true);
		ctx.SetDepthWriteEnable(true);
		ctx.SetDepthTest(DT_USUAL);
		ctx.SetBackFaceCull(BFC_NONE);		// (faces seen from behind are tinted by the shaders)
		ctx.SetBlendEnable(false);

		if (mesh_program.shader && instances.size())
			drawMeshes(e);
		if (solid_programs[0][1].shader && solids.size() && !(debug_solids & 32))		// TEMP-DEBUG (32: no solids)
			drawSolids(e);
		if (field_drawn)
			drawField();
		hands();
		// (over the room, only the model: the floor would hide the room's own)
		if (floor_program.shader && floor_on && !over_room)
			drawFloor(e);
		if (glass) {
			if (glass_bent)
				glassSeen(e, width, height);
			else
				drawSolids(e, GLASS_BLEND);
		}
	} else {
		hands();
	}
	menuDraw(to_clip, pose.w);
	noticeDraw(to_clip, pose.w);
	gpuDropDepth();
	graphics.EndScene(ctx);
	restEnd();
}

void engineDraw(Output &output) {
	Frame	frame;
	if (output.BeginFrame(frame)) {
		static SceneThing	things[SCENE_MOST];
		setScene(things, output.RoomThings(things, SCENE_MOST), frame.floor_known, frame.floor_y);
		startFrame(output, frame.head, frame.hands);

		// the view kept where it was left, for each file: put back while it is not held; when it is let go, kept afresh there
		static char	told[sizeof shown_file];
		float		kept[16];
		if (strcmp(shown_file, told)) {
			iso::_format(told, sizeof told, "%s", (const char*)shown_file);
			output.FileShown(told);
		}
		if (viewLeft(kept))
			output.ViewLeft(kept);
		else if (output.ViewKept(kept))
			putView(kept);

		RoomScan	room;
		setScan(output.Scan(room) ? &room : nullptr);
		CameraView	camera;
		if (output.Camera(camera))
			addCamera(camera);

		eyes_drawn = output.Views();
		for (int i = 0; i < eyes_drawn; i++) {
			View	to;
			if (!output.GetView(i, to))
				continue;
			// (timed in VR, whatever the app started in)
			if (fixedEye(i, to.eye) && i == 0 && output.OverRoom())
				output.SwitchRoom();
			drawView(i, to);
			output.ViewDrawn(i);
		}
	}
	output.EndFrame();
}
