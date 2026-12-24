// How a texture's colour is shown, for every shader that draws one (included, with #include "colour.glsl", after the precision
// statements: the extension's readShader expands it, and shader-validator follows it).

uniform bool		u_grey;		// the texture is of values (in red), seen through u_window: black at its x, white at its y
uniform vec2		u_window;

uniform bool		u_linear;	// the colour is linear light (HDR, which may go beyond 1): shown sRGB, after these
uniform float		u_exposure;	// stops brighter it is shown
uniform int			u_tone;		// how colour beyond white comes in: 0 clipped, 1 Reinhard (by luminance), 2 ACES (Narkowicz's fit)

uniform vec4		u_hidden;	// (colour) which of red, green, blue and alpha are hidden (1): see picture()

uniform bool		u_mapped;	// (values) voxels coloured by u_colours, not grey (in 3D: unfolded they become grey)
uniform vec2		u_map;
uniform sampler2D	u_colours;

vec3 premultiply(vec4 c) {
	return c.rgb * c.a;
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

// how far v is through window w (0 at its x, 1 at its y)
float through(float v, vec2 w) {
	return (v - w.x) / (w.y - w.x);
}

// A texel as the 2D views show it (straight alpha): values as grey (as opaque as bright), colour in its colour space, of the channels
// not hidden: one of them alone as grey (alpha as it is), and with alpha hidden opaque
vec4 picture(vec4 c) {
	if (u_grey) {
		if (u_mapped)
			return textureLod(u_colours, vec2(through(c.r, u_map), 0.5), 0.0);
		return vec4(clamp(through(c.r, u_window), 0.0, 1.0));
	}
	vec4 on = 1.0 - u_hidden;
	if (dot(on, vec4(1)) == 1.0)
		return vec4(on.a > 0.0 ? vec3(c.a) : shown(vec3(dot(c.rgb, on.rgb))), 1.0);
	return vec4(shown(c.rgb * on.rgb), on.a > 0.0 ? c.a : 1.0);
}
