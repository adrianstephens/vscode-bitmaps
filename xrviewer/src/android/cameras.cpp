#include "cameras.h"
#include "../host.h"
#include <time.h>
#include <EGL/egl.h>
#include <EGL/eglext.h>
#include <GLES2/gl2ext.h>
#include <camera/NdkCameraManager.h>
#include <camera/NdkCameraDevice.h>
#include <camera/NdkCameraMetadata.h>
#include <camera/NdkCaptureRequest.h>
#include <media/NdkImageReader.h>
#include <android/hardware_buffer.h>
#include "base/strings.h"

#include "jni_helper.h"

using namespace iso;

// the cameras' two, then the scene's (for the depth scan)
static const char* const PERMISSIONS[] = {"horizonos.permission.HEADSET_CAMERA", "android.permission.CAMERA", "com.oculus.permission.USE_SCENE"};
const int COUNT = 3;

// which of the permissions are held (bits); those not held are asked for, once
static unsigned permissions(android_app* app) {
	static bool asked = false;
	JNIEnv* env = nullptr;
	app->activity->vm->AttachCurrentThread(&env, nullptr);
	jni::ObjectHolder::env = env;
	jni::Object activity(app->activity->clazz);
	unsigned held = 0;
	for (int i = 0; i < COUNT; i++)
		if (activity.Call<int>("checkSelfPermission", java::lang::String(PERMISSIONS[i])) == 0)		// PackageManager.PERMISSION_GRANTED
			held |= 1 << i;
	if (held != (1 << COUNT) - 1 && !asked) {
		asked = true;
		LOGI("asking for the camera and scene permissions");
		jni::Array<java::lang::String> names(COUNT);
		for (int i = 0; i < COUNT; i++)
			names[i] = java::lang::String(PERMISSIONS[i]);
		activity.Call<void>("requestPermissions", names, 1);
	}
	return held;
}

bool cameraPermission(android_app* app) {
	return (permissions(app) & 3) == 3;
}

bool scenePermission(android_app* app) {
	return permissions(app) & 4;
}

// Meta's tag saying which eye a passthrough camera is by (0 left, 1 right)
const uint32_t POSITION_TAG = 0x80004d01;
// the size of picture asked for (the sensor's is 1728 square; the calibration is scaled to this)
const int WANTED = 1280;

struct Camera {
	string					id;
	ACameraDevice*			device	= nullptr;
	AImageReader*			reader	= nullptr;
	ACaptureSessionOutputContainer*	outputs = nullptr;
	ACaptureSessionOutput*	output	= nullptr;
	ACameraOutputTarget*	target	= nullptr;
	ACaptureRequest*		request	= nullptr;
	ACameraCaptureSession*	session	= nullptr;
	int						width = 0, height = 0;
	float					lens[4], rotation[4], position[3];
	AImage*					held[2] = {};		// the frames given out: the newest, and the one before (which the GPU may still be reading)
	int						given = 0;
	// each finished capture's exposure, by when it was taken, as the capture results say (on the camera's thread): the last few
	struct Exposure { int64_t time; float exposure; };
	Exposure				exposures[16];
	unsigned				exposed = 0;		// how many have been written (atomic)
};

static ACameraManager*	manager;
static Camera*			camera;

static void numbers(ACameraMetadata* md, uint32_t tag, float* to, int n) {
	ACameraMetadata_const_entry e;
	if (ACameraMetadata_getConstEntry(md, tag, &e) == ACAMERA_OK && e.type == ACAMERA_TYPE_FLOAT)
		for (int i = 0; i < n && i < int(e.count); i++)
			to[i] = e.data.f[i];
}

