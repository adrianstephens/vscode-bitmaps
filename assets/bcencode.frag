#version 300 es
#extension GL_GOOGLE_include_directive : enable	// for shader-validator only: readShader removes it
// A picture made 4 x 4 blocks of a block-compressed format (BC1-BC7): each pixel drawn is a block, as a texel of an rgba32ui target (8
// bytes, BC1's and BC4's, in its xy). Endpoints are fitted along the principal axis of a block's pixels, then by least squares to the
// indices they gave, keeping what decodes nearest (as bc.glsl decodes it). BC6H writes the best of its modes (of two regions, for two
// partitions); BC7 the best of its modes 6, 5 (with alpha), and 1 and 3 (without) or 7 (with) of two partitions. The block drawn at gl_FragCoord (i + 0.5, j + 0.5) is row j,
// column i, of what is read back.
precision highp float;
precision highp int;
#include "bc.glsl"

uniform sampler2D	u_image;	// the level being made blocks: bytes or floats; grey in red (u_grey), or colour
uniform bool		u_grey;
uniform bool		u_linear;	// its colour is linear light (else sRGB, as bytes are)
uniform ivec2		u_origin;	// where this pass's own (0, 0) is, in blocks
uniform int			u_kind;		// 1-7: BC1-BC7
uniform bool		u_signed;	// BC4, BC5 SNORM; BC6H SF16
uniform bool		u_premul;	// (DXT2, DXT4) colour is to be multiplied by alpha
out uvec4			fragColor;

// The block's pixels: 0..255 (signed BC4 and BC5, -127..127); for BC6H, half floats' bits as numbers (negated for negatives)
vec4 P[16];

// the bits written, from the first
uvec4	bits;
int		at;
void put(uint v, int n) {
	int w = at >> 5, s = at & 31;
	bits[w] |= v << s;
	if (s + n > 32)
		bits[w + 1] |= v >> (32 - s);
	at += n;
}

float toSrgb(float c) {
	return c <= 0.0031308 ? c * 12.92 : 1.055 * pow(c, 1.0 / 2.4) - 0.055;
}
float toLinear(float c) {
	return c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4);
}
float halfBits(float v) {
	uint h = packHalf2x16(vec2(clamp(v, -65504.0, 65504.0), 0.0));
	float m = float(min(h & 0x7fffu, 0x7bffu));
	return (h & 0x8000u) == 0u ? m : u_signed ? -m : 0.0;
}

void load() {
	ivec2 size = textureSize(u_image, 0), corner = (u_origin + ivec2(gl_FragCoord.xy)) * 4;
	for (int i = 0; i < 16; i++) {
		vec4 c = texelFetch(u_image, min(corner + ivec2(i & 3, i >> 2), size - 1), 0);
		if (u_grey)
			c = vec4(c.rrr, 1.0);
		if (u_kind == 6) {
			vec3 v = u_linear ? c.rgb : vec3(toLinear(c.r), toLinear(c.g), toLinear(c.b));
			P[i] = vec4(halfBits(v.r), halfBits(v.g), halfBits(v.b), 0.0);
		} else {
			if (u_linear)
				c.rgb = vec3(toSrgb(clamp(c.r, 0.0, 1.0)), toSrgb(clamp(c.g, 0.0, 1.0)), toSrgb(clamp(c.b, 0.0, 1.0)));
			c = clamp(c, 0.0, 1.0);
			if (u_premul)
				c.rgb *= c.a;
			P[i] = u_signed ? c * 254.0 - 127.0 : c * 255.0;
		}
	}
}

bool inMask(uint mask, int i) {
	return ((mask >> i) & 1u) != 0u;
}

