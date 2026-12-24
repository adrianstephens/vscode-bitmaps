// The hand menu and the hands drawn in VR (see hands.h): the menu laid out each frame from the hands, drawn as quads by a program of its
// own, and the hands' meshes skinned to their joints by another, in GL alone, putting back
// what the engine keeps track of. Sizes are in metres; the strip runs down from its top, facing the head.
#include "hands.h"
#include "engine.h"
#include "matrices.h"
#include "host.h"
#include "base/strings.h"


namespace iso {

namespace {

// as cascade.css has them for a dark theme: the widget's background and border, its text, the accent (focusBorder)
const float3	BACKGROUND	= {0x25 / 255.f, 0x25 / 255.f, 0x26 / 255.f};
const float3	BORDER		= {0x45 / 255.f, 0x45 / 255.f, 0x45 / 255.f};
const float3	FOREGROUND	= {0xcc / 255.f, 0xcc / 255.f, 0xcc / 255.f};
const float3	ACCENT		= {0x00 / 255.f, 0x78 / 255.f, 0xd4 / 255.f};

const float		SIZE		= 0.028f;		// a button (32 pixels in the page)
const float		PIXEL		= SIZE / 32;
const float		GAP			= 4 * PIXEL;
const float		CORNER		= 0.15f;		// --cascade-corner
const float		FACE		= 20.f / 32;	// the icon in its button
const float		MAGNIFY		= 1.6f;			// the most a button grows under the finger
const float		REACH		= 2 * (SIZE + GAP);	// how far either side of the finger buttons grow
const float		NEAR		= 0.06f;		// how far in front of the strip the finger magnifies it
const float		PRESSED		= 0.004f;		// and how near (or behind) it presses the button under it
const float		ARMED		= 0.012f;		// it has to be this far out again before it presses another
const float		FINGER		= 0.009f;		// the forefinger's radius, and its length back from the tip, which the strip is hidden behind
const float		FINGER_LENGTH = 0.07f;
const float		FACING_ON	= 0.6f, FACING_OFF = 0.4f;	// how squarely the palm is turned to the head, to come up and to go
const double	IN_TIME		= 0.11, IN_STAGGER = 0.012, OUT_TIME = 0.08;	// the buttons coming in one after another, and going
const int		MOST		= 8;			// buttons

//--- the atlases ---

struct Atlas {
	GLuint	texture;
	int		width, height;
};
Atlas		icons, text;
int			icon_cell;
float		icon_margin, icon_spread;
int			text_cellW;
float		text_cell[4], text_pitch, text_spread;
char		text_chars[128];
float		text_advances[128];

void upload(Atlas &a, const uint8 *data, int width, int height) {
	if (!a.texture)
		glGenTextures(1, &a.texture);
	GLint active, bound;
	glGetIntegerv(GL_ACTIVE_TEXTURE, &active);
	glActiveTexture(GL_TEXTURE0 + 11);
	glGetIntegerv(GL_TEXTURE_BINDING_2D, &bound);
	glBindTexture(GL_TEXTURE_2D, a.texture);
	glPixelStorei(GL_UNPACK_ALIGNMENT, 1);
	glTexImage2D(GL_TEXTURE_2D, 0, GL_R8, width, height, 0, GL_RED, GL_UNSIGNED_BYTE, data);
	glPixelStorei(GL_UNPACK_ALIGNMENT, 4);
	glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
	glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
	glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
	glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
	glBindTexture(GL_TEXTURE_2D, bound);
	glActiveTexture(active);
	a.width		= width;
	a.height	= height;
}

//--- the program ---

// a quad: its middle, and half of each side as a vector
const char *VERT = R"(#version 300 es
uniform mat4	u_toClip;
uniform vec3	u_centre, u_right, u_up;
out vec2		v_at;		// -1 to 1 across the quad
out vec3		v_world;
void main() {
	int		i	= gl_VertexID;
	vec2	c	= vec2(i == 1 || i == 2 || i == 4 ? 1.0 : -1.0, i == 2 || i == 4 || i == 5 ? 1.0 : -1.0);
	v_at		= c;
	v_world		= u_centre + u_right * c.x + u_up * c.y;
	gl_Position	= u_toClip * vec4(v_world, 1.0);
})";

// kind 0: a rounded rectangle (its fill, a border a pixel wide, and outside it a glow of the accent and a shadow); kind 1: a cell of
// an atlas (an icon or a character, from its distances). What is behind the forefinger (a capsule back from its tip) is left out, as
// the finger is in front. Premultiplied.
const char *FRAG = R"(#version 300 es
precision highp float;
uniform int			u_kind;
uniform vec2		u_half;			// the rectangle's half size, metres
uniform vec2		u_extent;		// the quad's (bigger, for the glow and the shadow)
uniform float		u_corner, u_pixel;
uniform vec4		u_fill, u_border, u_glow;	// (rgb, and how much of each)
uniform sampler2D	u_atlas;
uniform vec4		u_cell;			// the atlas's cell: x0, y0 at the top left, x1, y1 (0 to 1)
uniform float		u_opacity;
uniform vec3		u_eye, u_tip, u_knuckle;
uniform float		u_finger;		// its radius (0: no finger)
in vec2				v_at;
in vec3				v_world;
out vec4			o;

// the distance between the sight line from the eye to here and the finger's middle, where the finger is in front
float fingerGap() {
	vec3	d1 = v_world - u_eye, d2 = u_knuckle - u_tip, r = u_eye - u_tip;
	float	a = dot(d1, d1), e = dot(d2, d2), f = dot(d2, r), c = dot(d1, r), b = dot(d1, d2);
	float	den = a * e - b * b;
	float	s = den > 1e-12 ? clamp((b * f - c * e) / den, 0.0, 1.0) : 0.0;
	float	t = clamp((b * s + f) / e, 0.0, 1.0);
	s = clamp((b * t - c) / a, 0.0, 1.0);
	return s < 0.999 ? length(u_eye + d1 * s - (u_tip + d2 * t)) : 1e3;
}

void main() {
	vec4 colour;
	if (u_kind == 0) {
		vec2	p	= v_at * u_extent, q = abs(p) - u_half + u_corner;
		float	d	= length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - u_corner;		// (negative inside)
		float	aa	= fwidth(d);
		float	inside	= 1.0 - smoothstep(-aa, aa, d);
		float	edge	= 1.0 - smoothstep(-aa, aa, d + u_pixel);
		vec3	rgb		= mix(u_border.rgb, u_fill.rgb, edge);
		colour	= vec4(rgb * inside, inside);
		// outside: the accent's glow (6 pixels), and the shadow (5 pixels, a pixel down)
		float	out1	= max(d, 0.0);
		float	glow	= u_glow.a * 0.7 * exp(-out1 / (3.0 * u_pixel)) * (1.0 - inside);
		float	shadow	= 0.4 * exp(-out1 / (2.5 * u_pixel)) * (1.0 - inside) * (1.0 - glow);
		colour	+= vec4(u_glow.rgb * glow, glow) + vec4(0.0, 0.0, 0.0, shadow);
	} else {
		vec2	uv	= mix(u_cell.xy, u_cell.zw, v_at * vec2(0.5, -0.5) + 0.5);
		float	v	= texture(u_atlas, uv).r;
		float	aa	= max(fwidth(v) * 0.75, 1e-3);
		float	a	= smoothstep(0.5 - aa, 0.5 + aa, v);
		colour	= vec4(u_fill.rgb * a, a);
	}
	if (u_finger > 0.0)
		colour *= smoothstep(u_finger - 0.0015, u_finger + 0.0015, fingerGap());
	o = colour * u_opacity;
})";