// What a camera is, in the log: its facing, the eye it is by, its lens's pose and calibration, its sensor and its clock. Gives which
// eye (-1 none), the YUV size of the sensor's shape nearest the wanted one (another shape is cropped, which the calibration does not
// say), and the calibration (scaled to that size).
static int describe(const char* id, ACameraMetadata* md, Camera& c) {
	ACameraMetadata_const_entry e;
	int eye = -1, array = 0, array_height = 0;
	if (ACameraMetadata_getConstEntry(md, POSITION_TAG, &e) == ACAMERA_OK && e.count)
		eye = e.type == ACAMERA_TYPE_BYTE ? e.data.u8[0] : e.data.i32[0];
	if (ACameraMetadata_getConstEntry(md, ACAMERA_SENSOR_INFO_ACTIVE_ARRAY_SIZE, &e) == ACAMERA_OK && e.count == 4) {
		array			= e.data.i32[2] - e.data.i32[0];
		array_height	= e.data.i32[3] - e.data.i32[1];
	}
	if (ACameraMetadata_getConstEntry(md, ACAMERA_SCALER_AVAILABLE_STREAM_CONFIGURATIONS, &e) == ACAMERA_OK) {
		for (uint32_t i = 0; i + 3 < e.count; i += 4) {
			int w = e.data.i32[i + 1], h = e.data.i32[i + 2];
			if (e.data.i32[i + 3] == 0 && e.data.i32[i] == AIMAGE_FORMAT_YUV_420_888		// an output
				&& int64_t(w) * array_height == int64_t(h) * array
				&& (!c.width || abs(w - WANTED) < abs(c.width - WANTED))) {
				c.width		= w;
				c.height	= h;
			}
		}
	}
	float intrinsics[5] = {};
	numbers(md, ACAMERA_LENS_INTRINSIC_CALIBRATION, intrinsics, 5);
	numbers(md, ACAMERA_LENS_POSE_ROTATION, c.rotation, 4);
	numbers(md, ACAMERA_LENS_POSE_TRANSLATION, c.position, 3);
	float scale = array ? float(c.width) / array : 1;
	for (int i = 0; i < 4; i++)
		c.lens[i] = intrinsics[i] * scale;
	int32_t source = -1;
	if (ACameraMetadata_getConstEntry(md, ACAMERA_SENSOR_INFO_TIMESTAMP_SOURCE, &e) == ACAMERA_OK)
		source = e.data.u8[0];
	LOGI("  camera %s: eye %d, YUV %dx%d of %d, lens %g %g %g %g (scaled), turn %g %g %g %g, at %g %g %g, clock %d", id, eye, c.width, c.height,
		array, c.lens[0], c.lens[1], c.lens[2], c.lens[3], c.rotation[0], c.rotation[1], c.rotation[2], c.rotation[3],
		c.position[0], c.position[1], c.position[2], source);
	return eye;
}

// a capture's exposure: its time, exposure time, sensitivity and the boost after it (100 for none), as the light it took in
static void captured(void* context, ACameraCaptureSession*, ACaptureRequest*, const ACameraMetadata* result) {
	Camera& c = *(Camera*)context;
	ACameraMetadata_const_entry e;
	int64_t time = 0, exposure = 0;
	int32_t sensitivity = 0, boost = 100;
	if (ACameraMetadata_getConstEntry(result, ACAMERA_SENSOR_TIMESTAMP, &e) == ACAMERA_OK && e.count)
		time = e.data.i64[0];
	if (ACameraMetadata_getConstEntry(result, ACAMERA_SENSOR_EXPOSURE_TIME, &e) == ACAMERA_OK && e.count)
		exposure = e.data.i64[0];
	if (ACameraMetadata_getConstEntry(result, ACAMERA_SENSOR_SENSITIVITY, &e) == ACAMERA_OK && e.count)
		sensitivity = e.data.i32[0];
	// (the Quest's cameras give no boost, and each asking for it logs an error: asked until it is missing once)
	static bool no_boost;
	if (!no_boost) {
		if (ACameraMetadata_getConstEntry(result, ACAMERA_CONTROL_POST_RAW_SENSITIVITY_BOOST, &e) == ACAMERA_OK && e.count)
			boost = e.data.i32[0];
		else
			no_boost = true;
	}
	if (!time || !exposure || !sensitivity)
		return;
	unsigned n = __atomic_load_n(&c.exposed, __ATOMIC_RELAXED);
	c.exposures[n % 16] = Camera::Exposure{time, float(exposure * 1e-9 * sensitivity / 100 * boost / 100)};
	__atomic_store_n(&c.exposed, n + 1, __ATOMIC_RELEASE);
}