// The mean of the pixels of `mask` and the way they spread most (in the channels `use` has 1 for), and how far they are from that
// line through the mean (the sum of their squared distances)
float principal(uint mask, vec4 use, out vec4 mean, out vec4 axis) {
	float n = 0.0;
	vec4 lo = vec4(1e30), hi = vec4(-1e30);
	mean = vec4(0);
	for (int i = 0; i < 16; i++) {
		if (inMask(mask, i)) {
			mean += P[i];
			n += 1.0;
			lo = min(lo, P[i]);
			hi = max(hi, P[i]);
		}
	}
	mean /= max(n, 1.0);
	mat4 spread = mat4(0);
	for (int i = 0; i < 16; i++) {
		vec4 d = (P[i] - mean) * use;
		if (inMask(mask, i))
			spread += outerProduct(d, d);
	}
	// (by power iteration from the diagonal of their box)
	axis = (hi - lo) * use;
	for (int k = 0; k < 8; k++) {
		vec4 v = spread * axis;
		float m = max(max(abs(v.x), abs(v.y)), max(abs(v.z), abs(v.w)));
		axis = m > 0.0 ? v / m : axis;
	}
	float l = length(axis);
	axis = l > 0.0 ? axis / l : vec4(0);
	return spread[0][0] + spread[1][1] + spread[2][2] + spread[3][3] - dot(axis, spread * axis);
}

// the ends of the line through the pixels of `mask` along `axis`
void ends(uint mask, vec4 mean, vec4 axis, out vec4 e0, out vec4 e1) {
	float lo = 1e30, hi = -1e30;
	for (int i = 0; i < 16; i++) {
		float t = dot(P[i] - mean, axis);
		lo = inMask(mask, i) ? min(lo, t) : lo;
		hi = inMask(mask, i) ? max(hi, t) : hi;
	}
	e0 = mean + axis * lo;
	e1 = mean + axis * hi;
}

// The endpoints a and b that bring the pixels of `mask` nearest to a + (b - a) t for their t (0..1), if there is just one such pair
bool leastSquares(uint mask, float t[16], out vec4 a, out vec4 b) {
	float A = 0.0, B = 0.0, C = 0.0;
	vec4 X = vec4(0), Y = vec4(0);
	for (int i = 0; i < 16; i++) {
		if (inMask(mask, i)) {
			float s = 1.0 - t[i];
			A += s * s;
			B += s * t[i];
			C += t[i] * t[i];
			X += s * P[i];
			Y += t[i] * P[i];
		}
	}
	float det = A * C - B * B;
	a = (C * X - B * Y) / det;
	b = (A * Y - B * X) / det;
	return abs(det) > 1e-6;
}

//-----------------------------------------------------------------------------
// BC1 colour (and BC2's and BC3's), BC2 alpha, BC4 (and BC3's alpha, BC5)
//-----------------------------------------------------------------------------

ivec3 to565(vec3 c) {
	return ivec3(clamp(round(c * vec3(31, 63, 31) / 255.0), vec3(0), vec3(31, 63, 31)));
}
uint code565(ivec3 q) {
	return uint(q.r << 11 | q.g << 5 | q.b);
}

// The error of endpoints q0 and q1 (of three colours, the pixels not `opaque` transparent, or of four), and the pixels' indices
float colourFit(ivec3 q0, ivec3 q1, bool three, uint opaque, out uint indices) {
	vec3 palette[4];
	for (int k = 0; k < 4; k++)
		palette[k] = vec3(bc1Entry(q0, q1, k, three));
	float err = 0.0;
	indices = 0u;
	for (int i = 0; i < 16; i++) {
		float best = 1e30;
		int bk = 3;
		for (int k = 0; k < (three ? 3 : 4) && inMask(opaque, i); k++) {
			vec3 d = palette[k] - P[i].rgb;
			if (dot(d, d) < best) {
				best = dot(d, d);
				bk = k;
			}
		}
		err += inMask(opaque, i) ? best : 0.0;
		indices |= uint(bk) << (2 * i);
	}
	return err;
}

