// A menu of icons brought up at the pointer, which takes no room until it is wanted: the first strip runs down from the
// pointer, and the pointer resting on an icon brings out that icon's own strip beside it, across from a downward strip and
// down from an across one, so the strips step down and to the right. Moving to another icon of a strip takes back what came
// out of the one before. An icon may answer the wheel (to change a value it shows) as well as a click; one that does nothing
// when clicked passes the click back to the icon it came out of, so clicking a tool's option chooses the tool, and one that does
// nothing with the wheel passes that back in the same way, so the wheel over a preset turns its value. A value with a
// strip of presets can also be dragged: the left button held on it or on a preset, the pointer's place along the strip is the
// value. An icon with `drag` can be picked up and moved to another place in its strip (opt-in, per icon): it stays under the
// pointer along the strip while the others slide aside to make room.
// The icons of the strip under the pointer grow as it passes along them, as the Mac's dock's do (by --cascade-magnify, from the
// bitmaps.cascadeMagnify setting). The first strip grows both ways about the pointer, so the icon under it stays under it; the
// others stay against the icon they came out of and stretch away from it, and follow that icon as it moves.
// It knows nothing of what its items do; an editor describes them as CascadeItems. Styles are in assets/cascade.css.

import { createElement } from '@isopodlabs/vscode_utils/webview/shared.js';
import { float2 } from '@isopodlabs/maths/vector';
import { type RGB, RGBtoHex, RGBfromHex, RGBsame } from './colour.js';

export interface CascadeOptions {
	size:			number;
	magnify:		number;				// how much the icons grow under the pointer, as a fraction of their size (0: no magnification)
	glass:			boolean;			// the icons drawn as glass over the picture (see Glass), not as plain buttons
}

export interface CascadeDrag {
	begin():			void,
	to(place: number):	void,
	drop():				void
};

// a way of moving a layer as the menu's strip has it, which lists the last first
export function reversedDrag(r: CascadeDrag, count: () => number): CascadeDrag {
	return {begin: r.begin, to: (place: number) => r.to(count() - 1 - place), drop: r.drop};
}

export interface CascadeItem {
	id?:				string;				// the icon's data-id, for finding it from outside
	face():				string;				// the inside of the icon, as HTML: see svgFace, valueFace, swatchFace
	caption():			string;				// shown beside the icon while the pointer is on it
	children?():		CascadeItem[];		// the strip that comes out of this icon
	active?():			boolean | undefined;	// marked, as the current tool or the chosen option is; undefined: not known (as a toggle whose things differ), marked as neither
	// a click on it, or the right button let go on it: true keeps the menu open; up does what the icon it came out of does when chosen
	// (true, and nothing done, if that does nothing)
	select?(up: () => boolean | void | Promise<boolean | void>): boolean | void | Promise<boolean | void>;
	click?():			boolean | void;		// a click on this icon itself (not on one of its strip's that has no `select`): true if it took the click, which closes the menu
	wheel?(steps: number): number;			// the wheel turned over it (or over one of its strip's without wheel), with up positive; returns how much of steps was used
	gauge?():			number | undefined;	// where a value falls along the strip that comes out of this icon, drawn as a bar through it: in icons, 0 the middle of the first, 1.5 halfway from the second to the third (undefined: not known, the bar empty)
	scrub?(position: number): void;			// the pointer dragged to a place along that strip, in the same terms as gauge
	hover?(on: boolean): void;				// the pointer has come to rest on this icon, or gone from it to another
	track?:				number;				// a button this many pixels long along its strip, standing for the whole range of its owner's scrub (see sliderItem): a press on it sets the value there
	drag?:				CascadeDrag;
}

/** Items from different places made one list: of those with the same id, the later ones' strips come after the first's in its, and it
 *  stands where the last was (so each place can have its View item, and the page has one). Of two without strips the first is kept. */
export function mergeItems(items: CascadeItem[]): CascadeItem[] {
	const out: CascadeItem[] = [];
	for (const item of items) {
		const i = item.id === undefined ? -1 : out.findIndex(o => o.id === item.id);
		if (i < 0) {
			out.push(item);
			continue;
		}
		const [first] = out.splice(i, 1);
		const a = first.children, b = item.children;
		out.push(a && b ? {...first, children: () => mergeItems([...a.call(first), ...b.call(item)])} : first);
	}
	return out;
}

// faces

export const icons = {
	view:		'<path d="M1 8 C4 3 12 3 15 8 C12 13 4 13 1 8Z"/><circle cx="8" cy="8" r="2"/>',
	timer:		'<circle cx="8" cy="9" r="5"/><path d="M8 9V6M6.500 2h3"/>',
	transform:	'<path d="M4 3.5h8.5V12H4z"/><rect x="2.5" y="2" width="3" height="3" fill="currentColor"/><rect x="11" y="2" width="3" height="3" fill="currentColor"/><rect x="11" y="10.5" width="3" height="3" fill="currentColor"/><rect x="2.5" y="10.5" width="3" height="3" fill="currentColor"/>',
	image:		'<rect x="1.5" y="1.5" width="13" height="13" stroke-dasharray="2 1.5"/><path d="M5 11l6-6M8 5h3v3M5 8v3h3"/>',
	grid:		'<path d="M2 2H14V14H2ZM6 2V14M10 2V14M2 6H14M2 10H14"/>',
	metrics:	'<path d="M1 4H15M1 8H15M1 12H15" stroke-dasharray="3 2"/>',
	fill:		'<path d="M3 13C3 4 8 2 13 3C14 8 12 13 3 13Z" fill="currentColor" fill-opacity="0.45"/>',
};

export const svgFace = (body: string) =>
	`<svg viewBox="0 0 16 16" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" stroke-linecap="round">${body}</svg>`;

export const valueFace = (label: string, value: string) =>
	`<span class="cascade-value"><small>${label}</small>${value}</span>`;

// a face for a value not known: a dash, as an indeterminate checkbox has
export const unknownFace = svgFace('<path d="M4 8h8"/>');
export const UNKNOWN = '–';

export const swatchFace = (colour: string, second?: string) => second
	? `<span class="cascade-swatch2"><span style="background:${second}"></span><span style="background:${colour}"></span></span>`
	: `<span class="cascade-swatch" style="background:${colour}"></span>`;

// a picture filling the icon: a path from the extension's root ('assets/udnie.png', found from this module's own URL, which is
// the same in the extension's webview and in a web page), or a full URL or a data: URI
export const imgFace = (src: string) => {
	const url = /^([a-z][a-z0-9+.-]*:|\/)/i.test(src) ? src : new URL(`../../../${src}`, import.meta.url).href;
	return `<img class="cascade-img" src="${url.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}" draggable="false" alt="">`;
};

export function opItem(face: string, caption: string, run: () => boolean|void, id?: string): CascadeItem {
	return {
		id,
		face:		() => face,
		caption:	() => caption,
		select:		run,
	};
}

export interface Value<T> {
	get():		T;
	// a new value; when a preset or choice is chosen, what it returns is what that select returns (true keeps the menu open, false
	// closes it), and with nothing the click goes on to the item the preset or choice came out of
	set(v: T):	void | boolean;
}
export function bind<T, K extends keyof T>(obj: T, name: K): Value<T[K]> {
	return {
		get: () => obj[name],
		set: (x: T[K]) => { obj[name] = x; },
	};
}

// what an item shows while no value is set (get gives undefined), as when it is a setting that comes from elsewhere unless it is set here
export interface Default<T> {
	get():			T;
	label:			string;			// whose it is, short, for its icon ('Cura')
	caption:		string;			// and for captions ("Cura's")
	unset():		void | boolean;	// no value set, the default's again (what it returns is what set's would be)
}

// what the items that set a value take: get may give undefined for no value set, shown as the default's, greyed, if there is one (with an
// icon for it, first in the strip, marked while it is the one, and choosing it unsets), and as not known if not (as for the things
// selected differing)
export interface Options<T> extends Value<T|undefined> {
	get():			T | undefined;
	set(v: T):		void | boolean;					// as Value's
	caption:		string;
	default?:		Default<T>;
	preview?(v: T | undefined): void;
	main?:			Partial<CascadeItem>;			// in place of what the item would have
	children?: (v: T) => Partial<CascadeItem>;		// in place of what the preset or choice of v would have
}

