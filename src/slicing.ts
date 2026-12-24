import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as xml from '@isopodlabs/xml';
import { float2 } from '@isopodlabs/maths/vector';
import { Rule, Rules, List, WithPrec, makeParser, type LALRParser } from '@isopodlabs/tison';
import { sliceDefaults, marlinDefaults, type SliceSettings, type Printer, type InfillPattern, type Adhesion, type RaftLayer } from '@isopodlabs/binary_meshes';

//-----------------------------------------------------------------------------
// Python expressions, as Cura's settings and G-code templates write them
// Values: numbers (int and float are not told apart), booleans, strings, null for None, arrays for lists and tuples, functions, modules
//-----------------------------------------------------------------------------

export class PyError extends Error {}
const fail = (kind: string, what: string): never => { throw new PyError(`${kind}: ${what}`); };

type Env	= (name: string) => unknown;
type Code	= (env: Env) => unknown;

class PyModule {
	constructor(readonly name: string, readonly members: Record<string, unknown>) {}
}

export function pyStr(v: unknown): string {
	return	typeof v === 'string'	? v
		:	typeof v === 'boolean'	? (v ? 'True' : 'False')
		:	v === null || v === undefined ? 'None'
		:	typeof v === 'number'	? (v === Infinity ? 'inf' : v === -Infinity ? '-inf' : Number.isNaN(v) ? 'nan' : String(v))
		:	Array.isArray(v)		? `[${v.map(i => typeof i === 'string' ? `'${i}'` : pyStr(i)).join(', ')}]`
		:	v instanceof PyModule	? `<module '${v.name}'>`
		:	'<function>';
}

export const truthy = (v: unknown) => Array.isArray(v) ? v.length > 0 : typeof v === 'number' ? v !== 0 : !!v;

const num = (v: unknown) => typeof v === 'number' ? v : typeof v === 'boolean' ? +v : fail('TypeError', `${pyStr(v)} is not a number`);

const iter = (v: unknown): unknown[] => Array.isArray(v) ? v : typeof v === 'string' ? [...v] : fail('TypeError', `${pyStr(v)} is not iterable`);

const isNumeric = (v: unknown) => typeof v === 'number' || typeof v === 'boolean';

function pyEq(a: unknown, b: unknown): boolean {
	return Array.isArray(a)	? Array.isArray(b) && a.length === b.length && a.every((x, i) => pyEq(x, b[i]))
		: isNumeric(a) && isNumeric(b) ? +a! === +b!
		: a === b;
}

function less(a: unknown, b: unknown): boolean {
	if (typeof a === 'string' && typeof b === 'string')
		return a < b;
	if (Array.isArray(a) && Array.isArray(b)) {
		const i = a.slice(0, b.length).findIndex((x, i) => !pyEq(x, b[i]));
		return i < 0 ? a.length < b.length : less(a[i], b[i]);
	}
	return num(a) < num(b);
}

function contains(container: unknown, item: unknown) {
	return	Array.isArray(container)		? container.some(x => pyEq(x, item))
		:	typeof container === 'string'	? container.includes(typeof item === 'string' ? item : fail('TypeError', `'in <string>' needs a string, not ${pyStr(item)}`))
		:	fail('TypeError', `${pyStr(container)} is not a container`);
}

const compares: Record<string, (a: unknown, b: unknown) => boolean> = {
	'==':		pyEq,
	'!=':		(a, b) => !pyEq(a, b),
	'<':		less,
	'>':		(a, b) => less(b, a),
	'<=':		(a, b) => less(a, b) || pyEq(a, b),
	'>=':		(a, b) => less(b, a) || pyEq(a, b),
	'in':		(a, b) => contains(b, a),
	'not in':	(a, b) => !contains(b, a),
};

function add(a: unknown, b: unknown) {
	return	typeof a === 'string' && typeof b === 'string'	? a + b
		:	Array.isArray(a) && Array.isArray(b)			? [...a, ...b]
		:	num(a) + num(b);
}

const divisor = (b: unknown) => num(b) || fail('ZeroDivisionError', 'division by zero');

// CPython's float floor division and modulo (float_divmod), so that 0.15 % 0.1 and the like come out as they do in Cura
function divmod(x: number, y: number) {
	let mod = x % y, div = (x - mod) / y;
	if (mod && (y < 0) !== (mod < 0)) {
		mod += y;
		div -= 1;
	}
	const floor = Math.floor(div);
	return {div: div - floor > 0.5 ? floor + 1 : floor, mod};
}

function index(v: unknown, i: unknown) {
	const items = typeof v === 'string' ? v : Array.isArray(v) ? v : fail('TypeError', `${pyStr(v)} is not subscriptable`);
	const n = num(i), k = n < 0 ? n + items.length : n;
	return Number.isInteger(n) && k >= 0 && k < items.length ? items[k] : fail('IndexError', `index ${n} out of range`);
}

type Keywords = Record<string, unknown>;

// functions that take keyword arguments, which come to them first
const takesKeywords = new WeakSet<(...args: any[]) => unknown>();

function call(f: unknown, args: unknown[], keywords: Keywords = {}) {
	return	typeof f !== 'function'		? fail('TypeError', `${pyStr(f)} is not callable`)
		:	takesKeywords.has(f as any)	? f(keywords, ...args)
		:	Object.keys(keywords).length ? fail('TypeError', `${Object.keys(keywords)[0]} is not an argument it takes`)
		:	f(...args);
}

const text = (v: unknown) => typeof v === 'string' ? v : fail('TypeError', `${pyStr(v)} is not a string`);

function find(v: string | unknown[], x: unknown) {
	return typeof v === 'string' ? v.indexOf(text(x)) : v.findIndex(y => pyEq(y, x));
}

// list, tuple and str methods
const sequenceMethods: Record<string, (v: string | unknown[]) => unknown> = {
	index:	v => (x: unknown) => {
		const i = find(v, x);
		return i >= 0 ? i : fail('ValueError', `${pyStr(x)} is not in ${pyStr(v)}`);
	},
	count:	v => (x: unknown) => typeof v === 'string' ? v.split(text(x)).length - 1 : v.filter(y => pyEq(y, x)).length,
};
const stringMethods: Record<string, (s: string) => unknown> = {
	find:		s => (x: unknown) => find(s, x),
	lower:		s => () => s.toLowerCase(),
	upper:		s => () => s.toUpperCase(),
	strip:		s => () => s.trim(),
	startswith:	s => (x: unknown) => s.startsWith(text(x)),
	endswith:	s => (x: unknown) => s.endsWith(text(x)),
	split:		s => (sep?: unknown) => sep === undefined || sep === null ? s.split(/\s+/).filter(w => w) : s.split(text(sep)),
	replace:	s => (a: unknown, b: unknown) => s.split(text(a)).join(text(b)),
	join:		s => (items: unknown) => iter(items).map(text).join(s),
};

function attribute(v: unknown, name: string) {
	return	v instanceof PyModule && name in v.members		? v.members[name]
		:	typeof v === 'string' && name in stringMethods	? stringMethods[name](v)
		:	(typeof v === 'string' || Array.isArray(v)) && name in sequenceMethods ? sequenceMethods[name](v)
		:	fail('AttributeError', `${pyStr(v)} has no attribute '${name}'`);
}

// Python's round: halves go to the even neighbour
function round(x: unknown, digits?: unknown) {
	const scale = 10 ** (digits === undefined || digits === null ? 0 : num(digits)), y = num(x) * scale, r = Math.round(y);
	return (r - y === 0.5 && r % 2 ? r - 1 : r) / scale;
}

// max and min, with key= and default=
function extreme(first: (a: unknown, b: unknown) => boolean) {
	const f = ({key, ...rest}: Keywords, ...args: unknown[]) => {
		const	items	= args.length === 1 ? iter(args[0]) : args;
		const	rank	= (x: unknown) => key === undefined || key === null ? x : call(key, [x]);
		return	items.length		? items.reduce((a, b) => first(rank(b), rank(a)) ? b : a)
			:	'default' in rest	? rest.default
			:	fail('ValueError', 'empty sequence');
	};
	takesKeywords.add(f);
	return f;
}