GLuint		program, vao;
bool		tried, ready;
GLint		u_toClip, u_centre, u_right, u_up, u_kind, u_half, u_extent, u_corner, u_pixel, u_fill, u_border, u_glow, u_atlas, u_cell, u_opacity, u_eye, u_tip, u_knuckle, u_finger;

bool make() {
	tried = true;
	GLuint vs = compile_shader(VERT, GL_VERTEX_SHADER), fs = compile_shader(FRAG, GL_FRAGMENT_SHADER);
	program = glCreateProgram();
	glAttachShader(program, vs);
	glAttachShader(program, fs);
	glLinkProgram(program);
	glDeleteShader(vs);
	glDeleteShader(fs);
	GLint ok = 0;
	glGetProgramiv(program, GL_LINK_STATUS, &ok);
	if (!ok) {
		LOGI("the hand menu's shader did not link");
		return false;
	}
#define FIND(name) name = glGetUniformLocation(program, #name);
	FIND(u_toClip) FIND(u_centre) FIND(u_right) FIND(u_up) FIND(u_kind) FIND(u_half) FIND(u_extent) FIND(u_corner) FIND(u_pixel) FIND(u_fill) FIND(u_border)
	FIND(u_glow) FIND(u_atlas) FIND(u_cell) FIND(u_opacity) FIND(u_eye) FIND(u_tip) FIND(u_knuckle) FIND(u_finger)
#undef FIND
	glGenVertexArrays(1, &vao);
	return true;
}

