// Editing a text layer in place, over the picture, in place of the paint tools: a text box laid over the text (which is typed into and
// changes the layer's text as it is typed), a handle to carry the text about by, and a menu of how it is set. What it does is the
// layer's (see LayeredMode.commitEdit): each change is shown on the picture as it is made, and each edit made again as the layer's pixels.

import { createElement, RPC } from '@isopodlabs/vscode_utils/webview/shared.js';
import { CascadeItem, svgFace, valueItem, choiceItem, toggleItem, colourItems, multiplicativeStep, swatchFace, opItem } from '../../common/cascade.js';
import { RGBtoHex, RGBtoCss, RGB, clamp01 } from '../../common/colour.js';
import { programTextWarp, postMessage } from '../modes.js';
import type { GlyphRun, NewFont } from '../bitmap.js';
import { Input, Place, InputLayer } from '../../common/navigate.js';
import { canvas3d, meshWarp, roundOut, signedDistance } from '../raster.js';
import { imageRect, Pixels, sampleMax } from '../../common/pixels.js';
import type { DepthPixels } from '../view3d.js';
import { sampledExtent, Warp, MeshWarp, carryPoint, type Carry } from '../../common/transformbox.js';
import { shapeBlocks, openShape, shapePixels } from './layershape.js';
import { float2 } from '@isopodlabs/maths/vector';
import type { psd } from '@isopodlabs/binary_bitmaps';
import { curveVertex, makeCurveVertex, curveFlatten, ON_BEGIN, ON_CURVE, OFF_BEZ3 } from '@isopodlabs/planar';
import { traceInk, resampled, readGlyph, budgeted, readFont, writeChars, CHARS } from '../../common/fontsynth.js';
import { Descriptor, Lookup, Enum, Default, Long, Double, Bool, Text, Engine, E, SpecOf, put, readSpec, withSpec, writeField, EngineDict, EngineValue, EngineAccess, Real, Int, Flag, Reals, Str, Raw, Dict, Elems, Optional, readDict, writeDict, putDict, isDict } from './psdblocks.ts';
import type { LayeredMode, PixelLayer, ShapeState, PlacedPixels, BlocksEdit } from './layers.js';
import { bevelOf, type BevelShape } from './layerfx.js';


//=============================================================================
//	serialisation
//=============================================================================

// The text of a PSD text layer, from the layer's 'TySh' block as the PSD package reads it (Layer.blocks). The block has where the text
// is (a transform), a descriptor of what it says (`Txt `), and the styled runs of it as EngineData: a PostScript-like text of
// dictionaries, arrays, numbers and UTF-16 strings. This reads that text into a tree and writes it, and makes of it the plain
// description of a text layer (TextSpec) which the editor changes and draws (see textrender.ts); what the file keeps of the text
// that the description has no place for is carried in it, and written back as it was.


const textGridding	= Lookup('textGridding',{None: 0});
const Ornt			= Lookup('Ornt',		{Hrzn: false, Vrtc: true});
const AntA			= Lookup('Annt', 		{AnCr: 0});

//-----------------------------------------------------------------------------
//	the description of a text layer
//-----------------------------------------------------------------------------

const textFields = {
	Txt:			E('Txt', 			Text),
	textGridding:	E('textGridding',	textGridding),
	Ornt:			E('Ornt',			Ornt),
	AntA:			E('AntA',			AntA),
	TextIndex:		E('TextIndex',		Long),
	EngineData:		E('EngineData',		Engine),
};
const textSpec = Descriptor('TxLr', textFields);

// the warp: the style it is of ('warpNone' for none, and any other the file has), and how much (percentages: the bend, and the distortions along each axis), across or down the text
const warpFields = {
	style:			E('warpStyle',				Default(Enum('warpStyle'), 'warpNone')),
	bend:			E('warpValue',				Default(Double, 0)),
	horizontal:		E('warpPerspective',		Default(Double, 0)),
	vertical:		E('warpPerspectiveOther',	Default(Double, 0)),
	down:			E('warpRotate',				Default(Ornt, false)),
};
const warpSpec = Descriptor('warp', warpFields);
export type TextWarp = SpecOf<typeof warpFields>;

const noWarp: TextWarp = {style: 'warpNone', bend: 0, horizontal: 0, vertical: 0, down: false};

// How the text stands out of the picture, in the depth view and in stereo (this extension's own: Photoshop's text has none), kept in a block
// of its own: whether it is on (its settings are kept while it is off, as a layer style's are), how near its face is, how much less near the edges of
// the letters are over the layer style's bevel (whose size and technique shape it), and how much nearer its warp brings the parts it brings out
// (nearness 0 the farthest, 1 the nearest)
const depthFields = {
	on:			E('enab',	Default(Bool, true)),
	near:		E('near',	Default(Double, 0.5)),
	drop:		E('bvlD',	Default(Double, 0.1)),		// how much less near the edges are than the face, over the bevel
	surface:	E('srfc',	Default(Double, 0.2)),		// how much nearer the warp, at a bend of 100%, brings what it brings out most
};
const depthSpec = Descriptor('dpth', depthFields);
export type TextDepth = SpecOf<typeof depthFields>;

// The perspective the text is carried with (this extension's own, kept in a block of its own as the depth is: Photoshop's live text has none, its
// distortions are bilinear): the transform's last row, so that a point of the text goes to its transform's place divided by 1 + h x + v y
const perspectiveFields = {
	h:	E('hPrs',	Default(Double, 0)),
	v:	E('vPrs',	Default(Double, 0)),
};
const perspectiveSpec = Descriptor('prsp', perspectiveFields);

//-----------------------------------------------------------------------------
//	a run's style: where each field is kept in the engine data, and how
//-----------------------------------------------------------------------------

const black: RGB = {r: 0, g: 0, b: 0};
const channel = (v: number) => Math.round(clamp01(v) * 255);

// A colour is alpha, red, green and blue; of the other kinds, grey is the one that could be told: the rest are black.
const FillColour: EngineAccess<RGB> = {
	from:	v => {
		const {type, values} = Dict({type: E('Type', Int), values: E('Values', Default(Reals, []))}).from(v);
		return type === 1 && values.length >= 4			? {r: channel(values[1]), g: channel(values[2]), b: channel(values[3])}
			: values.length === 2						? {r: channel(values[1]), g: channel(values[1]), b: channel(values[1])}
			: black;
	},
	to:		c => ({Type: 1, Values: Reals.to([1, c.r / 255, c.g / 255, c.b / 255])}),
};

// (sizes are in the text's own units: the transform scales them to the canvas's pixels)
const styleFields = {
	fontIndex:		E('Font',				Default(Int, 0)),				// the number of the font in the document's fonts
	size:			E('FontSize',			Default(Real, 12)),
	colour:			E('FillColor',			Default(FillColour, black)),
	bold:			E('FauxBold',			Default(Flag, false)),			// faux bold, which the font's own bold is not
	italic:			E('FauxItalic',			Default(Flag, false)),			// likewise
	tracking:		E('Tracking',			Default(Int, 0)),				// in thousandths of an em
	autoLeading:	E('AutoLeading',		Default(Flag, true)),
	leading:		E('Leading',			Default(Real, 0)),
	hscale:			E('HorizontalScale',	Default(Real, 1)),
	vscale:			E('VerticalScale',		Default(Real, 1)),
	underline:		E('Underline',			Default(Flag, false)),
	strike:			E('Strikethrough',		Default(Flag, false)),
};

// the rest of what a style has, which a new one is given
const styleExtras = {
	autoKerning:		E('AutoKerning',		Flag),
	kerning:			E('Kerning',			Int),
	baselineShift:		E('BaselineShift',		Real),
	fontCaps:			E('FontCaps',			Int),
	fontBaseline:		E('FontBaseline',		Int),
	ligatures:			E('Ligatures',			Flag),
	dLigatures:			E('DLigatures',			Flag),
	baselineDirection:	E('BaselineDirection',	Int),
	tsume:				E('Tsume',				Real),
	styleRunAlignment:	E('StyleRunAlignment',	Int),
	language:			E('Language',			Int),
	noBreak:			E('NoBreak',			Flag),
	strokeColour:		E('StrokeColor',		FillColour),
	fillFlag:			E('FillFlag',			Flag),
	strokeFlag:			E('StrokeFlag',			Flag),
	fillFirst:			E('FillFirst',			Flag),
	yUnderline:			E('YUnderline',			Int),
	outlineWidth:		E('OutlineWidth',		Real),
	characterDirection:	E('CharacterDirection',	Int),
	hindiNumbers:		E('HindiNumbers',		Flag),
	kashida:			E('Kashida',			Int),
	diacriticPos:		E('DiacriticPos',		Int),
};

/** How a run of text is set. */
type TextStyle = Omit<SpecOf<typeof styleFields>, 'fontIndex' | 'autoLeading' | 'leading'> & {
	font:			string;		// the PostScript name
	leading?:		number;		// undefined for the font's own (automatic)
	extra:			EngineDict;	// all of the style the file has, which is written back with these changed
};

interface TextRun { length: number, style: TextStyle }

/** How a paragraph is set: 0 left, 1 right, 2 centred, then the justified (3 left, 4 right, 5 centre, 6 all). */
interface TextPara { length: number, justification: number, source?: EngineDict }

/** Photoshop's text warp: the style it is of, and how much (percentages: the bend, and the distortions along each axis), across or down the text. */
const WARP_STYLES = ['warpArc', 'warpArcLower', 'warpArcUpper', 'warpArch', 'warpBulge', 'warpShellLower', 'warpShellUpper', 'warpFlag', 'warpWave', 'warpFish', 'warpRise', 'warpFisheye', 'warpInflate', 'warpSqueeze', 'warpTwist'] as const;

interface TextSpec {
	text:			string;			// paragraphs end in '\r', and the text does too
	runs:			TextRun[];
	paras:			TextPara[];
	transform:		number[];		// xx, xy, yx, yy, tx, ty: text space to the canvas
	perspective?:	[number, number];	// with them, the divisor: a point goes to its place over 1 + x[0] * x + x[1] * y (none: 1)
	box?:			{width: number, height: number};		// text in a box is wrapped to it (in the text's units), else it is a line from its origin
	autoLeading:	number;		// the ratio of the size that automatic leading is
	warp?:			TextWarp;		// how the text is bent, if it is
	depth?:			TextDepth;		// how it stands out of the picture, if it does
}

const DEFAULT_STYLE: EngineDict = writeDict({...styleFields, ...styleExtras}, {
	fontIndex: 0, size: 12, colour: black, bold: false, italic: false, tracking: 0, autoLeading: true, leading: 0, hscale: 1, vscale: 1, underline: false, strike: false,
	autoKerning: true, kerning: 0, baselineShift: 0, fontCaps: 0, fontBaseline: 0, ligatures: true, dLigatures: false, baselineDirection: 2, tsume: 0,
	styleRunAlignment: 2, language: 0, noBreak: false, strokeColour: black, fillFlag: true, strokeFlag: false, fillFirst: true, yUnderline: 1, outlineWidth: 1,
	characterDirection: 0, hindiNumbers: false, kashida: 1, diacriticPos: 2,
});

const clone		= <T extends EngineValue>(v: T): T => Array.isArray(v) ? v.map(clone) as T : isDict(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)])) as T : v;

//-----------------------------------------------------------------------------
//	the engine data's structure: where the parts are that this reads and writes
//-----------------------------------------------------------------------------

// a run of styled text has a style sheet, and a run of paragraph has a paragraph sheet (kept whole, to be written back as it was)
const styleSheetSpec = {sheet: E('StyleSheet', Dict({data: E('StyleSheetData', Raw)}))};
const adjustmentsSpec = {
	axis:	E('Axis',	Reals),
	xy:		E('XY',		Reals),
};
const paraSheetSpec	= {
	sheet:			E('ParagraphSheet', Dict({defaultStyleSheet: E('DefaultStyleSheet', Int), props: E('Properties', Raw)})),
	adjustments:	E('Adjustments', Dict(adjustmentsSpec)),
};
const paraSheet		= Dict(paraSheetSpec);

// a paragraph run is kept whole as well, to be written back as it was
const ParaRun: EngineAccess<{source: EngineDict, props: EngineDict}> = {
	from:	v => ({source: Raw.from(v), props: paraSheet.from(v).sheet.props}),
	to:		run => run.source,
};

// the shapes the text is laid out in; text in a box has the box's bounds in the first shape's cookie
const transformSpec	= {
	shapeType:	E('ShapeType',		Int),
	point0:		E('TransformPoint0', Reals),
	point1:		E('TransformPoint1', Reals),
	point2:		E('TransformPoint2', Reals),
};
const shapeSpec		= {
	type:		E('ShapeType',		Default(Int, 0)),
	pointBase:	E('PointBase',		Reals),
	base:		E('Base',			Dict(transformSpec)),
	bounds:		E('BoxBounds',		Default(Reals, [])),
};
const renderedSpec	= {
	version:	E('Version',		Int),
	shapes:		E('Shapes',			Dict({
		writingDirection:	E('WritingDirection',	Int),
		children:	E('Children',	Elems(Dict({
			shapeType:	E('ShapeType',	Int),
			procession:	E('Procession',	Int),
			lines:		E('Lines',		Dict({writingDirection: E('WritingDirection', Int), children: E('Children', Elems(Raw))})),
			cookie:		E('Cookie',		Dict({photoshop: E('Photoshop', Dict(shapeSpec))})),
		}))),
	})),
};

const gridSpec		= {
	on:			E('GridIsOn',		Flag),
	show:		E('ShowGrid',		Flag),
	size:		E('GridSize',		Real),
	leading:	E('GridLeading',	Real),
	colour:		E('GridColor',		FillColour),
	fill:		E('GridLeadingFillColor', FillColour),
	alignLines:	E('AlignLineHeightToGridFlags', Flag),
};

const engineSpec	= {
	editor:		E('Editor',			Optional(Dict({text: E('Text', Default(Str, ''))}))),
	styleRun:	E('StyleRun',		Dict({
		defaults:	E('DefaultRunData',	Dict(styleSheetSpec)),
		runs:		E('RunArray',		Elems(Dict(styleSheetSpec))),
		lengths:	E('RunLengthArray',	Elems(Default(Int, 0))),
		joinable:	E('IsJoinable',		Int),
	})),
	paraRun:	E('ParagraphRun',	Dict({
		defaults:	E('DefaultRunData',	paraSheet),
		runs:		E('RunArray',		Elems(ParaRun)),
		lengths:	E('RunLengthArray',	Elems(Default(Int, 0))),
		joinable:	E('IsJoinable',		Int),
	})),
	grid:		E('GridInfo',		Dict(gridSpec)),
	antiAlias:	E('AntiAlias',		Int),
	fractionalWidths: E('UseFractionalGlyphWidths', Flag),
	rendered:	E('Rendered',		Dict(renderedSpec)),
};
const resourcesSpec	= {
	kinsoku:	E('KinsokuSet',		Elems(Raw)),
	mojiKumi:	E('MojiKumiSet',	Elems(Raw)),
	normal:		E('TheNormalStyleSheet', Default(Int, 0)),
	normalPara:	E('TheNormalParagraphSheet', Int),
	paraSheets:	E('ParagraphSheetSet', Elems(Dict({name: E('Name', Str), defaultStyleSheet: E('DefaultStyleSheet', Int), props: E('Properties', Raw)}))),
	styleSheets: E('StyleSheetSet',	Elems(Dict({name: E('Name', Str), data: E('StyleSheetData', Raw)}))),
	fonts:		E('FontSet',		Elems(Dict({name: E('Name', Default(Str, '')), script: E('Script', Int), fontType: E('FontType', Int), synthetic: E('Synthetic', Int)}))),
	superscriptSize:	E('SuperscriptSize',	Real),
	superscriptPosition: E('SuperscriptPosition', Real),
	subscriptSize:		E('SubscriptSize',		Real),
	subscriptPosition:	E('SubscriptPosition',	Real),
	smallCapSize:		E('SmallCapSize',		Real),
};
const rootSpec		= {
	engine:		E('EngineDict',			Dict(engineSpec)),
	resources:	E('ResourceDict',		Dict(resourcesSpec)),
	documents:	E('DocumentResources',	Dict(resourcesSpec)),
};

function engineOf(blocks: psd.LayerBlocks | undefined): EngineDict | undefined {
	const items = blocks?.TySh?.text.items;
	if (items) {
		const x = withSpec(textFields, items);
//		const x = readSpec(textFields, items);
		return x.EngineData;
	//return getEngine(blocks?.TySh?.text.items.EngineData);
	}
}

/** Whether the blocks are of a text layer. */
export const isText = (blocks: psd.LayerBlocks | undefined) => !!blocks?.TySh;

// the fonts the document has: where a style's number is looked up
const fontNames = (root: EngineDict) => readDict(rootSpec, root).resources.fonts.map(f => f.name);

function styleOf(root: EngineDict, data: EngineDict, base: EngineDict): TextStyle {
	const merged = {...base, ...data}, {fontIndex, autoLeading, leading, ...style} = readDict(styleFields, merged);
	return {...style, font: fontNames(root)[fontIndex] ?? 'ArialMT', leading: autoLeading ? undefined : leading, extra: merged};
}

