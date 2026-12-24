// OpenXR on Android with GL ES: its headers for these, and what openxr/ needs done by the platform (main.cpp). Another platform's folder
// has its own of this name, found by the include path.
#pragma once
#define XR_USE_PLATFORM_ANDROID
#define XR_USE_GRAPHICS_API_OPENGL_ES
#define XR_USE_TIMESPEC
#include <jni.h>
#include <time.h>
#include <EGL/egl.h>
#include <GLES3/gl3.h>
#include <openxr/openxr.h>
#include <openxr/openxr_platform.h>

// a swapchain's picture (`image`, a GL texture)
typedef XrSwapchainImageOpenGLESKHR		XrPlatformImage;
const XrStructureType					XR_PLATFORM_IMAGE = XR_TYPE_SWAPCHAIN_IMAGE_OPENGL_ES_KHR;
// the extensions an instance has to have
const char* const						XR_PLATFORM_EXTENSIONS[2] = {XR_KHR_ANDROID_CREATE_INSTANCE_EXTENSION_NAME, XR_KHR_OPENGL_ES_ENABLE_EXTENSION_NAME};

// the loader readied, before anything else is asked of it
bool			xrPlatformLoader();
// what the making of an instance is given of the platform, and that of a session of its GL (null: this system's cannot be used)
const void*		xrPlatformInstance();
const void*		xrPlatformGraphics(XrInstance instance, XrSystemId system);