const unary	= (f: (x: number) => number) => (x: unknown) => f(num(x));
const domain	= (f: (x: number) => number, ok: (x: number) => boolean) => unary(x => ok(x) ? f(x) : fail('ValueError', 'math domain error'));

const math = new PyModule('math', {
	pi: Math.PI, e: Math.E, tau: 2 * Math.PI, inf: Infinity, nan: NaN,
	ceil:		unary(Math.ceil),
	floor:		unary(Math.floor),
	trunc:		unary(Math.trunc),
	fabs:		unary(Math.abs),
	sqrt:		domain(Math.sqrt, x => x >= 0),
	exp:		unary(Math.exp),
	log:		(x: unknown, base?: unknown) => domain(Math.log, x => x > 0)(x) / (base === undefined ? 1 : Math.log(num(base))),
	log2:		domain(Math.log2, x => x > 0),
	log10:		domain(Math.log10, x => x > 0),
	pow:		(a: unknown, b: unknown) => num(a) ** num(b),
	sin:		unary(Math.sin),
	cos:		unary(Math.cos),
	tan:		unary(Math.tan),
	asin:		domain(Math.asin, x => Math.abs(x) <= 1),
	acos:		domain(Math.acos, x => Math.abs(x) <= 1),
	atan:		unary(Math.atan),
	atan2:		(y: unknown, x: unknown) => Math.atan2(num(y), num(x)),
	hypot:		(...a: unknown[]) => Math.hypot(...a.map(num)),
	degrees:	unary(x => x * 180 / Math.PI),
	radians:	unary(x => x * Math.PI / 180),
	isnan:		(x: unknown) => Number.isNaN(num(x)),
	isinf:		(x: unknown) => Math.abs(num(x)) === Infinity,
});

function toInt(v: unknown) {
	if (typeof v === 'string')
		return /^\s*[-+]?\d+\s*$/.test(v) ? parseInt(v) : fail('ValueError', `invalid literal for int(): '${v}'`);
	const n = num(v);
	return Number.isFinite(n) ? Math.trunc(n) : fail('OverflowError', `cannot convert ${pyStr(n)} to integer`);
}

function toFloat(v: unknown) {
	if (typeof v !== 'string')
		return num(v);
	const s = v.trim().toLowerCase(), special: Record<string, number> = {inf: Infinity, '+inf': Infinity, '-inf': -Infinity, infinity: Infinity, '-infinity': -Infinity, nan: NaN};
	return s in special ? special[s] : /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/.test(s) ? parseFloat(s) : fail('ValueError', `could not convert string to float: '${v}'`);
}

// the Python built-ins Cura's expressions use, and a few more of the same kind
const builtins: Record<string, unknown> = {
	abs:	unary(Math.abs),
	all:	(v: unknown) => iter(v).every(truthy),
	any:	(v: unknown) => iter(v).some(truthy),
	bool:	truthy,
	float:	toFloat,
	int:	toInt,
	len:	(v: unknown) => typeof v === 'string' || Array.isArray(v) ? v.length : fail('TypeError', `${pyStr(v)} has no len()`),
	list:	(v: unknown = []) => [...iter(v)],
	map:	(f: unknown, ...lists: unknown[]) => {
		const items = lists.map(iter);
		return Array.from({length: Math.min(...items.map(i => i.length))}, (_, i) => call(f, items.map(l => l[i])));
	},
	max:	extreme((a, b) => less(b, a)),
	min:	extreme(less),
	round,
	str:	pyStr,
	sum:	(v: unknown, start: unknown = 0) => iter(v).reduce(add, start),
};

const globals: Record<string, unknown> = {math};

const unescape = (s: string) => s.slice(1, -1).replace(/\\(.)/g, (_, c: string) => ({n: '\n', t: '\t', r: '\r', '0': '\0', '\\': '\\', "'": "'", '"': '"'})[c] ?? '\\' + c);

// a comparison that may chain on (a < b < c tests both, as Python does); a parenthesised one is closed
const chains = new WeakMap<Code, {first: Code, links: [string, Code][]}>();
function comparison(left: Code, op: string, right: Code): Code {
	const	prior	= chains.get(left);
	const	first	= prior?.first ?? left;
	const	links	= [...prior?.links ?? [], [op, right] as [string, Code]];
	const	code: Code = env => {
		let a = first(env);
		for (const [op, next] of links) {
			const b = next(env);
			if (!compares[op](a, b))
				return false;
			a = b;
		}
		return true;
	};
	chains.set(code, {first, links});
	return code;
}

// [item for name in items if test], as a list
function comprehension(item: Code, name: string, items: Code, test?: Code): Code {
	return env => iter(items(env)).flatMap(x => {
		const inner: Env = n => n === name ? x : env(n);
		return !test || truthy(test(inner)) ? [item(inner)] : [];
	});
}

