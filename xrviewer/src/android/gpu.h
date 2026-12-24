// What GL ES has of its own (see host.h): the GPU's timer (EXT_disjoint_timer_query), and saying that a depth picture is done with
#pragma once
#include "graphics.h"
#include <GLES2/gl2ext.h>

const GLenum	GPU_TIME = GL_TIME_ELAPSED_EXT;		// (what a query of the timer asks for)

inline PFNGLGETQUERYOBJECTUI64VEXTPROC	gpuGetQuery;

// whether there is a timer (to be asked first)
inline bool gpuTimer() {
	const char *extensions = (const char*)glGetString(GL_EXTENSIONS);
	if (extensions && strstr(extensions, "GL_EXT_disjoint_timer_query"))
		gpuGetQuery = (PFNGLGETQUERYOBJECTUI64VEXTPROC)eglGetProcAddress("glGetQueryObjectui64vEXT");
	return !!gpuGetQuery;
}
// a finished query's nanoseconds
inline GLuint64 gpuTime(GLuint query) {
	GLuint64 ns = 0;
	gpuGetQuery(query, GL_QUERY_RESULT, &ns);
	return ns;
}
// whether the GPU's clock changed since this was last asked, which spoils the timings begun before
inline bool gpuClockChanged() {
	GLint disjoint = 0;
	glGetIntegerv(GL_GPU_DISJOINT_EXT, &disjoint);
	return disjoint != 0;
}
// the depth picture drawn with is done with: not worth a tiled GPU's writing it out of its tiles
inline void gpuDropDepth() {
	const GLenum	depths[2] = {GL_DEPTH_ATTACHMENT, GL_STENCIL_ATTACHMENT};
	glInvalidateFramebuffer(GL_FRAMEBUFFER, 2, depths);
}
