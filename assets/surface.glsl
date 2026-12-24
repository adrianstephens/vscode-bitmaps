// A face of a solid's surface, included by solid.vert and solid.frag: a unit shape (as maths' affine3d has them)
// placed by u_frame, with its point and its derivatives at the shape's own (u, v).
//
// A solid is drawn at once, all its faces in one draw: what each face is comes from u_faces, a table made once for the solid (see
// packFaces in webview/meshEditor.ts), and which faces are drawn, on what grids, from u_drawn, a list made for each draw (see
// faceGrid). The vertex shader finds its face in the list by its number, and the fragment shader is told which it was. What is read
// is kept in the globals below, named as the uniforms they were when a face was drawn at a time.
uniform highp sampler2D	u_trims;	// the trims: each a grid of cells, and what crosses each (see solids.ts packTrim)
uniform highp sampler2D	u_faces;	// FACE_TEXELS a face: kind, minor, ior, flip; the frame's 12 numbers; domain; trim, bands; colour; material;
									// cover
uniform highp sampler2D	u_drawn;	// DRAWN_TEXELS a face drawn, from texel u_drawnBase: the grid's (u0, v0, u1, v1); its cells across u and
uniform highp int		u_drawnBase;	// v and a cell's size; the face, its first vertex (the first ascending), and its cells' bound
uniform highp int		u_drawnCount;
uniform highp int		u_debug;	// TEMP-DEBUG: 4 no culling by the cover in solid.vert, 8 none in solid.frag

const int	FACE_TEXELS = 9, DRAWN_TEXELS = 3, TABLE_WIDTH = 1024;

highp int	u_kind;			// 0 plane, 1 sphere, 2 cylinder, 3 cone, 4 torus
highp mat4	u_frame;		// where the unit shape is placed
highp float	u_minor;		// a torus's tube radius (its ring's is 1; negative, its v is from the inside: see maths' torus)
float		u_ior;			// the refractive index: 1.5 unless the file says
float		u_flip;			// 1 when the face's outside is against du x dv
vec4		u_domain;		// the surface's (u0, v0, u1, v1), in its unit shape's own parameters
vec4		u_color;
vec4		u_material;		// specular, roughness, metallic, and 1 when the file gives any of them
ivec3		u_cover;		// where the trim is in u_trims (see coverAt and solid.frag's within), and its cells across u and across v
vec4		u_rect;			// the grid's (u0, v0, u1, v1)
ivec2		u_grid;			// cells across u and across v
vec2		u_cell;			// the grid's cell, in (u, v)
float		u_face;			// the face's number in its solid
int			u_first;		// the grid's first vertex

vec4 tableTexel(highp sampler2D table, int k) {
	return texelFetch(table, ivec2(k % TABLE_WIDTH, k / TABLE_WIDTH), 0);
}

// the face drawn `entry` of u_drawn (an enclosure's, -1 - the face, none), and what the face is
void loadFace(int entry) {
	if (entry < 0) {
		u_rect	= vec4(0.0);
		u_grid	= ivec2(0);
		u_cell	= vec2(0.0);
		u_face	= float(-1 - entry);
		u_first	= 0;
	} else {
		int		at	= u_drawnBase + entry * DRAWN_TEXELS;
		vec4	g	= tableTexel(u_drawn, at + 1), f = tableTexel(u_drawn, at + 2);
		u_rect	= tableTexel(u_drawn, at);
		u_grid	= ivec2(g.xy);
		u_cell	= g.zw;
		u_face	= f.x;
		u_first	= int(f.y);
	}
	int		k	= int(u_face) * FACE_TEXELS;
	vec4	a	= tableTexel(u_faces, k), b = tableTexel(u_faces, k + 1), c = tableTexel(u_faces, k + 2), d = tableTexel(u_faces, k + 3);
	u_kind		= int(a.x);
	u_minor		= a.y;
	u_ior		= a.z;
	u_flip		= a.w;
	u_frame		= mat4(vec4(b.xyz, 0.0), vec4(b.w, c.xy, 0.0), vec4(c.zw, d.x, 0.0), vec4(d.yzw, 1.0));
	u_domain	= tableTexel(u_faces, k + 4);
	u_color		= tableTexel(u_faces, k + 6);
	u_material	= tableTexel(u_faces, k + 7);
	u_cover		= ivec3(tableTexel(u_faces, k + 8).xyz);
}

