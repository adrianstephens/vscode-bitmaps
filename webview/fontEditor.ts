// The font viewer's page: a grid of the font's glyphs, drawn from outlines the extension sends as they scroll into
// view, a line of sample text set in the font, and the metrics of the glyph that is selected.
import { vscode, createElement, createSVGElement, RPC, handleResult, Splitter } from '@isopodlabs/vscode_utils/webview/shared.js';
import { Tree } from '@isopodlabs/vscode_utils/webview/tree.js';
import { PathEditor, type DragHandler, ViewOptions, svgPath, simplifyPoints, fitStroke, View, DEFAULT_OPTIONS } from './common/pathedit.js';
import { slicePixels } from './common/pixels.js';
import { Guides, type Guide } from './common/guides.js';
import { svgFace, toggleItem, type CascadeItem } from './common/cascade.js';
import { createSession } from './common/svgsession.js';
import { Steps } from './common/history.js';
import { curveVertex } from '@isopodlabs/planar';
import { readFont, writeChars, reference, draw, pictures, outline, LETTERS, type FontNetwork, readGlyph, BUDGET, CHARS, type Read } from './common/fontsynth.js';
import { float2 } from '@isopodlabs/maths/vector';

export interface FontInfo {
	file:		string;
	faces:		string[];						// the names of the fonts in a collection
	face:		number;
	family:		string;
	style:		string;
	numGlyphs:	number;
	unitsPerEm:	number;
	ascent:		number;
	descent:	number;							// negative, below the baseline
	lineGap:	number;
	advances:	number[];						// per glyph
	mapping?:	number[];						// unicode -> glyph
	unicodes:	Record<number, number[]>;		// glyph -> the codepoints that map to it
	names:		[string, string][];
	convertible?: boolean;			// whether it can be converted to TrueType outlines
	editable?:	boolean;			// whether its glyphs can be edited and saved
	cff?:		boolean;			// whether its outlines are CFF's: cubics, hinted by stems and alignment zones
}

// one entry of a table, as the tree shows it
export interface TableNode {
	key?:		string;
	type:		'string' | 'number' | 'bigint' | 'boolean' | 'null' | 'bytes' | 'array' | 'object' | 'error';
	value:		string;
	count?:		number;			// entries, when it has any to open
}

// what the inspector draws of a glyph
export interface GlyphDetail {
	path:		string;			// its outline, y down
	points:		curveVertex[];	// each point as the font stores it, y down; flags 0 begins a contour
	markup:		string;			// its drawing, in colour where it has one
	colored?:	boolean;		// whether that drawing has colours of its own
	components:	number[];		// the glyphs a composite is made of
	error?:		string;			// why its outline could not be read
	svg?:		{text: string, editable: boolean};	// its drawing in colour, as a document of its own: edited in place of its outline
	spacing?:	boolean;		// whether it has an advance of its own to change
	bitmap?:	{ppem: number, editable: boolean};	// the picture it has at the largest size, which the bitmap editor can open
	stems?:		Guide[];		// a CFF glyph's stems, as bands (y down)
	zones?:		Guide[];		// and the alignment zones it is hinted with, which other glyphs share
	std?:		{h?: number, v?: number};	// the standard widths of its stems
}

export type MessageOut =
	| {command: 'ready'}
	| {command: 'error', message: string}
	| {command: 'face', face: number}
	| {command: 'getGlyphs', ids: number[]}
	| {command: 'getTable', path: string[]}
	| {command: 'getGlyphDetail', id: number}
	| {command: 'status', text: string}
	| {command: 'convertFont'}
	| {command: 'editGlyph', id: number, points: curveVertex[], stems?: Guide[], label: string, continues?: boolean}
	| {command: 'editZones', id: number, zones: Guide[], label: string, continues?: boolean}
	| {command: 'editGlyphSvg', id: number, text: string, label: string, continues?: boolean}
	| {command: 'editSpacing', id: number, advance?: number, bearing?: number, label: string, continues?: boolean}	// id -1: every glyph's advance changed by `advance`
	| {command: 'editGlyphBitmap', id: number}
	| {command: 'shapePoints', name: string, attributes: Record<string, string>}
	| {command: 'addCharacters', added: {code: number, points: curveVertex[], advance: number}[], label: string}
	| {command: 'glyphCurves', ids: number[]}			// each glyph's outline as the font has it (y up), composites made of their parts (and which are)
	| {command: 'model', name: FontNetwork};			// result: ArrayBuffer (the network's ONNX file, which the extension fetches the first time)

export type MessageIn =
	| {command: 'font', info: FontInfo}
	| {command: 'glyphChanged', id: number, own?: boolean, advance?: number}
	| {command: 'error', message: string}
	| {command: 'fitToWindow'};

const $		= <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const post	= (message: MessageOut) => vscode.postMessage(message);

const grid		= $('font-grid');
const detail	= $('font-detail');
const meta		= $('font-meta');
const sampleIn	= $<HTMLInputElement>('font-sample');
const sampleOut	= $('font-sample-out');
const sizeIn	= $<HTMLInputElement>('font-size');
const sampleBox	= $('font-sample-box');
const mappedIn	= $<HTMLInputElement>('font-unicode');
const faceSel	= $<HTMLSelectElement>('font-face');
const errorBox	= $('scad-error');

const num = (n: number) => +n.toFixed(2);

let info:		FontInfo | undefined;
let shown:		number[] = [];						// the glyph ids in the grid
let selected	= -1;
const markup	= new Map<number, string>();		// outlines already fetched
const waiting	= new Map<number, Set<SVGElement>>();
const pending	= new Set<number>();

const hex = (cp: number) => 'U+' + cp.toString(16).toUpperCase().padStart(4, '0');
const char = (cp: number) => cp < 0x20 || (cp >= 0x7F && cp < 0xA0) ? '' : String.fromCodePoint(cp);

// an <svg> of one glyph, with the glyph's em box and its vertical metrics as the frame
function glyphSvg(id: number, f: FontInfo) {
	const adv = f.advances[id] ?? f.unitsPerEm, pad = f.unitsPerEm * 0.1;
	const svg = createSVGElement('svg', {viewBox: `${-pad} ${-f.ascent - pad} ${adv + pad * 2} ${f.ascent - f.descent + pad * 2}`});
	svg.dataset.glyph = String(id);
	fill(svg, id);
	return svg;
}

// a glyph's drawing with its ids its own, since the ids of different glyphs' gradients and parts would otherwise meet in one page
function scopeIds(markup: string, id: number) {
	if (!markup.includes('id="'))
		return markup;
	const prefix = `g${id}-`;
	return markup.replace(/\bid="([^"]*)"/g, `id="${prefix}$1"`).replace(/url\(#([^)]+)\)/g, `url(#${prefix}$1)`).replace(/href="#/g, `href="#${prefix}`);
}

