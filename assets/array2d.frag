#version 300 es
precision highp float;
precision highp sampler2DArray;
uniform sampler2DArray	u_texture;
uniform vec3			u_size;		// x=width, y=height, z=layers
uniform int				u_columns;	// the layers are laid out this many across
uniform float			u_gap;		// with this much space between them (in texels)
uniform vec2			u_viewport;
uniform float			u_scale;
uniform vec2			u_offset;
uniform int				u_layer;	// the one drawn on, which is outlined
out vec4				fragColor;

vec4 background(vec2 frag) {
	ivec2 grid	= ivec2(floor(frag / 64.0));
	int checker = (grid.x + grid.y) & 1;
	return checker == 0
		? vec4(0.24, 0.24, 0.24, 1.0)
		: vec4(0.12, 0.12, 0.12, 1.0);
}

// behind a slice: tinted, so its extent shows where it is transparent
vec4 tint(vec4 back) {
	return vec4(mix(back.rgb, vec3(0.32, 0.42, 0.58), 0.35), 1.0);
}

vec4 blend(vec4 a, vec4 b) {
	return a * (1.0 - b.a) + b;
}

float oblate(vec2 uv, float p) {
	vec2 dist = pow(fract(uv) - 0.5, vec2(p));
	return pow(dist.x + dist.y, 1.0 / p);
}

float disc(float dist, float radius, float edge) {
	return smoothstep(radius + edge, radius - edge, dist);
}

vec4 sampleTex(vec2 uv, int layer) {
	return texture(u_texture, vec3((floor(uv) + 0.5) / u_size.xy, float(layer)));
}

void main() {
	vec2 frag	= vec2(gl_FragCoord.x, u_viewport.y - gl_FragCoord.y);
	fragColor	= background(frag);

	vec2 texel	= (frag - u_offset) / u_scale;
	vec2 pitch	= u_size.xy + u_gap;
	ivec2 cell	= ivec2(floor(texel / pitch));
	int layer	= cell.y * u_columns + cell.x;
	vec2 local	= texel - vec2(cell) * pitch;

	if (texel.x >= 0.0 && texel.y >= 0.0 && cell.x < u_columns && layer < int(u_size.z) && local.x < u_size.x && local.y < u_size.y) {
		vec4 color	= sampleTex(local, layer);
		fragColor	= tint(fragColor);

		if (u_scale >= 10.0) {
			float edge	= 1.0 / u_scale;
			float dist	= oblate(fract(local - 0.5) - 0.5, 4.0);
			vec4 discs	= color * disc(dist, 0.45, edge);
			float t		= clamp((u_scale - 10.0) / 10.0, 0.0, 1.0);
			fragColor	= blend(fragColor, mix(color, discs, t));
		} else {
			fragColor	= blend(fragColor, color);
		}

		// the slice drawn on, when there are others to tell it from
		if (layer == u_layer && u_size.z > 1.0) {
			vec2 inside = min(local, u_size.xy - local) * u_scale;
			if (min(inside.x, inside.y) < 1.5)
				fragColor = mix(fragColor, vec4(0.35, 0.65, 1.0, 1.0), 0.8);
		}
	}
}