// set, and shown if there is a preview
const setter = <T>(o: Options<T>) => (v: T) => {
	o.set(v);
	o.preview?.(v);
};
// shown while pointed at
const hoverer = <T>(o: Options<T>, v: () => T | undefined) => o.preview && ((on: boolean) => o.preview!(on ? v() : undefined));
// a preset or choice chosen: set, then (unless set says) what the item it came out of does, as the menu has it
const chooser = <T>(o: Options<T>, v: T) => (up: () => boolean | void) => o.set(v) ?? up();

// the value an item shows: its own, else its default's (undefined: not known)
const valueOf = <T>(o: Options<T>) => (): T | undefined => {
	const v = o.get();
	return v === undefined ? o.default?.get() : v;
};
// whether that is its default's
const isDefault = <T>(o: Options<T>) => !!o.default && o.get() === undefined;
// a face greyed, and a caption marked, while it is the default's
const defaultFace		= <T>(o: Options<T>, face: string) => isDefault(o) ? `<span class="cascade-default">${face}</span>` : face;
const defaultCaption	= <T>(o: Options<T>) => isDefault(o) ? ` (${o.default!.caption})` : '';
// the icon for the default, first in the strip: shows its value, is marked while no value is set, and unsets
const defaultItem = <T>(o: Options<T>, show: (v: T) => string): CascadeItem => {
	const d = o.default!;
	return {
		id:			'default',
		face:		() => valueFace(d.label, show(d.get())),
		caption:	() => `${o.caption}: ${d.caption}, ${show(d.get())}`,
		active:		() => o.get() === undefined,
		hover:		hoverer(o, d.get),
		select:		up => d.unset() ?? up(),
	};
};
const maybeDefaultItem = <T>(o: Options<T>, show: (v: T) => string): CascadeItem[] => o.default ? [defaultItem(o, show)] : [];

// An item that holds the value it sets, in an object of its own (state), so that the item spread into another ({...item, caption}) still
// has it; changed is told of each new value (and what it returns is what set does)
function persist<T, I extends CascadeItem>(value: T, make: (get: () => T, set: (v: T) => void | boolean) => I, changed?: (v: T) => void | boolean) {
	const state = {value};
	const get = () => state.value;
	const set = (v: T) => { state.value = v; return changed?.(v); };

	return {state, get, set, ...make(get, set)};
}

type PersistOptions<O extends Options<any>> = Omit<O, 'get'|'set'> & Partial<Pick<O, 'set'>> & {value?: O extends Options<infer T> ? T : number};

// a number that the wheel changes, and that a strip of presets can set
export interface ValueOptionsBase extends Options<number> {
	label:			string;				// short, to fit on the icon
	min:			number;
	max:			number;
	resolution?:	number;				// what a value dragged along the presets is rounded to, in steps from min; by default 1 (0: not rounded)
	step?(value: number, steps: number): number;	// the value after turning the wheel; by default up or down by one
	format?(value: number): string;
}

// a number that the wheel changes, and that a strip of presets can set
export interface ValueOptions extends ValueOptionsBase {
	presets?:		number[];				// increasing
	off?:			boolean;				// 0 is a value of its own below min, shown as 'off': the first preset, and where the wheel goes below min
}

// what a dragged value is rounded to: whole steps of the resolution from min (so that min 3 by 2 is odd), with the error of the sums
// taken off so that a value can equal a preset
const quantiser = (o: ValueOptionsBase): (v: number) => number => {
	const r = o.resolution ?? 1;
	return r === 0 ? v => v : v => +(o.min + Math.round((v - o.min) / r) * r).toPrecision(12);
};

export function valueItem(o: ValueOptions): CascadeItem {
	const shown		= o.format ?? (v => String(Math.round(v)));
	const format	= (v: number | undefined) => v === undefined ? UNKNOWN : o.off && v === 0 ? 'off' : shown(v);
	const quant		= quantiser(o);
	const clamp		= (v: number) => Math.min(o.max, Math.max(o.min, v));
	const set		= setter(o);
	// off is a step below min (where the wheel and a drag go from, and come to)
	const below		= o.min - (o.resolution || 1);
	const bound		= o.off ? (v: number) => v < o.min ? 0 : clamp(v) : clamp;
	const presets	= o.presets && (o.off ? [0, ...o.presets] : o.presets);
	const least		= o.off ? 0 : o.min;
	const notch		= o.resolution === 0 ? (o.max - o.min) / 100 : o.resolution ?? 1;
	const value		= valueOf(o);
	const lead		= o.default ? 1 : 0;		// (the default's icon before the presets)

	return {
		face:		() => defaultFace(o, valueFace(o.label, format(value()))),
		caption:	() => `${o.caption} ${format(value())}${defaultCaption(o)} (scroll${presets ? ' or drag' : ''})`,
		// (from the default's value; a value not known is set by the wheel to the end it turns from: the least going up, max going down)
		wheel:		steps => {
			const v = value();
			if (v === undefined) {
				set(steps > 0 ? least : o.max);
				return steps;
			}
			if (o.step) {
				set(bound(o.step(o.off && v === 0 ? below : v, steps)));
				return steps;
			}
			const from = o.off && v === 0 ? below : v;
			const v1 = quant(from + steps * notch), to = bound(v1);
			set(to);
			// (the wheel is all used up at either end, off being one: a step from min to off uses one)
			return to === v1 || (o.off && to === 0 && v1 >= below) ? (v1 - from) / notch : steps;
		},
		hover:		hoverer(o, value),
		gauge:		presets && (() => {
			const v = value();
			return v === undefined ? undefined : lead + presetPosition(presets, o.off && v === 0 ? 0 : clamp(v), least, o.max);
		}),
		// (dragged onto the default's icon, unset)
		scrub:		presets && (p => lead && p < 0.5 ? o.default!.unset() : set(bound(quant(presetValue(presets, p - lead, least, o.max))))),
		...o.main,
		children:	(presets || o.default) && (() => [
			...maybeDefaultItem(o, format),
			...(presets ?? []).map(v => ({
				id:			o.off && v === 0 ? 'off' : `preset-${v}`,
				face:		() => valueFace('', format(v)),
				caption:	() => `${o.caption} ${format(v)}`,
				hover:		hoverer(o, () => v),
				select:		chooser(o, v),
				active:		() => o.get() === v,
				...o.children?.(v)
			})),
		]),
	};
}
export function valueItemPersist(o: PersistOptions<ValueOptions>) {
	return persist(o.off && o.value === 0 ? 0 : Math.min(o.max, Math.max(o.min, o.value ?? o.min)), (get, set) => valueItem({...o, get, set}), o.set);
}

export interface SliderOptions extends ValueOptionsBase {
	length?:		number;					// of the slider, in pixels; by default 160
	markers?:		number[] | number;		// values to mark with a tick along the bar
}

