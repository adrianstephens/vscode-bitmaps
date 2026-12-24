// text()'s two jobs: finding a system font by name (matching OpenSCAD/fontconfig's own convention -- a font=
// argument names a family, optionally with :style=, matched against the font's own name table rather than a
// filename), and turning a string into the multi-path outlines polygon2 already knows how to fill. Everything here
// is synchronous, matching the rest of the evaluator: binary_fonts' table getters are synchronous too (see the
// loadTable fix in font.ts -- they used to be Promises even for a table that never awaits real I/O, which they
// only did because going through the generic reader dispatch calls a ReadClass's unconditionally-async static
// get() instead of its own synchronous constructor).
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as bin from '@isopodlabs/binary';
import { load, loadAsync, Font, FontGroup, TTF_OTF } from '@isopodlabs/binary_fonts';
import { bezier2Curve, mapCurve, parseCurve, curveVertex, ON_BEGIN, ON_CURVE, OFF_BEZ3 } from '@isopodlabs/planar';
import { float2 } from '@isopodlabs/maths/vector';
import { type SyncFiles, type AsyncFiles, asyncFileReader } from './filereader';
import { request } from './request';
import type { GlyphRun, NewFont } from '../webview/bitmap/bitmap';

//-----------------------------------------------------------------------------
// finding a font by name
//-----------------------------------------------------------------------------

/** Where fonts come from: the machine's own (the files of its font folders, or the fonts a web page may list), a workspace's, the network's.
 *  A source lists its fonts, and each of them says how to read it; what else differs is whether a page can draw them by name. */
export interface FontSource {
	name:		string;		// as it is shown to the user
	/** A page draws this source's fonts by name (the machine has them); the fonts of any other are given to it as data. */
	byName:		boolean;
	/** Its fonts are files here, and are listed without the network. */
	local?:		boolean;
	list():		Promise<FontEntry[]>;
	/** Forgets what it listed, for it to be listed again. */
	refresh?():	void;
	/** The stylesheets that make a family of this source usable by a page's text, and the faces to wait for; without them, a page that cannot
	 *  draw a family by name is given its fonts as data. */
	stylesheet?(family: string): Promise<FontSheet | undefined>;
}

/** How a page's text can use a family: stylesheets to add, and its faces (which, with no stylesheets, it is given as data). */
export interface FontSheet { hrefs: string[], faces: {weight: number, italic: boolean}[] }

/** A font there is to use. */
export interface FontEntry {
	family:		string;
	subfamily:	string;
	postscript?: string;
	filePath?:	string;
	ttcIndex?:	number;		// which font within a .ttc/.otc collection
	source:		FontSource;
	/** The font's bytes if it has no file here (a font from the network is asked for just the characters of `text`). */
	read?:		(text: string) => Promise<Uint8Array | undefined>;
}

//-----------------------------------------------------------------------------
// every font there is to use
//-----------------------------------------------------------------------------

// the sources there are, first first: a family that an earlier source has hides the same family of a later
const sources: FontSource[] = [];
let everything: Promise<FontEntry[]> | undefined, here: Promise<FontEntry[]> | undefined;
let known: FontEntry[] = [];		// (what localFonts found, for the code that cannot wait for it)
const fontCache = new Map<string, Font>();

/** Adds a source of fonts, ahead of the others (as the extension's of its workspace). */
export function addFontSource(source: FontSource) {
	sources.unshift(source);
	everything = here = undefined;
}

/** Forgets what the sources listed, for them to be listed again (as when font files are added or removed). */
export function fontsChanged() {
	sources.forEach(s => s.refresh?.());
	everything = here = undefined;
}

// the fonts of some of the sources, listed together; a family an earlier source has hides the same family of a later
async function fontsOf(some: FontSource[]) {
	const lists = await Promise.all(some.map(source => Promise.resolve().then(() => source.list()).catch((): FontEntry[] => [])));		// (a source that throws as it starts is one with none, too)
	const all: FontEntry[] = [], have = new Set<string>();
	for (const list of lists) {
		const fonts = list.filter(f => !have.has(f.family.toLowerCase()));
		fonts.forEach(f => have.add(f.family.toLowerCase()));
		all.push(...fonts);
	}
	return all;
}