const NUMBER	= /(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/;
const STRING	= /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/;
const IDENT		= /[a-zA-Z_][a-zA-Z0-9_]*/;

function pythonParser() {
	const expr = Rules<Code>(self => {
		const	items	= List(self, ',');
		// a call's arguments: positional, then keyword
		const	args	= List(Rules<{name?: string, code: Code}>(
			Rule([self], $ => ({code: $[0]})),
			Rule([IDENT, '=', self] as const, $ => ({name: $[0], code: $[2]})),
		), ',');
		const	invoke	= (f: Code, given: {name?: string, code: Code}[]): Code => {
			const	positional	= given.filter(a => !a.name).map(a => a.code);
			const	keywords	= given.filter(a => a.name);
			if (keywords.length && given.indexOf(keywords[0]) < positional.length)
				throw new SyntaxError('a positional argument follows a keyword argument');
			return env => call(f(env), positional.map(c => c(env)), Object.fromEntries(keywords.map(a => [a.name, a.code(env)])));
		};
		const	each	= Rules<Code>(
			Rule([self, 'for', IDENT, 'in', self] as const, $ => comprehension($[0], $[2], $[4])),
			Rule([self, 'for', IDENT, 'in', self, 'if', self] as const, $ => comprehension($[0], $[2], $[4], $[6])),
		);
		const	list	= (codes: Code[]): Code => env => codes.map(c => c(env));
		const	binary	= (op: string, prec: string, f: (a: unknown, b: unknown) => unknown) => WithPrec(Rule([self, op, self], $ => (env: Env) => f($[0](env), $[2](env))), prec);
		const	compare	= (op: string) => WithPrec(Rule([self, op, self], $ => comparison($[0], op, $[2])), 'compare');
		const	numeric	= (op: string, prec: string, f: (a: number, b: number) => number) => binary(op, prec, (a, b) => f(num(a), num(b)));

		return [
			WithPrec(Rule([self, 'if', self, 'else', self], $ => (env: Env) => truthy($[2](env)) ? $[0](env) : $[4](env)), 'ternary'),

			WithPrec(Rule([self, 'or', self], $ => (env: Env) => {
				const a = $[0](env);
				return truthy(a) ? a : $[2](env);
			}), 'or'),
			WithPrec(Rule([self, 'and', self], $ => (env: Env) => {
				const a = $[0](env);
				return truthy(a) ? $[2](env) : a;
			}), 'and'),
			WithPrec(Rule(['not', self], $ => (env: Env) => !truthy($[1](env))), 'not'),

			...['==', '!=', '<', '>', '<=', '>=', 'in'].map(compare),
			WithPrec(Rule([self, 'not', 'in', self], $ => comparison($[0], 'not in', $[3])), 'compare'),

			binary('+', 'additive', add),
			numeric('-', 'additive', (a, b) => a - b),
			numeric('*', 'multiplicative', (a, b) => a * b),
			binary('/', 'multiplicative', (a, b) => num(a) / divisor(b)),
			binary('//', 'multiplicative', (a, b) => divmod(num(a), divisor(b)).div),
			binary('%', 'multiplicative', (a, b) => divmod(num(a), divisor(b)).mod),
			numeric('**', 'power', (a, b) => a ** b),

			WithPrec(Rule(['-', self], $ => (env: Env) => -num($[1](env))), 'unary'),
			WithPrec(Rule(['+', self], $ => (env: Env) => num($[1](env))), 'unary'),

			WithPrec(Rule([self, '.', IDENT] as const, $ => (env: Env) => attribute($[0](env), $[2])), 'postfix'),
			WithPrec(Rule([self, '(', ')'], $ => (env: Env) => call($[0](env), [])), 'postfix'),
			WithPrec(Rule([self, '(', args, ')'] as const, $ => invoke($[0], $[2])), 'postfix'),
			WithPrec(Rule([self, '(', args, ',', ')'] as const, $ => invoke($[0], $[2])), 'postfix'),
			WithPrec(Rule([self, '(', each, ')'] as const, $ => (env: Env) => call($[0](env), [$[2](env)])), 'postfix'),
			WithPrec(Rule([self, '[', self, ']'], $ => (env: Env) => index($[0](env), $[2](env))), 'postfix'),

			Rule(['(', self, ')'], $ => chains.has($[1]) ? (env: Env) => $[1](env) : $[1]),
			Rule(['(', ')'], () => () => []),
			Rule(['(', self, ',', ')'], $ => list([$[1]])),
			Rule(['(', self, ',', items, ')'] as const, $ => list([$[1], ...$[3]])),
			Rule(['(', self, ',', items, ',', ')'] as const, $ => list([$[1], ...$[3]])),
			Rule(['(', each, ')'] as const, $ => $[1]),
			Rule(['[', ']'], () => () => []),
			Rule(['[', items, ']'] as const, $ => list($[1])),
			Rule(['[', items, ',', ']'] as const, $ => list($[1])),
			Rule(['[', each, ']'] as const, $ => $[1]),

			Rule([NUMBER], $ => {
				const v = parseFloat($[0]);
				return () => v;
			}),
			Rule([STRING], $ => {
				const v = unescape($[0]);
				return () => v;
			}),
			// True, False and None as names: an upper-case keyword loses tison's equal-length tie-break to IDENT (as in compiler's py-parser)
			Rule([IDENT], $ => {
				const name = $[0], constants: Record<string, unknown> = {True: true, False: false, None: null};
				return name in constants ? () => constants[name] : (env: Env) => env(name);
			}),
		];
	});

	return makeParser({
		skip: [/\s+/],
		// lowest first
		precedence: {
			ternary:		'right',
			or:				'left',
			and:			'left',
			not:			'right',
			compare:		'left',
			additive:		'left',
			multiplicative:	'left',
			unary:			'right',
			power:			'right',
			postfix:		'left',
		},
		start: expr,
	});
}

let parser: LALRParser<Code> | undefined;
const compiled = new Map<string, Code>();

// an expression, parsed once
export function compile(text: string) {
	let code = compiled.get(text);
	if (!code)
		compiled.set(text, code = (parser ??= pythonParser()).parse(text));
	return code;
}

// an expression's value: its names are Python's built-ins, else what `names` gives (undefined or null for nothing), else math
export function pyEval(text: string, names: (name: string) => unknown = () => undefined) {
	return compile(text)(name => {
		if (name in builtins)
			return builtins[name];
		const v = names(name);
		return v !== undefined && v !== null ? v : name in globals ? globals[name] : fail('NameError', `name '${name}' is not defined`);
	});
}

// Python's ast.literal_eval
export const literal = (text: string) => compile(text)(name => fail('ValueError', `'${name}' is not a literal`));

//-----------------------------------------------------------------------------
// Cura's stacks: the active machine's global stack and its extruders' stacks, read from Cura's files
//-----------------------------------------------------------------------------

// a setting's value as a formula, written =... in a profile and as the value of a definition
export class Formula {
	constructor(readonly code: string) {}
}

export interface Definition {
	type?:					string;
	value?:					unknown;		// a Formula, or rarely a literal
	default_value?:			unknown;
	resolve?:				Formula;
	limit_to_extruder?:		unknown;
	settable_per_extruder?:	boolean;
	[property: string]:		unknown;
}

export interface Stack {
	position:		number;							// -1 for the global stack
	enabled:		boolean;
	containers:		Record<string, unknown>[];		// Cura's containers 0 (user) to 6 (definition changes): literals or Formulas
	definition:		Record<string, Definition>;		// 7, the .def.json chain flattened
	material?:		{id: string, type?: string, brand?: string};
}

export interface CuraProfile {
	machine:		string;
	global:			Stack;
	extruders:		Stack[];						// by position
	quality?:		string;							// the quality type in the stacks: the one asked for, else Cura's
	curaQuality?:	string;							// the one Cura has chosen
	qualities:		CuraQuality[];					// those Cura offers the machine with its extruders' materials and nozzles
}

/** A quality Cura offers: its type (as profiles name it), its name, and the layer height it sets */
export interface CuraQuality {
	type:		string;
	name:		string;
	height?:	number;
}

type IniSections = Record<string, Record<string, string>>;

// Cura's .cfg files, as Python's configparser reads them: an indented line continues the value above it
function parseCuraIni(filePath: string): IniSections {
	const	result: IniSections = {};
	let		section: Record<string, string> | undefined, key = '';

	for (const line of fs.readFileSync(filePath, 'utf-8').split(/\r?\n/)) {
		const trimmed = line.trim();
		if (/^\s/.test(line) && section && key && trimmed)
			section[key] += '\n' + trimmed;
		else if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';'))
			key = '';
		else if (trimmed.startsWith('[') && trimmed.endsWith(']'))
			section = result[trimmed.slice(1, -1).trim()] ??= {};
		else if (section && trimmed.includes('=')) {
			const eq = trimmed.indexOf('=');
			key = trimmed.slice(0, eq).trim();
			section[key] = trimmed.slice(eq + 1).trim();
		}
	}
	return result;
}

// Cura saves a container under its id quoted as Python's urllib.parse.quote_plus does ('Ender 3 #2' as 'Ender+3+%232')
const quotePlus = (id: string) => encodeURIComponent(id).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase()).replace(/%20/g, '+');

function findContainer(id: string, dirs: string[], exts: string[]): string | undefined {
	const names = new Set(exts.flatMap(ext => [id + ext, quotePlus(id) + ext]));
	for (const dir of dirs.filter(d => fs.existsSync(d))) {
		const found = fs.readdirSync(dir, {recursive: true, encoding: 'utf-8'}).find(f => names.has(path.basename(f)));
		if (found)
			return path.join(dir, found);
	}
}

// a .def.json and those it inherits, flattened: overrides merge into the setting they override (a default_value override keeps the value formula)
function definitions(id: string, dirs: string[]): Record<string, Definition> {
	const file = findContainer(id, dirs, ['.def.json']) ?? fail('Error', `no definition ${id} in ${dirs.join(', ')}`);
	const json = JSON.parse(fs.readFileSync(file, 'utf-8')) as {inherits?: string, settings?: Record<string, Definition>, overrides?: Record<string, Definition>};
	const settings = json.inherits ? definitions(json.inherits, dirs) : {};
	const merge = (key: string, {children, ...props}: Definition) => {
		for (const p of ['value', 'resolve', 'limit_to_extruder'])
			if (typeof props[p] === 'string')
				props[p] = new Formula(props[p] as string);
		settings[key] = {...settings[key], ...props};
		for (const [k, child] of Object.entries(children as Record<string, Definition> ?? {}))
			merge(k, child);
	};
	for (const [key, setting] of Object.entries({...json.settings, ...json.overrides}))
		merge(key, setting);
	return settings;
}

