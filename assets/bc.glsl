// What a block-compressed format's blocks decode to (as bcdec decodes them), for bcdecode.frag, and for bcencode.frag to choose
// what to write by. Included after the precision statements.

// The formats' tables, as their specification fixes them (and bcdec has them)

// BC7 (and BC6H, the first 32): which subset each pixel of a block is in, for each of its partitions: 1 bit a pixel of two subsets,
// 2 bits of three; and where the subsets after the first have their anchors (the pixel whose index has one bit fewer)
const uint BC_PARTITION2[64] = uint[64](0xccccu, 0x8888u, 0xeeeeu, 0xecc8u, 0xc880u, 0xfeecu, 0xfec8u, 0xec80u, 0xc800u, 0xffecu, 0xfe80u, 0xe800u, 0xffe8u, 0xff00u, 0xfff0u, 0xf000u, 0xf710u, 0x008eu, 0x7100u, 0x08ceu, 0x008cu, 0x7310u, 0x3100u, 0x8cceu, 0x088cu, 0x3110u, 0x6666u, 0x366cu, 0x17e8u, 0x0ff0u, 0x718eu, 0x399cu, 0xaaaau, 0xf0f0u, 0x5a5au, 0x33ccu, 0x3c3cu, 0x55aau, 0x9696u, 0xa55au, 0x73ceu, 0x13c8u, 0x324cu, 0x3bdcu, 0x6996u, 0xc33cu, 0x9966u, 0x0660u, 0x0272u, 0x04e4u, 0x4e40u, 0x2720u, 0xc936u, 0x936cu, 0x39c6u, 0x639cu, 0x9336u, 0x9cc6u, 0x817eu, 0xe718u, 0xccf0u, 0x0fccu, 0x7744u, 0xee22u);
const uint BC_PARTITION3[64] = uint[64](0xaa685050u, 0x6a5a5040u, 0x5a5a4200u, 0x5450a0a8u, 0xa5a50000u, 0xa0a05050u, 0x5555a0a0u, 0x5a5a5050u, 0xaa550000u, 0xaa555500u, 0xaaaa5500u, 0x90909090u, 0x94949494u, 0xa4a4a4a4u, 0xa9a59450u, 0x2a0a4250u, 0xa5945040u, 0x0a425054u, 0xa5a5a500u, 0x55a0a0a0u, 0xa8a85454u, 0x6a6a4040u, 0xa4a45000u, 0x1a1a0500u, 0x0050a4a4u, 0xaaa59090u, 0x14696914u, 0x69691400u, 0xa08585a0u, 0xaa821414u, 0x50a4a450u, 0x6a5a0200u, 0xa9a58000u, 0x5090a0a8u, 0xa8a09050u, 0x24242424u, 0x00aa5500u, 0x24924924u, 0x24499224u, 0x50a50a50u, 0x500aa550u, 0xaaaa4444u, 0x66660000u, 0xa5a0a5a0u, 0x50a050a0u, 0x69286928u, 0x44aaaa44u, 0x66666600u, 0xaa444444u, 0x54a854a8u, 0x95809580u, 0x96969600u, 0xa85454a8u, 0x80959580u, 0xaa141414u, 0x96960000u, 0xaaaa1414u, 0xa05050a0u, 0xa0a5a5a0u, 0x96000000u, 0x40804080u, 0xa9a8a9a8u, 0xaaaaaa44u, 0x2a4a5254u);
const int BC_ANCHOR2[64] = int[64](15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 2, 8, 2, 2, 8, 8, 15, 2, 8, 2, 2, 8, 8, 2, 2, 15, 15, 6, 8, 2, 8, 15, 15, 2, 8, 2, 2, 2, 15, 15, 6, 6, 2, 6, 8, 15, 15, 2, 2, 15, 15, 15, 15, 15, 2, 2, 15);
const int BC_ANCHOR3A[64] = int[64](3, 3, 15, 15, 8, 3, 15, 15, 8, 8, 6, 6, 6, 5, 3, 3, 3, 3, 8, 15, 3, 3, 6, 10, 5, 8, 8, 6, 8, 5, 15, 15, 8, 15, 3, 5, 6, 10, 8, 15, 15, 3, 15, 5, 15, 15, 15, 15, 3, 15, 5, 5, 5, 8, 5, 10, 5, 10, 8, 13, 15, 12, 3, 3);
const int BC_ANCHOR3B[64] = int[64](15, 8, 8, 3, 15, 15, 3, 8, 15, 15, 15, 15, 15, 15, 15, 8, 15, 8, 15, 3, 15, 8, 15, 8, 3, 15, 6, 10, 15, 15, 10, 8, 15, 3, 15, 10, 10, 8, 9, 10, 6, 15, 8, 15, 3, 6, 6, 8, 15, 3, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 3, 15, 15, 8);

