// What the viewer asks of the machine it runs on, done in the platform's own folder (android/, mac/). What differs in its types or is
// better inline is in headers each platform's folder has its own of, found by the include path as the engine's are: gpu.h, and for
// openxr/ xr_platform.h and cameras.h.
#pragma once
#include "base/array.h"

// a line in the log
void	hostLog(const char *format, ...) __attribute__((format(printf, 1, 2)));
#define LOGI(...)	hostLog(__VA_ARGS__)

// a file built into the app (empty: there is none)
iso::malloc_block	hostAsset(const char *name);

// a setting that can be changed while the app runs, for timing and debugging ("solids", "fixed", "say"): empty when it is not set
const int	HOST_SETTING = 92;
void	hostSetting(const char *name, char (&value)[HOST_SETTING]);

// what VS Code is to call this machine
void	hostName(char *name, size_t size);