/** The text layer a TySh block has, or undefined if it is not of text this can read. */
function readText(blocks: psd.LayerBlocks | undefined): TextSpec | undefined {
	const tysh = blocks?.TySh;
	let root: EngineDict | undefined;
	try {
		root = engineOf(blocks);
	} catch {
		return;
	}
	if (!tysh || !root)
		return;
	const {engine, resources} = readDict(rootSpec, root);
	if (!engine.editor)
		return;

	const text		= engine.editor.text;
	const normal	= resources.styleSheets[resources.normal]?.data ?? {};
	const styleBase	= {...DEFAULT_STYLE, ...normal, ...engine.styleRun.defaults.sheet.data};
	const styles	= engine.styleRun.runs.map(r => styleOf(root, r.sheet.data, styleBase));
	const lengths	= engine.styleRun.lengths.length ? engine.styleRun.lengths : [text.length];
	const runs: TextRun[] = lengths.map((length, i) => ({length, style: styles[Math.min(i, styles.length - 1)] ?? styleOf(root, {}, styleBase)}));

	const paraBase	= engine.paraRun.defaults.sheet.props;
	const sources	= engine.paraRun.runs;
	const plens		= engine.paraRun.lengths.length ? engine.paraRun.lengths : [text.length];
	const paras: TextPara[] = plens.map((length, i) => {
		const run = sources[Math.min(i, sources.length - 1)];
		return {length, justification: readDict(paraFields, {...paraBase, ...run?.props}).justification, source: run?.source};
	});

	const shape		= engine.rendered.shapes.children[0]?.cookie.photoshop, bounds = shape?.bounds ?? [];
	const box		= shape?.type === 1 && bounds.length === 4 ? {width: bounds[2] - bounds[0], height: bounds[3] - bounds[1]} : undefined;
	const leadingOf	= (props: EngineDict) => readDict({autoLeading: paraExtras.autoLeading}, props).autoLeading;
	const autoLeading = (leadingOf(paraBase) ?? 0) || (leadingOf(sources[0]?.props ?? {}) ?? 1.2);

	const warp		= warpSpec.from(tysh.warp);

	const persp		= perspectiveSpec.from(blocks.Prsp?.descriptor);
	return {text, runs, paras, transform: Array.from(tysh.transform), perspective: persp && (persp.h || persp.v) ? [persp.h, persp.v] : undefined, box, autoLeading, warp: warp?.style === 'warpNone' ? undefined : warp, depth: depthSpec.from(blocks.Dpth?.descriptor)};
}

//-----------------------------------------------------------------------------
//	writing it
//-----------------------------------------------------------------------------

// the number of a font in the document's fonts (put there if it is not), in each list of them
function fontIndex(root: EngineDict, name: string): number {
	const names = fontNames(root);
	let index = names.indexOf(name);
	if (index < 0) {
		index = names.length;
		const {resources, documents} = readDict(rootSpec, root);
		for (const [key, holder] of [['resources', resources], ['documents', documents]] as const) {
			if (holder.fonts.length === index)
				putDict(root, rootSpec, {[key]: {fonts: [...holder.fonts, {name, script: 0, fontType: 0, synthetic: 0}]}});
		}
	}
	return index;
}

function styleData(root: EngineDict, {font, leading, extra, ...style}: TextStyle): EngineDict {
	return putDict(clone(extra), styleFields, {...style, fontIndex: fontIndex(root, font), autoLeading: leading === undefined, leading: leading ?? Real.from(extra.Leading) ?? 0});
}

const paraFields = {
	justification:	E('Justification',	Default(Int, 0)),
};
// (a paragraph's justification, written into its sheet)
const justifySpec	= {sheet: E('ParagraphSheet', Dict({props: E('Properties', Dict(paraFields))}))};
const paraExtras = {
	firstLineIndent:		E('FirstLineIndent',		Real),
	startIndent:			E('StartIndent',			Real),
	endIndent:				E('EndIndent',				Real),
	spaceBefore:			E('SpaceBefore',			Real),
	spaceAfter:				E('SpaceAfter',				Real),
	autoHyphenate:			E('AutoHyphenate',			Flag),
	hyphenatedWordSize:		E('HyphenatedWordSize',		Int),
	preHyphen:				E('PreHyphen',				Int),
	postHyphen:				E('PostHyphen',				Int),
	consecutiveHyphens:		E('ConsecutiveHyphens',		Int),
	zone:					E('Zone',					Real),
	wordSpacing:			E('WordSpacing',			Reals),
	letterSpacing:			E('LetterSpacing',			Reals),
	glyphSpacing:			E('GlyphSpacing',			Reals),
	autoLeading:			E('AutoLeading',			Real),
	leadingType:			E('LeadingType',			Int),
	hanging:				E('Hanging',				Flag),
	burasagari:				E('Burasagari',				Flag),
	kinsokuOrder:			E('KinsokuOrder',			Int),
	everyLineComposer:		E('EveryLineComposer',		Flag),
};

const DEFAULT_PARA_PROPERTIES = writeDict({...paraFields, ...paraExtras}, {
		justification: 0, firstLineIndent: 0, startIndent: 0, endIndent: 0, spaceBefore: 0, spaceAfter: 0,
		autoHyphenate: true, hyphenatedWordSize: 6, preHyphen: 2, postHyphen: 2, consecutiveHyphens: 8, zone: 36,
		wordSpacing: [.8, 1, 1.33], letterSpacing: [0, 0, 0], glyphSpacing: [1, 1, 1],
		autoLeading: 1.2, leadingType: 0, hanging: false, burasagari: false, kinsokuOrder: 0, everyLineComposer: false,
});
const DEFAULT_PARA: EngineDict = writeDict(paraSheetSpec, {
	sheet:			{defaultStyleSheet: 0, props: clone(DEFAULT_PARA_PROPERTIES)},
	adjustments:	{axis: [1, 0, 1], xy: [0, 0]},
});

function paraData(p: TextPara): EngineDict {
	const data = clone(p.source && isDict(p.source.ParagraphSheet) ? p.source : DEFAULT_PARA);
	return putDict(data, justifySpec, {sheet: {props: {justification: p.justification}}});
}

/** The blocks with the text layer's text, its runs and its transform as the description has them: the rest of what the file keeps is as it was. */
function withText(blocks: psd.LayerBlocks, spec: TextSpec): psd.LayerBlocks {
	const tysh = blocks.TySh;
	if (!tysh)
		return blocks;
	const root = clone(engineOf(blocks) ?? {});		// (the blocks' own is shared with the blocks the layer had, which an undo puts back)
	putDict(root, rootSpec, {engine: {
		editor:		{text: spec.text},
		styleRun:	{runs: spec.runs.map(r => ({sheet: {data: styleData(root, r.style)}})), lengths: spec.runs.map(r => r.length)},
		paraRun:	{runs: spec.paras.map(p => ({source: paraData(p), props: {}})), lengths: spec.paras.map(p => p.length)},
	}});

	const written = writeField(blocks, tysh, 'text', i => {
		put(i, textFields, {EngineData: root, Txt: spec.text.endsWith('\r') ? spec.text.slice(0, -1) : spec.text});
	});
	const warped = writeField(written, written.TySh, 'warp', i => { put(i, warpFields, spec.warp ?? noWarp); });
	const {Dpth, Prsp, ...rest} = {...warped, TySh: {...warped.TySh!, transform: spec.transform.slice()}};
	return {
		...rest,
		...spec.depth && {Dpth: {key: 'Dpth', version: 16, descriptor: depthSpec.to(spec.depth)}},
		...spec.perspective && {Prsp: {key: 'Prsp', version: 16, descriptor: perspectiveSpec.to({h: spec.perspective[0], v: spec.perspective[1]})}},
	} as psd.LayerBlocks;
}

//-----------------------------------------------------------------------------
//	a new text layer
//-----------------------------------------------------------------------------

/** The style a new run of text has. */
function defaultStyle(font: string, size: number, colour: RGB): TextStyle {
	return {font, size, colour, bold: false, italic: false, tracking: 0, hscale: 1, vscale: 1, underline: false, strike: false, extra: clone(DEFAULT_STYLE)};
}

/** The blocks of a new text layer with the text at a place (its baseline's start). Another text layer's blocks, if there is one, are what it is made from, so
 * that it has the document's own settings for the parts of the engine data that the description has nothing of. */
function newTextBlocks(txt: string, at: float2, style: TextStyle, justification = 0, like?: psd.LayerBlocks): psd.LayerBlocks {
	const spec: TextSpec = {
		text:		txt.endsWith('\r') ? txt : txt + '\r',
		runs:		[{length: 0, style}],
		paras:		[{length: 0, justification}],
		transform:	[1, 0, 0, 1, at.x, at.y],
		autoLeading: 1.2,
	};
	spec.runs[0].length = spec.paras[0].length = spec.text.length;

	let base: psd.LayerBlocks['TySh'] = like?.TySh;
	if (!base || !engineOf(like)) {
		// what Photoshop gives a new document's text: the document's own resources, and an engine with no text in it yet
		const resources = () => ({
			kinsoku: [], mojiKumi: [], normal: 0, normalPara: 0,
			paraSheets:	[{name: 'Normal RGB', defaultStyleSheet: 0, props: clone(DEFAULT_PARA_PROPERTIES)}],
			styleSheets: [{name: 'Normal RGB', data: clone(DEFAULT_STYLE)}],
			fonts: [],
			superscriptSize: .583, superscriptPosition: .333, subscriptSize: .583, subscriptPosition: .333, smallCapSize: .7,
		});
		const engine = writeDict(rootSpec, {
			engine: {
				editor:		{text: ''},
				paraRun:	{defaults: {sheet: {defaultStyleSheet: 0, props: {}}, adjustments: {axis: [1, 0, 1], xy: [0, 0]}}, runs: [], lengths: [], joinable: 1},
				styleRun:	{defaults: {sheet: {data: {}}}, runs: [], lengths: [], joinable: 2},
				grid:		{on: false, show: false, size: 18, leading: 22, colour: black, fill: black, alignLines: false},
				antiAlias:	4,
				fractionalWidths: true,
				rendered:	{version: 1, shapes: {writingDirection: 0, children: [{
					shapeType: 0, procession: 0, lines: {writingDirection: 0, children: []},
					cookie: {photoshop: {type: 0, pointBase: [0, 0], base: {shapeType: 0, point0: [1, 0], point1: [0, 1], point2: [0, 0]}}},
				}]}},
			},
			resources:	resources(),
			documents:	resources(),
		});
		base = {
			key:			'TySh',
			version:		1,
			transform:		[1, 0, 0, 1, 0, 0],
			textVersion: 	50,
			textDescriptorVersion: 16,
			text: textSpec.to({
				Txt:			'',
				textGridding:	0,
				Ornt:			false,
				AntA:			0,
				TextIndex:		0,
				EngineData:		engine
			}),
			warpVersion:	1,
			warpDescriptorVersion: 16,
			warp:			warpSpec.to(noWarp),
			bounds:			[0, 0, 0, 0],
		};
	}
	return withText({TySh: base}, spec);
}

const icons = {
	text:	'<path d="M3 4V3H13V4M8 3V13M6 13H10"/>',
	left:	'<path d="M2 3H14M2 6H10M2 9H14M2 12H10"/>',
	centre:	'<path d="M2 3H14M4 6H12M2 9H14M4 12H12"/>',
	right:	'<path d="M2 3H14M6 6H14M2 9H14M6 12H14"/>',
	bold:	'<path d="M5 3H9A2.5 2.5 0 0 1 9 8H5ZM5 8H10A2.5 2.5 0 0 1 10 13H5Z"/>',
	italic:	'<path d="M7 3H12M4 13H9M10 3L6 13"/>',
	underline: '<path d="M4 2V7A4 4 0 0 0 12 7V2M3 14H13"/>',
	strike:	'<path d="M11 4.5A3 2.5 0 0 0 5 5C5 8 11 7 11 10.5A3 2.5 0 0 1 5 11M2 8H14"/>',
	match:	'<circle cx="7" cy="7" r="4"/><path d="M10 10l4 4"/>',
	make:	'<path d="M2 13L6 3L10 13M3.5 9.5H8.5M13 2V7M10.5 4.5H15.5"/>',
};
export const textIcon = icons.text;

const warpIcons: Record<string, [string, string]> = {
	warpNone:		['None', '<path d="M2 5H14M2 11H14"/>'],
	warpArc:		['Arc', '<path d="M2 7Q8 1 14 7M2 13Q8 9 14 13"/>'],
	warpArcLower:	['Arc Lower', '<path d="M2 3H14M2 8Q8 15 14 8"/>'],
	warpArcUpper:	['Arc Upper', '<path d="M2 8Q8 1 14 8M2 13H14"/>'],
	warpArch:		['Arch', '<path d="M2 6Q8 0 14 6M2 13Q8 7 14 13"/>'],
	warpBulge:		['Bulge', '<path d="M2 5Q8 1 14 5M2 11Q8 15 14 11"/>'],
	warpShellLower:	['Shell Lower', '<path d="M5 3H11M5 3L2 9M11 3L14 9M2 9Q8 15 14 9"/>'],
	warpShellUpper:	['Shell Upper', '<path d="M2 7Q8 1 14 7M2 7L5 13M14 7L11 13M5 13H11"/>'],
	warpFlag:		['Flag', '<path d="M2 4C5 1 6 7 8 4S11 7 14 4M2 11C5 8 6 14 8 11S11 14 14 11"/>'],
	warpWave:		['Wave', '<path d="M2 5Q5 1 8 5T14 5M2 11Q5 15 8 11T14 11"/>'],
	warpFish:		['Fish', '<path d="M2 7Q8 0 14 7M2 9Q8 16 14 9"/>'],
	warpRise:		['Rise', '<path d="M2 7C7 7 9 2 14 2M2 14C7 14 9 9 14 9"/>'],
	warpFisheye:	['Fisheye', '<circle cx="8" cy="8" r="5.5"/><path d="M3 8Q8 4 13 8Q8 12 3 8"/>'],
	warpInflate:	['Inflate', '<path d="M3 4Q8 1 13 4Q15 8 13 12Q8 15 3 12Q1 8 3 4Z"/>'],
	warpSqueeze:	['Squeeze', '<path d="M3 2Q8 5 13 2Q10 8 13 14Q8 11 3 14Q6 8 3 2Z"/>'],
	warpTwist:		['Twist', '<path d="M8 8a1.5 1.5 0 1 1 1.5 1.5a3 3 0 1 1 3-3a4.5 4.5 0 1 1-4.5-4.5"/>'],
};

// The text's warp, in the transform menu: the style, how much it bends, the distortions along each way, and whether it is across or down.
function warpItems(spec: TextSpec, edited: (label: string, key: string) => void): CascadeItem[] {
	const warp = (): TextWarp => spec.warp ??= {style: 'warpArc', bend: 50, horizontal: 0, vertical: 0, down: false};
	const style = () => spec.warp?.style ?? 'warpNone';
	const amount = (label: string, caption: string, key: 'bend' | 'horizontal' | 'vertical', presets: number[]) => valueItem({
		label, caption, min: -100, max: 100, presets,
		get: () => spec.warp?.[key] ?? 0, set: v => { warp()[key] = v; edited('Text Warp', `text-warp-${key}`); },
		step: (v, steps) => v + 5 * steps,
	});
	return [{
		id:			'text-warp',
		face:		() => svgFace(warpIcons[style()]?.[1] ?? warpIcons.warpArc[1]),
		caption:	() => `Warp Text: ${warpIcons[style()]?.[0] ?? style()}`,
		children:	() => [
			choiceItem({caption: 'Style', get: style, set: v => {
					if (v === 'warpNone') {
						spec.warp = undefined;
					} else {
						warp().style = v;
						if (!spec.warp!.bend && !spec.warp!.horizontal && !spec.warp!.vertical)
							spec.warp!.bend = 50;
					}
					edited('Text Warp', 'text-warp-style');
				}}, ['warpNone', ...WARP_STYLES].map(value => ({value: value as string, face: svgFace(warpIcons[value][1]), caption: warpIcons[value][0]}))),
			amount('bend', 'Bend (%)', 'bend', [-100, -50, 0, 50, 100]),
			amount('horiz', 'Horizontal distortion (%)', 'horizontal', [-50, 0, 50]),
			amount('vert', 'Vertical distortion (%)', 'vertical', [-50, 0, 50]),
			toggleItem({caption: 'Down', face: svgFace('<path d="M8 2V14M5 11L8 14L11 11"/>'), get: () => !!spec.warp?.down, set: v => { warp().down = v; edited('Text Warp', 'text-warp-down'); }}),
			// (with a depth: how much its bend, and the distortions, are seen as depth)
			...spec.depth?.on ? [valueItem({
				label: 'depth', caption: 'Depth: how much nearer its bend brings what it brings out (%; Flag, Wave, Rise, Bulge, Fish, Fisheye, Inflate and Squeeze, and the distortions)',
				min: -100, max: 100, presets: [-50, -20, 0, 20, 50],
				get: () => Math.round((spec.depth?.surface ?? 0) * 100), set: v => { if (spec.depth) spec.depth.surface = v / 100; edited('Text Depth', 'text-depth-surface'); },
				step: (v, steps) => v + 5 * steps,
			})] : [],
		],
	}];
}

