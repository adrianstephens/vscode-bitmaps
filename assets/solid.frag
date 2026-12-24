#version 300 es
#extension GL_GOOGLE_include_directive : enable	// for shader-validator only: readShader removes it
// A face of a solid, drawn exactly: where the pixel's ray meets the surface itself, and the face's trim, loops of curves in (u, v),
// says whether that point is kept. Depth and normal are the surface's own. Made four ways, as each holds only what its own faces need (on
// the Quest what a program holds slows every pixel, taken or not):
// - with RASTER_DEPTH, for flat faces, whose quads are the surface: the depth is the quad's, so that the depth test can be passed before
//   the pixel is worked out, as it cannot be where a shader writes its own;
// - else for curved ones, drawn as what encloses them (solid.vert): a sphere, cylinder or cone is met where the ray meets its quadric, a
//   torus by marching to it, and a pixel where the ray misses is not drawn;
// - and either with SOFT, for a bent solid (soft.glsl), drawn on grids: from where the grid put the pixel, Newton's method finds the point
//   of the bent surface (the ray as two planes through it, whose distances from the surface's point are zero there); where it does not
//   settle (along an outline, seen edge on), the grid's own point is drawn.
// With NO_WIRE, u_wire is taken as 0 (the headset's app draws no trim).
precision highp float;
precision highp int;
in vec2			v_uv;
in vec3			v_pos;
flat in int		v_entry;
uniform mat4	u_model;
uniform mat4	u_viewProj;
uniform mat3	u_normals;		// the inverse transpose of u_model's 3x3
uniform vec3	u_eye;			// the camera, in the model's coordinates
uniform vec3	u_origin;		// and in the world's
uniform mat3	u_basis;		// its right, up and back axes
uniform float	u_pixel;		// how wide a pixel is, one unit from the camera
uniform float	u_pick;			// as mesh.frag: 0 the picture; 1 position and instance; 2 the face; 3 colour
uniform float	u_instance;
uniform float	u_selected;		// 1 when the solid is chosen, to be moved: tinted, and glowing at its outline, as mesh.frag has it
uniform float	u_shade;		// 0 smooth, 1 flat (the grid's facets), 2 unlit
uniform float	u_wire;			// 0 solid, 1 solid with the trim drawn over it, 2 the trim alone
uniform float	u_plain;
uniform float	u_backs;		// 0 tint the inside of the solid, 1 draw it as it is, 2 hide it (in a pass of every side: a glass's far side is backs)
uniform float	u_sides;		// 0 every side, 1 the backs alone, 2 the fronts alone (a glass's two passes, the far side first)
// Glass seen through (see glassThrough): 0 not; 1 the far side drawn into the exits picture, as its outward normal and its distance from
// the eye (nearest kept); 2 the near side, which bends the ray in, finds where it leaves in the exits picture, bends it out there and
// looks it up in u_behind, what was drawn before the glass, and past that in the room
uniform float	u_glass;
uniform highp sampler2D u_exits;
uniform vec4	u_exitsAt;		// where the view is in u_exits (xrviewer's holds the glass's box on the screen alone; 0: all of it): see exitAt
uniform highp sampler2D u_behind;	// premultiplied colours as drawn (alpha 0 where nothing was), over the same view
uniform vec4	u_behindIn;		// how far in from its low and high sides what was copied into u_behind begins (0: all of it was): what is beyond is not this frame's
uniform float	u_behindDecoded;	// 1 when u_behind's sRGB colours come back linear (made sRGB again here)
uniform float	u_near;
uniform float	u_band;
out vec4		fragColor;

const vec3 CHOSEN = vec3(1.0, 0.62, 0.2);

#include "surface.glsl"
#ifdef SOFT
#include "soft.glsl"
#endif
#include "roomdepth.glsl"
#include "environment.glsl"
#include "lights.glsl"

// what a metal sees from a point in a direction: the room where the headset's cameras have seen it (environment.glsl), else sdf.frag's background
// wash, up to a brighter sky; blurred, and the horizon spreading, as the surface is rougher
vec3 surroundings(vec3 at, vec3 dir, float rough) {
	float t = smoothstep(-0.2 - rough, 0.6 + rough, dir.z);
	return roomOr(mix(vec3(0.10, 0.11, 0.13), vec3(0.75, 0.78, 0.84), t), at, dir, rough);
}