// The trim's cell c, as solids.ts's packTrim makes it: 0 out of the trim, 2 within it, or crossed by it, 1 with its pieces, 3 or 4 with
// its sides; and a crossed one's first texel and how many of them
vec4 trimCell(ivec2 c) {
	return tableTexel(u_trims, u_cover.x + 1 + c.y * u_cover.y + c.x);
}

int coverCell(ivec2 c) {
	return int(trimCell(c).x);
}

// the cover's cells (fractional) at q; false outside the box (where a whole turn round may bring a point back within the trim)
bool coverOf(vec2 q, out vec2 f) {
	vec4	box		= tableTexel(u_trims, u_cover.x);
	vec2	size	= box.zw - box.xy, n = vec2(u_cover.yz);
	f = (q - box.xy) / size * n;
	return u_cover.y > 0 && all(greaterThan(size, vec2(0.0))) && all(greaterThanEqual(f, vec2(0.0))) && all(lessThan(f, n));
}

// what the cover says of q: 0 out, 2 in, else crossed; -1 not known (outside its box)
int coverAt(vec2 q) {
	vec2 f;
	return coverOf(q, f) ? coverCell(ivec2(f)) : -1;
}

// whether all of (u, v) from lo to hi is out of the trim (not where it covers more than 16 of the cover's cells). (One loop of a fixed
// count, which the Quest's compiler gets right where nested loops to bounds read from a texture, with returns inside, it did not)
bool coverOut(vec2 lo, vec2 hi) {
	vec2	a, b;
	bool	inA = coverOf(lo, a), inB = coverOf(hi, b);
	ivec2	i0 = ivec2(a), span = ivec2(b) - i0 + 1;
	if (!inA || !inB || span.x * span.y > 16)
		return false;
	bool none = true;
	for (int k = 0; k < 16; k++) {
		if (k < span.x * span.y && coverCell(i0 + ivec2(k % span.x, k / span.x)) != 0)
			none = false;
	}
	return none;
}

// which face drawn a vertex is of: the last whose first vertex is not past it
int drawnOf(int vertex) {
	int lo = 0, hi = u_drawnCount - 1;
	while (lo < hi) {
		int mid = (lo + hi + 1) / 2;
		if (int(tableTexel(u_drawn, u_drawnBase + mid * DRAWN_TEXELS + 2).y) <= vertex)
			lo = mid;
		else
			hi = mid - 1;
	}
	return lo;
}

// A unit shape's point and derivatives at its own (u, v), which are rational (as maths' unit3d has them): a sphere's its stereographic
// parameters, (y, z) / (1 + x); a cylinder's and a cone's the tangent of half the angle round the axis and the height; a torus's the
// tangents of half its two angles
void surface(vec2 uv, out vec3 p, out vec3 du, out vec3 dv) {
	float s = uv.x, t = uv.y, e = 1.0 + s * s;
	// cos and sin of the angle whose half's tangent is s, and their derivatives
	vec2 cs = vec2(1.0 - s * s, 2.0 * s) / e, dcs = vec2(-4.0 * s, 2.0 * (1.0 - s * s)) / (e * e);
	if (u_kind == 0) {
		p	= vec3(uv, 0.0);
		du	= vec3(1.0, 0.0, 0.0);
		dv	= vec3(0.0, 1.0, 0.0);
	} else if (u_kind == 1) {
		float d = e + t * t;
		p	= vec3(1.0 - s * s - t * t, 2.0 * s, 2.0 * t) / d;
		du	= vec3(-4.0 * s, 2.0 * (1.0 - s * s + t * t), -4.0 * s * t) / (d * d);
		dv	= vec3(-4.0 * t, -4.0 * s * t, 2.0 * (e - t * t)) / (d * d);
	} else if (u_kind == 2) {
		p	= vec3(cs, t);
		du	= vec3(dcs, 0.0);
		dv	= vec3(0.0, 0.0, 1.0);
	} else if (u_kind == 3) {
		p	= vec3(cs, 1.0) * t;
		du	= vec3(dcs, 0.0) * t;
		dv	= vec3(cs, 1.0);
	} else {
		float f = 1.0 + t * t, a = u_minor;
		vec2 ct = vec2(1.0 - t * t, 2.0 * t) / f, dct = vec2(-4.0 * t, 2.0 * (1.0 - t * t)) / (f * f);
		float r = 1.0 + a * ct.x;
		p	= vec3(r * cs, a * ct.y);
		du	= vec3(r * dcs, 0.0);
		dv	= vec3(a * dct.x * cs, a * dct.y);
	}
	p	= (u_frame * vec4(p, 1.0)).xyz;
	du	= mat3(u_frame) * du;
	dv	= mat3(u_frame) * dv;
}