// a value as a profile writes it: '=' and a formula, or text read as the setting's type reads it (SettingDefinition's type table); a
// bool as CuraEngine reads one, in either case (Cura's own Dynamic Quality has 'true')
function settingValue(text: string, type?: string): unknown {
	return	text.startsWith('=')	? new Formula(text.slice(1))
		:	type === 'bool' && /^(true|false)$/i.test(text) ? text.toLowerCase() === 'true'
		:	type === 'float'		? literal(text.replace(/,/g, '.').replace(/(?<![.\w\d])0+(\d+)/g, '$1'))
		:	['int', 'bool', 'polygon', 'polygons', 'extruder', 'optional_extruder'].includes(type!) ? literal(text)
		:	text;
}

// XmlMaterialProfile's names for the settings an .fdm_material sets
const materialSettings = {
	'print temperature':				'default_material_print_temperature',
	'heated bed temperature':			'default_material_bed_temperature',
	'standby temperature':				'material_standby_temperature',
	'processing temperature graph':		'material_flow_temp_graph',
	'print cooling':					'cool_fan_speed',
	'retraction amount':				'retraction_amount',
	'retraction speed':					'retraction_speed',
	'adhesion tendency':				'material_adhesion_tendency',
	'surface energy':					'material_surface_energy',
	'build volume temperature':			'build_volume_temperature',
	'anti ooze retract position':		'material_anti_ooze_retracted_position',
	'anti ooze retract speed':			'material_anti_ooze_retraction_speed',
	'break preparation position':		'material_break_preparation_retracted_position',
	'break preparation speed':			'material_break_preparation_speed',
	'break preparation temperature':	'material_break_preparation_temperature',
	'break position':					'material_break_retracted_position',
	'flush purge speed':				'material_flush_purge_speed',
	'flush purge length':				'material_flush_purge_length',
	'end of filament purge speed':		'material_end_of_filament_purge_speed',
	'end of filament purge length':		'material_end_of_filament_purge_length',
	'maximum park duration':			'material_maximum_park_duration',
	'no load move factor':				'material_no_load_move_factor',
	'break speed':						'material_break_speed',
	'break temperature':				'material_break_temperature',
} as const;

function isMaterialSetting(key: string): key is keyof typeof materialSettings {
	return key in materialSettings;
}

// a material's settings for any machine (the stack names the base material; per-machine variants get ids of their own)
function readMaterial(file: string, typeOf: (key: string) => string | undefined) {
	const	root	= xml.parse(fs.readFileSync(file, 'utf-8')).allElements().find(e => e.name === 'fdmmaterial')!;
	const	child	= (e: xml.Element | undefined, name: string) => e?.allElements().find(c => c.name === name);
	const	values: Record<string, unknown> = {};
	const	diameter = child(child(root, 'properties'), 'diameter')?.firstText();
	if (diameter)
		values.material_diameter = settingValue(diameter, typeOf('material_diameter'));

	for (const s of child(root, 'settings')?.allElements() ?? []) {
		const key = s.attributes.key as string, text = s.firstText() ?? '';
		if (s.name === 'setting' && key === 'processing temperature graph')
			values[materialSettings[key]] = s.allElements().map(p => [parseFloat(p.attributes.flow), parseFloat(p.attributes.temperature)]);
		else if (s.name === 'setting' && isMaterialSetting(key))
			values[materialSettings[key]] = settingValue(text, typeOf(materialSettings[key]));
		else if (s.name === 'cura:setting')
			values[key] = /^(yes|no)$/i.test(text) ? /^yes$/i.test(text) : settingValue(text, typeOf(key));
	}
	const name = child(child(root, 'metadata'), 'name');
	return {values, metadata: {type: child(name, 'material')?.firstText(), brand: child(name, 'brand')?.firstText()}};
}

// the stack a .global.cfg or .extruder.cfg describes
function readStack(ini: IniSections, position: number, defs: Record<string, Definition>, userDir: string, resourcesDir: string, typeOf: (key: string) => string | undefined): Stack {
	const ids	= ini.containers ?? {};
	const dirs	= (name: string) => [path.join(userDir, name), path.join(resourcesDir, name)];
	const stack: Stack = {position, enabled: ini.metadata?.enabled !== 'False', containers: [], definition: defs};

	for (const [i, kind] of ['user', 'quality_changes', 'intent', 'quality', 'materials', 'variants', 'definition_changes'].entries()) {
		const id = ids[i];
		const file = id && id !== 'empty' && !id.startsWith('empty_') ? findContainer(id, dirs(kind), kind === 'materials' ? ['.xml.fdm_material', '.fdm_material'] : ['.inst.cfg']) : undefined;
		if (file && kind === 'materials') {
			const {values, metadata} = readMaterial(file, typeOf);
			stack.containers.push(values);
			stack.material = {id, ...metadata};
		} else {
			stack.containers.push(Object.fromEntries(Object.entries(file ? parseCuraIni(file).values ?? {} : {}).map(([k, v]) => [k, settingValue(v, typeOf(k))])));
		}
	}
	return stack;
}

// Where Cura keeps the user's settings (the newest version's folder that has a cura.cfg) and its own resources, on this machine; either
// may be given instead (an empty string means find it)
export function locateCura(userDir = '', resourcesDir = ''): {userDir: string, resourcesDir: string} {
	const	home	= os.homedir();
	const	roots	= process.platform === 'darwin'	? [path.join(home, 'Library/Application Support/cura')]
					: process.platform === 'win32'	? [path.join(process.env.APPDATA ?? path.join(home, 'AppData/Roaming'), 'cura')]
					: [path.join(process.env.XDG_CONFIG_HOME ?? path.join(home, '.config'), 'cura'), path.join(process.env.XDG_DATA_HOME ?? path.join(home, '.local/share'), 'cura')];
	const	version	= (name: string) => name.split('.').map(Number);
	const	newest	= (names: string[]) => names.sort((a, b) => {
		const x = version(a), y = version(b);
		for (let i = 0; i < Math.max(x.length, y.length); i++)
			if ((x[i] ?? 0) !== (y[i] ?? 0))
				return (y[i] ?? 0) - (x[i] ?? 0);
		return 0;
	})[0];

	if (!userDir) {
		for (const root of roots) {
			const name = fs.existsSync(root) ? newest(fs.readdirSync(root).filter(f => /^\d+(\.\d+)*$/.test(f) && fs.existsSync(path.join(root, f, 'cura.cfg')))) : undefined;
			if (name) {
				userDir = path.join(root, name);
				break;
			}
		}
		if (!userDir)
			throw new Error(`Cura's settings were not found in ${roots.join(' or ')}: set bitmaps.cura.userDir`);
	}

	if (!resourcesDir) {
		const	suffix		= path.join('share', 'cura', 'resources');
		const	programs	= (dir: string | undefined) => dir && fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => /^(UltiMaker|Ultimaker) Cura/i.test(f)).sort().reverse().map(f => path.join(dir, f)) : [];
		const	candidates	= process.platform === 'darwin'	? ['/Applications/UltiMaker Cura.app', '/Applications/Ultimaker Cura.app'].map(a => path.join(a, 'Contents/Resources', suffix))
							: process.platform === 'win32'	? [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')].flatMap(programs).map(d => path.join(d, suffix))
							: ['/usr', '/usr/local', '/opt/cura', '/snap/cura-slicer/current/usr', '/var/lib/flatpak/exports'].map(d => path.join(d, suffix));
		resourcesDir = candidates.find(d => fs.existsSync(path.join(d, 'definitions')))
			?? fail('Error', `Cura's resources were not found: set bitmaps.cura.resourcesDir`);
	}
	return {userDir, resourcesDir};
}

