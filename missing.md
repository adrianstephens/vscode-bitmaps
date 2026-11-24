Painting and retouching

Pen pressure and tilt. There's no pointerType or pressure handling anywhere. Brush size and opacity can't respond to a tablet.
Brush options. There's no symmetry or mirror painting. I didn't check how complete the brush-tip and preset handling is.

Selection

Colour range selection is missing.
Refine edge has only one hit, so it is probably minimal.
Selection by AI (MobileSAM click-select) is there, but "select subject" isn't.

Layers and PSD fidelity

Smart objects aren't supported (no SoLd or PlLd handling). They're probably the biggest PSD gap, because many real-world PSDs are full of them and edits to those layers can't round-trip.

Layer styles:
Bevel technique, soften and noise aren't rendered.

Layer masks: Colours aren't forced to grey while you paint a mask, and the mask view doesn't follow a vector path while you drag it.

Colour and file formats

CMYK and ICC profiles are missing, so there's no colour management or print workflow.
WebP saves lossless only, because the lossy encoder doesn't exist.
HEIC and HEIF open but can't be saved, because there is no HEVC encoder. Image sequences (.heics) and overlay items aren't read.
Shape layers: gradient smoothness isn't replicated, and non-solid strokes and pattern fills fall back to the paint tools.
Text: converting text to shape drops underline and strikethrough, uses only the first run's colour, and ignores faux bold.


Workspace
Rulers and guides barely exist: I found only two files with any mention.
Browser version: the web build has no fonts for text(), so text tools don't work there.