//--- the state ---

bool		up;					// it is up (or going)
double		opened, closed;		// when it came up, and when it went (0 while up)
float3		origin, right, upward, toward;	// the strip's top middle, and its axes (toward the head)
MenuItem	shown[MOST];
int			count;
float		centres[MOST], scales[MOST];	// each button's middle down the strip, and how much it is magnified
float		magnified;			// how far the magnification has come in (0 to 1)
int			under = -1;			// the button under the finger
bool		armed;
int			flashed = -1;		// the button last pressed, marked a moment
double		flashed_at, now;
bool		tipped;
float3		tip, knuckle;

const char *strings[3];			// (what menuDraw writes, set as it goes)

float bumpArea(float t) {
	const float PI = 3.14159265f;
	return t <= -1 ? 0 : t >= 1 ? 1 : (t + 1) / 2 + iso::sin(PI * t) / (2 * PI);
}

// how far in a button is (0 to 1) as the strip comes in or goes
float coming(int i) {
	if (!up && closed)
		return max(0.f, 1 - float((now - closed) / OUT_TIME));
	float t = float((now - opened - i * IN_STAGGER) / IN_TIME);
	t = t < 0 ? 0 : t > 1 ? 1 : t;
	return 1 - (1 - t) * (1 - t);		// (ease out)
}

float textWidth(const char *s, float em, int length = -1) {
	float w = 0;
	for (const char *end = length < 0 ? s + strlen(s) : s + length; s < end; s++)
		if (const char *c = strchr(text_chars, *s))
			w += text_advances[c - text_chars] * em;
		else
			w += 0.3f * em;
	return w;
}

}

void menuIcons(const uint8 *data, int width, int height, int cell, float margin, float spread) {
	upload(icons, data, width, height);
	icon_cell	= cell;
	icon_margin	= margin;
	icon_spread	= spread;
}

void menuText(const uint8 *data, int width, int height, int cellW, const float cell_em[4], float pitch, float spread, const char *chars, const float *advances) {
	upload(text, data, width, height);
	text_cellW	= cellW;
	memcpy(text_cell, cell_em, sizeof text_cell);
	text_pitch	= pitch;
	text_spread	= spread;
	iso::_format(text_chars, sizeof text_chars, "%s", chars);
	for (int i = 0, n = int(strlen(text_chars)); i < n; i++)
		text_advances[i] = advances ? advances[i] : pitch;
}

int menuFrame(const MenuItem *items, int n, const float3x4 &head, const MenuHands &hands, double time) {
	now = time;
	// up while the left palm is turned to the head (its grip's x points away from the palm)
	float facing = -1;
	if (hands.left) {
		float3 to_head = head.w - hands.grip.w;
		facing = dot(normalise(hands.grip.x), to_head / max(len(to_head), 1e-6f));
	}
	bool was = up;
	up = up ? facing > FACING_OFF : facing > FACING_ON;
	if (up && !was) {
		opened	= time;
		closed	= 0;
		armed	= false;
	} else if (!up && was) {
		closed	= time;
		under	= -1;
	}
	if (!up && (!closed || time - closed > OUT_TIME))
		return -1;

	count = min(n, MOST);
	memcpy(shown, items, sizeof(MenuItem) * count);
	// the finger along the strip, laid out unmagnified (the top at 0, down positive), and how far in front of it
	float length	= count * (SIZE + GAP) - GAP;
	if (up) {
		// flat on the palm, a little off it, running along the hand toward the fingers (the grip's -z), centred on the palm; followed
		// a little behind the hand, as hand tracking trembles
		float3	n	= normalise(hands.grip.x);
		float3	d	= -hands.grip.z;
		d			= normalise(d - n * dot(d, n));
		float3	at	= hands.grip.w + n * 0.015f + d * (length / 2);
		float	k	= up && !was ? 1 : 0.5f;
		toward		= normalise(toward + (n - toward) * k);
		upward		= upward + (d - upward) * k;
		upward		= normalise(upward - toward * dot(upward, toward));
		right		= cross(upward, toward);
		origin		= origin + (at - origin) * k;
	}

	float along = 0, out = 1;
	bool  near	= false;
	tipped		= hands.tip;
	if (hands.tip) {
		tip		= hands.poke.w;
		knuckle	= tip + normalise(hands.poke.z) * FINGER_LENGTH;
		float3 p = tip - origin;
		along	= -dot(p, upward);
		out		= dot(p, toward);
		near	= up && abs(dot(p, right)) < SIZE * MAGNIFY / 2 && along > -SIZE / 2 && along < length + SIZE / 2 && out > -0.02f && out < NEAR;
	}
	magnified = clamp(magnified + (near ? 1 : -1) * 0.25f, 0.f, 1.f);

	// the dock's bump about the finger: v(x) = x + area(x) - area(finger), so the button under the finger stays under it
	float extra = (MAGNIFY - 1) * REACH * magnified;
	auto  v = [&](float x) { return x + extra * (bumpArea((x - along) / REACH) - 0.5f); };
	under = -1;
	for (int i = 0; i < count; i++) {
		float a = i * (SIZE + GAP), b = a + SIZE, va = v(a), vb = v(b);
		centres[i]	= (va + vb) / 2;
		scales[i]	= (vb - va) / SIZE;
		if (near && along >= va - GAP / 2 && along <= vb + GAP / 2)
			under = i;
	}

	// pressed by pushing in: once, until the finger is out again
	int pressed = -1;
	if (out > ARMED || !near)
		armed = true;
	if (up && armed && near && under >= 0 && out < PRESSED && coming(count - 1) >= 1) {
		pressed		= under;
		armed		= false;
		flashed		= under;
		flashed_at	= time;
	}
	return pressed;
}