// where a point in the world is in the view's pictures (u_exits, u_behind)
vec2 screenOf(vec3 at) {
	vec4 c = u_viewProj * vec4(at, 1.0);
	return c.xy / c.w * 0.5 + 0.5;
}

vec4 exitAt(vec3 at) {
	vec2 uv = screenOf(at);
	return texture(u_exits, uv + uv * u_exitsAt.xy + u_exitsAt.zw);
}

vec4 behindAt(vec2 uv) {
	vec4 c = texture(u_behind, clamp(uv, u_behindIn.xy, 1.0 - u_behindIn.zw));
	if (u_behindDecoded > 0.5)
		c.rgb = mix(c.rgb * 12.92, 1.055 * pow(c.rgb, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c.rgb));
	return c;
}

// What is seen through glass from `at` on its near side (outward normal n, the ray rd from the eye), as Wyman's image-space refraction
// has it: bent in, the ray goes as far as the glass is thick along the view to where the exits picture shows the far side, is bent
// out there (or reflected, past the critical angle) and looked up in what was drawn behind, else the room. Tinted as sdf.frag tints
// it, by the colour's complement over the way through (in the model's units). Its alpha is how much of it is known: the rest shows
// through unbent.
vec4 glassThrough(vec3 at, vec3 n, vec3 rd, vec3 base, float rough) {
	float	eta		= max(u_ior, 1.0);
	vec3	t1		= refract(rd, n, 1.0 / eta);
	vec4	here	= exitAt(at);
	float	from	= length(at - u_origin);
	if (dot(t1, t1) == 0.0 || here.w <= from)
		return vec4(0.0);
	// (then, twice, where the bent ray meets the far side's plane where the last guess showed it: exact for a flat far side)
	vec3	out1	= at + t1 * (here.w - from), n2 = normalize(here.xyz);
	for (int i = 0; i < 2; i++) {
		vec4	there	= exitAt(out1);
		if (there.w <= 0.0)
			break;
		n2 = normalize(there.xyz);
		float	across	= dot(t1, n2), s = dot(u_origin + normalize(out1 - u_origin) * there.w - at, n2) / across;
		if (across > 1e-3 && s > 0.0)
			out1 = at + t1 * s;
	}
	vec3	t2		= refract(t1, -n2, eta);
	if (dot(t2, t2) == 0.0)
		t2 = reflect(t1, -n2);
	float	travel	= length(out1 - at) / length(u_model[0].xyz);
	vec3	tint	= exp(-(1.0 - base) * travel * 0.08);
	// (how far on what is behind is: unknown, so a little past the glass, the more so the farther it is)
	vec4	behind	= behindAt(screenOf(out1 + t2 * (here.w - from + 0.1 * length(out1 - u_origin))));
	vec4	room	= environment(out1, t2, rough);
	return vec4(tint * (behind.rgb + (1.0 - behind.a) * room.rgb * room.a), behind.a + (1.0 - behind.a) * room.a);
}

vec4 texel(int k) {
	return tableTexel(u_trims, k);
}

// a piece of trim at t: a line, or a rational quadratic of weight w (solids.ts makes every curve that)
vec2 piecePoint(vec4 a, vec4 b, vec4 c, float t) {
	float s = 1.0 - t;
	if (c.x < 1.5)
		return mix(a.xy, a.zw, t);
	vec3 w = vec3(s * s, 2.0 * s * t * c.y, t * t);
	return (a.xy * w.x + a.zw * w.y + b.xy * w.z) / (w.x + w.y + w.z);
}

vec2 pieceEnd(vec4 a, vec4 b, vec4 c) {
	return c.x < 1.5 ? a.zw : b.xy;
}