// draws the glyph's outlines into an <svg> if they are here, and asks for them if not
function fill(svg: SVGElement, id: number) {
	const m = markup.get(id);
	if (m !== undefined) {
		svg.querySelector('.outline')?.remove();
		svg.appendChild(createSVGElement('g', {class: 'outline'}, {innerHTML: scopeIds(m, id)}));
		return;
	}
	if (!waiting.has(id))
		waiting.set(id, new Set());
	waiting.get(id)!.add(svg);
	request(id);
}

let timer = 0;
function request(id: number) {
	if (pending.has(id))
		return;
	pending.add(id);
	clearTimeout(timer);
	timer = window.setTimeout(flush, 30);
}

function flush() {
	const ids = [...pending].slice(0, 256);
	ids.forEach(id => pending.delete(id));
	if (!ids.length)
		return;
	RPC<Record<number, string>>({command: 'getGlyphs', ids})
		.then(result => {
			for (const id of ids) {
				markup.set(id, result[id] ?? '');
				for (const svg of waiting.get(id) ?? [])
					if (svg.isConnected)
						fill(svg, id);
				waiting.delete(id);
			}
		})
		.catch(error => showError(String(error?.message ?? error)));
	if (pending.size)
		timer = window.setTimeout(flush, 0);
}

//--- the grid ----------------------------------------------------------------

const observer = new IntersectionObserver(entries => {
	for (const e of entries) {
		if (!e.isIntersecting)
			continue;
		const cell = e.target as HTMLElement;
		observer.unobserve(cell);
		const id = +cell.dataset.id!;
		cell.insertBefore(glyphSvg(id, info!), cell.firstChild);
	}
}, {root: grid, rootMargin: '300px'});

function buildGrid() {
	const f = info!;
	observer.disconnect();
	grid.textContent = '';
	shown = [];

	const frag = document.createDocumentFragment();
	const put = (cp: number | undefined, id: number) => {
		shown.push(id);
		const cell = createElement('div', {className: 'glyph-cell', dataset: {id: String(id)}});
		cell.appendChild(createElement('span', {textContent: cp !== undefined ? hex(cp) : `#${id}`}));
		frag.appendChild(cell);
	}

	if (mappedIn.checked && f.mapping) {
		for (const cp in f.mapping)
			put(+cp, f.mapping[cp]);
	} else {
		for (let id = 0; id < f.numGlyphs; id++)
			put(f.unicodes[id]?.[0], id);
	}

	grid.appendChild(frag);
	grid.querySelectorAll('.glyph-cell').forEach(c => observer.observe(c));
	if (selected >= 0)
		select(selected);
}

grid.addEventListener('dblclick', e => {
	const cell = (e.target as HTMLElement).closest<HTMLElement>('.glyph-cell');
	if (cell)
		inspect(+cell.dataset.id!);
});
detail.addEventListener('click', e => {
	if (selected >= 0 && (e.target as Element).closest('svg'))
		inspect(selected);
});

grid.addEventListener('click', e => {
	const cell = (e.target as HTMLElement).closest<HTMLElement>('.glyph-cell');
	if (cell)
		select(+cell.dataset.id!);
});

//--- the selected glyph ------------------------------------------------------

function select(id: number) {
	const f = info!;
	selected = id;
	grid.querySelectorAll('.selected').forEach(c => c.classList.remove('selected'));
	grid.querySelector(`[data-id="${id}"]`)?.classList.add('selected');

	detail.textContent = '';

	const svg	= glyphSvg(id, f);
	const adv	= f.advances[id] ?? f.unitsPerEm, pad = f.unitsPerEm * 0.1;
	svg.appendChild(createSVGElement('g', {class: 'guides', 'stroke-width': f.unitsPerEm / 200}, {innerHTML: `
		<line x1="${-pad}" x2="${adv + pad}" y1="0" y2="0" class="base"/>
		<line x1="${-pad}" x2="${adv + pad}" y1="${-f.ascent}" y2="${-f.ascent}"/>
		<line x1="${-pad}" x2="${adv + pad}" y1="${-f.descent}" y2="${-f.descent}"/>
		<line x1="0" x2="0" y1="${-f.ascent}" y2="${-f.descent}"/>
		<line x1="${adv}" x2="${adv}" y1="${-f.ascent}" y2="${-f.descent}"/>`}));

	detail.appendChild(svg);

	const rows: [string, string][] = [
		['Glyph',	`${id} of ${f.numGlyphs}`],
		['Advance',	`${f.advances[id] ?? 0} units`],
		['Unicode',	f.unicodes[id] ? f.unicodes[id].map(cp => `${hex(cp)}${char(cp) ? ' ' + char(cp) : ''}`).join(', ') : 'unmapped'],
	];
	detail.appendChild(table(rows));
}

function table(rows: [string, string][]) {
	const t = createElement('table');
	for (const [k, v] of rows) {
		const tr = t.insertRow();
		tr.insertCell().textContent = k;
		tr.insertCell().textContent = v;
	}
	return t;
}

//--- the inspector -----------------------------------------------------------

const inspector		= $('font-inspector');
const inspView		= $('insp-view');
// what is said about what is under the pointer goes to the editor's status bar, which the extension owns
let lastStatus = '';
const inspStatus = {
	set textContent(text: string) {
		if (text !== lastStatus)
			post({command: 'status', text: lastStatus = text});
	}
};

let inspecting	= -1;
let glyph:		GlyphDetail | undefined;
let colourMode	= false;		// whether the glyph's drawing in colour is what is edited, and not its outline
const outlineSteps = new Steps;	// the steps of what is done to the outline a step at a time (nudges), which are one edit

// the glyph's outline, drawn over its metrics in the view the SVG editor shares, and edited as points
class GlyphEditor extends PathEditor {
	protected extraViews = ['metrics', 'fill'];
	protected yUp = true;

	constructor(readonly host: HTMLElement, readonly options = new ViewOptions(DEFAULT_OPTIONS)) {
		super(host, options);
		this.attach();
		new ResizeObserver(() => this.draw()).observe(host);
	}
	
	points()				{ return glyph?.points; }
	simplifyPoints(points: curveVertex[], tol: number) { return simplifyPoints(points, tol, !!info?.cff); }
	// (a CFF font's controls may be cubic)
	outlines(cff: boolean)	{ this.cubic = cff; }
	// a glyph is edited when the font can be written and the glyph is a plain outline (not made of other glyphs)
	canEdit()				{ return !!(info?.editable && glyph && !glyph.components.length && !glyph.error); }
	active()				{ return !!info && inspecting >= 0 && !colourMode; }
	status(text: string)	{ inspStatus.textContent = text; }