/** Every font there is, from all the sources: what a font picker waits for. (The network's are only listed -- a font is fetched when text uses it.) */
export function allFonts(): Promise<FontEntry[]> {
	return everything ??= fontsOf(sources);
}

/** The fonts with files here, the machine's and any folders' (no wait for the network's): what to wait for before findFont, which only draws
 *  with fonts it has the files of. */
export function localFonts(): Promise<FontEntry[]> {
	return here ??= fontsOf(sources.filter(s => s.local)).then(all => known = all);
}

/** The fonts as a text layer names them: a family and style, and the PostScript name a PSD finds the font by. */
export interface InstalledFont { family: string, style: string, postscript: string, source: string }

/** The fonts there are to choose from; `local` for just those with files here, which are known without the network. */
export async function installedFonts(local = false): Promise<InstalledFont[]> {
	return (await (local ? localFonts() : allFonts())).flatMap(e => e.postscript ? [{family: e.family, style: e.subfamily, postscript: e.postscript, source: e.source.name}] : []);
}

// whether a style is a slanted one, or a bold one
const slanted	= (style: string) => /italic|oblique/i.test(style);
const weighty	= (style: string) => /bold|black|heavy/i.test(style) && !/semi|demi/i.test(style);

// the fonts there are, for finding families in: a family that is here is not to wait for the network's to be listed
async function fontsWith(families: string[]) {
	const local = await localFonts();
	return families.every(family => local.some(f => f.family.toLowerCase() === family.toLowerCase())) ? local : allFonts();
}

/** What makes families usable by a page's own text: nothing for a family the page draws by name (as the machine's). */
export async function fontStylesheets(families: string[]): Promise<(FontSheet | undefined)[]> {
	const all = await fontsWith(families);
	return Promise.all(families.map(family => {
		const mine = all.filter(f => f.family.toLowerCase() === family.toLowerCase()), source = mine[0]?.source;
		return !source || source.byName ? undefined
			: source.stylesheet ? source.stylesheet(family)
			: {hrefs: [], faces: [...new Map(mine.map(e => [`${weighty(e.subfamily)}${slanted(e.subfamily)}`, {weight: weighty(e.subfamily) ? 700 : 400, italic: slanted(e.subfamily)}])).values()]};
	}));
}