// The qualities Cura offers beside the stacks' own, as its quality menu does: each type with a global quality for the same definition
// as the active one (in its folder, or the user's), and an extruder quality for each enabled extruder's material and nozzle (those of
// its active quality, so Cura's own matching of materials is followed rather than redone); with the ids that make each the stacks'
function qualitiesOf(globalIni: IniSections, extruderInis: IniSections[], userDir: string, resourcesDir: string) {
	const	dirs	= [path.join(userDir, 'quality'), path.join(resourcesDir, 'quality')];
	const	activeFile = findContainer(globalIni.containers?.[3] ?? '', dirs, ['.inst.cfg']);
	if (!activeFile)
		return {offered: []};
	const	files	= [path.dirname(activeFile), dirs[0]].filter(d => fs.existsSync(d)).flatMap(dir => fs.readdirSync(dir, {recursive: true, encoding: 'utf-8'})
		.filter(f => f.endsWith('.inst.cfg'))
		.map(f => ({id: decodeURIComponent(path.basename(f, '.inst.cfg').replace(/\+/g, ' ')), ini: parseCuraIni(path.join(dir, f))}))
		.filter(f => f.ini.metadata?.type === 'quality'));
	const	byId	= (id: string | undefined) => files.find(f => f.id === id)?.ini;
	const	active	= byId(globalIni.containers[3]);
	const	definition = active?.general?.definition;
	// each enabled extruder's active quality: what one of another type must match
	const	extruders = extruderInis.map(ini => ini.metadata?.enabled === 'False' ? undefined : byId(ini.containers?.[3])?.metadata);

	const	offered = files.filter(f => f.ini.general?.definition === definition && f.ini.metadata.global_quality === 'True').flatMap(({id, ini}) => {
		const	type	= ini.metadata.quality_type;
		const	ids		= extruderInis.map((e, k) => {
			const	m = extruders[k];
			return m ? files.find(f => f.ini.general?.definition === definition && f.ini.metadata.quality_type === type && f.ini.metadata.global_quality !== 'True'
				&& f.ini.metadata.material === m.material && f.ini.metadata.variant === m.variant)?.id : e.containers?.[3];
		});
		const	height	= Number(ini.values?.layer_height);
		return ids.every(id => id) ? [{type, name: ini.general?.name ?? type, ...(isFinite(height) ? {height} : {}), global: id, extruders: ids as string[]}] : [];
	}).sort((a, b) => (a.height ?? 0) - (b.height ?? 0));
	return {active: active?.metadata?.quality_type, offered};
}

// The active machine's stacks: start at cura.cfg, then its .global.cfg and the .extruder.cfg files that name it. A quality type, when
// Cura offers it, is put in them in place of Cura's, as choosing it in Cura would (with no custom profile or intent over it)
export function resolveActiveCuraSettings(userDir: string, resourcesDir: string, quality?: string): CuraProfile {
	const	curaCfg		= path.join(userDir, 'cura.cfg');
	const	machine		= parseCuraIni(curaCfg).cura?.active_machine ?? fail('Error', `no active_machine in ${curaCfg}`);
	const	machinesDir	= path.join(userDir, 'machine_instances');
	const	globalIni	= fs.readdirSync(machinesDir).filter(f => f.endsWith('.global.cfg')).map(f => parseCuraIni(path.join(machinesDir, f))).find(ini => ini.general?.id === machine || ini.general?.name === machine)
		?? fail('Error', `no stack for ${machine} in ${machinesDir}`);
	const	extrudersDir = path.join(userDir, 'extruders');
	const	extruderInis = (fs.existsSync(extrudersDir) ? fs.readdirSync(extrudersDir) : [])
		.filter(f => f.endsWith('.extruder.cfg'))
		.map(f => parseCuraIni(path.join(extrudersDir, f)))
		.filter(ini => ini.metadata?.machine === machine && ini.containers?.[7])
		.sort((a, b) => Number(a.metadata.position ?? 0) - Number(b.metadata.position ?? 0));

	const	{active, offered} = qualitiesOf(globalIni, extruderInis, userDir, resourcesDir);
	const	chosen		= quality === active ? undefined : offered.find(q => q.type === quality);
	const	as			= (ini: IniSections, id: string | undefined): IniSections => chosen && id ? {...ini, containers: {...ini.containers, 1: 'empty_quality_changes', 2: 'empty_intent', 3: id}} : ini;

	const	defDirs		= [path.join(resourcesDir, 'definitions'), path.join(userDir, 'definitions')];
	const	globalDefs	= definitions(globalIni.containers?.[7] ?? fail('Error', `no definition for ${machine}`), defDirs);
	const	global		= readStack(as(globalIni, chosen?.global), -1, globalDefs, userDir, resourcesDir, key => globalDefs[key]?.type);
	const	extruders	= extruderInis.map((ini, k) => {
		const defs = definitions(ini.containers[7], [path.join(resourcesDir, 'extruders'), ...defDirs]);
		return readStack(as(ini, chosen?.extruders[k]), Number(ini.metadata.position ?? 0), defs, userDir, resourcesDir, key => (defs[key] ?? globalDefs[key])?.type);
	});

	return {machine, global, extruders, quality: chosen?.type ?? active, curaQuality: active, qualities: offered.map(({type, name, height}) => ({type, name, height}))};
}

//-----------------------------------------------------------------------------
// Settings' values, worked out as Cura's stacks (UM ContainerStack, cura GlobalStack and ExtruderStack) and its formula functions
// (CuraFormulaFunctions) do. `from` skips the stacks' first containers, as Cura's evaluate_from_container_index does
//-----------------------------------------------------------------------------

export class CuraSettings {
	private cache		= new Map<Stack, Map<string, unknown>>();
	private resolving	= new Set<string>();
	private operators	= [this.makeOperators(0), this.makeOperators(1)];

	constructor(readonly profile: CuraProfile) {}

	get global()	{ return this.profile.global; }

	// what Cura's getProperty(key, 'value') gives on the stack
	value(stack: Stack, key: string, from = 0): unknown {
		if (from)
			return this.lookup(stack, key, from);
		const cache = this.cache.get(stack) ?? this.cache.set(stack, new Map).get(stack)!;
		if (!cache.has(key))
			cache.set(key, this.lookup(stack, key, 0));
		return cache.get(key);
	}

	// an expression evaluated on the stack, with extra names (G-code templates have a few)
	evaluate(raw: unknown, stack: Stack, from = 0, extra?: Record<string, unknown>): unknown {
		if (!(raw instanceof Formula))
			return raw;
		const ops = this.operators[from ? 1 : 0];
		try {
			return pyEval(raw.code, name => extra && name in extra ? extra[name] : ops[name as keyof typeof ops] ?? this.value(stack, name, from));
		} catch (e) {
			// SettingFunction's own rule: a formula that raises is 0
			if (e instanceof PyError)
				return 0;
			throw e;
		}
	}

	extruder(position: unknown) {
		const n = toInt(position);
		return this.profile.extruders[n === -1 ? this.defaultPosition() : n];
	}

	defaultPosition() {
		return this.profile.extruders.find(e => e.enabled)?.position ?? 0;
	}

	// the extruders a print can use
	active() {
		const count = num(this.value(this.global, 'machine_extruder_count'));
		return this.profile.extruders.filter(e => e.enabled && e.position < count);
	}

	// the extruder the print starts with (ExtruderManager.getInitialExtruderNr); the first used is the default one, as one part is sliced
	initialExtruder() {
		const	g = (key: string) => this.value(this.global, key);
		const	adhesion = g('adhesion_type');
		return	adhesion === 'skirt' || adhesion === 'brim' ? (g('skirt_brim_extruder_nr') === -1 ? this.defaultPosition() : toInt(g('skirt_brim_extruder_nr')))
			:	adhesion === 'raft' ? toInt(g('raft_base_extruder_nr'))
			:	(truthy(g('support_enable')) || g('support_structure') === 'tree') && truthy(g('support_brim_enable')) ? toInt(g('support_infill_extruder_nr'))
			:	this.defaultPosition();
	}

