#version 300 es
// A texture's next level, from the one above: each pixel the mean of the 2 x 2 above it (an odd row or column's last left out), and
// for a volume of the two slices it is made from (u_next: the same slice, for any other). Averaged in linear light where u_srgb. The
// pixel drawn at gl_FragCoord (i + 0.5, j + 0.5) is row j, column i, of what is read back.
precision highp float;
precision highp int;

uniform sampler2D	u_image;
uniform sampler2D	u_next;
uniform bool		u_grey;		// the level above is grey, in red
uniform bool		u_srgb;
uniform ivec2		u_origin;	// where this pass's own (0, 0) is in the level
out vec4			fragColor;

vec3 toLinear(vec3 c) {
	return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), greaterThan(c, vec3(0.04045)));
}
vec3 toSrgb(vec3 c) {
	return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, greaterThan(c, vec3(0.0031308)));
}

vec4 at(sampler2D image, ivec2 p) {
	vec4 c = texelFetch(image, min(p, textureSize(image, 0) - 1), 0);
	c = u_grey ? vec4(c.rrr, 1.0) : c;
	return u_srgb ? vec4(toLinear(clamp(c.rgb, 0.0, 1.0)), c.a) : c;
}

void main() {
	ivec2 p = 2 * (u_origin + ivec2(gl_FragCoord.xy));
	vec4 sum = vec4(0);
	for (int i = 0; i < 4; i++)
		sum += at(u_image, p + ivec2(i & 1, i >> 1)) + at(u_next, p + ivec2(i & 1, i >> 1));
	vec4 c = sum / 8.0;
	fragColor = u_srgb ? vec4(toSrgb(c.rgb), c.a) : c;
}
