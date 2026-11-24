# Writes test/fontsynth.json: outlines of a few glyphs of a font in DeepVecFont-v2's dataset, with the sequences its own tools made of them, for
# test/fontsynth.ts to hold the port of that conversion to (use a TrueType font: FontForge turned a CFF font's contours the other way round):
#   ~/torchenv/bin/python test/make_fontsynth_fixture.py font.otf dataset_font_dir out.json [letters]
import json, sys, numpy as np
from fontTools.ttLib import TTFont
from fontTools.pens.recordingPen import DecomposingRecordingPen
ttf, ds, out = sys.argv[1:4]; letters = sys.argv[4] if len(sys.argv) > 4 else 'AHaRgETZFLBeo'
CH = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
font = TTFont(ttf); glyphs = font.getGlyphSet(); cmap = font.getBestCmap()
seq = np.load(ds + '/sequence_relaxed.npy').reshape(52, 51, 12); ln = np.load(ds + '/seq_len.npy').reshape(-1)
def step(v): return int(np.clip(np.round(v / 30 * 128), 0, 127))
result = {'upm': font['head'].unitsPerEm, 'glyphs': {}}
for ch in letters:
	name = cmap[ord(ch)]; pen = DecomposingRecordingPen(glyphs); glyphs[name].draw(pen)
	points = []
	for op, args in pen.value:
		if op == 'moveTo': points.append([args[0][0], -args[0][1], 0])
		elif op == 'lineTo': points.append([args[0][0], -args[0][1], 1])
		elif op == 'curveTo': points += [[args[0][0], -args[0][1], 3], [args[1][0], -args[1][1], 3], [args[2][0], -args[2][1], 1]]
		elif op == 'qCurveTo':
			*offs, on = args
			points += [[x, -y, 2] for x, y in offs]
			if on is not None: points.append([on[0], -on[1], 1])
	i = CH.index(ch); n = int(ln[i])
	rows = [[int(np.argmax(seq[i][k][:4]))] + [step(v) for v in seq[i][k][4:]] for k in range(n)]
	result['glyphs'][ch] = {'advance': font['hmtx'][name][0], 'points': points, 'rows': rows}
json.dump(result, open(out, 'w'))
print(out, {c: len(g['rows']) for c, g in result['glyphs'].items()})
