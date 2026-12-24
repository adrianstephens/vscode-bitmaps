// A headset, through OpenXR: what the engine draws on (its Output) and takes the head, the hands and the room from: controllers and bare
// hands, and where the headset has them the passthrough, its camera's frames (cameras.h, the platform's) and depth scan, its Space Setup
// (scene.h) and its spatial anchors (anchors.h). The platform's folder has what of OpenXR is its own (xr_platform.h), and runs all this.
#pragma once
#include "../engine.h"

bool		headsetOpen();							// (GL ready) the instance and the session made
void		headsetReady(const char *data_folder);	// the hands' meshes and the anchors, once the engine is ready
void		headsetClose();
bool		headsetEvents();						// what the runtime has to say taken in: false when the app should finish
bool		headsetRunning();						// whether there are frames to draw
// whether the headset can see the room and is not doing so yet (its depth scan, its Space Setup), and that begun, once it may be:
// whether it all has (the Space Setup only once the session runs: asked while it is idle, the headset answers with nothing)
bool		headsetSeesRoom();
bool		headsetSeeRoom();
Output&		headset();
void		headsetStatus();						// every 10 seconds, a line in the log saying how things are
