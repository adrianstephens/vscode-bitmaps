// The headset viewer on Android: the activity, its GL context (EGL) and permissions, and what the viewer (host.h) and OpenXR
// (xr_platform.h) need of the system. The headset itself is openxr/headset.cpp.
#include "cameras.h"
#include "xr_platform.h"
#include "../host.h"
#include "../openxr/headset.h"
#include <android/log.h>
#include <android/asset_manager.h>
#include <sys/system_properties.h>
#include <stdarg.h>

static android_app	*app;

//-----------------------------------------------------------------------------
// what the viewer asks of the system
//-----------------------------------------------------------------------------

void hostLog(const char *format, ...) {
	va_list args;
	va_start(args, format);
	__android_log_vprint(ANDROID_LOG_INFO, "xrviewer", format, args);
	va_end(args);
}

iso::malloc_block hostAsset(const char *name) {
	iso::malloc_block	data;
	if (AAsset *asset = AAssetManager_open(app->activity->assetManager, name, AASSET_MODE_BUFFER)) {
		size_t	n = AAsset_getLength(asset);
		memcpy(data.create(n), AAsset_getBuffer(asset), n);
		AAsset_close(asset);
	}
	return data;
}

// adb shell setprop debug.xrviewer.<name> <value>
static_assert(HOST_SETTING == PROP_VALUE_MAX);
void hostSetting(const char *name, char (&value)[HOST_SETTING]) {
	char	property[64];
	iso::_format(property, sizeof property, "debug.xrviewer.%s", name);
	value[0] = 0;
	__system_property_get(property, value);
}

void hostName(char *name, size_t size) {
	char	model[PROP_VALUE_MAX] = "";
	__system_property_get("ro.product.model", model);
	iso::_format(name, size, "%s", model);
}

//-----------------------------------------------------------------------------
// EGL
//-----------------------------------------------------------------------------

static EGLDisplay	display;
static EGLConfig	config;
static EGLContext	context;
static EGLSurface	surface;

static bool makeEGL() {
	display = eglGetDisplay(EGL_DEFAULT_DISPLAY);
	eglInitialize(display, nullptr, nullptr);
	const EGLint wanted[] = {EGL_RED_SIZE, 8, EGL_GREEN_SIZE, 8, EGL_BLUE_SIZE, 8, EGL_ALPHA_SIZE, 8, EGL_DEPTH_SIZE, 0,
		EGL_RENDERABLE_TYPE, EGL_OPENGL_ES3_BIT, EGL_SURFACE_TYPE, EGL_PBUFFER_BIT, EGL_NONE};
	EGLint n = 0;
	if (!eglChooseConfig(display, wanted, &config, 1, &n) || !n)
		return false;
	const EGLint attributes[] = {EGL_CONTEXT_CLIENT_VERSION, 3, EGL_NONE};
	context = eglCreateContext(display, config, EGL_NO_CONTEXT, attributes);
	const EGLint size[] = {EGL_WIDTH, 16, EGL_HEIGHT, 16, EGL_NONE};
	surface = eglCreatePbufferSurface(display, config, size);
	return eglMakeCurrent(display, surface, surface, context);
}

//-----------------------------------------------------------------------------
// what OpenXR needs of the system
//-----------------------------------------------------------------------------

static bool check(XrResult result, const char *what) {
	if (XR_SUCCEEDED(result))
		return true;
	LOGI("%s failed: %d", what, result);
	return false;
}

bool xrPlatformLoader() {
	PFN_xrInitializeLoaderKHR initialize = nullptr;
	xrGetInstanceProcAddr(XR_NULL_HANDLE, "xrInitializeLoaderKHR", (PFN_xrVoidFunction*)&initialize);
	if (!initialize)
		return false;
	XrLoaderInitInfoAndroidKHR loader{XR_TYPE_LOADER_INIT_INFO_ANDROID_KHR};
	loader.applicationVM		= app->activity->vm;
	loader.applicationContext	= app->activity->clazz;
	return check(initialize((XrLoaderInitInfoBaseHeaderKHR*)&loader), "xrInitializeLoaderKHR");
}

const void *xrPlatformInstance() {
	static XrInstanceCreateInfoAndroidKHR info{XR_TYPE_INSTANCE_CREATE_INFO_ANDROID_KHR};
	info.applicationVM			= app->activity->vm;
	info.applicationActivity	= app->activity->clazz;
	return &info;
}

const void *xrPlatformGraphics(XrInstance instance, XrSystemId system) {
	PFN_xrGetOpenGLESGraphicsRequirementsKHR requirements = nullptr;
	xrGetInstanceProcAddr(instance, "xrGetOpenGLESGraphicsRequirementsKHR", (PFN_xrVoidFunction*)&requirements);
	XrGraphicsRequirementsOpenGLESKHR need{XR_TYPE_GRAPHICS_REQUIREMENTS_OPENGL_ES_KHR};
	if (!requirements || !check(requirements(instance, system, &need), "xrGetOpenGLESGraphicsRequirementsKHR"))
		return nullptr;
	static XrGraphicsBindingOpenGLESAndroidKHR binding{XR_TYPE_GRAPHICS_BINDING_OPENGL_ES_ANDROID_KHR};
	binding.display	= display;
	binding.config	= config;
	binding.context	= context;
	return &binding;
}

//-----------------------------------------------------------------------------
// The activity
//-----------------------------------------------------------------------------

static bool	resumed;

static void onCommand(android_app*, int32_t command) {
	switch (command) {
		case APP_CMD_RESUME:	resumed = true; LOGI("resumed"); break;
		case APP_CMD_PAUSE:		resumed = false; LOGI("paused"); break;
		case APP_CMD_STOP:		LOGI("stopped"); break;
		case APP_CMD_DESTROY:	LOGI("destroyed: the activity is finishing"); break;
	}
}

void android_main(android_app *_app) {
	app = _app;
	app->onAppCmd = onCommand;
	LOGI("starting");
	if (!makeEGL() || !headsetOpen()) {
		LOGI("could not start");
		ANativeActivity_finish(app->activity);
		return;
	}
	engineInit(app->activity->internalDataPath);
	headsetReady(app->activity->internalDataPath);

	bool	cameras = false, seen = false;
	while (!app->destroyRequested) {
		// Wait a little (the session's events do not wake the looper) before the session runs, never once it does; after the first
		// event, only take what is already there
		int events, timeout = headsetRunning() ? 0 : 100;
		android_poll_source *source;
		while (ALooper_pollOnce(timeout, nullptr, &events, (void**)&source) >= 0) {
			if (source)
				source->process(app, source);
			timeout = 0;
		}

		if (!headsetEvents())
			ANativeActivity_finish(app->activity);

		// the cameras, once the permission is given (it is asked for on the way)
		if (resumed && !cameras && cameraPermission(app)) {
			cameras = true;
			startCameras();
		}
		// and the depth scan and the room's things, once the scene permission is
		if (resumed && !seen && headsetSeesRoom() && scenePermission(app))
			seen = headsetSeeRoom();
		if (headsetRunning())
			engineDraw(headset());
		headsetStatus();
	}
	engineStop();
	stopCameras();
	headsetClose();
	LOGI("quit");
}