// The signed crossings of a piece (a, b, c as u_trims holds it, its u and v swapped for a path along v) with the line v = q.v from q's
// u to `to`: +1 for a piece going up crossed where q.u < its u <= to, and the other way about where to < q.u (so that, as the winding
// round a point is the crossings of the ray from it towards +u, the winding at q is that at (to, q.v) and these). Each piece is monotone
// in u and in v, so lies in the box of its ends and crosses the line once at most, which needs finding only where the box straddles an
// end of the stretch, and is then found outright: for a conic, a root of a0 s² + 2 a1 s t + a2 t² (s = 1 - t), the quadratic's two roots
// taken stably and the one nearer [0, 1] kept
int crossing(vec2 q, float to, vec4 a, vec4 b, vec4 c) {
	vec2	p0	= a.xy, p1 = pieceEnd(a, b, c);
	bool	up	= p1.y > p0.y;
	// half open in v, so that where the line passes through the end of one piece and the start of the next it counts once
	if (up ? q.y < p0.y || q.y >= p1.y : q.y < p1.y || q.y >= p0.y)
		return 0;
	float	lo	= min(q.x, to), hi = max(q.x, to), x0 = min(p0.x, p1.x), x1 = max(p0.x, p1.x);
	if (x1 <= lo || x0 > hi)
		return 0;
	bool	crosses	= true;
	if (x0 <= lo || x1 > hi) {
		float t;
		if (c.x < 1.5) {
			t = (q.y - p0.y) / (p1.y - p0.y);
		} else {
			float	a0	= p0.y - q.y, a1 = c.y * (a.w - q.y), a2 = b.y - q.y;
			float	A	= a0 - 2.0 * a1 + a2, h = a1 - a0;
			float	D	= sqrt(max(h * h - A * a0, 0.0));
			float	r	= -(h + (h < 0.0 ? -D : D));
			float	t1	= r / A, t2 = a0 / r;
			t = abs(t2 - 0.5) < abs(t1 - 0.5) ? t2 : t1;
		}
		float x = piecePoint(a, b, c, clamp(t, 0.0, 1.0)).x;
		crosses = x > lo && x <= hi;
	}
	return !crosses ? 0 : up == (to > q.x) ? 1 : -1;
}

// How far q is to the trim's side of one of its edges, in no unit but the sign: s the edge's texel in a cell (see solids.ts's Side). Of a
// line or a conic in (u, v); or, where the surface across the edge passes through this one, of that surface, at the point p that q is, in the
// model's coordinates (as the solid is unbent). (Given p, which whoever asks has: worked out here again it slowed every pixel on the Quest by
// half as much again, those with no such side too)
float side(vec4 s, vec2 q, vec3 p) {
	if (s.x < 0.5)
		return dot(s.yz, q) + s.w;
	int		k	= int(s.y);
	vec4	a	= texel(k);
	if (s.x < 1.5) {
		vec4	b	= texel(k + 1);
		vec2	d	= q - a.xy;
		return (a.z * d.x + a.w * d.y + b.y) * d.x + (b.x * d.y + b.z) * d.y + b.w;
	}
	if (s.x < 2.5)
		return s.z * dot(a, vec4(p, 1.0));
	// (in the unit shape's own coordinates)
	vec3	P	= vec3(dot(a, vec4(p, 1.0)), dot(texel(k + 1), vec4(p, 1.0)), dot(texel(k + 2), vec4(p, 1.0)));
	float	r	= dot(P.xy, P.xy), z = P.z * P.z, t = sqrt(r) - 1.0;
	return s.z * (s.x < 3.5 ? r + z - 1.0 : s.x < 4.5 ? r - 1.0 : s.x < 5.5 ? r - z : t * t + z - s.w * s.w);
}

// Whether q (p its point, as side has it) is within the trim, from its cell (see solids.ts's packTrim): not outside the box round the trim, nor in a cell wholly out; in
// one wholly in; in one its edges cross, where it is to the trim's side of every one of them, or of any, as the cell says; or by the
// winding round it: that at the cell's own point r, and the crossings of the path from q along v = q.v to r's u, and along that to r, all
// within the cell, so of its own pieces. (Along u to a u, then along v: the second as the first with u and v swapped, which turns the
// winding about, as the path is walked from r, which turns it back.) One loop at a time, of nothing but the sides or the pieces: the
// Quest's compiler has dropped work from loops holding loops
bool within(vec2 q, vec3 p) {
	vec2	f;
	if (!coverOf(q, f))
		return false;
	vec4	cell	= trimCell(ivec2(f));
	int		code	= int(cell.x), first = int(cell.y), count = int(cell.z);
	if (code == 0 || code == 2)
		return code == 2;
	if (code > 2) {
		bool	every	= code == 3, inside = every;
		for (int i = 0; i < count; i++) {
			bool in1 = side(texel(first + i), q, p) > 0.0;
			inside = every ? inside && in1 : inside || in1;
		}
		return inside;
	}
	vec4	r		= texel(first);
	int		w		= int(r.z);
	for (int i = 0; i < count; i++) {
		int		k	= first + 1 + i * 3;
		vec4	a	= texel(k), b = texel(k + 1), c = texel(k + 2);
		w += crossing(q, r.x, a, b, c) + crossing(r.yx, q.y, a.yxwz, b.yxwz, c);
	}
	return w > 0;
}