// a value like valueItem's, but whose strip is one bar and not a row of presets: the pointer's place along it is the value, linearly
// from min to max (the same wheel, and a drag as well as a press)
export function sliderItem(o: SliderOptions): CascadeItem {
	const shown		= o.format ?? (v => String(Math.round(v)));
	const format	= (v: number | undefined) => v === undefined ? UNKNOWN : shown(v);
	const quant		= quantiser(o);
	const clamp		= (v: number) => Math.min(Math.max(o.min, o.max), Math.max(Math.min(o.min, o.max), v));	// (min may be above max: the bar runs from min to max)
	const set		= setter(o);

	const markers	= Array.isArray(o.markers) ? o.markers : o.markers ? Array.from({length: o.markers }, (_, i) => i * (o.max - o.min) / (o.markers as number - 1) + o.min) : [];
	const marks		= markers.map(v => `<span class="cascade-mark" style="--at:${(v - o.min) / (o.max - o.min) * 100}%"><small>${format(v)}</small></span>`).join('');
	const notch		= o.resolution === 0 ? (o.max - o.min) / 100 : 1;	// (a notch is a unit, or on a smooth slider a hundredth of it)
	const value		= valueOf(o);

	// (a default is shown, but has no icon of its own: the strip is the bar)
	return {
		face:		() => defaultFace(o, valueFace(o.label, format(value()))),
		caption:	() => `${o.caption} ${format(value())}${defaultCaption(o)} (scroll or drag)`,
		// (from the default's value; a value not known is set by the wheel to the end it turns from: the lowest going up, the highest going down)
		wheel:		steps => {
			const v = value();
			if (v === undefined) {
				set(clamp(steps > 0 ? -Infinity : Infinity));
				return steps;
			}
			if (o.step) {
				set(clamp(o.step(v, steps)));
				return steps;
			}
			const v1 = quant(v + steps * notch);
			set(clamp(v1));
			return clamp(v1) !== v1 ? steps : (v1 - v) / notch;		// the wheel is all used up at either end
		},
		hover:		hoverer(o, value),
		gauge:		() => {		// one button, so its position is -0.5 at its start and 0.5 at its end
			const v = value();
			return v === undefined ? undefined : (clamp(v) - o.min) / (o.max - o.min) - 0.5;
		},
		scrub:		p => set(clamp(quant(o.min + (p + 0.5) * (o.max - o.min)))),
		...o.main,
		children:	() => [{
			id:			'slider',
			track:		o.length ?? 160,
			face:		() => marks,
			caption:	() => `${o.caption} ${format(value())}`,
			hover:		hoverer(o, value),
		}],
	};
}
export function sliderItemPersist(o: PersistOptions<SliderOptions>) {
	return persist(Math.min(o.max, Math.max(o.min, o.value ?? o.min)), (get, set) => sliderItem({...o, get, set}), o.set);
}

// where a value falls among increasing presets, in presets: between them in proportion, and beyond them out to half a
// preset at the least and most it can be
function presetPosition(presets: number[], v: number, min: number, max: number) {
	const n = presets.length, first = presets[0], last = presets[n - 1];
	if (v <= first)
		return first > min ? -0.5 * (first - v) / (first - min) : 0;
	if (v >= last)
		return n - 1 + (max > last ? 0.5 * (v - last) / (max - last) : 0);
	const i = presets.findIndex((p, i) => v >= p && v < presets[i + 1]);
	return i + (v - presets[i]) / (presets[i + 1] - presets[i]);
}

// and back
function presetValue(presets: number[], p: number, min: number, max: number) {
	const n = presets.length, first = presets[0], last = presets[n - 1];
	if (p <= 0)
		return first + 2 * p * (first - min);
	if (p >= n - 1)
		return last + 2 * (p - (n - 1)) * (max - last);
	const i = Math.floor(p);
	return presets[i] + (p - i) * (presets[i + 1] - presets[i]);
}

// a step that grows with the value, for sizes
export const multiplicativeStep = (factor = 1.15) => (v: number, steps: number) =>
	Math.round(v * factor ** steps + Math.sign(steps));

// one of a few values, which the wheel goes through and whose strip shows them all;
// a choice chosen keeps the menu open for the next setting unless set returns false
// (with no value set and no default, a value of undefined that none of the choices has is not known: unknownFace, and none of them marked)
export type ChoiceOptions<T> = Options<T>;

export function choiceItem<T>(o: ChoiceOptions<T>, choices: {value: T, face: string, caption: string}[]): CascadeItem {
	const value = valueOf(o);
	// the index of a choice, -1 if not known (and the first for any other value that none has)
	const index = (v: T | undefined) => {
		const i = choices.findIndex(c => c.value === v);
		return i < 0 && v !== undefined ? 0 : i;
	};
	const current = () => index(value());
	const set = setter(o);
	const n = choices.length;
	return {
		face:		() => { const i = current(); return i < 0 ? unknownFace : defaultFace(o, choices[i].face); },
		caption:	() => { const i = current(); return `${o.caption}: ${i < 0 ? UNKNOWN : choices[i].caption}${defaultCaption(o)}`; },
		wheel:		steps => {
			const delta = Math.round(steps);
			if (delta) {
				// (from not known, up to the first or down to the last)
				const i = current(), from = i >= 0 ? i : delta > 0 ? -1 : 0;
				set(choices[((from + delta) % n + n) % n].value);
			}
			return delta;
		},
		hover:		hoverer(o, value),
		...o.main,
		children:	() => [
			...maybeDefaultItem(o, v => choices[Math.max(0, index(v))].caption),
			...choices.map(c => ({
				id:			typeof c.value === 'string' ? c.value : undefined,
				face:		() => c.face,
				caption:	() => c.caption,
				active:		() => o.get() === c.value,
				hover:		hoverer(o, () => c.value),
				select:		chooser(o, c.value),
				...o.children?.(c.value),
			})),
			...(o.main?.children?.() ?? [])
		],
	};
}

export function choiceItemPersist<T>(o: PersistOptions<ChoiceOptions<T>>, choices: {value: T, face: string, caption: string}[], changed?: (v: T) => void) {
	return persist(o.value ?? choices[0].value, (get, set) => choiceItem({...o, get, set}, choices), changed);
}

export type ToggleOptions = Options<boolean> & {
	face:	string;
}
export function toggleItem(o: ToggleOptions): CascadeItem {
	const value = valueOf(o);
	const show	= (v: boolean | undefined) => v === undefined ? UNKNOWN : v ? 'on' : 'off';
	return {
		// (on marked as always, whether set or the default's; only the face greyed while it is the default's)
		face:		() => defaultFace(o, o.face),
		caption:	() => `${o.caption}: ${show(value())}${defaultCaption(o)}`,
		active:		value,										// (marked as neither while not known)
		select:		() => { o.set(!value()); return true; },	// (on, from not known)
		// A strip only for the default's icon, and only while a value is set: a function even while there is none, as the menu asks an open
		// icon for its strip again when it refreshes (and keeps the icon). The icon only unsets: going on to what this does when chosen would
		// set it again.
		children:	o.default && (() => isDefault(o) ? [] : [{...defaultItem(o, show), select: () => o.default!.unset() ?? true}]),
		wheel:		steps => {
			const delta = Math.round(steps);
			if (delta)
				o.set(delta > 0);
			return delta;
		},
		...o.main,
	};
}
export function toggleItemPersist(o: PersistOptions<ToggleOptions>, changed?: (v: boolean) => void) {
	return persist(o.value ?? false, (get, set) => toggleItem({...o, get, set}), changed);
}

export const COLOURS = ['#000000', '#ffffff', '#808080', '#e53935', '#fb8c00', '#fdd835', '#43a047', '#1e88e5', '#8e24aa'].map(RGBfromHex);

/** A red, a green and a blue for a colour (#rrggbb) that `put` takes, with swatches to choose from before them, under a custom colour
 *  (none, and they come first). `final` is false for a step of a value being turned or dragged (which the steps of are one edit,
 *  see history.ts), and true for a swatch chosen. */
export function colourItems(idp: string, get: () => RGB, put: (colour: RGB, final: boolean) => void, known = () => true, swatches: RGB[] = COLOURS): CascadeItem[] {
	const channels: CascadeItem[] = (['r', 'g', 'b'] as const).map((channel, i) => ({
		...sliderItem({
			length:		128,
			markers:	[0, 64, 128, 192, 255],
			label:		channel.toUpperCase(),
			caption:	['Red', 'Green', 'Blue'][i],
			get:		() => Math.round(get()[channel]),
			set:		v => put({...get(), [channel]: Math.round(Math.min(255, Math.max(0, v)))}, false),
			min:		0,
			max:		255,
			step:		(v, steps) => v + 4 * steps,
		}),
		id:			`${idp}-${channel}`,
	}));
	if (!swatches.length)
		return channels;
	return [
		...swatches.map(c => ({id: `${idp}-${RGBtoHex(c).slice(1)}`, face: () => swatchFace(RGBtoHex(c)), caption: () => RGBtoHex(c), active: () => known() && RGBsame(get(), c), select: () => { put(c, true); }})),
		{id: `${idp}-custom`, face: () => swatchFace(RGBtoHex(get())), caption: () => `Custom colour ${RGBtoHex(get())}`, children: () => channels},
	];
}