	// (a step of a nudge, say, of the same thing as the one before it changes that edit)
	commit(label: string, key?: string) {
		if (inspecting >= 0 && glyph) {
			const continues = key !== undefined && outlineSteps.step(`${inspecting} ${key}`, label);
			if (key === undefined)
				outlineSteps.end();
			if (info?.cff)
				followStems(glyph.points);
			post({command: 'editGlyph', id: inspecting, points: glyph.points, stems: info?.cff ? [...stems.list] : undefined, label, continues});
		}
	}

	// a CFF glyph's stems and zones are shown and edited where its outline is
	private hinting() {
		return !!info?.cff && this.canEdit() && this.option('hints');
	}
	protected bands() {
		return this.hinting() ? [zones, stems] : [];
	}

	// a stem going up (or right) from a place on a ruler, of the standard width; and on the left ruler, a zone going up from there, or down
	// from a place at or below the baseline (where the baseline's own overshoot goes)
	protected rulerItems(horizontal: boolean, at: number): CascadeItem[] {
		if (!this.hinting())
			return [];
		const v = Math.round(at), shown = horizontal ? -v : v, axis = horizontal ? 'y' : 'x';
		const redraw = () => this.draw();
		const width = (horizontal ? glyph!.std?.h : glyph!.std?.v) ?? Math.round(info!.unitsPerEm * 0.08), deep = Math.round(info!.unitsPerEm * 0.015);
		return [
			op(`stem-${axis}`, horizontal ? hintIcons.hstem : hintIcons.vstem, `${horizontal ? 'Horizontal' : 'Vertical'} stem from ${axis} = ${shown}, ${width} wide`,
				() => stems.add(redraw, [{at: horizontal ? v - width : v, horizontal, width}])),
			...horizontal ? [op('zone-here', hintIcons.zone, `Alignment zone from y = ${shown}`, () => {
				zones.add(redraw, [{at: shown > 0 ? v - deep : v, horizontal, width: deep}]);
			})] : [],
		];
	}

	// the stems across the on-curve points selected, each way that they span
	private selectionStems(): CascadeItem[] {
		const p = glyph?.points;
		const redraw = () => this.draw();

		const ons = p && this.hinting() ? [...this.selection].filter(i => p[i] && p[i].flags !== 2 && p[i].flags !== 3).map(i => float2(p[i].x, p[i].y)) : [];
		if (ons.length < 2)
			return [];
		const box = float2.extent.from(ons), size = box.size();
		return [
			...size.y > 0 ? [op('stem-across-y', hintIcons.hstem, `Horizontal stem across the selected points, ${size.y} wide`, () => stems.add(redraw, [{at: box.min.y, horizontal: true, width: size.y}]))] : [],
			...size.x > 0 ? [op('stem-across-x', hintIcons.vstem, `Vertical stem across the selected points, ${size.x} wide`, () => stems.add(redraw, [{at: box.min.x, horizontal: false, width: size.x}]))] : [],
		];
	}

	draw() {
		super.draw();
	}

	// the advance line and the origin line are dragged: the first changes the advance, the second moves the origin, which changes the left
	// side bearing (the advance with it, so the space after the ink is kept). The ink stays where it is on the screen: the view is moved
	// by as much as the origin, so that the line goes with the pointer.
	private spacingLine(at: float2): 'advance' | 'origin' | undefined {
		if (!info?.editable || !glyph?.spacing || colourMode || inspecting < 0)
			return;
		const {s, t} = editor.view, x = (v: number) => v * s + t.x, near = (v: number) => Math.abs(x(v) - at.x) < 6;
		if (near(info.advances[inspecting] ?? 0))
			return 'advance';
		if (near(0) && glyph.points.length && !glyph.components.length)
			return 'origin';
	}

	protected hoverCursor(at: float2) {
		return this.spacingLine(at) ? 'ew-resize' : undefined;
	}

	protected capture(press: PointerEvent, at: float2): DragHandler | undefined {
		const line = this.spacingLine(at);
		if (!line)
			return;
		const id = inspecting, adv0 = info!.advances[id] ?? 0, orig = glyph!.points.map(v => ({...v}));
		const min = Math.min(...orig.map(v => v.x)), t0 = editor.view.t, s = editor.view.s, x0 = press.clientX;
		const label = line === 'advance' ? 'Change advance' : 'Change left side bearing';
		let last = 0;
		const post1 = (dx: number, continues: boolean) => post({command: 'editSpacing', id, advance: Math.max(0, line === 'origin' ? adv0 - dx : adv0 + dx), bearing: line === 'origin' ? min - dx : undefined, label, continues});
		outlineSteps.end();
		return {
			// (from the pointer's screen position, as the view that maps it to the world moves with the origin)
			raw: true,
			move: (_d, e) => {
				const dx = Math.round((e.clientX - x0) / s);
				if (dx === last)
					return;
				const first = last === 0 && outlineSteps.step(`${id} spacing ${line}`, label) === false;
				last = dx;
				// shown at once; the font's answer replaces it
				if (line === 'advance')
					info!.advances[id] = Math.max(0, adv0 + dx);
				else if (glyph) {
					info!.advances[id] = Math.max(0, adv0 - dx);
					glyph.points = orig.map(v => ({...v, x: v.x - dx}));
					editor.view.t = t0.add(float2(dx * s, 0));
					inspStatus.textContent = `left bearing ${min - dx}`;
				}
				post1(dx, !first);
				this.draw();
			},
			end: moved => {
				// what the font has now (the page did not take its answers while dragging)
				if (moved)
					glyphChanged(id, true, info!.advances[id]);
			},
		};
	}

	protected paper(view: View, w: number, h: number) {
		let back = '';

		if (this.option('metrics'))
			back += this.metricGuides(view, w, h);
			
		return back;
		
	}

	// the extent of what the glyph occupies: its advance and the font's vertical metrics, and any ink outside them
	bounds() {
		const f = info!;
		return float2.extent.from([float2(0, -f.ascent), float2(f.advances[inspecting] || f.unitsPerEm, -f.descent)])
			.addFrom((glyph?.points ?? []).map(v => float2(v.x, v.y)));
	}