// How the text stands out of the picture: off, or how near its face is (the rest of it is with what it follows: the bevel in the layer style, the
// bend in the warp)
const newDepth = (): TextDepth => ({on: true, near: 0.5, drop: 0.1, surface: 0.2});
function depthItem(spec: TextSpec, edited: (label: string, key: string) => void): CascadeItem {
	// (off and on again, by a click or the wheel, it is as near as it was)
	const turn = (on: boolean, near = spec.depth?.near ?? 0.5) => {
		const depth = spec.depth ??= newDepth();
		depth.on	= on;
		depth.near	= near;
		edited('Text Depth', 'text-depth');
	};
	const kept = () => Math.max(1, Math.round((spec.depth?.near ?? 0.5) * 100));
	return {
		...valueItem({
			label: 'depth', caption: 'Depth: how near its face is (%), in the depth view and in stereo; click to turn it on or off', min: 1, max: 100, off: true, presets: [25, 50, 75, 100],
			get: () => spec.depth?.on ? kept() : 0,
			set: v => turn(v > 0, v > 0 ? v / 100 : undefined),
			step: (v, steps) => v < 1 ? (steps > 0 ? kept() : 0) : v + 5 * steps,
		}),
		id:		'text-depth',
		active:	() => !!spec.depth?.on,
		select:	() => { turn(!spec.depth?.on); return true; },
	};
}

/** What a text layer's depth has its bevel do (how much less near the edges are), among the layer style's bevel settings, while it has a depth. */
export function textBevelItems(edit: BlocksEdit): CascadeItem[] {
	const depth = () => readText(edit.get())?.depth;
	if (!depth()?.on)
		return [];
	return [valueItem({
		label: 'drop', caption: 'Depth drop: how much less near the edges of the text are than its face (%)', min: -100, max: 100, presets: [-20, 0, 5, 10, 20, 50],
		get: () => Math.round((depth()?.drop ?? 0) * 100),
		set: v => {
			const blocks = edit.get(), d = depth();
			if (blocks && d)
				edit.put({...blocks, Dpth: {key: 'Dpth', version: 16, descriptor: depthSpec.to({...d, drop: v / 100})}}, false);
		},
		step: (v, steps) => v + 5 * steps,
	})];
}

/** A text layer's nearness, as its depth and bevel make it from the pixels it has (none if it has no depth). */
export function textNearnessOf(layer: PixelLayer): DepthPixels | undefined {
	const spec = readText(layer.blocks);
	return spec?.depth?.on ? textNearness(spec, spec.depth, layoutText(spec).area, layer, bevelOf(layer.blocks)) : undefined;
}

// the fonts there are, asked of the extension (which scans them) the first time they are wanted, and again if it could not say: `here` when
// those with files here are known, and `all` when the network's are too
let fontsAsked: {here: Promise<void>, all: Promise<void>} | undefined;
let allListed = false;
function askFonts() {
	if (!fontsAsked) {
		const ask = (local: boolean) => RPC<InstalledFont[]>({command: 'installedFonts', local});
		const all = ask(false).then(fonts => { setInstalledFonts(fonts); allListed = true; }, () => { fontsAsked = undefined; });
		fontsAsked = {here: ask(true).then(fonts => { if (!allListed) setInstalledFonts(fonts); }, () => all), all};
	}
	return fontsAsked;
}

// the families the page's text can use: those the machine has are, others (from the network) are fetched by stylesheets the host names, and
// any it names none for (as a workspace's) it gives as data
const familiesLoaded = new Map<string, Promise<void>>();
function loadFamilies(families: string[]): Promise<void> {
	const wanted = [...new Set(families)].filter(f => !familiesLoaded.has(f));
	if (wanted.length) {
		const done = RPC<({hrefs: string[], faces: {weight: number, italic: boolean}[]} | undefined)[]>({command: 'loadFonts', families: wanted}).then(sheets => Promise.all(sheets.map((sheet, i) => {
			if (!sheet)
				return;
			const family = wanted[i];
			document.head.append(...sheet.hrefs.map(href => createElement('link', {rel: 'stylesheet', href})));
			return Promise.all(sheet.faces.map(async ({weight, italic}) => {
				if (!sheet.hrefs.length) {
					const data = await RPC<ArrayBuffer | undefined>({command: 'fontData', family, bold: weight >= 600, italic, text: ''});
					if (data)
						(document.fonts as any).add(await new window.FontFace(family, data, {weight: `${weight}`, style: italic ? 'italic' : 'normal'}).load());
				}
				await document.fonts.load(`${italic ? 'italic ' : ''}${weight} 16px "${family}"`, 'Abc');
			}));
		}))).then(() => {}, () => {});
		wanted.forEach(f => familiesLoaded.set(f, done));
	}
	return Promise.all(families.map(f => familiesLoaded.get(f))).then(() => {});
}

// the scale of the text's units to the canvas's pixels
const scaleOf = (spec: TextSpec) => Math.hypot(spec.transform[2], spec.transform[3]) || 1;

/** Fonts tried out from a list that stays open: each is shown, but is the text's only when it is kept (and the text goes back to what it was if none is). */
export interface FontTrial { keep: () => void, cancel: () => void }

/** A list of families that is out. */
export interface FontList {
	/** Replaces the families listed (as when more is known of them), says what is happening in the box, and which is the one in use. */
	show:	(families: string[], note?: string, current?: string) => void;
	open:	() => boolean;
	/** Chooses a family, as if from the list. */
	choose:	(family: string) => void;
}

/** Asks for a font to be chosen from a list of families, and tells `choose` which. */
export type FontPicker = (families: string[], current: string, choose: (family: string) => void) => FontList;

// The menu of how the text is set. A change is to all of it (the first of its runs says what the menu shows); `edited` is told of one.
export function textItems(spec: TextSpec, edited: (label: string, key: string) => void, pick: FontPicker): CascadeItem[] {
	const first = (): TextStyle => spec.runs[0].style;
	const all = (change: (s: TextStyle) => void) => { for (const run of spec.runs) change(run.style); };

	const family = () => faceOf(first().font).family;
	const families = () => {
		const names = familyNames();
		return names.includes(family()) ? names : [family(), ...names];
	};
	const face = (family: string) => `<span class="cascade-value" style="font-family:'${family}',sans-serif;font-size:15px">Aa</span>`;
	const set = (face2: Partial<ReturnType<typeof faceOf>>) => all(s => { s.font = postscriptOf({...faceOf(s.font), ...face2}); });

	const font: CascadeItem = {
		face:		() => face(family()),
		caption:	() => `Font: ${family()} (click to choose)`,
		click:		() => {
			const list = pick(families(), family(), chosen => { set({family: chosen}); edited('Text Font', 'text-font'); });
			// (the fonts may not all be known yet: they are listed as they are)
			if (!allListed) {
				const show = (note: string) => { if (list.open()) list.show(families(), note, family()); };
				show('Listing the fonts…');
				const asked = askFonts();
				asked.here.then(() => { if (!allListed) show('Listing more fonts…'); });
				asked.all.then(() => show(installed.length ? 'Find a font' : 'The fonts could not be listed'));
			}
			return true;
		},
	};

	// bold, italic (the font's own), underlined and struck through, together; the item says which it is
	const styles = [
		{caption: 'Bold',			face: icons.bold,		get: () => faceOf(first().font).bold,	set: (v: boolean) => { set({bold: v}); edited('Text Bold', 'text-bold'); }},
		{caption: 'Italic',			face: icons.italic,		get: () => faceOf(first().font).italic,	set: (v: boolean) => { set({italic: v}); edited('Text Italic', 'text-italic'); }},
		{caption: 'Underline',		face: icons.underline,	get: () => first().underline,			set: (v: boolean) => { all(s => { s.underline = v; }); edited('Text Underline', 'text-underline'); }},
		{caption: 'Strikethrough',	face: icons.strike,		get: () => first().strike,				set: (v: boolean) => { all(s => { s.strike = v; }); edited('Text Strikethrough', 'text-strike'); }},
	];
	const style: CascadeItem = {
		id:			'text-style',
		face:		() => svgFace(styles.find(t => t.get())?.face ?? icons.text),
		caption:	() => `Style: ${styles.filter(t => t.get()).map(t => t.caption.toLowerCase()).join(', ') || 'plain'}`,
		children:	() => styles.map(t => toggleItem({caption: t.caption, face: svgFace(t.face), get: t.get, set: t.set})),
	};

	const align = choiceItem({
		caption:	'Alignment',
		get:		() => spec.paras[0]?.justification % 3,
		set:		v => { for (const p of spec.paras) p.justification = v; edited('Text Alignment', 'text-align'); },
	}, [
		{value: 0, face: svgFace(icons.left), caption: 'Left'},
		{value: 2, face: svgFace(icons.centre), caption: 'Centre'},
		{value: 1, face: svgFace(icons.right), caption: 'Right'},
	]);

	return [
		font,
		valueItem({
			label: 'size', caption: 'Size (pixels)', min: 1, max: 2000, presets: [8, 12, 16, 24, 36, 48, 72, 96, 144, 200],
			get: () => first().size * scaleOf(spec), set: v => { all(s => { s.size = v / scaleOf(spec); }); edited('Text Size', 'text-size'); },
			step: multiplicativeStep(), resolution: 0.1, format: v => String(+v.toFixed(1)),
		}),
		style,
		{
			id:			'text-colour',
			face:		() => swatchFace(RGBtoHex(first().colour)),
			caption:	() => `Colour ${RGBtoHex(first().colour)}`,
			children:	() => colourItems('text-colour', () => first().colour, (colour, final) => { all(s => { s.colour = colour; }); edited('Text Colour', final ? 'text-colour-set' : 'text-colour'); }),
		},
		align,
		valueItem({
			label: 'track', caption: 'Tracking (thousandths of an em)', min: -200, max: 1000, presets: [-100, 0, 50, 100, 200, 500],
			get: () => first().tracking, set: v => { all(s => { s.tracking = v; }); edited('Text Tracking', 'text-tracking'); },
			step: (v, steps) => v + 10 * steps,
		}),
		valueItem({
			label: 'lead', caption: 'Line spacing (pixels)', min: 1, max: 4000, presets: [12, 24, 48, 96, 200],
			get: () => (first().leading ?? first().size * spec.autoLeading) * scaleOf(spec),
			set: v => { all(s => { s.leading = v / scaleOf(spec); }); edited('Text Leading', 'text-leading'); },
			step: multiplicativeStep(), resolution: 0.1, format: v => String(+v.toFixed(1)),
		}),
	];
}

//-----------------------------------------------------------------------------
//	changing the runs with the text
//-----------------------------------------------------------------------------

/** The runs of a text, made the runs of the text it has become: an insertion goes into the run before it, and a deletion shortens them. */
function reflowRuns<T extends {length: number}>(runs: T[], before: string, after: string): T[] {
	let p = 0;
	while (p < before.length && p < after.length && before[p] === after[p])
		p++;
	let s = 0;
	while (s < before.length - p && s < after.length - p && before[before.length - 1 - s] === after[after.length - 1 - s])
		s++;
	const delta = after.length - before.length, tail = before.length - s;
	const move = (b: number) => b >= tail ? b + delta : b <= p ? b : p;

	const out: T[] = [];
	let at = 0, end = 0;
	for (const run of runs) {
		end += run.length;
		const to = Math.min(after.length, Math.max(at, move(end)));
		if (to > at)
			out.push({...run, length: to - at});
		at = to;
	}
	if (!out.length)
		out.push({...runs[Math.max(0, runs.length - 1)], length: after.length});
	else if (at < after.length)
		out[out.length - 1] = {...out[out.length - 1], length: out[out.length - 1].length + after.length - at};
	return out;
}

/** The paragraphs of a text: one for each that ends with a '\r', with the settings of the one the file had in that place. */
function reflowParas(paras: TextPara[], before: string, after: string): TextPara[] {
	const ends = (t: string) => { const e: number[] = []; for (let i = 0; i < t.length; i++) if (t[i] === '\r') e.push(i + 1); if (!e.length || e[e.length - 1] < t.length) e.push(t.length); return e; };
	const old = paras.length ? paras : [{length: before.length, justification: 0}];
	return ends(after).map((end, i, all) => ({...old[Math.min(i, old.length - 1)], length: end - (all[i - 1] ?? 0)}));
}

export function newTextLayer(name: string, text: string, at: float2, size: number, like?: psd.LayerBlocks): PixelLayer {
	const blocks	= newTextBlocks(text, at, defaultStyle('ArialMT', size, {r: 0, g: 0, b: 0}), 0, like);
	const spec		= readText(blocks)!;

	return {kind: 'text',
		name,
		opacity:	1,
		visible:	true,
		blend:		'norm',
		blocks,
		...textPixels(spec),
	}
}

/** A text layer's blocks with no text in them (it is the pixels it has). */
export function withoutText(blocks: psd.LayerBlocks): psd.LayerBlocks {
	const {TySh, Dpth, Prsp, ...rest} = blocks;
	return rest;
}

/** A text layer made into a shape: its letters' outlines (which the extension draws, as it has the fonts) are the vector mask, and the text's
 *  colour the fill; the text itself is gone. Undefined if it is not text, or its outlines could not be read. */
export async function textAsShape(layer: PixelLayer, stack: {width: number, height: number}): Promise<{kind: 'shape', blocks?: psd.LayerBlocks} & PlacedPixels<4> | undefined> {
	const blocks = layer.blocks, spec = readText(blocks);
	if (!blocks || !spec)
		return;
	const layout = layoutText(spec);
	const {runs, colour} = glyphRuns(spec, layout.lines);
	const {curve} = await RPC<{curve: curveVertex[], missing: number}>({command: 'glyphOutlines', runs});
	if (!curve.length) {
		postMessage({command: 'error', message: 'The outlines of this text could not be read from its fonts.'});
		return;
	}
	const made = {...layer, kind: 'shape' as const, blocks: shapeBlocks(blocks, textCurve(spec, layout.area, curve), colour ?? {r: 0, g: 0, b: 0}, stack.width, stack.height)};
	// (the session writes the fill and path as the shape editor does; the pixels are what they paint)
	const written = openShape(made, stack)?.state().blocks, pixels = shapePixels(written, stack);
	return pixels && {kind: 'shape' as const, blocks: written, ...pixels};
}

/** A text layer carried as the picture is (by the transform tool): its text is carried, and set again, so it is crisp, not warped pixels. A transform
 *  of the whole canvas (even with perspective) is carried by the text's own transform and perspective; a warp, as in Photoshop, makes the text
 *  into pixels, the warped ones (which the layer has been given). The layer as it is if it is not text. */
export function carryText(layer: PixelLayer, carry: Carry, width: number, height: number): PixelLayer {
	const spec = layer.kind === 'text' ? readText(layer.blocks) : undefined;
	if (!spec || !layer.blocks)
		return layer;

	const layout = layoutText(spec);
	if (carry instanceof Warp || !composeText(spec, carry, layout.area))
		return {...layer, kind: 'image', blocks: withoutText(layer.blocks)};
	return {...layer, ...textPixels(spec, layer.blocks, layout), blocks: withText(layer.blocks, spec)};
}

/** The text's transform and perspective (as the rows of a 3x3 matrix, a point of the text on the left) followed by a homography of the canvas.
 *  False, with the text as it was, if that puts part of the text's extent behind the horizon. */
function composeText(spec: TextSpec, m: Exclude<Carry, Warp>, area: float2.extent): boolean {
	const [a, b, c, d, e, f] = spec.transform, [g, h] = spec.perspective ?? [0, 0];
	const S = [[a, b, g], [c, d, h], [e, f, 1]], M = [[m.x.x, m.x.y, m.x.z], [m.y.x, m.y.y, m.y.z], [m.z.x, m.z.y, m.z.z]];
	const N = S.map(row => [0, 1, 2].map(j => row[0] * M[0][j] + row[1] * M[1][j] + row[2] * M[2][j]));
	const w = N[2][2];
	if (!isFinite(w) || Math.abs(w) < 1e-12)
		return false;
	const T = N.map(row => row.map(v => v / w));
	// (the divisor positive all over the extent: it is a plane, so its corners say)
	if (![area.min, area.max, float2(area.min.x, area.max.y), float2(area.max.x, area.min.y)].every(p => T[0][2] * p.x + T[1][2] * p.y + 1 > 1e-3))
		return false;
	spec.transform		= [T[0][0], T[0][1], T[1][0], T[1][1], T[2][0], T[2][1]];
	spec.perspective	= Math.abs(T[0][2]) < 1e-12 && Math.abs(T[1][2]) < 1e-12 ? undefined : [T[0][2], T[1][2]];
	return true;
}

// SVG helpers
const at		= (p: float2) => `${p.x.toFixed(1)} ${p.y.toFixed(1)}`;
const spaced	= (x0: number, x1: number, n: number) => Array.from({length: n + 1}, (_, k) => x0 + (x1 - x0) * k / n);
const along		= (p: float2[]) => p.slice(1).map(q => 'L' + at(q)).join('');
const bezier	= (p: float2[]) => {	// (the cubic through the four points)
	const c1 = p[0].scale(-5 / 6).add(p[1].scale(18 / 6)).add(p[2].scale(-9 / 6)).add(p[3].scale(2 / 6));
	const c2 = p[0].scale(2 / 6).add(p[1].scale(-9 / 6)).add(p[2].scale(18 / 6)).add(p[3].scale(-5 / 6));
	return `C${at(c1)} ${at(c2)} ${at(p[3])}`;
};


