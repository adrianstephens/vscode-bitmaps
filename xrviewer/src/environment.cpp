// The room around the model as cube maps in the directions from a centre near the model, filled in from the passthrough camera's
// frames as the headset looks around: its colours, and how far the room is in each direction. Each direction is followed out from the
// centre through the headset's depth scan of the room to where it meets it, and that point is looked up in the camera's frame, through
// its lens from where it was when the frame was taken. Without a scan the room is taken to be far away (directions alone). Both maps are
// premultiplied by how much of each direction has been seen (blended in, so newer frames take over); the colours' mips are their
// blurred versions for rough surfaces. The colours are light levels (half floats): each frame's pixels made linear and divided by how
// much light the camera took in for it, and a pixel near white (clipped: the light is at least that) counts for little where the room
// has been seen at a darker setting, so a lamp keeps the level it was seen at when the camera was turned down for it. assets/environment.glsl looks them up, for the rays a solid reflects and the rays a field's glass
// bends or a field reflects: from the distances it finds where a ray from anywhere near the centre meets the room.
#include "environment.h"
#include "host.h"

#ifndef GL_TEXTURE_EXTERNAL_OES
#define GL_TEXTURE_EXTERNAL_OES		0x8D65	// (GL ES's, for a camera's pictures: a GL without it has no camera here)
#endif

namespace iso {

namespace {

const int		SIZE	= 512;		// each face's texels
const float		RATE	= 0.35f;	// how much a new frame counts where it sees (the rest is what was there)
const float		REFERENCE = 0.01f;	// the exposure whose pixels are light levels as they are (10 ms at ISO 100)
const float		MOVED	= 1.5f;		// metres the model may go from the centre before the room is seen afresh about it (nearer, the
									// distances still find where its rays meet the room)
const int		SCAN_UNIT = 9;		// the texture unit of the scan (past those the engine gives samplers)

const char *VERT = R"(#version 300 es
in vec2 a_position;
out vec2 v_ndc;
void main() {
	v_ndc		= a_position;
	gl_Position	= vec4(a_position, 0.0, 1.0);
})";

// A face's texel's direction from the centre (GL's cube map layout: a face's s and t from -1 to 1 are sc and tc over the major axis),
// followed out through the scan to the room (by steps growing from 10 cm to 12 m, then halving between the last two), into the camera,
// through its lens to a point of its picture, faded out toward the picture's edges. A direction the scan does not show meeting the room
// is left as it was.
const char *FRAG = R"(#version 300 es
#extension GL_OES_EGL_image_external_essl3 : require
precision highp float;
uniform samplerExternalOES		u_camera;
uniform highp sampler2DArray	u_scan;			// the scan's depth buffer values (its first layer, the left eye's, is used)
uniform mat4				u_scanProj;		// the room into the scan's clip space
uniform vec2				u_scanNearFar;	// its projection's near and far (0: infinitely far)
uniform float				u_scanOn;
uniform vec3				u_centre;		// the centre in the room
uniform mat3				u_toCamera;		// the room's directions into the camera's (x right, y down, z ahead)
uniform vec3				u_cameraAt;		// where the camera was in the room
uniform vec4				u_lens;			// focal lengths and centre, in pixels
uniform vec2				u_size;			// the picture's pixels
uniform int					u_face;			// +x -x +y -y +z -z
uniform float				u_rate;
uniform float				u_level;		// a linear pixel's light level: REFERENCE over the frame's exposure
in vec2		v_ndc;
layout(location = 0) out vec4 o_colour;
layout(location = 1) out vec4 o_distance;

const float FAR = 20.0;

vec3 faceDirection(int face, vec2 p) {
	float sc = p.x, tc = p.y;
	if (face == 0) return vec3( 1.0, -tc, -sc);
	if (face == 1) return vec3(-1.0, -tc,  sc);
	if (face == 2) return vec3( sc,  1.0,  tc);
	if (face == 3) return vec3( sc, -1.0, -tc);
	if (face == 4) return vec3( sc, -tc,  1.0);
	return vec3(-sc, -tc, -1.0);
}

float scanMetres(float d) {
	float n = u_scanNearFar.x, f = u_scanNearFar.y;
	return f > 0.0 ? n * f / (f - d * (f - n)) : n / max(1.0 - d, 1e-6);
}

// how far a point is behind the room's surface as the scan sees it (negative in front of it; 0 where the scan does not show it)
float behind(vec3 x) {
	vec4	c	= u_scanProj * vec4(x, 1.0);
	vec2	uv	= c.xy / c.w * 0.5 + 0.5;
	if (c.w <= 0.0 || any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0))))
		return 0.0;
	float	d	= texture(u_scan, vec3(uv, 0.0)).r;
	return d <= 0.0 ? 0.0 : d < 1.0 ? c.w - scanMetres(d) : -1.0;
}

