#version 300 es
#extension GL_GOOGLE_include_directive : enable	// for shader-validator only: readShader removes it
// The bead an extruded move lays down, found along the pixel's ray from the camera within the move's box (drawn by its back
// faces, so the box's far side is where to stop, and a camera inside the box still sees it). The bead is what a round
// nozzle leaves: the move's centre line, half the height below its top, widened to a flat strip and then grown by half
// the height all round, so it is a stadium in section and rounded at its ends, and the moves of a path join as they print.
// Along the move, measured up from the centre line (so that a sloping move is straight too), it is a slab and two
// cylinders, met exactly. Only the round ends are marched to, and only what of them no bead covers: where a path stops,
// and where it turns, the wedge outside both moves' ends (the rest is in the move before, or in its own round start).
precision highp float;
in vec3			v_pos;
flat in vec3	v_from;
flat in vec3	v_to;
flat in vec2	v_size;
flat in vec4	v_color;
flat in float	v_index;
flat in vec3	v_join;
uniform mat4	u_model;
uniform mat4	u_viewProj;
uniform mat3	u_normals;		// the inverse transpose of u_model's 3x3
uniform vec3	u_eye;			// the camera, in the model's coordinates
uniform vec3	u_origin;		// and in the world's
uniform mat3	u_basis;		// its right, up and back axes
uniform float	u_pick;			// as mesh.frag: 0 the picture; 1 position and instance; 2 the move; 3 colour
uniform float	u_instance;
uniform float	u_shade;		// 2 unlit
uniform float	u_plain;
out vec4		fragColor;

#include "roomdepth.glsl"
#include "lights.glsl"

const vec2 NONE		= vec2(1e30, -1e30);
const vec2 ALWAYS	= vec2(-1e30, 1e30);

// the stretch of the ray over which x + d t is within [lo, hi]
vec2 slab(float x, float d, float lo, float hi) {
	if (abs(d) < 1e-12)
		return x >= lo && x <= hi ? ALWAYS : NONE;
	vec2 t = (vec2(lo, hi) - x) / d;
	return vec2(min(t.x, t.y), max(t.x, t.y));
}

// the stretch over which p + d t is within r of the origin
vec2 disc(vec2 p, vec2 d, float r) {
	float a = dot(d, d), b = dot(p, d), c = dot(p, p) - r * r;
	if (a < 1e-20)
		return c <= 0.0 ? ALWAYS : NONE;
	float h = b * b - a * c;
	if (h < 0.0)
		return NONE;
	h = sqrt(h);
	return vec2(-b - h, -b + h) / a;
}

vec2 meet(vec2 a, vec2 b) {
	return vec2(max(a.x, b.x), min(a.y, b.y));
}

// how far q is from a round end at the origin, and the way out of it there
float end(vec3 q, float c, float r, out vec3 grad) {
	float h	= length(q.xy);
	grad	= vec3(h > 0.0 ? q.xy * (max(h - c, 0.0) / h) : vec2(0.0), q.z);
	return length(grad) - r;
}

float	best	= 1e30;
vec3	normal;			// at best, in the model's coordinates

// the ray (o + dir t, from the end's centre) to the round end, marched within its round bound and over `part` of the ray
void marchEnd(vec3 o, vec3 dir, vec2 part, float c, float r) {
	vec2 span = meet(meet(disc(o.xy, dir.xy, c + r), slab(o.z, dir.z, -r, r)), part);
	float t = max(span.x, 0.0), stop = min(span.y, best);
	vec3 grad;
	for (int i = 0; i < 32 && t <= stop; i++) {
		float d = end(o + dir * t, c, r, grad);
		if (d < r * 2e-3) {
			best	= t;
			normal	= grad;
			return;
		}
		t += d;
	}
}

void main() {
	float r		= v_size.y * 0.5;
	float c		= max(v_size.x * 0.5 - r, 0.0);
	vec3 a		= v_from - vec3(0.0, 0.0, r);		// the start of the centre line
	vec3 ab		= v_to - v_from;
	float len	= length(ab.xy);
	vec2 along	= ab.xy / len, left = vec2(-along.y, along.x);
	float slope	= ab.z / len;
	vec3 o		= u_eye - a;
	vec3 toFar	= v_pos - u_eye;
	float far	= length(toFar);
	vec3 dir	= toFar / far;

	// along, across, and up from the centre line
	vec3 O		= vec3(dot(o.xy, along), dot(o.xy, left), 0.0);
	vec3 D		= vec3(dot(dir.xy, along), dot(dir.xy, left), 0.0);
	O.z			= o.z - slope * O.x;
	D.z			= dir.z - slope * D.x;
	vec2 middle	= slab(O.x, D.x, 0.0, len);

	// The slab, entered through its top or bottom: through a side the ray is in a cylinder first, and through an end (of
	// either) it is in a round end first, so those entries are left out
	vec2 strip	= meet(meet(slab(O.y, D.y, -c, c), slab(O.z, D.z, -r, r)), middle);
	vec3 n;		// in the bead's own frame
	if (strip.x <= strip.y && strip.x >= 0.0 && strip.x > middle.x) {
		best	= strip.x;
		n		= vec3(0.0, 0.0, -sign(D.z));
	}
	for (int side = -1; side <= 1; side += 2) {
		vec2 cyl = meet(disc(O.yz - vec2(float(side) * c, 0.0), D.yz, r), middle);
		if (cyl.x <= cyl.y && cyl.x >= 0.0 && cyl.x > middle.x && cyl.x < best) {
			best	= cyl.x;
			n		= vec3(0.0, O.yz + D.yz * cyl.x - vec2(float(side) * c, 0.0));
		}
	}
	// back from the bead's frame (its up measured from the sloping line) to the model's
	if (best < 1e30)
		normal = vec3(along * (n.x + slope * n.z) + left * n.y, n.z);

	vec2 behind = slab(O.x, D.x, -1e30, 0.0);
	if (v_join.xy != vec2(0.0))
		behind = meet(behind, slab(dot(o.xy, v_join.xy), dot(dir.xy, v_join.xy), 0.0, 1e30));
	marchEnd(o, dir, behind, c, r);
	if (v_join.z > 0.5)
		marchEnd(o - ab, dir, slab(O.x, D.x, len, 1e30), c, r);
	if (best > far + r * 2e-3)
		discard;

	vec3 hit	= a + o + dir * best;
	vec4 world	= u_model * vec4(hit, 1.0);
	vec4 clip	= u_viewProj * world;
	float depth	= clip.z / clip.w * 0.5 + 0.5;
	gl_FragDepth = depth;

	if (u_pick > 1.5 && u_pick < 2.5) {
		fragColor = vec4(v_index, 0.0, 0.0, 1.0);
		return;
	}
	if (u_pick > 0.5 && u_pick < 1.5) {
		fragColor = vec4(world.xyz, u_instance);
		return;
	}
	vec4 base = u_plain > 0.5 ? vec4(0.72, 0.76, 0.82, 1.0) : v_color;
	if (u_pick > 2.5 || u_shade > 1.5) {
		fragColor = u_pick > 2.5 ? base : roomed(base, depth);
		return;
	}
	// lit as mesh.frag lights a mesh
	vec3	nw		= normalize(u_normals * normal);
	vec3	view	= normalize(u_origin - world.xyz);
	float	spec	= 0.25 * u_keyLight.w * pow(max(dot(nw, normalize(keyTowards() + view)), 0.0), 40.0);
	fragColor = roomed(vec4(base.rgb * diffuseLight(nw) + vec3(spec), 1.0), depth);
}
