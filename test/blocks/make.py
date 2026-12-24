# Fixtures for test/blocks.ts: random blocks of each block-compressed format (any bits are a block of BC7 or BC6H, of whatever mode they
# say) and what bcdec (github.com/iOrange/bcdec) decodes them to, as bcref.c writes it. Run: python3 test/blocks/make.py
import os, random, subprocess, tempfile, urllib.request

here = os.path.dirname(os.path.abspath(__file__))
W, H = 62, 38
FORMATS = {'BC1_UNORM': (1, 0), 'BC2_UNORM': (2, 0), 'BC3_UNORM': (3, 0), 'BC4_UNORM': (4, 0), 'BC4_SNORM': (4, 1), 'BC5_UNORM': (5, 0),
	'BC5_SNORM': (5, 1), 'BC6H_UF16': (6, 0), 'BC6H_SF16': (6, 1), 'BC7_UNORM': (7, 0)}

with tempfile.TemporaryDirectory() as tmp:
	urllib.request.urlretrieve('https://raw.githubusercontent.com/iOrange/bcdec/main/bcdec.h', os.path.join(tmp, 'bcdec.h'))
	exe = os.path.join(tmp, 'bcref')
	subprocess.run(['cc', '-O2', '-I', tmp, '-o', exe, os.path.join(here, 'bcref.c')], check=True)
	rng = random.Random(1)
	for name, (kind, signed) in FORMATS.items():
		size = ((W + 3) // 4) * ((H + 3) // 4) * (8 if kind in (1, 4) else 16)
		blocks = os.path.join(here, f'{name}.blocks')
		with open(blocks, 'wb') as f:
			f.write(bytes(rng.randrange(256) for _ in range(size)))
		subprocess.run([exe, str(kind), str(signed), str(W), str(H), blocks, os.path.join(here, f'{name}.ref')], check=True)