void main() {
	vec3	d	= normalize(faceDirection(u_face, v_ndc));
	vec3	v;
	float	far	= FAR;
	if (u_scanOn > 0.5) {
		float	t0 = 0.0, t = 0.1;
		bool	met = false;
		for (int i = 0; i < 24 && !met; i++) {
			// (only just behind it: well behind is hidden by something nearer the head, a hand or the thing the model is in, and the
			// ray goes on)
			float	past = behind(u_centre + d * t);
			met = past > 0.0 && past < 0.3 * t + 0.05;
			if (!met) {
				t0 = t;
				t *= 1.22;
			}
		}
		if (!met)
			discard;
		for (int i = 0; i < 5; i++) {
			float m = 0.5 * (t0 + t);
			float past = behind(u_centre + d * m);
			if (past > 0.0 && past < 0.3 * t + 0.05)
				t = m;
			else
				t0 = m;
		}
		far	= t;
		v	= u_toCamera * (u_centre + d * t - u_cameraAt);
	} else {
		v	= u_toCamera * d;
	}
	if (v.z <= 0.0)
		discard;
	vec2	uv		= (u_lens.xy * v.xy / v.z + u_lens.zw) / u_size;
	vec2	edge	= min(uv, 1.0 - uv);
	// (the camera's YUV made RGB can be a little below 0 in the dark, and pow() of that is NaN, which blending then keeps for good)
	vec3	pixel	= max(texture(u_camera, uv).rgb, 0.0);
	// (a clipped pixel says only that the light is at least that; a very dark one is mostly noise)
	float	most	= max(max(pixel.r, pixel.g), pixel.b);
	float	trust	= (1.0 - 0.95 * smoothstep(0.85, 0.98, most)) * mix(0.3, 1.0, smoothstep(0.0, 0.05, most));
	float	w		= smoothstep(0.0, 0.1, min(edge.x, edge.y)) * u_rate * trust;
	if (w <= 0.0)
		discard;
	o_colour	= vec4(pow(pixel, vec3(2.2)) * u_level, w);
	o_distance	= vec4(far, 0.0, 0.0, w);
})";


