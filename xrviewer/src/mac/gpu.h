// What desktop GL has of its own (see host.h, and android/gpu.h for what each is)
#pragma once
#include "graphics.h"

const GLenum	GPU_TIME = GL_TIME_ELAPSED;

inline bool gpuTimer() {
	return true;
}
inline GLuint64 gpuTime(GLuint query) {
	GLuint64 ns = 0;
	glGetQueryObjectui64v(query, GL_QUERY_RESULT, &ns);
	return ns;
}
inline bool gpuClockChanged() {
	return false;
}
inline void gpuDropDepth() {}		// (glInvalidateFramebuffer is GL 4.3's; the Mac has 4.1)