namespace {

// A panel's axes in the reference space, and what it is drawn with: a quad, a rounded rectangle with room round it for the glow and the
// shadow, and text centred on a point (`em` metres to the em, its cap height centred)
struct Axes { float3 right, up; };

void quad(const Axes &a, float3 centre, float half_w, float half_h) {
	float3 r = a.right * half_w, u = a.up * half_h;
	glUniform3f(u_centre, centre.x, centre.y, centre.z);
	glUniform3f(u_right, r.x, r.y, r.z);
	glUniform3f(u_up, u.x, u.y, u.z);
	glDrawArrays(GL_TRIANGLES, 0, 6);
}

void box(const Axes &a, float3 centre, float half_w, float half_h, float corner, float3 fill, float3 border, float glow, float opacity) {
	float pad = 12 * PIXEL;
	glUniform1i(u_kind, 0);
	glUniform2f(u_half, half_w, half_h);
	glUniform1f(u_corner, corner);
	glUniform4f(u_fill, fill.x, fill.y, fill.z, 1);
	glUniform4f(u_border, border.x, border.y, border.z, 1);
	glUniform4f(u_glow, ACCENT.x, ACCENT.y, ACCENT.z, glow);
	glUniform1f(u_opacity, opacity);
	glUniform2f(u_extent, half_w + pad, half_h + pad);
	quad(a, centre, half_w + pad, half_h + pad);
}

void write(const Axes &a, const char *s, float3 centre, float em, float opacity, int length = -1) {
	if (!text.texture)
		return;
	glUniform1i(u_kind, 1);
	glUniform1i(u_atlas, 12);
	glUniform4f(u_fill, FOREGROUND.x, FOREGROUND.y, FOREGROUND.z, 1);
	glUniform1f(u_opacity, opacity);
	const char *end = length < 0 ? s + strlen(s) : s + length;
	float	x	= -textWidth(s, em, length) / 2;
	float	cap	= 0.7f * em;		// (cap height, near enough, for centring)
	for (; s < end; s++) {
		const char *c = strchr(text_chars, *s);
		if (!c || !*s) {
			x += 0.3f * em;
			continue;
		}
		int		k		= int(c - text_chars);
		float	adv		= text_advances[k] * em;
		// the cell, in ems: from cellX0 (the character centred in the pitch) and cellY0 (the baseline at 0)
		float	w		= text_cell[2] * em, h = text_cell[3] * em;
		float	cx		= x + adv / 2 - text_pitch * em / 2 + text_cell[0] * em + w / 2;
		float	cy		= -cap / 2 + text_cell[1] * em + h / 2;
		float	u0		= float(k * text_cellW) / text.width, u1 = float((k + 1) * text_cellW) / text.width;
		// (cell rows from the bottom of the em box: the atlas's first row is the cell's lowest y)
		glUniform4f(u_cell, u0, 1, u1, 0);
		quad(a, centre + a.right * cx + a.up * cy, w / 2, h / 2);
		x += adv;
	}
}

// drawing over what is in the eye's frame buffer, blended, over everything: what the engine keeps track of put back after
struct Drawing {
	GLint		active, prog, array, bound11, bound12, src_rgb, dst_rgb, src_a, dst_a;
	GLboolean	blend, depth, cull;
	Drawing(const float4x4 &to_clip, float3 eye, bool finger) {
		glGetIntegerv(GL_ACTIVE_TEXTURE, &active);
		glGetIntegerv(GL_CURRENT_PROGRAM, &prog);
		glGetIntegerv(GL_VERTEX_ARRAY_BINDING, &array);
		glGetIntegerv(GL_BLEND_SRC_RGB, &src_rgb);
		glGetIntegerv(GL_BLEND_DST_RGB, &dst_rgb);
		glGetIntegerv(GL_BLEND_SRC_ALPHA, &src_a);
		glGetIntegerv(GL_BLEND_DST_ALPHA, &dst_a);
		glActiveTexture(GL_TEXTURE0 + 11);
		glGetIntegerv(GL_TEXTURE_BINDING_2D, &bound11);
		glBindTexture(GL_TEXTURE_2D, icons.texture);
		glActiveTexture(GL_TEXTURE0 + 12);
		glGetIntegerv(GL_TEXTURE_BINDING_2D, &bound12);
		glBindTexture(GL_TEXTURE_2D, text.texture);
		blend = glIsEnabled(GL_BLEND), depth = glIsEnabled(GL_DEPTH_TEST), cull = glIsEnabled(GL_CULL_FACE);
		glEnable(GL_BLEND);
		glBlendFuncSeparate(GL_ONE, GL_ONE_MINUS_SRC_ALPHA, GL_ONE, GL_ONE_MINUS_SRC_ALPHA);
		glDisable(GL_DEPTH_TEST);
		glDisable(GL_CULL_FACE);
		glUseProgram(program);
		glBindVertexArray(vao);
		glUniformMatrix4fv(u_toClip, 1, GL_FALSE, (const float*)&to_clip);
		glUniform3f(u_eye, eye.x, eye.y, eye.z);
		glUniform3f(u_tip, tip.x, tip.y, tip.z);
		glUniform3f(u_knuckle, knuckle.x, knuckle.y, knuckle.z);
		glUniform1f(u_finger, finger && tipped ? FINGER : 0);
		glUniform1f(u_pixel, PIXEL);
	}
	~Drawing() {
		glBindVertexArray(array);
		glUseProgram(prog);
		glBlendFuncSeparate(src_rgb, dst_rgb, src_a, dst_a);
		if (!blend)	glDisable(GL_BLEND);
		if (depth)	glEnable(GL_DEPTH_TEST);
		if (cull)	glEnable(GL_CULL_FACE);
		glBindTexture(GL_TEXTURE_2D, bound12);
		glActiveTexture(GL_TEXTURE0 + 11);
		glBindTexture(GL_TEXTURE_2D, bound11);
		glActiveTexture(active);
	}
};

}

