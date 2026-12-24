#version 300 es
#extension GL_GOOGLE_include_directive : enable	// for shader-validator only: readShader removes it
precision highp float;

#include "colour.glsl"

in vec3				v_direction;
flat in int			v_face;

uniform samplerCube u_texture;
uniform int			u_layer;	// the face drawn on, which is outlined
uniform float		u_size;

out vec4			fragColor;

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
	vec4 texColor	= picture(textureLod(u_texture, snappedDir, 0.0));

	fragColor = texColor * circleMask;

	// the face drawn on (as array2d.frag outlines the slice drawn on)
	if (v_face == u_layer && min(inside.x, inside.y) < 2.5)
		fragColor = mix(fragColor, vec4(0.35, 0.65, 1.0, 1.0), 0.8);
//	fragColor = texture(u_texture, normalize(v_direction));
}
