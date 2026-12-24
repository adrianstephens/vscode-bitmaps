// The headset (see headset.h): OpenXR's session, its two eyes, the hands, the room (Meta's passthrough layer, its depth scan, the left
// passthrough camera's frames with where the camera was looking when each was taken), given to the engine as its Output.
#include "headset.h"
#include "anchors.h"
#include "scene.h"
#include "poses.h"
#include "cameras.h"
#include "../host.h"
#include "base/strings.h"
#include "base/array.h"

using iso::dynamic_array;

static bool check(XrResult result, const char* what) {
	if (XR_SUCCEEDED(result))
		return true;
	LOGI("%s failed: %d", what, result);
	return false;
}
#define XR(call) check(call, #call)

namespace {
struct Eye {
	XrSwapchain					swapchain = XR_NULL_HANDLE;
	int							width = 0, height = 0;
	dynamic_array<XrPlatformImage> images;
};
}

static XrInstance		instance = XR_NULL_HANDLE;
static XrSystemId		systemId;
static XrSession		session = XR_NULL_HANDLE;
static XrSpace			space = XR_NULL_HANDLE;
static XrSpace			headSpace = XR_NULL_HANDLE;		// the head (view space), located when a camera frame was taken
static XrSpace			stageSpace = XR_NULL_HANDLE;	// the stage (its origin on the floor), for the floor's height without a Space Setup
static Eye				eyes[2];
static bool				sessionRunning, hasPassthrough, hasHandInteraction, hasTimespec, hasDepth, hasAnchors, hasScene, hasHandMesh, hasBoth, depthStarted, sceneStarted;
// Off for now, so a file always starts at its initial placement: nothing is anchored or put back by an anchor (the list saved on the
// headset is left alone, and the anchors' extensions stay on, as the room's scene needs them)
static const bool		KEEP_ANCHORS = false;
static bool				overRoom = true;		// AR: drawn over the passthrough; else VR, opaque (a thumbstick press goes between them)
static XrPassthroughFB	passthrough = XR_NULL_HANDLE;

// for the status line in the log, every 10 seconds: frames drawn, camera frames and scans used since the last, and the hands
static int				framesDrawn, cameraFrames, scansTaken;
static Hands			lastHands;
static const char*		handKind[2] = {"none", "none"};
static XrPassthroughLayerFB	passthroughLayer = XR_NULL_HANDLE;

// The controllers (and bare hands, where the runtime gives them as XR_EXT_hand_interaction): holding with either hand's trigger or
// grip, or a bare hand's pinch (how firm, and whether the hand is ready to pinch), each hand's grip pose (and a bare hand's forefinger's
// tip, which presses the hand menu's buttons), and the buttons: A/X, B/Y, a thumbstick pressed
static XrActionSet		actionSet = XR_NULL_HANDLE;
static XrAction			holdAction, pinchAction, readyAction, gripAction, pokeAction, homeAction, floorAction, switchAction;
static XrPath			handPaths[2];
static XrSpace			handSpaces[2], pokeSpaces[2];

static PFN_xrCreatePassthroughFB			xrCreatePassthroughFB_;
static PFN_xrDestroyPassthroughFB			xrDestroyPassthroughFB_;
static PFN_xrPassthroughStartFB				xrPassthroughStartFB_;
static PFN_xrCreatePassthroughLayerFB		xrCreatePassthroughLayerFB_;
static PFN_xrDestroyPassthroughLayerFB		xrDestroyPassthroughLayerFB_;
static PFN_xrPassthroughLayerResumeFB		xrPassthroughLayerResumeFB_;
static PFN_xrPassthroughLayerPauseFB		xrPassthroughLayerPauseFB_;
static PFN_xrConvertTimespecTimeToTimeKHR	xrConvertTimespecTimeToTimeKHR_;

// The hands' joints and meshes (XR_EXT_hand_tracking, XR_FB_hand_tracking_mesh), for drawing the hands in VR: a tracker for each hand,
// its mesh given to the engine once
static XrHandTrackerEXT					handTrackers[2];
static PFN_xrCreateHandTrackerEXT		xrCreateHandTrackerEXT_;
static PFN_xrDestroyHandTrackerEXT		xrDestroyHandTrackerEXT_;
static PFN_xrLocateHandJointsEXT		xrLocateHandJointsEXT_;
static PFN_xrGetHandMeshFB				xrGetHandMeshFB_;

// the headset's depth scan of the room: its provider, and the swapchain of GL 2D array textures it gives each scan in
static XrEnvironmentDepthProviderMETA	depthProvider = XR_NULL_HANDLE;
static XrEnvironmentDepthSwapchainMETA	depthSwapchain = XR_NULL_HANDLE;
static dynamic_array<XrPlatformImage> depthImages;
static int				depthWidth, depthHeight;
static PFN_xrCreateEnvironmentDepthProviderMETA			xrCreateEnvironmentDepthProviderMETA_;
static PFN_xrDestroyEnvironmentDepthProviderMETA		xrDestroyEnvironmentDepthProviderMETA_;
static PFN_xrStartEnvironmentDepthProviderMETA			xrStartEnvironmentDepthProviderMETA_;
static PFN_xrStopEnvironmentDepthProviderMETA			xrStopEnvironmentDepthProviderMETA_;
static PFN_xrCreateEnvironmentDepthSwapchainMETA		xrCreateEnvironmentDepthSwapchainMETA_;
static PFN_xrDestroyEnvironmentDepthSwapchainMETA		xrDestroyEnvironmentDepthSwapchainMETA_;
static PFN_xrEnumerateEnvironmentDepthSwapchainImagesMETA	xrEnumerateEnvironmentDepthSwapchainImagesMETA_;
static PFN_xrGetEnvironmentDepthSwapchainStateMETA		xrGetEnvironmentDepthSwapchainStateMETA_;
static PFN_xrAcquireEnvironmentDepthImageMETA			xrAcquireEnvironmentDepthImageMETA_;

template<typename T> static void load(const char* name, T& f) {
	xrGetInstanceProcAddr(instance, name, (PFN_xrVoidFunction*)&f);
}

static bool hasExtension(const dynamic_array<XrExtensionProperties>& list, const char* name) {
	for (auto& e : list)
		if (!strcmp(e.extensionName, name))
			return true;
	return false;
}

