#version 300 es
precision highp float;
in vec3 v_direction;
flat in int v_face;
uniform int			u_layer;	// the face drawn on, which is outlined
uniform samplerCube u_texture;
uniform float		u_size;
out vec4 fragColor;

float oblate(vec2 uv, float p) {
	vec2 dist = pow(fract(uv) - 0.5, vec2(p));
	return pow(dist.x + dist.y, 1.0 / p);
}
float disc(float dist, float radius, float edge) {
	return smoothstep(radius + edge, radius - edge, dist);
}

void main() {
	// 1. Project 3D vector to 2D UV of the active face
	vec3 absDir = abs(v_direction);
	float maxAxis = max(absDir.x, max(absDir.y, absDir.z));
	vec2 uv = absDir.x == maxAxis ? v_direction.zy / v_direction.x 
			: absDir.y == maxAxis ? v_direction.xz / v_direction.y
			: v_direction.xy / v_direction.z;

	// how far in from the face's edge, in pixels of the screen: across the face's own plane (as by the dominant axis, a 2x2 block
	// over an edge has its derivatives across two faces), and before any branch, for fwidth
	vec2 across	= v_face < 2 ? v_direction.zy : v_face < 4 ? v_direction.xz : v_direction.xy;
	vec2 inside	= (1.0 - abs(across)) / fwidth(across);

	uv = (uv * 0.5 + 0.5) * u_size; // Map from [-1, 1] to [0, u_size]

	// 3. Draw circles: Distance from center of the "texel"
	float dist = oblate(fract(uv) - 0.5, 4.0);
	float d = length(fwidth(uv));
	float t = smoothstep(0.5, 0.25, d);
	float circleMask = mix(1.0, disc(dist, 0.5, d), t);

	// 4. Explicit lookup at the center of the texel to avoid bleeding
	vec3 snappedDir = floor(v_direction * u_size + 0.5) / u_size;
	vec4 texColor	= textureLod(u_texture, snappedDir, 0.0);

	fragColor = texColor * circleMask;

	// the face drawn on (as array2d.frag outlines the slice drawn on)
	if (v_face == u_layer && min(inside.x, inside.y) < 2.5)
		fragColor = mix(fragColor, vec4(0.35, 0.65, 1.0, 1.0), 0.8);
//	fragColor = texture(u_texture, normalize(v_direction));
}