// BC1's colour: of three and transparent black where some pixels are transparent; else (and always for BC2 and BC3: `four`) of four
uvec2 encodeColour(bool four) {
	uint opaque = 0xffffu;
	for (int i = 0; i < 16; i++)
		opaque &= four || P[i].a >= 128.0 ? 0xffffu : ~(1u << i);
	bool three = opaque != 0xffffu;
	if (opaque == 0u)
		return uvec2(0u, 0xffffffffu);

	vec4 mean, axis, a, b;
	principal(opaque, vec4(1, 1, 1, 0), mean, axis);
	ends(opaque, mean, axis, a, b);
	ivec3 q0 = to565(a.rgb), q1 = to565(b.rgb);
	uint indices;
	float err = colourFit(q0, q1, three, opaque, indices);
	for (int pass = 0; pass < 2; pass++) {
		float t[16];
		for (int i = 0; i < 16; i++) {
			int k = int(indices >> (2 * i)) & 3;
			t[i] = k < 2 ? float(k) : three ? 0.5 : float(k - 1) / 3.0;
		}
		if (!leastSquares(opaque, t, a, b))
			break;
		ivec3 r0 = to565(a.rgb), r1 = to565(b.rgb);
		uint ri;
		float e = colourFit(r0, r1, three, opaque, ri);
		if (e >= err)
			break;
		err = e;
		q0 = r0;
		q1 = r1;
		indices = ri;
	}

	// four colours are written with the first endpoint's code above the second's, three not: swapped, indices 0 and 1 change places
	// (and 2 and 3, of four)
	uint c0 = code565(q0), c1 = code565(q1);
	if (three ? c0 > c1 : c0 < c1) {
		uint c = c0;
		c0 = c1;
		c1 = c;
		indices ^= three ? ~(indices >> 1) & 0x55555555u : 0x55555555u;
	}
	// (equal codes are three colours to a decoder of BC1, all of them the first's but the last)
	return uvec2(c0 | c1 << 16, c0 == c1 && !four && !three ? indices & ~((indices >> 1) & 0x55555555u) : indices);
}

uvec2 alpha4() {
	bits = uvec4(0);
	at = 0;
	for (int i = 0; i < 16; i++)
		put(uint(round(P[i].a / 17.0)), 4);
	return bits.xy;
}

// The error of a0 and a1 as BC4's endpoints for channel c, and each pixel's index
float channelFit(int a0, int a1, int c, bool sgn, bool rounded, out int k[16]) {
	float palette[8];
	for (int j = 0; j < 8; j++)
		palette[j] = float(bc4Entry(a0, a1, j, sgn, rounded));
	float err = 0.0;
	for (int i = 0; i < 16; i++) {
		float best = 1e30;
		for (int j = 0; j < 8; j++) {
			float d = palette[j] - P[i][c];
			if (d * d < best) {
				best = d * d;
				k[i] = j;
			}
		}
		err += best;
	}
	return err;
}

// Channel c as BC4 (64 bits): the better of its two kinds, of eight values from the least to the most, or of six from the least to the
// most that are not 0 or 255 (-127 or 127), which it also has; the first refined by least squares
uvec2 encodeChannel(int c, bool sgn, bool rounded) {
	float bottom = sgn ? -127.0 : 0.0, top = sgn ? 127.0 : 255.0;
	float lo = top, hi = bottom, lo6 = top, hi6 = bottom;
	for (int i = 0; i < 16; i++) {
		float v = P[i][c];
		lo = min(lo, v);
		hi = max(hi, v);
		lo6 = v > bottom ? min(lo6, v) : lo6;
		hi6 = v < top ? max(hi6, v) : hi6;
	}
	int k[16], k6[16];
	int a0 = int(round(hi)), a1 = int(round(lo));
	float err = channelFit(a0, a1, c, sgn, rounded, k);
	for (int pass = 0; pass < 2; pass++) {
		float t[16];
		for (int i = 0; i < 16; i++)
			t[i] = k[i] < 2 ? float(k[i]) : float(k[i] - 1) / 7.0;
		vec4 a, b;
		if (!leastSquares(0xffffu, t, a, b))
			break;
		int r0 = int(clamp(round(max(a[c], b[c])), bottom, top)), r1 = int(clamp(round(min(a[c], b[c])), bottom, top));
		int rk[16];
		float e = channelFit(r0, r1, c, sgn, rounded, rk);
		if (e >= err)
			break;
		err = e;
		a0 = r0;
		a1 = r1;
		k = rk;
	}
	int b0 = int(round(lo6)), b1 = int(round(hi6));
	if (lo6 <= hi6 && channelFit(b0, b1, c, sgn, rounded, k6) < err) {
		a0 = b0;
		a1 = b1;
		k = k6;
	}
	bits = uvec4(0);
	at = 0;
	put(uint(a0) & 255u, 8);
	put(uint(a1) & 255u, 8);
	for (int i = 0; i < 16; i++)
		put(uint(k[i]), 3);
	return bits.xy;
}