interface Strip {
	element:	HTMLElement;
	items:		CascadeItem[];
	buttons:	HTMLElement[];
	vertical:	boolean;
	reverse:	boolean;		// turned back, so it runs left or up from the icon it came out of
	length:		number;			// along it, as laid out
	x:			number;			// where it is in the stage, which the buttons' places are measured from
	y:			number;
	placed:		float2;			// where it was put (its left and top): it is moved from there by its translate, as its buttons are by theirs
	open:		number;			// the button whose strip is out, or -1
	owner?:		CascadeItem;	// the icon it came out of
	base:		float2;			// the middle of that icon, as it was when this strip was placed beside it
	gauge?:		HTMLElement;
	reach:		number;			// how far either side of the pointer its icons are magnified (0 if they are not)
	room:		number;			// how far it can stretch back past its start (the rest of the stretch pushes it on)
	mag?:		{scale: number, shift: number}[];	// each button's magnification, and how far that moves it along the strip
}

const GAP			= 3;	// between the icons of a strip, and between a strip and the icon it came out of
const WHEEL_STEP	= 50;	// pixels of a smooth wheel (a trackpad) to a step
const WHEEL_PAUSE	= 250;	// ms without the wheel after which the next movement is a new gesture
const RELEASE_DELAY	= 300;	// the right button let go this long after the menu opened chooses the icon under it
const DRAG_START	= 4;	// pixels the pointer moves with the button down before it is a drag and not a click
const MAGNIFY		= 1.6;	// the most an icon grows under the pointer, without --cascade-magnify

// the magnification around the pointer, as a fraction of the most, is a bump of (1 + cos(πt)) / 2 out to t = ±1 (the strip's reach):
// how much of the bump's area is before t
const bumpArea	= (t: number) => t <= -1 ? 0 : t >= 1 ? 1 : (t + 1) / 2 + Math.sin(Math.PI * t) / (2 * Math.PI);

export interface Backdrop {
	prepare?(): void;		// the glass is wanted (the setting is on): to be made before a menu opens
	open(root: HTMLElement): OpenBackdrop;
	disable(): void;
}
export interface OpenBackdrop {
	close(): void;
	draw(): void;
	refresh(): void;
}

const getOffset		= (b: HTMLElement) => float2(b.offsetLeft, b.offsetTop);
const getOffsetSize	= (b: HTMLElement) => float2(b.offsetWidth, b.offsetHeight);
const getOffsetRect	= (b: HTMLElement) => float2.extent.fromSize(getOffset(b), getOffsetSize(b));

export class Cascade {
	private root		= createElement('div', {className: 'cascade hidden'});
	private caption		= createElement('div', {className: 'cascade-caption'});
	private strips:		Strip[] = [];
	private openedAt	= 0;
	private stepAccum	= 0;
	private wheelItem?:	CascadeItem;	// what the wheel last turned, and when: leftovers from a different icon or an earlier gesture are dropped
	private wheelTime	= 0;
	private drag?:		{strip: Strip, owner: CascadeItem, x: number, y: number, moved: boolean};
	private lit?:		CascadeItem;	// the icon last rested on
	private dragged		= false;	// the click that ends a drag is not a click
	private reorder?:	{strip: Strip, item: CascadeItem, button: HTMLElement, x: number, y: number, grab: number, moved: boolean};	// an icon being dragged to another place in its strip
	private magnify		= MAGNIFY;
	private captioned?:	{level: number, index: number};	// the icon the caption is beside
	private pointer?:	{clientX: number, clientY: number};	// where the pointer last moved to, which the icons are magnified about

	public backdrop?:		Backdrop;
	public openBackdrop?:	OpenBackdrop;
//	public opened?:			() => void;		// the page draws, now that a menu is open: the glass takes the picture as it draws it (see GlassBackdrop)

	setOptions(options: {size: number, magnify: number, glass?: boolean}) {
		this.stage.style.setProperty('--cascade-glass', options.glass ? '1' : '0');
		if (options.glass)
			this.backdrop?.prepare?.();
		this.stage.style.setProperty('--cascade-size', `${options.size}px`);
		this.stage.style.setProperty('--cascade-scale', String(options.size / 32));
		this.stage.style.setProperty('--cascade-magnify', String(options.magnify));
	}

	private fromRoot = false;	// the first strip is of `items`
	constructor(private stage: HTMLElement, private items: () => CascadeItem[]) {
		this.root.append(this.caption);
		stage.append(this.root);

		window.addEventListener('pointermove', e => {
			if (this.drag) {
				this.dragTo(e);
				return;
			}
			if (this.reorder) {
				this.reorderTo(e);
				return;
			}
			this.pointer = {clientX: e.clientX, clientY: e.clientY};
			this.track(e);
			const hit = this.hit(e);
			if (hit)
				this.hover(hit.level, hit.index);
		});
		// the left button down on a value or one of its presets, which a drag along the presets sets
		this.root.addEventListener('pointerdown', e => {
			this.dragged = false;
			const hit = e.button === 0 && this.hit(e);
			if (!hit)
				return;
			const item = this.strips[hit.level].items[hit.index];
			if (item.drag) {
				const strip = this.strips[hit.level], button = strip.buttons[hit.index];
				this.reorder = {strip, item, button, x: e.clientX, y: e.clientY, grab: this.along(strip, e) - this.start(strip, button), moved: false};
				button.setPointerCapture(e.pointerId);
				return;
			}
			const strip = item.scrub ? this.strips[hit.level + 1] : this.strips[hit.level];
			const owner = strip?.owner;
			if (owner?.scrub && (!item.scrub || owner === item)) {
				this.drag = {strip, owner, x: e.clientX, y: e.clientY, moved: false};
				this.strips[hit.level].buttons[hit.index].setPointerCapture(e.pointerId);
				if (item.track)
					this.dragTo(e, true);
			}
		});
		// a press away from the menu closes it; one on the picture it is over does only that (it does not paint, or select)
		window.addEventListener('pointerdown', e => {
			if (this.isOpen && !this.root.contains(e.target as Node) && e.button !== 2) {
				this.close();
				if (this.stage.contains(e.target as Node)) {
					e.stopPropagation();
					e.preventDefault();
				}
			}
		}, true);
		window.addEventListener('pointerup', e => {
			if (this.reorder && e.button === 0) {
				const r = this.reorder;
				this.reorder = undefined;
				this.dragged = r.moved;
				if (r.moved) {
					this.settle(r.button);
					r.item.drag!.drop();
					this.refresh();
				}
			}
			if (this.drag && e.button === 0) {
				this.dragged	= this.drag.moved;
				this.drag		= undefined;
			}
			// press, move and let go: the right button held since the menu opened (where the context menu comes on the press)
			if (this.isOpen && e.button === 2 && performance.now() - this.openedAt > RELEASE_DELAY) {
				const hit = this.hit(e);
				if (hit)
					this.choose(hit.level, hit.index);
			}
		});
		this.root.addEventListener('click', e => {
			if (this.dragged) {
				this.dragged = false;
				return;
			}
			const hit = this.hit(e);
			if (hit)
				this.choose(hit.level, hit.index);
		});
		this.root.addEventListener('wheel', e => {
			e.preventDefault();
			const hit = this.hit(e);
			if (!hit)
				return;
			// the icon under the pointer, or the nearest it came out of that takes the wheel
			let at = hit.level, item = this.strips[at].items[hit.index];
			while (!item.wheel && at > 0) {
				--at;
				item = this.strips[at].items[this.strips[at].open];
			}
			if (!item.wheel)
				return;

			const delta = e.deltaY / -WHEEL_STEP;
			if (item !== this.wheelItem || e.timeStamp - this.wheelTime > WHEEL_PAUSE || Math.sign(delta) !== Math.sign(this.stepAccum))
				this.stepAccum = 0;
			this.wheelItem = item;
			this.wheelTime = e.timeStamp;
			this.stepAccum += delta;
			const used = item.wheel(this.stepAccum);
			if (used) {
				this.stepAccum -= used;
				this.refresh();
			}

		}, {passive: false});
		
		window.addEventListener('keydown', e => {
			// Escape closes the menu and does nothing else
			if (this.isOpen && e.key === 'Escape') {
				this.close();
				e.stopPropagation();
			}
		}, true);
		window.addEventListener('blur', () => this.close());
	}

