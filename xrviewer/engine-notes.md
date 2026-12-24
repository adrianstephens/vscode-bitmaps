# Engine notes

Problems and awkward spots found in the engine (`/Volumes/DevSSD/dev/shared`) while building xrviewer, to come back to.
**Fixed** means fixed in the engine's working copy (not committed); the rest are still open.

## Fixed

- **simd `sin`/`cos`/`sincos`/`sinpi`** (`common/base/simd.h`): `fma` had its arguments in the wrong order, so range reduction was
  wrong outside ±π/4; the `sinpi` sign line never compiled. This affects every platform, the Mac included.
- **`Surface` copy-assign** (`platforms/opengl/_graphics.h`): the default copy took ownership of the renderbuffer, so it was deleted twice.
- **`iso::log2`** (`common/iso/iso.cpp`): an unqualified `log2` was ambiguous with libc++'s.
- **`hash.h:693`**: a missing `move`.
- **`JSONval::push_back`** (`common/extra/json.h`): `if (type = NONE)` (an assignment), so it never made an array and always failed.
- **`JSONval::get<const char*>()` of an empty string** gave a null pointer (an empty `string` has no storage), so `get("")` returned
  null, not the default. xrviewer crashed in `strcmp` on a model with `"unit": ""`. It now gives `""`.
- **Android `sockets.cpp`** was stale and didn't compile (`fixed_string::format`, the address of a temporary `timeval`, `accept`
  with an `int*`). It's now the Mac file plus `MSG_NOSIGNAL` on `send`, so a peer that has gone gives an error instead of killing
  the app with SIGPIPE.