//-----------------------------------------------------------------------------
// BC7
//-----------------------------------------------------------------------------

// A mode's bits for each channel of an endpoint, of colour and of alpha (0: it has none), and its p bits: 0 none, 1 one an endpoint,
// 2 one a subset
ivec3 bc7Bits(int mode) {
	return mode == 1 ? ivec3(6, 0, 2) : mode == 3 ? ivec3(7, 0, 1) : mode == 5 ? ivec3(7, 8, 0) : mode == 6 ? ivec3(7, 7, 1) : ivec3(5, 5, 1);
}
// what an endpoint (0..255) is written as in a mode with p bit p, and what that decodes to
ivec4 bc7Code(vec4 e, int mode, int p) {
	ivec3 b	= bc7Bits(mode);
	int pb	= b.z > 0 ? 1 : 0;
	vec4 top = vec4(vec3((1 << (b.x + pb)) - 1), (1 << (b.y + pb)) - 1), q = e * top / 255.0;
	return ivec4(clamp(round(pb > 0 ? (q - float(p)) / 2.0 : q), vec4(0), vec4(vec3((1 << b.x) - 1), max((1 << b.y) - 1, 0))));
}
ivec4 bc7Value(ivec4 q, int mode, int p) {
	ivec3 b	= bc7Bits(mode);
	int pb	= b.z > 0 ? 1 : 0;
	ivec4 v	= pb > 0 ? q << 1 | p : q;
	return ivec4(bc7Expand(v.r, b.x + pb), bc7Expand(v.g, b.x + pb), bc7Expand(v.b, b.x + pb), b.y > 0 ? bc7Expand(v.a, b.y + pb) : 255);
}

// endpoints' codes, with the p bits that bring each nearest (or the two together, where they share one)
void bc7Quantize(vec4 e0, vec4 e1, int mode, vec4 use, out ivec4 q0, out ivec4 q1, out ivec2 p) {
	vec2 err0, err1;
	for (int b = 0; b < 2; b++) {
		vec4 d0 = (vec4(bc7Value(bc7Code(e0, mode, b), mode, b)) - e0) * use, d1 = (vec4(bc7Value(bc7Code(e1, mode, b), mode, b)) - e1) * use;
		err0[b] = dot(d0, d0);
		err1[b] = dot(d1, d1);
	}
	int kind = bc7Bits(mode).z;
	p = kind == 0 ? ivec2(0) : kind == 2 ? ivec2(err0.y + err1.y < err0.x + err1.x ? 1 : 0) : ivec2(err0.y < err0.x ? 1 : 0, err1.y < err1.x ? 1 : 0);
	q0 = bc7Code(e0, mode, p.x);
	q1 = bc7Code(e1, mode, p.y);
}

// The error of endpoints d0 and d1 (as they decode) for the pixels of `mask`, with indices of n bits, in the channels of `use`; and each
// of those pixels' index
float bc7Fit(ivec4 d0, ivec4 d1, uint mask, int n, vec4 use, inout int k[16]) {
	vec4 palette[16];
	for (int j = 0; j < (1 << n); j++) {
		int w = bcWeight(n, j);
		palette[j] = vec4(bcInterpolate(d0.r, d1.r, w), bcInterpolate(d0.g, d1.g, w), bcInterpolate(d0.b, d1.b, w), bcInterpolate(d0.a, d1.a, w));
	}
	float err = 0.0;
	for (int i = 0; i < 16; i++) {
		float best = 1e30;
		for (int j = 0; j < (1 << n) && inMask(mask, i); j++) {
			vec4 d = (palette[j] - P[i]) * use;
			if (dot(d, d) < best) {
				best = dot(d, d);
				k[i] = j;
			}
		}
		err += inMask(mask, i) ? best : 0.0;
	}
	return err;
}

