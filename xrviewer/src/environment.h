// The room around the model, as cube maps of its colours and distances filled in from the passthrough camera's frames (see
// environment.cpp)
#pragma once
#include "engine.h"

namespace iso {

// A camera frame added to the room's picture, by the depth scan of the room if there is one (its left eye's layer), about `near` (where the model is in the room: once it has gone far from the centre the
// picture has, it is begun again about it). Draws with `ctx` in a scene of its own.
void			environmentAdd(GraphicsContext &ctx, const CameraView &frame, const RoomScan *scan, float3 near);
// the room's picture and its distances, once anything has been seen, and the centre they are about
const Texture*	environmentCube();
const Texture*	environmentDistances();
float3			environmentCentre();
int				environmentAdded();		// frames added since the last call
// The picture holds light levels, not the camera's pixels (linear, over how much light the camera took in for each frame: a lamp seen
// while the camera is turned down for it is as bright as it is, not white), so it is as bright as the room. What a light level is shown
// as now, as the camera sees it now: times this (1 where the camera does not say its exposure, the picture then being its pixels made
// linear)
float			environmentExposure();

// the headset's depth scan steadied over scans (a GL 2D array texture like it, its layers in the same projections), or the scan as it
// is where that cannot be done
GLuint			scanSteadied(GLuint scan, int width, int height, const float proj[2][16], const float near_far[2]);
}