static bool makeInstance() {
	if (!xrPlatformLoader())
		return false;
	uint32_t count = 0;
	xrEnumerateInstanceExtensionProperties(nullptr, 0, &count, nullptr);
	dynamic_array<XrExtensionProperties> available(count, XrExtensionProperties{XR_TYPE_EXTENSION_PROPERTIES});
	xrEnumerateInstanceExtensionProperties(nullptr, count, &count, available.begin());
	hasPassthrough		= hasExtension(available, XR_FB_PASSTHROUGH_EXTENSION_NAME);
	hasHandInteraction	= hasExtension(available, XR_EXT_HAND_INTERACTION_EXTENSION_NAME);
	hasTimespec			= hasExtension(available, XR_KHR_CONVERT_TIMESPEC_TIME_EXTENSION_NAME);
	hasDepth			= hasExtension(available, XR_META_ENVIRONMENT_DEPTH_EXTENSION_NAME);
	hasHandMesh			= hasExtension(available, XR_EXT_HAND_TRACKING_EXTENSION_NAME) && hasExtension(available, XR_FB_HAND_TRACKING_MESH_EXTENSION_NAME);
	hasBoth				= hasHandInteraction && hasExtension(available, XR_META_SIMULTANEOUS_HANDS_AND_CONTROLLERS_EXTENSION_NAME);
	hasAnchors			= true;
	for (const char* name : ANCHOR_EXTENSIONS)
		hasAnchors &= hasExtension(available, name);
	hasScene			= hasAnchors;
	for (const char* name : SCENE_EXTENSIONS)
		hasScene &= hasExtension(available, name);

	const char*	extensions[16];
	uint32_t	enabled = 0;
	for (const char* name : XR_PLATFORM_EXTENSIONS)
		extensions[enabled++] = name;
	if (hasPassthrough)
		extensions[enabled++] = XR_FB_PASSTHROUGH_EXTENSION_NAME;
	if (hasHandInteraction)
		extensions[enabled++] = XR_EXT_HAND_INTERACTION_EXTENSION_NAME;
	if (hasTimespec)
		extensions[enabled++] = XR_KHR_CONVERT_TIMESPEC_TIME_EXTENSION_NAME;
	if (hasDepth)
		extensions[enabled++] = XR_META_ENVIRONMENT_DEPTH_EXTENSION_NAME;
	if (hasAnchors)
		for (const char* name : ANCHOR_EXTENSIONS)
			extensions[enabled++] = name;
	if (hasScene)
		for (const char* name : SCENE_EXTENSIONS)
			extensions[enabled++] = name;
	if (hasHandMesh) {
		extensions[enabled++] = XR_EXT_HAND_TRACKING_EXTENSION_NAME;
		extensions[enabled++] = XR_FB_HAND_TRACKING_MESH_EXTENSION_NAME;
	}
	if (hasBoth)
		extensions[enabled++] = XR_META_SIMULTANEOUS_HANDS_AND_CONTROLLERS_EXTENSION_NAME;
	LOGI("passthrough extension: %s; hand interaction: %s; timespec times: %s; depth scan: %s; anchors: %s; scene: %s; hand meshes: %s; hands with controllers: %s", hasPassthrough ? "yes" : "no",
		hasHandInteraction ? "yes" : "no", hasTimespec ? "yes" : "no", hasDepth ? "yes" : "no", hasAnchors ? "yes" : "no", hasScene ? "yes" : "no", hasHandMesh ? "yes" : "no", hasBoth ? "yes" : "no");

	XrInstanceCreateInfo info{XR_TYPE_INSTANCE_CREATE_INFO};
	info.next = xrPlatformInstance();
	strcpy(info.applicationInfo.applicationName, "xrviewer");
	strcpy(info.applicationInfo.engineName, "xrviewer");
	info.applicationInfo.apiVersion = XR_API_VERSION_1_0;
	info.enabledExtensionCount = enabled;
	info.enabledExtensionNames = extensions;
	if (!XR(xrCreateInstance(&info, &instance)))
		return false;

	XrSystemGetInfo get{XR_TYPE_SYSTEM_GET_INFO};
	get.formFactor = XR_FORM_FACTOR_HEAD_MOUNTED_DISPLAY;
	return XR(xrGetSystem(instance, &get, &systemId));
}

static XrPath path(const char* name) {
	XrPath p = XR_NULL_PATH;
	xrStringToPath(instance, name, &p);
	return p;
}

static void makeAction(XrAction& action, XrActionType type, const char* name, const char* localized) {
	XrActionCreateInfo info{XR_TYPE_ACTION_CREATE_INFO};
	info.actionType				= type;
	info.countSubactionPaths	= 2;
	info.subactionPaths			= handPaths;
	strcpy(info.actionName, name);
	strcpy(info.localizedActionName, localized);
	XR(xrCreateAction(actionSet, &info, &action));
}

template<int N> static bool suggest(const char* profile, const XrActionSuggestedBinding (&bindings)[N]) {
	XrInteractionProfileSuggestedBinding suggested{XR_TYPE_INTERACTION_PROFILE_SUGGESTED_BINDING};
	suggested.interactionProfile		= path(profile);
	suggested.countSuggestedBindings	= N;
	suggested.suggestedBindings			= bindings;
	return XR(xrSuggestInteractionProfileBindings(instance, &suggested));
}