void menuDraw(const float4x4 &to_clip, float3 eye) {
	if (!up && (!closed || now - closed > OUT_TIME))
		return;
	if (!tried)
		ready = make();
	if (!ready)
		return;
	Drawing	drawing(to_clip, eye, true);
	Axes	axes = {right, upward};
	for (int i = 0; i < count; i++) {
		const MenuItem	&item	= shown[i];
		float			in		= coming(i);
		if (in <= 0)
			continue;
		float	s		= scales[i] * (0.4f + 0.6f * in), half = SIZE * s / 2;
		float3	centre	= origin - upward * centres[i];
		bool	marked	= item.active || (i == flashed && now - flashed_at < 0.15);
		float3	fill	= marked ? BACKGROUND * 0.6f + ACCENT * 0.4f : i == under ? BACKGROUND * 0.85f + FOREGROUND * 0.15f : BACKGROUND;
		box(axes, centre, half, half, CORNER * SIZE * s, fill, marked ? ACCENT : BORDER, marked ? 1 : 0, in);
		if (item.icon >= 0 && icons.texture) {
			float	cells	= float(icons.width) / icon_cell;
			float	whole	= (16 + 2 * icon_margin) / 16;		// (the cell is the view box and its margin)
			glUniform1i(u_kind, 1);
			glUniform1i(u_atlas, 11);
			glUniform4f(u_fill, FOREGROUND.x, FOREGROUND.y, FOREGROUND.z, 1);
			glUniform1f(u_opacity, in);
			glUniform4f(u_cell, item.icon / cells, 0, (item.icon + 1) / cells, 1);
			quad(axes, centre + toward * 0.0005f, half * FACE * whole, half * FACE * whole);
		} else if (item.text) {
			write(axes, item.text, centre + toward * 0.0005f, SIZE * s * 0.42f, in);
		}
	}

	// the caption beside the button under the finger
	if (up && under >= 0 && shown[under].caption && text.texture) {
		float	em		= SIZE * 0.36f;
		float	w		= textWidth(shown[under].caption, em) + em, h = em * 1.4f;
		float	half	= SIZE * scales[under] / 2;
		float3	centre	= origin - upward * centres[under] + right * (half + GAP * 2 + w / 2) + toward * 0.002f;
		box(axes, centre, w / 2, h / 2, h * 0.25f, BACKGROUND, BORDER, 0, 1);
		write(axes, shown[under].caption, centre + toward * 0.0005f, em, 1);
	}

}

