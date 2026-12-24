// Where each file's model was left in the room, kept across runs: a spatial anchor (XR_FB_spatial_entity, saved on the headset with
// XR_FB_spatial_entity_storage and found again with XR_FB_spatial_entity_query) for each file, with where the model was from it. The
// headset keeps the anchor where it was in the room as the reference space moves (recentring, sleep, tracking lost and found), so the
// model stays with the room. Only OpenXR here, like headset.cpp; matrices are column-major 4x4.
#pragma once
#include "xr_platform.h"

// the extensions it needs, to be enabled if all are offered
extern const char* const ANCHOR_EXTENSIONS[3];

// begun once the session is made (functions found, the list of anchors read from `folder`); `space` the reference space
void	anchorsStart(XrInstance instance, XrSession session, XrSpace space, const char* folder);
void	anchorsStop();
// an event from xrPollEvent: true if it was one of the anchors'
bool	anchorsEvent(const XrEventDataBuffer& event);
// the file shown now ("" none): its anchor looked for
void	anchorsShow(const char* file);
// the shown file's model left at `room` (its place in the reference space): a new anchor made there and saved for it, in place of the
// one it had
void	anchorsKeep(const float room[16], XrTime time);
// where the shown file's anchor puts its model now, once the anchor is found (false: none, or not located now)
bool	anchorsPlace(XrTime time, float room[16]);
