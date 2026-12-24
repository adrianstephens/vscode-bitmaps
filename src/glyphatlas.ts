// A signed-distance atlas of the characters a number is spelled with, baked from glyph curves, for the raymarcher's floor to sample: the
// labels along the axes are then a texture fetch per character in a narrow band, not a curve evaluation. One row of equal cells, each holding
// one character centred in a fixed pitch (digits are tabular, so this loses nothing), with a margin of `spread` around the glyphs for the
// distance to fall off into. Texel = 0.5 on the outline, larger inside, smaller outside, saturating `spread` either way; all lengths are in
// ems, which the shader scales to whatever size a label wants.
// No `vscode` or files here: the extension bakes it from a font it finds on the machine, and a web page from the font it carries
// (assets/inter-digits.woff, under the SIL Open Font License in assets/inter-license.txt); web/tsconfig.json and web/build.js build this again for the page.
import { load, Font, parseSVGshape } from '@isopodlabs/binary_fonts';
import { Curve, bezier2Curve, mapCurve, makeCurve } from '@isopodlabs/planar';
import * as xml from '@isopodlabs/xml';
import { float2 } from '@isopodlabs/maths/vector';
import type { GlyphAtlas } from '../webview/meshEditor';

export const DIGITS = '0123456789-';

export function bakeCharacters(font: Font, chars: string): GlyphAtlas | undefined {
	const mapping	= font.getGlyphMapping();
	if (!mapping)
		return;

	const upm		= font.head?.units_per_em || 1000;
	const hmtx		= font.hmtx;
	const advanceOf = (gid: number) => hmtx && hmtx.metrics.length ? hmtx.metrics[Math.min(gid, hmtx.metrics.length - 1)].advance / upm : 0.6;
	const glyphs = [...chars].map(ch => {
		const gid = mapping[ch.codePointAt(0)!] || 0;
		return {advance: advanceOf(gid), curves: bezier2Curve(mapCurve(font.getGlyphCurves(gid), p => float2(p.x / upm, p.y / upm)), 1 / upm)};
	});
	// (a space has no outline: its cell is left empty; anything else without one is not in the font)
	if (glyphs.some((g, i) => g.curves.length === 0 && !/\s/.test([...chars][i])))
		return;

	const	pitch	= Math.max(...glyphs.map(g => g.advance));
	let		minY	= Infinity, maxY = -Infinity;
	for (const g of glyphs) {
		// centre each character in the pitch (only '-' is narrower than it), and find how far up and down they reach
		const dx = (pitch - g.advance) / 2;
		for (const v of g.curves) {
			v.x += dx;
			minY = Math.min(minY, v.y);
			maxY = Math.max(maxY, v.y);
		}
	}

	const spread	= 0.12, cellX0 = -spread, cellY0 = minY - spread;
	const cellWEm	= pitch + 2 * spread, cellHEm = maxY - minY + 2 * spread;
	const height	= 48, cellW = Math.ceil(height * cellWEm / cellHEm), width = cellW * chars.length;
	const data		= new Uint8Array(width * height);
	glyphs.forEach((g, cell) => {
		if (!g.curves.length)
			return;
		const shape = Curve.from(g.curves);
		for (let j = 0; j < height; j++) {
			const y = cellY0 + (j + 0.5) / height * cellHEm;
			for (let i = 0; i < cellW; i++) {
				const x = cellX0 + (i + 0.5) / cellW * cellWEm;
				const d = shape.distance(float2(x, y), 'nonzero');
				data[j * width + cell * cellW + i] = Math.max(0, Math.min(255, Math.round(255 * (0.5 - 0.5 * d / spread))));
			}
		}
	});
	return {chars, width, height, cellW, data, pitch, spread, cellX0, cellY0, cellWEm, cellHEm, capHeight: maxY, advances: glyphs.map(g => g.advance)};
}

/** The digits' atlas from the bytes of a font file (a page's, which fetched one), or undefined if they cannot be read from it. */
export async function digitAtlasOf(bytes: Uint8Array): Promise<GlyphAtlas | undefined> {
	const result = await load(bytes);
	const font = result instanceof Font ? result : result?.fonts[0];
	return font && bakeCharacters(font, DIGITS);
}

/** Icons (the insides of svgFace's 16-unit view box, or an <svg> element whose attributes they take: strokes 1.2 wide, round, and fills
 *  of currentColor; xrviewer/tools/menuatlas.ts bakes the native viewer's hand menu from its .svg files) as a signed-distance atlas, as
 *  bakeCharacters makes for characters: one row of square cells of `size` texels, each the view box with a unit's margin round it,
 *  0.5 on the edge of what is drawn, larger inside, falling off over a unit either way. Fills fainter than half are left out (a tint
 *  does not show as an outline). */
export interface IconAtlas {width: number, height: number, cell: number, margin: number, spread: number, data: Uint8Array<ArrayBuffer>}

export function bakeIcons(bodies: string[], size = 96): IconAtlas {
	const margin = 1, spread = 1, units = 16 + 2 * margin, width = size * bodies.length;
	const data = new Uint8Array(width * size);
	bodies.forEach((body, cell) => {
		// each element's distance: from its stroke's middle less half the width, or signed from its fill
		const parts: ((p: float2) => number)[] = [];
		const add = (e: xml.Element, inherited: Record<string, string>) => {
			const a = {...inherited, ...e.attributes};
			for (const child of e.children)
				if (xml.isElement(child))
					add(child, a);
			if (e.name === 'g' || e.name === 'svg')
				return;
			if (a.stroke !== 'none') {
				const shape = parseSVGshape(e, true), half = parseFloat(a['stroke-width'] ?? '1.2') / 2;
				if (shape) {
					const curve = Curve.from(bezier2Curve(makeCurve(shape), 0.005));
					parts.push(p => curve.nearest(p).d - half);
				}
			}
			if (a.fill && a.fill !== 'none' && parseFloat(a['fill-opacity'] ?? '1') >= 0.5) {
				const shape = parseSVGshape(e, false);
				if (shape) {
					const curve = Curve.from(bezier2Curve(makeCurve(shape), 0.005));
					parts.push(p => curve.distance(p, 'nonzero'));
				}
			}
		};
		add(xml.parse(`<svg>${body}</svg>`), {});
		for (let j = 0; j < size; j++) {
			// (rows from the top, as the view box has them)
			const y = -margin + (j + 0.5) / size * units;
			for (let i = 0; i < size; i++) {
				const x = -margin + (i + 0.5) / size * units, p = float2(x, y);
				const d = parts.reduce((m, f) => Math.min(m, f(p)), Infinity);
				data[j * width + cell * size + i] = Math.max(0, Math.min(255, Math.round(255 * (0.5 - 0.5 * d / spread))));
			}
		}
	});
	return {width, height: size, cell: size, margin, spread, data};
}