struct Corner { float2p position; };
}
template<> const VertexElements ve<Corner> = (const VertexElement[]) {
	{&Corner::position,	"position"_usage},
};
namespace {

bool			tried, ready;
OGLShader		program;
#define UNIFORMS(X)	X(u_scanProj) X(u_scanNearFar) X(u_scanOn) X(u_centre) X(u_toCamera) X(u_cameraAt) X(u_lens) X(u_size) X(u_face) X(u_rate) X(u_level)
#define DECLARE(name)	ShaderReg name = 0u;
#define FIND(name)		name = FindShaderParameter(program, #name);
UNIFORMS(DECLARE)
GLint			u_camera = -1, u_scan = -1;		// (samplers of types the engine gives no unit)
Texture			room_cube, distances;
float3			centre;
bool			seen;
int				added;			// frames added since the last count was taken
float			exposure;		// the newest frame's
VertexBuffer<Corner>	view_rect;

const ShaderInput inputs[] = {{"a_position", "position"_usage}};

bool make() {
	tried = true;
	const char *gl = (const char*)glGetString(GL_EXTENSIONS);
	if (!gl || !strstr(gl, "GL_OES_EGL_image_external_essl3")) {
		LOGI("the room's picture needs GL_OES_EGL_image_external_essl3");
		return false;
	}
	if (!program.Init(VERT, FRAG, inputs)) {
		LOGI("the room's picture shader did not compile");
		return false;
	}
	UNIFORMS(FIND)
	u_camera	= glGetUniformLocation(program, "u_camera");
	u_scan		= glGetUniformLocation(program, "u_scan");

	int mips = 1;
	while ((SIZE >> mips) > 0)
		mips++;
	room_cube.Init(TEXF_R16G16B16A16F, SIZE, SIZE, 6, mips);
	glBindTexture(GL_TEXTURE_CUBE_MAP, room_cube);
	glTexParameteri(GL_TEXTURE_CUBE_MAP, GL_TEXTURE_MIN_FILTER, GL_LINEAR_MIPMAP_LINEAR);
	glTexParameteri(GL_TEXTURE_CUBE_MAP, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
	// (half floats: rendered to, and blended, in GLES 3.2)
	distances.Init(TEXF_R16F, SIZE, SIZE, 6, 1);
	glBindTexture(GL_TEXTURE_CUBE_MAP, distances);
	glTexParameteri(GL_TEXTURE_CUBE_MAP, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
	glBindTexture(GL_TEXTURE_CUBE_MAP, 0);

	const Corner corners[6] = {{float2{-1, -1}}, {float2{1, -1}}, {float2{1, 1}}, {float2{-1, -1}}, {float2{1, 1}}, {float2{-1, 1}}};
	view_rect.Init(corners, 6);
	LOGI("the room's picture: a cube map of %d texels a side, %d mips", SIZE, mips);
	return true;
}

// the axis each face looks along
const float3 FACE_AXES[6] = {{1, 0, 0}, {-1, 0, 0}, {0, 1, 0}, {0, -1, 0}, {0, 0, 1}, {0, 0, -1}};

}

// a face of the distances as the frame buffer's second colour target (the engine has only one), or none
void distanceTarget(int face) {
	glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT1, face ? GL_TEXTURE_CUBE_MAP_POSITIVE_X + face - 1 : GL_TEXTURE_2D, face ? (GLuint)distances : 0, 0);
	const GLenum both[] = {GL_COLOR_ATTACHMENT0, GL_COLOR_ATTACHMENT1};
	glDrawBuffers(face ? 2 : 1, both);
}

void environmentAdd(GraphicsContext &ctx, const CameraView &frame, const RoomScan *scan, float3 near) {
	if (!tried)
		ready = make();
	if (!ready)
		return;

	// seen afresh about a new centre when the model has gone far from the old one
	if (seen && len(near - centre) > MOVED) {
		seen = false;
		LOGI("the room's picture begun again about the model where it is now");
	}
	graphics.BeginScene(ctx);
	if (!seen) {
		centre = near;
		for (int f = 0; f < 6; f++) {
			ctx.SetRenderTarget(Surface(room_cube, 0, f + 1, SIZE, SIZE));
			distanceTarget(f + 1);
			ctx.Clear(colour(zero), false);
		}
	}
	ctx.SetZBuffer(Surface());
	ctx.SetDepthTestEnable(false);
	ctx.SetDepthWriteEnable(false);
	ctx.SetBackFaceCull(BFC_NONE);
	ctx.SetBlendEnable(true);
	ctx.SetBlendSeparate(BLENDOP_ADD, BLEND_SRC_ALPHA, BLEND_INV_SRC_ALPHA, BLENDOP_ADD, BLEND_ONE, BLEND_INV_SRC_ALPHA);
	ctx.SetShader(program);

	// the picture on unit 0 as an external texture and the scan on its own unit (neither one of the targets the engine binds, so its
	// bindings are not disturbed), the active unit, which the engine keeps track of, put back
	GLint active = 0;
	glGetIntegerv(GL_ACTIVE_TEXTURE, &active);
	glActiveTexture(GL_TEXTURE0);
	glBindTexture(GL_TEXTURE_EXTERNAL_OES, frame.picture);
	glUniform1i(u_camera, 0);
	float	scan_on = scan ? 1 : 0;
	if (scan) {
		glActiveTexture(GL_TEXTURE0 + SCAN_UNIT);
		glBindTexture(GL_TEXTURE_2D_ARRAY, scan->texture);
		ctx.SetShaderConstants(u_scanProj, scan->proj[0]);
		ctx.SetShaderConstants(u_scanNearFar, scan->near_far);
	}
	glUniform1i(u_scan, SCAN_UNIT);
	glActiveTexture(active);

	exposure = frame.exposure;
	float	size[2] = {float(frame.width), float(frame.height)}, rate = RATE, at[3] = {centre.x, centre.y, centre.z};
	float	level = exposure > 0 ? REFERENCE / exposure : 1;
	ctx.SetShaderConstants(u_level, &level);
	ctx.SetShaderConstants(u_scanOn, &scan_on);
	ctx.SetShaderConstants(u_centre, at);
	ctx.SetShaderConstants(u_toCamera, frame.to_camera);
	ctx.SetShaderConstants(u_cameraAt, frame.camera_at);
	ctx.SetShaderConstants(u_lens, frame.lens);
	ctx.SetShaderConstants(u_size, size);
	ctx.SetShaderConstants(u_rate, &rate);
	ctx.SetVertices(view_rect);
	// only the faces the camera can see into: within about 100 degrees of where it looks (its half view, the corner of a face; the
	// centre is not where the camera is, so a little more)
	const float *m = frame.to_camera;
	float3	ahead = float3{m[2], m[5], m[8]};		// (the camera's z in the room: the matrix's third row)
	for (int f = 0; f < 6; f++) {
		if (dot(FACE_AXES[f], ahead) < -0.35f)
			continue;
		ctx.SetRenderTarget(Surface(room_cube, 0, f + 1, SIZE, SIZE));
		distanceTarget(f + 1);
		static bool checked;
		if (!checked) {
			checked = true;
			GLenum status = glCheckFramebufferStatus(GL_FRAMEBUFFER);
			if (status != GL_FRAMEBUFFER_COMPLETE)
				LOGI("the room's picture and distances cannot be drawn to together: 0x%x", status);
		}
		ctx.SetShaderConstants(u_face, &f);
		ctx.DrawVertices(PRIM_TRILIST, 0, 6);
	}
	distanceTarget(0);
	glActiveTexture(GL_TEXTURE0);
	glBindTexture(GL_TEXTURE_EXTERNAL_OES, 0);
	glActiveTexture(active);
	ctx.SetBlendEnable(false);
	ctx.GenerateMips(room_cube);
	graphics.EndScene(ctx);

	seen = true;
	added++;
}

//-----------------------------------------------------------------------------
// the scan steadied: each of its texels blended with what the last steadied scan has where that texel's point of the room was (the
// head moves between scans), so the edges of near things (a finger) stop flickering a texel either way from scan to scan. The blend is
// of depth buffer values, as the model's shaders interpolate them (the edge's place averaged); a texel the sensor has no reading for
// keeps what it had for a few scans. Drawn with GL alone: the engine knows nothing of 2D array textures, and everything it keeps track
// of is put back.
//-----------------------------------------------------------------------------

namespace {

const float	STEADY_RATE	= 0.4f;		// how much a new scan counts (the rest is the last steadied one)
const int	LAST_UNIT	= 10;		// the texture unit of the last steadied scan

const char *STEADY_VERT = R"(#version 300 es
void main() {
	gl_Position = vec4(vec2(gl_VertexID & 1, gl_VertexID >> 1) * 4.0 - 1.0, 0.0, 1.0);
})";

// r: a depth buffer value in the new scan's projection (0 for none); g: how sure (1 from a reading, less each scan held without one)
const char *STEADY_FRAG = R"(#version 300 es
precision highp float;
uniform highp sampler2DArray	u_scan, u_last;
uniform mat4	u_unproject;		// this layer of the new scan: its clip space into the room
uniform mat4	u_lastProj;			// the room into the last scan's clip space
uniform vec2	u_nearFar, u_lastNearFar;	// (far 0: infinitely far)
uniform int		u_layer;
uniform float	u_haveLast, u_rate;
out vec4 o;

float metres(float d, vec2 nf) {
	return nf.y > 0.0 ? nf.x * nf.y / (nf.y - d * (nf.y - nf.x)) : nf.x / max(1.0 - d, 1e-6);
}
float depthOf(float m, vec2 nf) {
	return nf.y > 0.0 ? nf.y * (m - nf.x) / (m * (nf.y - nf.x)) : 1.0 - nf.x / m;
}
bool known(float d) { return d > 0.0 && d < 1.0; }

// the last steadied scan at a point of its picture: its texels' readings interpolated (those without one left out)
vec2 last(vec2 uv) {
	ivec2	size	= textureSize(u_last, 0).xy;
	vec2	t		= uv * vec2(size) - 0.5, f = fract(t);
	ivec2	first	= ivec2(floor(t));
	vec2	sum		= vec2(0.0);
	float	total	= 0.0;
	for (int j = 0; j < 2; j++) {
		for (int i = 0; i < 2; i++) {
			vec2	v	= texelFetch(u_last, ivec3(clamp(first + ivec2(i, j), ivec2(0), size - 1), u_layer), 0).rg;
			float	w	= (i == 0 ? 1.0 - f.x : f.x) * (j == 0 ? 1.0 - f.y : f.y);
			if (known(v.r)) {
				sum		+= w * v;
				total	+= w;
			}
		}
	}
	return total > 0.01 ? sum / total : vec2(0.0);
}

void main() {
	ivec2	t		= ivec2(gl_FragCoord.xy);
	ivec2	size	= textureSize(u_scan, 0).xy;
	float	d		= texelFetch(u_scan, ivec3(t, u_layer), 0).r;
	if (u_haveLast < 0.5) {
		o = known(d) ? vec4(d, 1.0, 0.0, 0.0) : vec4(0.0);
		return;
	}
	if (!known(d)) {
		// (no reading: what the last had here, a little less sure; the head's move since is not known without the point)
		vec2 was = texelFetch(u_last, ivec3(t, u_layer), 0).rg;
		o = was.g > 0.3 ? vec4(was.r, was.g - 0.3, 0.0, 0.0) : vec4(0.0);
		return;
	}
	// the texel's point of the room, where the last scan saw it, and how far along its sight line that scan found the room
	vec4	p		= u_unproject * vec4((vec2(t) + 0.5) / vec2(size) * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
	vec4	c		= u_lastProj * vec4(p.xyz / p.w, 1.0);
	vec2	uv		= c.xy / c.w * 0.5 + 0.5;
	vec2	was		= c.w > 0.0 && all(greaterThanEqual(uv, vec2(0.0))) && all(lessThanEqual(uv, vec2(1.0))) ? last(uv) : vec2(0.0);
	if (!known(was.r)) {
		o = vec4(d, 1.0, 0.0, 0.0);
		return;
	}
	// (the last's surface that much nearer or further along this texel's sight line, about the same line for a small move)
	float	m		= metres(d, u_nearFar) + metres(was.r, u_lastNearFar) - c.w;
	float	then	= m > u_nearFar.x ? depthOf(m, u_nearFar) : 0.0;
	o = vec4(mix(then, d, u_rate), 1.0, 0.0, 0.0);
})";

bool		steady_tried, steady_ready;
GLuint		steady_program, steady_frame, steady_vao, steady[2];
GLint		su_scan, su_last, su_unproject, su_lastProj, su_nearFar, su_lastNearFar, su_layer, su_haveLast, su_rate;
int			steady_width, steady_height, newest = -1;	// newest: which of the two holds the last steadied scan
float		last_proj[2][16], last_near_far[2];

bool makeSteady() {
	steady_tried = true;
	const char *gl = (const char*)glGetString(GL_EXTENSIONS);
	if (!gl || !strstr(gl, "GL_EXT_color_buffer_float")) {
		LOGI("the scan is not steadied: it needs GL_EXT_color_buffer_float");
		return false;
	}
	GLuint vs = compile_shader(STEADY_VERT, GL_VERTEX_SHADER), fs = compile_shader(STEADY_FRAG, GL_FRAGMENT_SHADER);
	steady_program = glCreateProgram();
	glAttachShader(steady_program, vs);
	glAttachShader(steady_program, fs);
	glLinkProgram(steady_program);
	glDeleteShader(vs);
	glDeleteShader(fs);
	GLint ok = 0;
	glGetProgramiv(steady_program, GL_LINK_STATUS, &ok);
	if (!ok) {
		LOGI("the scan's steadying shader did not link");
		return false;
	}
	su_scan			= glGetUniformLocation(steady_program, "u_scan");
	su_last			= glGetUniformLocation(steady_program, "u_last");
	su_unproject	= glGetUniformLocation(steady_program, "u_unproject");
	su_lastProj		= glGetUniformLocation(steady_program, "u_lastProj");
	su_nearFar		= glGetUniformLocation(steady_program, "u_nearFar");
	su_lastNearFar	= glGetUniformLocation(steady_program, "u_lastNearFar");
	su_layer		= glGetUniformLocation(steady_program, "u_layer");
	su_haveLast		= glGetUniformLocation(steady_program, "u_haveLast");
	su_rate			= glGetUniformLocation(steady_program, "u_rate");
	glGenFramebuffers(1, &steady_frame);
	glGenVertexArrays(1, &steady_vao);
	return true;
}

// the two textures sized as the scan
void sizeSteady(int w, int h) {
	if (w == steady_width && h == steady_height)
		return;
	if (steady[0])
		glDeleteTextures(2, steady);
	glGenTextures(2, steady);
	for (GLuint t : steady) {
		glBindTexture(GL_TEXTURE_2D_ARRAY, t);
		glTexStorage3D(GL_TEXTURE_2D_ARRAY, 1, GL_RG32F, w, h, 2);
		glTexParameteri(GL_TEXTURE_2D_ARRAY, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
		glTexParameteri(GL_TEXTURE_2D_ARRAY, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
		glTexParameteri(GL_TEXTURE_2D_ARRAY, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
		glTexParameteri(GL_TEXTURE_2D_ARRAY, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
	}
	steady_width	= w;
	steady_height	= h;
	newest			= -1;
	LOGI("the scan steadied over scans: %dx%d", w, h);
}

}

GLuint scanSteadied(GLuint scan, int width, int height, const float proj[2][16], const float near_far[2]) {
	if (!steady_tried)
		steady_ready = makeSteady();
	if (!steady_ready)
		return scan;

	// what the engine keeps track of, to be put back
	GLint active, frame, program, vao, viewport[4], scan_bound, last_bound;
	glGetIntegerv(GL_ACTIVE_TEXTURE, &active);
	glGetIntegerv(GL_FRAMEBUFFER_BINDING, &frame);
	glGetIntegerv(GL_CURRENT_PROGRAM, &program);
	glGetIntegerv(GL_VERTEX_ARRAY_BINDING, &vao);
	glGetIntegerv(GL_VIEWPORT, viewport);
	glActiveTexture(GL_TEXTURE0 + LAST_UNIT);
	glGetIntegerv(GL_TEXTURE_BINDING_2D_ARRAY, &last_bound);
	glActiveTexture(GL_TEXTURE0 + SCAN_UNIT);
	glGetIntegerv(GL_TEXTURE_BINDING_2D_ARRAY, &scan_bound);
	GLboolean blend = glIsEnabled(GL_BLEND), depth = glIsEnabled(GL_DEPTH_TEST), scissor = glIsEnabled(GL_SCISSOR_TEST), cull = glIsEnabled(GL_CULL_FACE);
	glDisable(GL_BLEND);
	glDisable(GL_DEPTH_TEST);
	glDisable(GL_SCISSOR_TEST);
	glDisable(GL_CULL_FACE);

	sizeSteady(width, height);
	glBindTexture(GL_TEXTURE_2D_ARRAY, scan);
	int		next	= newest < 0 ? 0 : 1 - newest;
	float	have	= newest < 0 ? 0 : 1, rate = STEADY_RATE;
	glActiveTexture(GL_TEXTURE0 + LAST_UNIT);
	glBindTexture(GL_TEXTURE_2D_ARRAY, newest < 0 ? 0 : steady[newest]);
	glUseProgram(steady_program);
	glUniform1i(su_scan, SCAN_UNIT);
	glUniform1i(su_last, LAST_UNIT);
	glUniform2fv(su_nearFar, 1, near_far);
	glUniform2fv(su_lastNearFar, 1, last_near_far);
	glUniform1f(su_haveLast, have);
	glUniform1f(su_rate, rate);
	glBindFramebuffer(GL_FRAMEBUFFER, steady_frame);
	glBindVertexArray(steady_vao);
	glViewport(0, 0, steady_width, steady_height);
	for (int layer = 0; layer < 2; layer++) {
		float4x4 to_clip(float4{proj[layer][0], proj[layer][1], proj[layer][2], proj[layer][3]}, float4{proj[layer][4], proj[layer][5], proj[layer][6], proj[layer][7]},
			float4{proj[layer][8], proj[layer][9], proj[layer][10], proj[layer][11]}, float4{proj[layer][12], proj[layer][13], proj[layer][14], proj[layer][15]});
		float4x4 unproject = get_inverse(to_clip);
		glUniformMatrix4fv(su_unproject, 1, GL_FALSE, (const float*)&unproject);
		glUniformMatrix4fv(su_lastProj, 1, GL_FALSE, last_proj[layer]);
		glUniform1i(su_layer, layer);
		glFramebufferTextureLayer(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, steady[next], 0, layer);
		static bool checked;
		if (!checked) {
			checked = true;
			GLenum status = glCheckFramebufferStatus(GL_FRAMEBUFFER);
			if (status != GL_FRAMEBUFFER_COMPLETE)
				LOGI("the steadied scan cannot be drawn to: 0x%x", status);
		}
		glDrawArrays(GL_TRIANGLES, 0, 3);
	}
	memcpy(last_proj, proj, sizeof last_proj);
	memcpy(last_near_far, near_far, sizeof last_near_far);
	newest = next;

	glFramebufferTextureLayer(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, 0, 0, 0);
	glBindFramebuffer(GL_FRAMEBUFFER, frame);
	glBindVertexArray(vao);
	glUseProgram(program);
	glViewport(viewport[0], viewport[1], viewport[2], viewport[3]);
	glBindTexture(GL_TEXTURE_2D_ARRAY, last_bound);
	glActiveTexture(GL_TEXTURE0 + SCAN_UNIT);
	glBindTexture(GL_TEXTURE_2D_ARRAY, scan_bound);
	glActiveTexture(active);
	if (blend)		glEnable(GL_BLEND);
	if (depth)		glEnable(GL_DEPTH_TEST);
	if (scissor)	glEnable(GL_SCISSOR_TEST);
	if (cull)		glEnable(GL_CULL_FACE);
	return steady[newest];
}

const Texture *environmentCube() {
	return seen ? &room_cube : nullptr;
}
const Texture *environmentDistances() {
	return seen ? &distances : nullptr;
}
float3 environmentCentre() {
	return centre;
}
int environmentAdded() {
	return exchange(added, 0);
}
float environmentExposure() {
	return exposure > 0 ? exposure / REFERENCE : 1;
}

}