// The editor of the current layer's text, over the picture in place of the tools while it has some (`open`).
export class TextEditor {
	private picture?:	LayeredMode;
	// while it has text to edit: the text's layer, the blocks it was read from (or that an edit last made), and the text as it is being changed,
	// which is ahead of the layer's until an edit makes it the layer's
	layer!:				PixelLayer;
	blocks!:			psd.LayerBlocks;
	private spec?:		TextSpec;
	private readonly host:	HTMLElement;
	private readonly frame:	HTMLElement;
	private readonly input:	HTMLTextAreaElement;
	private readonly handle: HTMLElement;
	// the caret and the selection, drawn where the text is (carried as it is, by its transform and warp): the box's own are not shown, and a
	// press in it is placed on the text as it is drawn
	private readonly marks:	SVGSVGElement;
	private readonly caret:	SVGPathElement;
	private readonly chosen: SVGPathElement;
	private laid?:		{layout: Layout, stops: number[][], map: (p: float2) => float2};
	private hidden		= false;		// something over it has the picture (a transform): it is out of the way
	private boxed		= true;			// its box is over the picture (not in the depth view, where the picture is not flat: there it is only its menu)
	private off?:		InputLayer;		// it has the picture while it has text: how it gives it back

	constructor(private canvas: HTMLCanvasElement) {
		const parent = canvas.parentElement!;
		this.host	= createElement('div', {className: 'textedit-host', style: {position: 'absolute', inset: '0', display: 'none', pointerEvents: 'none', overflow: 'hidden'}});
		this.frame	= createElement('div', {className: 'textedit-frame', style: {position: 'absolute', outline: '1px dashed rgba(128,128,128,0.9)', pointerEvents: 'none'}});
		this.input	= createElement('textarea', {
			className:	'textedit-input',
			spellcheck:	false,
			style: {
				position: 'absolute', inset: '0', margin: '0', padding: '0', border: '0', background: 'transparent', opacity: '0',
				resize: 'none', overflow: 'hidden', whiteSpace: 'pre', outline: 'none', pointerEvents: 'auto', boxSizing: 'border-box',
			},
		}) as HTMLTextAreaElement;
		this.handle	= createElement('div', {className: 'textedit-handle', title: 'Move the text', style: {
			position: 'absolute', width: '10px', height: '10px', left: '-12px', top: '-12px', background: 'rgba(128,128,128,0.9)', cursor: 'move', pointerEvents: 'auto',
		}});
		const svg = (tag: string, attrs: Record<string, string>) => {
			const e = document.createElementNS('http://www.w3.org/2000/svg', tag);
			for (const [k, v] of Object.entries(attrs))
				e.setAttribute(k, v);
			return e;
		};
		this.marks	= svg('svg', {class: 'textedit-marks', style: 'position:absolute;left:0;top:0;width:100%;height:100%;overflow:visible;pointer-events:none'}) as SVGSVGElement;
		this.chosen	= svg('path', {fill: 'rgba(51,144,255,0.35)'}) as SVGPathElement;
		this.caret	= svg('path', {fill: 'none', stroke: '#888', 'stroke-width': '1.5'}) as SVGPathElement;
		this.marks.append(this.chosen, this.caret);
		this.frame.append(this.input, this.handle);
		this.host.append(this.marks, this.frame);
		parent.append(this.host);

		// (the box is part of the picture: the pointer there is the picture's stack's, which keeps the presses it does not take for the box
		// (hold), and a press something over the box takes, as a guide's strip does, neither focuses it nor selects in it)
		const stack = Input.on(canvas);
		stack.include(this.input);
		this.input.addEventListener('mousedown', e => {
			e.preventDefault();			// (the box's text is not where it is drawn: a press is placed here)
			if (!stack.dragging && e.button === 0)
				this.press(e);
		});
		this.input.addEventListener('input', () => this.typed());
		this.input.addEventListener('keydown', e => {
			e.stopPropagation();		// (the keys are the text's)
			if (e.key === 'Escape')
				this.input.blur();
			else if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.altKey && !e.metaKey && !e.ctrlKey && this.lineStep(e.key === 'ArrowUp' ? -1 : 1, e.shiftKey))
				e.preventDefault();
		});
		const marks = () => this.drawMarks();
		this.input.addEventListener('focus', marks);
		this.input.addEventListener('blur', marks);
		this.input.addEventListener('select', marks);
		this.input.addEventListener('keyup', marks);
		document.addEventListener('selectionchange', marks);
		this.handle.addEventListener('pointerdown', e => this.carry(e));
	}

	static layerMenu(picture: LayeredMode, layer: PixelLayer): CascadeItem[] {
		return [
			opItem(svgFace('<path d="M3 3h4v4H3zM9 3h4v4H9zM3 9h4v4H3zM9 9h4v4H9z"/>'), 'Rasterize text: make it pixels, which can no longer be edited as text', () => {
				if (layer.blocks)
					picture.replace(layer, 'Rasterize Text', {kind: 'image', blocks: withoutText(layer.blocks)});
			}),
			opItem(svgFace('<path d="M2.5 13.5L8 2.5l5.5 11M4.5 9.5h7"/>'), 'Convert text to shape: make its letters a vector shape, which can no longer be edited as text', () => {
				const blocks = layer.blocks;
				textAsShape(layer, picture.stack).then(after => {
					if (after && layer.blocks === blocks && picture.stack.layers.includes(layer))		// (not if it was changed while the fonts were being read)
						picture.replace(layer, 'Convert Text to Shape', after);
				});
			})
		];
	}

	/** The families to choose a font from, as a list over the picture with a box to narrow it by name; each is drawn in its own font. */
	pick = (families: string[], current: string, choose: (family: string) => void, trial?: FontTrial): FontList => {
		this.closePicker?.();
		const panel		= createElement('div', {className: 'textedit-picker', style: {
			position: 'absolute', left: '64px', top: '40px', width: '260px', maxHeight: '60%', display: 'flex', flexDirection: 'column', pointerEvents: 'auto',
			background: 'var(--vscode-editorWidget-background, #252526)', color: 'var(--vscode-editorWidget-foreground, #ccc)',
			border: '1px solid var(--vscode-editorWidget-border, #454545)', boxShadow: '0 2px 8px rgba(0,0,0,0.5)', zIndex: '10',
		}});
		const filter	= createElement('input', {type: 'text', placeholder: 'Find a font', spellcheck: false, style: {margin: '6px', padding: '3px 6px', font: 'inherit'}}) as HTMLInputElement;
		const list		= createElement('div', {style: {overflowY: 'auto', flex: '1'}});
		panel.append(filter);
		// (choosing, not trying fonts found: the font most like the text's own pixels can be looked for, or one be made from them)
		if (!trial) {
			const command = (className: string, icon: string, caption: string, title: string, run: () => void) => {
				const row = createElement('div', {className, title, style: {padding: '3px 10px', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '6px', opacity: '0.85'}});
				row.innerHTML = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2">${icon}</svg><span>${caption}</span>`;
				row.addEventListener('pointerdown', e => { e.preventDefault(); run(); });
				panel.append(row);
			};
			command('textedit-match', icons.match, 'Find a matching font', 'Look through the fonts for the one that looks most like the text\'s own pixels, and list them best first', () => this.matchFont());
			command('textedit-make', icons.make, 'Make a font from these letters', 'Trace the letters of the text\'s own pixels, and make a font of them with the other characters written in their style (with an AI model)', () => this.makeFont());
			list.style.borderTop = '1px solid var(--vscode-editorWidget-border, #454545)';
		}
		panel.append(list);
		this.host.append(panel);

		let shown: string[] = [], at = 0, tried = false, cancelled = false;
		const rows: HTMLElement[] = [];
		const mark = (scroll = true) => {
			rows.forEach((r, i) => { r.style.background = i === at ? 'var(--vscode-list-activeSelectionBackground, #094771)' : ''; });
			if (scroll)
				rows[at]?.scrollIntoView({block: 'nearest'});
		};
		// A row is made once, and kept: it is drawn in its own font when it is first seen (a family from Google is fetched for it), and is not
		// made again each time the list changes, which would show it in the plain font again.
		const rowFamily = new Map<Element, string>(), made = new Map<string, HTMLElement>();
		const seen = new IntersectionObserver(entries => {
			for (const e of entries) {
				const family = rowFamily.get(e.target);
				if (e.isIntersecting && family) {
					seen.unobserve(e.target);
					loadFamilies([family]).then(() => { ((e.target as HTMLElement).firstElementChild as HTMLElement).style.fontFamily = `"${family}", sans-serif`; });
				}
			}
		}, {root: list});
		const rowOf = (family: string) => {
			let row = made.get(family);
			if (!row) {
				const source = sourceOf(family);
				row = createElement('div', {title: source ? `${family} (${source})` : family, style: {padding: '3px 10px', cursor: 'pointer', display: 'flex', alignItems: 'baseline', gap: '8px'}});
				row.append(
					createElement('span', {textContent: family, style: {flex: '1', minWidth: '0', fontSize: '16px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis'}}),
					...(source ? [createElement('span', {textContent: source, style: {fontSize: '10px', opacity: '0.6', flex: 'none'}})] : []));
				seen.observe(row);
				rowFamily.set(row, family);
				row.addEventListener('pointerdown', e => { e.preventDefault(); pickFamily(family); });
				row.addEventListener('dblclick', () => pickFamily(family, true));		// (a font tried is kept)
				made.set(family, row);
			}
			return row;
		};
		// (`scroll`: the list is where it was, unless what is shown has been narrowed by the box)
		const fill = (scroll = true) => {
			const words = filter.value.toLowerCase().split(/\s+/).filter(w => w);
			const top = list.scrollTop;
			shown = families.filter(f => words.every(w => f.toLowerCase().includes(w)));
			at = Math.max(0, shown.indexOf(current));
			rows.length = 0;
			rows.push(...shown.map(rowOf));
			list.replaceChildren(...rows);
			list.scrollTop = scroll ? top : 0;
			mark(scroll && !top);
		};
		const close = () => {
			seen.disconnect();
			document.removeEventListener('pointerdown', outside, true);
			panel.remove();
			this.closePicker = undefined;
		};
		const pickFamily = (family: string, keep = false) => {
			if (!trial)
				close();
			else
				tried = true;
			return loadFamilies([family]).then(() => {
				if (cancelled)
					return;
				choose(family);
				if (trial) {		// (more can be tried: the one in use is marked)
					current = family;
					at = Math.max(0, shown.indexOf(family));
					mark(false);
					if (keep) {
						close();
						trial.keep();
					}
				}
			});
		};
		// (with fonts being tried, leaving the list any way but choosing one puts back the font the text had)
		const cancel = () => { cancelled = true; close(); if (tried) trial?.cancel(); };
		const outside = (e: PointerEvent) => { if (!panel.contains(e.target as Node)) cancel(); };
		this.closePicker = close;
		document.addEventListener('pointerdown', outside, true);

		filter.addEventListener('input', () => fill(false));
		filter.addEventListener('keydown', e => {
			e.stopPropagation();
			if (e.key === 'Escape')			cancel();
			else if (e.key === 'Enter')		{ if (shown[at]) pickFamily(shown[at], true); }
			else if (e.key === 'ArrowDown')	{ at = Math.min(shown.length - 1, at + 1); mark(); }
			else if (e.key === 'ArrowUp')	{ at = Math.max(0, at - 1); mark(); }
			else return;
			e.preventDefault();
		});
		fill();
		filter.focus();
		return {
			show:	(now, note, using) => { families = now; current = using ?? current; if (note !== undefined) filter.placeholder = note; fill(); if (using) mark(); },
			open:	() => this.closePicker === close,
			choose:	family => { pickFamily(family); },
		};
	};
	private closePicker?: () => void;

	/** A list of fonts to try on the text, and what it needs to find them by the layer's own pixels (as the file had them). */
	private tryFonts() {
		const spec = this.spec, layer = this.layer;
		if (!spec || !spec.runs.length)
			return;
		// (a search sets a copy of the text, which the fonts tried on the layer do not change)
		const original = spec.runs.map(r => r.style.font);
		const copy: TextSpec = {...spec, runs: spec.runs.map(r => ({...r, style: {...r.style}}))};
		// (a font tried is shown, and the layer, with the pixels the file had, is changed only by the one that is kept)
		const picker = this.pick([], faceOf(spec.runs[0].style.font).family, chosen => {
			for (const run of spec.runs)
				run.style.font = postscriptOf({...faceOf(run.style.font), family: chosen});
			this.picture?.previewEdit();
			this.draw();
		}, {
			keep:	() => this.edited('Text Font', 'text-font'),
			cancel:	() => {
				spec.runs.forEach((r, i) => { r.style.font = original[i]; });
				this.picture?.endPreview();
				this.draw();
			},
		});
		return {copy, layer, picker, stopped: () => !picker.open()};
	}

	/** Looks through the fonts for the one whose letters are most like the layer's, and lists them best first. */
	private matchFont() {
		const t = this.tryFonts();
		t?.picker.show([], 'Looking for a match…');
		if (t)
			matchFonts(t.copy, t.layer, (ranked, note) => t.picker.show(ranked, note), t.stopped);
	}

	/** Makes a font from the layer's letters, and tries it on the text: it is one of the fonts there are, whether the text keeps it or not. */
	private async makeFont() {
		const t = this.tryFonts();
		if (!t)
			return;
		try {
			const made = await makeFont(t.copy, t.layer, note => t.picker.show([], note), t.stopped);
			if (made && !t.stopped()) {
				t.picker.show([made.family, ...familyNames().filter(f => f !== made.family)], 'Enter keeps it, Escape does not', made.family);
				t.picker.choose(made.family);
			}
		} catch (e) {
			t.picker.show([], (e as Error).message);
		}
	}

	// The editor has the picture while it has text, over the tools (which are put away), and is put out of the way while something over it
	// (a transform) has it. (Its box and handle take their own pointer and keys.)
	private hold(on: boolean) {
		if (on && !this.off) {
			this.off = Input.on(this.canvas).add({
				holds:		true,
				press:		e => e.target === this.input || undefined,		// (the box's own: a caret placed, or text selected)
				hover:		e => e.target === this.input ? 'text' : undefined,
				covered:	by => {
					this.hidden = by !== undefined;
					this.host.style.display = this.hidden ? 'none' : '';
					if (this.hidden)
						this.closePicker?.();
				},
			}, Place.editor);
		} else if (!on && this.off) {
			this.off.remove();
			this.off	= undefined;
			this.hidden	= false;
		}
	}

	/** The text of a layer to edit over the picture: what it says and how it is set, and where it is. Each edit writes the settings in the layer's
	 *  text block and makes the text again as its pixels. With no layer, or one that is not text (or text this cannot read), the editor goes.
	 *  This, if it has text to edit. Without `boxed`, only its menu: see box. */
	open(picture?: LayeredMode, layer?: PixelLayer, focus = false, boxed = true) {
		const blocks = picture && layer?.kind === 'text' ? layer.blocks : undefined;
		this.spec		= readText(blocks);
		this.picture	= this.spec && picture;
		this.closePicker?.();
		this.box(boxed);
		if (!this.spec || !layer || !blocks)
			return undefined;
		this.layer	= layer;
		this.blocks	= blocks;
		const spec = this.spec;
		const asked = askFonts(), draw = () => { if (this.spec === spec) this.draw(); };
		asked.here.then(draw);
		asked.all.then(() => loadFamilies(spec.runs.map(r => faceOf(r.style.font).family))).then(draw);
		this.input.value = this.spec.text.replace(/\r$/, '').replace(/[\r\u0003]/g, '\n');
		this.draw();
		if (focus && boxed) {
			this.input.focus();
			this.input.select();
		}
		return this;
	}

	/** Its box over the picture (which has the pointer while it has text), or put away, the text still edited by its menu (in the depth view, where the
	 *  picture is not flat, and the pointer turns the view). */
	box(on: boolean) {
		this.boxed = on;
		this.hold(!!this.spec && on);
		this.host.style.display = this.spec && on && !this.hidden ? '' : 'none';
		if (!on)
			this.input.blur();
	}

	/** Whether this has the layer's text as the layer has it now (if not, as after an undo, it is to be opened again). */
	has(layer?: PixelLayer) {
		return !!this.spec && this.layer === layer && this.blocks === layer.blocks;
	}

	/** The text as it is being changed, made as the layer's pixels and blocks. */
	state(): ShapeState {
		const spec = this.spec!;
		return {...textPixels(spec, this.layer.blocks), blocks: withText(this.layer.blocks!, spec)};
	}

	// an edit from a menu is the layer's at once
	private edited = (label: string, key: string) => {
		this.picture?.commitEdit(label, key);
		this.draw();
	};

	/** The menu of how the text is set, and the text's warp, which is in the transform menu. */
	items() {
		return this.spec ? [...textItems(this.spec, this.edited, this.pick), depthItem(this.spec, this.edited)] : [];
	}
	warpItems() {
		return this.spec ? warpItems(this.spec, this.edited) : [];
	}

	// what is in the box is the layer's text
	private typed() {
		const spec = this.spec;
		if (!spec)
			return;
		const after = this.input.value.replace(/\n/g, '\r') + '\r';
		spec.runs	= reflowRuns(spec.runs, spec.text, after);
		spec.paras	= reflowParas(spec.paras, spec.text, after);
		spec.text	= after;
		this.picture?.commitEdit('Edit Text', 'text');
		this.draw();
	}

	// the text carried about by its handle
	private carry(e: PointerEvent) {
		const spec = this.spec, picture = this.picture;
		if (!spec || !picture || e.button !== 0)
			return;
		e.preventDefault();
		e.stopPropagation();
		const k = this.canvas.getBoundingClientRect().width / this.canvas.width, scale = picture.pan.scale * k;
		const from = {x: e.clientX, y: e.clientY, transform: spec.transform.slice()};
		this.handle.setPointerCapture(e.pointerId);
		const move = (m: PointerEvent) => {
			spec.transform = from.transform.slice();
			shiftText(spec, (m.clientX - from.x) / scale, (m.clientY - from.y) / scale);
			picture.commitEdit('Move Text', 'text-move');
			this.draw();
		};
		const end = () => {
			this.handle.removeEventListener('pointermove', move);
			this.handle.removeEventListener('pointerup', end);
			this.handle.removeEventListener('pointercancel', end);
		};
		this.handle.addEventListener('pointermove', move);
		this.handle.addEventListener('pointerup', end);
		this.handle.addEventListener('pointercancel', end);
	}

	// the box over the text, as the picture is seen
	draw() {
		const spec = this.spec, picture = this.picture;
		if (!spec || !picture || !this.boxed)
			return;
		// (the canvas's pixels are in the window's: client = pixel * s + t)
		const pan = picture.pan, r = this.host.getBoundingClientRect(), c = this.canvas.getBoundingClientRect(), k = c.width / this.canvas.width;
		const s = pan.scale * k, tx = c.left + pan.offset.x * k - r.left, ty = c.top + pan.offset.y * k - r.top;

		const layout = layoutText(spec), box = textBox(spec, layout.area);
		const style = spec.runs[0].style, size = style.size * scaleOf(spec) * s;
		const pad = 4;
		const width = Math.max(box.max.x - box.min.x, style.size * scaleOf(spec)) * s + pad * 2, height = Math.max(box.max.y - box.min.y, style.size * scaleOf(spec)) * s + pad * 2;
		const f = this.frame.style;
		f.left		= `${box.min.x * s + tx - pad}px`;
		f.top		= `${box.min.y * s + ty - pad}px`;
		f.width		= `${width}px`;
		f.height	= `${height}px`;

		const i = this.input.style;
		i.font			= cssFont(style, scaleOf(spec) * s);
		i.padding		= `${pad}px`;
		i.lineHeight	= `${(style.leading ?? style.size * spec.autoLeading) * style.vscale * scaleOf(spec) * s}px`;
		i.textAlign		= ['left', 'right', 'center'][(spec.paras[0]?.justification ?? 0) % 3];
		i.letterSpacing	= `${style.tracking / 1000 * size}px`;

		this.laid = {layout, stops: layout.lines.map(caretStops), map: (map => (p: float2) => map(p).scale(s).add(float2(tx, ty)))(textMap(spec, layout.area))};
		this.drawMarks();
	}

	// the caret, or the selection, where the text is drawn (in the host's pixels), while the box has the focus
	private drawMarks() {
		const laid = this.laid, focused = !!this.spec && document.activeElement === this.input;
		let caret = '', chosen = '';
		if (laid && focused) {
			const {layout: {lines}, stops, map} = laid, {selectionStart: from, selectionEnd: to} = this.input;
			const bent = !!textWarp(this.spec!);
			// a line's band from x0 to x1 (along a warp, in steps), or, with x0 = x1, the caret
			const band = (line: Line, x0: number, x1: number) => {
				const y0	= line.baseline - line.size * 0.9, y1 = line.baseline + line.size * 0.25;
				const move	= `M${at(map(float2(x0, y0)))}`;

				if (x0 === x1) {
					return move + bezier(spaced(y0, y1, 3).map(y => map(float2(x0, y))));
				} else {
					const xs = spaced(x0, x1, bent ? Math.min(64, Math.max(1, Math.ceil(Math.abs(x1 - x0) / (line.size / 4)))) : 1);
					return move + along(xs.map(x => map(float2(x, y0))))
						+ bezier(spaced(y0, y1, 3).map(y => map(float2(x1, y))))
						+ along(xs.reverse().map(x => map(float2(x, y1))))
						+ bezier(spaced(y1, y0, 3).map(y => map(float2(x0, y))))
						+ 'Z';
				}
			};
			if (from === to) {
				const c = caretAt(lines, stops, from);
				if (c)
					caret = band(c.line, c.x, c.x);
			} else {
				lines.forEach((line, i) => {
					const a = Math.max(from, line.start), b = Math.min(to, line.end);
					if (a < b || a === b && from <= line.end && to > line.end)		// (a line's end chosen, if the selection goes past it)
						chosen += band(line, stops[i][a - line.start], a < b ? stops[i][b - line.start] : stops[i][a - line.start] + line.size * 0.25);
				});
			}
		}
		this.caret.setAttribute('d', caret);
		this.chosen.setAttribute('d', chosen);
		this.caret.getAnimations().forEach(a => a.cancel());
		if (caret)		// (it shows at once where it has gone, then blinks)
			this.caret.animate([{opacity: 1}, {opacity: 1, offset: 0.5}, {opacity: 0, offset: 0.5}, {opacity: 0}], {duration: 1060, iterations: Infinity});
	}

	// where in the text a point of the window is nearest to (as the text is drawn)
	private indexAt(clientX: number, clientY: number) {
		const laid = this.laid;
		if (!laid)
			return 0;
		const r = this.host.getBoundingClientRect(), q = float2(clientX - r.left, clientY - r.top);
		let best = 0, far = Infinity;
		laid.layout.lines.forEach((line, i) => {
			const top = line.baseline - line.size * 0.9, bottom = line.baseline + line.size * 0.25;
			laid.stops[i].forEach((x, k) => {
				// (the distance from the caret there, as a segment)
				const a = laid.map(float2(x, top)), b = laid.map(float2(x, bottom)), ab = b.sub(a);
				const t = Math.max(0, Math.min(1, q.sub(a).dot(ab) / (ab.lensq() || 1)));
				const d = q.sub(a.add(ab.scale(t))).lensq();
				if (d < far) {
					far = d;
					best = line.start + k;
				}
			});
		});
		return best;
	}

	// a press in the box: the caret put where it is on the text (from the selection's anchor, with shift), and the selection dragged out; twice
	// is a word, three times a line
	private press(e: MouseEvent) {
		const input = this.input, text = input.value;
		input.focus({preventScroll: true});
		const anchor = e.shiftKey ? (input.selectionDirection === 'backward' ? input.selectionEnd : input.selectionStart) : this.indexAt(e.clientX, e.clientY);
		const span = (at: number): [number, number] => {
			if (e.detail === 2) {
				const word = /[\p{L}\p{N}_']/u, side = word.test(text[at] ?? '') || !word.test(text[at - 1] ?? '') ? at : at - 1;
				const like = (c: string | undefined) => c !== undefined && c !== '\n' && word.test(c) === word.test(text[side] ?? '');
				let a = side, b = side;
				while (like(text[a - 1])) a--;
				while (like(text[b])) b++;
				return [a, Math.max(b, a)];
			}
			if (e.detail >= 3) {
				const a = text.lastIndexOf('\n', at - 1) + 1, b = text.indexOf('\n', at);
				return [a, b < 0 ? text.length : b];
			}
			return [at, at];
		};
		const [a0, b0] = span(anchor);
		const choose = (at: number) => {
			const [a, b] = span(at);
			if (a < a0)
				input.setSelectionRange(a, b0, 'backward');
			else
				input.setSelectionRange(a0, Math.max(b, b0), 'forward');
			this.drawMarks();
		};
		choose(e.shiftKey ? this.indexAt(e.clientX, e.clientY) : anchor);
		const move = (m: MouseEvent) => choose(this.indexAt(m.clientX, m.clientY));
		const up = () => {
			window.removeEventListener('mousemove', move, true);
			window.removeEventListener('mouseup', up, true);
		};
		window.addEventListener('mousemove', move, true);
		window.addEventListener('mouseup', up, true);
	}

	// the caret moved a line up or down the text as it is laid out (as near across as it was), not the box's (which does not wrap as the text does)
	private lineStep(by: number, extend: boolean) {
		const laid = this.laid, input = this.input;
		if (!laid)
			return false;
		const {layout: {lines}, stops} = laid;
		const backward = input.selectionDirection === 'backward';
		const head = backward ? input.selectionStart : input.selectionEnd, tail = backward ? input.selectionEnd : input.selectionStart;
		const c = caretAt(lines, stops, head), i = c ? lines.indexOf(c.line) + by : -1;
		let to = by < 0 ? 0 : input.value.length;		// (past the first line or the last, its end)
		if (c && i >= 0 && i < lines.length) {
			const xs = stops[i];
			let k = 0;
			xs.forEach((x, j) => { if (Math.abs(x - c.x) < Math.abs(xs[k] - c.x)) k = j; });
			to = lines[i].start + k;
		}
		if (extend)
			input.setSelectionRange(Math.min(to, tail), Math.max(to, tail), to < tail ? 'backward' : 'forward');
		else
			input.setSelectionRange(to, to);
		this.drawMarks();
		return true;
	}
}