/** The font of a family in a face as data, with at least the characters of `text`, for a page to draw with; none for a font it draws by name. */
export async function fontData(family: string, bold: boolean, italic: boolean, text: string) {
	const entry = chooseFont(await fontsWith([family]), {font: '', family, bold, italic});
	const bytes = entry && !entry.source.byName ? await entry.read?.(text) : undefined;
	return bytes && bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function loadFont(entry: FontEntry, files: AsyncFiles): Font|Promise<Font|undefined>;
function loadFont(entry: FontEntry, files?: SyncFiles): Font|undefined;
function loadFont(entry: FontEntry, files?: SyncFiles | AsyncFiles) {
	const key	= `${entry.filePath}#${entry.ttcIndex ?? 0}`;
	const font	= fontCache.get(key);
	if (font)
		return font;

	const set = (result: Font | FontGroup | undefined) => {
		if (result) {
			const font = result instanceof Font ? result : result.fonts[entry.ttcIndex ?? 0];
			fontCache.set(key, font);
			return font;
		}
	}

	const result = entry.filePath ? files?.read(entry.filePath, 'font', bytes => load(bytes)) : undefined;
	return result instanceof Promise ? result.then(set) : set(result);
}

// a handful of names near-universally installed (or their common substitutes), tried in order when the requested
// family is not found -- real OpenSCAD falls back to whatever fontconfig's own default sans-serif resolves to
const DEFAULT_FAMILIES = ['Liberation Sans', 'Arial', 'Helvetica', 'DejaVu Sans', 'Verdana', 'Segoe UI'];

export function findFont(family: string, style: string | undefined, files: SyncFiles | undefined, warn: (message: string) => void): Font | undefined {
	const entries = known.filter(e => e.filePath);
	if (entries.length === 0) {
		warn('text(): no system fonts could be found to draw with');
		return undefined;
	}

	let candidates: FontEntry[] = entries.filter(e => e.family.toLowerCase() === family.toLowerCase());
	const inexact = !candidates.length;

	if (!candidates.length && family)
		candidates	= entries.filter(e => e.family.toLowerCase().includes(family.toLowerCase()));

	if (!candidates.length) {
		for (const def of DEFAULT_FAMILIES) {
			candidates = entries.filter(e => e.family.toLowerCase() === def.toLowerCase());
			if (candidates.length)
				break;
		}
		if (!candidates.length)
			candidates = entries.filter(e => e.family === entries[0].family);
	}
	if (inexact && family)
		warn(`text(): font "${family}" not found, using "${candidates[0].family}"`);

	const entry = (style ? candidates.find(e => e.subfamily.toLowerCase() === style.toLowerCase()) : undefined)
		?? candidates.find(e => /^regular$/i.test(e.subfamily))
		?? candidates.find(e => /^book$/i.test(e.subfamily))
		?? candidates[0];

	return loadFont(entry, files);
}

//-----------------------------------------------------------------------------
// glyph outlines and text layout
//-----------------------------------------------------------------------------

// A glyph's own contours, in whatever space `apply` maps its curve's raw points into -- font units for a simple
// glyph, or a composite's own component space for one of its refs, each carrying its own placement matrix that
// this composes with `apply` rather than multiplying matrices together (float2x3.matmul is for a different shape
// of composition and gives nonsense here; chaining the two functions is exact and needs no matrix algebra at all).
export function glyphContours(font: Font, glyphId: number, apply: (p: float2) => float2, tol: number) {
	return bezier2Curve(mapCurve(font.getGlyphCurves(glyphId), apply), tol);
}

export interface TextParams {
	font:		Font;
	text:		string;
	size:		number;
	halign:		'left' | 'center' | 'right';
	valign:		'top' | 'center' | 'baseline' | 'bottom';
	spacing:	number;
}

// One contour set per character (never merged into a single multi-path shape): even-odd across unrelated glyphs
// would punch a hole wherever two letters' outlines happened to overlap (an italic script font, tight spacing),
// which is not what a hole in one letter's own counter means. The caller unions them instead, the same as any
// other collection of separate shapes.
export function layoutText(params: TextParams, files: SyncFiles, warn: (message: string) => void) {
	const chars = [...params.text].filter(c => c !== '\n' && c !== '\r');
	if (chars.length === 0)
		return [];

	const font = params.font;

	const mapping	= font.getGlyphMapping();
	if (!mapping) {
		warn('text(): the chosen font has no character mapping this viewer can read');
		return [];
	}

	const upm		= font.head?.units_per_em || 1000;
	const scale 	= params.size / upm;

	const hmtx		= font.hmtx;
	const advanceOf = (gid: number) => hmtx && hmtx.metrics.length ? hmtx.metrics[Math.min(gid, hmtx.metrics.length - 1)].advance : upm / 2;

	let x = 0;
	const placements: {gid: number, x: number}[] = [];
	for (const ch of chars) {
		const gid = mapping[ch.codePointAt(0)!] || 0;
		placements.push({gid, x});
		x += advanceOf(gid) * params.spacing;
	}
	const totalWidth = x;

	const offsetX	= params.halign === 'center' ? -totalWidth / 2 : params.halign === 'right' ? -totalWidth : 0;
	const ascent	= font.hhea?.ascent || upm * 0.8;
	const descent	= font.hhea?.descent || -upm * 0.2;
	const offsetY	= params.valign === 'top' ? -ascent : params.valign === 'center' ? -(ascent + descent) / 2 : params.valign === 'bottom' ? -descent : 0;

	const result: bezier2Curve[] = [];
	let badGlyphs = 0;
	for (const {gid, x: gx} of placements) {
		const apply = (p: float2) => float2((p.x + gx + offsetX) * scale, (p.y + offsetY) * scale);
		try {
			const contours = glyphContours(font, gid, apply, 1 / upm);
			if (contours.length)
				result.push(contours);
		} catch {
			// a malformed glyph in an otherwise readable font -- skipped rather than losing the whole string to it,
			// the same honest-fallback spirit as everywhere else the evaluator meets something it cannot draw
			badGlyphs++;
		}
	}
	if (badGlyphs)
		warn(`text(): ${badGlyphs} character${badGlyphs > 1 ? 's' : ''} in "${params.text}" could not be read from its font, and ${badGlyphs > 1 ? 'were' : 'was'} skipped`);
	return result;
}


//-----------------------------------------------------------------------------
// outlines of laid-out text, for a text layer made into a shape
//-----------------------------------------------------------------------------

function chooseFont(entries: FontEntry[], run: Pick<GlyphRun, 'font' | 'family' | 'bold' | 'italic'>) {
	const family	= entries.filter(e => e.family.toLowerCase() === run.family.toLowerCase());
	return entries.find(e => e.postscript === run.font)
		?? family.find(e => weighty(e.subfamily) === run.bold && slanted(e.subfamily) === run.italic)
		?? family.find(e => /^(regular|book)$/i.test(e.subfamily))
		?? family[0];
}

// the font of an entry: from its file, or from the bytes it reads (a font of a collection is the one of its name)
const readFonts = new Map<string, Promise<Font | undefined>>();
async function fontOf(entry: FontEntry, text: string) {
	if (entry.filePath)
		return loadFont(entry, asyncFileReader);
	const key = `${entry.postscript}|${[...new Set(text)].sort().join('')}`;
	let font = readFonts.get(key);
	if (!font) {
		font = (async () => {
			const bytes	= await entry.read?.(text);
			const result = bytes && await load(bytes);
			return result instanceof Font ? result : result?.fonts.find(f => `${f.postscriptName()}` === entry.postscript) ?? result?.fonts[0];
		})().catch(() => undefined);
		readFonts.set(key, font);
	}
	return font;
}

/** The outlines of runs of text as contours of cubics, in the units the runs are in (y down, from the baseline); the characters whose font
 *  or glyph cannot be read are left out, and `missing` says how many. */
export async function glyphOutlines(runs: GlyphRun[]) {
	const entries = await allFonts();
	const curve: curveVertex[] = [];
	let missing = 0;
	for (const run of runs) {
		const entry = chooseFont(entries, run), font = entry && await fontOf(entry, run.chars.map(c => c.ch).join('')), mapping = font?.getGlyphMapping();
		if (!font || !mapping) {
			missing += run.chars.filter(c => c.ch.trim()).length;
			continue;
		}
		const scale = run.size / (font.head?.units_per_em || 1000);
		for (const {ch, x} of run.chars) {
			if (!ch.trim())
				continue;
			try {
				const gid	= mapping[ch.codePointAt(0)!] || 0;
				// (as cubics only: a quadratic, which a TrueType font has, is the cubic with the controls two thirds of the way to its own)
				const put	= (p: float2, flags: number) => curve.push(curveVertex(p.x, p.y, flags));
				parseCurve(mapCurve(font.getGlyphCurves(gid), p => float2(run.x + x + p.x * scale * run.hscale, run.y - p.y * scale * run.vscale))).run({
					Begin:	a => put(a, ON_BEGIN),
					Line:	(_a, b) => put(b, ON_CURVE),
					Bezier2: (a, b, c) => { put(a.add(b.sub(a).scale(2 / 3)), OFF_BEZ3); put(c.add(b.sub(c).scale(2 / 3)), OFF_BEZ3); put(c, ON_CURVE); },
					Bezier3: (_a, b, c, d) => { put(b, OFF_BEZ3); put(c, OFF_BEZ3); put(d, ON_CURVE); },
				});
			} catch {
				missing++;
			}
		}
	}
	return {curve, missing};
}


//-----------------------------------------------------------------------------
// Fonts with files here
//-----------------------------------------------------------------------------

const FONT_FILE = /\.(ttf|otf|ttc|otc|woff2?)$/i;

/** The font files in folders, and in the folders within them (none of a folder that cannot be read). */
export async function fontFilesIn(dirs: string[]): Promise<string[]> {
	const walk = async (dir: string): Promise<string[]> => {
		try {
			const entries = await fs.promises.readdir(dir, {withFileTypes: true});
			return (await Promise.all(entries.map(e => {
				const filePath = path.join(dir, e.name);
				return e.isDirectory() ? walk(filePath) : FONT_FILE.test(e.name) ? [filePath] : [];
			}))).flat();
		} catch {
			return [];
		}
	};
	return (await Promise.all(dirs.map(walk))).flat();
}

// the fonts of a file as entries of a source (one for each font of a collection); none if it is not a font that can be read
async function entriesOf(filePath: string, source: FontSource): Promise<FontEntry[]> {
	const bytes	= () => fs.promises.readFile(filePath).then(b => new Uint8Array(b.buffer, b.byteOffset, b.byteLength));
	const read	= source.byName ? undefined : bytes;
	const entry	= (font: {family(): string | undefined, subfamily(): string, postscriptName(): string | undefined}, ttcIndex?: number): FontEntry[] => {
		const family = font.family();
		// (a name with a dot is one of macOS's own fonts, which no program is to list and no page can draw by name)
		return family && !family.startsWith('.') ? [{family, subfamily: font.subfamily(), postscript: font.postscriptName(), filePath, ttcIndex, source, read}] : [];
	};
	try {
		// (a WOFF is compressed, so is read whole; any other only as far as its names)
		if (/\.woff2?$/i.test(filePath)) {
			const result = await load(await bytes());
			return !result ? [] : 'fonts' in result ? result.fonts.flatMap(entry) : entry(result);
		}
		const file = await fs.promises.open(filePath, 'r');
		try {
			const result = await loadAsync(new bin.async.stream((offset, data) => file.read(data, 0, data.length, offset).then(r => r.bytesRead)));
			return !result ? [] : 'fonts' in result ? (await Promise.all(result.fonts)).flatMap(entry) : entry(result);
		} finally {
			// family()/subfamily() read lazily through this stream, so the descriptor has to stay open until those have resolved -- leaving it
			// to the GC is what emitted "Closing file descriptor N on garbage collection" once per installed font
			await file.close().catch(() => {});
		}
	} catch {
		return [];
	}
}

/** A source of the fonts of some font files, listed when first wanted and again after fontsChanged: the machine's, which a page draws by name,
 *  or those of any folders, which it is given as data. */
export function makeFileFonts(name: string, byName: boolean, files: () => Promise<string[]>): FontSource {
	let list: Promise<FontEntry[]> | undefined;
	const source: FontSource = {
		name,
		byName,
		local:		true,
		list:		() => list ??= files().then(async paths => (await Promise.all(paths.map(p => entriesOf(p, source)))).flat()).catch(e => {
			list = undefined;
			throw e;
		}),
		refresh:	() => { list = undefined; },
	};
	return source;
}

// the platform there is files of, if any (a web page has none: `process?.` would still throw there, as `process` is not declared at all)
const platform = (globalThis as any).process?.platform as string | undefined;

// the machine's font folders
function systemFontDirs(platform: string): string[] {
	return platform === 'darwin'	? ['/System/Library/Fonts', '/System/Library/Fonts/Supplemental', '/Library/Fonts', path.join(os.homedir(), 'Library/Fonts')]
		: platform === 'win32'		? [path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Fonts'), path.join(os.homedir(), 'AppData/Local/Microsoft/Windows/Fonts')]
		: ['/usr/share/fonts', '/usr/local/share/fonts', path.join(os.homedir(), '.fonts'), path.join(os.homedir(), '.local/share/fonts')];
}

/** The machine's fonts as a web page may list them: Chromium's, once the user allows it (other browsers list none). The page draws them by
 *  name; their files are read only for outlines. */
function makePageFonts(): FontSource {
	let list: Promise<FontEntry[]> | undefined;
	const source: FontSource = {
		name:		'system',
		byName:		true,
		list:		() => list ??= (async () => ((await (globalThis as any).queryLocalFonts?.().catch(() => [])) ?? []).map((f: any): FontEntry => ({
			family:		f.family,
			subfamily:	f.style,
			postscript:	f.postscriptName,
			source,
			read:		async () => new Uint8Array(await (await f.blob()).arrayBuffer()),
		})))(),
		refresh:	() => { list = undefined; },
	};
	return source;
}


//-----------------------------------------------------------------------------
// fonts from the network
//-----------------------------------------------------------------------------

// Google's: listed by Fontsource (whose API allows a page to ask), and read from Google's CSS API, which, asked for just the characters
// wanted, answers with one small TrueType file.
// The other open families Fontsource has: from its own CDN, a whole WOFF2 file (of Latin, which is all they have) for each weight and slant.
// Fontshare's (the Indian Type Foundry's free families): WOFF2 files named by its CSS API.
// (Not Font Squirrel's: its site answers a program with a challenge for a browser to solve.)

interface Family { id: string, family: string, weights: number[], italic: boolean }

const STYLES: [style: string, bold: boolean, italic: boolean][] = [['Regular', false, false], ['Bold', true, false], ['Italic', false, true], ['BoldItalic', true, true]];
const FACES: [italic: boolean, weight: number][] = [[false, 400], [false, 700], [true, 400], [true, 700]];
const WEEK = 7 * 24 * 3600 * 1000;

/** Where what is fetched is kept between sessions: a page keeps the lists of families in its localStorage (and no fonts); the extension gives
 *  a store of files (in its own storage) for both. */
export interface FontStore {
	get(key: string): Promise<Uint8Array | undefined>;
	set(key: string, bytes: Uint8Array): Promise<void>;
}
let store: FontStore | undefined;
export function setFontStore(s: FontStore) {
	store = s;
}

// (a key as a file name)
const storeKey = (key: string) => key.replace(/[^\w.@-]+/g, '_');

const getJSON = async (url: string) => {
	const r = await request(url, {signal: AbortSignal.timeout(10000)});
	if (!r.ok)
		throw new Error(`${url}: ${r.status}`);
	return r.json() as Promise<any>;
};

/** What a promise gives, or an error if it gives nothing in time (whatever it is waiting for, which a fetch's own signal may not end). */
const within = <T>(ms: number, promise: Promise<T>) => {
	let timer: ReturnType<typeof setTimeout>;
	return Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), ms); })]).finally(() => clearTimeout(timer));
};