//-----------------------------------------------------------------------------
// notices
//-----------------------------------------------------------------------------

namespace {
const float		NOTICE_AWAY	= 0.7f, NOTICE_ABOVE = 0.24f, NOTICE_EM = 0.012f, NOTICE_WIDTH = 36;	// (metres; the width in ems)
const int		NOTICE_LINES = 8;
char			notice[128];
float3x4		notice_head;
}

void noticeFrame(const char *text, const float3x4 &head) {
	iso::_format(notice, sizeof notice, "%s", text ? text : "");
	notice_head = head;
}

void noticeDraw(const float4x4 &to_clip, float3 eye) {
	if (!notice[0] || !text.texture)
		return;
	if (!tried)
		ready = make();
	if (!ready)
		return;
	// its lines: at each '|', and where a word would take one past the width
	const char	*starts[NOTICE_LINES];
	int			lengths[NOTICE_LINES], lines = 0;
	float		widest = 0, most = NOTICE_WIDTH * NOTICE_EM;
	for (const char *s = notice; *s && lines < NOTICE_LINES;) {
		while (*s == ' ')
			s++;
		const char *end = s, *fits = nullptr;
		while (*end && *end != '|') {
			const char *word = end;
			while (*word == ' ')
				word++;
			while (*word && *word != ' ' && *word != '|')
				word++;
			if (fits && textWidth(s, NOTICE_EM, int(word - s)) > most)
				break;
			fits = end = word;
		}
		int length = int(end - s);
		while (length && s[length - 1] == ' ')
			length--;
		starts[lines]	= s;
		lengths[lines]	= length;
		widest			= max(widest, textWidth(s, NOTICE_EM, length));
		lines++;
		s = *end == '|' ? end + 1 : end;
	}
	if (!lines)
		return;
	Drawing	drawing(to_clip, eye, false);
	Axes	axes	= {normalise(notice_head.x), normalise(notice_head.y)};
	float	pitch	= NOTICE_EM * 1.4f, w = widest + 2 * NOTICE_EM, h = lines * pitch + NOTICE_EM;
	float3	centre	= notice_head.w - normalise(notice_head.z) * NOTICE_AWAY + axes.up * NOTICE_ABOVE;		// (towards the top of the view, out of the way)
	box(axes, centre, w / 2, h / 2, NOTICE_EM * 0.5f, BACKGROUND, ACCENT, 0.6f, 0.92f);
	for (int i = 0; i < lines; i++)
		write(axes, starts[i], centre + axes.up * ((lines - 1) / 2.f - i) * pitch, NOTICE_EM, 1, lengths[i]);
}

//-----------------------------------------------------------------------------
// the hands' meshes
//-----------------------------------------------------------------------------

namespace {

const int	JOINTS = 26;

// skinned by up to four joints each (their matrices weighed; the weights need not add up to one)
const char *HAND_VERT = R"(#version 300 es
uniform mat4	u_toClip;
uniform mat4	u_joints[26];
in vec3			a_position, a_normal;
in vec4			a_joints, a_weights;
out vec3		v_world, v_normal;
void main() {
	vec4	w	= a_weights / max(dot(a_weights, vec4(1.0)), 1e-6);
	mat4	m	= u_joints[int(a_joints.x)] * w.x + u_joints[int(a_joints.y)] * w.y + u_joints[int(a_joints.z)] * w.z + u_joints[int(a_joints.w)] * w.w;
	vec4	p	= m * vec4(a_position, 1.0);
	v_world		= p.xyz;
	v_normal	= mat3(m) * a_normal;
	gl_Position	= u_toClip * p;
})";