static bool makeActions() {
	XrActionSetCreateInfo setInfo{XR_TYPE_ACTION_SET_CREATE_INFO};
	strcpy(setInfo.actionSetName, "viewer");
	strcpy(setInfo.localizedActionSetName, "Viewer");
	if (!XR(xrCreateActionSet(instance, &setInfo, &actionSet)))
		return false;
	handPaths[0] = path("/user/hand/left");
	handPaths[1] = path("/user/hand/right");
	makeAction(holdAction,		XR_ACTION_TYPE_BOOLEAN_INPUT,	"hold",		"Hold the model");
	makeAction(pinchAction,		XR_ACTION_TYPE_FLOAT_INPUT,		"pinch",	"Pinch");
	makeAction(readyAction,		XR_ACTION_TYPE_BOOLEAN_INPUT,	"ready",	"Ready to pinch");
	makeAction(gripAction,		XR_ACTION_TYPE_POSE_INPUT,		"grip",		"Hand");
	makeAction(pokeAction,		XR_ACTION_TYPE_POSE_INPUT,		"poke",		"Forefinger");
	makeAction(homeAction,		XR_ACTION_TYPE_BOOLEAN_INPUT,	"home",		"Put the model in front");
	makeAction(floorAction,		XR_ACTION_TYPE_BOOLEAN_INPUT,	"floor",	"Show or hide the floor");
	makeAction(switchAction,	XR_ACTION_TYPE_BOOLEAN_INPUT,	"switch",	"Go between VR and AR");

	bool touch = suggest("/interaction_profiles/oculus/touch_controller", {
		{holdAction,	path("/user/hand/left/input/trigger/value")},
		{holdAction,	path("/user/hand/right/input/trigger/value")},
		{holdAction,	path("/user/hand/left/input/squeeze/value")},
		{holdAction,	path("/user/hand/right/input/squeeze/value")},
		{gripAction,	path("/user/hand/left/input/grip/pose")},
		{gripAction,	path("/user/hand/right/input/grip/pose")},
		{homeAction,	path("/user/hand/left/input/x/click")},
		{homeAction,	path("/user/hand/right/input/a/click")},
		{floorAction,	path("/user/hand/left/input/y/click")},
		{floorAction,	path("/user/hand/right/input/b/click")},
		{switchAction,	path("/user/hand/left/input/thumbstick/click")},
		{switchAction,	path("/user/hand/right/input/thumbstick/click")},
	});
	if (hasHandInteraction)
		suggest("/interaction_profiles/ext/hand_interaction_ext", {
			{pinchAction,	path("/user/hand/left/input/pinch_ext/value")},
			{pinchAction,	path("/user/hand/right/input/pinch_ext/value")},
			{readyAction,	path("/user/hand/left/input/pinch_ext/ready_ext")},
			{readyAction,	path("/user/hand/right/input/pinch_ext/ready_ext")},
			{gripAction,	path("/user/hand/left/input/grip/pose")},
			{gripAction,	path("/user/hand/right/input/grip/pose")},
			{pokeAction,	path("/user/hand/left/input/poke_ext/pose")},
			{pokeAction,	path("/user/hand/right/input/poke_ext/pose")},
		});

	for (int i = 0; i < 2; i++) {
		XrActionSpaceCreateInfo info{XR_TYPE_ACTION_SPACE_CREATE_INFO};
		info.action						= gripAction;
		info.subactionPath				= handPaths[i];
		info.poseInActionSpace.orientation.w = 1;
		XR(xrCreateActionSpace(session, &info, &handSpaces[i]));
		info.action						= pokeAction;
		XR(xrCreateActionSpace(session, &info, &pokeSpaces[i]));
	}
	XrSessionActionSetsAttachInfo attach{XR_TYPE_SESSION_ACTION_SETS_ATTACH_INFO};
	attach.countActionSets	= 1;
	attach.actionSets		= &actionSet;
	return touch && XR(xrAttachSessionActionSets(session, &attach));
}

// whether `action` (either hand's) went down since the last sync
static bool pressed(XrAction action) {
	XrActionStateGetInfo get{XR_TYPE_ACTION_STATE_GET_INFO};
	get.action = action;
	XrActionStateBoolean state{XR_TYPE_ACTION_STATE_BOOLEAN};
	return XR_SUCCEEDED(xrGetActionStateBoolean(session, &get, &state)) && state.isActive && state.changedSinceLastSync && state.currentState;
}

// A bare hand's pinch: firm to begin (with the hand ready to pinch), and held until it is clearly let go, so a hand half closed or
// pointing does not take hold, nor one wavering about the runtime's own threshold
const float PINCH_ON = 0.9f, PINCH_OFF = 0.5f;
static bool pinching[2];

// between AR (over the passthrough) and VR
static void switchRoom() {
	if (!passthroughLayer)
		return;
	overRoom = !overRoom;
	if (overRoom)
		XR(xrPassthroughLayerResumeFB_(passthroughLayer));
	else
		XR(xrPassthroughLayerPauseFB_(passthroughLayer));
	LOGI("%s", overRoom ? "AR" : "VR");
}

static void readJoints(XrTime time, Hands& hands);

// what the hands are doing at `time`
static Hands readHands(XrTime time) {
	Hands hands{};
	if (!actionSet)
		return hands;
	XrActiveActionSet active{actionSet, XR_NULL_PATH};
	XrActionsSyncInfo sync{XR_TYPE_ACTIONS_SYNC_INFO};
	sync.countActiveActionSets	= 1;
	sync.activeActionSets		= &active;
	if (xrSyncActions(session, &sync) != XR_SUCCESS)		// (XR_SESSION_NOT_FOCUSED: nothing to read)
		return hands;
	for (int i = 0; i < 2; i++) {
		XrActionStateGetInfo get{XR_TYPE_ACTION_STATE_GET_INFO};
		get.action			= holdAction;
		get.subactionPath	= handPaths[i];
		XrActionStateBoolean held{XR_TYPE_ACTION_STATE_BOOLEAN};
		hands.bare[i] = strcmp(handKind[i], "hand") == 0;
		if (hands.bare[i]) {
			XrActionStateFloat		pinch{XR_TYPE_ACTION_STATE_FLOAT};
			XrActionStateBoolean	ready{XR_TYPE_ACTION_STATE_BOOLEAN};
			get.action = pinchAction;
			float	firm	= XR_SUCCEEDED(xrGetActionStateFloat(session, &get, &pinch)) && pinch.isActive ? pinch.currentState : 0;
			get.action = readyAction;
			bool	poised	= XR_SUCCEEDED(xrGetActionStateBoolean(session, &get, &ready)) && ready.isActive && ready.currentState;
			pinching[i] = pinching[i] ? firm > PINCH_OFF : poised && firm > PINCH_ON;
			hands.held[i] = pinching[i];
			hands.poised[i] = poised && firm > 0.3f;		// (closing on a pinch)
		} else {
			pinching[i] = false;
			hands.held[i] = XR_SUCCEEDED(xrGetActionStateBoolean(session, &get, &held)) && held.isActive && held.currentState;
		}
		XrSpaceLocation where{XR_TYPE_SPACE_LOCATION};
		const XrSpaceLocationFlags valid = XR_SPACE_LOCATION_POSITION_VALID_BIT | XR_SPACE_LOCATION_ORIENTATION_VALID_BIT;
		if (handSpaces[i] && XR_SUCCEEDED(xrLocateSpace(handSpaces[i], space, time, &where)) && (where.locationFlags & valid) == valid) {
			hands.posed[i] = true;
			store(hands.pose[i], poseMatrix(where.pose));
		}
		where = XrSpaceLocation{XR_TYPE_SPACE_LOCATION};
		if (hands.bare[i] && pokeSpaces[i] && XR_SUCCEEDED(xrLocateSpace(pokeSpaces[i], space, time, &where)) && (where.locationFlags & valid) == valid) {
			hands.poked[i] = true;
			store(hands.poke[i], poseMatrix(where.pose));
		}
	}
	readJoints(time, hands);
	hands.home	= pressed(homeAction);
	hands.floor	= pressed(floorAction);
	if (pressed(switchAction))
		switchRoom();
	return hands;
}