/** A list from the network, kept for a week where there is somewhere to keep it. If it cannot be had (as offline) it is the one kept, however
 *  old, or empty with none, and is asked for again next time. */
function weekly<T>(key: string, fetchList: () => Promise<T[]>): () => Promise<T[]> {
	const local = (): {getItem(k: string): string | null, setItem(k: string, v: string): void} | undefined => store ? undefined : (globalThis as any).localStorage;
	let list: Promise<T[]> | undefined;
	return () => list ??= (async () => {
		let old: T[] = [];
		try {
			const text = store ? await store.get(storeKey(`${key}.json`)).then(b => b && new TextDecoder().decode(b)) : local()?.getItem(key);
			const kept = JSON.parse(text ?? 'null');
			if (kept && Date.now() - kept.when < WEEK)
				return kept.list as T[];
			old = kept?.list ?? [];
		} catch {}
		const fetched = await within(12000, fetchList()).catch(() => undefined);
		if (!fetched) {
			list = undefined;
			return old;
		}
		try {
			const text = JSON.stringify({when: Date.now(), list: fetched});
			if (store)
				await store.set(storeKey(`${key}.json`), new TextEncoder().encode(text));
			else
				local()?.setItem(key, text);
		} catch {}
		return fetched;
	})().catch(() => { list = undefined; return []; });
}

