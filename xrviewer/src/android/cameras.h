// The headset's passthrough cameras through the NDK's Camera2 API (Meta's Passthrough Camera API: Horizon OS v74+, and the
// horizonos.permission.HEADSET_CAMERA permission, asked for at run time). The left one is opened, its frames given as GL
// textures for the engine to look at (environment.cpp fills the room's cube map from them). openxr/headset.cpp takes them from cameraTake:
// another platform's folder would have its own cameras.h.
#pragma once
#include <android_native_app_glue.h>

#include <GLES3/gl3.h>

// Whether the cameras' permissions are held, and the scene's (for the headset's depth scan of the room); those not held are asked for
// (once, together; the answer comes some frames later, so ask again to see it)
bool cameraPermission(android_app* app);
bool scenePermission(android_app* app);

// Lists the cameras and their calibration in the log, and opens the left passthrough camera
void startCameras();
void stopCameras();

// A frame, and where it was seen from: its picture (YUV, sampled by GL as an external texture), when (nanoseconds on CLOCK_MONOTONIC),
// its lens (focal lengths and centre in this picture's pixels; row 0 at the top) and the lens's pose in the head's frame (OpenXR's
// view space: x right, y up, -z ahead), as a rotation taking the head's directions into the camera's (x right, y down, z ahead)
struct CameraImage {
	GLuint				picture;
	int64_t				time;
	int					width, height;
	float				lens[4];			// fx, fy, cx, cy
	float				rotation[4];		// x, y, z, w
	float				position[3];
	float				exposure;			// the light it took in: exposure time (seconds) times sensitivity over ISO 100 (0: not said)
};

// The newest frame, if one came since the last call (on the thread that draws; its picture is the next call's to change). With nowhere
// to put it (null) it is only dropped, so that the camera's queue never fills and stalls it.
bool cameraTake(CameraImage *image);
