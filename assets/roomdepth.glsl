// The room's depth, in a headset's AR: what of the model is behind something in the room (a table, a wall) fades out, softly at the
// edges, where the room's depth (much coarser than the picture) is weighed over the texels around the pixel. The page has it from
// WebXR as each eye sees it (u_room); the native viewer from the headset's own depth scan, seen from its depth cameras (u_roomScan). The hands are tracked
// (hands.glsl): what they are in front of goes, along each pixel's sight line, as they are this frame (the room's depth lags, and is
// left out around them: see xrdepth.frag). Included by the model's shaders, which pass what they would draw through roomed() with the
// depth they give it.

#include "hands.glsl"

uniform highp sampler2D	u_room;			// the eye's view of the room: millimetres in two bytes (low, high), rows from the bottom; 0 not known
uniform vec4			u_roomView;		// the eye's viewport (x, y, width, height) in the framebuffer's pixels; width 0 for no room
uniform float			u_roomDepth;	// 1 where there is the room's depth as the eye sees it (u_room), 2 as the scan does (u_roomScan); else only the hands
uniform vec2			u_roomNearFar;	// the eye's projection's near and far, for how far a depth buffer value is
uniform mat4			u_roomUnproject;	// the eye's clip space to the reference space, where the hands are
uniform vec3			u_roomEye;		// and the eye there
uniform highp sampler2DArray	u_roomScan;	// the scan: depth buffer values, a layer for each eye
uniform mat4			u_roomScanProj;	// the reference space into the clip space of this eye's layer of the scan
uniform vec2			u_roomScanNearFar;	// the scan's projection's near and far (far 0: infinitely far)
uniform float			u_roomScanLayer;

const float ROOM_SOFT	= 0.001;		// metres either side of the room's surface over which the model fades
const float ROOM_REACH	= 1.0;			// texels from the pixel the room is weighed over (every one within it is read: 36 for 3)
const float SCAN_SOFT	= 0.01;			// of the distance, either side of the scan's surface (it is coarse and a little noisy)
const float HAND_SOFT	= 0.003;		// metres either side of a hand's surface over which what it is in front of fades

float roomMetres(ivec2 t) {
	vec4 c = texelFetch(u_room, t, 0);
	return (c.r * 255.0 + c.g * 65280.0) * 0.001;
}

// how much of what is drawn at `depth` the room's depth leaves seen
float roomSeen(float depth) {
	float	n			= u_roomNearFar.x, f = u_roomNearFar.y;
	float	metres		= n * f / (f - depth * (f - n));
	ivec2	size		= textureSize(u_room, 0);
	vec2	at			= (gl_FragCoord.xy - u_roomView.xy) / u_roomView.zw * vec2(size) - 0.5;	// in texels, from the first one's middle
	// every texel within the reach, weighed by how far its middle is from the pixel: the weights fall to nothing at the reach, so the
	// fade is smooth as the pixel moves
	int across		= int(2.0 * ceil(ROOM_REACH));
	ivec2 first		= ivec2(floor(at)) - across / 2 + 1;
	float seen = 0.0, total = 0.0;
	for (int j = 0; j < across; j++) {
		for (int i = 0; i < across; i++) {
			ivec2 t		= first + ivec2(i, j);
			vec2 d		= abs(vec2(t) - at);
			float w		= max(0.0, ROOM_REACH - d.x) * max(0.0, ROOM_REACH - d.y);
			if (w != 0.0) {
				float room	= roomMetres(clamp(t, ivec2(0), size - 1));
				seen	+= w * (room <= 0.0 ? 1.0 : 1.0 - smoothstep(-ROOM_SOFT, ROOM_SOFT, metres - room));
				total	+= w;
			}
		}
	}
	return total > 0.0 ? seen / total : 1.0;
}

// how far along the scan's sight line a depth buffer value of its is
float scanMetres(float d) {
	float n = u_roomScanNearFar.x, f = u_roomScanNearFar.y;
	return f > 0.0 ? n * f / (f - d * (f - n)) : n / max(1.0 - d, 1e-6);
}

// How much of a point (in the reference space) the scan leaves seen. The scan's depth buffer values are interpolated between its texels
// (a cubic B-spline over the 4x4 around the point, which is smooth and never overshoots) and the point compared with that once: so the
// edge of something in front runs between the texels along a smooth curve, rather than following them as a staircase, as it does when
// each texel is compared on its own and the answers are averaged. (The values are nearly the inverse of the distance, which puts the
// edge about midway between a near thing's texels and a far one's.) Texels the sensor has no reading for (often along a finger's edge)
// are left out and the rest weighed again, rather than taken for nothing in front.
vec4 splineWeights(float f) {
	float g = 1.0 - f;
	return vec4(g * g * g, 4.0 - 6.0 * f * f + 3.0 * f * f * f, 4.0 - 6.0 * g * g + 3.0 * g * g * g, f * f * f) / 6.0;
}
float scanSeen(vec3 at) {
	vec4	c		= u_roomScanProj * vec4(at, 1.0);		// (c.w: how far along the scan's sight line the point is)
	vec2	uv		= c.xy / c.w * 0.5 + 0.5;
	if (c.w <= 0.0 || any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0))))
		return 1.0;
	ivec2	size	= textureSize(u_roomScan, 0).xy;
	vec2	t		= uv * vec2(size) - 0.5;
	ivec2	first	= ivec2(floor(t)) - 1;
	vec4	wx		= splineWeights(fract(t.x)), wy = splineWeights(fract(t.y));
	float	sum		= 0.0, total = 0.0;
	for (int j = 0; j < 4; j++) {
		for (int i = 0; i < 4; i++) {
			float	d	= texelFetch(u_roomScan, ivec3(clamp(first + ivec2(i, j), ivec2(0), size - 1), int(u_roomScanLayer)), 0).r;
			float	w	= wx[i] * wy[j];
			if (d > 0.0 && d < 1.0) {
				sum		+= w * d;
				total	+= w;
			}
		}
	}
	if (total < 0.25)
		return 1.0;
	return 1.0 - smoothstep(-SCAN_SOFT, SCAN_SOFT, c.w / scanMetres(sum / total) - 1.0);
}

// what the shader would draw (premultiplied), as much of it as the room and the hands leave seen; `depth` is the depth buffer value it is
// drawn at
vec4 roomed(vec4 colour, float depth) {
	if (u_roomView.z == 0.0)
		return colour;
	vec4	at		= u_roomUnproject * vec4((gl_FragCoord.xy - u_roomView.xy) / u_roomView.zw * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
	float	seen	= u_roomDepth > 1.5 ? scanSeen(at.xyz / at.w) : u_roomDepth > 0.5 ? roomSeen(depth) : 1.0;
	if (u_handOn.x + u_handOn.y > 0.0)
		seen *= smoothstep(-HAND_SOFT, HAND_SOFT, handsSightGap(u_roomEye, at.xyz / at.w));
	return colour * seen;
}
