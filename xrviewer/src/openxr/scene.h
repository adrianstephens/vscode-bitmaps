// The room as the headset's Space Setup describes it (XR_FB_scene, found with XR_FB_spatial_entity_query): its walls, floor and ceiling
// as flat outlines, and its furniture (tables, couches, beds, storage...) as boxes, each where it is in the reference space. They are
// read once the scene permission is held (and again on asking), and located each frame, since the reference space moves with
// recentring. Without a Space Setup there is nothing (the log says so). Only OpenXR here, like anchors.cpp; matrices are column-major.
#pragma once
#include "xr_platform.h"
#include "../engine.h"

// the extensions it needs, besides the spatial entity ones the anchors enable (XR_FB_scene, XR_FB_spatial_entity_container,
// XR_FB_scene_capture)
extern const char* const SCENE_EXTENSIONS[3];

// begun once the session is made and the scene permission held: the room's things looked for (the anchors' extensions must be on too)
void	sceneStart(XrInstance instance, XrSession session, XrSpace space);
void	sceneStop();
// an event from xrPollEvent: true if it was the scene's
bool	sceneEvent(const XrEventDataBuffer& event);
// the headset's Space Setup brought up, to set the room up (or again); the room's things are looked for afresh once it is done
void	sceneCapture();
// the things found, located at `time` (those not located now left out): how many, into `things` (at most `most`)
int		sceneLocate(XrTime time, SceneThing* things, int most);
