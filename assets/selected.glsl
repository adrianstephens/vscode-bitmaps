// (included by the filters' shaders: blur, convolve, levels, mix, lensblur)
// Only for the filter shown on the picture as it is changed (see paint.ts's previewShade), which draws into the picture's own texture:
// the filter is limited to the selection's box, and the mask's coverage says how much of it a pixel takes. (Off, in the filter's own passes.)
uniform sampler2D	u_selection;	// the selection's coverage over its box, in r (when u_masked)
uniform ivec4		u_selected;		// the selection's box: its least corner, and the one past its greatest
uniform float		u_bounded;		// 1: limited to the selection, 0: all of it
uniform float		u_masked;		// 1: the box has u_selection's coverage, 0: all of it is selected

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
