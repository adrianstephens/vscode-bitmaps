#version 300 es
// A picture as its file holds it made RGB, in the arithmetic of binary_bitmaps' own readers (see its Planar): planes of Y, Cb and Cr
// (and A) as integers, each its own size (deeper than 8 bits, scaled to 16), made JPEG's (BT.601, full range, each pixel the chroma sample it falls in), libwebp's (VP8's
// limited range, chroma by its "fancy" upsampling) or libheif's. Written as bytes (u_bytes: 0..1), or as the integers they are (deeper
// samples, which the page scales). The pixel drawn at gl_FragCoord (i + 0.5, j + 0.5) is row j, column i, of what is read back.
precision highp float;
precision highp int;
precision highp usampler2D;

uniform usampler2D	u_y;
uniform usampler2D	u_cb;
uniform usampler2D	u_cr;
uniform usampler2D	u_a;
uniform bool		u_alpha;	// there is an A
uniform ivec2		u_size;		// the picture's
uniform ivec2		u_origin;	// where this pass's own (0, 0) is in it
uniform int			u_kind;		// 1 JPEG, 2 VP8, 3 HEIF
uniform bool		u_bytes;

// HEIF's: its matrix (0 GBR, 8 YCgCo, else Y Cb Cr), range and depth; how far chroma is shifted from luma; and the coefficients
// rCr, gCb, gCr, bCb, as single floats or (u_fixed) in 8.8 fixed point
uniform int			u_matrix;
uniform bool		u_fullRange;
uniform int			u_bitDepth;
uniform int			u_alphaDepth;
uniform ivec2		u_shift;
uniform vec4		u_floats;
uniform bool		u_fixed;
uniform ivec4		u_fixedK;
uniform vec2		u_scales;	// of limited range's luma and chroma
uniform bool		u_scaled;	// its samples (and its alpha's) are scaled to 16 bits from their depth
uniform bool		u_alphaScaled;

out vec4			fragColor;

int at(usampler2D s, ivec2 p) {
	return int(texelFetch(s, p, 0).r);
}
// a sample at its depth (`top` its most), from one `scaled` to 16 bits
int depthSample(usampler2D s, ivec2 p, int top, bool scaled) {
	return scaled ? int((texelFetch(s, p, 0).r * uint(top) + 32767u) / 65535u) : at(s, p);
}

ivec3 jpeg(ivec2 p) {
	ivec2 c = p * textureSize(u_cb, 0) / u_size;
	int y = at(u_y, p), cb = at(u_cb, c) - 128, cr = at(u_cr, c) - 128;
	return clamp(ivec3(y + ((91881 * cr + 32768) >> 16), y + ((-22554 * cb - 46802 * cr + 32768) >> 16), y + ((116130 * cb + 32768) >> 16)), 0, 255);
}

int clipRGB(int v) {
	return (v & ~16383) == 0 ? v >> 6 : v < 0 ? 0 : 255;
}
// a chroma sample of pixel p, from the nearest four: from the row below its centre (weighted 3) and the other (1), and the columns
// either side (likewise)
int fancy(usampler2D s, ivec2 p) {
	int k = (p.y + 1) >> 1, near = p.y == 0 ? 0 : (p.y & 1) == 1 ? k - 1 : k, far = p.y == 0 ? 0 : (p.y & 1) == 1 ? (p.y + 1 < u_size.y ? k : k - 1) : k - 1;
	int last = (u_size.x - 1) >> 1;
	if (p.x == 0 || (u_size.x & 1) == 0 && p.x == u_size.x - 1) {
		int x = p.x == 0 ? 0 : last;
		return (3 * at(s, ivec2(x, near)) + at(s, ivec2(x, far)) + 2) >> 2;
	}
	int c = (p.x + 1) >> 1;
	int nl = at(s, ivec2(c - 1, near)), n = at(s, ivec2(c, near)), fl = at(s, ivec2(c - 1, far)), f = at(s, ivec2(c, far));
	int avg = nl + n + fl + f + 8;
	return (p.x & 1) == 1 ? (((avg + 2 * (n + fl)) >> 3) + nl) >> 1 : (((avg + 2 * (nl + f)) >> 3) + n) >> 1;
}
ivec3 vp8(ivec2 p) {
	int u = fancy(u_cb, p), v = fancy(u_cr, p), luma = (at(u_y, p) * 19077) >> 8;
	return ivec3(clipRGB(luma + ((v * 26149) >> 8) - 14234), clipRGB(luma - ((u * 6419) >> 8) - ((v * 13320) >> 8) + 8708), clipRGB(luma + ((u * 33050) >> 8) - 17685));
}

int toInt(float v, int top) {
	return clamp(int(v + 0.5), 0, top);
}
ivec3 heif(ivec2 p) {
	int top = (1 << u_bitDepth) - 1, mid = 1 << (u_bitDepth - 1), offset = 16 << (u_bitDepth - 8);
	ivec2 c = p >> u_shift;
	int Y = depthSample(u_y, p, top, u_scaled), Cb = depthSample(u_cb, c, top, u_scaled), Cr = depthSample(u_cr, c, top, u_scaled);
	if (u_matrix == 0)
		return u_fullRange ? ivec3(Cr, Y, Cb) : ivec3(toInt(float(Cr - offset) * u_scales.y, top), toInt(float(Y - offset) * u_scales.x, top), toInt(float(Cb - offset) * u_scales.y, top));
	if (u_matrix == 8)
		return clamp(ivec3(Y - (Cb - mid) + (Cr - mid), Y + (Cb - mid), Y - (Cb - mid) - (Cr - mid)), 0, top);
	if (u_fixed) {
		int cb = Cb - 128, cr = Cr - 128;
		return clamp(ivec3(Y + ((u_fixedK.x * cr + 128) >> 8), Y + ((u_fixedK.y * cb + u_fixedK.z * cr + 128) >> 8), Y + ((u_fixedK.w * cb + 128) >> 8)), 0, 255);
	}
	float y = float(Y), cb = float(Cb - mid), cr = float(Cr - mid);
	if (!u_fullRange) {
		y	= float(Y - offset) * u_scales.x;
		cb	*= u_scales.y;
		cr	*= u_scales.y;
	}
	return ivec3(toInt(u_floats.x * cr + y, top), toInt(u_floats.z * cr + (u_floats.y * cb + y), top), toInt(u_floats.w * cb + y, top));
}

void main() {
	ivec2 p = u_origin + ivec2(gl_FragCoord.xy);
	ivec3 rgb = u_kind == 1 ? jpeg(p) : u_kind == 2 ? vp8(p) : heif(p);
	int a = u_alpha ? depthSample(u_a, p, (1 << u_alphaDepth) - 1, u_alphaScaled) : u_kind == 3 ? (1 << u_alphaDepth) - 1 : 255;
	fragColor = u_bytes ? vec4(rgb, a) / 255.0 : vec4(rgb, a);
}