static bool makeSession() {
	XrSessionCreateInfo info{XR_TYPE_SESSION_CREATE_INFO};
	info.next = xrPlatformGraphics(instance, systemId);
	if (!info.next)
		return false;
	info.systemId = systemId;
	if (!XR(xrCreateSession(instance, &info, &session)))
		return false;

	XrReferenceSpaceCreateInfo spaceInfo{XR_TYPE_REFERENCE_SPACE_CREATE_INFO};
	spaceInfo.referenceSpaceType = XR_REFERENCE_SPACE_TYPE_LOCAL;
	spaceInfo.poseInReferenceSpace.orientation.w = 1;
	if (!XR(xrCreateReferenceSpace(session, &spaceInfo, &space)))
		return false;
	spaceInfo.referenceSpaceType = XR_REFERENCE_SPACE_TYPE_VIEW;
	XR(xrCreateReferenceSpace(session, &spaceInfo, &headSpace));
	spaceInfo.referenceSpaceType = XR_REFERENCE_SPACE_TYPE_STAGE;
	XR(xrCreateReferenceSpace(session, &spaceInfo, &stageSpace));
	if (hasTimespec)
		load("xrConvertTimespecTimeToTimeKHR", xrConvertTimespecTimeToTimeKHR_);

	// a swapchain for each eye
	uint32_t count = 0;
	xrEnumerateViewConfigurationViews(instance, systemId, XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO, 0, &count, nullptr);
	XrViewConfigurationView views[2] = {{XR_TYPE_VIEW_CONFIGURATION_VIEW}, {XR_TYPE_VIEW_CONFIGURATION_VIEW}};
	if (count != 2 || !XR(xrEnumerateViewConfigurationViews(instance, systemId, XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO, count, &count, views)))
		return false;

	for (int i = 0; i < 2; i++) {
		Eye& eye = eyes[i];
		eye.width	= views[i].recommendedImageRectWidth;
		eye.height	= views[i].recommendedImageRectHeight;
		XrSwapchainCreateInfo sc{XR_TYPE_SWAPCHAIN_CREATE_INFO};
		sc.usageFlags	= XR_SWAPCHAIN_USAGE_SAMPLED_BIT | XR_SWAPCHAIN_USAGE_COLOR_ATTACHMENT_BIT;
		sc.format		= GL_SRGB8_ALPHA8;
		sc.sampleCount	= 1;
		sc.width		= eye.width;
		sc.height		= eye.height;
		sc.faceCount	= 1;
		sc.arraySize	= 1;
		sc.mipCount		= 1;
		if (!XR(xrCreateSwapchain(session, &sc, &eye.swapchain)))
			return false;
		uint32_t n = 0;
		xrEnumerateSwapchainImages(eye.swapchain, 0, &n, nullptr);
		eye.images = dynamic_array<XrPlatformImage>(n, XrPlatformImage{XR_PLATFORM_IMAGE});
		xrEnumerateSwapchainImages(eye.swapchain, n, &n, (XrSwapchainImageBaseHeader*)eye.images.begin());
	}
	LOGI("eyes %dx%d", eyes[0].width, eyes[0].height);

	if (!makeActions())
		LOGI("no controller input");

	if (hasPassthrough) {
		load("xrCreatePassthroughFB", xrCreatePassthroughFB_);
		load("xrDestroyPassthroughFB", xrDestroyPassthroughFB_);
		load("xrPassthroughStartFB", xrPassthroughStartFB_);
		load("xrCreatePassthroughLayerFB", xrCreatePassthroughLayerFB_);
		load("xrDestroyPassthroughLayerFB", xrDestroyPassthroughLayerFB_);
		load("xrPassthroughLayerResumeFB", xrPassthroughLayerResumeFB_);
		load("xrPassthroughLayerPauseFB", xrPassthroughLayerPauseFB_);
		XrPassthroughCreateInfoFB pi{XR_TYPE_PASSTHROUGH_CREATE_INFO_FB};
		if (XR(xrCreatePassthroughFB_(session, &pi, &passthrough))) {
			XrPassthroughLayerCreateInfoFB li{XR_TYPE_PASSTHROUGH_LAYER_CREATE_INFO_FB};
			li.passthrough	= passthrough;
			li.purpose		= XR_PASSTHROUGH_LAYER_PURPOSE_RECONSTRUCTION_FB;
			XR(xrCreatePassthroughLayerFB_(session, &li, &passthroughLayer));
		}
	}
	return true;
}