//=============================================================================
//	rendering
//=============================================================================

// A text layer's text drawn as pixels (a canvas's own text, so with the fonts the page has), from the description psdtext.ts makes of the
// layer: broken into lines (at the paragraphs' ends, and at the box's edge for text in one), set by the paragraphs' alignment, and drawn
// in the layer's transform. The file's own picture of it was made by Photoshop's, which this only comes near.

//-----------------------------------------------------------------------------
//	fonts
//-----------------------------------------------------------------------------

// The fonts the machine has, from the extension (which scans them): a PSD names a font by its PostScript name, which only these say
// for certain. Until they are known (or if they cannot be), a name is taken apart by the way fonts are usually named.
export interface InstalledFont { family: string, style: string, postscript: string, source?: string }
let installed: InstalledFont[] = [];
const slanted = (style: string) => /italic|oblique/i.test(style), weighty = (style: string) => /bold|black|heavy/i.test(style) && !/semi|demi/i.test(style);

export function setInstalledFonts(fonts: InstalledFont[]) { installed = fonts; }

/** The families there are to choose from. */
/** Where a family comes from (System, Google...), as the host names its source. */
export const sourceOf = (family: string) => installed.find(f => f.family === family)?.source;

export const familyNames = () => [...new Set(installed.map(f => f.family))].sort((a, b) => a.localeCompare(b));

export interface FontFace { family: string, bold: boolean, italic: boolean }

