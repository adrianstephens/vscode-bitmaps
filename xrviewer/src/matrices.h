// The float[16] arrays (column-major 4x4s, as GL has them) that engine.h passes about as the engine's matrices, and a view's projection
#pragma once
#include "base/vector.h"

// a column-major 4x4 in an array: as a 3x4 (its last row, 0 0 0 1, dropped) and as a 4x4
inline iso::float3x4 affine(const float m[16]) {
	return iso::float3x4(iso::float3{m[0], m[1], m[2]}, iso::float3{m[4], m[5], m[6]}, iso::float3{m[8], m[9], m[10]}, iso::float3{m[12], m[13], m[14]});
}
inline iso::float4x4 matrix(const float m[16]) {
	return iso::float4x4(iso::float4{m[0], m[1], m[2], m[3]}, iso::float4{m[4], m[5], m[6], m[7]}, iso::float4{m[8], m[9], m[10], m[11]}, iso::float4{m[12], m[13], m[14], m[15]});
}
inline void store(float to[16], const iso::float4x4 &m) {
	const iso::float4 c[4] = {m.x, m.y, m.z, m.w};
	for (int i = 0; i < 4; i++) {
		to[i * 4] = c[i].x; to[i * 4 + 1] = c[i].y; to[i * 4 + 2] = c[i].z; to[i * 4 + 3] = c[i].w;
	}
}
inline void store(float to[16], const iso::float3x4 &m) {
	store(to, iso::float4x4(m));
}

// a view's frustum as OpenXR and GL have it (looking down -z, depth to -1..1), by the tangents of its sides' angles (left and down
// negative): `far` infinite for an infinitely far one, as the depth scan's is. (The engine's perspective_projection looks down +z with
// depth from 0, and has no infinite far.)
inline iso::float4x4 projectionOf(float l, float r, float d, float u, float near, float far) {
	using iso::float4;
	float	w = r - l, h = u - d;
	bool	infinite = iso::is_inf(far);
	return iso::float4x4(
		float4{2 / w, 0, 0, 0},
		float4{0, 2 / h, 0, 0},
		float4{(r + l) / w, (u + d) / h, infinite ? -1 : -(far + near) / (far - near), -1},
		float4{0, 0, infinite ? -2 * near : -2 * far * near / (far - near), 0}
	);
}