// A tracker for each hand, and each hand's mesh given to the engine: its joints' rest poses and its vertices, with the joints that
// move each and how much
static void startHandMeshes() {
	load("xrCreateHandTrackerEXT", xrCreateHandTrackerEXT_);
	load("xrDestroyHandTrackerEXT", xrDestroyHandTrackerEXT_);
	load("xrLocateHandJointsEXT", xrLocateHandJointsEXT_);
	load("xrGetHandMeshFB", xrGetHandMeshFB_);
	if (!xrCreateHandTrackerEXT_ || !xrLocateHandJointsEXT_ || !xrGetHandMeshFB_)
		return;
	for (int i = 0; i < 2; i++) {
		XrHandTrackerCreateInfoEXT info{XR_TYPE_HAND_TRACKER_CREATE_INFO_EXT};
		info.hand			= i ? XR_HAND_RIGHT_EXT : XR_HAND_LEFT_EXT;
		info.handJointSet	= XR_HAND_JOINT_SET_DEFAULT_EXT;
		if (!XR(xrCreateHandTrackerEXT_(session, &info, &handTrackers[i])))
			continue;
		XrHandTrackingMeshFB mesh{XR_TYPE_HAND_TRACKING_MESH_FB};
		if (!XR(xrGetHandMeshFB_(handTrackers[i], &mesh)))
			continue;
		uint32_t	joints = mesh.jointCountOutput, vertices = mesh.vertexCountOutput, indices = mesh.indexCountOutput;
		dynamic_array<XrPosef>			bind(joints);
		dynamic_array<float>			radii(joints);
		dynamic_array<XrHandJointEXT>	parents(joints);
		dynamic_array<XrVector3f>		positions(vertices), normals(vertices);
		dynamic_array<XrVector2f>		uvs(vertices);
		dynamic_array<XrVector4sFB>		blend(vertices);
		dynamic_array<XrVector4f>		weights(vertices);
		dynamic_array<int16_t>			index(indices);
		mesh.jointCapacityInput		= joints;
		mesh.jointBindPoses			= bind.begin();
		mesh.jointRadii				= radii.begin();
		mesh.jointParents			= parents.begin();
		mesh.vertexCapacityInput	= vertices;
		mesh.vertexPositions		= positions.begin();
		mesh.vertexNormals			= normals.begin();
		mesh.vertexUVs				= uvs.begin();
		mesh.vertexBlendIndices		= blend.begin();
		mesh.vertexBlendWeights		= weights.begin();
		mesh.indexCapacityInput		= indices;
		mesh.indices				= index.begin();
		if (!XR(xrGetHandMeshFB_(handTrackers[i], &mesh)))
			continue;
		dynamic_array<float>	bind_m(joints * 16), joint_f(vertices * 4);
		for (uint32_t j = 0; j < joints; j++)
			store(&bind_m[j * 16], poseMatrix(bind[j]));
		for (uint32_t v = 0; v < vertices; v++) {
			joint_f[v * 4 + 0] = blend[v].x;
			joint_f[v * 4 + 1] = blend[v].y;
			joint_f[v * 4 + 2] = blend[v].z;
			joint_f[v * 4 + 3] = blend[v].w;
		}
		engineHandMesh(i, int(joints), bind_m.begin(), int(vertices), &positions[0].x, &normals[0].x, joint_f.begin(), &weights[0].x,
			int(indices), (const iso::uint16*)index.begin());
		LOGI("%s hand's mesh: %u joints, %u vertices, %u triangles", i ? "right" : "left", joints, vertices, indices / 3);
	}
}

static void stopHandMeshes() {
	for (XrHandTrackerEXT& t : handTrackers) {
		if (t)
			xrDestroyHandTrackerEXT_(t);
		t = XR_NULL_HANDLE;
	}
}

// each hand's joints at `time`, into `hands` (where the hand is tracked)
static void readJoints(XrTime time, Hands& hands) {
	for (int i = 0; i < 2; i++) {
		if (!handTrackers[i])
			continue;
		XrHandJointLocationEXT	at[XR_HAND_JOINT_COUNT_EXT];
		XrHandTrackingScaleFB	scale{XR_TYPE_HAND_TRACKING_SCALE_FB};
		XrHandJointLocationsEXT	joints{XR_TYPE_HAND_JOINT_LOCATIONS_EXT};
		joints.next				= &scale;
		joints.jointCount		= XR_HAND_JOINT_COUNT_EXT;
		joints.jointLocations	= at;
		XrHandJointsLocateInfoEXT info{XR_TYPE_HAND_JOINTS_LOCATE_INFO_EXT};
		info.baseSpace	= space;
		info.time		= time;
		if (!XR_SUCCEEDED(xrLocateHandJointsEXT_(handTrackers[i], &info, &joints)) || !joints.isActive)
			continue;
		const XrSpaceLocationFlags valid = XR_SPACE_LOCATION_POSITION_VALID_BIT | XR_SPACE_LOCATION_ORIENTATION_VALID_BIT;
		bool all = true;
		for (auto& j : at)
			all &= (j.locationFlags & valid) == valid;
		if (!all)
			continue;
		hands.jointed[i]	= true;
		hands.scale[i]		= scale.currentOutput > 0 ? scale.currentOutput : 1;
		for (int j = 0; j < XR_HAND_JOINT_COUNT_EXT; j++)
			store(hands.joints[i][j], poseMatrix(at[j].pose));
	}
}