// what an index of 2, 3 or 4 bits weights the second endpoint by, in 64ths (BC6H and BC7)
const int BC_WEIGHTS2[4] = int[4](0, 21, 43, 64);
const int BC_WEIGHTS3[8] = int[8](0, 9, 18, 27, 37, 46, 55, 64);
const int BC_WEIGHTS4[16] = int[16](0, 4, 9, 13, 17, 21, 26, 30, 34, 38, 43, 47, 51, 55, 60, 64);

// BC6H's 14 modes (by the order the format lists them): the code that starts a block of each (2 bits for the first two, else 5);
// the bits of its base endpoint and of its others (r, g, b: deltas from the base, except in the 10th and 11th, which hold endpoints)
// and where its runs of header bits are in BC6H_RUNS. A run is field | shift << 4 | count << 8 | reversed << 13: fields 0-3 are
// red of the endpoints w, x, y, z, 4-7 green, 8-11 blue, 12 the partition.
const int BC6H_CODE[14] = int[14](0, 1, 2, 6, 10, 14, 18, 22, 26, 30, 3, 7, 11, 15);
const ivec4 BC6H_BITS[14] = ivec4[14](ivec4(10, 5, 5, 5), ivec4(7, 6, 6, 6), ivec4(11, 5, 4, 4), ivec4(11, 4, 5, 4), ivec4(11, 4, 4, 5), ivec4(9, 5, 5, 5), ivec4(8, 6, 5, 5), ivec4(8, 5, 6, 5), ivec4(8, 5, 5, 6), ivec4(6, 6, 6, 6), ivec4(10, 10, 10, 10), ivec4(11, 9, 9, 9), ivec4(12, 8, 8, 8), ivec4(16, 4, 4, 4));
const int BC6H_RUN_START[15] = int[15](0, 20, 44, 63, 84, 105, 125, 145, 167, 189, 213, 219, 228, 237, 246);
const int BC6H_RUNS[246] = int[246](326, 330, 331, 2560, 2564, 2568, 1281, 327, 1030, 1285, 267, 1031, 1289, 283, 1034, 1282, 299, 1283, 315, 1292, 342, 327, 343, 1792, 267, 283, 330, 1796, 346, 299, 326, 1800, 315, 347, 331, 1537, 1030, 1541, 1031, 1545, 1034, 1538, 1539, 1292, 2560, 2564, 2568, 1281, 416, 1030, 1029, 420, 267, 1031, 1033, 424, 283, 1034, 1282, 299, 1283, 315, 1292, 2560, 2564, 2568, 1025, 416, 327, 1030, 1285, 420, 1031, 1033, 424, 283, 1034, 1026, 267, 299, 1027, 326, 315, 1292, 2560, 2564, 2568, 1025, 416, 330, 1030, 1029, 420, 267, 1031, 1289, 424, 1034, 1026, 283, 299, 1027, 331, 315, 1292, 2304, 330, 2308, 326, 2312, 331, 1281, 327, 1030, 1285, 267, 1031, 1289, 283, 1034, 1282, 299, 1283, 315, 1292, 2048, 327, 330, 2052, 299, 326, 2056, 315, 331, 1537, 1030, 1285, 267, 1031, 1289, 283, 1034, 1538, 1539, 1292, 2048, 267, 330, 2052, 342, 326, 2056, 343, 331, 1281, 327, 1030, 1541, 1031, 1289, 283, 1034, 1282, 299, 1283, 315, 1292, 2048, 283, 330, 2052, 346, 326, 2056, 347, 331, 1281, 327, 1030, 1285, 267, 1031, 1545, 1034, 1282, 299, 1283, 315, 1292, 1536, 327, 267, 283, 330, 1540, 342, 346, 299, 326, 1544, 343, 315, 347, 331, 1537, 1030, 1541, 1031, 1545, 1034, 1538, 1539, 1292, 2560, 2564, 2568, 2561, 2565, 2569, 2560, 2564, 2568, 2305, 416, 2309, 420, 2313, 424, 2560, 2564, 2568, 2049, 8864, 2053, 8868, 2057, 8872, 2560, 2564, 2568, 1025, 9888, 1029, 9892, 1033, 9896);