	metricGuides(view: View, w: number, h: number) {
		const {s, t} = view, L = this.rulerSize(view, w, h).x + 4;	// (the labels clear of the left ruler)
		const X = (x: number) => x * s + t.x, Y = (y: number) => y * s + t.y;
		const f = info!, adv = f.advances[inspecting] ?? 0;
		const line = (cls: string, x1: number, y1: number, x2: number, y2: number, label: string, lx: number, ly: number) =>
			`<line class="${cls}" x1="${num(x1)}" y1="${num(y1)}" x2="${num(x2)}" y2="${num(y2)}"/><text class="insp-metric" x="${num(lx)}" y="${num(ly)}">${label}</text>`;
		return [
			line('insp-base', 0, Y(0), w, Y(0), 'baseline', L, Y(0) - 3),
			line('insp-metric-line', 0, Y(-f.ascent), w, Y(-f.ascent), `ascent ${f.ascent}`, L, Y(-f.ascent) - 3),
			line('insp-metric-line', 0, Y(-f.descent), w, Y(-f.descent), `descent ${f.descent}`, L, Y(-f.descent) - 3),
			line('insp-metric-line', X(0), 0, X(0), h, 'origin', X(0) + 3, h - 4),
			line('insp-metric-line', X(adv), 0, X(adv), h, 'advance', X(adv) + 3, h - 4),
		].join('');
	}

	// an outline that can be edited is drawn from the points being edited, a colour glyph in colours that come from other
	// glyphs and not from the outline being edited
	//protected outline() {
	//	return glyph ? this.canEdit() ? svgPath(glyph.points) : glyph.path : '';
	//}

	protected updateContent(g: SVGGElement) {
		const painted = !!glyph && (glyph.colored || !this.canEdit());
		const markup = !glyph ? '' : painted ? glyph.markup : `<path fill="currentColor" fill-rule="nonzero" d="${this.canEdit() ? svgPath(glyph.points) : glyph.path}"/>`;
		g.innerHTML = this.option('fill') && markup ? `<g class="insp-fill${glyph?.colored ? ' colored' : ''}">${markup}</g>` : '';
	}

	describe() {
		if (!glyph)
			return 'loading…';
		const f = info!, n = glyph.points.length, contours = glyph.points.filter(v => v.flags === 0).length;
		return [
			`${n} points, ${contours} contour${contours === 1 ? '' : 's'}`,
			glyph.components.length ? `composite of ${glyph.components.join(', ')}` : '',
			glyph.error ?? (glyph.markup && !n ? 'drawn as a bitmap or in colour' : ''),
			glyph.stems?.length ? `${glyph.stems.length} stem${glyph.stems.length === 1 ? '' : 's'}` : '',
			this.canEdit() ? 'drag a point to edit; right-click for more' : f.editable ? 'a composite: right-click to decompose it' : 'read only',
		].filter(Boolean).join(' · ');
	}

	protected formatPoint(x: number, y: number) {
		return `(${x}, ${-y})`;
	}
	protected defaultSize() {
		return info!.unitsPerEm / 5;
	}
	protected readOnlyReason() {
		return info?.editable && glyph?.components.length ? 'a composite: right-click and choose Decompose to edit it'
			: 'this font cannot be edited';
	}

	protected pageItems(): CascadeItem[] {
		const items = [...glyphItems(), ...this.selectionStems()];
		if (!this.canEdit() && info?.editable && glyph?.components.length)
			items.push(op('decompose', '<rect x="2" y="2" width="12" height="12"/><path d="M8 2V14M2 8H14"/>', 'Decompose the composite into plain outlines', () => this.commit('Decompose glyph')));
		if (info?.convertible)
			items.push(op('convert', '<path d="M3 13C3 4 8 2 13 3"/><path d="M3 3L13 13" stroke-dasharray="2 2"/>', 'Convert to TrueType outlines', () => post({command: 'convertFont'})));
		return items;
	}
}

const op = (id: string, icon: string, caption: string, run: () => void): CascadeItem => ({id, face: () => svgFace(icon), caption: () => caption, select: () => { run(); }});

const hintIcons = {
	hstem:	'<path d="M1.5 5.5h13M1.5 10.5h13"/><path d="M8 6.5v3"/>',
	vstem:	'<path d="M5.5 1.5v13M10.5 1.5v13"/><path d="M6.5 8h3"/>',
	zone:	'<path d="M1.5 6.5h13M1.5 9.5h13" stroke-dasharray="2 1.5"/>',
};

// The stems follow the outline: an edge that on-curve points were on before an edit goes to where they are after it, if they are still
// level with each other (a ghost moves whole). An edit that adds or takes away points is not followed.
let pointsBefore: curveVertex[] = [];
function followStems(points: curveVertex[]) {
	const was = pointsBefore;
	pointsBefore = points.map(v => ({...v}));
	if (was.length !== points.length)
		return;
	const to = (v: number, horizontal: boolean) => {
		const on	= was.flatMap((p, i) => p.flags !== 2 && p.flags !== 3 && (horizontal ? p.y : p.x) === v ? [i] : []);
		const now	= new Set(on.map(i => horizontal ? points[i].y : points[i].x));
		return now.size === 1 ? [...now][0] : v;
	};
	stems.set(stems.list.map(g => {
		const a = to(g.at, g.horizontal), b = to(g.at + g.width!, g.horizontal);
		return g.edge ? {...g, at: g.edge === 'low' ? a : b - g.width!} : {...g, at: Math.min(a, b), width: Math.abs(b - a)};
	}));
}

// what the glyph inspector's menu offers over the glyph: leaving it, stepping through the glyphs, the colour drawing
function glyphItems(): CascadeItem[] {
	const op = (id: string, icon: string, caption: string, run: () => void): CascadeItem => ({id, face: () => svgFace(icon), caption: () => caption, select: () => { run(); }});
	const items = [
		op('back', '<path d="M10 3L5 8L10 13"/>', 'Back to the glyphs (Esc)', closeInspector),
		op('previous', '<path d="M3 8H13M7 4L3 8L7 12"/>', 'Previous glyph (←)', () => stepInspector(-1)),
		op('next', '<path d="M3 8H13M9 4L13 8L9 12"/>', 'Next glyph (→)', () => stepInspector(1)),
	];
	if (glyph?.bitmap)
		items.push(op('bitmap', '<rect x="2" y="3" width="12" height="10"/><circle cx="6" cy="7" r="1.3"/><path d="M3 12L7 8L10 11L12 9L14 12"/>', glyph.bitmap.editable ? 'Edit the bitmap in the bitmap editor' : 'Open the bitmap in the bitmap editor (it cannot be saved back to this font)', () => post({command: 'editGlyphBitmap', id: inspecting})));
	if (glyph?.svg)
		items.push(toggleItem({caption: 'Edit the colour drawing', face: svgFace('<circle cx="8" cy="8" r="6"/><circle cx="5.5" cy="6.5" r="1" fill="currentColor"/><circle cx="9" cy="5" r="1" fill="currentColor"/><circle cx="10.5" cy="9" r="1" fill="currentColor"/>'), get: () => colourMode, set: setColourMode, main: {id: 'colour'}}));
	return items;
}

