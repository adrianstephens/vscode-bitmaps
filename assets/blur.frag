#version 300 es
#extension GL_GOOGLE_include_directive : enable	// for shader-validator only: readShader removes it
// One pass of a separable kernel (raster.ts's separablePasses: a gaussian blur, or a kernel made of a row and a column), along a line of
// the image, its weights in u_weights. The first pass reads the image itself and writes into a float target; the second reads that along
// the other way. A smoothing kernel (u_smooth) weights the colours by their alpha, so that a transparent pixel lends none of its colour,
// and the second pass gives them back, not premultiplied; any other works on the colours alone (their luminance, if `u_grey`), which the
// first pass keeps as they come (below 0 too), and the second adds u_bias and leaves the alpha. The pixel drawn at gl_FragCoord
// (i + 0.5, j + 0.5) is row j, column i, of what is read back, as an image has them.
precision highp float;
precision highp int;
uniform sampler2D	u_image;	// the first pass: rgba, not premultiplied; the second: what the first drew
uniform ivec2		u_origin;	// where this pass's own (0, 0) is in u_image
uniform ivec2		u_step;		// one tap along: (1, 0) or (0, 1)
uniform int			u_radius;	// the taps either side
uniform sampler2D	u_weights;	// the 2 * u_radius + 1 weights, from the most negative tap, in r: 256 a row
uniform float		u_first;	// 1: the first pass
uniform sampler2D	u_original;	// the image itself, for the sharpen and the alpha a kernel leaves
uniform ivec2		u_originalAt;	// where the pixel drawn first is in it
uniform float		u_amount;	// above 0: sharpen by this much
uniform float		u_smooth;	// 1: a smoothing kernel (colours weighted by their alpha); 0: any other
uniform float		u_plain;	// 1 (smoothing): the values are on their own, in every channel (a mask), and not colours weighted by their alpha
uniform float		u_grey;		// 1 (any other): from the luminance, to grey
uniform float		u_bias;		// (any other) added to what it makes
uniform float		u_clamp;	// (any other) 1: what it makes is kept within 0..1; 0 (linear light): only above 0
uniform float		u_zero;		// 1: beyond the edge is nothing, and not the edge's own
uniform vec4		u_fill;		// or (with u_zero) this, for a mask, which is what it is outside its pixels

out vec4			fragColor;

#include "selected.glsl"

// what the first pass takes of a pixel of the image
vec4 taken(vec4 c) {
	if (u_smooth > 0.5)
		return u_plain > 0.5 ? c : vec4(c.rgb * c.a, c.a);
	return vec4(u_grey > 0.5 ? vec3(dot(c.rgb, vec3(0.299, 0.587, 0.114))) : c.rgb, 0.0);
}

void main() {
	ivec2 size	= textureSize(u_image, 0);
	ivec2 at	= u_origin + ivec2(gl_FragCoord.xy);
	vec4 sum	= vec4(0.0);
	for (int i = -u_radius; i <= u_radius; i++) {
		int k	= i + u_radius;
		float w	= texelFetch(u_weights, ivec2(k & 255, k >> 8), 0).r;
		ivec2 q	= at + u_step * i;
		if (u_zero > 0.5 && (any(lessThan(q, ivec2(0))) || any(greaterThanEqual(q, size)))) {
			sum	+= u_fill * w;
			continue;
		}
		vec4 c	= texelFetch(u_image, clamp(q, ivec2(0), size - 1), 0);
		sum		+= (u_first > 0.5 ? taken(c) : c) * w;
	}
	if (u_first > 0.5 || (u_smooth > 0.5 && u_plain > 0.5)) {
		fragColor = sum;
		return;
	}
	ivec2 p = u_originalAt + ivec2(gl_FragCoord.xy);
	vec4 c	= texelFetch(u_original, p, 0);
	vec4 now;
	if (u_smooth > 0.5) {
		now = sum.a > 0.0 ? vec4(sum.rgb / sum.a, sum.a) : vec4(0.0);
		if (u_amount > 0.0)
			now = vec4(c.a > 0.0 ? c.rgb + (c.rgb - now.rgb) * u_amount : c.rgb, c.a);
	} else {
		now = vec4(u_clamp > 0.5 ? clamp(sum.rgb + u_bias, 0.0, 1.0) : max(sum.rgb + u_bias, 0.0), c.a);
	}
	fragColor = selected(p, c, now);
}