// the fonts got this session, the last of them (all of them are in the store, if there is one)
const got = new Map<string, Promise<Uint8Array | undefined>>();
const GOT = 64;

/** A font file from the network, got once: kept for the session (the last few), and in the store across them unless it is not to be. */
function fetched(key: string, get: () => Promise<Uint8Array | undefined>, keep = true) {
	let bytes = got.get(key);
	if (bytes) {
		got.delete(key);		// (the last used is the last forgotten)
	} else {
		bytes = (async () => {
			const kept = keep ? await store?.get(storeKey(key)).catch(() => undefined) : undefined;
			if (kept)
				return kept;
			const file = await get();
			if (file && keep)
				store?.set(storeKey(key), file).catch(() => {});
			return file;
		})().catch(() => undefined);
		while (got.size >= GOT)
			got.delete(got.keys().next().value!);
	}
	got.set(key, bytes);
	return bytes;
}

const fetchBytes = async (url: string) => {
	const r = await request(url);
	return r.ok ? new Uint8Array(await r.arrayBuffer()) : undefined;
};

// the weight a family has that is nearest the one wanted
const nearest = (g: Family, want: number) => g.weights.reduce((a, b) => Math.abs(b - want) < Math.abs(a - want) ? b : a, g.weights[0] ?? 400);