/** The family and slant a PostScript name is for. */
export function faceOf(postscript: string): FontFace {
	const known = installed.find(f => f.postscript === postscript);
	if (known)
		return {family: known.family, bold: weighty(known.style), italic: slanted(known.style)};
	const [name, style = ''] = postscript.split('-');
	const family = name.replace(/(PS)?MT$/, '').replace(/PS$/, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2');
	return {family, bold: weighty(style), italic: slanted(style)};
}

/** The PostScript name of a family in a weight and slant: the installed font that is it, or the name such a font would have. */
export function postscriptOf({family, bold, italic}: FontFace): string {
	const styles = installed.filter(f => f.family === family);
	const exact = styles.find(f => weighty(f.style) === bold && slanted(f.style) === italic && !/semi|demi|light|thin|medium|condensed|narrow/i.test(f.style));
	// (a font made here is only in the style of the text it was made from)
	const known = exact ?? styles.find(f => f.source === 'Made' && !bold && !italic);
	if (known)
		return known.postscript;
	const name = family.replace(/\s+/g, '');
	return bold || italic ? `${name}-${bold ? 'Bold' : ''}${italic ? 'Italic' : ''}` : name;
}

// the family every style is drawn in, while a candidate for matching a font is being tried
let forcedFamily: string | undefined;

/** The CSS font for a style (its size in the text's units: `scale` is the pixels of one). */
export function cssFont(style: TextStyle, scale = 1) {
	const face = faceOf(style.font);
	const bold = face.bold || style.bold, italic = face.italic || style.italic;
	const weight = style.bold || /bold|black|heavy/i.test(style.font.split('-')[1] ?? '') && !/semi|demi/i.test(style.font) ? (/black|heavy/i.test(style.font) ? 900 : 700)
		: /semibold|demi/i.test(style.font) ? 600 : /light/i.test(style.font) ? 300 : face.bold || bold ? 700 : 400;
	return `${italic ? 'italic ' : ''}${weight} ${style.size * scale}px "${forcedFamily ?? face.family}", sans-serif`;
}

//-----------------------------------------------------------------------------
//	layout
//-----------------------------------------------------------------------------

interface Piece { text: string, style: TextStyle, width: number }
interface Line {
	pieces:		Piece[];
	width:		number;
	baseline:	number;		// below the text's origin (for a line of text in a box, which is the box's top, the first line's is its ascent)
	left:		number;		// where the line starts across, from the alignment
	start:		number;		// where its characters are in the text (end: after its last, not counting the paragraph's end)
	end:		number;
	size:		number;		// the height of its biggest letters (of the style there, if it has none)
}
interface Layout {
	lines:		Line[];
	area:		float2.extent;		// the extent of the text, in its own units
}

let measurer: CanvasRenderingContext2D | undefined;
const measuring = () => measurer ??= createElement('canvas').getContext('2d')!;

function setFont(ctx: CanvasRenderingContext2D, style: TextStyle) {
	ctx.font = cssFont(style);
	ctx.letterSpacing = `${style.tracking / 1000 * style.size}px`;
}

const widthOf = (ctx: CanvasRenderingContext2D, text: string, style: TextStyle) => {
	setFont(ctx, style);
	return ctx.measureText(text).width * style.hscale;
};

/** The text broken into lines and put in place, in the text's own units. */
function layoutText(spec: TextSpec): Layout {
	const ctx = measuring();

	// what style is at a place in the text
	const styleAt = (at: number) => {
		let end = 0;
		for (const run of spec.runs) {
			end += run.length;
			if (at < end)
				return run.style;
		}
		return spec.runs[spec.runs.length - 1].style;
	};
	const justificationAt = (at: number) => {
		let end = 0;
		for (const para of spec.paras) {
			end += para.length;
			if (at < end)
				return para.justification;
		}
		return spec.paras[spec.paras.length - 1]?.justification ?? 0;
	};
	const leadingOf = (style: TextStyle) => (style.leading ?? style.size * spec.autoLeading) * style.vscale;

	const lines: Line[] = [];
	const boxWidth = spec.box?.width;
	let y = 0, first = true;

	let start = 0;
	for (const paragraph of spec.text.split(/(?<=[\r\n\u0003])/)) {
		const body = paragraph.replace(/[\r\n\u0003]$/, '');

		// the words, each of pieces which are a run's part of it
		const words: Piece[][] = [];
		for (let i = 0; i < body.length;) {
			let j = i;
			while (j < body.length && body[j] !== ' ')
				j++;
			while (j < body.length && body[j] === ' ')
				j++;
			const pieces: Piece[] = [];
			for (let k = i; k < j;) {
				const style = styleAt(start + k);
				let m = k + 1;
				while (m < j && styleAt(start + m) === style)
					m++;
				const text = body.slice(k, m);
				pieces.push({text, style, width: widthOf(ctx, text, style)});
				k = m;
			}
			words.push(pieces);
			i = j;
		}

		const justification = justificationAt(start) % 3 === 1 ? 1 : justificationAt(start) % 3 === 2 ? 2 : 0;	// (justified text is set as its last line is: by its side)
		const rows: Piece[][] = [[]];
		let rowWidth = 0;
		for (const word of words) {
			const full = word.reduce((a, p) => a + p.width, 0);
			const last = word[word.length - 1];
			const trimmed = full - (last.width - widthOf(ctx, last.text.trimEnd(), last.style));
			if (boxWidth !== undefined && rows[rows.length - 1].length && rowWidth + trimmed > boxWidth) {
				rows.push([]);
				rowWidth = 0;
			}
			rows[rows.length - 1].push(...word);
			rowWidth += full;
		}

		let at = start;
		for (const pieces of rows) {
			const style = pieces[0]?.style ?? styleAt(start);
			const count = pieces.reduce((a, p) => a + p.text.length, 0);
			const leading = Math.max(leadingOf(style), ...pieces.map(p => leadingOf(p.style)));
			const width = pieces.reduce((a, p) => a + p.width, 0) - (pieces.length ? pieces[pieces.length - 1].width - widthOf(ctx, pieces[pieces.length - 1].text.trimEnd(), pieces[pieces.length - 1].style) : 0);
			if (first) {
				// (a line of text set from a point has its baseline there; one in a box hangs from the top of it)
				setFont(ctx, style);
				y = boxWidth !== undefined ? (ctx.measureText('M').fontBoundingBoxAscent ?? style.size * 0.8) * style.vscale : 0;
				first = false;
			} else {
				y += leading;
			}
			const room = boxWidth ?? 0;
			const left = justification === 0 ? 0 : boxWidth !== undefined ? (justification === 1 ? room - width : (room - width) / 2) : (justification === 1 ? -width : -width / 2);
			lines.push({pieces, width, baseline: y, left, start: at, end: at + count, size: Math.max(style.size * style.vscale, ...pieces.map(p => p.style.size * p.style.vscale))});
			at += count;
		}
		start += paragraph.length;
	}

	let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
	for (const line of lines) {
		left	= Math.min(left, line.left);
		right	= Math.max(right, line.left + line.width);
		const size = Math.max(0, ...line.pieces.map(p => p.style.size * p.style.vscale));
		top		= Math.min(top, line.baseline - size * 0.9);
		bottom	= Math.max(bottom, line.baseline + size * 0.25);
	}
	if (spec.box) {
		left = 0; right = spec.box.width; top = 0; bottom = Math.max(bottom, spec.box.height);
	} else if (!lines.length || !isFinite(left)) {
		left = right = top = bottom = 0;
	}
	return {lines, area: new float2.extent(float2(left, top), float2(right, bottom))};
}

// where the caret goes across a line, before each of its characters and after the last (in the text's units)
function caretStops(line: Line): number[] {
	const ctx = measuring(), xs = [line.left];
	let x = line.left;
	for (const piece of line.pieces) {
		setFont(ctx, piece.style);
		for (let k = 1; k < piece.text.length; k++)
			xs.push(x + ctx.measureText(piece.text.slice(0, k)).width * piece.style.hscale);
		x += piece.width;
		if (piece.text.length)
			xs.push(x);
	}
	return xs;
}

// the line a place in the text is on (at a line's wrapping, the start of the next), and how far across
function caretAt(lines: Line[], stops: number[][], at: number) {
	let i = 0;
	while (i + 1 < lines.length && lines[i + 1].start <= at)
		i++;
	const line = lines[i];
	return line && {line, x: stops[i][Math.max(0, Math.min(at - line.start, stops[i].length - 1))]};
}

//-----------------------------------------------------------------------------
//	warping
//-----------------------------------------------------------------------------

// the text's warp, if it has one that does anything
function textWarp(spec: TextSpec) {
	return spec.warp && spec.warp.style !== 'warpNone' ? spec.warp : undefined;
}

/** What carries a point of the text (in its units) when it is warped over `area`, its extent. Each style's curve is of `p` across and down the
 *  extent, -1 to 1 from its centre, and makes a place from the centre in the text's units (`half` the extent's size). (Each style is a plain curve
 *  of the Photoshop's of that name, which this only comes near.) */
function warpFunction(warp: TextWarp, area: float2.extent): (p: float2) => float2 {
	// (text set down the page is warped across the page, as it were set the other way and turned)
	const mid	= area.centre(), size = area.size().scale(0.5), half = warp.down ? size.yx : size;
	const b		= warp.bend / 100;
	const hv2	= float2(warp.vertical / 200, warp.horizontal / 200);	// (x is scaled by the vertical distortion across y, y by the horizontal across x)

	const finish = (p: float2, P: float2): float2 => {
		return P.sub(P.mul(p.yx).mul(hv2))
	}
	let curve = (p: float2) => finish(p, p.mul(half));
	switch (warp.style) {
		case 'warpArc':			// on an arc, each side a line out from its centre
			if (Math.abs(b) > 1e-4) {
				const sweep = Math.abs(b) * Math.PI / 2, sign = Math.sign(b), radius = half.x / sweep;
				curve = p => {
					const r = radius - sign * p.y * half.y, angle = p.x * sweep;
					return finish(p, float2(r * Math.sin(angle), -sign * (r * Math.cos(angle) - radius)));
				};
			}
			break;
		case 'warpArch':		// the arc's curve, all of it carried up or down together
			curve = p => finish(p, float2(p.x, p.y - b * (1 - p.x * p.x)).mul(half));
			break;
		case 'warpArcUpper':	// the top bent, the bottom as it was
			curve = p => finish(p, float2(p.x, p.y - b * (1 - p.x * p.x) * (1 - p.y)).mul(half));
			break;
		case 'warpArcLower':	// the bottom bent, the top as it was
			curve = p => finish(p, float2(p.x, p.y + b * (1 - p.x * p.x) * (1 + p.y)).mul(half));
			break;
		case 'warpBulge':		// the middle swelled
			curve = p => finish(p, float2(p.x, p.y * (1 + b * (1 - p.x * p.x))).mul(half));
			break;
		case 'warpFlag':		// a wave along it
			curve = p => finish(p, float2(p.x, p.y + b * Math.sin(Math.PI * p.x)).mul(half));
			break;
		case 'warpWave':		// the wave made by one edge moving more than the other
			curve = p => finish(p, float2(p.x, p.y + b * Math.sin(Math.PI * p.x) * -p.y).mul(half));
			break;
		case 'warpShellLower':	// the bottom bent and spread, the top drawn in: a shell's fan
			curve = p => finish(p, float2(p.x * (1 - b * (1 - p.y) / 4), p.y + b * (1 - p.x * p.x) * (1 + p.y)).mul(half));
			break;
		case 'warpShellUpper':	// the same, upside down
			curve = p => finish(p, float2(p.x * (1 - b * (1 + p.y) / 4), p.y - b * (1 - p.x * p.x) * (1 - p.y)).mul(half));
			break;
		case 'warpFish':		// swelled in the middle and narrowed to the ends
			curve = p => finish(p, float2(p.x, p.y * (1 + b * (1 - 2 * p.x * p.x))).mul(half));
			break;
		case 'warpRise':		// carried up (or down) from one end to the other, level at each end
			curve = p => finish(p, float2(p.x, p.y - b * Math.sin(Math.PI * p.x / 2)).mul(half));
			break;
		case 'warpFisheye':		// the middle made bigger, as much each way, the corners where they were (by how far from the middle, in the text's units)
			curve = p => {
				const q = p.mul(half);
				return finish(p, q.scale(1 + b * Math.max(0, 1 - q.lensq() / half.lensq())));
			};
			break;
		case 'warpInflate':		// puffed out each way, the middles of the sides most
			curve = p => finish(p, float2(p.x * (1 + b / 2 * (1 - p.y * p.y)), p.y * (1 + b * (1 - p.x * p.x))).mul(half));
			break;
		case 'warpSqueeze':		// pinched in at the middles of the sides and stretched up and down to make up for it
			curve = p => finish(p, float2(p.x * (1 - b / 2 * (1 - p.y * p.y)), p.y * (1 + b / 2 * (1 - p.x * p.x))).mul(half));
			break;
		case 'warpTwist':		// turned about the middle, most at the middle and not at all at the corners (by how far from the middle, in the text's
								// units, so it turns rather than shears, and the ends of a long line turn little)
			curve = p => {
				const q = p.mul(half), angle = b * Math.PI / 2 * Math.max(0, 1 - q.lensq() / half.lensq()), c = Math.cos(angle), s = Math.sin(angle);
				return finish(p, float2(q.x * c - q.y * s, q.x * s + q.y * c));
			};
			break;
	}
	return warp.down
		? p => curve(p.sub(mid).div(size).yx).yx.add(mid)
		: p => curve(p.sub(mid).div(size)).add(mid);
}

// How much nearer a warp makes each point of the text (in its units) look, as the surface its bend has it on: a flag's or a wave's ripple
// (what it carries down nearer, as a surface seen from a little above is), a rise going back, a bulge, fish, fisheye or pillow coming out
// at the middle, a squeeze a saddle; its distortions tilt it, the side they make bigger nearer. Up to about 1 at a bend of 100%; 0 for the
// bends that stay in the picture's plane (the arcs, arch, shells and twist).
function warpDepth(warp: TextWarp, area: float2.extent): (p: float2) => number {
	const mid = area.centre(), size = area.size().scale(0.5), half = warp.down ? size.yx : size;
	const b = warp.bend / 100, h = warp.horizontal / 100, v = warp.vertical / 100, hx2 = half.x * half.x, hy2 = half.y * half.y;
	const shape: (x: number, y: number) => number = ({
		warpFlag:		(x: number) => Math.sin(Math.PI * x),
		warpWave:		(x: number, y: number) => -y * Math.sin(Math.PI * x),
		warpRise:		(x: number) => -Math.sin(Math.PI * x / 2),
		warpBulge:		(x: number) => 1 - x * x,
		warpFish:		(x: number) => 1 - 2 * x * x,
		warpFisheye:	(x: number, y: number) => Math.max(0, 1 - (x * x * hx2 + y * y * hy2) / (hx2 + hy2)),
		warpInflate:	(x: number, y: number) => (1 - x * x) * (1 - y * y),
		warpSqueeze:	(x: number, y: number) => (y * y - x * x) / 2,
	} as Record<string, (x: number, y: number) => number>)[warp.style] ?? (() => 0);
	return p => {
		const q = p.sub(mid).div(size), {x, y} = warp.down ? q.yx : q;
		return b * shape(x, y) - (h * x + v * y) / 2;
	};
}

/** The text carried by (dx, dy) of the canvas further (its perspective divides, so the numerators are moved by that much of the divisor too). */
function shiftText(spec: TextSpec, dx: number, dy: number) {
	const t = spec.transform, [g, h] = spec.perspective ?? [0, 0];
	t[0] += dx * g;	t[2] += dx * h;	t[4] += dx;
	t[1] += dy * g;	t[3] += dy * h;	t[5] += dy;
}

// How much nearer the text's perspective makes each point look: the nearer side, where the divisor is less, nearer, as the warp's distortions have it
function surfaceDepth(spec: TextSpec, warp: TextWarp | undefined, area: float2.extent): (p: float2) => number {
	const bent = warp ? warpDepth(warp, area) : () => 0, [g, h] = spec.perspective ?? [0, 0];
	if (!g && !h)
		return bent;
	const mid = area.centre(), middle = g * mid.x + h * mid.y + 1;
	return p => bent(p) - (g * (p.x - mid.x) + h * (p.y - mid.y)) / (2 * middle);
}

// what carries a point of the text (in its units) to the canvas: the warp, if it has one (over its extent), then the transform (and its perspective)
function textMap(spec: TextSpec, area: float2.extent): (p: float2) => float2 {
	const [a, b, c, d, e, f] = spec.transform;
	const [g, h]	= spec.perspective ?? [0, 0];
	const transform	= (p: float2) => {
		const w = g * p.x + h * p.y + 1;
		return float2((a * p.x + c * p.y + e) / w, (b * p.x + d * p.y + f) / w);
	};
	const warp		= textWarp(spec);
	if (!warp)
		return transform;
	const w = warpFunction(warp, area);
	return p => transform(w(p));
}

// warpFunction and textMap in GLSL: each style's curve (by its place in WARP_STYLES), as warpFunction has it, between the affine maps
// that take a point to the text's units and from them to where it goes (`half` is reserved in GLSL: the half size is `hs`)
const style = (name: typeof WARP_STYLES[number]) => WARP_STYLES.indexOf(name);
const TEXT_WARP_VS = `
uniform mat3	u_toText;		// from the points carried to the text's units
uniform mat3	u_toPlace;		// from the text's units (warped) to where they go
uniform int		u_style;		// the style's place in WARP_STYLES (-1: none)
uniform float	u_bend;			// -1 to 1
uniform vec2	u_hv;			// the vertical and horizontal distortions, as fractions halved
uniform vec2	u_mid;			// the middle of the text's extent
uniform vec2	u_size;			// and half its size
uniform float	u_down;			// 1: set down the page (warped as if it were set across, and turned)

#define PI 3.14159265358979

vec2 finish(vec2 p, vec2 P) {
	return P - P * p.yx * u_hv;
}
vec2 curve(vec2 p, vec2 hs) {
	float b = u_bend, xx = 1.0 - p.x * p.x, yy = 1.0 - p.y * p.y;
	switch (u_style) {
		case ${style('warpArc')}:
			if (abs(b) > 1e-4) {
				float sweep = abs(b) * PI / 2.0, s = sign(b), radius = hs.x / sweep, r = radius - s * p.y * hs.y, angle = p.x * sweep;
				return finish(p, vec2(r * sin(angle), -s * (r * cos(angle) - radius)));
			}
			break;
		case ${style('warpArch')}:			return finish(p, vec2(p.x, p.y - b * xx) * hs);
		case ${style('warpArcUpper')}:		return finish(p, vec2(p.x, p.y - b * xx * (1.0 - p.y)) * hs);
		case ${style('warpArcLower')}:		return finish(p, vec2(p.x, p.y + b * xx * (1.0 + p.y)) * hs);
		case ${style('warpBulge')}:			return finish(p, vec2(p.x, p.y * (1.0 + b * xx)) * hs);
		case ${style('warpFlag')}:			return finish(p, vec2(p.x, p.y + b * sin(PI * p.x)) * hs);
		case ${style('warpWave')}:			return finish(p, vec2(p.x, p.y + b * sin(PI * p.x) * -p.y) * hs);
		case ${style('warpShellLower')}:	return finish(p, vec2(p.x * (1.0 - b * (1.0 - p.y) / 4.0), p.y + b * xx * (1.0 + p.y)) * hs);
		case ${style('warpShellUpper')}:	return finish(p, vec2(p.x * (1.0 - b * (1.0 + p.y) / 4.0), p.y - b * xx * (1.0 - p.y)) * hs);
		case ${style('warpFish')}:			return finish(p, vec2(p.x, p.y * (1.0 + b * (1.0 - 2.0 * p.x * p.x))) * hs);
		case ${style('warpRise')}:			return finish(p, vec2(p.x, p.y - b * sin(PI * p.x / 2.0)) * hs);
		case ${style('warpFisheye')}: {
			vec2 q = p * hs;
			return finish(p, q * (1.0 + b * max(0.0, 1.0 - dot(q, q) / dot(hs, hs))));
		}
		case ${style('warpInflate')}:		return finish(p, vec2(p.x * (1.0 + b / 2.0 * yy), p.y * (1.0 + b * xx)) * hs);
		case ${style('warpSqueeze')}:		return finish(p, vec2(p.x * (1.0 - b / 2.0 * yy), p.y * (1.0 + b / 2.0 * xx)) * hs);
		case ${style('warpTwist')}: {
			vec2 q = p * hs;
			float angle = b * PI / 2.0 * max(0.0, 1.0 - dot(q, q) / dot(hs, hs)), c = cos(angle), s = sin(angle);
			return finish(p, vec2(q.x * c - q.y * s, q.x * s + q.y * c));
		}
	}
	return finish(p, p * hs);
}
vec3 carry(vec2 p) {
	vec2 n = ((u_toText * vec3(p, 1.0)).xy - u_mid) / u_size;
	vec2 w = u_down > 0.5 ? curve(n.yx, u_size.yx).yx : curve(n, u_size);
	return u_toPlace * vec3(w + u_mid, 1.0);
}
`;

/** A text's warp and transform (textMap) as a mesh warp carries the text drawn flat, `res` pixels to its unit from the corner of `area`
 *  (its extent), less `offset`: the box is the flat text's. */
class TextCarry extends MeshWarp {
	readonly vs = TEXT_WARP_VS;
	private readonly map: (p: float2) => float2;

	constructor(readonly box: float2.extent, private spec: TextSpec, private area: float2.extent, private res: number, private offset: float2) {
		super();
		this.map = textMap(spec, area);
	}
	at(p: float2) {
		return this.map(p.scale(1 / this.res).add(this.area.min)).sub(this.offset);
	}
	uniforms() {
		const [a, b, c, d, e, f] = this.spec.transform, [g, h] = this.spec.perspective ?? [0, 0], warp = textWarp(this.spec), {area, res, offset} = this, mid = area.centre(), size = area.size().scale(0.5);
		return {
			u_toText:	[1 / res, 0, 0, 0, 1 / res, 0, area.min.x, area.min.y, 1],
			u_toPlace:	[a - offset.x * g, b - offset.y * g, g, c - offset.x * h, d - offset.y * h, h, e - offset.x, f - offset.y, 1],		// (less the offset after the divide)
			u_style:	warp ? WARP_STYLES.indexOf(warp.style as typeof WARP_STYLES[number]) : -1,
			u_bend:		(warp?.bend ?? 0) / 100,
			u_hv:		warp ? [warp.vertical / 200, warp.horizontal / 200] : [0, 0],
			u_mid:		[mid.x, mid.y],
			u_size:		[size.x, size.y],
			u_down:		warp?.down ? 1 : 0,
		};
	}
}

//-----------------------------------------------------------------------------
//	drawing
//-----------------------------------------------------------------------------

// the lines of a layout drawn at the origin, in the units of whatever transform the context has
function drawLines(ctx: CanvasRenderingContext2D, lines: Line[]) {
	for (const line of lines) {
		let x = line.left;
		for (const piece of line.pieces) {
			const style = piece.style;
			setFont(ctx, style);
			ctx.fillStyle = RGBtoCss(style.colour);
			ctx.save();
			ctx.translate(x, line.baseline);
			ctx.scale(style.hscale, style.vscale);
			ctx.fillText(piece.text, 0, 0);
			const plain = piece.text.trimEnd(), w = ctx.measureText(plain).width;
			if (style.underline)
				ctx.fillRect(0, style.size * 0.1, w, Math.max(1, style.size * 0.05));
			if (style.strike)
				ctx.fillRect(0, -style.size * 0.3, w, Math.max(1, style.size * 0.05));
			ctx.restore();
			x += piece.width;
		}
	}
}

/** The text as pixels, over the whole pixels of the canvas that it covers (textBox: the layout's area is in the text's own units). */
function renderText(spec: TextSpec, layout: Layout): PlacedPixels<4> {
	const area		= layout.area, box = roundOut(textBox(spec, area));
	const {x: left, y: top}		= box.min;
	const {x: width, y: height} = box.size();
	const [a, b, c, d, e, f]	= spec.transform;

	if (!textWarp(spec) && !spec.perspective) {
		const ctx = createElement('canvas', {width, height}).getContext('2d', {willReadFrequently: true})!;
		ctx.setTransform(a, b, c, d, e - left, f - top);
		drawLines(ctx, layout.lines);
		return {left, top, image: ctx.getImageData(0, 0, width, height)};
	}

	// the text drawn flat (finely enough for where it goes), then carried to where the warp puts it
	const {x: w, y: h} = area.size();
	const [g, k]	= spec.perspective ?? [0, 0];
	const near		= Math.min(1, ...[area.min, area.max, float2(area.min.x, area.max.y), float2(area.max.x, area.min.y)].map(p => g * p.x + k * p.y + 1));	// (the nearest side is the most magnified)
	const res		= Math.min(Math.max(1, Math.sqrt(Math.abs(a * d - b * c)) / Math.max(near, 0.05)), 2048 / Math.max(w, h));
	const texture	= createElement('canvas', {width: Math.max(1, Math.ceil(w * res)), height: Math.max(1, Math.ceil(h * res))});
	const tctx		= texture.getContext('2d', {willReadFrequently: true})!;
	tctx.setTransform(res, 0, 0, res, -area.min.x * res, -area.min.y * res);
	drawLines(tctx, layout.lines);

	const flat		= tctx.getImageData(0, 0, texture.width, texture.height);
	const warped	= meshWarp(canvas3d, programTextWarp, flat, new TextCarry(imageRect(texture), spec, area, res, float2(left, top)), imageRect({width, height}));
	return {left, top, image: warped};
}

/** The text as pixels, and how near each is if the text has a depth (if not, none: a text layer's nearness is its depth's), its edges shaped by
 *  the bevel of the layer's style (from `blocks`), if it has one. */
function textPixels(spec: TextSpec, blocks?: psd.LayerBlocks, layout = layoutText(spec)) {
	const placed = renderText(spec, layout);
	return {...placed, nearness: spec.depth?.on ? textNearness(spec, spec.depth, layout.area, placed, bevelOf(blocks)) : undefined};
}

// How near each of the text's pixels is: its face as near as the depth says, less near over the bevel out to the edges of the letters (where
// the pixels are less than half covered) as wide as the layer style's bevel (round if it is smooth; nearer, not less near, if it goes down), and
// nearer or less near where the warp's surface goes
function textNearness(spec: TextSpec, depth: TextDepth, area: float2.extent, {left, top, image}: PlacedPixels<4>, bevel?: BevelShape): DepthPixels {
	const {width, height} = image, out = new Float32Array(width * height);
	const warp = textWarp(spec);
	if ((warp || spec.perspective) && depth.surface) {
		// (the surface carried as the text is: a lattice over its area, each cell two triangles, put over the pixels from their corners, the middle of a pixel at its place)
		const map = textMap(spec, area), z = surfaceDepth(spec, warp, area), NX = 64, NY = 24, span = area.size();
		const corners = Array.from({length: (NX + 1) * (NY + 1)}, (_, k) => {
			const p = area.min.add(span.mul(float2(k % (NX + 1) / NX, Math.floor(k / (NX + 1)) / NY))), c = map(p);
			return [c.x - left - 0.5, c.y - top - 0.5, z(p) * depth.surface];
		});
		for (let j = 0; j < NY; j++) {
			for (let i = 0; i < NX; i++) {
				const a = corners[j * (NX + 1) + i], b = corners[j * (NX + 1) + i + 1], c = corners[(j + 1) * (NX + 1) + i + 1], d = corners[(j + 1) * (NX + 1) + i];
				fillTriangle(out, width, height, a, b, c);
				fillTriangle(out, width, height, a, c, d);
			}
		}
	}
	const max = sampleMax(image), alpha = image.data, w = bevel?.size ?? 0, drop = bevel?.down ? -depth.drop : depth.drop;
	const inside = w > 0 && drop ? signedDistance(i => alpha[i * 4 + 3] >= max / 2, width, height, 'inside') : undefined;
	for (let i = 0; i < out.length; i++) {
		// (how far in from the edge: from the middle of the first pixel in, plus where in that pixel the edge is, as much of it as is covered says)
		const t = inside ? Math.min(1, (Math.max(0, -inside[i] - 0.5) + alpha[i * 4 + 3] / max) / w) : 1, f = bevel?.round ? Math.sqrt(1 - (1 - t) * (1 - t)) : t;
		out[i] = Math.min(1, Math.max(0, depth.near + out[i] - drop * (1 - f)));
	}
	return Pixels(out, width, height, 1);
}

// A triangle's values (each corner its x, y and value) put over the pixels whose places it covers, between the corners' as the place is
function fillTriangle(out: Float32Array, width: number, height: number, a: number[], b: number[], c: number[]) {
	const area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
	if (Math.abs(area) < 1e-9)
		return;
	const x0 = Math.max(0, Math.ceil(Math.min(a[0], b[0], c[0]))), x1 = Math.min(width - 1, Math.floor(Math.max(a[0], b[0], c[0])));
	const y0 = Math.max(0, Math.ceil(Math.min(a[1], b[1], c[1]))), y1 = Math.min(height - 1, Math.floor(Math.max(a[1], b[1], c[1])));
	for (let y = y0; y <= y1; y++) {
		for (let x = x0; x <= x1; x++) {
			const wa = ((b[0] - x) * (c[1] - y) - (b[1] - y) * (c[0] - x)) / area, wb = ((c[0] - x) * (a[1] - y) - (c[1] - y) * (a[0] - x)) / area, wc = 1 - wa - wb;
			if (wa >= -1e-6 && wb >= -1e-6 && wc >= -1e-6)
				out[y * width + x] = wa * a[2] + wb * b[2] + wc * c[2];
		}
	}
}

/** Where the text is on the canvas, as a rectangle: the layout's extent (warped, if it is) put through the transform. */
function textBox(spec: TextSpec, area: float2.extent) {//layout = layoutText(spec)) {
	// (a warp bends the sides; without one, the corners are enough)
	const map = textMap(spec, area), [across, down] = textWarp(spec) ? [64, 24] : [1, 1];
	return sampledExtent(area, map, across, down);
}


//-----------------------------------------------------------------------------
//	finding the font of a text layer's pixels
//-----------------------------------------------------------------------------

// The alpha of pixels over a frame, as cells `scale` pixels across (the sum of the coverage in each), softened by a box of three cells
function coverage(at: PlacedPixels<4>, frame: float2.extent, scale: number) {
	const size = frame.size(), w = Math.ceil(size.x / scale), h = Math.ceil(size.y / scale), {x: left, y: top} = frame.min;
	const cells = new Float32Array(w * h), {width, height, data} = at.image;
	for (let y = 0; y < height; y++) {
		const cy = Math.floor((at.top + y - top) / scale);
		if (cy < 0 || cy >= h)
			continue;
		for (let x = 0; x < width; x++) {
			const cx = Math.floor((at.left + x - left) / scale), a = data[(y * width + x) * 4 + 3];
			if (a && cx >= 0 && cx < w)
				cells[cy * w + cx] += a / 255;
		}
	}
	const soft = new Float32Array(w * h);
	for (let y = 0; y < h; y++)
		for (let x = 0; x < w; x++) {
			let sum = 0;
			for (let dy = Math.max(0, y - 1); dy <= Math.min(h - 1, y + 1); dy++)
				for (let dx = Math.max(0, x - 1); dx <= Math.min(w - 1, x + 1); dx++)
					sum += cells[dy * w + dx];
			soft[y * w + x] = sum;
		}
	return {w, h, cells: soft};
}

// How alike two coverages are: the best of their correlations over small shifts, less as the amount of ink differs
function likeness(a: ReturnType<typeof coverage>, b: ReturnType<typeof coverage>, shift: number) {
	let aa = 0, bb = 0, suma = 0, sumb = 0;
	for (let i = 0; i < a.cells.length; i++) {
		aa += a.cells[i] * a.cells[i];
		bb += b.cells[i] * b.cells[i];
		suma += a.cells[i];
		sumb += b.cells[i];
	}
	if (!aa || !bb)
		return 0;
	const {w, h} = a;
	let best = 0;
	for (let dy = -shift; dy <= shift; dy++)
		for (let dx = -shift; dx <= shift; dx++) {
			let dot = 0;
			for (let y = Math.max(0, -dy); y < Math.min(h, h - dy); y++)
				for (let x = Math.max(0, -dx); x < Math.min(w, w - dx); x++)
					dot += a.cells[y * w + x] * b.cells[(y + dy) * w + x + dx];
			best = Math.max(best, dot);
		}
	return best / Math.sqrt(aa * bb) * Math.sqrt(Math.min(suma, sumb) / Math.max(suma, sumb));
}

// whether the page draws all of `text` in a family: anything it does not is drawn in the font that follows, so differs with that
function draws(family: string, {bold, italic}: {bold: boolean, italic: boolean}, text: string) {
	const ctx = measuring();
	ctx.letterSpacing = '0px';
	const [a, b] = ['serif', 'monospace'].map(other => {
		ctx.font = `${italic ? 'italic ' : ''}${bold ? 700 : 400} 40px "${family}", ${other}`;
		return ctx.measureText(text).width;
	});
	return a === b;
}

/** Tries every font for the text on the layer's own pixels (as the file made them) and tells `show` the families, best first, as it goes. The
 *  text is set in each (a family from the network is fetched for it: from Google, just the characters wanted) and its ink compared to the layer's.
 *  A font without the text's characters is no match: it would be compared as whatever is drawn in its place. */
async function matchFonts(spec: TextSpec, target: PlacedPixels<4>, show: (families: string[], note: string) => void, stopped: () => boolean) {
	await askFonts().all;
	const candidates = [...new Set(installed.map(f => f.family))];
	const faces = [...new Map(spec.runs.map(r => { const f = faceOf(r.style.font), bold = f.bold || r.style.bold, italic = f.italic || r.style.italic; return [`${bold}${italic}`, {bold, italic}]; })).values()];
	const text = [...new Set(spec.text + ' ')].join(''), letters = text.replace(/[\s\p{Cc}]/gu, '');

	const {width, height} = target.image, pad = Math.max(8, Math.max(width, height) * 0.15);
	const frame = new float2.extent(float2(target.left, target.top), float2(target.left + width, target.top + height)).grow(float2(pad, pad));
	const scale = Math.max(1, frame.size().x / 384, frame.size().y / 96);
	const wanted = coverage(target, frame, scale);

	const scores = new Map<string, number>();
	let done = 0, shown = 0;
	const report = (last = false) => {
		const ranked = [...scores].sort((a, b) => b[1] - a[1]).map(([family]) => family);
		show(ranked.slice(0, 100), last ? `${ranked.length} fonts compared: the best first` : `Looking for a match… ${done} of ${candidates.length}`);
	};
	const score = (family: string, drawnAs = family) => {
		forcedFamily = drawnAs;
		try {
			const spec2 = spec;
			scores.set(family, likeness(wanted, coverage(renderText(spec2, layoutText(spec2)), frame, scale), 1));
		} catch {
			// (a font that will not draw is not a match)
		} finally {
			forcedFamily = undefined;
		}
	};

	const next = (function* () { yield* candidates; })();
	const worker = async () => {
		for (let c = next.next(); !c.done && !stopped(); c = next.next()) {
			const family = c.value, alias = `match ${family}`;
			const loaded: unknown[] = [], fontSet = document.fonts as any;
			try {
				// (a font the page has by name is drawn by it; any other the host gives as data, to be named for the trial)
				for (const {bold, italic} of faces) {
					const data = await RPC<ArrayBuffer | undefined>({command: 'fontData', family, bold, italic, text});
					if (data) {
						const face = new window.FontFace(alias, data, {weight: bold ? '700' : '400', style: italic ? 'italic' : 'normal'});
						await face.load();
						fontSet.add(face);
						loaded.push(face);
					}
				}
				const drawnAs = loaded.length ? alias : family;
				if (faces.every(face => draws(drawnAs, face, letters)))
					score(family, drawnAs);
			} catch {
				// (not fetched: not a candidate)
			} finally {
				loaded.forEach(f => fontSet.delete(f));
			}
			if (!(++done % 20) || done - shown >= 50)
				report(), shown = done;
			if (!(done % 10))
				await new Promise(r => setTimeout(r));
		}
	};
	await Promise.all(Array.from({length: 6}, worker));
	if (!stopped())
		report(true);
}

//-----------------------------------------------------------------------------
//	making a font from a text layer's pixels
//-----------------------------------------------------------------------------

// The letters of the layer are traced and told apart, which gives some of the font's glyphs and how far apart they are set; the stroke model
// (fontsynth.ts) reads those and writes the other characters it knows in their style.

const UPM = 1000;
const FEWEST = 4;		// letters that have to be found for there to be a style to go by
const MISSING = 2;		// what it costs to say a letter is not there to be seen: ink that is as unlike a letter as that is not it

// a piece of ink: an outline with its holes, in the text's units
interface Ink { curve: curveVertex[], box: float2.extent }
// a character that has ink: where the layout has it, in the text's units, and its side bearings, in ems (before: how many spaces come before it)
interface Letter { ch: string, style: TextStyle, box: float2.extent, sides: {left: number, right: number}, before: number }

const median = (v: number[]): number | undefined => v.sort((a, b) => a - b)[v.length >> 1];
// an em of a style, across and up, in the text's units
const emOf = (style: TextStyle) => float2(style.size * style.hscale, style.size * style.vscale);

// How much ink there is at each place of a layer (0 to 1)
function inkIn({width, height, data}: Pixels<4>): Pixels<1, Float32Array> {
	const alpha = new Float32Array(width * height);
	let most = 0;
	for (let i = 0; i < alpha.length; i++)
		most = Math.max(most, alpha[i] = data[i * 4 + 3]);
	for (let i = 0; most && i < alpha.length; i++)
		alpha[i] /= most;
	return {width, height, data: alpha, channels: 1};
}

// How big a text's warp (which bent `area`) makes what is at a place, by area: less than none where it has folded over
function warpScale(spec: TextSpec, area: float2.extent) {
	const [a, b, c, d] = spec.transform, map = textMap(spec, area), near = emOf(spec.runs[0].style).y / 50, whole = (a * d - b * c) * near * near;
	return (p: float2, q = map(p)) => map(float2(p.x + near, p.y)).sub(q).cross(map(float2(p.x, p.y + near)).sub(q)) / whole;
}

// The ink of a layer laid flat, as the text was before its warp (which bent `area`) and its transform: a picture with `res` pixels to the text's unit, and
// where its corner is. It covers the area and wherever the layer's ink can be from.
function flattened(spec: TextSpec, area: float2.extent, ink: Pixels<1, Float32Array>, left: number, top: number, res: number) {
	const [a, b, c, d, e, f] = spec.transform, [g, h] = spec.perspective ?? [0, 0], warp = textWarp(spec), map = textMap(spec, area), scale = warpScale(spec, area);
	const back	= (q: float2) => {		// (the transform the other way)
		const x = q.x + left, y = q.y + top, A = a - g * x, C = c - h * x, B = b - g * y, D = d - h * y, det = A * D - B * C;
		return float2((D * (x - e) - C * (y - f)) / det, (A * (y - f) - B * (x - e)) / det);
	};
	const em	= emOf(spec.runs[0].style).y;
	// (a warp's curve goes on past the area for a way, before it comes round to the same ink again)
	const frame	= warp ? area.grow(area.size().scale(0.15).add(float2(em / 4, em / 4))) : float2.extent.from(imageRect(ink).corners().map(back)).grow(float2(em / 20, em / 20));
	const {x: width, y: height} = frame.size().scale(res), off = float2(left, top);
	const picture = resampled(ink, Math.ceil(width), Math.ceil(height), (x, y) => {
		const p = float2(frame.min.x + x / res, frame.min.y + y / res), q = map(p);
		// (where the warp has folded over, there is nothing to see)
		return warp && scale(p, q) < 0 ? float2(NaN, NaN) : q.sub(off);
	});
	return {picture, corner: frame.min};
}

// The extent the text had when it was warped. That of the layout is of the font it is set in, which is not the picture's: how wide the ink is, once it is
// laid flat, says better, and better again when it is laid flat by that. (Only how wide: to one side or the other of its origin it is as it is aligned,
// and ink on an arc would look as flat set further round it.)
function warpedArea(spec: TextSpec, {lines, area}: Layout, ink: Pixels<1, Float32Array>, left: number, top: number) {
	const set = new float2.extent().combineFrom(lines.flatMap(lettersOf).map(l => l.box)), em = emOf(spec.runs[0].style).x, res = 40 / em, size = area.size();
	let now = area;
	for (let pass = 0; pass < 12; pass++) {
		const {width, height, data} = flattened(spec, now, ink, left, top, res).picture;
		let from = width, to = 0;
		for (let y = 0; y < height; y++)
			for (let x = 0; x < width; x++)
				if (data[y * width + x] >= 0.5) {
					from = Math.min(from, x);
					to = Math.max(to, x + 1);
				}
		if (to <= from)
			return area;
		const wide = (to - from) / res + size.x - set.size().x, moved = Math.abs(wide - now.size().x);
		now = new float2.extent(float2(area.min.x / size.x * wide, area.min.y), float2(area.max.x / size.x * wide, area.max.y));
		if (moved < em / 100)
			break;
	}
	return now;
}

// the ink of a layer, piece by piece, in the units of the text it is of, laid flat
function inkOf(spec: TextSpec, area: float2.extent, ink: Pixels<1, Float32Array>, left: number, top: number): Ink[] {
	const [a, b, c, d] = spec.transform, scale = Math.sqrt(Math.abs(a * d - b * c)), pixels = emOf(spec.runs[0].style).y * scale;
	const res	= scale * Math.max(1, Math.min(4, Math.ceil(200 / pixels)));
	const {picture, corner} = flattened(spec, area, ink, left, top, res);

	const contours: curveVertex[][] = [];
	// (in small text a thin stroke is less than a pixel, and nowhere half ink: an edge is put where there is less of it)
	const level = 0.5 - 0.2 * clamp01((80 - pixels) / 60);
	for (const v of traceInk(picture, 1, 0.75, level)) {
		if (v.flags === ON_BEGIN)
			contours.push([]);
		contours[contours.length - 1].push(curveVertex(corner.x + v.x / res, corner.y + v.y / res, v.flags));
	}
	const em = emOf(spec.runs[0].style), pieces: (Ink & {area: number})[] = [], holes: Ink[] = [];
	for (const curve of contours) {
		const area	= curve.reduce((sum, v, i) => { const w = curve[(i + 1) % curve.length]; return sum + v.x * w.y - w.x * v.y; }, 0) / 2;
		const box	= float2.extent.from(curveFlatten(curve, em.y / 1000).flat());
		if (area < 0)
			holes.push({curve, box});
		else if (area > (0.02 * em.y) ** 2)		// (or it is a speck)
			pieces.push({curve, box, area});
	}
	// (a hole is of the smallest piece that is round it)
	pieces.sort((a, b) => a.area - b.area);
	for (const {curve, box} of holes)
		pieces.find(p => p.box.encompasses(box))?.curve.push(...curve);
	return pieces;
}

// the letters of a line, from left to right
function lettersOf(line: Line): Letter[] {
	const ctx = measuring(), out: Letter[] = [];
	let x = line.left, before = 0;
	for (const {text, style, width} of line.pieces) {
		const em = emOf(style), big = {...style, size: UPM, tracking: 0};
		let i = 0;
		for (const ch of text) {
			setFont(ctx, style);
			const at = x + ctx.measureText(text.slice(0, i)).width * style.hscale;
			setFont(ctx, big);
			const m = ctx.measureText(ch), [l, r, t, b] = [-m.actualBoundingBoxLeft, m.actualBoundingBoxRight, m.actualBoundingBoxAscent, m.actualBoundingBoxDescent].map(v => v / UPM);
			i += ch.length;
			if (r > l && t > -b) {
				out.push({ch, style, box: new float2.extent(float2(at + l * em.x, line.baseline - t * em.y), float2(at + r * em.x, line.baseline + b * em.y)), sides: {left: l, right: m.width / UPM - r}, before});
				before = 0;
			} else {
				before++;
			}
		}
		x += width;
	}
	return out;
}

// Which pieces of a line's ink are which of its letters: the cheapest way through both, from left to right, a letter being up to four pieces.
// Letters that touch are one piece, which is none of them; and there may be ink that is no letter. Each letter's pieces and what it cost to
// call them that (none for a letter not found), and the cost of it all.
function matchLetters(ink: Ink[], letters: Letter[]) {
	const all	= (boxes: float2.extent[]) => new float2.extent().combineFrom(boxes);
	const seen	= all(ink.map(p => p.box)), set = all(letters.map(l => l.box)), k = seen.size().x / set.size().x;
	// (the layout's font is not the picture's: it is made to go as far across)
	const boxes	= letters.map(l => new float2.extent(float2(seen.min.x + (l.box.min.x - set.min.x) * k, l.box.min.y), float2(seen.min.x + (l.box.max.x - set.min.x) * k, l.box.max.y)));
	const em	= emOf(letters[0].style);
	const differ = (a: float2.extent, b: float2.extent) => (2 * Math.abs(a.size().x - b.size().x) + 0.5 * Math.abs(a.centre().x - b.centre().x)) / em.x
		+ 2 * (Math.abs(a.min.y - b.min.y) + Math.abs(a.max.y - b.max.y)) / em.y;

	ink = [...ink].sort((a, b) => a.box.centre().x - b.box.centre().x);
	interface Step { cost: number, i: number, j: number, own: number }		// (the best way here, from where, and what the letter itself cost)
	const best: Step[][] = Array.from({length: ink.length + 1}, () => Array.from({length: letters.length + 1}, () => ({cost: Infinity, i: 0, j: 0, own: 0})));
	best[0][0].cost = 0;
	for (let i = 0; i <= ink.length; i++)
		for (let j = 0; j <= letters.length; j++) {
			const {cost} = best[i][j];
			const to = (di: number, dj: number, own: number) => {
				const s = best[i + di][j + dj];
				if (cost + own < s.cost)
					best[i + di][j + dj] = {cost: cost + own, i, j, own};
			};
			if (i < ink.length)
				to(1, 0, Math.min(1.5, 0.2 + ink[i].box.size().x / em.x + ink[i].box.size().y / em.y));
			if (j < letters.length)
				to(0, 1, MISSING);
			for (let n = 1; n <= 4 && i + n <= ink.length && j < letters.length; n++)
				to(n, 1, differ(all(ink.slice(i, i + n).map(p => p.box)), boxes[j]));
			for (let n = 2; n <= 4 && i < ink.length && j + n <= letters.length; n++)
				to(1, n, differ(ink[i].box, all(boxes.slice(j, j + n))) + 0.5 * (n - 1));
		}

	const found: ({pieces: Ink[], box: float2.extent, cost: number} | undefined)[] = letters.map(() => undefined);
	for (let i = ink.length, j = letters.length; i || j;) {
		const s = best[i][j];
		if (j - s.j === 1 && i > s.i) {
			const pieces = ink.slice(s.i, i);
			found[s.j] = {pieces, box: all(pieces.map(p => p.box)), cost: s.own};
		}
		({i, j} = s);
	}
	return {found, cost: best[ink.length][letters.length].cost};
}

/** The glyphs of a text layer's font that can be made out in its pixels, by character: outlines (y up) and advances, in units of an em of UPM */
function tracedGlyphs(spec: TextSpec, target: PlacedPixels<4>): Map<string, {curve: curveVertex[], advance: number}> {
	const alpha = inkIn(target.image), layout = layoutText(spec);
	const areas = [layout.area];
	if (textWarp(spec) && !spec.box) {
		const fit = warpedArea(spec, layout, alpha, target.left, target.top), scale = warpScale(spec, fit);
		// (where the warp folds over in the text, some of its width is hidden: how much is as the letters that are left look right)
		for (const wider of fit.corners().some(p => scale(p) < 0.25) ? [1, 1.03, 1.06, 1.09, 1.12, 1.15] : [1])
			areas.push(new float2.extent(float2(fit.min.x * wider, fit.min.y), float2(fit.max.x * wider, fit.max.y)));
	}
	const inks = areas.map(area => ({ink: inkOf(spec, area, alpha, target.left, target.top), scale: warpScale(spec, area)}));
	// Each piece of ink is of the line it is nearest to, and each line's ink matched to its letters. In a box, the layout's font may break the
	// lines where the picture's does not: it is tried narrower and wider for the lines that agree with the ink best.
	const read = ({ink, scale}: typeof inks[0], widen: number) => {
		const lines = layoutText({...spec, runs: spec.runs.map(r => ({...r, style: {...r.style, hscale: r.style.hscale * widen}}))}).lines;
		const each = lines.map(() => [] as Ink[]);
		for (const p of ink) {
			const off = lines.map(l => Math.abs(p.box.centre().y - (l.baseline - 0.35 * l.size)));
			each[off.indexOf(Math.min(...off))].push(p);
		}
		let cost = 0;
		const matched = lines.flatMap((line, i) => {
			const letters = lettersOf(line);
			if (!letters.length || !each[i].length) {
				cost += MISSING * (letters.length + each[i].length);
				return [];
			}
			const m = matchLetters(each[i], letters);
			cost += m.cost;
			// (a letter the warp has squeezed to little, or folded over, is not all there to be read)
			return [{line, letters, found: m.found.map(f => f && f.box.corners().every(p => scale(p) > 0.25) ? f : undefined)}];
		});
		return {cost, matched, widen};
	};
	const {matched, widen} = inks.flatMap(ink => (spec.box ? [1, 0.95, 1.05, 0.9, 1.1, 0.85, 1.15, 0.8, 1.2] : [1]).map(widen => read(ink, widen))).reduce((a, b) => b.cost < a.cost ? b : a);

	// (only letters set in the first run's face are the font's)
	const face = spec.runs[0].style, ours = (s: TextStyle) => s.font === face.font && s.bold === face.bold && s.italic === face.italic;
	const seen = new Map<string, {curve: curveVertex[], width: number, height: number, cost: number}[]>();
	const sides = new Map<string, {left: number, right: number}>(), gaps: {a: string, b: string, gap: number, spaces: number}[] = [];
	for (const {line, letters, found} of matched) {
		// the line's baseline is what its flat-footed letters stand on
		const feet = found.flatMap((f, j) => f && /[A-HIK-NPRTX-Zfhiklmnrxz1247]/.test(letters[j].ch) ? [f.box.max.y] : []);
		const base = median(feet) ?? line.baseline;
		letters.forEach(({ch, style, before, ...letter}, j) => {
			const f = found[j], em = emOf({...style, hscale: style.hscale / widen});
			if (!f || f.cost > MISSING || !ours(style))
				return;
			const curve = f.pieces.flatMap(p => p.curve).map(v => curveVertex((v.x - f.box.min.x) / em.x * UPM, (base - v.y) / em.y * UPM, v.flags));
			seen.set(ch, [...seen.get(ch) ?? [], {curve, width: f.box.size().x / em.x, height: f.box.size().y / em.y, cost: f.cost}]);
			sides.set(ch, letter.sides);
			const last = found[j - 1];
			if (last && last.cost <= MISSING && ours(letters[j - 1].style))
				gaps.push({a: letters[j - 1].ch, b: ch, gap: (f.box.min.x - last.box.max.x) / em.x - (before + 1) * style.tracking / 1000, spaces: before});
		});
	}

	// The gaps between letters are the side bearings either side: those of the layout's font, put right by sharing out what each gap is out by
	for (let pass = 0; pass < 50; pass++) {
		const out = new Map([...sides.keys()].map(ch => [ch, {left: [] as number[], right: [] as number[]}]));
		for (const {a, b, gap, spaces} of gaps)
			if (!spaces) {
				const e = (gap - sides.get(a)!.right - sides.get(b)!.left) / 2;
				out.get(a)!.right.push(e);
				out.get(b)!.left.push(e);
			}
		const mean = (v: number[]) => v.length ? v.reduce((a, b) => a + b) / v.length : 0;
		for (const [ch, {left, right}] of out) {
			const s = sides.get(ch)!;
			sides.set(ch, {left: s.left + mean(left), right: s.right + mean(right)});
		}
	}

	const glyphs = new Map<string, {curve: curveVertex[], advance: number}>();
	for (const [ch, all] of seen) {
		// (the most usual of them, if there are several)
		const w = median(all.map(g => g.width))!, h = median(all.map(g => g.height))!, off = (g: typeof all[0]) => Math.abs(g.width - w) + Math.abs(g.height - h) + 0.01 * g.cost;
		const {curve, width} = all.reduce((a, b) => off(b) < off(a) ? b : a), {left, right} = sides.get(ch)!;
		glyphs.set(ch, {curve: curve.map(v => curveVertex(Math.round(v.x + left * UPM), Math.round(v.y), v.flags)), advance: Math.max(0, Math.round((left + width + right) * UPM))});
	}
	const spaces = gaps.filter(g => g.spaces).map(g => (g.gap - sides.get(g.a)!.right - sides.get(g.b)!.left) / g.spaces);
	const ctx = measuring();
	setFont(ctx, {...face, size: UPM, tracking: 0});
	// (a space or two say little, as the bearings either side are not sure: they are weighed with that of the layout's font)
	glyphs.set(' ', {curve: [], advance: Math.round((Math.max(0.1, median(spaces) ?? 0) * UPM * spaces.length + ctx.measureText(' ').width) / (spaces.length + 1))});
	return glyphs;
}

/** Makes a font of a text layer's letters, from its own pixels (as the file made them), and tells `note` how it goes; it is there to use, and kept,
 *  when it is made. */
async function makeFont(spec: TextSpec, target: PlacedPixels<4>, note: (note: string) => void, stopped: () => boolean): Promise<InstalledFont | undefined> {
	note('Reading the letters…');
	await new Promise(r => setTimeout(r));		// (so that it is seen)
	const glyphs	= tracedGlyphs(spec, target);
	const read		= CHARS.flatMap((ch, i) => { const g = glyphs.get(ch); return g ? readGlyph(g.curve, UPM, g.advance, i) ?? [] : []; });
	if (read.length < FEWEST)
		throw new Error(`Too few letters could be told apart (${read.length})`);

	const memory	= await readFont(budgeted(read), UPM);
	const others	= CHARS.flatMap((ch, i) => glyphs.has(ch) ? [] : [i]), stop = new AbortController();
	const made: NewFont['glyphs'] = [...glyphs, ['\u00a0', glyphs.get(' ')!] as const].map(([ch, g]) => ({code: ch.codePointAt(0)!, ...g}));
	if (stopped())
		return;
	try {
		await writeChars(memory, others, UPM, (k, curve, advance) => {
			if (curve.length)
				made.push({code: CHARS[others[k]].codePointAt(0)!, curve, advance: Math.max(0, advance)});
			if (stopped())
				stop.abort();
			else if (!(k % 16))
				note(`Writing the others… ${k} of ${others.length}`);
		}, stop.signal);
	} catch (e) {
		if (stop.signal.aborted)
			return;
		throw e;
	}
	const {font, bold, italic} = spec.runs[0].style, face = faceOf(font);
	const result	= await RPC<InstalledFont>({command: 'makeFont', font: {family: face.family, bold: face.bold || bold, italic: face.italic || italic, upm: UPM, glyphs: made}});
	const add		= () => { if (!installed.some(f => f.postscript === result.postscript)) setInstalledFonts([...installed, result]); };
	add();
	askFonts().all.then(add);		// (the list may have been asked for before there was this one)
	return result;
}

//-----------------------------------------------------------------------------
//	outlines
//-----------------------------------------------------------------------------

/** The runs there are in a laid-out text, and the colour of the first of them. */
function glyphRuns(spec: TextSpec, lines: Line[]) {
	const ctx = measuring(), runs: GlyphRun[] = [];
	let colour: RGB | undefined;
	for (const line of lines) {
		let x = line.left;
		for (const piece of line.pieces) {
			const style = piece.style, face = faceOf(style.font);
			setFont(ctx, style);
			colour ??= style.colour;
			const chars: GlyphRun['chars'] = [];
			let i = 0;
			for (const ch of piece.text) {
				chars.push({ch, x: ctx.measureText(piece.text.slice(0, i)).width * style.hscale});
				i += ch.length;
			}
			runs.push({font: style.font, family: face.family, bold: face.bold || style.bold, italic: face.italic || style.italic, size: style.size, hscale: style.hscale, vscale: style.vscale, x, y: line.baseline, chars});
			x += piece.width;
		}
	}
	return {runs, colour};
}

/** Contours of cubics (in the text's units) carried to the canvas: through the warp, if there is one, and the transform. A warp bends what is
 *  between a segment's ends, so each is cut into pieces first. Contours come back closed, ending where they began. */
function textCurve(spec: TextSpec, area: float2.extent, curve: curveVertex[]): curveVertex[] {
	const map = textMap(spec, area), parts = textWarp(spec) ? 8 : 1;
	const out: curveVertex[] = [];
	for (let i = 0; i < curve.length;) {
		let end = i + 1;
		while (end < curve.length && curve[end].flags !== ON_BEGIN)
			end++;
		const pts = curve.slice(i, end);
		i = end;
		const first = pts[0];
		const put = (p: {x: number, y: number}, flags: number) => out.push(makeCurveVertex(map(float2(p.x, p.y)), flags));
		put(first, ON_BEGIN);
		let from = first;
		for (let k = 1; k < pts.length;) {
			const cubic = pts[k].flags === OFF_BEZ3 && pts[k + 1]?.flags === OFF_BEZ3 && pts[k + 2];
			const to = cubic ? pts[k + 2] : pts[k], p1 = cubic ? pts[k] : from, p2 = cubic ? pts[k + 1] : to;
			k += cubic ? 3 : 1;
			if (parts === 1 && !cubic) {
				put(to, ON_CURVE);		// (a line is its ends)
			} else {
				// the segment cut in parts, each a cubic of the same curve
				const at = (t: number) => {
					const u = 1 - t, m = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t];
					return {x: m[0] * from.x + m[1] * p1.x + m[2] * p2.x + m[3] * to.x, y: m[0] * from.y + m[1] * p1.y + m[2] * p2.y + m[3] * to.y};
				};
				const slope = (t: number) => {
					const u = 1 - t;
					return {x: 3 * (u * u * (p1.x - from.x) + 2 * u * t * (p2.x - p1.x) + t * t * (to.x - p2.x)), y: 3 * (u * u * (p1.y - from.y) + 2 * u * t * (p2.y - p1.y) + t * t * (to.y - p2.y))};
				};
				for (let j = 0; j < parts; j++) {
					const t0 = j / parts, t1 = (j + 1) / parts, s0 = slope(t0), s1 = slope(t1), p0 = at(t0), q = at(t1), dt = (t1 - t0) / 3;
					put({x: p0.x + s0.x * dt, y: p0.y + s0.y * dt}, OFF_BEZ3);
					put({x: q.x - s1.x * dt, y: q.y - s1.y * dt}, OFF_BEZ3);
					put(j === parts - 1 ? to : q, ON_CURVE);
				}
			}
			from = to;
		}
		// (it comes back to where it began, which ends it: a contour that is closed does not end in ON_END)
		if (from.x !== first.x || from.y !== first.y)
			put(first, ON_CURVE);
	}
	return out;
}