// Endpoints in `mode` for the pixels of `mask` (codes and p bits), the indices of n bits that go with them, and their error
float bc7Subset(uint mask, int mode, int n, vec4 use, out ivec4 q0, out ivec4 q1, out ivec2 p, inout int k[16]) {
	vec4 mean, axis, e0, e1;
	principal(mask, use, mean, axis);
	ends(mask, mean, axis, e0, e1);
	float err = 1e30;
	for (int pass = 0; pass < 3; pass++) {
		ivec4 c0, c1;
		ivec2 cp;
		bc7Quantize(clamp(e0, 0.0, 255.0), clamp(e1, 0.0, 255.0), mode, use, c0, c1, cp);
		int ck[16] = k;
		float e = bc7Fit(bc7Value(c0, mode, cp.x), bc7Value(c1, mode, cp.y), mask, n, use, ck);
		if (e >= err)
			break;
		err = e;
		q0 = c0;
		q1 = c1;
		p = cp;
		k = ck;
		float t[16];
		for (int i = 0; i < 16; i++)
			t[i] = float(bcWeight(n, k[i])) / 64.0;
		if (!leastSquares(mask, t, e0, e1))
			break;
	}
	return err;
}

// (an anchor's index has its top bit clear: where it is set, the subset's endpoints change places and its indices are turned round)
void anchor(uint mask, int i, int n, inout ivec4 q0, inout ivec4 q1, inout ivec2 p, inout int k[16]) {
	int top = (1 << n) - 1;
	if (k[i] > top >> 1) {
		ivec4 q = q0;
		q0 = q1;
		q1 = q;
		p = p.yx;
		for (int j = 0; j < 16; j++)
			k[j] = inMask(mask, j) ? top - k[j] : k[j];
	}
}

const int ZEROS[16] = int[16](0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);

// mode 6: one subset of colour and alpha, 7 bits and a p bit, indices of 4
float bc7Mode6(out uvec4 block) {
	int k[16] = ZEROS;
	ivec4 q0, q1;
	ivec2 p;
	float err = bc7Subset(0xffffu, 6, 4, vec4(1), q0, q1, p, k);
	anchor(0xffffu, 0, 4, q0, q1, p, k);
	bits = uvec4(0);
	at = 0;
	put(1u << 6, 7);
	for (int c = 0; c < 4; c++) {
		put(uint(q0[c]), 7);
		put(uint(q1[c]), 7);
	}
	put(uint(p.x), 1);
	put(uint(p.y), 1);
	for (int i = 0; i < 16; i++)
		put(uint(k[i]), i == 0 ? 3 : 4);
	block = bits;
	return err;
}

// mode 5: one subset, colour of 7 bits and alpha of 8, each with indices of 2 of its own
float bc7Mode5(out uvec4 block) {
	int k[16] = ZEROS, ka[16] = ZEROS;
	ivec4 q0, q1, a0, a1;
	ivec2 p, pa;
	float err = bc7Subset(0xffffu, 5, 2, vec4(1, 1, 1, 0), q0, q1, p, k) + bc7Subset(0xffffu, 5, 2, vec4(0, 0, 0, 1), a0, a1, pa, ka);
	anchor(0xffffu, 0, 2, q0, q1, p, k);
	anchor(0xffffu, 0, 2, a0, a1, pa, ka);
	bits = uvec4(0);
	at = 0;
	put(1u << 5, 6);
	put(0u, 2);
	for (int c = 0; c < 3; c++) {
		put(uint(q0[c]), 7);
		put(uint(q1[c]), 7);
	}
	put(uint(a0.a), 8);
	put(uint(a1.a), 8);
	for (int i = 0; i < 16; i++)
		put(uint(k[i]), i == 0 ? 1 : 2);
	for (int i = 0; i < 16; i++)
		put(uint(ka[i]), i == 0 ? 1 : 2);
	block = bits;
	return err;
}