// BC1's colours (and BC2's and BC3's, which always have four): entry k of the palette of endpoints q0 and q1 (5:6:5 bits), in 0..255;
// with three (q0 <= q1, BC1 only), entry 3 is black, and transparent
ivec3 bc1Entry(ivec3 q0, ivec3 q1, int k, bool three) {
	ivec3 s = k == 0 ? q0 : k == 1 ? q1 : three ? q0 + q1 : k == 2 ? 2 * q0 + q1 : q0 + 2 * q1;
	return k < 2	? ivec3((s.r * 527 + 23) >> 6, (s.g * 259 + 33) >> 6, (s.b * 527 + 23) >> 6)
		: !three	? ivec3((s.r * 351 + 61) >> 7, (s.g * 2763 + 1039) >> 11, (s.b * 351 + 61) >> 7)
		: k == 2	? ivec3((s.r * 1053 + 125) >> 8, (s.g * 4145 + 1019) >> 11, (s.b * 1053 + 125) >> 8)
		: ivec3(0);
}

// BC4's one channel (BC3's alpha, each of BC5's two): entry k of the palette of a0 and a1, 0..255 or (signed) -127..127; BC3's
// in-between values are rounded down, BC4's and BC5's to the nearest
const int BC4_SIXTHS[6]		= int[6](9363, 18724, 28086, 37450, 46812, 56173);
const int BC4_FOURTHS[4]	= int[4](13107, 26215, 39321, 52429);
int bc4Entry(int a0, int a1, int k, bool sgn, bool rounded) {
	int w = k - 1;
	return k == 0 ? a0 : k == 1 ? a1
		: a0 > a1	? (rounded ? (BC4_SIXTHS[6 - w] * a0 + BC4_SIXTHS[w - 1] * a1 + 32768) >> 16 : ((7 - w) * a0 + w * a1) / 7)
		: k < 6		? (rounded ? (BC4_FOURTHS[4 - w] * a0 + BC4_FOURTHS[w - 1] * a1 + 32768) >> 16 : ((5 - w) * a0 + w * a1) / 5)
		: k == 6	? (sgn ? -127 : 0) : (sgn ? 127 : 255);
}

// BC6H and BC7: how much an index of n bits weights the second endpoint (in 64ths), and the value between
int bcWeight(int n, int k) {
	return n == 2 ? BC_WEIGHTS2[k] : n == 3 ? BC_WEIGHTS3[k] : BC_WEIGHTS4[k];
}
int bcInterpolate(int a, int b, int w) {
	return (a * (64 - w) + b * w + 32) >> 6;
}

// BC7: an endpoint's channel of n bits (with its p bit) made 8
int bc7Expand(int v, int n) {
	v <<= 8 - n;
	return v | v >> n;
}

// BC6H: an endpoint's value of n bits as 16 (signed: two's complement), and an interpolated value's half float (signed: its magnitude
// negated, for the sign bit)
int bc6Extend(int v, int n) {
	return (v << (32 - n)) >> (32 - n);
}
int bc6Unquantize(int v, int n, bool sgn) {
	if (!sgn)
		return n >= 15 ? v : v == 0 ? 0 : v == (1 << n) - 1 ? 0xffff : ((v << 16) + 0x8000) >> n;
	if (n >= 16)
		return v;
	int m = abs(v), u = m == 0 ? 0 : m >= (1 << (n - 1)) - 1 ? 0x7fff : ((m << 15) + 0x4000) >> (n - 1);
	return v < 0 ? -u : u;
}
int bc6Finish(int v, bool sgn) {
	return !sgn ? (v * 31) >> 6 : v < 0 ? -((-v * 31) >> 5) : (v * 31) >> 5;
}
