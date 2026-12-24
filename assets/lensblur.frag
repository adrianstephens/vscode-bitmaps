#version 300 es
#extension GL_GOOGLE_include_directive : enable	// for shader-validator only: readShader removes it
// A lens blur (Filters > Lens Blur), as a gather: each pixel of the image is spread over the lens's aperture (its circle of confusion, as wide
// as how far its depth is from what is sharp says), and what a pixel shows is what the apertures over it bring, each at its share of its
// light. It looks for them along a spiral over the widest there can be, turned a different way at each pixel and with its steps out
// shifted, so that too few samples are noise and not rings or a pattern. A pixel farther than the one being drawn is spread no wider than that one is, so what is far does not bleed over a
// sharp edge in front of it, while what is near and blurred spreads over what is behind it.
// The aperture is a disc, or a polygon of `u_blades` blades (curved toward the disc by `u_curvature`, turned by `u_rotation`), and the
// light across it is even, or brighter toward its rim (`u_rim` above 0, a soap bubble) or its middle (below 0, soft).
// One pass: u_image is the image itself (rgba, not premultiplied; one channel in red), and u_other its depth over the same pixels, in red,
// 0 the farthest and 1 the nearest. The pixel drawn at gl_FragCoord (i + 0.5, j + 0.5) is row j, column i, of what is read back.
precision highp float;
precision highp int;
uniform sampler2D	u_image;
uniform ivec2		u_origin;	// where this pass's own (0, 0) is in u_image (and in u_other)
uniform sampler2D	u_other;	// the depth
uniform float		u_focus;	// the depth in focus, 0..1
uniform float		u_band;		// and as far either side of it, as sharp (the depth of field), 0..1
uniform float		u_radius;	// the widest aperture's radius, in pixels: that of the depth farthest from what is sharp
uniform int			u_samples;	// along the spiral
uniform int			u_blades;	// the aperture's: 0 a disc, else a polygon of these many sides
uniform float		u_curvature;	// 0: straight blades, 1: a disc
uniform float		u_rotation;	// the polygon turned by this (radians)
uniform float		u_area;		// the aperture's area at a radius of 1 (pi for a disc)
uniform float		u_rim;		// -1..1: the light across the aperture, brighter in the middle (below 0) or toward the rim (above)
uniform float		u_bright;	// 0..1: how much brighter highlights are made, as they show through a lens
uniform float		u_threshold;	// what is a highlight: a colour whose brightest channel is above this (0..1)
out vec4			fragColor;

#include "selected.glsl"

const float GOLDEN = 2.39996323;	// (the golden angle)

float depthAt(ivec2 p, ivec2 size) {
	return texelFetch(u_other, clamp(p, ivec2(0), size - 1), 0).r;
}
// the radius of a depth's aperture: none within the band either side of the focus, the most at the depth farthest from it
float confusion(float d) {
	float most = max(u_focus, 1.0 - u_focus) - u_band;
	return u_radius * clamp((abs(d - u_focus) - u_band) / max(most, 1e-3), 0.0, 1.0);
}
// how far the aperture reaches in a direction, of its radius: 1 for a disc; for a polygon, out to its side there (its corners at 1), and
// as much nearer 1 as its blades are curved
float extent(vec2 o) {
	if (u_blades < 3)
		return 1.0;
	float side = 6.28318531 / float(u_blades), a = mod(atan(o.y, o.x) - u_rotation, side) - side * 0.5;
	return mix(cos(side * 0.5) / cos(a), 1.0, u_curvature);
}
// the light at a place across an aperture of radius `c`, `t` of the way out to its edge: even, or more toward the rim or the middle (the same
// light in all); only as the aperture grows (one of a pixel or two has no rim to speak of, and with too few samples on it, it would show)
float across(float t, float c) {
	return max(1.0 + u_rim * smoothstep(1.0, 6.0, c) * (2.0 * t * t - 1.0), 0.0);
}
// a pixel's light, premultiplied, spread over an aperture of radius `c`: its highlights brightened as much as they are spread (one that is
// sharp is as it was)
vec4 light(vec4 col, float c) {
	vec3 rgb = col.rgb;
	if (u_bright > 0.0) {
		float v = max(rgb.r, max(rgb.g, rgb.b)), over = max(0.0, v - u_threshold) / max(1.0 - u_threshold, 1e-3);
		rgb *= 1.0 + 4.0 * u_bright * over * over * smoothstep(1.0, 8.0, c);
	}
	return vec4(rgb * col.a, col.a);
}
// (a hash: lowbias32, whose bits are as good as random, with no pattern across the picture)
uint hash(uint x) {
	x ^= x >> 16; x *= 0x7feb352du;
	x ^= x >> 15; x *= 0x846ca68bu;
	return x ^ (x >> 16);
}
// two numbers 0..1 for a pixel: how the spiral is turned there, and how far out along each of its steps its samples are
vec2 jitter(ivec2 p) {
	uint h = hash(uint(p.x) * 1973u + uint(p.y) * 9277u + 26699u), g = hash(h);
	return vec2(h >> 8, g >> 8) / 16777216.0;
}