#ifndef NO_WIRE
// how many pixels q is from the trim, given what turns a step in (u, v) into one in pixels, and how far in (u, v) to look: among the
// pieces of the cells within reach, up to one cell from q's either way.
float trimDistance(vec2 q, mat2 toPixels, vec2 reach) {
	float	best	= 1e9;
	vec4	box		= tableTexel(u_trims, u_cover.x);
	vec2	n		= vec2(u_cover.yz), size = box.zw - box.xy;
	if (u_cover.y <= 0 || any(lessThanEqual(size, vec2(0.0))))
		return best;
	ivec2	at		= ivec2(clamp(floor((q - box.xy) / size * n), vec2(0.0), n - 1.0));
	ivec2	c0		= max(ivec2(clamp(floor((q - reach - box.xy) / size * n), vec2(0.0), n - 1.0)), at - 1);
	ivec2	c1		= min(ivec2(clamp(floor((q + reach - box.xy) / size * n), vec2(0.0), n - 1.0)), at + 1);
	for (int j = c0.y; j <= c1.y; j++) {
		for (int i = c0.x; i <= c1.x; i++) {
			vec4	cell	= trimCell(ivec2(i, j));
			int		code	= int(cell.x);
			if (code == 0 || code == 2)
				continue;
			if (code > 2) {
				// (as far as the nearest of its sides, or where it is within any of them, the farthest: each by how fast it changes)
				mat2	step	= inverse(toPixels);
				float	d		= code == 3 ? 1e9 : -1e9;
				vec3	p, pu, pv, du, dv;
				surface(q, p, du, dv);
				surface(q + step[0], pu, du, dv);
				surface(q + step[1], pv, du, dv);
				for (int m = 0; m < int(cell.z); m++) {
					vec4	s	= texel(int(cell.y) + m);
					float	at	= side(s, q, p);
					at /= max(length(vec2(side(s, q + step[0], pu), side(s, q + step[1], pv)) - at), 1e-30);
					d = code == 3 ? min(d, at) : max(d, at);
				}
				best = min(best, abs(d));
				continue;
			}
			// (a piece in more than one cell is measured again, which changes nothing)
			for (int m = 0; m < int(cell.z); m++) {
				int		k	= int(cell.y) + 1 + m * 3;
				vec4	a	= texel(k), b = texel(k + 1), c = texel(k + 2);
				vec2	p0	= a.xy, p1 = pieceEnd(a, b, c);
				if (any(lessThan(q + reach, min(p0, p1))) || any(greaterThan(q - reach, max(p0, p1))))
					continue;
				int		steps	= c.x < 1.5 ? 1 : 12;
				vec2	from	= toPixels * (p0 - q);
				for (int s = 1; s <= steps; s++) {
					vec2 to = toPixels * (piecePoint(a, b, c, float(s) / float(steps)) - q), e = to - from;
					best = min(best, length(from + e * clamp(-dot(from, e) / max(dot(e, e), 1e-12), 0.0, 1.0)));
					from = to;
				}
			}
		}
	}
	return best;
}

#endif

// where the clip plane cuts the surface, as mesh.frag has it
vec3 cutGlow(vec3 c, vec3 world) {
	if (u_near <= 0.0)
		return c;
	float depth	= dot(world - u_origin, -u_basis[2]);
	float glow	= 1.0 - smoothstep(0.0, u_band, depth - u_near);
	return mix(c, vec3(0.2, 0.95, 1.0), glow * 0.85);
}

