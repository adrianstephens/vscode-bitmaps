#version 300 es
// The menu's icons as thick glass over the picture: what is behind is blurred (a mip of it), bent towards the rim as a lens would
// bend it, split a little into its colours there, made more vivid, and lit along the rim; with a soft shadow round it.
precision highp float;

flat in vec4 v_rect;
flat in vec4 v_shape;
flat in vec4 v_tint;
in vec2 v_px;
out vec4 o;

uniform sampler2D backdrop;
uniform vec2 view;
uniform vec4 source;		// where the picture is in the overlay: x, y, width, height
uniform vec4 base;			// the glass's own tint: rgb (premultiplied) and alpha
uniform float blurLod;		// how far down the mips to look

float sdf(vec2 p) {
	vec2 half_ = v_rect.zw * 0.5;
	float r = min(v_shape.x, min(half_.x, half_.y));
	vec2 d = abs(p - (v_rect.xy + half_)) - (half_ - r);
	return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0) - r;
}

vec3 behind(vec2 p, float lod) {
	vec2 uv = (p - source.xy) / source.zw;
	return textureLod(backdrop, clamp(uv, 0.0, 1.0), lod).rgb;
}

void main() {
	float opacity = v_shape.y;
	float d = sdf(v_px);
	if (d > 0.0) {
		// the shadow, a little below
		float s = exp(-max(sdf(v_px - vec2(0.0, 2.0)), 0.0) / 4.5) * 0.30 * opacity;
		o = vec4(0.0, 0.0, 0.0, s) * smoothstep(12.0, 0.0, d);
		return;
	}

	float depth = min(v_rect.z, v_rect.w) * 0.5;
	float inward = clamp(-d / (depth * 0.5), 0.0, 1.0);		// 0 at the rim, 1 well inside
	vec2 e = vec2(0.75, 0.0);
	vec2 n = normalize(vec2(sdf(v_px + e.xy) - sdf(v_px - e.xy), sdf(v_px + e.yx) - sdf(v_px - e.yx)) + 1e-6);
	vec2 bend = -n * pow(1.0 - inward, 3.0) * depth * 0.55;	// from further in, so a convex lens

	vec3 col = vec3(behind(v_px + bend, blurLod).r, behind(v_px + bend * 1.06, blurLod).g, behind(v_px + bend * 1.12, blurLod).b);
	col = mix(vec3(dot(col, vec3(0.299, 0.587, 0.114))), col, 1.5);
	col = col * (1.0 - base.a) + base.rgb;
	col = col * (1.0 - v_tint.a) + v_tint.rgb;

	float rim  = smoothstep(1.5, 0.0, -d);
	float spec = pow(max(dot(-n, normalize(vec2(-0.6, -0.8))), 0.0), 4.0) * (1.0 - inward) * 0.8;
	col += rim * 0.3 + spec;

	float a = smoothstep(0.0, -1.0, d) * opacity;
	o = vec4(col * a, a);
}
