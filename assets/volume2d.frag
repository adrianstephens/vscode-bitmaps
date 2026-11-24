#version 300 es
precision highp float;
precision highp sampler3D;
uniform sampler3D	u_texture;
uniform bool		u_grey;		// the texture is of values (in red), seen through u_window (black at its x, white at its y), as opaque as bright
uniform vec2		u_window;
uniform bool		u_linear;	// the colour is linear light (HDR, which may go beyond 1): shown sRGB, after these
uniform float		u_exposure;	// stops brighter it is shown
uniform int			u_tone;		// how colour beyond white comes in: 0 clipped, 1 Reinhard (by luminance), 2 ACES (Narkowicz's fit)
uniform vec3		u_size;		// x=width, y=height, z=slices
uniform int			u_columns;	// the slices are laid out this many across
uniform float		u_gap;		// with this much space between them (in texels)
uniform int			u_layer;	// the one drawn on, which is outlined
uniform vec2		u_viewport;
uniform float		u_scale;
uniform vec2		u_offset;
out vec4			fragColor;

vec4 background(vec2 frag) {
	ivec2 grid	= ivec2(floor(frag / 64.0));
	int checker = (grid.x + grid.y) & 1;
	return checker == 0
		? vec4(0.24, 0.24, 0.24, 1.0)
		: vec4(0.12, 0.12, 0.12, 1.0);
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
// behind a slice: tinted, so its extent shows where it is transparent
vec4 tint(vec4 back) {
	return vec4(mix(back.rgb, vec3(0.32, 0.42, 0.58), 0.35), 1.0);
}

// (as bitmap.frag shows linear light)
vec3 srgb(vec3 c) {
	return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}
vec3 shown(vec3 c) {
	if (!u_linear)
		return c;
	c = max(c * exp2(u_exposure), 0.0);
	if (u_tone == 1)
		c /= 1.0 + dot(c, vec3(0.2126, 0.7152, 0.0722));
	else if (u_tone == 2)
		c = c * (2.51 * c + 0.03) / (c * (2.43 * c + 0.59) + 0.14);
	return srgb(clamp(c, 0.0, 1.0));
}

vec4 sampleTex(vec2 uv, int layer) {
	vec3 pixelUV = vec3((floor(uv) + 0.5) / u_size.xy, (float(layer) + 0.5) / u_size.z);
	vec4 c = texture(u_texture, pixelUV);
	c = u_grey ? vec4(clamp((c.r - u_window.x) / (u_window.y - u_window.x), 0.0, 1.0)) : vec4(shown(c.rgb), c.a);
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