#ifndef SOFT
#ifndef RASTER_DEPTH
// Where the ray O + t D (in the unit shape's own coordinates) meets a sphere, a cylinder or a cone (the whole of the unit shape: x² +
// y² + z² = 1, x² + y² = 1, x² + y² = z²): its two distances t, nearer first, and how many of them are ahead
int quadricHits(vec3 O, vec3 D, out vec2 t) {
	vec3	w	= u_kind == 1 ? vec3(1.0) : u_kind == 2 ? vec3(1.0, 1.0, 0.0) : vec3(1.0, 1.0, -1.0);
	float	a	= dot(D * w, D), b = dot(O * w, D), c = dot(O * w, O) - (u_kind == 3 ? 0.0 : 1.0);
	t = vec2(-1.0);
	if (abs(a) < 1e-7 * dot(D, D)) {
		// (a cone's ray along one of its lines: once)
		if (b == 0.0)
			return 0;
		t = vec2(-0.5 * c / b, -1.0);
	} else {
		float disc = b * b - a * c;
		if (disc < 0.0)
			return 0;
		float h = -(b + (b < 0.0 ? -1.0 : 1.0) * sqrt(disc));
		vec2 r = vec2(h / a, h != 0.0 ? c / h : h / a);
		t = vec2(min(r.x, r.y), max(r.x, r.y));
	}
	if (t.x <= 0.0)
		t = vec2(t.y, -1.0);
	return t.x <= 0.0 ? 0 : t.y <= 0.0 ? 1 : 2;
}

// the tangent of half the angle round from +x to p (of less than half a turn either way), written either way as x is either side of 0,
// so that it keeps its digits
float halfTan(vec2 p) {
	float r = length(p);
	return p.x >= 0.0 ? p.y / (r + p.x) : (r - p.x) / p.y;
}

// a point of the unit shape's surface as its (u, v) (as surface() has them): a sphere's stereographic parameters, a cylinder's or a
// cone's the tangent of half the angle round z and the height (a cone's below its tip as its own (u, v) has it, its point there turned
// half a turn), a torus's the tangents of half the angles round z and round its tube
vec2 shapeParams(vec3 P) {
	if (u_kind == 1)
		return P.yz / (1.0 + P.x);
	if (u_kind == 4)
		return vec2(halfTan(P.xy), halfTan(vec2(length(P.xy) - 1.0, P.z) * sign(u_minor)));
	return vec2(halfTan(u_kind == 3 && P.z < 0.0 ? -P.xy : P.xy), P.z);
}

// how far a point (in the unit shape's own coordinates) is from the unit torus's surface, negative inside its tube: exactly, so a ray
// can step that far along without passing it
float torusDistance(vec3 P) {
	return length(vec2(length(P.xy) - 1.0, P.z)) - abs(u_minor);
}

// how far along the ray O + along D / speed (D in the unit shape's coordinates, moving speed for each unit of `along`) it first comes
// within `close` of the torus from `along` on, stepping as far as the distance each time (which cannot pass it): -1 if not in 48 steps.
// (Nothing but the steps in its loop: the Quest's compiler has dropped work from loops holding loops, see within.)
float torusMarch(vec3 O, vec3 D, float speed, float along, float close) {
	float	found	= -1.0;
	for (int i = 0; i < 48; i++) {
		float h = torusDistance(O + D * along);
		if (found < 0.0 && abs(h) < close)
			found = along + h / speed;
		along += found < 0.0 ? abs(h) / speed : 0.0;
	}
	return found;
}

#endif
#else
// the surface at q, its point as it is unbent and bent, with its derivatives as they are unbent and how the bend turns them
void bentSurface(vec2 q, out vec3 unbent, out vec3 p, out vec3 su, out vec3 sv, out mat3 turn) {
	surface(q, unbent, su, sv);
	p = bent(unbent, turn);
}
#endif

// whether the point (q its parameters in the trim's terms, p the model's coordinates, unbent those before the bend) is drawn: on a side the pass keeps (found first:
// such a pass need not find whether the other is within the trim), and within the trim; and its normal in the world
bool keeps(vec2 q, vec3 su, vec3 sv, vec3 p, vec3 unbent, mat3 turn, out vec3 nw) {
	vec3	n		= cross(su, sv) * (u_flip > 0.5 ? -1.0 : 1.0);
	n = transpose(inverse(turn)) * n;
	nw = dot(n, n) > 1e-24 ? normalize(u_normals * n) : vec3(0.0);
	bool	back	= dot(nw, u_origin - (u_model * vec4(p, 1.0)).xyz) < 0.0;
	if (back && u_backs > 1.5 && u_sides < 0.5 || (back ? u_sides > 1.5 : u_sides > 0.5 && u_sides < 1.5))
		return false;
	if ((u_debug & 131072) != 0)		// TEMP-DEBUG: no trim test
		return true;
	if ((u_debug & 262144) != 0)		// TEMP-DEBUG: the cover alone (crossed cells kept)
		return coverAt(q) > 0;
	return within(q, unbent);
}