	get isOpen() {
		return !this.root.classList.contains('hidden');
	}

	// the first strip, running down from a point on the screen. Not while the page does not have the focus (a right click on VS Code's window
	// while another application has it): the pointer's moves would not come to the menu, which could only be closed
	open(x: number, y: number, items?: CascadeItem[], root = !items) {
		this.fromRoot = root;		// (the items are `items()`, which a refresh may ask for again)
		items ??= this.items();
		this.closeFrom(0, false);
		this.root.classList.remove('hidden');
		this.openedAt = performance.now();
		const stage = this.stage.getBoundingClientRect();
		x -= stage.left, y -= stage.top;
		const style	= getComputedStyle(this.root);
		const size	= parseFloat(style.getPropertyValue('--cascade-size')) || 32;
		this.magnify = Math.max(1, parseFloat(style.getPropertyValue('--cascade-magnify')) || MAGNIFY);
		this.addStrip(items, true, new float2.extent(float2(x - size / 2, y), float2(x + size / 2, y)));
		if (this.backdrop) {
			if (parseFloat(style.getPropertyValue('--cascade-glass')) > 0)
				this.openBackdrop = this.backdrop.open(this.root);
			else
				this.backdrop.disable();
		}
	}

	close() {
		if (!this.isOpen)
			return;
		this.drag = undefined;
		if (this.reorder?.moved)
			this.settle(this.reorder.button, false);
		this.reorder = undefined;
		this.light(undefined);
		this.closeFrom(0, false);
		this.captioned = undefined;
		this.caption.classList.remove('shown');
		this.root.classList.add('hidden');
		this.openBackdrop?.close();
		this.openBackdrop = undefined;
	}

	private light(item: CascadeItem | undefined) {
		if (this.lit !== item) {
			this.lit?.hover?.(false);
			this.lit = item;
			item?.hover?.(true);
		}
	}

	// the icons again, after what they show (or which there are) has changed; `renew` if the first strip's own items are to be asked for again
	// (they are not otherwise: it is made as the menu opens), when what the menu is of has been replaced (the mode entered)
	refresh(renew = false) {
		if (renew && this.fromRoot && this.strips.length && !this.drag && !this.reorder)
			this.respan(0, this.items());
		if (!this.drag && !this.reorder)
			this.restrip();
		this.openBackdrop?.refresh();
		for (const s of this.strips) {
			s.items.forEach((item, i) => this.paint(s.buttons[i], item, i === s.open));
			this.placeGauge(s);
		}
		// the caption is of the deepest icon the pointer has rested on
		const s = [...this.strips].reverse().find(s => s.open >= 0);
		if (s)
			this.caption.textContent = s.items[s.open].caption();
	}

	// The strips out of the open icons changed where the icons they should have are not the ones they do (by their ids): an effect
	// switched on shows its settings, a selection made shows what modifies it, another of something added shows it. A strip that comes
	// or goes slides out or back as when hovered; one that only changes keeps the icons it still has (and what is open in it), and only
	// those added or taken away are seen to come and go. (The first strip, which the menu was opened with, is not asked again.)
	private restrip() {
		const key = (items: CascadeItem[]) => `${items.length}:${items.map(i => i.id ?? '').join('\n')}`;
		for (let level = 0; level < this.strips.length && this.strips[level].open >= 0; level++) {
			const s			= this.strips[level], open = s.open;
			const next		= this.strips[level + 1];
			const children	= s.items[open].children?.() ?? [];
			if (key(children) === key(next?.items ?? []))
				continue;

			if (next && children.length && !next.element.classList.contains('tape') && !children.some(i => i.track)) {
				this.respan(level + 1, children);

			} else {
				// (closing the strip takes the open icon from the one it came out of, which is still open)
				const captioned = this.captioned;
				this.closeFrom(level + 1, !!next && !children.length);
				s.open = open;
				s.buttons[open].classList.add('open');
				this.light(s.items[open]);
				if (children.length)
					this.addStrip(children, !s.vertical, this.place(s, open, true), s.items[open]);
				this.captioned = captioned && captioned.level <= level ? captioned : {level, index: open};
				this.showCaption(this.captioned);
			}
		}
	}

	// A strip's icons made these, in place: each the one before of its id keeps its button, sliding to where it is now; those new grow
	// where they are put, and those gone shrink away out of the way of the rest. The strip stays beside the icon it came out of.
	private respan(level: number, items: CascadeItem[]) {
		const s		= this.strips[level];
		const old	= s.items, oldButtons = s.buttons;
		const seen	= oldButtons.map(b => b.getBoundingClientRect());
		const at	= oldButtons.map(b => getOffset(b));

		// each new item's old index: by id, or the id-less in turn
		const byId	= new Map(old.flatMap((item, i) => item.id !== undefined ? [[item.id, i] as const] : []));
		const idless = old.flatMap((item, i) => item.id === undefined ? [i] : []);
		const from	= items.map(item => item.id !== undefined ? byId.get(item.id) ?? -1 : idless.shift() ?? -1);
		const kept	= new Set(from.filter(i => i >= 0));

		const added: HTMLElement[] = [];
		const buttons = items.map((item, i) => {
			if (from[i] >= 0)
				return oldButtons[from[i]];
			const b = this.button(item, i, s.vertical);
			added.push(b);
			return b;
		});
		// (out of the layout where they were, so the rest close up as they go)
		oldButtons.forEach((b, i) => {
			if (kept.has(i))
				return;
			Object.assign(b.style, {position: 'absolute', left: `${at[i].x}px`, top: `${at[i].y}px`, pointerEvents: 'none'});
			b.classList.add('leaving');
			delete b.dataset.id;
			b.animate([
				{opacity: 1, transform: 'none'},
				{opacity: 0, transform: 'scale(0.4)'}
			], {duration: 90, easing: 'ease-in', fill: 'forwards'}
			).onfinish = () => b.remove();
		});
		s.element.append(...buttons);
		if (s.gauge) {
			s.element.append(s.gauge);
			s.gauge.style.setProperty('--n', String(buttons.length));
		}

		// what was open stays open, if it is still there; the strips out of it follow it
		const openWas	= s.open >= 0 ? old[s.open] : undefined;
		s.open			= s.open >= 0 ? from.indexOf(s.open) : -1;
		s.items			= items;
		s.buttons		= buttons;
		if (openWas && s.open < 0)
			this.closeFrom(level + 1);
		if (this.lit === openWas)
			this.light(s.open >= 0 ? items[s.open] : undefined);
		if (s.open >= 0 && this.strips[level + 1])
			this.strips[level + 1].owner = items[s.open];
		// (the caption beside what it was, or what this came out of if that has gone)
		
		const c = this.captioned, i = c?.level === level ? from.indexOf(c.index) : -1;
		if (!level)		// (the first strip has nothing it came out of)
			this.captioned = c?.level === 0 && i >= 0 ? {level, index: i} : c?.level === 0 && s.open >= 0 ? {level, index: s.open} : c?.level === 0 ? undefined : c;
		else if (!c || c.level === level && i < 0)
			this.captioned = {level: level - 1, index: this.strips[level - 1].open};
		else if (c.level === level)
			this.captioned = {level, index: i};

		// its new length, from its far end if it is turned back (so its first icon stays next to its owner), kept on the stage
		const w = s.element.offsetWidth, h = s.element.offsetHeight, length = s.vertical ? h : w;
		const W = this.stage.clientWidth, H = this.stage.clientHeight;
		let x = s.x, y = s.y;
		if (s.reverse) {
			if (s.vertical)
				y -= length - s.length;
			else
				x -= length - s.length;
		}
		const bulge = s.reach && (this.magnify - 1) * (s.vertical ? buttons[0].offsetWidth : buttons[0].offsetHeight) / 2;
		const [bx, by] = s.vertical ? [bulge, 0] : [0, bulge];
		x = Math.max(bx, Math.min(x, W - w - bx));
		y = Math.max(by, Math.min(y, H - h - by));
		const parent = this.strips[level - 1];		// (the first strip has no icon it came out of)
		if (parent)
			({x, y} = this.offOwner(x, y, w, h, s.vertical, s.reverse, this.place(parent, parent.open, true)));

		s.placed	= s.placed.add(float2(x - s.x, y - s.y));
		s.x			= x;
		s.y			= y;
		s.length	= length;
		s.element.style.left	= `${s.placed.x}px`;
		s.element.style.top		= `${s.placed.y}px`;
		for (const b of buttons) {
			b.style.setProperty('--dx', `${s.base.x - (x + b.offsetLeft + b.offsetWidth / 2)}px`);
			b.style.setProperty('--dy', `${s.base.y - (y + b.offsetTop + b.offsetHeight / 2)}px`);
		}
		// (magnified again about the pointer, as its icons' places along it have changed)
		s.mag		= undefined;
		this.magnified(level);
		if (this.pointer)
			this.track(this.pointer);
		if (this.captioned)
			this.showCaption(this.captioned);
		else
			this.caption.classList.remove('shown');

		buttons.forEach((b, i) => {
			if (from[i] >= 0) {
				const was	= seen[from[i]], now = b.getBoundingClientRect();
				const dx	= was.left - now.left, dy = was.top - now.top;
				if (dx || dy) {
					b.getAnimations().forEach(a => a.cancel());
					b.animate([{transform: `translate(${dx}px, ${dy}px)`}, {transform: 'none'}], {duration: 140, easing: 'ease-out'});
				}
			}
		});
		added.forEach((b, k) =>
			b.animate([{opacity: 0, transform: 'scale(0.4)'}, {opacity: 1, transform: 'none'}], {duration: 110, delay: k * 12, easing: 'ease-out', fill: 'backwards'})
		);
	}