// Modes 1 and 3 (no alpha: 6 bits and a p bit a subset, indices of 3; 7 bits and a p bit an endpoint, indices of 2) and 7 (colour and
// alpha, 5 bits and a p bit an endpoint, indices of 2): two subsets, of partition `shape`
float bc7Two(int mode, int shape, out uvec4 block) {
	ivec3 b	= bc7Bits(mode);
	int n	= mode == 1 ? 3 : 2, a = BC_ANCHOR2[shape];
	vec4 use = b.y > 0 ? vec4(1) : vec4(1, 1, 1, 0);
	uint m1	= BC_PARTITION2[shape], m0 = ~m1 & 0xffffu;
	int k[16] = ZEROS;
	ivec4 q0, q1, q2, q3;
	ivec2 p0, p1;
	float err = bc7Subset(m0, mode, n, use, q0, q1, p0, k) + bc7Subset(m1, mode, n, use, q2, q3, p1, k);
	anchor(m0, 0, n, q0, q1, p0, k);
	anchor(m1, a, n, q2, q3, p1, k);
	bits = uvec4(0);
	at = 0;
	put(1u << mode, mode + 1);
	put(uint(shape), 6);
	for (int c = 0; c < (b.y > 0 ? 4 : 3); c++) {
		int cb = c < 3 ? b.x : b.y;
		put(uint(q0[c]), cb);
		put(uint(q1[c]), cb);
		put(uint(q2[c]), cb);
		put(uint(q3[c]), cb);
	}
	put(uint(p0.x), 1);
	if (b.z == 1)
		put(uint(p0.y), 1);
	put(uint(p1.x), 1);
	if (b.z == 1)
		put(uint(p1.y), 1);
	for (int i = 0; i < 16; i++)
		put(uint(k[i]), i == 0 || i == a ? n - 1 : n);
	block = bits;
	return err;
}

// The best of modes 6, 5 (with alpha), and two subsets (1 and 3 without alpha, 7 with) of the two partitions whose subsets lie nearest
// to lines
uvec4 encodeBC7() {
	bool opaque = true;
	for (int i = 0; i < 16; i++)
		opaque = opaque && P[i].a > 254.5;
	vec4 use = opaque ? vec4(1, 1, 1, 0) : vec4(1), mean, axis;
	ivec2 shapes = ivec2(0);
	vec2 least = vec2(1e30);
	for (int s = 0; s < 64; s++) {
		uint m = BC_PARTITION2[s];
		float r = principal(~m & 0xffffu, use, mean, axis) + principal(m, use, mean, axis);
		if (r < least.x) {
			least = vec2(r, least.x);
			shapes = ivec2(s, shapes.x);
		} else if (r < least.y) {
			least.y = r;
			shapes.y = s;
		}
	}

	uvec4 block, other;
	float err = bc7Mode6(block), e;
	if (!opaque && (e = bc7Mode5(other)) < err) {
		err = e;
		block = other;
	}
	for (int j = 0; j < 2; j++) {
		for (int m = 0; m < (opaque ? 2 : 1); m++) {
			if ((e = bc7Two(opaque ? (m == 0 ? 1 : 3) : 7, shapes[j], other)) < err) {
				err = e;
				block = other;
			}
		}
	}
	return block;
}

//-----------------------------------------------------------------------------
// BC6H
//-----------------------------------------------------------------------------