void main() {
	if ((u_debug & 4096) != 0)		// TEMP-DEBUG
		discard;
	loadFace(v_entry);
	if ((u_debug & 65536) != 0)		// TEMP-DEBUG: the face's loading alone
		discard;
	if ((u_debug & 1048576) != 0) {		// TEMP-DEBUG: the enclosure itself (engine.cpp's 524288), its flat sides lit by how they face
		vec3	n		= normalize(cross(dFdx(v_pos), dFdy(v_pos)));
		vec3	c		= vec3(1.0, 0.55, 0.1) * (0.35 + 0.65 * abs(dot(n, normalize(u_eye - v_pos))));
		float	a		= 0.35;
		fragColor = vec4(c * a, a);
#ifndef RASTER_DEPTH
		gl_FragDepth = gl_FragCoord.z;
#endif
		return;
	}
	vec3	o	= u_eye;
	vec3	d	= normalize(v_pos - u_eye);
	vec2	uv	= v_uv;
	vec3	p, unbent, su, sv, nw;
	mat3	turn	= mat3(1.0);
	bool	kept	= false;
#if !defined(SOFT) && defined(RASTER_DEPTH)
	{
		// a flat face's quad, in its plane: the pixel's own point
		vec3	ax	= u_frame[0].xyz, ay = u_frame[1].xyz, q = v_pos - u_frame[3].xyz;
		uv	= inverse(mat2(dot(ax, ax), dot(ax, ay), dot(ax, ay), dot(ay, ay))) * vec2(dot(ax, q), dot(ay, q));
		surface(uv, p, su, sv);
		p	= v_pos;
		kept = keeps(uv, su, sv, p, p, turn, nw);
	}
#elif !defined(SOFT)
	if (u_kind == 4) {
		// a torus's enclosure: from where the ray enters it (the surface is inside, ahead), marched to the surface (torusMarch: no
		// quartic, and a few steps, as the enclosure starts within a hair of it); the point if kept, else on through it to the next, once
		mat3	inv		= inverse(mat3(u_frame));
		vec3	O		= inv * (o - u_frame[3].xyz), D = inv * d;
		float	speed	= length(D), start = length(v_pos - o), close = 0.25 * u_pixel * start * speed;
		float	along	= torusMarch(O, D, speed, start, close);
		if (along > 0.0) {
			uv	= shapeParams(O + D * along);
			surface(uv, p, su, sv);
			p	= o + d * along;
			kept = keeps(uv, su, sv, p, p, turn, nw);
		}
		if (along > 0.0 && !kept) {
			along = torusMarch(O, D, speed, along + 2.0 * close / speed, close);
			if (along > 0.0) {
				uv	= shapeParams(O + D * along);
				surface(uv, p, su, sv);
				p	= o + d * along;
				kept = keeps(uv, su, sv, p, p, turn, nw);
			}
		}
	} else {
		// a sphere's, cylinder's or cone's enclosure: of the points where the ray meets the surface, the nearer kept; else nothing
		mat3	inv	= inverse(mat3(u_frame));
		vec3	O	= inv * (o - u_frame[3].xyz), D = inv * d;
		vec2	t;
		int		hits	= quadricHits(O, D, t);
		for (int i = 0; i < 2; i++) {
			if (i >= hits)
				break;
			float along = i == 0 ? t.x : t.y;
			uv	= shapeParams(O + D * along);
			surface(uv, p, su, sv);
			p	= o + d * along;
			if (keeps(uv, su, sv, p, p, turn, nw)) {
				kept = true;
				break;
			}
		}
	}
#else
	{
		// from where the grid put the pixel, Newton's method
		vec3	e1	= normalize(cross(d, abs(d.x) < 0.6 ? vec3(1.0, 0.0, 0.0) : vec3(0.0, 1.0, 0.0)));
		vec3	e2	= cross(d, e1);
		// (on the surface as it is bent, so that two faces' pixels along the edge they meet at are judged at the one place, however each's
		// grid cuts across the bend)
		for (int i = 0; i < 6; i++) {
			bentSurface(uv, unbent, p, su, sv, turn);
			vec2 r	= vec2(dot(e1, p - o), dot(e2, p - o));
			if (length(r) < 0.05 * u_pixel * dot(p - o, d))
				break;
			vec3 bu	= turn * su, bv = turn * sv;
			mat2 J	= mat2(dot(e1, bu), dot(e2, bu), dot(e1, bv), dot(e2, bv));
			float det = determinant(J);
			if (abs(det) < 1e-30)
				break;
			uv -= inverse(J) * r;
		}
		bentSurface(uv, unbent, p, su, sv, turn);
		float	along	= dot(p - o, d);
		bool	settled	= along > 0.0 && length(p - o - d * along) < 0.25 * u_pixel * along && all(lessThanEqual(abs(uv - v_uv), 2.0 * u_cell + 1e-6));
		if (!settled) {
			uv = v_uv;
			bentSurface(uv, unbent, p, su, sv, turn);
			p = v_pos;
		}
		kept = keeps(uv, su, sv, p, unbent, turn, nw);
	}
#endif

	if ((u_debug & 16384) != 0 && uv.x < 1e30)		// TEMP-DEBUG: the hit's cost alone
		discard;
	// (taken while every pixel of the quad is still here)
	vec4	world	= u_model * vec4(p, 1.0);
	vec3	facet	= cross(dFdx(world.xyz), dFdy(world.xyz));
	mat2	uvStep	= mat2(dFdx(uv), dFdy(uv));

	if (!kept)
		discard;
	vec3	view	= normalize(u_origin - world.xyz);
	bool	back	= dot(nw, view) < 0.0;

	float edge = 0.0;
#ifndef NO_WIRE
	if (u_wire > 0.5) {
		float	det		= determinant(uvStep);
		mat2	toPx	= abs(det) > 1e-30 ? inverse(uvStep) : mat2(0.0);
		vec2	reach	= 3.0 * (abs(uvStep[0]) + abs(uvStep[1]));
		edge = 1.0 - smoothstep(0.0, 1.5, trimDistance(uv, toPx, reach));
		if (u_wire > 1.5 && edge < 0.02)
			discard;
	}
#endif

	vec4 clip = u_viewProj * world;
	float depth = clip.z / clip.w * 0.5 + 0.5;
#ifndef RASTER_DEPTH
	gl_FragDepth = depth;
#endif

	if (u_glass > 0.5 && u_glass < 1.5) {
		fragColor = vec4(nw, length(world.xyz - u_origin));
		return;
	}
	if (u_pick > 1.5 && u_pick < 2.5) {
		fragColor = vec4(u_face, 0.0, 0.0, 1.0);
		return;
	}
	if (u_pick > 0.5 && u_pick < 1.5) {
		fragColor = vec4(world.xyz, u_instance);
		return;
	}
	vec4 base = u_plain > 0.5 ? vec4(0.72, 0.76, 0.82, 1.0) : u_color;
	if ((u_debug & 8192) != 0) {		// TEMP-DEBUG: no shading
		fragColor = vec4(base.rgb * (0.5 + 0.5 * abs(nw.z)), 1.0);
		return;
	}
	if (u_pick > 2.5) {
		fragColor = base;
		return;
	}
	if (u_wire > 1.5) {
		fragColor = roomed(vec4(base.rgb * 1.15 * edge, edge), depth);
		return;
	}
	if (u_shade > 1.5) {
		fragColor = roomed(vec4(cutGlow(mix(mix(base.rgb, CHOSEN, 0.3 * u_selected), vec3(0.03, 0.04, 0.06), edge * 0.85), world.xyz), 1.0), depth);
		return;
	}
	// the normal on the camera's side: the surface's, or the facet's where the surface has none (a pole, a cone's tip) and in flat shading
	nw = u_shade > 0.5 || dot(nw, nw) == 0.0 ? normalize(facet) * sign(dot(facet, view)) : back ? -nw : nw;
	if (back && u_backs < 0.5 && base.a > 0.999)
		base.rgb = mix(base.rgb, vec3(0.75, 0.25, 0.2), 0.45);
	// lit as mesh.frag lights a mesh
	vec3	key		= keyTowards(), fill = fillTowards();
	vec2	light	= vec2(u_keyLight.w, u_fillLight.w);
	float	diffuse	= diffuseLight(nw);
	vec3	colour;
	if (u_material.w < 0.5 || u_plain > 0.5) {
		colour = base.rgb * diffuse + vec3(0.25 * light.x * pow(max(dot(nw, normalize(key + view)), 0.0), 40.0));
	} else {
		// as sdf.frag's localLight, at a plastic's index of refraction
		float	rough	= clamp(u_material.y, 0.03, 1.0), metal = clamp(u_material.z, 0.0, 1.0);
		vec3	f0		= mix(vec3(0.04 * u_material.x), base.rgb, metal);
		vec3	fres	= f0 + (1.0 - f0) * pow(1.0 - clamp(dot(nw, view), 1e-4, 1.0), 5.0);
		float	power	= 2.0 / (rough * rough * rough * rough) - 2.0;
		vec2	ndh		= max(vec2(dot(nw, normalize(key + view)), dot(nw, normalize(fill + view))), 1e-6);
		vec2	lobes	= pow(ndh, vec2(power)) * (power + 8.0) / (8.0 * 3.14159265) * max(vec2(dot(nw, key), dot(nw, fill)), 0.0);
		colour = (1.0 - metal) * base.rgb * diffuse * (1.0 - fres) + u_material.x * fres * dot(light, lobes)
			+ metal * fres * surroundings(world.xyz, reflect(-view, nw), rough);
	}
	// glass, as far as a surface alone can be one: where the colour is transparent, the surroundings it reflects (more at a slant, as
	// Fresnel has it) and the lights' highlights, over what is behind it (premultiplied: that shows through as much as it is not covered)
	float	alpha	= 1.0;
	if (base.a < 0.999) {
		float	rough	= u_material.w > 0.5 ? clamp(u_material.y, 0.03, 1.0) : 0.05;
		float	r0		= (max(u_ior, 1.0) - 1.0) / (max(u_ior, 1.0) + 1.0);
		float	fres	= r0 * r0 + (1.0 - r0 * r0) * pow(1.0 - clamp(dot(nw, view), 0.0, 1.0), 5.0);
		float	power	= 2.0 / (rough * rough * rough * rough) - 2.0;
		float	lobe	= pow(max(dot(nw, normalize(key + view)), 1e-6), power) * (power + 8.0) / (8.0 * 3.14159265) * max(dot(nw, key), 0.0);
		vec3	shine	= fres * (surroundings(world.xyz, reflect(-view, nw), rough) + vec3(0.04 * light.x * lobe));
		// what is seen through it, bent, where that is known; the rest shows through as it is, behind. (A near side past the far side
		// the exits picture holds, a second layer of the glass seen through the first, is left out: the first, bent, looked past it into
		// what is behind, and it would find no way out, only its reflection.)
		if (u_glass > 1.5) {
			float exit = exitAt(world.xyz).w;
			if (exit > 0.0 && exit < length(world.xyz - u_origin) * (1.0 - 1e-4))
				discard;
		}
		vec4	through	= u_glass > 1.5 ? glassThrough(world.xyz, nw, -view, base.rgb, rough) : vec4(0.0);
		alpha	= base.a + (1.0 - base.a) * (fres + (1.0 - fres) * through.a);
		colour	= colour * base.a + (shine + (1.0 - fres) * through.rgb) * (1.0 - base.a);
	}
	if (u_selected > 0.5) {
		colour = mix(colour, CHOSEN * alpha, 0.2) + CHOSEN * 0.7 * pow(1.0 - max(dot(nw, view), 0.0), 3.0);
		alpha = max(alpha, 0.2);
	}
	colour = mix(colour, vec3(0.03, 0.04, 0.06) * alpha, edge * 0.85);
	alpha = mix(alpha, 1.0, edge * 0.85);
	fragColor = roomed(vec4(cutGlow(colour, world.xyz), alpha), depth);
}
