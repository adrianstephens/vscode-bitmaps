// bcref <kind 1-7> <signed 0|1> <width> <height> <blocks in> <pixels out>: decodes with bcdec. Out: 1-3,7 rgba bytes; 4 one byte
// (signed: int8); 5 two bytes (int8 if signed); 6 rgb half floats.
#define BCDEC_IMPLEMENTATION
#define BCDEC_BC4BC5_PRECISE
#include "bcdec.h"
#include <stdio.h>
#include <stdlib.h>
int main(int argc, char **argv) {
	int kind = atoi(argv[1]), sgn = atoi(argv[2]), w = atoi(argv[3]), h = atoi(argv[4]);
	int bw = (w + 3) / 4, bh = (h + 3) / 4, bsize = kind == 1 || kind == 4 ? 8 : 16;
	int px = kind == 4 ? 1 : kind == 5 ? 2 : kind == 6 ? 6 : 4;
	FILE *f = fopen(argv[5], "rb");
	unsigned char *in = malloc(bw * bh * bsize), *out = calloc(bw * 4 * bh * 4, px);
	fread(in, bsize, bw * bh, f);
	fclose(f);
	int pitch = bw * 4 * px;
	for (int y = 0; y < bh; y++)
		for (int x = 0; x < bw; x++) {
			const unsigned char *b = in + (y * bw + x) * bsize;
			unsigned char *d = out + y * 4 * pitch + x * 4 * px;
			switch (kind) {
				case 1: bcdec_bc1(b, d, pitch); break;
				case 2: bcdec_bc2(b, d, pitch); break;
				case 3: bcdec_bc3(b, d, pitch); break;
				case 4: bcdec_bc4(b, d, pitch, sgn); break;
				case 5: bcdec_bc5(b, d, pitch, sgn); break;
				case 6: bcdec_bc6h_half(b, d, pitch / 2, sgn); break;
				case 7: bcdec_bc7(b, d, pitch); break;
			}
		}
	f = fopen(argv[6], "wb");
	for (int y = 0; y < h; y++)
		fwrite(out + y * pitch, px, w, f);
	fclose(f);
	return 0;
}