// the exposure of the capture taken at `time`, or the newest known if its result has not come yet (0: none known)
static float exposureAt(Camera& c, int64_t time) {
	unsigned n = __atomic_load_n(&c.exposed, __ATOMIC_ACQUIRE);
	for (unsigned i = 0; i < 16 && i < n; i++) {
		const Camera::Exposure& e = c.exposures[(n - 1 - i) % 16];
		if (e.time == time)
			return e.exposure;
	}
	return n ? c.exposures[(n - 1) % 16].exposure : 0;
}

static void open(Camera& c) {
	static ACameraDevice_StateCallbacks deviceCallbacks = {
		nullptr,
		[](void*, ACameraDevice* d) { LOGI("camera %s disconnected", ACameraDevice_getId(d)); },
		[](void*, ACameraDevice* d, int error) { LOGI("camera %s error %d", ACameraDevice_getId(d), error); },
	};
	camera_status_t status = ACameraManager_openCamera(manager, (const char*)c.id, &deviceCallbacks, &c.device);
	if (status != ACAMERA_OK) {
		LOGI("  open %s failed: %d", (const char*)c.id, status);
		c.device = nullptr;
		return;
	}
	// (four buffers: two held, one being filled, one spare)
	media_status_t made = AImageReader_newWithUsage(c.width, c.height, AIMAGE_FORMAT_YUV_420_888, AHARDWAREBUFFER_USAGE_GPU_SAMPLED_IMAGE, 4, &c.reader);
	if (made != AMEDIA_OK) {
		LOGI("  no image reader for %s: %d", (const char*)c.id, made);
		return;
	}
	ANativeWindow* window;
	AImageReader_getWindow(c.reader, &window);

	ACaptureSessionOutputContainer_create(&c.outputs);
	ACaptureSessionOutput_create(window, &c.output);
	ACaptureSessionOutputContainer_add(c.outputs, c.output);
	static ACameraCaptureSession_stateCallbacks sessionCallbacks = {
		nullptr,
		[](void*, ACameraCaptureSession*) { LOGI("capture session closed"); },
		[](void*, ACameraCaptureSession*) { LOGI("capture session ready"); },
		[](void*, ACameraCaptureSession*) { LOGI("capture session active"); },
	};
	status = ACameraDevice_createCaptureSession(c.device, c.outputs, &sessionCallbacks, &c.session);
	if (status != ACAMERA_OK) {
		LOGI("  session %s failed: %d", (const char*)c.id, status);
		return;
	}
	ACameraDevice_createCaptureRequest(c.device, TEMPLATE_PREVIEW, &c.request);
	ACameraOutputTarget_create(window, &c.target);
	ACaptureRequest_addTarget(c.request, c.target);
	static ACameraCaptureSession_captureCallbacks captureCallbacks = {};
	captureCallbacks.context			= &c;
	captureCallbacks.onCaptureCompleted	= captured;
	status = ACameraCaptureSession_setRepeatingRequest(c.session, &captureCallbacks, 1, &c.request, nullptr);
	LOGI("  camera %s streaming %dx%d: %d", (const char*)c.id, c.width, c.height, status);
}

void startCameras() {
	if (manager)
		return;
	manager = ACameraManager_create();
	ACameraIdList* ids = nullptr;
	camera_status_t status = ACameraManager_getCameraIdList(manager, &ids);
	if (status != ACAMERA_OK || !ids) {
		LOGI("camera list failed: %d", status);
		return;
	}
	LOGI("%d cameras", ids->numCameras);
	for (int i = 0; i < ids->numCameras; i++) {
		ACameraMetadata* md = nullptr;
		if (ACameraManager_getCameraCharacteristics(manager, ids->cameraIds[i], &md) != ACAMERA_OK)
			continue;
		auto c = new Camera;
		c->id = ids->cameraIds[i];
		int eye = describe(ids->cameraIds[i], md, *c);
		ACameraMetadata_free(md);
		if (eye == 0 && !camera && c->width) {
			camera = c;
			open(*c);
		} else {
			delete c;
		}
	}
	ACameraManager_deleteCameraIdList(ids);
	if (!camera)
		LOGI("no left passthrough camera");
}