const viewOptions = new ViewOptions({...DEFAULT_OPTIONS, snap: true, grid: true, metrics: true, hints: {label: 'Stems and zones', value: true, icon: hintIcons.hstem}});
const editor = new GlyphEditor(inspView, viewOptions);
editor.guides = new Guides();		// (the outline's and the colour drawing's, which are view state only: not kept in the font, nor undone)

// A CFF glyph's stems are part of its edit, with its outline. Its alignment zones are its private dictionary's, an edit of the font that
// the other glyphs drawn with it share; a private dictionary has at most 7 zones at or above the baseline and 5 below it.
const stems = new Guides((list, label, key) => {
	stems.set(list);
	editor.commit(label, key);
}, 'stem');
const zones = new Guides((list, label, key) => {
	if (list.filter(g => g.at <= 0).length > 7 || list.filter(g => g.at > 0).length > 5)
		return editor.refuse('a font has at most 7 alignment zones at or above the baseline, and 5 below it');
	const continues = key !== undefined && outlineSteps.step(`${inspecting} zones ${key}`, label);
	if (key === undefined)
		outlineSteps.end();
	zones.set(list);
	post({command: 'editZones', id: inspecting, zones: [...list], label, continues});
}, 'zone');

// the glyph as the font now has it: its outline, and its stems and zones, which the editor's bands are
function showGlyph(g: GlyphDetail) {
	glyph = g;
	pointsBefore = g.points.map(v => ({...v}));
	stems.reset(g.stems ?? []);
	zones.reset(g.zones ?? []);
}

// a glyph drawn in colour is edited as the SVG it is, by the editor the SVG viewer is: its elements as layers, each with a
// fill and a stroke, and the points of the one selected
const colour = createSession({
	view:			inspView,
	options:		viewOptions,
	pageItems: 	() => glyphItems(),
	tree:			$('font-layer-tree'),
	props:			$('font-layer-props'),
	active:			() => colourMode && inspecting >= 0,
	home:			() => `glyph${inspecting}`,
	metrics:			(view, w, h) => editor.metricGuides(view, w, h),
	guides:			editor.guides,
}, {
	save:			(text, label, continues) => post({command: 'editGlyphSvg', id: inspecting, text, label, continues}),
	shapePoints:	(name, attributes)	=> RPC<curveVertex[]>({command: 'shapePoints', name, attributes}),
	simplifyPoints:	(points, tol)		=> simplifyPoints(points, tol, true),
	fitStroke,
	status:			text				=> { inspStatus.textContent = text; },
	error:			message				=> message ? showError(message) : errorBox.classList.add('hidden'),
});

// the drawing in colour is what is edited, or the outline
function setColourMode(on: boolean) {
	colourMode = on && !!glyph?.svg;
	$('font-layers').classList.toggle('hidden', !colourMode);
	if (colourMode) {
		colour.load(glyph!.svg!.text, `glyph ${inspecting}`, !glyph!.svg!.editable);
		colour.editor.fit();
	}
	editor.draw();
	colour.editor.draw();
}

function inspect(id: number) {
	editor.reset();
	inspecting = id;
	glyph = undefined;
	colourMode = false;
	$('font-layers').classList.add('hidden');
	grid.classList.add('hidden');
	inspector.classList.remove('hidden');
	if (id !== selected)
		select(id);
	editor.draw();
	RPC<GlyphDetail>({command: 'getGlyphDetail', id})
		.then(g => {
			if (inspecting !== id)
				return;
			showGlyph(g);
			setColourMode(true);
			editor.fit();
		})
		.catch(error => showError(String(error?.message ?? error)));
}

// a glyph was changed, here or by an undo or redo: whatever shows it is drawn again from the font (and a change not made here ends
// a run of steps, which the font no longer has as its last edit)
function glyphChanged(id: number, own = false, advance?: number) {
	// (the answers to the steps of a drag come after the page has gone on, and are not what it shows)
	if (advance !== undefined && info && !editor.dragging)
		info.advances[id] = advance;
	if (!own)
		outlineSteps.end();
	markup.delete(id);
	// a drawing of the SVG table may share what it draws with others
	if (colourMode) {
		markup.clear();
		grid.querySelectorAll<SVGElement>('svg[data-glyph]').forEach(svg => fill(svg, +svg.dataset.glyph!));
	}
	grid.querySelectorAll<SVGElement>(`[data-id="${id}"] svg`).forEach(svg => fill(svg, id));
	if (selected === id)
		select(id);
	setSample();
	if (inspecting === id && !editor.dragging) {
		RPC<GlyphDetail>({command: 'getGlyphDetail', id})
			.then(g => {
				if (inspecting === id && !editor.dragging) {
					showGlyph(g);
					if (editor.picked >= g.points.length)
						editor.picked = -1;
					// what the colour editor has is what was just made, unless this is an undo or a redo
					if (colourMode && (!own || !g.svg))
						setColourMode(true);
					editor.draw();
				}
			})
			.catch(error => showError(String(error?.message ?? error)));
	}
}

function closeInspector() {
	if (inspecting < 0)
		return;
	inspecting = -1;
	inspStatus.textContent = '';
	inspector.classList.add('hidden');
	grid.classList.remove('hidden');
	grid.querySelector('.selected')?.scrollIntoView({block: 'nearest'});
}

function stepInspector(by: number) {
	const i = shown.indexOf(inspecting) + by;
	if (i >= 0 && i < shown.length)
		inspect(shown[i]);
}

document.addEventListener('keydown', e => {
	const target = e.target as HTMLInputElement;
	if (inspecting < 0 || target.tagName === 'SELECT' || (target.tagName === 'INPUT' && target.type !== 'checkbox'))
		return;
	if (!(colourMode ? colour.key(e) : editor.key(e))) {
		switch (e.key) {
			case 'Escape':		closeInspector(); break;
			case 'ArrowLeft':	stepInspector(-1); break;
			case 'ArrowRight':	stepInspector(1); break;
			default:			return;
		}
	}
	e.preventDefault();
});

//--- sample text -------------------------------------------------------------

// glyph for each codepoint of the text, which is all the page can do without the font's layout tables
// The sample is drawn from the font's glyphs, one for each character (no kerning or ligatures: the page has no layout
// engine), and edited through the hidden input that holds its text: the input takes the keys, the clipboard and input
// methods, and what is drawn is its text, caret and selection.
let sampleLayout: {x: number, ids: number[], scale: number} | undefined;