// the faces of a family that it has
const facesOf = (g: Family) => FACES.filter(([i]) => g.italic || !i);

/** A source of families from the network, in the four faces each has: none is read until text uses it. A page is given stylesheets for them,
 *  or, with none, the fonts as data. */
function makeNetworkFonts(name: string, families: () => Promise<Family[]>, stylesheet: ((g: Family) => string[]) | undefined, read: (g: Family, bold: boolean, italic: boolean, chars: string) => Promise<Uint8Array | undefined>): FontSource {
	const findFamily = async (family: string) => {
		family = family.toLowerCase();
		return (await families()).find(f => f.family.toLowerCase() === family);
	};

	const source: FontSource = {
		name,
		byName:		false,
		stylesheet:	stylesheet && (async (family: string) => {
			const g = await findFamily(family);
			return g && {hrefs: stylesheet(g), faces: [...new Map(facesOf(g).map(([italic, w]) => [`${italic}${nearest(g, w)}`, {weight: nearest(g, w), italic}])).values()]};
		}),
		list:		async () => (await families()).flatMap(g => STYLES.filter(([, , italic]) => g.italic || !italic).map(([style, bold, italic]): FontEntry => ({
			family:		g.family,
			subfamily:	style.replace('BoldItalic', 'Bold Italic'),
			postscript:	`${g.family.replace(/\s+/g, '')}-${style}`,
			source,
			read:		chars => read(g, bold, italic, chars).catch(() => undefined),
		}))),
	};
	return source;
}