// lit from above, with a pale rim where it turns away, more solid at the rim (premultiplied)
const char *HAND_FRAG = R"(#version 300 es
precision highp float;
uniform vec3	u_eye;
in vec3			v_world, v_normal;
out vec4		o;
void main() {
	vec3	n		= normalize(v_normal), v = normalize(u_eye - v_world);
	float	facing	= abs(dot(n, v));
	if (dot(n, v) < 0.0)
		n = -n;
	float	light	= 0.5 + 0.5 * max(dot(n, normalize(vec3(0.3, 1.0, 0.4))), 0.0);
	float	rim		= pow(1.0 - facing, 3.0);
	vec3	colour	= vec3(0.80, 0.74, 0.69) * light + vec3(0.55, 0.75, 1.0) * rim * 0.6;
	float	alpha	= 0.7 + 0.3 * rim;
	o = vec4(colour * alpha, alpha);
})";

struct HandMesh {
	GLuint		vao, vertices, triangles;
	int			indices, joints;
	float4x4	unbind[JOINTS];		// each joint's rest pose, inverted
};
HandMesh	hand_meshes[2];
GLuint		hand_program;
bool		hand_tried, hand_ready;
GLint		hu_toClip, hu_joints, hu_eye;

bool makeHands() {
	hand_tried = true;
	GLuint vs = compile_shader(HAND_VERT, GL_VERTEX_SHADER), fs = compile_shader(HAND_FRAG, GL_FRAGMENT_SHADER);
	hand_program = glCreateProgram();
	glAttachShader(hand_program, vs);
	glAttachShader(hand_program, fs);
	glBindAttribLocation(hand_program, 0, "a_position");
	glBindAttribLocation(hand_program, 1, "a_normal");
	glBindAttribLocation(hand_program, 2, "a_joints");
	glBindAttribLocation(hand_program, 3, "a_weights");
	glLinkProgram(hand_program);
	glDeleteShader(vs);
	glDeleteShader(fs);
	GLint ok = 0;
	glGetProgramiv(hand_program, GL_LINK_STATUS, &ok);
	if (!ok) {
		LOGI("the hands' shader did not link");
		return false;
	}
	hu_toClip	= glGetUniformLocation(hand_program, "u_toClip");
	hu_joints	= glGetUniformLocation(hand_program, "u_joints");
	hu_eye		= glGetUniformLocation(hand_program, "u_eye");
	return true;
}


}

void handsDraw(const float4x4 &to_clip, float3 eye, const float (*const joints[2])[16], const float scale[2]) {
	if (!(joints[0] && hand_meshes[0].vao) && !(joints[1] && hand_meshes[1].vao))
		return;
	if (!hand_tried)
		hand_ready = makeHands();
	if (!hand_ready)
		return;

	// what the engine keeps track of, to be put back
	GLint		prog, array, src_rgb, dst_rgb, src_a, dst_a, func;
	GLboolean	mask, colours[4];
	glGetIntegerv(GL_CURRENT_PROGRAM, &prog);
	glGetIntegerv(GL_VERTEX_ARRAY_BINDING, &array);
	glGetIntegerv(GL_BLEND_SRC_RGB, &src_rgb);
	glGetIntegerv(GL_BLEND_DST_RGB, &dst_rgb);
	glGetIntegerv(GL_BLEND_SRC_ALPHA, &src_a);
	glGetIntegerv(GL_BLEND_DST_ALPHA, &dst_a);
	glGetIntegerv(GL_DEPTH_FUNC, &func);
	glGetBooleanv(GL_DEPTH_WRITEMASK, &mask);
	glGetBooleanv(GL_COLOR_WRITEMASK, colours);
	GLboolean	blend = glIsEnabled(GL_BLEND), depth = glIsEnabled(GL_DEPTH_TEST), cull = glIsEnabled(GL_CULL_FACE);
	glDisable(GL_CULL_FACE);
	glEnable(GL_DEPTH_TEST);
	glDepthFunc(GL_LEQUAL);
	glUseProgram(hand_program);
	glUniformMatrix4fv(hu_toClip, 1, GL_FALSE, (const float*)&to_clip);
	glUniform3f(hu_eye, eye.x, eye.y, eye.z);

	for (int h = 0; h < 2; h++) {
		HandMesh &mesh = hand_meshes[h];
		if (!joints[h] || !mesh.vao)
			continue;
		// each joint where it is, sized as the hand, from where it rests in the mesh
		float4x4 skin[JOINTS];
		float	 s = scale[h];
		float4x4 sized(float4{s, 0, 0, 0}, float4{0, s, 0, 0}, float4{0, 0, s, 0}, float4{0, 0, 0, 1});
		for (int j = 0; j < mesh.joints; j++)
			skin[j] = matrix(joints[h][j]) * sized * mesh.unbind[j];
		glUniformMatrix4fv(hu_joints, mesh.joints, GL_FALSE, (const float*)skin);
		glBindVertexArray(mesh.vao);
		// its nearest surface only: depth first, then colour where it is that near (so it is translucent against what is behind it,
		// not against itself)
		glDisable(GL_BLEND);
		glDepthMask(GL_TRUE);
		glColorMask(GL_FALSE, GL_FALSE, GL_FALSE, GL_FALSE);
		glDrawElements(GL_TRIANGLES, mesh.indices, GL_UNSIGNED_SHORT, nullptr);
		glEnable(GL_BLEND);
		glBlendFuncSeparate(GL_ONE, GL_ONE_MINUS_SRC_ALPHA, GL_ONE, GL_ONE_MINUS_SRC_ALPHA);
		glDepthMask(GL_FALSE);
		glColorMask(GL_TRUE, GL_TRUE, GL_TRUE, GL_TRUE);
		glDepthFunc(GL_EQUAL);
		glDrawElements(GL_TRIANGLES, mesh.indices, GL_UNSIGNED_SHORT, nullptr);
		glDepthFunc(GL_LEQUAL);
	}

	glBindVertexArray(array);
	glUseProgram(prog);
	glBlendFuncSeparate(src_rgb, dst_rgb, src_a, dst_a);
	glDepthFunc(func);
	glDepthMask(mask);
	glColorMask(colours[0], colours[1], colours[2], colours[3]);
	if (blend) glEnable(GL_BLEND); else glDisable(GL_BLEND);
	if (!depth)	glDisable(GL_DEPTH_TEST);
	if (cull)	glEnable(GL_CULL_FACE);
}

}