function setSample() {
	const f = info;
	sampleOut.textContent = '';
	if (!f)
		return;
	const reverse = new Map<number, number>();
	for (const [id, cps] of Object.entries(f.unicodes))
		for (const cp of cps)
			if (!reverse.has(cp))
				reverse.set(cp, +id);

	const chars = [...sampleIn.value];
	const size = Math.max(1, +sizeIn.value || 56), scale = size / f.unitsPerEm;
	const ids = chars.map(c => reverse.get(c.codePointAt(0)!) ?? 0);
	// the position of the text's start in font units of each character, as the caret is placed by them
	const starts: number[] = [];
	let x = 0;
	const svg = createSVGElement('svg');
	for (const id of ids) {
		const g = createSVGElement('g', {transform: `translate(${x} 0)`});
		svg.appendChild(g);
		fill(g as unknown as SVGElement, id);
		starts.push(x);
		x += (f.advances[id] ?? 0) + spacingPreview;
	}
	starts.push(x);

	// the selection and caret, by character: the input counts UTF-16 units, so astral characters are two
	const unit = (n: number) => [...sampleIn.value.slice(0, n)].length;
	const a = unit(sampleIn.selectionStart ?? 0), b = unit(sampleIn.selectionEnd ?? 0);
	const top = -f.ascent, height = f.ascent - f.descent;
	if (a !== b)
		svg.insertAdjacentHTML('afterbegin', `<rect class="sample-selection" x="${starts[a]}" y="${top}" width="${starts[b] - starts[a]}" height="${height}"/>`);
	else if (document.activeElement === sampleIn)
		svg.insertAdjacentHTML('beforeend', `<rect class="sample-caret" x="${starts[a] - f.unitsPerEm / 60}" y="${top}" width="${f.unitsPerEm / 30}" height="${height}"/>`);

	const width = Math.max(x + f.unitsPerEm / 30, 1);
	svg.setAttribute('viewBox', `0 ${top} ${width} ${height}`);
	svg.setAttribute('width', String(width * scale));
	svg.setAttribute('height', String(height * scale));
	sampleOut.appendChild(svg);
	sampleLayout = {x, ids, scale};
	sampleStarts = starts;
}
let sampleStarts: number[] = [];
let spacingPreview = 0;		// what an Alt-drag over the sample adds to every advance, until it is let go

// a click puts the caret in the gap nearest it, and a drag selects from where it began
function sampleIndexAt(clientX: number) {
	const svg = sampleOut.querySelector('svg');
	if (!svg || !sampleLayout)
		return 0;
	const x = (clientX - svg.getBoundingClientRect().left) / sampleLayout.scale;
	let best = 0;
	sampleStarts.forEach((s, i) => {
		if (Math.abs(s - x) < Math.abs(sampleStarts[best] - x))
			best = i;
	});
	return best;
}
const toUnits = (chars: number) => [...sampleIn.value].slice(0, chars).join('').length;

let sampleAnchor = -1;
// Alt-drag changes the spacing of the whole font: the letters at the pointer go with it, so every glyph's advance changes by the
// distance divided by the number of letters before the pointer. It is shown on the sample, and made one edit when let go.
let spacingDrag: {x: number, letters: number} | undefined;
sampleBox.addEventListener('pointerdown', e => {
	e.preventDefault();
	if (e.altKey && info?.editable && sampleLayout) {
		spacingDrag = {x: e.clientX, letters: Math.max(1, sampleIndexAt(e.clientX))};
		sampleBox.setPointerCapture(e.pointerId);
		return;
	}
	sampleIn.focus();
	sampleAnchor = sampleIndexAt(e.clientX);
	sampleBox.setPointerCapture(e.pointerId);
	const at = toUnits(sampleAnchor);
	sampleIn.setSelectionRange(at, at);
	setSample();
});
sampleBox.addEventListener('pointermove', e => {
	if (spacingDrag && sampleLayout) {
		spacingPreview = Math.round((e.clientX - spacingDrag.x) / sampleLayout.scale / spacingDrag.letters);
		inspStatus.textContent = `letter spacing ${spacingPreview >= 0 ? '+' : ''}${spacingPreview}`;
		setSample();
		return;
	}
	if (sampleAnchor < 0)
		return;
	const here = sampleIndexAt(e.clientX);
	sampleIn.setSelectionRange(toUnits(Math.min(sampleAnchor, here)), toUnits(Math.max(sampleAnchor, here)));
	setSample();
});
sampleBox.addEventListener('pointerup', () => {
	sampleAnchor = -1;
	if (spacingDrag) {
		const by = spacingPreview;
		spacingDrag = undefined;
		spacingPreview = 0;
		inspStatus.textContent = '';
		if (by)
			post({command: 'editSpacing', id: -1, advance: by, label: 'Letter spacing'});
		else
			setSample();
	}
});

// the wheel sets the size, as it zooms the inspector; a sideways wheel scrolls a long line
sampleBox.addEventListener('wheel', e => {
	if (Math.abs(e.deltaX) > Math.abs(e.deltaY))
		return;
	e.preventDefault();
	sizeIn.value = String(Math.round(Math.min(1000, Math.max(6, +sizeIn.value * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.002))))));
	setSample();
}, {passive: false});

//--- the tables -----------------------------------------------------------

// the shared tree: a table entry with entries of its own is a caret, whose children are asked for the first time it opens
const tablesView	= $('font-tables');
const tablesRoot	= createElement('div', {className: 'tree', tabIndex: 0});
tablesView.append(createElement('div', {className: 'tree-heading', textContent: 'Tables'}), tablesRoot);

const tablePaths	= new WeakMap<HTMLElement, string[]>();	// the path of each caret whose children are still to be read

const tablesTree	= new Tree(tablesRoot, (caret, down) => {
	const path = tablePaths.get(caret);
	if (!down || !path)
		return;
	tablePaths.delete(caret);
	RPC<TableNode[]>({command: 'getTable', path})
		.then(nodes => fillList(caret.querySelector<HTMLElement>(':scope > .children')!, path, nodes))
		.catch(error => {
			tablePaths.set(caret, path);	// so opening it again tries again
			tablesTree.close(caret);
			showError(String(error?.message ?? error));
		});
});
tablesTree.enableKeyboardNavigation(() => {});

// a click on a row puts the cursor there, and opens or closes it; the tree itself handles a click on the caret's arrow
tablesRoot.addEventListener('click', event => {
	const line = (event.target as HTMLElement).closest<HTMLElement>('.select');
	if (line) {
		tablesTree.setCursor(line);
		if (line.parentElement?.classList.contains('caret'))
			tablesTree.toggle(line.parentElement);
	}
});

