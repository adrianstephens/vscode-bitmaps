#version 300 es
#extension GL_GOOGLE_include_directive : enable	// for shader-validator only: readShader removes it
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
out vec4			fragColor;

#include "selected.glsl"

void main() {
	vec4 c = texelFetch(u_image, u_origin + ivec2(gl_FragCoord.xy), 0);
	float d = u_white - u_black;	// (below 0 when black is above white: a picture of values seen inverted)
	vec3 v = max((c.rgb - u_black) / (abs(d) < 1e-6 ? 1e-6 : d), 0.0);
	if (u_clamp > 0.5)
		v = min(v, 1.0);
	fragColor = selected(ivec2(gl_FragCoord.xy), c, vec4(mix(vec3(u_out.x), vec3(u_out.y), pow(v, vec3(1.0 / u_gamma))), c.a));
}