	//-------------------------------------------------------------------------

	private paint(button: HTMLElement, item: CascadeItem, open: boolean) {
		const face = item.face();
		if (button.dataset.face !== face) {
			button.innerHTML = face;
			button.dataset.face = face;
		}
		const active = item.active?.();
		button.classList.toggle('active', active === true);
		button.classList.toggle('unknown', !!item.active && active === undefined);
		button.classList.toggle('open', open);
		button.classList.toggle('wheel', !!item.wheel);
	}

	// an item's button, the i'th of a strip
	private button(item: CascadeItem, i: number, vertical: boolean) {
		const b = createElement('div', {className: 'cascade-button'});
		if (item.id)
			b.dataset.id = item.id;
		if (item.track) {
			b.classList.add('track');
			b.style[vertical ? 'height' : 'width'] = `calc(${item.track}px * var(--cascade-scale, 1))`;
		}
		b.style.setProperty('--i', String(i));
		this.paint(b, item, false);
		return b;
	}

	// A strip kept on the stage is not put back over the icon it came out of (which would be under it, and not to be chosen): where
	// there is no room either side, its far end goes off the stage instead
	private offOwner(x: number, y: number, w: number, h: number, vertical: boolean, reverse: boolean, from: float2.extent) {
		if (vertical)
			y = reverse ? Math.min(y, from.min.y - GAP - h) : Math.max(y, from.max.y + GAP);
		else
			x = reverse ? Math.min(x, from.min.x - GAP - w) : Math.max(x, from.max.x + GAP);
		return {x, y};
	}

	// a strip beside the rectangle (in the stage) of the icon it comes out of, turned back if there is no room
	private addStrip(items: CascadeItem[], vertical: boolean, from: float2.extent, owner?: CascadeItem) {
		const element = createElement('div', {className: 'cascade-strip'});
		element.style.flexDirection = vertical ? 'column' : 'row';
		element.classList.toggle('vertical', vertical);
		element.classList.toggle('tape', items.some(i => i.track));		// (before it is first laid out, or its icons would start from their scaled down selves)
		element.style.gap = `${GAP}px`;
		const buttons = items.map((item, i) => this.button(item, i, vertical));
		element.append(...buttons);
		this.root.append(element);

		const w		= element.offsetWidth, h = element.offsetHeight;
		const W		= this.stage.clientWidth, H = this.stage.clientHeight;
		// room for its icons to be magnified: it stretches by up to grow away from where it came out, and bulges by up to bulge either side
		// (it goes the other way if that is short of room for its stretch and the other has more, but is only moved across for its bulge)
		const tape	= element.classList.contains('tape');
		const reach	= this.magnify > 1 && !tape ? 2 * ((vertical ? buttons[0].offsetHeight : buttons[0].offsetWidth) + GAP) : 0;
		const grow	= (this.magnify - 1) * reach, bulge = reach && (this.magnify - 1) * (vertical ? buttons[0].offsetWidth : buttons[0].offsetHeight) / 2;
		let x: number, y: number, reverse = false;
		if (vertical) {
			x = from.centre().x - buttons[0].offsetWidth / 2;
			y = from.max.y + GAP;
			if (H - y - h < grow && from.min.y - GAP - h > H - y - h) {
				// upwards, the first icon still next to where it came from
				y = from.min.y - GAP - h;
				element.style.flexDirection = 'column-reverse';
				reverse = true;
			}
		} else {
			x = from.max.x + GAP;
			y = from.centre().y - buttons[0].offsetHeight / 2;		// (its first icon across from the middle of the one it came out of, as a vertical strip's is)
			if (W - x - w < grow && from.min.x - GAP - w > W - x - w) {
				x = from.min.x - GAP - w;
				element.style.flexDirection = 'row-reverse';
				reverse = true;
			}
		}
		const [bx, by] = vertical ? [bulge, 0] : [0, bulge];
		x = Math.max(bx, Math.min(x, W - w - bx));
		y = Math.max(by, Math.min(y, H - h - by));
		if (owner)
			({x, y} = this.offOwner(x, y, w, h, vertical, reverse, from));
		element.style.left	= `${x}px`;
		element.style.top	= `${y}px`;

		// a slider's bar comes out of its owner like a tape measure's tape: slid along from behind the owner's edge, cut off there
		if (tape) {
			const near = `-${GAP}px`, far = '-100vmax';		// (the far sides open, for the shadow and the ticks' numbers)
			element.style.setProperty(vertical ? '--ty' : '--tx', `${(reverse ? 1 : -1) * ((vertical ? h : w) + GAP)}px`);
			element.style.clipPath = `inset(${(vertical
				? reverse ? [far, far, near, far] : [near, far, far, far]
				: reverse ? [far, near, far, far] : [far, far, far, near]
			).join(' ')})`;
		}

		// each icon comes out from the one it belongs to
		const base = from.centre();
		for (const b of buttons) {
			b.style.setProperty('--dx', `${base.x - (x + b.offsetLeft + b.offsetWidth / 2)}px`);
			b.style.setProperty('--dy', `${base.y - (y + b.offsetTop + b.offsetHeight / 2)}px`);
		}
		const strip: Strip = {
			element, items, buttons, vertical, reverse,
			length: vertical ? h : w,
			x, y, placed: float2(x, y),
			open: -1, owner, base, reach,
			room: owner ? 0 : vertical ? (reverse ? H - y - h : y) : (reverse ? W - x - w : x)
		};
		if (owner?.gauge) {
			strip.gauge = createElement('div', {className: 'cascade-gauge', innerHTML: '<div></div>'});
			strip.gauge.style.setProperty('--n', String(buttons.length));
			element.append(strip.gauge);
			this.placeGauge(strip);
		}
		void element.offsetWidth;
		element.classList.add('shown');
		this.strips.push(strip);
	}