// the families Fontsource lists: Google's and the others
const fontsourceFamilies = weekly<Family & {google: boolean}>('fontsource', async () => (await getJSON('https://api.fontsource.org/v1/fonts') as any[])
	.filter(f => f.type === 'google' || f.type === 'other')
	.map(f => ({id: f.id, family: f.family, google: f.type === 'google', weights: f.weights, italic: f.styles.includes('italic')})));

/** Google's families, read from Google with only the characters wanted. */
function makeGoogleFonts() {
	// the css2 query of a family in the faces wanted
	function query(g: Family, faces: [italic: boolean, weight: number][]) {
		const name	= encodeURIComponent(g.family).replace(/%20/g, '+');
		const pairs	= [...new Set(faces.filter(([i]) => g.italic || !i).map(([i, w]) => `${+i},${nearest(g, w)}`))].sort((a, b) => a.localeCompare(b, undefined, {numeric: true}));
		return g.italic ? `family=${name}:ital,wght@${pairs.join(';')}` : `family=${name}:wght@${[...new Set(pairs.map(p => p.split(',')[1]))].join(';')}`;
	}

	return makeNetworkFonts('Google', async () => (await fontsourceFamilies()).filter(f => f.google),
		g => [`https://fonts.googleapis.com/css2?${query(g, FACES)}&display=swap`],
		(g, bold, italic, chars) => {
			const text = encodeURIComponent([...new Set(chars)].sort().join(''));
			// (not stored: each is for its own few characters)
			return fetched(`google/${g.id}|${bold}|${italic}|${text}`, async () => {
				let css = await request(`https://fonts.googleapis.com/css2?${query(g, [[italic, bold ? 700 : 400]])}&text=${text}`);
				if (!css.ok)
					css = await request(`https://fonts.googleapis.com/css2?family=${encodeURIComponent(g.family)}&text=${text}`);
				const url = css.ok ? (await css.text()).match(/url\(([^)]+)\)/)?.[1] : undefined;
				return url ? fetchBytes(url) : undefined;
			}, false);
		});
}

/** The other open families Fontsource has (as DejaVu, Cooper Hewitt, Commit Mono), read whole from its CDN. */
function makeFontsourceFonts() {
	return makeNetworkFonts('Fontsource', async () => (await fontsourceFamilies()).filter(f => !f.google),
		// (its npm packages' stylesheets each declare every weight of one slant)
		g => [`https://cdn.jsdelivr.net/npm/@fontsource/${g.id}@latest/latin.css`, ...g.italic ? [`https://cdn.jsdelivr.net/npm/@fontsource/${g.id}@latest/latin-italic.css`] : []],
		(g, bold, italic) => {
			const file = `${g.id}@latest/latin-${nearest(g, bold ? 700 : 400)}-${italic && g.italic ? 'italic' : 'normal'}.woff2`;
			return fetched(`fontsource/${file}`, () => fetchBytes(`https://cdn.jsdelivr.net/fontsource/fonts/${file}`));
		});
}

