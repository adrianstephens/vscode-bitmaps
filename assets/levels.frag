#version 300 es
// The levels filter: the colours of an area of the image, the black and white points stretched to black and white and the middle
// bent by the gamma; the alpha is left alone. The pixel drawn at gl_FragCoord (i + 0.5, j + 0.5) is row j, column i, of what is read back.
precision highp float;
precision highp int;
uniform sampler2D	u_image;	// rgba, not premultiplied
uniform ivec2		u_origin;	// where this pass's own (0, 0) is in u_image
uniform float		u_black;	// as the texture has them (0..1, or a picture of values' own: black may be above white)
uniform float		u_white;
uniform float		u_gamma;	// above 1 lightens the middle
uniform vec2		u_out;		// what black and white become (0 and 1, or a picture of values' window)
uniform float		u_clamp;	// 1: kept within them; 0 (linear light): beyond white goes on
// Only for the filter shown on the picture as it is changed (see paint.ts's previewShade), which draws into the picture's own texture:
// the filter is limited to the selection's box, and the mask's coverage says how much of it a pixel takes. (Off, in the filter's own passes.)
uniform sampler2D	u_selection;	// the selection's coverage over its box, in r (when u_masked)
uniform ivec4		u_selected;		// the selection's box: its least corner, and the one past its greatest
uniform float		u_bounded;		// 1: limited to the selection, 0: all of it
uniform float		u_masked;		// 1: the box has u_selection's coverage, 0: all of it is selected
out vec4			fragColor;

vec4 selected(ivec2 p, vec4 was, vec4 now) {
	if (u_bounded < 0.5)
		return now;
	if (any(lessThan(p, u_selected.xy)) || any(greaterThanEqual(p, u_selected.zw)))
		return was;
	ivec2 s = p - u_selected.xy;
	float cover	= u_masked > 0.5 ? texelFetch(u_selection, s, 0).r : 1.0;
	float a		= mix(was.a, now.a, cover);
	return vec4(a > 0.0 ? mix(was.rgb * was.a, now.rgb * now.a, cover) / a : now.rgb, a);
}

void main() {
	vec4 c = texelFetch(u_image, u_origin + ivec2(gl_FragCoord.xy), 0);
	float d = u_white - u_black;	// (below 0 when black is above white: a picture of values seen inverted)
	vec3 v = max((c.rgb - u_black) / (abs(d) < 1e-6 ? 1e-6 : d), 0.0);
	if (u_clamp > 0.5)
		v = min(v, 1.0);
	fragColor = selected(ivec2(gl_FragCoord.xy), c, vec4(mix(vec3(u_out.x), vec3(u_out.y), pow(v, vec3(1.0 / u_gamma))), c.a));
}