function row(node: TableNode, path: string[]) {
	const line	= createElement(node.count ? 'span' : 'div', {className: 'select'});
	line.append(
		createElement('span', {className: 'tree-key', textContent: node.key ?? ''}),
		createElement('span', {className: 'tree-value ' + node.type, textContent: node.value})
	);
	if (!node.count)
		return line;

	const caret		= createElement('div', {className: 'caret'});
	caret.append(line, createElement('div', {className: 'children'}));
	tablePaths.set(caret, path);
	return caret;
}

function fillList(list: HTMLElement, path: string[], nodes: TableNode[]) {
	for (const node of nodes)
		list.appendChild(row(node, [...path, node.key!]));
	tablesTree.fixup(list);
}

async function buildTables() {
	tablesTree.setCursor(null, false);
	tablesRoot.textContent = '';
	try {
		fillList(tablesRoot, [], await RPC<TableNode[]>({command: 'getTable', path: []}));
	} catch (error: any) {
		showError(String(error?.message ?? error));
	}
}


//--- the splitter ------------------------------------------------------------

// the shared splitter sizes the side panel before it; the grid takes the rest
const splitter = new Splitter($('font-splitter'), () => {});
splitter.set(340);

//--- the font ----------------------------------------------------------------

function setFont(next: FontInfo) {
	const faceChanged = !info || info.face !== next.face;
	info = next;
	markup.clear();
	waiting.clear();
	pending.clear();
	errorBox.classList.add('hidden');

	editor.outlines(!!info.cff);
	faceSel.classList.toggle('hidden', info.faces.length < 2);
	fillButton.classList.toggle('hidden', !info.editable);
	faceSel.textContent = '';
	info.faces.forEach((name, i) => faceSel.add(new Option(name, String(i), false, i === info!.face)));

	if (faceChanged)
		selected = -1;
	inspecting = -1;
	inspStatus.textContent = '';
	inspector.classList.add('hidden');
	grid.classList.remove('hidden');
	meta.textContent = '';
	meta.appendChild(table([
		['File',		info.file],
		['Family',		info.family],
		['Style',		info.style],
		['Glyphs',		info.numGlyphs.toLocaleString()],
		['Mapped',		Object.keys(info.unicodes).length.toLocaleString()],
		['Units/em',	String(info.unitsPerEm)],
		['Ascent',		String(info.ascent)],
		['Descent',		String(info.descent)],
		['Line gap',	String(info.lineGap)],
		...info.names.filter(([k]) => !['Family', 'Style'].includes(k)),
	]));
	buildGrid();
	setSample();
	buildTables();
	if (selected < 0)
		detail.textContent = 'Select a glyph';
}

function showError(message: string) {
	errorBox.textContent = message;
	errorBox.classList.remove('hidden');
}

// ------- filling in the characters a font lacks (fontsynth.ts, strokemodel.ts)

const fillButton = createElement('button', {textContent: 'Fill missing characters…', className: 'hidden', title: 'Draw the characters this font lacks, in the style of those it has'});
$('font-toolbar').appendChild(fillButton);

// (a note beside the button, not the overlay of showError, which has no way to be dismissed)
const fillNote = createElement('span', {className: 'fill-note'});
$('font-toolbar').appendChild(fillNote);
const note = (message: string) => { fillNote.textContent = message; };

const FILL_MODELS = {
	strokes:		'Stroke model: every character it knows, from the strokes of those the font has',
	deepvecfont:	'DeepVecFont-v2: the letters A–Z a–z without an outline, from four the font has',
};
let fillModel: keyof typeof FILL_MODELS = 'strokes';