void stopCameras() {
	if (Camera* c = camera) {
		if (c->session)	{ ACameraCaptureSession_stopRepeating(c->session); ACameraCaptureSession_close(c->session); }
		if (c->request)	ACaptureRequest_free(c->request);
		if (c->target)	ACameraOutputTarget_free(c->target);
		if (c->outputs)	ACaptureSessionOutputContainer_free(c->outputs);
		if (c->output)	ACaptureSessionOutput_free(c->output);
		if (c->device)	ACameraDevice_close(c->device);
		for (AImage* image : c->held)
			if (image)
				AImage_delete(image);
		if (c->reader)	AImageReader_delete(c->reader);
		delete c;
		camera = nullptr;
	}
	if (manager) {
		ACameraManager_delete(manager);
		manager = nullptr;
	}
}

// A frame's buffer as the external texture the frames are given in (0 when it cannot be). Its EGL image is kept until the next.
static GLuint pictureOf(AHardwareBuffer* buffer) {
	static bool			tried;
	static GLuint		picture;
	static EGLImageKHR	last = EGL_NO_IMAGE_KHR;
	static PFNEGLGETNATIVECLIENTBUFFERANDROIDPROC	getClientBuffer;
	static PFNEGLCREATEIMAGEKHRPROC					createImage;
	static PFNEGLDESTROYIMAGEKHRPROC				destroyImage;
	static PFNGLEGLIMAGETARGETTEXTURE2DOESPROC		targetTexture;
	EGLDisplay	display = eglGetCurrentDisplay();
	// (on unit 0, whose external target the engine does not use; the active unit, which it keeps track of, put back)
	GLint		active = 0;
	glGetIntegerv(GL_ACTIVE_TEXTURE, &active);
	if (!tried) {
		tried = true;
		const char *egl = eglQueryString(display, EGL_EXTENSIONS);
		if (!egl || !strstr(egl, "EGL_ANDROID_get_native_client_buffer") || !strstr(egl, "EGL_ANDROID_image_native_buffer")) {
			LOGI("the camera's pictures need EGL_ANDROID_get_native_client_buffer and EGL_ANDROID_image_native_buffer");
			return 0;
		}
		getClientBuffer	= (PFNEGLGETNATIVECLIENTBUFFERANDROIDPROC)eglGetProcAddress("eglGetNativeClientBufferANDROID");
		createImage		= (PFNEGLCREATEIMAGEKHRPROC)eglGetProcAddress("eglCreateImageKHR");
		destroyImage	= (PFNEGLDESTROYIMAGEKHRPROC)eglGetProcAddress("eglDestroyImageKHR");
		targetTexture	= (PFNGLEGLIMAGETARGETTEXTURE2DOESPROC)eglGetProcAddress("glEGLImageTargetTexture2DOES");
		if (!getClientBuffer || !createImage || !destroyImage || !targetTexture)
			return 0;
		glActiveTexture(GL_TEXTURE0);
		glGenTextures(1, &picture);
		glBindTexture(GL_TEXTURE_EXTERNAL_OES, picture);
		glTexParameteri(GL_TEXTURE_EXTERNAL_OES, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
		glTexParameteri(GL_TEXTURE_EXTERNAL_OES, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
		glTexParameteri(GL_TEXTURE_EXTERNAL_OES, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
		glTexParameteri(GL_TEXTURE_EXTERNAL_OES, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
		glActiveTexture(active);
	}
	if (!picture)
		return 0;

	EGLClientBuffer	client	= getClientBuffer(buffer);
	const EGLint	attributes[] = {EGL_IMAGE_PRESERVED_KHR, EGL_TRUE, EGL_NONE};
	EGLImageKHR		image	= client ? createImage(display, EGL_NO_CONTEXT, EGL_NATIVE_BUFFER_ANDROID, client, attributes) : EGL_NO_IMAGE_KHR;
	if (image == EGL_NO_IMAGE_KHR) {
		static bool said;
		if (!said)
			LOGI("a camera frame could not be made an EGL image: 0x%x", eglGetError());
		said = true;
		return 0;
	}
	glActiveTexture(GL_TEXTURE0);
	glBindTexture(GL_TEXTURE_EXTERNAL_OES, picture);
	targetTexture(GL_TEXTURE_EXTERNAL_OES, (GLeglImageOES)image);
	glBindTexture(GL_TEXTURE_EXTERNAL_OES, 0);
	glActiveTexture(active);
	if (last != EGL_NO_IMAGE_KHR)
		destroyImage(display, last);		// (the texture kept what it needed until the GPU was done)
	last = image;
	return picture;
}

static int64_t nanoseconds(clockid_t clock) {
	timespec t;
	clock_gettime(clock, &t);
	return t.tv_sec * 1000000000LL + t.tv_nsec;
}

// A frame's time on CLOCK_MONOTONIC. The clock the camera stamps its frames by (its metadata says only "unknown") is the one its first
// frame is a little behind, or neither (-1: the frames are taken to be as old as Meta says they are, about 30 ms)
static int64_t monotonic(int64_t time) {
	const int64_t		DELAY = 30000000;
	static clockid_t	stamped = -2;		// (not yet known)
	int64_t				mono = nanoseconds(CLOCK_MONOTONIC), boot = nanoseconds(CLOCK_BOOTTIME);
	if (stamped == -2) {
		int64_t m = mono - time, b = boot - time;
		stamped = m >= 0 && m < 500000000 ? CLOCK_MONOTONIC : b >= 0 && b < 500000000 ? CLOCK_BOOTTIME : -1;
		LOGI("the camera's clock: %s (a frame %.1f ms old on the monotonic clock, %.1f ms on the boot clock)",
			stamped == CLOCK_MONOTONIC ? "monotonic" : stamped == CLOCK_BOOTTIME ? "boot" : "neither", m * 1e-6, b * 1e-6);
	}
	return stamped == CLOCK_MONOTONIC ? time : stamped == CLOCK_BOOTTIME ? time - (boot - mono) : mono - DELAY;
}

bool cameraTake(CameraImage* to) {
	Camera* c = camera;
	if (!c || !c->reader)
		return false;
	AImage* image = nullptr;
	if (AImageReader_acquireLatestImage(c->reader, &image) != AMEDIA_OK || !image)
		return false;
	AHardwareBuffer* buffer = nullptr;
	int64_t time = 0;
	if (AImage_getHardwareBuffer(image, &buffer) != AMEDIA_OK || !buffer) {
		AImage_delete(image);
		return false;
	}
	AImage_getTimestamp(image, &time);
	if (c->held[1])
		AImage_delete(c->held[1]);
	c->held[1]	= c->held[0];
	c->held[0]	= image;
	if (!c->given++)
		LOGI("camera %s: frames coming", (const char*)c->id);
	if (!to)
		return false;
	CameraImage& out = *to;
	out.picture	= pictureOf(buffer);
	if (!out.picture)
		return false;
	out.time	= monotonic(time);
	out.width	= c->width;
	out.height	= c->height;
	memcpy(out.lens, c->lens, sizeof(out.lens));
	memcpy(out.rotation, c->rotation, sizeof(out.rotation));
	memcpy(out.position, c->position, sizeof(out.position));
	out.exposure = exposureAt(*c, time);
	// (said once, and again when it changes much)
	static float said = -1;
	if (said < 0 || (out.exposure > 0) != (said > 0) || out.exposure > said * 4 || out.exposure < said / 4) {
		said = out.exposure;
		if (out.exposure > 0)
			LOGI("camera exposure: %.3g (time x ISO/100, seconds)", out.exposure);
		else
			LOGI("camera exposure: not given with this frame (the room's picture is not in light levels)");
	}
	return true;
}

