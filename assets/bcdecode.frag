#version 300 es
#extension GL_GOOGLE_include_directive : enable	// for shader-validator only: readShader removes it
// The pixels of a texture of 4 x 4 blocks of a block-compressed format (BC1-BC7, as a DDS keeps them), each as bcdec decodes it: colour
// in 0..1 (signed BC4 and BC5, -1..1, made 0..1), BC6H's half floats as floats, BC4's grey in all three. u_blocks has a block a texel:
// 8 bytes (BC1, BC4) in its xy. The pixel drawn at gl_FragCoord (i + 0.5, j + 0.5) is row j, column i, of what is read back.
precision highp float;
precision highp int;
precision highp usampler2D;
#include "bc.glsl"

uniform usampler2D	u_blocks;
uniform ivec2		u_origin;	// where this pass's own (0, 0) is in the picture
uniform int			u_kind;		// 1-7: BC1-BC7
uniform bool		u_signed;	// BC4, BC5 SNORM; BC6H SF16
uniform bool		u_premul;	// (DXT2, DXT4) colour is multiplied by alpha: it is taken out
out vec4			fragColor;

// a block's bits, read from the first
uvec4	bits;
int		at;
uint take(int n) {
	int w = at >> 5, s = at & 31;
	uint v = bits[w] >> s;
	if (s + n > 32)
		v |= bits[w + 1] << (32 - s);
	at += n;
	return v & ((1u << n) - 1u);
}
// n bits of 64 (xy) from bit k
uint bits64(uvec2 b, int k, int n) {
	uint v = k >= 32 ? b.y >> (k - 32) : k + n > 32 ? (b.x >> k) | (b.y << (32 - k)) : b.x >> k;
	return v & ((1u << n) - 1u);
}

// BC1's colour (of four, always, for BC2 and BC3), in 0..255
vec4 colour(uvec2 b, int i, bool four) {
	uint c0 = b.x & 0xffffu, c1 = b.x >> 16;
	int k = int(b.y >> (2 * i)) & 3;
	bool three = c0 <= c1 && !four;
	return three && k == 3 ? vec4(0) : vec4(bc1Entry(ivec3(c0 >> 11, (c0 >> 5) & 63u, c0 & 31u), ivec3(c1 >> 11, (c1 >> 5) & 63u, c1 & 31u), k, three), 255);
}

// BC4's channel (BC3's alpha, either of BC5's): 0..255, or signed -127..127
int channel(uvec2 b, int i, bool sgn, bool rounded) {
	int a0 = sgn ? max(-127, int(b.x << 24) >> 24) : int(b.x & 255u);
	int a1 = sgn ? max(-127, int(b.x << 16) >> 24) : int((b.x >> 8) & 255u);
	return bc4Entry(a0, a1, int(bits64(b, 16 + 3 * i, 3)), sgn, rounded);
}
float unit(int v) {
	return u_signed ? float(v) / 254.0 + 0.5 : float(v) / 255.0;
}

// where pixel i's index starts, after `start`: n bits a pixel, but one fewer for the first and each subset's anchor after it
int indexAt(int start, int i, int n, int anchor1, int anchor2) {
	return start + i * n - (i > 0 ? 1 : 0) - (anchor1 < i ? 1 : 0) - (anchor2 < i ? 1 : 0);
}

const int BC7_COLOUR[8]	= int[8](4, 6, 5, 7, 5, 7, 7, 5);
const int BC7_ALPHA[8]	= int[8](0, 0, 0, 0, 6, 8, 7, 5);

// BC7, in 0..255
vec4 bc7(uvec4 b, int i) {
	bits = b;
	at = 0;
	int mode = 0;
	while (mode < 8 && take(1) == 0u)
		mode++;
	if (mode == 8)
		return vec4(0);

	int subsets		= mode == 0 || mode == 2 ? 3 : mode == 1 || mode == 3 || mode == 7 ? 2 : 1;
	int shape		= subsets > 1 ? int(take(mode == 0 ? 4 : 6)) : 0;
	int rotation	= mode == 4 || mode == 5 ? int(take(2)) : 0;
	int selection	= mode == 4 ? int(take(1)) : 0;
	int subset		= subsets == 2 ? int(BC_PARTITION2[shape] >> i) & 1 : subsets == 3 ? int(BC_PARTITION3[shape] >> (2 * i)) & 3 : 0;
	int anchor1		= subsets == 2 ? BC_ANCHOR2[shape] : subsets == 3 ? BC_ANCHOR3A[shape] : 16;
	int anchor2		= subsets == 3 ? BC_ANCHOR3B[shape] : 16;

	// the endpoints of the pixel's subset: of all the endpoints' red, then green, blue and alpha
	ivec4 e0 = ivec4(0), e1 = ivec4(0);
	int cb = BC7_COLOUR[mode], ab = BC7_ALPHA[mode];
	for (int c = 0; c < 4; c++) {
		int n = c < 3 ? cb : ab;
		for (int e = 0; e < subsets * 2 && n > 0; e++) {
			int v = int(take(n));
			if (e == subset * 2)
				e0[c] = v;
			else if (e == subset * 2 + 1)
				e1[c] = v;
		}
	}
	// p bits: one an endpoint, or (mode 1) one a subset
	bool pbits = mode == 0 || mode == 1 || mode == 3 || mode == 6 || mode == 7;
	for (int e = 0; pbits && e < (mode == 1 ? 2 : subsets * 2); e++) {
		int p = int(take(1));
		if (mode == 1 ? e == subset : e == subset * 2)
			e0 = e0 << 1 | p;
		if (mode == 1 ? e == subset : e == subset * 2 + 1)
			e1 = e1 << 1 | p;
	}
	int n = cb + (pbits ? 1 : 0), na = ab + (pbits ? 1 : 0);
	for (int c = 0; c < 3; c++) {
		e0[c] = bc7Expand(e0[c], n);
		e1[c] = bc7Expand(e1[c], n);
	}
	e0.a = ab > 0 ? bc7Expand(e0.a, na) : 255;
	e1.a = ab > 0 ? bc7Expand(e1.a, na) : 255;

	int ib = mode < 2 ? 3 : mode == 6 ? 4 : 2, ib2 = mode == 4 ? 3 : mode == 5 ? 2 : 0;
	int start = at;
	at = indexAt(start, i, ib, anchor1, anchor2);
	int wc = bcWeight(ib, int(take(ib - (i == 0 || i == anchor1 || i == anchor2 ? 1 : 0)))), wa = wc;
	// (modes 4 and 5: alpha by indices of its own, which come after; mode 4's selection bit swaps them)
	if (ib2 > 0) {
		at = start + 16 * ib - 1 + i * ib2 - (i > 0 ? 1 : 0);
		wa = bcWeight(ib2, int(take(ib2 - (i == 0 ? 1 : 0))));
		if (selection == 1) {
			int w = wa;
			wa = wc;
			wc = w;
		}
	}
	ivec4 c = ivec4(bcInterpolate(e0.r, e1.r, wc), bcInterpolate(e0.g, e1.g, wc), bcInterpolate(e0.b, e1.b, wc), bcInterpolate(e0.a, e1.a, wa));
	return vec4(rotation == 1 ? c.agbr : rotation == 2 ? c.rabg : rotation == 3 ? c.rgab : c);
}