// An endpoint's channel (in half floats' bits, as numbers) as n bits (two's complement when signed): the nearest, as it decodes, of
// three codes round where it should be
int bc6Quantize(float h, int n) {
	int top		= u_signed ? (1 << (n - 1)) - 1 : (1 << n) - 1;
	float m		= abs(h), unq = u_signed ? m * 32.0 / 31.0 : m * 64.0 / 31.0;
	int q		= n >= (u_signed ? 16 : 15) ? int(round(unq)) : int(round(unq * float(top + 1) / (u_signed ? 32768.0 : 65536.0) - 0.5));
	int best	= 0;
	float least	= 1e30;
	for (int d = -1; d <= 1; d++) {
		int c = clamp(q + d, 0, top);
		float e = abs(float(bc6Finish(bc6Unquantize(c, n, u_signed), u_signed)) - m);
		if (e < least) {
			least = e;
			best = c;
		}
	}
	return u_signed && h < 0.0 ? -best : best;
}

// The error of a region's endpoints (codes of n bits) for the pixels of `mask`, with indices of `ib` bits (the anchor's kept to those
// with their top bit clear, as it has one bit fewer); and each of those pixels' index
float bc6Fit(ivec3 q0, ivec3 q1, int n, uint mask, int anchor, int ib, inout int k[16]) {
	ivec3 u0 = ivec3(bc6Unquantize(q0.r, n, u_signed), bc6Unquantize(q0.g, n, u_signed), bc6Unquantize(q0.b, n, u_signed));
	ivec3 u1 = ivec3(bc6Unquantize(q1.r, n, u_signed), bc6Unquantize(q1.g, n, u_signed), bc6Unquantize(q1.b, n, u_signed));
	vec3 palette[16];
	for (int j = 0; j < (1 << ib); j++) {
		int w = bcWeight(ib, j);
		palette[j] = vec3(bc6Finish(bcInterpolate(u0.r, u1.r, w), u_signed), bc6Finish(bcInterpolate(u0.g, u1.g, w), u_signed), bc6Finish(bcInterpolate(u0.b, u1.b, w), u_signed));
	}
	float err = 0.0;
	for (int i = 0; i < 16; i++) {
		float best = 1e30;
		for (int j = 0; j < (1 << (i == anchor ? ib - 1 : ib)) && inMask(mask, i); j++) {
			vec3 d = palette[j] - P[i].rgb;
			if (dot(d, d) < best) {
				best = dot(d, d);
				k[i] = j;
			}
		}
		err += inMask(mask, i) ? best : 0.0;
	}
	return err;
}

// the ends of the line through a region's pixels, the first the nearer its anchor
void bc6Ends(uint mask, int anchor, out vec4 e0, out vec4 e1) {
	vec4 mean, axis;
	principal(mask, vec4(1, 1, 1, 0), mean, axis);
	ends(mask, mean, axis, e0, e1);
	if (distance(P[anchor], e1) < distance(P[anchor], e0)) {
		vec4 e = e0;
		e0 = e1;
		e1 = e;
	}
}

