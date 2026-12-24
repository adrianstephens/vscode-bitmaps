#version 300 es
#extension GL_GOOGLE_include_directive : enable	// for shader-validator only: readShader removes it
precision highp float;

#include "colour.glsl"

uniform sampler2D	u_texture;

//modes:
// 0: direct
// 1: srgb	(clipped)
// 2: srgb	(reinhard)
// 3: srgb	(aces)
// 8: grey (windowed)
// 9: grey (colorised)


uniform vec2		u_size;
uniform vec2		u_viewport;
uniform float		u_scale;
uniform vec2		u_offset;

out vec4			fragColor;

const float HEX_A	= 0.620403;	// ≈ sqrt(2.0 / (3.0 * sqrt(3.0)))
const float SQRTrPI	= 0.5641895835477; // sqrt(1.0 / pi)

vec4 sampleTex(vec2 uv) {
	vec4 c = texture(u_texture, (floor(uv) + 0.5) / u_size);
	return picture(c);
}

vec3 toCMY(vec3 rgb) {
	return 1.0 - rgb;
}

vec2 texelToHex(vec2 uv) {
	return vec2(
		uv.x - uv.y * 0.57735026919,	// 1/sqrt(3)
		uv.y * 1.15470053838			// 2/sqrt(3)
	);
}
vec2 hexToTexel(ivec2 h) {
	float q = float(h.x);
	float r = float(h.y);
	return vec2(
		q + 0.5 * r,
		r * 0.86602540378	// sqrt(3)/2
	);
}

const ivec2 neighbor[7] = ivec2[7](ivec2(0, 0), ivec2(1, 0), ivec2(1, -1), ivec2(0, -1), ivec2(-1, 0), ivec2(-1, 1), ivec2(0, 1));

vec3 sampleHexRGB(vec2 uv, float scale, float edge) {
	// 1. texel -> hex space
	ivec2	base	= ivec2(round(texelToHex(uv) / HEX_A));
	vec3	result	= vec3(0.0);

	// 7 neighbors (center + 6)
	for (int i = 0; i < 7; i++) {
		ivec2 hex = base + neighbor[i];

		// 2. hex -> texel center
		vec2 center = hexToTexel(hex) * HEX_A;
		float dist = length(uv - center);

		vec3 texel = toCMY(premultiply(sampleTex(center)));
		//vec3 texel = premultiply(sampleTex(center));

		// 3. assign channel from hex index
		int channel = (hex.x + 2 * hex.y) % 3;
		if (channel == 0)
			result.r += disc(dist, texel.r * scale, edge);
		else if (channel == 1)
			result.g += disc(dist, texel.g * scale, edge);
		else
			result.b += disc(dist, texel.b * scale, edge);
	}

	return result;
}

void main() {
	vec2 frag	= vec2(gl_FragCoord.x, u_viewport.y - gl_FragCoord.y);
	fragColor = background(frag);

	vec2 texel = (frag - u_offset) / u_scale;	// texel coordinates in top-left space

	if (texel.x >= 0.0 && texel.y >= 0.0 && texel.x < u_size.x && texel.y < u_size.y) {
		//vec4 color = premultiply(sampleTex(texel));
		vec4 color = sampleTex(texel);
		color.rgb *= color.a;	// the texture is not premultiplied; blend() expects it to be

		if (u_scale >= 10.0) {
			float edge = 1.0 / u_scale;
			float dist = oblate(fract(texel - 0.5) - 0.5, 4.0);
			vec4 discs = color * disc(dist, 0.45, edge);

			//vec3	discs = sampleHexRGB(texel, SQRTrPI, edge);// * HEX_A));
			//vec3	discs = toCMY(sampleHexRGB(texel, SQRTrPI, edge));
			float t		= clamp((u_scale - 10.0) / 10.0, 0.0, 1.0);
			//fragColor	= vec4(mix(color, discs, t), 1.0);
			fragColor	= blend(fragColor, mix(color, discs, t));
		} else {
			fragColor	= blend(fragColor, color);
		}
	}
}