	// a property other than value: the stack's definition, then (for an extruder's stack) the global one
	private definition(stack: Stack, key: string) {
		return stack.definition[key] ?? this.global.definition[key];
	}

	private limit(stack: Stack, key: string, from: number) {
		const limit = this.definition(stack, key)?.limit_to_extruder;
		return limit === undefined ? -1 : toInt(this.evaluate(limit, stack, from));
	}

	// the first value set from container `from` down, else the definition's (getRawProperty): an extruder's stack goes on to the global one
	raw(stack: Stack, key: string, from = 0): unknown {
		const set = stack.containers.slice(from).find(c => key in c);
		if (set)
			return set[key];
		const def = stack.definition[key];
		return def ? def.value ?? def.default_value ?? 0 : stack !== this.global ? this.raw(this.global, key, from) : undefined;
	}

	private lookup(stack: Stack, key: string, from: number): unknown {
		const	global	= this.global;
		const	perExtruder = this.definition(stack, key)?.settable_per_extruder ?? true;
		if (stack !== global) {
			if (!perExtruder)
				return this.value(global, key, from);
			const limit = this.limit(stack, key, from);
			if (limit !== -1 && limit !== stack.position && this.profile.extruders[limit]) {
				const v = this.value(this.profile.extruders[limit], key, from);
				if (v !== undefined && v !== null)
					return v;
			}
		} else {
			if (!global.definition[key])
				return undefined;
			const resolve = global.definition[key].resolve;
			if (resolve && !this.resolving.has(key) && !(key in global.containers[0] || key in global.containers[1])) {
				this.resolving.add(key);
				const v = this.evaluate(resolve, global, from);
				this.resolving.delete(key);
				if (v !== undefined && v !== null)
					return v;
			}
			const limit = this.limit(global, key, from);
			if (limit !== -1 && perExtruder && this.profile.extruders[limit]) {
				const v = this.value(this.profile.extruders[limit], key, from);
				if (v !== undefined && v !== null)
					return v;
			}
		}
		return this.evaluate(this.raw(stack, key, from), stack, from);
	}

	// the functions Cura registers for formulas; under a from-container context (from > 0) they work from container 1, as Cura's are overridden to
	private makeOperators(from: number) {
		const	lower		= (v: unknown) => typeof v === 'string' ? v.toLowerCase() : v;
		const	inExtruder	= (position: unknown, key: string, from: number) => {
			const n = toInt(position), stack = this.extruder(n) ?? (n !== 0 ? this.extruder(0) : undefined);
			return stack ? lower(this.evaluate(this.raw(stack, key, from), stack, from)) : null;
		};
		return {
			extruderValue:				(position: unknown, key: string) => inExtruder(position, key, from),
			extruderValues:				(key: string) => {
				const values = this.active().filter(e => this.raw(e, key, from) !== undefined).map(e => this.evaluate(this.raw(e, key, from), e, from));
				return values.length ? values : [this.value(this.global, key, from)];
			},
			resolveOrValue:				(key: string) => this.value(this.global, key, from),
			defaultExtruderPosition:	() => String(this.defaultPosition()),
			anyExtruderWithMaterial:	(key: string) => String(this.active().find(e => e.containers[4][key] !== undefined)?.position ?? this.defaultPosition()),
			anyExtruderNrWithOrDefault:	(key: string) => {
				const found = this.active().find(e => {
					const raw = this.raw(e, key, from);
					return raw instanceof Formula || truthy(raw);
				});
				return found ? String(found.position) : null;
			},
			valueFromContainer:			(key: string, index: unknown) => this.value(this.global, key, toInt(index)),
			extruderValueFromContainer:	(position: unknown, key: string, index: unknown) => inExtruder(position, key, toInt(index)),
			debug:						(v: unknown) => v,
		};
	}

