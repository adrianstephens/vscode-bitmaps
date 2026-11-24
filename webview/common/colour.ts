// simple utilities

export const clamp		= (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
export const clamp01	= (v: number) => clamp(v, 0, 1);
export const lerp		= (a: number, b: number, u: number) => a + (b - a) * u;

// linear light from sRGB (both 0..1), and the luminance of a colour (rec709's weights, as sRGB's)
export const linearise	= (v: number) => v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
export const srgbEncode = (v: number) => v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;

export interface RGB {
	r: number;
	g: number;
	b: number;
}
export const RGB			= (r: number, g: number, b: number)					=> ({r, g, b});
export const loadRGB		= (p: {[n: number]: number}, i: number): RGB		=> ({r: p[i], g: p[i + 1], b: p[i + 2]});
export const saveRGB		= (p: {[n: number]: number}, i: number, c: RGB)		=> { p[i] = c.r; p[i + 1] = c.g; p[i + 2] = c.b; };
export const greyRGB		= (g: number)										=> RGB(g, g, g);
export const RGBtoHex		= ({r, g, b}: RGB)									=> '#' + [r, g, b].map(v	=> Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join('');
export const RGBfromHex 	= (text: string): RGB								=> ({r: parseInt(text.slice(1, 3), 16), g: parseInt(text.slice(3, 5), 16), b: parseInt(text.slice(5, 7), 16)});
export const RGBtoFloat		= ({r, g, b}: RGB)									=> [r / 255, g / 255, b / 255];
export const RGBtoCss		= ({r, g, b}: RGB, opacity = 1)						=> `rgba(${Math.round(r)},${Math.round(g)},${Math.round(b)},${opacity})`;
export const RGBsame		= (a: RGB, b: RGB)									=> Math.round(a.r) === Math.round(b.r) && Math.round(a.g) === Math.round(b.g) && Math.round(a.b) === Math.round(b.b);
export const mixRGB			= (a: RGB, b: RGB, u: number, round = false): RGB => {
	const mix = round ? (x: number, y: number) => Math.round(lerp(x, y, u)) : (x: number, y: number) => lerp(x, y, u);
	return {r: mix(a.r, b.r), g: mix(a.g, b.g), b: mix(a.b, b.b)};
};

export interface RGBA {
	r: number;
	g: number;
	b: number;
	a: number;
}
export const RGBA			= (r: number, g: number, b: number, a: number)		=> ({r, g, b, a});
export const asRGBA			= (p?: Iterable<number>): RGBA|undefined			=> { if (p) { const [r,g,b,a] = p; return {r, g, b, a}; } };
export const loadRGBA		= (p: {[n: number]: number}, i: number): RGBA		=> ({r: p[i], g: p[i + 1], b: p[i + 2], a: p[i + 3]});
export const saveRGBA		= (p: {[n: number]: number}, i: number, c: RGBA)	=> { p[i] = c.r; p[i + 1] = c.g; p[i + 2] = c.b; p[i + 3] = c.a; };
export const greyRGBA		= (g: number, a = 255)								=> RGBA(g, g, g, a);
// (alpha's full is `max`: 255 for bytes, 1 for floats)
export const mulAlpha		= (c: RGBA, max = 255): RGBA						=> { const a = c.a / max; return RGBA(c.r * a, c.g * a, c.b * a, c.a); };
export const divAlpha		= (c: RGBA, max = 255): RGBA						=> { if (c.a === 0) return c; const a = max / c.a; return RGBA(c.r * a, c.g * a, c.b * a, c.a); }
export const RGBAtoFloat	= ({r, g, b, a}: RGBA)								=> [r / 255, g / 255, b / 255, a / 255];
export const RGBAtoCss		= (c: RGBA)											=> RGBtoCss(c, c.a / 255);
export const mixRGBA 		= (a: RGBA, b: RGBA, u: number, round = false): RGBA => {
	const mix = round ? (x: number, y: number) => Math.round(lerp(x, y, u)) : (x: number, y: number) => lerp(x, y, u);
	return {r: mix(a.r, b.r), g: mix(a.g, b.g), b: mix(a.b, b.b), a: mix(a.a, b.a)};
};
export const luma			= (c: RGBA) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;

/** A colour as CSS writes it (a name, #hex with or without alpha, rgb(), hsl(), transparent, ...) as its red, green and blue and its
 *  opacity (0 to 1); undefined for what CSS does not take as a colour. (A canvas's fill style reads back as #rrggbb, or rgba() if it is not
 *  opaque: one in another colour space than sRGB, which comes back as it is, is not read.) */
let cssContext: OffscreenCanvasRenderingContext2D | undefined;
export function cssColour(text: string): {color: RGB, opacity: number} | undefined {
	text = text.trim();
	if (!text || !CSS.supports('color', text))
		return;
	const ctx = cssContext ??= new OffscreenCanvas(1, 1).getContext('2d')!;
	ctx.fillStyle = text;
	const style = String(ctx.fillStyle);
	if (style.startsWith('#'))
		return {color: RGBfromHex(style), opacity: 1};
	const m = /^rgba?\(\s*([\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?/.exec(style);
	return m ? {color: RGB(+m[1], +m[2], +m[3]), opacity: m[4] === undefined ? 1 : m[4].endsWith('%') ? parseFloat(m[4]) / 100 : +m[4]} : undefined;
}

// a colour of the theme (or `fallback` without it) as red, green and blue 0..1, for the glass (whose own opacity it is given)
export function themeColour(style: CSSStyleDeclaration, name: string, fallback: string) {
	return (cssColour(style.getPropertyValue(name)) ?? cssColour(fallback)!).color;
}

// A colour from its hue (0..1 round the circle), saturation and lightness (0..1), as 0..255
export function fromHsl(h: number, s: number, l: number): RGB {
	const c = (1 - Math.abs(2 * l - 1)) * s, f = (n: number) => {
		const k = (n + h * 12) % 12;
		return (l - c / 2 * Math.max(-1, Math.min(k - 3, 9 - k, 1))) * 255;
	};
	return RGB(f(0), f(8), f(4));
}

export function toHsl(c: RGB) {
	const hi = Math.max(Math.max(c.r, c.g), c.b), lo = Math.min(Math.min(c.r, c.g), c.b);
	const l = hi + lo;
	const d = hi - lo;
	if (d <= 0.0)
		return {h:0, s:0, l: l / 511};
	const h = hi == c.r ? (c.g - c.b) / d : hi == c.g ? (c.b - c.r) / d + 2.0 : (c.r - c.g) / d + 4.0;	// (in sixths of the circle, negative below red)
	return {h: (h % 6) / 6, s: d / (l < 255 ? l : 511.0 - l), l: l / 511};
}


