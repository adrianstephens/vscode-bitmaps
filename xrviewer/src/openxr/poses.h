// OpenXR's poses and fields of view as the engine's matrices (see ../matrices.h)
#pragma once
#include "xr_platform.h"
#include "../matrices.h"

// a pose's rotation and translation (OpenXR's quaternion is the engine's turned the other way about: the engine's matrix is the
// transpose of the rotation, so it is made from the conjugate)
inline iso::float3x4 poseMatrix(const XrPosef &p) {
	iso::float3x3 r = iso::quat<float>(iso::float4{-p.orientation.x, -p.orientation.y, -p.orientation.z, p.orientation.w});
	return iso::float3x4(r.x, r.y, r.z, iso::float3{p.position.x, p.position.y, p.position.z});
}

inline iso::float4x4 projectionOf(const XrFovf &fov, float near, float far) {
	return projectionOf(iso::tan(fov.angleLeft), iso::tan(fov.angleRight), iso::tan(fov.angleDown), iso::tan(fov.angleUp), near, far);
}