	// A start or end G-code template filled in as Cura's GcodeStartEndFormatter does: {expression}, {expression, extruder} and
	// {if ...} {elif ...} {else} {endif} lines, evaluated in the given extruder's stack
	format(template: string, position = this.initialExtruder()): string {
		const	later	= ['filament_cost', 'print_time', 'filament_amount', 'filament_weight', 'jobname'];
		const	now		= new Date(), pad = (n: number) => String(n).padStart(2, '0');
		const	extras	= (stack: Stack) => ({
			material_id:			stack.material?.id ?? '',
			material_type:			stack.material?.type ?? '',
			material_brand:			stack.material?.brand ?? '',
			print_bed_temperature:	this.value(stack, 'material_bed_temperature'),
			print_temperature:		this.value(stack, 'material_print_temperature'),
			travel_speed:			this.value(stack, 'speed_travel'),
			time:					`${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`,
			date:					`${pad(now.getDate())}-${pad(now.getMonth() + 1)}-${now.getFullYear()}`,
			day:					['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][now.getDay()],
			initial_extruder_nr:	this.initialExtruder(),
		});
		const	stackOf	= (n: number) => n === -1 ? this.global : this.extruder(n) ?? this.global;
		let		state: 'outside' | 'true' | 'false' | 'done' = 'outside';

		let		out = '', at = 0;
		for (const m of template.matchAll(/{(if|else|elif|endif)?\s*([^{}]*?)\s*(?:,\s*([^{}]*))?\s*}(\n?)/g)) {
			const [whole, condition, expression, extruderExpr, eol] = m;
			if (state === 'outside' || state === 'true')
				out += template.slice(at, m.index);
			at = m.index + whole.length;

			if (!condition && later.includes(expression)) {
				out += `{${expression}}`;
				continue;
			}
			if (condition === 'if' && state !== 'outside')
				fail('SyntaxError', 'nested conditions are not supported');
			if (condition && condition !== 'if' && state === 'outside')
				fail('SyntaxError', `{${condition}} without {if}`);

			if (condition && condition !== 'if' && state === 'true')
				state = 'done';
			const evaluate = !condition ? state === 'outside' || state === 'true' : condition === 'if' || (condition === 'elif' && state === 'false');
			if (condition === 'else' && state === 'false')
				state = 'true';
			if (condition === 'endif')
				state = 'outside';

			if (evaluate) {
				const	n		= extruderExpr === undefined ? position : toInt(this.evaluate(new Formula(extruderExpr), this.global, 0, extras(this.global)));
				const	stack	= stackOf(n);
				const	value	= this.evaluate(new Formula(expression), stack, 0, extras(stack));
				if (condition)
					state = truthy(value) ? 'true' : 'false';
				else
					out += pyStr(value) + eol;
			}
		}
		if (state === 'outside' || state === 'true')
			out += template.slice(at);
		return out;
	}
}

//-----------------------------------------------------------------------------
// what our slicer takes from Cura's settings, worked out on the extruder the print starts with
//-----------------------------------------------------------------------------

type KeysOfNumbers<T> = keyof {
	[K in keyof T as Required<T>[K] extends number ? K : never]: T[K];
}

function numbers(settings: CuraSettings) {
	const stack = settings.extruder(settings.initialExtruder()) ?? settings.global;
	return {
		stack,
		number:	(key: string) => {
			const v = settings.value(stack, key);
			return isNumeric(v) && Number.isFinite(+v!) ? +v! : fail('Error', `Cura's ${key} is ${pyStr(v)}, not a number`);
		},
	};
}

// Cura's infill patterns as the nearest of ours
const patterns: Record<string, InfillPattern> = {
	lines: 'lines', zigzag: 'zigzag', grid: 'grid', cross: 'grid', cross_3d: 'grid', triangles: 'triangles', trihexagon: 'triangles',
	cubic: 'cubic', cubicsubdiv: 'cubic', tetrahedral: 'cubic', quarter_cubic: 'cubic', concentric: 'concentric', gyroid: 'gyroid', lightning: 'lines',
};

// Cura's overhanging walls (on below 90°, from upright): its speed factors (percentages), each for an equal share of the angles from
// wall_overhang_angle up to 90°, as Cura divides them
function overhangOf(settings: CuraSettings, stack: ReturnType<typeof numbers>['stack'], number: (key: string) => number) {
	const	angle	= number('wall_overhang_angle'), value = settings.value(stack, 'wall_overhang_speed_factors');
	const	factors	= iter(typeof value === 'string' ? literal(value) : value).map(v => num(v));
	return angle < 90 && factors.length ? {angles: factors.map((_, j) => angle + (90 - angle) * j / factors.length), factors} : undefined;
}

export function extractSliceSettings(profile: CuraProfile): SliceSettings {
	const	settings	= new CuraSettings(profile);
	const	{stack, number} = numbers(settings);
	const	text		= (key: string) => pyStr(settings.value(stack, key));
	const	on			= (key: string) => truthy(settings.value(stack, key));
	// an [int] setting is its text, as Cura keeps it
	const	angles		= settings.value(stack, 'infill_angles');
	const	angle		= iter(typeof angles === 'string' ? literal(angles) : angles)[0];
	const	raft		= (layer: string): RaftLayer => ({height: number(`raft_${layer}_thickness`), width: number(`raft_${layer}_line_width`), spacing: number(`raft_${layer}_line_spacing`)});
	const	adhesion	= text('adhesion_type');
	// the head round the nozzle, Cura's x right and y towards the front, as the bed's own (y towards the back); a polygon is a list of
	// points, in the setting's text or already read
	const	polygon		= settings.value(settings.global, 'machine_head_with_fans_polygon');
	const	points		= iter(typeof polygon === 'string' ? literal(polygon) : polygon).map(p => iter(p).map(Number));
	const	head		= points.length > 2 && points.every(p => p.length === 2 && p.every(Number.isFinite)) ? points.map(([x, y]) => float2(x, -y)) : undefined;

	// with the head's footprint, which is all of it below the gantry, a piece printed ahead can only meet the gantry: as high as that
	const	gantry		= head ? number('gantry_height') : NaN;
	// a wall leaning θ hangs h tan θ past the layer under it: as a share of its bead
	const	overhang	= overhangOf(settings, stack, number);

	return {
		...head ? {head} : {},
		...gantry > 0 ? {clearance: gantry} : {},
		...overhang ? {overhangs: overhang.angles.map(a => number('layer_height') * Math.tan(a * Math.PI / 180) / number('line_width'))} : {},
		...on('bridge_settings_enabled') ? {bridges: number('bridge_skin_support_threshold') / 100} : {},
		// Z Seam Alignment: at Z Seam X and Y (Cura's User Specified, its position, on the bed or from each part's middle), shortest, random
		// or sharpest corner, with its Seam Corner Preference
		seam: {
			type:		({back: 'at', shortest: 'nearest', random: 'random', sharpest_corner: 'corner'} as const)[text('z_seam_type') as 'back'] ?? 'nearest',
			at:			float2(number('z_seam_x'), number('z_seam_y')),
			relative:	on('z_seam_relative'),
			corner:		({z_seam_corner_none: 'none', z_seam_corner_inner: 'inner', z_seam_corner_outer: 'outer', z_seam_corner_any: 'any', z_seam_corner_weighted: 'weighted'} as const)[text('z_seam_corner') as 'z_seam_corner_none'] ?? 'none',
		},
		// Cura's adaptive layers as the slicer's: its variation either way of the layer height, and its topography (the most one layer's
		// edge is from the next's) as a share of a bead (where the slicer holds only faces facing down to it)
		...truthy(settings.value(settings.global, 'adaptive_layer_height_enabled')) ? {adaptive: {
			least:	number('layer_height') - number('adaptive_layer_height_variation'),
			most:	number('layer_height') + number('adaptive_layer_height_variation'),
			hang:	number('adaptive_layer_height_threshold') / number('line_width'),
		}} : {},
		height:		number('layer_height'),
		first:		number('layer_height_0'),
		width:		number('line_width'),
		...number('machine_nozzle_size') > 0 ? {nozzle: number('machine_nozzle_size')} : {},
		walls:		number('wall_line_count'),
		density:	number('infill_sparse_density') / 100,
		top:		number('top_layers'),
		bottom:		number('bottom_layers'),
		angle:		angle === undefined ? 45 : num(angle),
		overlap:	number('infill_overlap') / 100,
		resolution:	number('meshfix_maximum_deviation'),
		pattern:	patterns[text('infill_pattern')] ?? 'lines',
		adhesion:	adhesion === 'skirt' ? {type: 'skirt', lines: number('skirt_line_count'), gap: number('skirt_gap'), minLength: number('skirt_brim_minimal_length')}
			: adhesion === 'brim' ? {type: 'brim', lines: number('brim_line_count')}
			// the part's first layer sinks into the air gap by layer_0_z_overlap
			: adhesion === 'raft' ? {type: 'raft', margin: number('raft_margin'), airgap: number('raft_airgap') - number('layer_0_z_overlap'), layers: [
				raft('base'),
				...Array.from({length: number('raft_interface_layers')}, () => raft('interface')),
				...Array.from({length: number('raft_surface_layers')}, () => raft('surface')),
			]}
			: {type: 'none'} satisfies Adhesion,
		// tree support is drawn as the plain kind
		support:	on('support_enable') ? {
			angle:			number('support_angle'),
			density:		number('support_infill_rate') / 100,
			xy:				number('support_xy_distance'),
			top:			number('support_top_distance'),
			bottom:			number('support_bottom_distance'),
			roof:			on('support_roof_enable') ? Math.round(number('support_roof_height') / number('layer_height')) : 0,
			roofDensity:	number('support_roof_density') / 100,
			everywhere:		text('support_type') === 'everywhere',
			walls:			number('support_wall_count'),
		} : undefined,
	};
}

// each kind of adhesion as it is where it is asked for and Cura's profile has another
export const adhesions = {
	none:	{type: 'none'},
	skirt:	{type: 'skirt', lines: 1, gap: 3, minLength: 250},
	brim:	{type: 'brim', lines: 8},
	raft:	{type: 'raft', margin: 15, airgap: 0.3, layers: [{height: 0.3, width: 0.8, spacing: 1.6}, {height: 0.27, width: 0.4, spacing: 0.8}, {height: 0.1, width: 0.4, spacing: 0.4}]},
} satisfies {[K in Adhesion['type']]: Adhesion & {type: K}};

// The settings the user has set in VS Code (`get` gives undefined for one not set) laid over what the Cura profile gave. What the slicer
// finds a part needs (walls hanging out slowed and widened, bridges, thinner layers under them) is on unless set off here, whatever
// Cura's own switches for it say; how they are done is Cura's where its are on
export function overrideSliceSettings(base: SliceSettings, get: <T>(key: string) => T | undefined): SliceSettings {
	const	out: SliceSettings = {...base};
	const	num = (key: string) => get<number>(key);
	const	set = <K extends KeysOfNumbers<SliceSettings>>(field: K, key: string, scale = 1) => {
		const	v = num(key);
		if (v !== undefined)
			out[field] = v * scale;
	};
	set('height', 'layerHeight');
	set('first', 'firstLayerHeight');
	set('width', 'lineWidth');
	set('walls', 'walls');
	set('density', 'infillDensity', 0.01);
	set('top', 'topLayers');
	set('bottom', 'bottomLayers');
	set('angle', 'infillAngle');
	set('overlap', 'infillOverlap', 0.01);
	set('resolution', 'resolution');
	set('clearance', 'headClearance');
	// the outer wall widened where it hangs out, each stretch as it needs: up to this (mm), or one and a half times the nozzle (a bead
	// much wider than that is not laid well; the slicer holds it to twice); false, none
	const	widest = get<number | boolean>('overhangWidth');
	if (widest === false)
		delete out.overhangWidth;
	else
		out.overhangWidth = typeof widest === 'number' ? widest : 1.5 * (base.nozzle ?? base.width);

	const	pattern = get<InfillPattern>('infillPattern');
	if (pattern)
		out.pattern = pattern;
	const	curved = get<boolean>('curvedTops');
	if (curved !== undefined)
		out.curvedTops = curved;
	// Cura's, or the slicer's own: a quarter, a half and three quarters of a bead hanging out; skin under half held up
	out.overhangs = get<boolean>('overhangs') === false ? undefined : base.overhangs ?? [0.25, 0.5, 0.75];
	out.bridges = get<boolean>('bridges') === false ? undefined : base.bridges ?? 0.5;
	// where loops begin: Cura's point for 'back'
	const	seam = get<'nearest' | 'random' | 'back' | 'corner'>('seam');
	if (seam)
		out.seam = {...base.seam, type: seam === 'back' ? 'at' : seam};
	const	gapFill = get<boolean>('gapFill');
	if (gapFill !== undefined)
		out.gapFill = gapFill;
	const	pairWalls = get<boolean>('pairWalls');
	if (pairWalls !== undefined)
		out.pairWalls = pairWalls;
	const	scarf = get<number | null>('scarf');
	if (scarf)
		out.scarf = {length: scarf};
	// adaptive layers: Cura's, or the slicer's own (up to the layer height, down to 0.05 mm where a part leans out so far that only layers as thin as that hold on), each part as set
	if (get<boolean>('adaptiveLayers') === false) {
		out.adaptive = undefined;
	} else {
		const	a = base.adaptive ?? {least: Math.min(0.05, 0.4 * out.height)};
		out.adaptive = {
			least:	get<number>('thinnestLayer') ?? a.least,
			most:	get<number>('thickestLayer') ?? a.most,
			hang:	get<number>('layerHang') ?? a.hang,
			cusp:	get<number>('layerCusp') ?? a.cusp,
		};
	}

	const	adhesion = get<Adhesion['type']>('adhesion');
	if (adhesion && adhesion !== base.adhesion.type)
		out.adhesion = adhesions[adhesion] ?? adhesions.none;
	const	a = out.adhesion;
	if (a.type === 'skirt')
		out.adhesion = {...a, lines: get<number>('skirtLines') ?? a.lines, gap: get<number>('skirtGap') ?? a.gap};
	else if (a.type === 'brim') {
		const	width = get<number>('brimWidth');
		if (width != null)
			out.adhesion = {...a, lines: Math.max(1, Math.round(width / out.width))};
	} else if (a.type === 'raft')
		out.adhesion = {...a, margin: get<number>('raftMargin') ?? a.margin, airgap: get<number>('raftAirGap') ?? a.airgap};

	const	support = get<boolean>('support');
	if (support === false) {
		out.support = undefined;
	} else {
		const	s = support ? base.support ?? {angle: 50, density: 0.15, xy: 0.7, top: 0.2, bottom: 0.2, roof: 0, roofDensity: 0.8, everywhere: true, walls: 0} : base.support;
		if (s) {
			out.support = {
				...s,
				angle:		get<number>('supportAngle') ?? s.angle,
				density:	(get<number>('supportDensity') ?? s.density * 100) / 100,
				xy:			get<number>('supportXYDistance') ?? s.xy,
				top:		get<number>('supportTopDistance') ?? s.top,
				bottom:		get<number>('supportBottomDistance') ?? s.bottom,
				everywhere:	get<string>('supportPlacement') ? get<string>('supportPlacement') === 'everywhere' : s.everywhere,
			};
		}
	}
	return out;
}

// What slicing starts from with no Cura to read
export const defaultSliceSettings = (): SliceSettings => ({...sliceDefaults});
export const defaultPrinterSettings = (): Printer => structuredClone(marlinDefaults);

// A printer file's values (the shape of binary_meshes' Printer, any part of it) laid over those the Cura profile gave: objects merge,
// anything else replaces
export function overridePrinterSettings(base: Printer, file: unknown): Printer {
	const	isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
	const	merge = (a: unknown, b: unknown): unknown => isObject(a) && isObject(b)
		? Object.fromEntries([...new Set([...Object.keys(a), ...Object.keys(b)])].map(k => [k, k in b ? merge(a[k], b[k]) : a[k]]))
		: b === undefined ? a : b;
	if (!isObject(file))
		throw new Error('the printer file should hold a JSON object');
	return merge(base, file) as Printer;
}

export function extractPrinterSettings(profile: CuraProfile): Printer {
	const	settings	= new CuraSettings(profile);
	const	{stack, number} = numbers(settings);
	const	fan			= truthy(settings.value(stack, 'cool_fan_enabled')) ? 1 : 0;
	const	raft		= pyStr(settings.value(stack, 'adhesion_type')) === 'raft';
	const	lines		= (key: string) => settings.format(pyStr(settings.value(settings.global, key))).split('\n').map(l => l.trim()).filter(l => l);
	const	overhang	= overhangOf(settings, stack, number);

	return {
		// Cura has no fan for overhanging walls: full, as PrusaSlicer's is by default; without Cura's, the slicer's own
		...overhang ? {overhang: {speed: overhang.factors.map(f => f / 100), fan: 1}} : {},
		...truthy(settings.value(stack, 'bridge_settings_enabled')) ? {bridge: {speed: number('bridge_skin_speed'), flow: number('bridge_skin_material_flow') / 100, fan: number('bridge_fan_speed') / 100}} : {},
		bed:		float2(number('machine_width'), number('machine_depth')),
		filament:	number('material_diameter'),
		nozzle:		number('material_print_temperature'),
		bedTemp:	number('material_bed_temperature'),
		first:		{nozzle: number('material_print_temperature_layer_0'), bed: number('material_bed_temperature_layer_0')},
		speed: {
			first:		number('speed_layer_0'),
			outer:		number('speed_wall_0'),
			inner:		number('speed_wall_x'),
			solid:		number('speed_topbottom'),
			sparse:		number('speed_infill'),
			support:	number('speed_support_infill'),
			interface:	number('speed_support_roof'),
			adhesion:	number(raft ? 'raft_speed' : 'skirt_brim_speed'),
			travel:		number('speed_travel'),
		},
		retract: {
			length:		number('retraction_amount'),
			speed:		number('retraction_speed'),
			min:		number('retraction_min_travel'),
		},
		// Cura's fan settings are percentages, its full-fan layer counted from 1
		cooling: {
			first:		fan * number('cool_fan_speed_0') / 100,
			full:		Math.max(0, number('cool_fan_full_layer') - 1),
			min:		fan * number('cool_fan_speed_min') / 100,
			max:		fan * number('cool_fan_speed_max') / 100,
			fanTime:	number('cool_min_layer_time_fan_speed_max'),
			minTime:	number('cool_min_layer_time'),
			minSpeed:	number('cool_min_speed'),
		},
		acceleration: truthy(settings.value(stack, 'acceleration_enabled')) ? {
			first:			number('acceleration_layer_0'),
			firstTravel:	number('acceleration_travel_layer_0'),
			outer:			number('acceleration_wall_0'),
			inner:			number('acceleration_wall_x'),
			solid:			number('acceleration_topbottom'),
			sparse:			number('acceleration_infill'),
			support:		number('acceleration_support_infill'),
			interface:		number('acceleration_support_roof'),
			adhesion:		number('acceleration_skirt_brim'),
			travel:			number('acceleration_travel'),
		} : undefined,
		start:		lines('machine_start_gcode'),
		end:		lines('machine_end_gcode'),
		// what Cura takes the firmware's Z limits to be (set back after a print with curved tops raises the jerk and acceleration)
		zAxis: {
			speed:	number('machine_max_feedrate_z'),
			jerk:	number('machine_max_jerk_z'),
			accel:	number('machine_max_acceleration_z'),
		},
	};
}