	// the bar along a strip of presets, filled from the start of the first to where the value falls
	private placeGauge(s: Strip) {
		if (!s.gauge || !s.owner?.gauge)
			return;

		const {centres, spacing} = this.centres(s);
		const at = (p: number) => {
			const i = Math.max(0, Math.min(centres.length - 2, Math.floor(p)));
			return centres.length > 1 ? centres[i] + (p - i) * (centres[i + 1] - centres[i]) : centres[0] + p * spacing;
		};
		const n			= centres.length;
		const g0		= s.owner.gauge();
		const start		= at(-0.5), end = at(n - 0.5), value = g0 === undefined ? start : at(Math.max(-0.5, Math.min(n - 0.5, g0)));
		const [lo, hi]	= [Math.min(start, end), Math.max(start, end)];
		const g			= s.gauge, fill = g.firstElementChild as HTMLElement;
		const [pos, len] = s.vertical ? ['top', 'height'] as const : ['left', 'width'] as const;
		g.classList.toggle('vertical', s.vertical);
		g.style[pos]	= `${lo}px`;
		g.style[len]	= `${hi - lo}px`;
		fill.style[pos] = `${Math.min(start, value) - lo}px`;
		fill.style[len] = `${Math.abs(value - start)}px`;
	}

	// take back the strips from a level on, sliding them back into where they came from
	private closeFrom(level: number, animate = true) {
		for (const s of this.strips.splice(level)) {
			if (animate) {
				s.element.classList.add('closing');
				s.element.classList.remove('shown');
				setTimeout(() => s.element.remove(), 150);
			} else {
				s.element.remove();
			}
		}
		if (this.captioned && this.captioned.level >= level)
			this.captioned = undefined;
		const parent = this.strips[level - 1];
		if (parent && parent.open >= 0) {
			parent.buttons[parent.open].classList.remove('open');
			parent.open = -1;
		}
	}

	private hover(level: number, index: number) {
		const s = this.strips[level];
		if (s.open === index)
			return;
		this.closeFrom(level + 1);
		s.open = index;
		const button = s.buttons[index], item = s.items[index];
		this.light(item);
		button.classList.add('open');
		this.stepAccum = 0;

		// (beside the icon as big as it can get, so it does not grow into its strip)
		const children = item.children?.();
		if (children?.length)
			this.addStrip(children, !s.vertical, this.place(s, index, true), item);
		this.captioned = {level, index};
		this.showCaption(this.captioned);
	}

	// the middles of a strip's icons along it, from the strip's start, and how far apart they are (negative in a turned back strip)
	private centres(s: Strip) {
		const centres	= s.buttons.map((b, i) => (s.vertical ? b.offsetTop + b.offsetHeight / 2 : b.offsetLeft + b.offsetWidth / 2) + (s.mag?.[i].shift ?? 0));
		return {centres, spacing: centres.length > 1 ? centres[1] - centres[0] : s.vertical ? s.buttons[0].offsetHeight : s.buttons[0].offsetWidth};
	}

	// the value of a drag, from the pointer's place along the strip of presets, in icons as gauge has it
	private dragTo(e: PointerEvent, now = false) {
		const d = this.drag!;
		if (!now && !d.moved && Math.hypot(e.clientX - d.x, e.clientY - d.y) < DRAG_START)
			return;
		d.moved = true;
		const stage	= this.stage.getBoundingClientRect();
		const c		= d.strip.vertical ? e.clientY - stage.top - d.strip.y : e.clientX - stage.left - d.strip.x;
		const {centres, spacing} = this.centres(d.strip);
		const n		= centres.length;
		let p		= (c - centres[0]) / spacing;
		for (let i = 0; i < n - 1; i++) {
			const t = (c - centres[i]) / (centres[i + 1] - centres[i]);
			p = i + t;
			if (t <= 1)
				break;
		}
		d.owner.scrub!(Math.max(-0.5, Math.min(n - 0.5, p)));
		this.refresh();
		this.caption.textContent = d.owner.caption();
	}

	// where the pointer is along a strip, from its start
	private along(s: Strip, e: MouseEvent) {
		const stage = this.stage.getBoundingClientRect();
		return s.vertical ? e.clientY - stage.top - s.y : e.clientX - stage.left - s.x;
	}

	// where a button's layout puts it along its strip
	private start(s: Strip, b: HTMLElement) {
		return s.vertical ? b.offsetTop : b.offsetLeft;
	}

	// the icon dragged with the pointer along its strip, and the others making way for it by sliding to the places it leaves
	private reorderTo(e: PointerEvent) {
		const r = this.reorder!, s = r.strip, button = r.button;
		if (!r.moved) {
			if (Math.hypot(e.clientX - r.x, e.clientY - r.y) < DRAG_START)
				return;
			r.moved = true;
			this.closeFrom(this.strips.indexOf(s) + 1, false);
			// (all at their own size while it is, as the places they are dragged between are worked out from their layout)
			s.mag = undefined;
			this.magnified(this.strips.indexOf(s));
			button.classList.add('dragging');
			r.item.drag!.begin();
		}
		const size	= s.vertical ? button.offsetHeight : button.offsetWidth;
		const {centres} = this.centres(s);
		const slots	= s.items.flatMap((item, i) => item.drag ? [i] : []);
		const first	= Math.min(...slots.map(i => centres[i])) - size / 2, last = Math.max(...slots.map(i => centres[i])) - size / 2;
		const at	= Math.max(first, Math.min(last, this.along(s, e) - r.grab));	// where the dragged icon starts along the strip

		let to = -1;
		for (const i of slots) {
			if (to < 0 || Math.abs(centres[i] - (at + size / 2)) < Math.abs(centres[to] - (at + size / 2)))
				to = i;
		}
		const from = s.items.indexOf(r.item);
		if (to >= 0 && to !== from) {
			// the others slide from where they are seen to where they are now (an animation still running is taken from where it is)
			const others	= s.buttons.filter(b => b !== button);
			const seen		= others.map(b => b.getBoundingClientRect());
			r.item.drag!.to(to);
			const [item] = s.items.splice(from, 1), [b] = s.buttons.splice(from, 1);
			s.items.splice(to, 0, item);
			s.buttons.splice(to, 0, b);
			s.element.append(...s.buttons);
			s.open = -1;
			this.refresh();
			others.forEach((o, i) => {
				o.getAnimations().forEach(a => a.cancel());
				const now	= o.getBoundingClientRect();
				const dx	= seen[i].left - now.left, dy = seen[i].top - now.top;
				if (dx || dy)
					o.animate([{transform: `translate(${dx}px, ${dy}px)`}, {transform: 'none'}], {duration: 140, easing: 'ease-out'});
			});
		}
		const d = at - this.start(s, button);
		button.style.transform = s.vertical ? `translate(0, ${d}px)` : `translate(${d}px, 0)`;
	}

	// the dragged icon let go: it slides from where the pointer left it into its place
	private settle(button: HTMLElement, animate = true) {
		const from = button.getBoundingClientRect();
		button.classList.remove('dragging');
		button.style.transform = '';
		if (!animate)
			return;
		const to = button.getBoundingClientRect();
		const dx = from.left - to.left, dy = from.top - to.top;
		if (!dx && !dy)
			return;
		button.style.transition = 'none';		// (or the css transition would play against this)
		const a = button.animate([{transform: `translate(${dx}px, ${dy}px)`}, {transform: 'none'}], {duration: 140, easing: 'ease-out'});
		a.onfinish = a.oncancel = () => { button.style.transition = ''; };
	}

	// a click on an icon, or on the nearest one it came out of that does something
	private choose(level: number, index: number) {
		let item = this.strips[level].items[index];
		if (item.click?.()) {
			this.close();
			return;
		}
		let at = level;
		while (!item.select && at > 0) {
			--at;
			item = this.strips[at].items[this.strips[at].open];
		}
		if (!item.select) {
			this.hover(level, index);
			return;
		}
		const chosen = item.select(this.up(at));
		if (chosen instanceof Promise) {		// (it takes a while: the menu is closed, or kept, when it has done)
			chosen.then(keep => { if (!keep) this.close(); else this.refresh(); });
			return;
		}
		if (!chosen) {
			this.close();
			return;
		}
		// (which shows or takes away the strips that what was chosen changed, as an effect switched on or off)
		this.refresh();
	}