- **`make_parameters`** (`platforms/opengl/_graphics.cpp`) kept uniform names in a fixed 1024-character buffer and registers in
  arrays of 64, with no bounds checks: a big shader (the .scad field's) would overrun the stack. Both are now sized from the uniform
  count. A uniform of a type it doesn't know (unsigned, integer samplers, sampler arrays, 3D textures) had an uninitialised type;
  now it's given a count of 0, so setting it does nothing.
- **Vertex inputs with non-semantic names** (`a_position`, `a_face`): `OGLShader::Init` takes an optional `ShaderInput` list
  (name → usage). Before, inputs could only be bound by semantic names.
- **Android `int8` was unsigned** (`platforms/android/platform.h`, 2026-12-21): it defined `USE_SIGNEDCHAR`, copied from the Mac file, which
  makes `int8` plain `char`, but plain `char` is unsigned on Android's ARM. So every `int8` mask of -1 was 255, `make_mask`/`select`
  with an integer mask picked only the low byte, and `float3x4(identity)` (and every `mat(identity)`) was all zeros. It's now defined only
  where `__CHAR_UNSIGNED__` isn't. Found with a scratch program on the Quest; the whole tree rebuilds and physicstest passes. xrviewer's
  `IDENTITY` workaround is gone.
- **`platforms/android/jni_helper.h` didn't compile** (revived 2026-12-21; cameras.cpp's permission calls use it now: `activity.Call<int>("checkSelfPermission", String(name))`,
  `Call<void>("requestPermissions", Array<String>(n, names), 1)`; both checked on the Quest). `common/base/defs_base.h` lost `concat_strings` and the
  array-plus-literal `operator+` (restored from the 2020 copies); `explode<...>::type` is now `meta::explode<...>`, and the class name now comes from
  `meta::name_s<T>` (the end of the list ends the name, and the engine's `iso::` is dropped, so `iso::java::lang::String` is `java/lang/String`);
  signatures go to JNI through `sig_chars`; a returned object is made `T(obj, own)` (a local reference to delete); the object `Array`, `Global`
  and `Class` lost their old `(env, ...)` constructors; `GetFieldID`/`SetField` bugs (instance fields looked up as static, `set` calling `get`);
  `ExceptionCheck(env)` and `FindClass` are declared; `LOGI`... are `#ifndef`-guarded. Still to know: `ObjectHolder::env` (thread_local) must be set
  by the caller on each thread that uses it (cameras.cpp does, after `AttachCurrentThread`); only `Call`/`Array<String>`/`String` are exercised,
  not fields, `Global`, `Class<T>`'s cached-ID forms (`"name"_static`) or `ExceptionCheck`.

- **GJK + EPA for boxes, cylinders, cones and capsules** (`systems/collision/collision.cpp` `coll_gjk`, `common/maths/simplex`, 2026-12-21).
  `coll_gjk` gave every contact `normal = zero; //TBD`, its depth was GJK's distance (0 once they overlap) and its point was in B's frame;
  its supports went through `inverse` where a direction needs the transpose (wrong for a box's unequal extents). It now works in world
  space (each support is `matrix * canonical(transpose(matrix) * v)`) and calls the new `penetration()` in simplex.h: GJK, then EPA from
  GJK's simplex when they overlap, giving the normal from B to A, the depth and both deepest points, as `coll_sphere_sphere` does.
  EPA3 had three bugs: the loop adding a facet on each silhouette edge never advanced (so it filled the pool with facets on the first edge
  and gave up), the silhouette walk started from the expanded facet itself with its neighbours' edge numbers instead of from its
  neighbours, and never marked it gone (PhysX's `silhouette` does both); and the answer was read from a facet already back in the
  pool, which writes its free-list link over the plane (one byte, so harmless in practice). Checked on the Quest by `make epatest`
  (xrviewer/test/epa.cpp): cubes side by side and swapped, a turned cube's edge in a face, long thin turned boxes face to face, a ball sunk
  in a box, a box deep inside a box, and two pairs apart, each against its known depth, normal and points, and apart once moved out
  by the answer; with either loop bug put back, most fail. `collision.cpp` itself isn't built for Android (fibers.h and lockfree.h
  don't compile there), but it type-checks apart from those.
- **`simplex_difference::gjk`'s first way out** (`common/maths/simplex.h`, 2026-12-23) compared `dot(initial_dir, closest)` with `separated * dist`,
  `dist` being `len(closest)`; it is over `len(initial_dir)` that it is a bound on how far apart they are, so with `separated` above 0 it called some
  pairs apart that were nearer than that, or overlapping. The engine's own callers all ask with 0, where the two are the same. Checked by `make epatest`.
- **`fixed_pool_deferred`** (`common/allocators/pool.h`) called `by_index` from its dependent base unqualified, which clang rejects.
- **The OpenGL back end on the Mac** (`platforms/opengl/_graphics.h`, `_graphics.cpp`): it was written for GL 2 with Apple's old
  extensions. It now includes `gl3.h` and uses the sized formats, and gives a `#version 300 es` shader to the 4.1 core profile as
  `#version 410 core`. `compile_shader` is declared in the header. Drawn with by xrviewer's window (`src/mac/`) on 2026-12-24.

## Open

### The Mac (2026-12-24)
- **`_format(dest, size, "%s", text)` with a `char*` or `char` array** picks the `va_list` overload, since `va_list` is a `char*` on the
  Mac (and on Windows), and reads the text itself as the arguments: a crash. A `const char*` is safe, so the callers cast. A different
  name for the `va_list` ones would end it.
- **`socket_addr_head`** (`common/comms/ip.h`) has Linux's 16-bit family. BSD's is a length byte and then a family byte, so the Mac sees
  length 2 and family 0. `connect` puts up with it, but the family of an address the system fills in would not compare equal to `AF_INET`.
- **Writing to a socket whose other end has gone raises SIGPIPE** on the Mac, which has no `MSG_NOSIGNAL` (`SO_NOSIGPIPE` is its way).
  xrviewer ignores the signal.
- **The back end draws with vertex array 0**, which a core profile does not allow: whoever makes the context must bind one (`src/mac/main.mm`).
- **`app.mm`'s GL path is a stub**, so xrviewer makes its own window.

### Maths
- **`simplex_difference<3>::gjk` / `EPAPenetration` on shapes that just touch** (a corner or an edge exactly on the other): `gjk` can answer with
  a distance that is NaN (S2D divides by the area of a triangle whose points are in a line), and EPA then fails (2) with nothing to start from.
  physics.cpp's `touching()` asks again with one shape moved a little away.

### Platform layer (Android)
- **`Thread` is always created detached**, so `Join()` (`pthread_join`) can't work. Code that needs to wait for a thread has to
  use a flag of its own (see `xrviewer/src/link.cpp`).
- **`Event::wait()`** calls `pthread_cond_wait` without locking the mutex first, then unlocks it: undefined behaviour.
- **`Thread::processors()`** returns 1.
- **The Mac and Android `sockets.cpp` are now the same apart from one line**: one POSIX file could serve both, and iOS too.
- **The socket API has no `shutdown`**, which is what wakes a `recv` blocked on another thread. It also has no helper to connect
  to an address and port, so the `sockaddr_in` is built by hand.
- **`socket_receive` returns 0 for both a closed connection and an error.**
- **`sockets.h` has no UDP send-to or receive-from**, and `socket_connect` takes a non-const `void*` address. The address types
  that would do it (`IP4::socket_addr` with `send`/`recv`/`connect`) are in `comms/ip.h`, which pulls in streams and isn't in the
  simple API, so link.cpp's discovery calls `sendto`/`recvfrom` directly.
- **`socket_broadcast` binds the socket that takes the answers only after it has sent**, so a quick answer can arrive before
  anything is listening and be lost. The answers also have to come to a fixed port (`port_in`), not to the sender's port, so two
  programs asking at once collide. Sending and receiving on one socket, as link.cpp's `find` does, avoids both.
- **`socket_announce` never returns true** and leaks a socket for every answer it sends (its `closesocket` is commented out).
- **The Android `app.cpp` is stale.** xrviewer uses NativeActivity and its own `src/android/main.cpp`.

### OpenGL back end
- **A `VertexDescription` has a single stride**, so attributes held in separate arrays (one buffer each, the way WebGL and the
  extension's messages hold them) can't be described. They have to be interleaved on the CPU. There are also only 4 streams.
- **No instanced drawing**: no per-stream divisor and no `DrawInstanced`. A G-code's beads (one cube per move, millions of moves)
  are drawn by engine.cpp with its own vertex array object and `glDrawElementsInstanced`, outside the engine.
- **The context's buffer bindings are cached and never reset** (`state.buffers`, not cleared by `BeginScene`), so any GL call
  outside the engine that binds a buffer must put the binding back, or the engine skips a bind it needs. engine.cpp queries and
  restores `GL_ARRAY_BUFFER_BINDING` and `GL_VERTEX_ARRAY_BINDING` around its own. The cache also treats the element buffer as
  global, though in GL it belongs to the vertex array object, so it would go wrong if the engine ever used one of its own.
- **Integer vertex inputs** go through the float `glVertexAttribPointer` (there's no `glVertexAttribIPointer` path).
- **Only one `_ImmediateStream` can be open at a time** (its buffer is static).
- **The asset converter** (`opengl_conversion.cpp`, around lines 440–515) still writes the old attribute numbers, not the fixed
  `GLAttribute` slots.
- **The parameter block stores the uniform count and each array's length in one byte**: at most 255 uniforms, arrays at most 255 long.
- **Samplers are given units 0–7 in the order GL lists them, at link time.** `SetShaderConstants` on a sampler binds a texture to
  that unit, but integer samplers, sampler arrays and 3D samplers aren't handled.
- **`Texture::Init` gives every texture linear filtering**, which leaves a float texture (RGBA32F isn't filterable in GLES 3)
  incomplete, so it reads as zero until `SetTexFilter` makes it nearest. There's no way to say so at `Init`.
- **There's no front-face (winding) state**: a mirrored instance needs `glFrontFace` called directly.
- **`Texture::GetSurface(CubemapFace, mip)` is wrong**: it passes `f + 1` into `Surface`'s 3-bit face field, but `CubemapFace` values
  are GL enums (`GL_TEXTURE_CUBE_MAP_POSITIVE_X` and on), so the face is garbage. environment.cpp builds `Surface(name, mip, 1..6, w, h)`
  itself.
- **`Texture::Init` with mips leaves a new texture's minifying filter at GL's default** (`NEAREST_MIPMAP_LINEAR`): the
  `else if (!gen)` sets the mipmapped filter only on a texture that already existed. environment.cpp sets it after `Init`.
- **`Texture::Init` and `GenerateMips` bind the texture on whatever unit is active without telling the context's per-unit cache**
  (`state.tex_2d`/`tex_cube`, cleared only by `BeginScene`), so within a scene the cache can claim a binding that is no longer there.
- **Only one colour target**: `GraphicsContext` keeps one colour and one depth target (`targets[2]`), and `SetRenderTarget` with
  `RT_COLOUR1` would overwrite the colour one's cache; there's no `glDrawBuffers`. environment.cpp attaches its second target (the
  room's distances) and sets the draw buffers by hand, and takes them off again (`EndScene` detaches only colour 0 and depth).
- **No 2D array textures**: `Texture` makes only 2D and cube textures, and `sampler2DArray` uniforms get no unit, like external ones.
  The headset's depth scan is a GL 2D array texture of the runtime's; engine.cpp binds it on unit 9 (past the units the engine hands
  out) and sets each program's `u_roomScan` with `glUniform1i`.
- **No external images**: nothing wraps an `AHardwareBuffer`/`EGLImage` as a `Texture`, there's no `GL_TEXTURE_EXTERNAL_OES` target, and
  `samplerExternalOES` uniforms get no unit (count 0). environment.cpp makes the EGL image, binds it to unit 0's external target by hand
  and sets the sampler with `glUniform1i`, saving and restoring the active unit the context caches.

- **`GenerateMips` bound the texture without noting it** (fixed 2026-12-20): it binds on the active unit, but `SetShaderConstants` keeps
  a per-unit record of bound 2D and cube textures and skips a bind it thinks is already there. So after the room cube's mips were
  made, a sampler on that unit could read the room cube in place of the texture it was given. GenerateMips now updates the record.
  Each program numbers its samplers in its own uniform order, so which sampler was hit depended on the program.
- **No way to step outside the context's caches for a while.** A pass in raw GL (the scan's steadying in environment.cpp, the hand
  menu and hands in hands.cpp) has to read back and restore the program, the vertex array, the blend functions and enables, the framebuffer,
  the viewport, the active unit and its bindings, because the context believes its own record of them. A `BeginRaw()`/`EndRaw()` pair
  (or a way to mark the caches stale) would replace each pass's dozen `glGet` calls; `glGet` can also stall the pipeline.
- **No float colour targets** other than through `Texture::Init` (RG32F, made with `glTexStorage3D` for the steadied scan, has no
  `TEXF_` format), and no draw without a vertex buffer (a full-screen triangle from `gl_VertexID` needs its own empty vertex array).

### Standard includes (2026-12-21)
xrviewer's files include no `<c...>`, `<stdint.h>`, `<time.h>`, `<unistd.h>`, `<fcntl.h>`, `<arpa/inet.h>`, `<netinet/*>` or `<sys/socket.h>`.
Replaced with the engine's: `snprintf` → `iso::_format(buf, size, ...)` (truncates; returns the length written, not the length wanted);
`fopen`/`fgets`/`fprintf`/`sscanf`/`open`/`read`/`write` → `FileInput`/`FileOutput` + `from_string`; `std::isinf` → `iso::is_inf`;
`clock_gettime(CLOCK_MONOTONIC)` → `iso::_time::now()`; `tanf`/`sqrtf` → `iso::tan`/`iso::sqrt` (platforms/clang/_maths.h);
raw `sockaddr_in`/`sendto`/`recvfrom`/`connect` → `IP4::socket_addr` (`comms/ip.h`: `send`, `recv`, `connect`, `IP4::broadcast`/`localhost`).
Fixed in the engine's working copy: `comms/ip.h` didn't compile on Android (`IP_RECVIF` is BSD-only, `_SS_MAXSIZE` is missing, and it
doesn't include `<netinet/tcp.h>`, so `TCP_NODELAY` needed that header).
Still the C library, through the engine's headers (`platform.h` includes `<string.h>`, `<stdlib.h>`, `<time.h>`, `<unistd.h>`, `<math.h>`):
- **`memcpy`/`memset`/`memcmp`**: no engine wrapper for raw byte ranges (`raw_copy`/`clear` take typed objects).
- **`strcmp`/`strlen`/`strncmp`/`strstr`/`strchr`/`strcspn`**: the engine's `string_cmp`/`string_len`/`string_find` are templated; no `strcspn`.
- **`clock_gettime(CLOCK_BOOTTIME)`** (src/android/cameras.cpp, to tell which clock the camera stamps frames with): `_time` is the monotonic clock only.
- **`shutdown(socket, SHUT_RDWR)`** (link.cpp, to wake a `recv` blocked on another thread): `sockets.h` and `ip.h` have none.
- **`getrandom`** (`<sys/random.h>`) for the headset's id: the engine's `random.h` is a PRNG, not an OS source. And `__system_property_get`
  (`<sys/system_properties.h>`, the device model): no wrapper. `<android/log.h>` is used directly everywhere.
- **Text files**: `FileInput`/`FileOutput` are `FILE*` wrappers with no line reader, so anchors.cpp reads the whole file and splits it.
- Not run on the device: the anchors list and `link-id` now go through `_format`/`FileOutput`, and discovery through `IP4::socket_addr`.

### Maths
- **`float3x4`/`float3` are padded to 16 bytes** (`float3` is a 4-lane SIMD vector), so a `float3x4` is not 12 floats in memory: convert
  element by element (`matrices.h`), never `memcpy`/cast.
- **`quat<float>::operator mat<3,3>` gives the transpose of the usual rotation matrix** (the engine's quaternion turns the other way from
  OpenXR's and GL's): `poseMatrix` builds it from the conjugate. And **`quat::operator~` doesn't compile** (`quat(-v.xyz, v.w)` has no
  such constructor), so the conjugate is made by hand. `quaternion::between(a, b)` does match the least-turn `arc` it replaced
  (a half turn gives an x-axis turn, where the old code gave the identity).
- **`float3x4(float3x3 m)` and `float3x4(scale(s))` leave the translation uninitialised** (2026-12-21, seen on the Quest: whatever
  was on the stack, NaN or 1e12 in the app). Two-hand holds built each frame's turn as `float3x4(float3x3(quaternion::between(…)))`,
  and the view's translation became NaN the moment both hands held the floor. Write `float3x4(m, float3(zero))`. (`float3x4 *
  scale(s)` in a product is fine: that overload keeps the translation.)
- **`perspective_projection*`** look down +z with depth 0..1-style terms and have no infinite far; xrviewer's `projectionOf`
  (`matrices.h`) is OpenXR's/GL's (-z, depth -1..1, infinite far for the depth scan) and stays its own.
- **Scalar `atan2`, `cos`, `sin`, `log2`, `sqrt`, `floor` and `ceil`** (float and double alike) are ambiguous between `iso::` and libc/libc++ once both are visible (any file that
  includes `<cmath>` or the NDK's headers and has `using namespace iso`). Callers have to write `iso::cos`.
- **`unorm8` (and so `rgba8`) made from an integer** takes it as a value from 0 to 1 and wraps instead of saturating:
  `rgba8(1, 2, 3, 4)` is the bytes 255 254 253 252. You can't make one from bytes except with `memcpy`.

### Data
- **`JSONval` sorts an object's members by name after reading**: document order is lost, yet lookups are still linear.
- **`JSONval` reads a whole document into a tree of `string`s and `compact_array`s.** For a message whose bulk is binary that's
  fine, but there's no way to look at one member without building the tree.

### Tiled GPUs (`platforms/opengl/_graphics.cpp`)
- **Nothing says when a target's contents are finished with**: `Clear` and `ClearZ` have their `glDiscardFramebufferEXT` calls commented out,
  and there's no call to drop a depth buffer after its pass, so a tiled GPU writes every one out to memory. xrviewer calls
  `glInvalidateFramebuffer` itself (gpuDropDepth in src/android/gpu.h).

### Physics (`systems/collision`, `common/maths/simplex`)
Looked at on 2026-12-20 to see whether xrviewer's per-object physics could use it. It doesn't (xrviewer/src/physics.cpp is its own).
- **`canonical_support<capsule>`** is the cylinder's (a capsule's furthest point is an end's centre plus the radius along the direction,
  which no single matrix of a unit shape gives), and **`canonical_support<cone>`**'s base branch `normalise(concat(v.xy, -one))` is not a
  point of the base's rim (that would be `(r·normalise(v.xy), -1)`). So capsules collide as cylinders and cones wrongly. Not checked.
- **`EPA3` with a triangle to start from** (GJK stopping with the origin on a face) builds two back-to-back facets through it, as PhysX 3.3
  did; later PhysX grows it into a tetrahedron first. It worked in epatest's cases.
- **`DynamicsSystem::CollisionResponse`** gives each contact one impulse per frame, with no repeated passes and no running totals,
  so stacked or resting bodies can't settle.
- **The dynamics and collision systems need World, Object, SceneTree and the job system**, so they can't be used on their own.
  `CalcMassProperties` is standalone maths but lives in dynamics.cpp, and it needs a closed, indexed triangle mesh.