// The depth scan, started once the scene permission is held: its provider and swapchain (its textures read as numbers, not compared)
static void startDepth() {
	load("xrCreateEnvironmentDepthProviderMETA", xrCreateEnvironmentDepthProviderMETA_);
	load("xrDestroyEnvironmentDepthProviderMETA", xrDestroyEnvironmentDepthProviderMETA_);
	load("xrStartEnvironmentDepthProviderMETA", xrStartEnvironmentDepthProviderMETA_);
	load("xrStopEnvironmentDepthProviderMETA", xrStopEnvironmentDepthProviderMETA_);
	load("xrCreateEnvironmentDepthSwapchainMETA", xrCreateEnvironmentDepthSwapchainMETA_);
	load("xrDestroyEnvironmentDepthSwapchainMETA", xrDestroyEnvironmentDepthSwapchainMETA_);
	load("xrEnumerateEnvironmentDepthSwapchainImagesMETA", xrEnumerateEnvironmentDepthSwapchainImagesMETA_);
	load("xrGetEnvironmentDepthSwapchainStateMETA", xrGetEnvironmentDepthSwapchainStateMETA_);
	load("xrAcquireEnvironmentDepthImageMETA", xrAcquireEnvironmentDepthImageMETA_);
	XrEnvironmentDepthProviderCreateInfoMETA pi{XR_TYPE_ENVIRONMENT_DEPTH_PROVIDER_CREATE_INFO_META};
	if (!XR(xrCreateEnvironmentDepthProviderMETA_(session, &pi, &depthProvider)))
		return;
	XrEnvironmentDepthSwapchainCreateInfoMETA si{XR_TYPE_ENVIRONMENT_DEPTH_SWAPCHAIN_CREATE_INFO_META};
	XrEnvironmentDepthSwapchainStateMETA state{XR_TYPE_ENVIRONMENT_DEPTH_SWAPCHAIN_STATE_META};
	uint32_t n = 0;
	if (!XR(xrCreateEnvironmentDepthSwapchainMETA_(depthProvider, &si, &depthSwapchain))
		|| !XR(xrGetEnvironmentDepthSwapchainStateMETA_(depthSwapchain, &state))
		|| !XR(xrEnumerateEnvironmentDepthSwapchainImagesMETA_(depthSwapchain, 0, &n, nullptr)))
		return;
	depthImages = dynamic_array<XrPlatformImage>(n, XrPlatformImage{XR_PLATFORM_IMAGE});
	XR(xrEnumerateEnvironmentDepthSwapchainImagesMETA_(depthSwapchain, n, &n, (XrSwapchainImageBaseHeader*)depthImages.begin()));
	for (auto& image : depthImages) {
		glBindTexture(GL_TEXTURE_2D_ARRAY, image.image);
		glTexParameteri(GL_TEXTURE_2D_ARRAY, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
		glTexParameteri(GL_TEXTURE_2D_ARRAY, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
		glTexParameteri(GL_TEXTURE_2D_ARRAY, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
		glTexParameteri(GL_TEXTURE_2D_ARRAY, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
		glTexParameteri(GL_TEXTURE_2D_ARRAY, GL_TEXTURE_COMPARE_MODE, GL_NONE);
	}
	glBindTexture(GL_TEXTURE_2D_ARRAY, 0);
	if (XR(xrStartEnvironmentDepthProviderMETA_(depthProvider)))
		LOGI("the depth scan: %ux%u, %u textures", state.width, state.height, n);
	depthWidth	= int(state.width);
	depthHeight	= int(state.height);
}

static void stopDepth() {
	if (depthProvider)
		xrStopEnvironmentDepthProviderMETA_(depthProvider);
	if (depthSwapchain)
		xrDestroyEnvironmentDepthSwapchainMETA_(depthSwapchain);
	if (depthProvider)
		xrDestroyEnvironmentDepthProviderMETA_(depthProvider);
	depthSwapchain	= XR_NULL_HANDLE;
	depthProvider	= XR_NULL_HANDLE;
}

// the newest scan, where its views were in the reference space (false: none yet)
static bool roomScan(XrTime time, RoomScan& scan) {
	if (!depthSwapchain)
		return false;
	XrEnvironmentDepthImageAcquireInfoMETA acquire{XR_TYPE_ENVIRONMENT_DEPTH_IMAGE_ACQUIRE_INFO_META};
	acquire.space		= space;
	acquire.displayTime	= time;
	XrEnvironmentDepthImageMETA image{XR_TYPE_ENVIRONMENT_DEPTH_IMAGE_META};
	image.views[0].type = image.views[1].type = XR_TYPE_ENVIRONMENT_DEPTH_IMAGE_VIEW_META;
	XrResult result = xrAcquireEnvironmentDepthImageMETA_(depthProvider, &acquire, &image);
	static XrResult said = XR_RESULT_MAX_ENUM;		// (each new answer said once)
	if (result != said) {
		said = result;
		LOGI("the depth scan: %s (%d)", result == XR_SUCCESS ? "coming" : "not given", result);
	}
	if (result != XR_SUCCESS || image.swapchainIndex >= depthImages.size())
		return false;		// (XR_ENVIRONMENT_DEPTH_NOT_AVAILABLE_META for a while after it starts)
	scan.texture		= depthImages[image.swapchainIndex].image;
	scan.width			= depthWidth;
	scan.height			= depthHeight;
	scan.near_far[0]	= image.nearZ;
	scan.near_far[1]	= iso::is_inf(image.farZ) ? 0 : image.farZ;
	for (int i = 0; i < 2; i++) {
		store(scan.proj[i], projectionOf(image.views[i].fov, image.nearZ, image.farZ) * iso::float4x4(inverse(poseMatrix(image.views[i].pose))));
	}
	return true;
}

static void destroySession() {
	stopDepth();
	sceneStop();
	stopHandMeshes();
	anchorsStop();
	for (XrSpace* spaces : {handSpaces, pokeSpaces})
		for (int i = 0; i < 2; i++) {
			if (spaces[i])
				xrDestroySpace(spaces[i]);
			spaces[i] = XR_NULL_HANDLE;
		}
	if (actionSet)
		xrDestroyActionSet(actionSet);
	actionSet = XR_NULL_HANDLE;
	if (passthroughLayer)	xrDestroyPassthroughLayerFB_(passthroughLayer);
	if (passthrough)		xrDestroyPassthroughFB_(passthrough);
	passthroughLayer = XR_NULL_HANDLE;
	passthrough = XR_NULL_HANDLE;
	for (Eye& eye : eyes) {
		if (eye.swapchain)
			xrDestroySwapchain(eye.swapchain);
		eye = Eye();
	}
	if (headSpace)	xrDestroySpace(headSpace);
	if (stageSpace)	xrDestroySpace(stageSpace);
	stageSpace = XR_NULL_HANDLE;
	if (space)		xrDestroySpace(space);
	if (session)	xrDestroySession(session);
	headSpace = XR_NULL_HANDLE;
	space = XR_NULL_HANDLE;
	session = XR_NULL_HANDLE;
}

// Bare hands tracked while the controllers are about too: otherwise controllers left lying awake (the headset can keep them so for
// hours) hold the hands' paths, and a bare hand is never seen. With this, a hand is a bare hand unless it holds its controller
static void handsWithControllers() {
	if (!hasBoth)
		return;
	XrSystemSimultaneousHandsAndControllersPropertiesMETA both{XR_TYPE_SYSTEM_SIMULTANEOUS_HANDS_AND_CONTROLLERS_PROPERTIES_META};
	XrSystemProperties properties{XR_TYPE_SYSTEM_PROPERTIES};
	properties.next = &both;
	PFN_xrResumeSimultaneousHandsAndControllersTrackingMETA resume = nullptr;
	load("xrResumeSimultaneousHandsAndControllersTrackingMETA", resume);
	if (!XR(xrGetSystemProperties(instance, systemId, &properties)) || !both.supportsSimultaneousHandsAndControllers || !resume) {
		LOGI("hands with controllers: not supported");
		return;
	}
	XrSimultaneousHandsAndControllersTrackingResumeInfoMETA info{XR_TYPE_SIMULTANEOUS_HANDS_AND_CONTROLLERS_TRACKING_RESUME_INFO_META};
	LOGI("hands with controllers: %s", XR(resume(session, &info)) ? "on" : "failed");
}

bool headsetEvents() {
	XrEventDataBuffer event{XR_TYPE_EVENT_DATA_BUFFER};
	while (xrPollEvent(instance, &event) == XR_SUCCESS) {
		if (sceneEvent(event) || anchorsEvent(event)) {
		} else if (event.type == XR_TYPE_EVENT_DATA_INTERACTION_PROFILE_CHANGED) {
			// what each hand is now: controllers, bare hands, or nothing
			for (int i = 0; i < 2; i++) {
				XrInteractionProfileState state{XR_TYPE_INTERACTION_PROFILE_STATE};
				char name[XR_MAX_PATH_LENGTH] = "none";
				uint32_t n = 0;
				if (XR_SUCCEEDED(xrGetCurrentInteractionProfile(session, handPaths[i], &state)) && state.interactionProfile)
					xrPathToString(instance, state.interactionProfile, sizeof(name), &n, name);
				LOGI("%s hand: %s", i ? "right" : "left", name);
				handKind[i] = strstr(name, "hand_interaction") ? "hand" : strstr(name, "controller") ? "controller" : "none";
			}
		} else if (event.type == XR_TYPE_EVENT_DATA_SESSION_STATE_CHANGED) {
			auto& changed = *(XrEventDataSessionStateChanged*)&event;
			LOGI("session state %d", changed.state);
			switch (changed.state) {
				case XR_SESSION_STATE_READY: {
					XrSessionBeginInfo begin{XR_TYPE_SESSION_BEGIN_INFO};
					begin.primaryViewConfigurationType = XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO;
					if (XR(xrBeginSession(session, &begin))) {
						sessionRunning = true;
						handsWithControllers();
						if (passthrough) {
							XR(xrPassthroughStartFB_(passthrough));
							XR(xrPassthroughLayerResumeFB_(passthroughLayer));
						}
					}
					break;
				}
				case XR_SESSION_STATE_STOPPING:
					xrEndSession(session);
					sessionRunning = false;
					break;
				case XR_SESSION_STATE_EXITING:
				case XR_SESSION_STATE_LOSS_PENDING:
					LOGI("the session is %s: finishing", changed.state == XR_SESSION_STATE_EXITING ? "exiting" : "lost");
					return false;
				default:
					break;
			}
		}
		event = XrEventDataBuffer{XR_TYPE_EVENT_DATA_BUFFER};
	}
	return true;
}

// nanoseconds on the engine's clock, CLOCK_MONOTONIC
static int64_t nanoseconds() {
	timespec t = iso::_time::now();
	return t.tv_sec * 1000000000LL + t.tv_nsec;
}

// a time on CLOCK_MONOTONIC (nanoseconds) as OpenXR's (0 if it cannot say)
static XrTime xrTime(int64_t monotonic) {
	XrTime time = 0;
	timespec t{time_t(monotonic / 1000000000), long(monotonic % 1000000000)};
	if (!xrConvertTimespecTimeToTimeKHR_ || !XR_SUCCEEDED(xrConvertTimespecTimeToTimeKHR_(instance, &t, &time)))
		return 0;
	return time;
}

namespace {

// the headset as what the engine draws on: a frame of the session's
struct Headset : Output {
	XrFrameState		state;
	XrView				views[2];
	XrCompositionLayerProjectionView	drawn[2];
	bool				begun, viewed;		// xrBeginFrame done; the eyes located, to be drawn

	bool BeginFrame(Frame &frame) override {
		begun = viewed = false;
		state = XrFrameState{XR_TYPE_FRAME_STATE};
		if (!XR(xrWaitFrame(session, nullptr, &state)) || !XR(xrBeginFrame(session, nullptr)))
			return false;
		begun = true;
		if (!state.shouldRender)
			return false;

		XrViewState viewState{XR_TYPE_VIEW_STATE};
		XrViewLocateInfo locate{XR_TYPE_VIEW_LOCATE_INFO};
		locate.viewConfigurationType	= XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO;
		locate.displayTime				= state.predictedDisplayTime;
		locate.space					= space;
		for (XrView &v : views)
			v = XrView{XR_TYPE_VIEW};
		uint32_t n = 0;
		if (!XR(xrLocateViews(session, &locate, &viewState, 2, &n, views)) || n != 2)
			return false;
		viewed = true;

		// the head: the left eye's way, between the eyes
		iso::float3x4 head = poseMatrix(views[0].pose);
		head.w = (head.w + poseMatrix(views[1].pose).w) / 2;
		store(frame.head, head);
		frame.hands = lastHands = readHands(state.predictedDisplayTime);
		// the floor's height by the stage
		XrSpaceLocation where{XR_TYPE_SPACE_LOCATION};
		frame.floor_known	= stageSpace && XR_SUCCEEDED(xrLocateSpace(stageSpace, space, state.predictedDisplayTime, &where)) && (where.locationFlags & XR_SPACE_LOCATION_POSITION_VALID_BIT);
		frame.floor_y		= frame.floor_known ? where.pose.position.y : 0;
		framesDrawn++;
		return true;
	}

	bool OverRoom() const override	{ return overRoom; }
	void SwitchRoom() override		{ switchRoom(); }
	void SetUpRoom() override		{ sceneCapture(); }
	// (they move with the reference space as it is recentred)
	int RoomThings(SceneThing *things, int most) override {
		return sceneStarted ? sceneLocate(state.predictedDisplayTime, things, most) : 0;
	}

	void FileShown(const char *file) override		{ anchorsShow(file); }
	void ViewLeft(const float view[16]) override	{ anchorsKeep(view, state.predictedDisplayTime); }
	bool ViewKept(float view[16]) override			{ return anchorsPlace(state.predictedDisplayTime, view); }

	// (the room's depth and picture only over the room: in VR nothing uses them, and steadying the one and adding the other to the
	// picture of the room are GPU work each frame)
	bool Scan(RoomScan &scan) override {
		if (!overRoom || !roomScan(state.predictedDisplayTime, scan))
			return false;
		scansTaken++;
		return true;
	}

	// (with where the camera was looking when the frame was taken: the head then, and the camera's pose on the head)
	bool Camera(CameraView &to) override {
		CameraImage image;
		if (!cameraTake(overRoom ? &image : nullptr))
			return false;
		XrTime time = xrTime(image.time);
		XrSpaceLocation where{XR_TYPE_SPACE_LOCATION};
		if (!headSpace || !XR_SUCCEEDED(xrLocateSpace(headSpace, space, time ? time : state.predictedDisplayTime, &where))
			|| !(where.locationFlags & XR_SPACE_LOCATION_ORIENTATION_VALID_BIT))
			return false;
		// the room's directions into the camera's: into the head's (the head's turn, inverted), then the camera's turn on the head
		XrPosef lens{};
		lens.orientation = {image.rotation[0], image.rotation[1], image.rotation[2], image.rotation[3]};
		iso::float3x4	head = poseMatrix(where.pose), camera = poseMatrix(lens);
		// where it was: the head's place, and the lens's offset on it turned as the head was
		iso::float3		at = head * iso::position3(iso::float3{image.position[0], image.position[1], image.position[2]});
		iso::float3x3	turn = iso::get_rot(camera) * iso::transpose(iso::get_rot(head));
		const iso::float3 columns[3] = {turn.x, turn.y, turn.z};
		for (int col = 0; col < 3; col++) {
			to.to_camera[col * 3 + 0] = columns[col].x;
			to.to_camera[col * 3 + 1] = columns[col].y;
			to.to_camera[col * 3 + 2] = columns[col].z;
		}
		to.camera_at[0]	= at.x;
		to.camera_at[1]	= at.y;
		to.camera_at[2]	= at.z;
		to.picture		= image.picture;
		to.width		= image.width;
		to.height		= image.height;
		to.exposure		= image.exposure;
		memcpy(to.lens, image.lens, sizeof to.lens);
		cameraFrames++;
		return true;
	}

	int Views() const override	{ return 2; }
	bool GetView(int i, View &view) override {
		Eye& eye = eyes[i];
		uint32_t index = 0;
		XrSwapchainImageAcquireInfo acquire{XR_TYPE_SWAPCHAIN_IMAGE_ACQUIRE_INFO};
		XR(xrAcquireSwapchainImage(eye.swapchain, &acquire, &index));
		XrSwapchainImageWaitInfo wait{XR_TYPE_SWAPCHAIN_IMAGE_WAIT_INFO};
		wait.timeout = XR_INFINITE_DURATION;
		XR(xrWaitSwapchainImage(eye.swapchain, &wait));

		view.image	= eye.images[index].image;
		view.width	= eye.width;
		view.height	= eye.height;
		store(view.projection, projectionOf(views[i].fov, 0.05f, 100));
		store(view.eye, poseMatrix(views[i].pose));

		// (a view drawn from elsewhere, as the engine's fixed one for timing is, is still given to the compositor at the head's pose, so it
		// is shown as drawn, on the screen: given at its own, it would be put where that looks, likely out of sight)
		XrCompositionLayerProjectionView &to = drawn[i];
		to = XrCompositionLayerProjectionView{XR_TYPE_COMPOSITION_LAYER_PROJECTION_VIEW};
		to.pose								= views[i].pose;
		to.fov								= views[i].fov;
		to.subImage.swapchain				= eye.swapchain;
		to.subImage.imageRect.extent		= {eye.width, eye.height};
		return true;
	}
	void ViewDrawn(int i) override {
		glFlush();
		XrSwapchainImageReleaseInfo release{XR_TYPE_SWAPCHAIN_IMAGE_RELEASE_INFO};
		XR(xrReleaseSwapchainImage(eyes[i].swapchain, &release));
	}

	void EndFrame() override {
		if (!begun)
			return;
		XrCompositionLayerPassthroughFB passLayer{XR_TYPE_COMPOSITION_LAYER_PASSTHROUGH_FB};
		XrCompositionLayerProjection layer{XR_TYPE_COMPOSITION_LAYER_PROJECTION};
		const XrCompositionLayerBaseHeader* layers[2];
		uint32_t layerCount = 0;
		if (viewed) {
			if (passthroughLayer && overRoom) {
				passLayer.layerHandle	= passthroughLayer;
				passLayer.flags			= XR_COMPOSITION_LAYER_BLEND_TEXTURE_SOURCE_ALPHA_BIT;
				layers[layerCount++]	= (XrCompositionLayerBaseHeader*)&passLayer;
			}
			layer.layerFlags	= XR_COMPOSITION_LAYER_BLEND_TEXTURE_SOURCE_ALPHA_BIT;
			layer.space			= space;
			layer.viewCount		= 2;
			layer.views			= drawn;
			layers[layerCount++] = (XrCompositionLayerBaseHeader*)&layer;
		}
		XrFrameEndInfo end{XR_TYPE_FRAME_END_INFO};
		end.displayTime			= state.predictedDisplayTime;
		end.environmentBlendMode = XR_ENVIRONMENT_BLEND_MODE_OPAQUE;
		end.layerCount			= layerCount;
		end.layers				= layers;
		XR(xrEndFrame(session, &end));
	}
};

}

Output& headset() {
	static Headset	one;
	return one;
}

bool headsetOpen() {
	return makeInstance() && makeSession();
}

void headsetReady(const char *data_folder) {
	if (hasAnchors && KEEP_ANCHORS)
		anchorsStart(instance, session, space, data_folder);
	if (hasHandMesh)
		startHandMeshes();
}

void headsetClose() {
	destroySession();
	xrDestroyInstance(instance);
}

bool headsetRunning() {
	return sessionRunning;
}

bool headsetSeesRoom() {
	return (hasDepth && !depthStarted) || (hasScene && !sceneStarted && sessionRunning);
}

bool headsetSeeRoom() {
	if (hasDepth && !depthStarted) {
		depthStarted = true;
		startDepth();
	}
	if (hasScene && !sceneStarted && sessionRunning) {
		sceneStarted = true;
		sceneStart(instance, session, space);
	}
	return (depthStarted || !hasDepth) && (sceneStarted || !hasScene);
}

void headsetStatus() {
	static int64_t last = nanoseconds();
	int64_t now = nanoseconds();
	if (now - last < 10000000000LL)
		return;
	double	seconds = (now - last) * 1e-9;
	last = now;
	char	engine[1024];
	engineStatus(engine, sizeof engine);
	auto	hand = [](int i) {
		static char text[2][48];
		iso::_format(text[i], sizeof text[i], "%s%s%s", handKind[i], lastHands.posed[i] ? "" : " (not seen)", lastHands.held[i] ? " holding" : "");
		return text[i];
	};
	LOGI("status: %s, %s, %.0f fps; hands: left %s, right %s; camera %.0f/s, depth %.0f/s; %s", sessionRunning ? "running" : "not running",
		overRoom ? "AR" : "VR", framesDrawn / seconds, hand(0), hand(1), cameraFrames / seconds, scansTaken / seconds, engine);
	framesDrawn = cameraFrames = scansTaken = 0;
}