	// what the icon open at the level above `level` does when chosen (with its own up), or true (the menu kept open) if it does nothing
	private up(level: number): () => boolean | void | Promise<boolean | void> {
		return () => {
			const parent = level > 0 ? this.strips[level - 1].items[this.strips[level - 1].open] : undefined;
			return parent?.select ? parent.select(this.up(level - 1)) : true;
		};
	}

	// beside the icon, on the side away from where its strip comes out, and moved on past any icons in the way
	private showCaption({level, index}: {level: number, index: number}) {
		const GAP2	= float2.broadcast(GAP);
		const s		= this.strips[level], item = s.items[index], vertical = s.vertical, r = this.place(s, index).grow(GAP2);
		const c 	= this.caption;
		c.textContent = item.caption();
		c.classList.add('shown');
		const W		= this.stage.clientWidth, H = this.stage.clientHeight;
		const csize	= getOffsetSize(c), chsize = csize.scale(0.5);
		const cpos	= r.centre().sub(chsize);

		const icons	= this.strips.flatMap(s => s.buttons.map((_, i) => this.place(s, i).grow(GAP2)));
		// (each icon passed once: put against an icon's near edge, (x - w) + w can come out a hair past it, which would find it again for ever)
		const slide = (x: number, y: number, dx: number, dy: number) => {
			const passed = new Set<float2.extent>();
			for (let q; (q = icons.find(q => !passed.has(q) && x < q.max.x && x + csize.x > q.min.x && y < q.max.y && y + csize.y > q.min.y));) {
				passed.add(q);
				if (dx)
					x = dx < 0 ? q.min.x - csize.x : q.max.x;
				else
					y = dy < 0 ? q.min.y - csize.y : q.max.y;
			}
			return float2(x, y);
		};
		const places	= vertical
			? [slide(r.min.x - csize.x, cpos.y, -1, 0), slide(r.max.x, cpos.y, 1, 0)]
			: [slide(cpos.x, r.min.y - csize.y, 0, -1), slide(cpos.x, r.max.y, 0, 1)];

		if (this.strips[level+1]?.reverse)
			places.reverse();
		const {x, y}	= places.find(p => p.x >= 0 && p.x + csize.x <= W && p.y >= 0 && p.y + csize.y <= H) ?? places[0];
		c.style.left	= `${Math.max(0, Math.min(x, W - csize.x))}px`;
		c.style.top		= `${Math.max(0, Math.min(y, H - csize.y))}px`;
	}

	// an icon's rectangle in the stage, where it ends up (not where its animation has it now), magnified as it is, or as much as it can be
	private place(s: Strip, index: number, full = false) {
		const b		= s.buttons[index];
		const m		= s.mag?.[index];
		const scale = full && s.reach ? this.magnify : m?.scale ?? 1;
		const shift = m?.shift ?? 0;
		const r = getOffsetRect(b);
		const c = float2(s.x, s.y).add(r.centre()).add(s.vertical ? float2(0, shift) : float2(shift, 0));
		return float2.extent.fromCentreExtent(c, r.size().scale(scale));
	}

	//-------------------------------------------------------------------------
	// magnification: a strip's icons are stretched along it by a bump centred on the place in its layout that the stretching puts
	// under the pointer (so the icon drawn under the pointer is the one under it in the layout): about that place as far back as the
	// strip has room, and pushed on from its start beyond that

	// the buttons' extents along a strip, from the end it came out at, as laid out
	private extents(s: Strip) {
		return s.buttons.map(b => {
			const o = s.vertical ? b.offsetTop : b.offsetLeft, n = s.vertical ? b.offsetHeight : b.offsetWidth;
			return s.reverse ? [s.length - o - n, s.length - o] : [o, o + n];
		});
	}

	// each button's magnification and move along the strip, for the bump at a place in the layout
	private stretch(s: Strip, at: number) {
		const area	= (x: number) => (this.magnify - 1) * s.reach * bumpArea((x - at) / s.reach);
		const back	= Math.min(s.room, area(at) - area(0));
		const v		= (x: number) => x + area(x) - area(0) - back;
		return this.extents(s).map(([a, b]) => {
			const va = v(a), vb = v(b);
			return {scale: (vb - va) / (b - a), shift: (va + vb - a - b) / 2 * (s.reverse ? -1 : 1)};
		});
	}

	// the place in the layout that the stretching puts p along the strip: where v(at) = p, which only grows with at (and is p
	// itself while the strip has room behind it)
	private bumpFor(s: Strip, p: number) {
		const extra = (this.magnify - 1) * s.reach;
		let lo = Math.max(0, p - extra / 2), hi = Math.max(0, p);
		for (let i = 0; i < 24; i++) {
			const at = (lo + hi) / 2;
			if (at + Math.max(0, extra * (0.5 - bumpArea(-at / s.reach)) - s.room) < p)
				lo = at;
			else
				hi = at;
		}
		return (lo + hi) / 2;
	}

	// the strip under the pointer magnified about it (the deepest, for where they overlap)
	private track(e: {clientX: number, clientY: number}) {
		if (!this.isOpen || this.magnify <= 1)
			return;
		const stage = this.stage.getBoundingClientRect();
		const px	= e.clientX - stage.left, py = e.clientY - stage.top;
		for (let level = this.strips.length; level--;) {
			const s		= this.strips[level];
			const along = s.vertical ? py - s.y : px - s.x;
			const across = s.vertical ? px - s.x : py - s.y;
			const p		= s.reverse ? s.length - along : along;

			if (!s.reach) {
				if (p >= 0 && p < s.length && across >= 0 && across < (s.vertical ? s.element.offsetWidth : s.element.offsetHeight))
					return;

			} else if (p >= -GAP) {
				const at	= this.bumpFor(s, p);
				const i		= this.extents(s).findIndex(([a, b]) => at >= a - GAP && at < b);
				if (i >= 0) {
					const mag	= this.stretch(s, at);
					const b		= s.buttons[i];
					const [mid, size] = s.vertical ? [b.offsetLeft + b.offsetWidth / 2, b.offsetWidth] : [b.offsetTop + b.offsetHeight / 2, b.offsetHeight];
					if (Math.abs(across - mid) <= mag[i].scale * size / 2) {
						s.mag = mag;
						this.magnified(level);
						return;
					}
				}
			}
		}
	}

	// a strip's buttons drawn as magnified, with the strips that came out of it following the icon they came out of
	private magnified(level: number) {
		const s = this.strips[level];
		s.buttons.forEach((b, i) => {
			const {scale, shift} = s.mag?.[i] ?? {scale: 1, shift: 0};
			b.style.scale		= scale === 1 ? '' : `${scale}`;
			b.style.translate	= shift ? (s.vertical ? `0 ${shift}px` : `${shift}px 0`) : '';
		});
		this.placeGauge(s);
		const next = this.strips[level + 1];
		if (next && s.open >= 0) {
			const {x: dx, y: dy} = this.place(s, s.open).centre().sub(next.base);
			if (dx || dy) {
				for (const n of this.strips.slice(level + 1)) {
					n.x += dx;
					n.y += dy;
					n.base = n.base.add(float2(dx, dy));
					n.element.style.translate = `${n.x - n.placed.x}px ${n.y - n.placed.y}px`;
				}
			}
		}
		if (this.captioned && this.captioned.level >= level)
			this.showCaption(this.captioned);
	}

	// the icon under the pointer, by where the icons end up: one sliding out must not be taken for under it
	private hit(e: MouseEvent) {
		if (this.isOpen) {
			const stage = this.stage.getBoundingClientRect();
			const px	= e.clientX - stage.left, py = e.clientY - stage.top;
			for (let level = this.strips.length; level--;) {
				const s = this.strips[level];
				for (let index = 0; index < s.buttons.length; index++) {
					if (this.place(s, index).contains(float2(px, py)))
						return {level, index};
				}
			}
		}
		return undefined;
	}
}