/** Fontshare's families (as Satoshi, General Sans, Switzer), read whole from its CDN. */
function makeFontshareFonts() {
	const families = weekly<Family>('fontshare', async () => ((await getJSON('https://api.fontshare.com/v2/fonts?limit=500')).fonts as any[]).map(f => {
		const styles = (f.styles as any[]).filter(s => !s.is_variable);
		return {id: f.slug, family: f.name, weights: [...new Set(styles.map(s => s.weight.weight as number))].sort((a, b) => a - b), italic: styles.some(s => s.is_italic)};
	}).filter(g => g.weights.length));

	// a family in faces, as its CSS API asks (an italic's weight is one more)
	const spec = (g: Family, faces: [italic: boolean, weight: number][]) => `${g.id}@${[...new Set(faces.filter(([i]) => g.italic || !i).map(([i, w]) => nearest(g, w) + +i))].join(',')}`;

	return makeNetworkFonts('Fontshare', families,
		g => [`https://api.fontshare.com/v2/css?f[]=${spec(g, FACES)}&display=swap`],
		(g, bold, italic) => {
			const face = spec(g, [[italic, bold ? 700 : 400]]);
			return fetched(`fontshare/${face}`, async () => {
				const css	= await request(`https://api.fontshare.com/v2/css?f[]=${face}`);
				const url	= css.ok ? (await css.text()).match(/url\('?([^')]+\.woff2)'?\)/)?.[1] : undefined;
				return url ? fetchBytes(url.startsWith('//') ? `https:${url}` : url) : undefined;
			});
		});
}

//-----------------------------------------------------------------------------
// fonts made here
//-----------------------------------------------------------------------------

// The fonts made from a text layer's letters are kept in the store as files, with a list of them (a page, which has no store, has them for the session)
const MADE = 'made-fonts.json';
interface Made extends Pick<FontEntry, 'family' | 'subfamily' | 'postscript'> { file: string }
const madeFiles = new Map<string, Uint8Array>();
let madeHere: Made[] = [];

const madeList = async () => {
	try {
		return store ? JSON.parse(new TextDecoder().decode(await store.get(MADE))) as Made[] : madeHere;
	} catch {
		return [];
	}
};

const madeFonts: FontSource = {
	name:	'Made',
	byName:	false,
	local:	true,
	list:	async () => (await madeList()).map(({file, ...names}) => ({...names, source: madeFonts, read: async () => madeFiles.get(file) ?? await store?.get(file)})),
};

/** Makes a font of glyphs given as outlines, and keeps it, in a family of its own named after `family`. */
export async function makeFont({family: like, bold, italic, upm, glyphs}: NewFont): Promise<InstalledFont> {
	const have	= new Set((await localFonts()).map(f => f.family.toLowerCase())), base = `${like.replace(/ Made( \d+)?$/, '')} Made`;
	let family	= base;
	for (let n = 2; have.has(family.toLowerCase()); n++)
		family = `${base} ${n}`;
	const style	= `${bold ? 'Bold' : ''}${bold && italic ? ' ' : ''}${italic ? 'Italic' : ''}` || 'Regular';
	const font	= Font.create({family, style, upm});
	for (const {code, curve, advance} of glyphs)
		font.mapCharacter(code, font.addGlyph(curve.map(v => curveVertex(v.x, v.y, v.flags)), advance));

	const bytes	= TTF_OTF.write(font), file = storeKey(`made/${family}-${style}.ttf`);
	const made	= {family, subfamily: style, postscript: font.postscriptName()!, file};
	madeFiles.set(file, bytes);
	madeHere = [...await madeList(), made];
	await store?.set(file, bytes);
	await store?.set(MADE, new TextEncoder().encode(JSON.stringify(madeHere)));
	everything = here = undefined;
	return {family, style, postscript: made.postscript, source: madeFonts.name};
}

sources.push(madeFonts, platform ? makeFileFonts('system', true, () => fontFilesIn(systemFontDirs(platform))) : makePageFonts(), makeGoogleFonts(), makeFontsourceFonts(), makeFontshareFonts());