// The characters the font has no outline for are drawn by the model chosen, shown as they would be, and those chosen are set: an empty glyph
// given the outline drawn for it (and the advance, where the model gives one), a character with no glyph a new one.
async function fillMissing() {
	const f = info!, upm = f.unitsPerEm;
	const glyphOf = new Map<number, number>();
	for (const [g, codes] of Object.entries(f.unicodes))
		for (const cp of codes)
			glyphOf.set(cp, +g);
	const ids		= [...new Set([...CHARS, ...LETTERS].map(c => glyphOf.get(c.codePointAt(0)!)).filter(id => id !== undefined))];
	const glyphs	= await RPC<Record<number, {curve: curveVertex[], composite: boolean}>>({command: 'glyphCurves', ids});
	// each of `chars` with its glyph, if it has one; those with an outline, and those to draw: with no glyph (if `adding`), or an empty one (an
	// empty glyph several characters map to drawn for the first of them; and a composite with nothing drawn, as Greek Ε of an empty E, not at
	// all: it is drawn when its parts are)
	const sorted = (chars: string[], adding: boolean) => {
		const all = chars.map((c, i) => ({c, i, code: c.codePointAt(0)!, id: glyphOf.get(c.codePointAt(0)!)}));
		return {
			has:		all.filter(x => x.id !== undefined && glyphs[x.id].curve.length),
			targets:	all.filter((x, k) => x.id === undefined ? adding : !glyphs[x.id].curve.length && !glyphs[x.id].composite && all.findIndex(y => y.id === x.id) === k),
		};
	};

	const panel = createElement('div', {id: 'font-fill-panel'}), cells = createElement('div', {className: 'fill-cells'}), status = createElement('div', {className: 'fill-status'});
	const choice = createElement('select', {className: 'fill-model'});
	for (const [value, textContent] of Object.entries(FILL_MODELS))
		choice.appendChild(createElement('option', {value, textContent}));
	choice.value = fillModel;
	const accept = createElement('button', {textContent: 'Set'}), again = createElement('button', {textContent: 'Draw again'}), cancel = createElement('button', {textContent: 'Cancel'});
	const buttons = createElement('div', {className: 'fill-buttons'});
	buttons.append(accept, again, cancel);
	panel.append(createElement('div', {className: 'fill-title', textContent: 'Missing characters'}), choice, status, cells, buttons);
	$('font-body').appendChild(panel);

	// (advance: what the model made the glyph's, which is set too)
	type Drawn = {c: string, code: number, id?: number, points: curveVertex[], advance?: number, box: HTMLInputElement};
	const drawn: Drawn[] = [];
	let running: AbortController | undefined, seed = 1;		// running: the latest fill's, aborted when another starts or the panel closes
	const close = () => { running?.abort(); panel.remove(); document.removeEventListener('keydown', onKey, true); };
	const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
	const count = () => { const n = drawn.filter(d => d.box.checked).length; accept.textContent = `Set ${n} character${n === 1 ? '' : 's'}`; accept.toggleAttribute('disabled', !n); };
	// a character drawn (y down), in its advance, offered to be set
	const show = (d: Omit<Drawn, 'box'>, width: number, checked: boolean, title = '') => {
		const box = createElement('input', {type: 'checkbox', checked: checked && d.points.length > 0, disabled: !d.points.length, title});
		box.addEventListener('change', count);
		const svg = createSVGElement('svg', {viewBox: `0 ${-f.ascent} ${Math.max(width, 1)} ${f.ascent - f.descent}`});
		svg.innerHTML = `<path fill="currentColor" d="${svgPath(d.points)}"/><line class="insp-base" x1="0" x2="${width}" y1="0" y2="0"/>`;
		const cell = createElement('label', {className: 'fill-cell', title: `U+${d.code.toString(16).toUpperCase().padStart(4, '0')}${d.id === undefined ? ', a new glyph' : ''}`});
		cell.append(svg, createElement('span', {textContent: d.c}), box);
		cells.appendChild(cell);
		drawn.push({...d, box});
		count();
	};

	// the stroke model: what it reads is the characters the font has, in order, as many as the budget of points holds
	const strokes = async (signal: AbortSignal) => {
		const {has, targets} = sorted(CHARS, true);
		if (!targets.length)
			return void (status.textContent = 'This font has every character the stroke model knows.');
		if (has.length < 4)
			return void (status.textContent = 'This needs characters with outlines to go by, and this font has fewer than four.');
		const read: Read[] = [];
		let used = 0;
		for (const [k, x] of has.entries()) {
			signal.throwIfAborted();
			if (k % 8 === 0) {
				status.textContent = `Reading the font: ${k} of ${has.length} characters`;
				await new Promise(requestAnimationFrame);
			}
			const g = readGlyph(glyphs[x.id!].curve, upm, f.advances[x.id!], x.i);
			if (g && used + g.points.length <= BUDGET) {
				read.push(g);
				used += g.points.length;
			}
			if (used > BUDGET * 0.995)
				break;
		}
		status.textContent = `Writing ${targets.length} characters from ${read.length} it has`;
		const memory = await readFont(read, upm);
		await writeChars(memory, targets.map(t => t.i), upm, (k, outline, advance) => {
			const t = targets[k];
			show({c: t.c, code: t.code, id: t.id, points: outline.map(v => curveVertex(v.x, -v.y, v.flags)), advance}, advance, true);
			status.textContent = `Writing: ${drawn.length} of ${targets.length} characters`;
		}, signal);
		if (!signal.aborted)
			status.textContent = `${targets.length} character${targets.length === 1 ? '' : 's'} written from ${read.length} the font has${f.cff && targets.some(t => t.id === undefined) ? ' (a CFF font is given new glyphs only once converted to TrueType)' : ''}`;
	};

	// DeepVecFont: the letters with empty glyphs, from four letters it has (A B a b where they are, for it is what the network was shown most of),
	// drawn in the glyph's own advance
	const deepVecFont = async (signal: AbortSignal) => {
		const {has, targets} = sorted([...LETTERS], false);
		if (!targets.length)
			return void (status.textContent = 'Every letter of this font already has an outline.');
		const by = new Map(has.filter(x => !glyphs[x.id!].composite).map(x => [x.c, x.id!]));
		const from = [...new Set([...'ABab', ...LETTERS])].filter(c => by.has(c)).slice(0, 4);
		if (from.length < 4)
			return void (status.textContent = 'This needs four letters with outlines to go by, and this font has fewer.');
		const refs = from.map(c => reference(glyphs[by.get(c)!].curve.map(v => curveVertex(v.x, -v.y, v.flags)), f.advances[by.get(c)!], upm, draw)!);
		status.textContent = 'Drawing…';
		const images = await pictures(refs, seed);
		signal.throwIfAborted();
		for (const t of targets) {
			const i = LETTERS.indexOf(t.c), advance = f.advances[t.id!] || upm;
			// (the picture the network draws only reaches a little below the baseline, which cuts off a descender)
			show({c: t.c, code: t.code, id: t.id, points: outline(slicePixels(images, i * 64, 64), 64, upm, advance)}, advance, !'gjpqy'.includes(t.c),
				'gjpqy: the network draws no further down than the baseline, so these come out with their descenders cut off');
		}
		status.textContent = `${targets.length} letter${targets.length === 1 ? '' : 's'} without an outline, drawn in the style of ${from.join(' ')}`;
	};

	const start = async () => {
		running?.abort();
		const {signal} = running = new AbortController();
		cells.textContent = '';
		drawn.length = 0;
		count();
		again.classList.toggle('hidden', fillModel !== 'deepvecfont');
		again.toggleAttribute('disabled', true);
		try {
			await (fillModel === 'strokes' ? strokes : deepVecFont)(signal);
		} catch (error: any) {
			if (!signal.aborted)
				status.textContent = String(error?.message ?? error);
		}
		if (!signal.aborted)
			again.toggleAttribute('disabled', false);
	};

	accept.addEventListener('click', () => {
		const chosen = drawn.filter(d => d.box.checked), added = chosen.filter(d => d.id === undefined);
		for (const d of chosen.filter(d => d.id !== undefined)) {
			post({command: 'editGlyph', id: d.id!, points: d.points, label: `Draw ${d.c}`});
			if (d.advance !== undefined)
				post({command: 'editSpacing', id: d.id!, advance: d.advance, label: `Draw ${d.c}`});
		}
		if (added.length)
			post({command: 'addCharacters', added: added.map(d => ({code: d.code, points: d.points, advance: d.advance!})), label: `Add ${added.length} character${added.length === 1 ? '' : 's'}`});
		close();
	});
	choice.addEventListener('change', () => { fillModel = choice.value as keyof typeof FILL_MODELS; start(); });
	again.addEventListener('click', () => { seed++; start(); });
	cancel.addEventListener('click', close);
	document.addEventListener('keydown', onKey, true);
	await start();
}

fillButton.addEventListener('click', () => { note(''); fillMissing().catch(error => note(String(error?.message ?? error))); });

for (const type of ['input', 'focus', 'blur', 'keyup', 'select'])
	sampleIn.addEventListener(type, setSample);
sizeIn.addEventListener('input', setSample);
mappedIn.addEventListener('change', buildGrid);
faceSel.addEventListener('change', () => post({command: 'face', face: +faceSel.value}));

window.addEventListener('message', event => {
	if (handleResult(event.data))
		return;
	const message = event.data as MessageIn;
	switch (message.command) {
		case 'font':
			outlineSteps.end();
			setFont(message.info);
			break;
		case 'glyphChanged':
			glyphChanged(message.id, message.own, message.advance);
			break;
		case 'error':
			showError(message.message);
			break;
	}
});

post({command: 'ready'});