// Mode m (by the order the format lists them: 0-9 two regions, of partition `shape`; 10-13 one) fitted from the ends of its regions'
// lines (`start`): its error, and the block. Where the mode keeps the endpoints after the first as differences from it, each difference
// is cut to the bits the mode has for it.
float bc6Mode(int mode, int shape, vec4 start[4], out uvec4 block) {
	ivec4 n		= BC6H_BITS[mode];
	int regions	= mode < 10 ? 2 : 1, ib = regions == 2 ? 3 : 4, anchor = regions == 2 ? BC_ANCHOR2[shape] : 16;
	bool deltas	= mode != 9 && mode != 10;
	uint m1		= regions == 2 ? BC_PARTITION2[shape] : 0u, m0 = ~m1 & 0xffffu;
	ivec3 hi	= (ivec3(1) << (n.yzw - 1)) - 1, lo = -hi - 1;

	vec4 e[4]	= start;
	ivec3 q[4], best[4];
	int k[16]	= ZEROS, kept[16] = ZEROS;
	float err	= 1e30;
	for (int pass = 0; pass < 3; pass++) {
		for (int j = 0; j < regions * 2; j++) {
			q[j] = ivec3(bc6Quantize(e[j].r, n.x), bc6Quantize(e[j].g, n.x), bc6Quantize(e[j].b, n.x));
			if (deltas && j > 0)
				q[j] = q[0] + clamp(q[j] - q[0], lo, hi);
		}
		float f = bc6Fit(q[0], q[1], n.x, m0, 0, ib, k) + (regions == 2 ? bc6Fit(q[2], q[3], n.x, m1, anchor, ib, k) : 0.0);
		if (f >= err)
			break;
		err = f;
		best = q;
		kept = k;
		float t[16];
		for (int i = 0; i < 16; i++)
			t[i] = float(bcWeight(ib, k[i])) / 64.0;
		if (!leastSquares(m0, t, e[0], e[1]) || regions == 2 && !leastSquares(m1, t, e[2], e[3]))
			break;
	}

	// the header, by the mode's runs of bits: the base endpoint as it is, the others as it keeps them
	bits = uvec4(0);
	at = 0;
	put(uint(BC6H_CODE[mode]), mode < 2 ? 2 : 5);
	for (int r = BC6H_RUN_START[mode]; r < BC6H_RUN_START[mode + 1]; r++) {
		int run = BC6H_RUNS[r], field = run & 15, count = (run >> 8) & 31, j = field & 3, c = field >> 2;
		int v = field == 12 ? shape : j > 0 && deltas ? best[j][c] - best[0][c] : best[j][c];
		v = (v >> ((run >> 4) & 15)) & ((1 << count) - 1);
		if ((run >> 13) != 0) {
			int f = 0;
			for (int b = 0; b < count; b++)
				f |= ((v >> b) & 1) << (count - 1 - b);
			v = f;
		}
		put(uint(v), count);
	}
	for (int i = 0; i < 16; i++)
		put(uint(kept[i]), i == 0 || i == anchor ? ib - 1 : ib);
	block = bits;
	return err;
}

// The best of the modes of one region, and of two for the two partitions whose regions lie nearest to lines
uvec4 encodeBC6H() {
	vec4 mean, axis, start[4];
	bc6Ends(0xffffu, 0, start[0], start[1]);
	uvec4 block, other;
	float err = 1e30, e;
	for (int mode = 10; mode < 14; mode++) {
		if ((e = bc6Mode(mode, 0, start, other)) < err) {
			err = e;
			block = other;
		}
	}

	ivec2 shapes = ivec2(0);
	vec2 least = vec2(1e30);
	for (int s = 0; s < 32; s++) {
		uint m = BC_PARTITION2[s];
		float r = principal(~m & 0xffffu, vec4(1, 1, 1, 0), mean, axis) + principal(m, vec4(1, 1, 1, 0), mean, axis);
		if (r < least.x) {
			least = vec2(r, least.x);
			shapes = ivec2(s, shapes.x);
		} else if (r < least.y) {
			least.y = r;
			shapes.y = s;
		}
	}
	for (int j = 0; j < 2; j++) {
		uint m = BC_PARTITION2[shapes[j]];
		bc6Ends(~m & 0xffffu, 0, start[0], start[1]);
		bc6Ends(m, BC_ANCHOR2[shapes[j]], start[2], start[3]);
		for (int mode = 0; mode < 10; mode++) {
			if ((e = bc6Mode(mode, shapes[j], start, other)) < err) {
				err = e;
				block = other;
			}
		}
	}
	return block;
}

void main() {
	load();
	fragColor = u_kind == 1 ? uvec4(encodeColour(false), 0u, 0u)
		: u_kind == 2 ? uvec4(alpha4(), encodeColour(true))
		: u_kind == 3 ? uvec4(encodeChannel(3, false, false), encodeColour(true))
		: u_kind == 4 ? uvec4(encodeChannel(0, u_signed, true), 0u, 0u)
		: u_kind == 5 ? uvec4(encodeChannel(0, u_signed, true), encodeChannel(1, u_signed, true))
		: u_kind == 6 ? encodeBC6H()
		: encodeBC7();
}