// What the pixels along a spiral of `n` samples out to `radius` (missing out those nearer than `inner`, which another has) bring to the pixel
// `at` (of depth `d`, blurred by `c`), each standing for its share of the spiral's disc.
void gather(ivec2 at, ivec2 size, float d, float c, int n, float radius, float inner, vec2 j, inout vec4 sum, inout float total) {
	float share	= 3.14159265 * radius * radius / float(n), spin = j.x * 6.28318531;
	for (int k = 0; k < n; k++) {
		float r		= radius * sqrt((float(k) + j.y) / float(n)), a = float(k) * GOLDEN + spin;
		if (r < inner)
			continue;
		ivec2 q		= at + ivec2(round(r * vec2(cos(a), sin(a))));
		if (q == at || any(lessThan(q, ivec2(0))) || any(greaterThanEqual(q, size)))
			continue;
		float dq	= depthAt(q, size), cq = confusion(dq);
		if (dq < d)
			cq = min(cq, c);	// (what is farther is hidden behind this, as wide as this is blurred)
		// (whether this pixel is within q's aperture: from q to here, against how far it reaches that way)
		vec2 o		= vec2(at - q);
		float edge	= cq * extent(o), dist = length(o);
		float reach	= clamp(edge - dist + 0.5, 0.0, 1.0);
		if (reach <= 0.0)
			continue;
		float w		= reach * share * across(min(dist / max(edge, 1e-3), 1.0), cq) / max(u_area * cq * cq, 1.0);
		sum		+= w * light(texelFetch(u_image, q, 0), cq);
		total	+= w;
	}
}

void main() {
	ivec2 size	= textureSize(u_image, 0);
	ivec2 at	= u_origin + ivec2(gl_FragCoord.xy);
	vec4 was	= texelFetch(u_image, at, 0);
	float d		= depthAt(at, size), c = confusion(d);

	// itself, all its light on its own pixel if it is sharp, or spread over its aperture (from its middle)
	float own	= across(0.0, c) / max(u_area * c * c, 1.0);
	vec4 sum	= light(was, c) * own;
	float total	= own;

	// What is near it closely, where its own blur (and that of what is about as blurred) reaches: what the widest spiral has too few samples
	// in, where the blur is small. Then the rest, out to the widest, for what is more blurred and reaches it from farther off.
	vec2 j		= jitter(at);
	float inner	= min(max(2.0 * c + 2.0, 3.0), u_radius);
	if (inner < u_radius * 0.7)
		gather(at, size, d, c, int(clamp(ceil(3.14159265 * inner * inner), 8.0, 96.0)), inner, 0.0, j.yx, sum, total);
	else
		inner = 0.0;
	gather(at, size, d, c, max(u_samples, 1), u_radius, inner, j, sum, total);

	if (total <= 1e-6) {		// (no light reaches it: a bright rim takes all of it from the middle)
		fragColor = was;
		return;
	}
	vec4 got	= sum / total;
	vec4 now	= vec4(got.a > 0.0 ? got.rgb / got.a : vec3(0.0), got.a);
	fragColor	= selected(at, was, now);
}
