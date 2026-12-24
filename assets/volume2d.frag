#version 300 es
#extension GL_GOOGLE_include_directive : enable	// for shader-validator only: readShader removes it
precision highp float;
precision highp sampler3D;

#include "colour.glsl"

uniform sampler3D	u_texture;

uniform vec3		u_size;		// x=width, y=height, z=slices
uniform int			u_columns;	// the slices are laid out this many across
uniform float		u_gap;		// with this much space between them (in texels)
uniform vec2		u_viewport;
uniform float		u_scale;
uniform vec2		u_offset;
uniform int			u_layer;	// the one drawn on, which is outlined

out vec4			fragColor;

vec4 sampleTex(vec2 uv, int layer) {
	vec3 pixelUV = vec3((floor(uv) + 0.5) / u_size.xy, (float(layer) + 0.5) / u_size.z);
	vec4 c = texture(u_texture, pixelUV);
	c = picture(c);
	return vec4(c.rgb * c.a, c.a);	// the texture is straight alpha, blend() wants it premultiplied
}

void main() {
	vec2 frag	= vec2(gl_FragCoord.x, u_viewport.y - gl_FragCoord.y);
	fragColor	= background(frag);

	vec2 texel	= (frag - u_offset) / u_scale;	// texel coordinates in top-left space
	vec2 pitch	= u_size.xy + u_gap;
	ivec2 cell	= ivec2(floor(texel / pitch));
	int layer	= cell.y * u_columns + cell.x;
	vec2 local	= texel - vec2(cell) * pitch;

	if (texel.x >= 0.0 && texel.y >= 0.0 && cell.x < u_columns && layer < int(u_size.z) && local.x < u_size.x && local.y < u_size.y) {
		vec4 color = sampleTex(local, layer);
		fragColor	= tint(fragColor);
		if (u_scale >= 10.0) {
			float edge = 1.0 / u_scale;
			float dist = oblate(fract(local - 0.5) - 0.5, 4.0);
			vec4 discs = color * disc(dist, 0.45, edge);
			float t = clamp((u_scale - 10.0) / 10.0, 0.0, 1.0);
			color = mix(color, discs, t);
		}
		fragColor = blend(fragColor, color);

		// the slice drawn on, when there are others to tell it from
		if (layer == u_layer && u_size.z > 1.0) {
			vec2 inside = min(local, u_size.xy - local) * u_scale;
			if (min(inside.x, inside.y) < 1.5)
				fragColor = mix(fragColor, vec4(0.35, 0.65, 1.0, 1.0), 0.8);
		}
	}
}