void engineHandMesh(int hand, int joints, const float *bind, int vertices, const float *positions, const float *normals,
	const float *blend_joints, const float *blend_weights, int indices, const iso::uint16 *index) {
	using namespace iso;
	if (hand < 0 || hand > 1 || joints > JOINTS || vertices <= 0 || indices <= 0)
		return;
	HandMesh &mesh = hand_meshes[hand];
	mesh.joints		= joints;
	mesh.indices	= indices;
	for (int j = 0; j < joints; j++)
		mesh.unbind[j] = get_inverse(matrix(bind + j * 16));

	// interleaved: position, normal, joints, weights
	const int	STRIDE = 14;
	dynamic_array<float> data(vertices * STRIDE);
	for (int v = 0; v < vertices; v++) {
		float *d = &data[v * STRIDE];
		memcpy(d, positions + v * 3, sizeof(float) * 3);
		memcpy(d + 3, normals + v * 3, sizeof(float) * 3);
		memcpy(d + 6, blend_joints + v * 4, sizeof(float) * 4);
		memcpy(d + 10, blend_weights + v * 4, sizeof(float) * 4);
	}
	GLint array, buffer;
	glGetIntegerv(GL_VERTEX_ARRAY_BINDING, &array);
	glGetIntegerv(GL_ARRAY_BUFFER_BINDING, &buffer);
	if (!mesh.vao) {
		glGenVertexArrays(1, &mesh.vao);
		glGenBuffers(1, &mesh.vertices);
		glGenBuffers(1, &mesh.triangles);
	}
	glBindVertexArray(mesh.vao);
	glBindBuffer(GL_ARRAY_BUFFER, mesh.vertices);
	glBufferData(GL_ARRAY_BUFFER, data.size() * sizeof(float), data.begin(), GL_STATIC_DRAW);
	glBindBuffer(GL_ELEMENT_ARRAY_BUFFER, mesh.triangles);
	glBufferData(GL_ELEMENT_ARRAY_BUFFER, indices * sizeof(uint16), index, GL_STATIC_DRAW);
	const int sizes[4] = {3, 3, 4, 4}, offsets[4] = {0, 3, 6, 10};
	for (int a = 0; a < 4; a++) {
		glEnableVertexAttribArray(a);
		glVertexAttribPointer(a, sizes[a], GL_FLOAT, GL_FALSE, STRIDE * sizeof(float), (const void*)(offsets[a] * sizeof(float)));
	}
	glBindVertexArray(array);
	glBindBuffer(GL_ARRAY_BUFFER, buffer);
}
