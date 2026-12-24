#version 300 es
#extension GL_GOOGLE_include_directive : enable	// for shader-validator only: readShader removes it
// The room's depth, as a headset senses it, made millimetres across one eye's view (in two bytes, low then high; 0 where it is not known),
// in a texture as coarse as the headset's, whatever form the headset gives it in. The model's shaders weigh it (roomdepth.glsl).
// What is near a tracked hand is left out (0): there the depth is the hand's, as it was a little while ago (the sensor lags), and the
// hands are drawn from tracking instead; the nearer as the hand has lately moved faster (u_handMargin).
//
// The page puts after the first line what kind of texture the headset gives:
//	ARRAY	a texture array, u_layer the eye's
//	USHORT	integer texels (an unsigned sampler)
// and u_kind says what its texels hold:
//	0	depth buffer values (0 to 1 between u_nearFar, far 0 for none), as a Quest's are
//	1	luminance-alpha: a 16 bit number in two bytes, low then high; times u_rawToMetres
//	2	a number (a float, or with USHORT the integer); times u_rawToMetres
precision highp float;
precision highp int;

#ifdef USHORT
	#ifdef ARRAY
uniform highp usampler2DArray u_depth;
	#else
uniform highp usampler2D u_depth;
	#endif
#else
	#ifdef ARRAY
uniform highp sampler2DArray u_depth;
	#else
uniform highp sampler2D u_depth;
	#endif
#endif
uniform int		u_layer;
uniform int		u_kind;
uniform mat4	u_fromView;		// normalized view coordinates (from the top left, y down) to the depth texture's
uniform float	u_rawToMetres;
uniform vec2	u_nearFar;
uniform mat4	u_unprojectView;	// the eye's clip space to its view space
uniform mat4	u_eyeToRef;			// and that to the reference space, where the hands are
uniform vec2	u_handMargin;		// how near each hand the room's depth is taken to be the hand's

#include "hands.glsl"

in vec2 v_ndc;
out vec4 fragColor;

void main() {
	vec2 at = (u_fromView * vec4(v_ndc.x * 0.5 + 0.5, 0.5 - v_ndc.y * 0.5, 0.0, 1.0)).xy;
	fragColor = vec4(0.0, 0.0, 0.0, 1.0);
	if (any(lessThan(at, vec2(0.0))) || any(greaterThan(at, vec2(1.0))))
		return;
	// (its rows from the bottom up, as GL draws them: so they are on a Quest, where three.js reads them so)
	at.y = 1.0 - at.y;
#ifdef ARRAY
	ivec2 size	= textureSize(u_depth, 0).xy;
	ivec3 texel	= ivec3(min(ivec2(at * vec2(size)), size - 1), u_layer);
#else
	ivec2 size	= textureSize(u_depth, 0);
	ivec2 texel	= min(ivec2(at * vec2(size)), size - 1);
#endif

#ifdef USHORT
	float raw	= float(texelFetch(u_depth, texel, 0).r);
	float z		= raw / 65535.0;
#else
	vec4 t		= texelFetch(u_depth, texel, 0);
	float raw	= u_kind == 1 ? dot(t.ra, vec2(255.0, 256.0 * 255.0)) : t.r;
	float z		= t.r;
#endif
	float metres;
	if (u_kind == 0) {
		if (z >= 1.0)			// (nothing there, or as far as can be)
			return;
		float n = u_nearFar.x, f = u_nearFar.y;
		metres = f > 0.0 ? n * f / (f - z * (f - n)) : n / (1.0 - z);
	} else {
		metres = raw * u_rawToMetres;
	}
	if (u_handOn.x + u_handOn.y > 0.0) {
		vec4 q		= u_unprojectView * vec4(v_ndc, 1.0, 1.0);
		vec3 ray	= q.xyz / q.w;
		vec3 p		= (u_eyeToRef * vec4(ray * (metres / -ray.z), 1.0)).xyz;
		for (int h = 0; h < 2; h++)
			if (u_handOn[h] > 0.5 && handGap(h, p) < u_handMargin[h])
				return;
	}
	float mm = clamp(floor(metres * 1000.0 + 0.5), 0.0, 65535.0);	// (0: not known)
	fragColor = vec4(mod(mm, 256.0), floor(mm / 256.0), 0.0, 255.0) / 255.0;
}