// BC6H, as floats
vec3 bc6h(uvec4 b, int i, bool sgn) {
	bits = b;
	at = 0;
	int code = int(take(2));
	if (code > 1)
		code |= int(take(3)) << 2;
	int mode = -1;
	for (int m = 0; m < 14; m++)
		mode = BC6H_CODE[m] == code ? m : mode;
	if (mode < 0)
		return vec3(0);

	// the endpoints w x y z, by channel
	ivec4 e[3] = ivec4[3](ivec4(0), ivec4(0), ivec4(0));
	int shape = 0;
	for (int r = BC6H_RUN_START[mode]; r < BC6H_RUN_START[mode + 1]; r++) {
		int run = BC6H_RUNS[r], field = run & 15, count = (run >> 8) & 31;
		int v = int(take(count));
		if ((run >> 13) != 0) {
			int f = 0;
			for (int j = 0; j < count; j++)
				f |= ((v >> j) & 1) << (count - 1 - j);
			v = f;
		}
		v <<= (run >> 4) & 15;
		if (field == 12)
			shape = v;
		else
			e[field >> 2][field & 3] |= v;
	}

	ivec4 n = BC6H_BITS[mode];
	int regions = mode < 10 ? 2 : 1;
	bool deltas = mode != 9 && mode != 10;
	for (int c = 0; c < 3; c++) {
		if (sgn)
			e[c].x = bc6Extend(e[c].x, n.x);
		for (int j = 1; j < regions * 2; j++) {
			if (deltas || sgn)
				e[c][j] = bc6Extend(e[c][j], n[c + 1]);
			if (deltas)
				e[c][j] = sgn ? bc6Extend((e[c][j] + e[c].x) & ((1 << n.x) - 1), n.x) : (e[c][j] + e[c].x) & ((1 << n.x) - 1);
		}
		for (int j = 0; j < regions * 2; j++)
			e[c][j] = bc6Unquantize(e[c][j], n.x, sgn);
	}

	int region	= regions == 2 ? int(BC_PARTITION2[shape] >> i) & 1 : 0;
	int anchor1	= regions == 2 ? BC_ANCHOR2[shape] : 16, ib = regions == 2 ? 3 : 4;
	at = indexAt(at, i, ib, anchor1, 16);
	int w = bcWeight(ib, int(take(ib - (i == 0 || i == anchor1 ? 1 : 0))));
	vec3 c;
	for (int k = 0; k < 3; k++) {
		int h = bc6Finish(bcInterpolate(e[k][region * 2], e[k][region * 2 + 1], w), sgn);
		c[k] = unpackHalf2x16(h < 0 ? uint(-h) | 0x8000u : uint(h)).x;
	}
	return c;
}

void main() {
	ivec2 p	= u_origin + ivec2(gl_FragCoord.xy);
	uvec4 b	= texelFetch(u_blocks, p >> 2, 0);
	int i	= (p.y & 3) * 4 + (p.x & 3);
	vec4 c;
	if (u_kind == 1)
		c = colour(b.xy, i, false) / 255.0;
	else if (u_kind == 2)
		c = vec4(colour(b.zw, i, true).rgb, float(bits64(b.xy, 4 * i, 4) * 17u)) / 255.0;
	else if (u_kind == 3)
		c = vec4(colour(b.zw, i, true).rgb, float(channel(b.xy, i, false, false))) / 255.0;
	else if (u_kind == 4)
		c = vec4(vec3(unit(channel(b.xy, i, u_signed, true))), 1.0);
	else if (u_kind == 5)
		c = vec4(unit(channel(b.xy, i, u_signed, true)), unit(channel(b.zw, i, u_signed, true)), 0.0, 1.0);
	else if (u_kind == 6)
		c = vec4(bc6h(b, i, u_signed), 1.0);
	else
		c = bc7(b, i) / 255.0;
	if (u_premul && c.a > 0.0)
		c.rgb = min(c.rgb / c.a, 1.0);
	fragColor = c;
}
