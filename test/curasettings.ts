import * as fs from 'fs';
import * as path from 'path';
import { compile, pyEval, PyError, Formula, CuraSettings, resolveActiveCuraSettings, extractSliceSettings, extractPrinterSettings, overrideSliceSettings } from '../src/slicing';

// Cura's settings are Python expressions: the evaluator against Python's own answers (from python3), then every expression Cura's
// resources hold, then the active machine's settings against a G-code file Cura sliced with them
let bad = 0;
const check = (ok: boolean, what: string) => { if (!ok) { console.log('FAIL:', what); bad++; } };
const run = (text: string) => pyEval(text);

const python: [string, unknown][] = [
	["1 + 2 * 3",											7],
	["-2 ** 2",												-4],
	["2 ** -1",												0.5],
	["2 ** 3 ** 2",											512],
	["7 // 2",												3],
	["-7 // 2",												-4],
	["7 % -3",												-2],
	["-7 % 3",												2],
	["0.15 % 0.1",											0.04999999999999999],
	["0.3 // 0.1",											2.0],
	["1 if True else 2 if False else 3",					1],
	["0 or [] or 'x'",										"x"],
	["1 and 0 and 2",										0],
	["not []",												true],
	["1 < 2 < 3",											true],
	["3 > 2 > 2",											false],
	["(1 < 2) < 1",											false],
	["'a' in 'cat'",										true],
	["3 not in [1, 2]",										true],
	["'grid' in ('lines', 'grid')",							true],
	["round(2.5)",											2],
	["round(3.5)",											4],
	["round(-2.5)",											-2],
	["round(1.2345, 2)",									1.23],
	["int(-3.7)",											-3],
	["int('42')",											42],
	["float('inf') > 1e308",								true],
	["max([3, 1, 4])",										4],
	["max(3, 1, 4)",										4],
	["min([], default=7)",									7],
	["min(['none', 'skirt', 'raft'], key=('raft', 'brim', 'skirt', 'none').index)",	"raft"],
	["sum([1, 2, 3])",										6],
	["sum([0.1, 0.2])",										0.30000000000000004],
	["len('abc') + len([1, 2])",							5],
	["any([0, '', None])",									false],
	["all(x > 0 for x in [1, 2, 3])",						true],
	["[x * 2 for x in [1, 2, 3] if x != 2]",				[2, 6]],
	["list(map(abs, [-1, 2, -3]))",							[1, 2, 3]],
	["math.ceil(2.1) + math.floor(-2.1)",					0],
	["math.sqrt(16) + math.log(8, 2)",						7.0],
	["math.degrees(math.atan(1))",							45.0],
	["[1, 2] + [3]",										[1, 2, 3]],
	["'ab' + 'cd'",											"abcd"],
	["True + True",											2],
	["[1, 2][-1]",											2],
	["'abc'[1]",											"b"],
	["[1, 2] == [1, 2]",									true],
	["1 == 1.0",											true],
	["True == 1",											true],
	["None == 0",											false],
	[".5 + 5. + 1e2",										105.5],
	["'a\\'b' + \"c\\\"d\" + 'e\\nf'",						"a'bc\"de\nf"],
	["'Hello'.lower().upper()",								"HELLO"],
	["'a,b'.split(',')",									["a", "b"]],
	["0.1 + 0.2",											0.30000000000000004],
	["1 / 3",												0.3333333333333333],
];
for (const [text, want] of python) {
	const got = run(text);
	check(JSON.stringify(got) === JSON.stringify(want), `${text} = ${JSON.stringify(got)}, Python says ${JSON.stringify(want)}`);
}

// what Python raises, raised; what it can't parse, not parsed
for (const text of ['1 / 0', '5 % 0', 'nothing', '[1][3]', "'a' + 1", 'max([])', "int('x')", 'math.sqrt(-1)', 'len(3)', 'abs(key=1)', 'math.nope'])
	check((() => { try { run(text); return false; } catch (e) { return e instanceof PyError; } })(), `${text} raises`);
for (const text of ['1 +', 'f(a=1, 2)', '(1, 2', 'x for x in y'])
	check((() => { try { run(text); return false; } catch (e) { return !(e instanceof PyError); } })(), `${text} does not parse`);

const userDir		= path.join(process.env.HOME!, 'Library/Application Support/cura/5.13');
const resources		= '/Applications/UltiMaker Cura.app/Contents/Resources/share/cura/resources';

if (fs.existsSync(resources)) {
	// every formula in the definitions and profiles Cura ships
	const formulas = new Set<string>();
	const props = ['value', 'enabled', 'minimum_value', 'maximum_value', 'minimum_value_warning', 'maximum_value_warning', 'resolve', 'limit_to_extruder'];
	const walk = (o: unknown): void => {
		if (o && typeof o === 'object')
			for (const [k, v] of Object.entries(o)) {
				if (props.includes(k) && typeof v === 'string')
					formulas.add(v);
				walk(v);
			}
	};
	for (const f of fs.readdirSync(resources, {recursive: true, encoding: 'utf-8'})) {
		if (f.endsWith('.def.json'))
			walk(JSON.parse(fs.readFileSync(path.join(resources, f), 'utf-8')));
		else if (f.endsWith('.inst.cfg'))
			for (const m of fs.readFileSync(path.join(resources, f), 'utf-8').matchAll(/^\s*\w+\s*=\s*=(.*)$/gm))
				formulas.add(m[1].trim());
	}
	const failed = [...formulas].filter(f => { try { compile(f); return false; } catch { return true; } });
	check(formulas.size > 1000 && failed.length === 0, `${failed.length} of ${formulas.size} of Cura's formulas don't parse: ${failed.slice(0, 3).join(' | ')}`);
}

// ~/CE3S1PRO_d6.gcode was sliced by Cura 5.13 (2026-12-08) with the settings in the user's Cura folder then; they may have changed since
const sliced = path.join(process.env.HOME!, 'CE3S1PRO_d6.gcode');
if (fs.existsSync(path.join(userDir, 'cura.cfg')) && fs.existsSync(sliced)) {
	const	profile	= resolveActiveCuraSettings(userDir, resources);
	const	printer	= {...extractPrinterSettings(profile)}, start = printer.start ?? [], end = printer.end ?? [];
	const	slicing	= extractSliceSettings(profile);
	const	gcode	= fs.readFileSync(sliced, 'utf-8').split('\n').map(l => l.trim()).filter(l => l);
	const	block	= (first: string, n: number) => gcode.slice(gcode.indexOf(first), gcode.indexOf(first) + n).join('\n');

	check(start.join('\n') === block(start[0], start.length), `start G-code as Cura filled it in:\n${start.join('\n')}`);
	check(end.join('\n') === block(end[0], end.length), `end G-code as Cura filled it in:\n${end.join('\n')}`);
	check(!slicing.head || slicing.head.length >= 3, `head polygon ${JSON.stringify(slicing.head)}`);
	// with the head's polygon, a piece may get as much higher than another as the gantry is above the nozzle (Cura's gantry_height)
	const	gantry	= Number(new CuraSettings(profile).value(profile.global, 'gantry_height'));
	check(slicing.head ? slicing.clearance === gantry && gantry > 0 : slicing.clearance === undefined, `clearance ${slicing.clearance}: the gantry's height ${gantry} with a head polygon`);
	check(gcode.includes(`;Layer height: ${slicing.height}`), `layer height ${slicing.height}`);
	check(gcode.includes(`G1 F${printer.retract.speed * 60} E-${printer.retract.length}`), `retraction ${printer.retract.length} mm at ${printer.retract.speed} mm/s`);
	check(gcode.some(l => l.startsWith(`G0 F${printer.speed.travel * 60} `)), `travel at ${printer.speed.travel} mm/s`);
	check(gcode.some(l => l.startsWith(`G1 F${printer.speed.first * 60} `)), `first layer at ${printer.speed.first} mm/s`);
	check(slicing.density === 0.1, `the extruder's own infill density (10%): ${slicing.density}`);
	// the Z axis's limits as Cura's machine has them (a Creality's: 10 mm/s, jerk 0.4, 100 mm/s²), which curved tops keep within and set back
	const	z = new CuraSettings(profile), zv = (key: string) => Number(z.value(profile.global, key));
	check(JSON.stringify(printer.zAxis) === JSON.stringify({speed: zv('machine_max_feedrate_z'), jerk: zv('machine_max_jerk_z'), accel: zv('machine_max_acceleration_z')}) && printer.zAxis!.speed > 0,
		`Z limits ${JSON.stringify(printer.zAxis)}`);
	// curved tops are ours, not Cura's: off unless set
	const	set = (v?: boolean) => overrideSliceSettings(slicing, <T>(key: string) => (key === 'curvedTops' ? v : undefined) as T | undefined).curvedTops;
	check(!slicing.curvedTops && set() === slicing.curvedTops && set(true) === true && set(false) === false, `curved tops set: ${set(true)}, unset: ${set()}`);

	// overhanging walls and bridges: off as Cura has them by default (an angle of 90°, bridge settings off), but the slicer's own on for
	// all that unless set off; with Cura's on, its angles (45° to 90° in two steps for two speed factors) as shares of a bead hanging out (h tan θ
	// / w), its factors as shares of the speed, its bridge threshold, speed, flow and fan
	const	flag = (key: string, v?: boolean) => overrideSliceSettings(slicing, <T>(k: string) => (k === key ? v : undefined) as T | undefined);
	check(!slicing.overhangs && slicing.bridges === undefined && !printer.overhang && !printer.bridge && !flag('overhangs', false).overhangs
		&& JSON.stringify(flag('overhangs').overhangs) === '[0.25,0.5,0.75]' && flag('bridges').bridges === 0.5 && flag('bridges', false).bridges === undefined,
		`overhangs ${JSON.stringify(slicing.overhangs)} (unset ${JSON.stringify(flag('overhangs').overhangs)}), bridges ${slicing.bridges} (unset ${flag('bridges').bridges})`);
	const	user	= {wall_overhang_angle: 45, wall_overhang_speed_factors: '[75, 50]', bridge_settings_enabled: true, bridge_skin_support_threshold: 40, bridge_skin_speed: 12, bridge_skin_material_flow: 70, bridge_fan_speed: 80,
		adaptive_layer_height_enabled: true, adaptive_layer_height_variation: 0.05, adaptive_layer_height_threshold: 0.1};
	const	withUser = (stack: typeof profile.global) => ({...stack, containers: [{...stack.containers[0], ...user}, ...stack.containers.slice(1)]});
	const	mine	= {...profile, global: withUser(profile.global), extruders: profile.extruders.map(withUser)};
	const	onSlice = extractSliceSettings(mine), onPrinter = extractPrinterSettings(mine), hw = onSlice.height / onSlice.width;
	check(onSlice.overhangs?.length === 2 && Math.abs(onSlice.overhangs[0] - hw) < 1e-9 && Math.abs(onSlice.overhangs[1] - hw * Math.tan(67.5 * Math.PI / 180)) < 1e-9
		&& JSON.stringify(onPrinter.overhang) === '{"speed":[0.75,0.5],"fan":1}' && onSlice.bridges === 0.4 && JSON.stringify(onPrinter.bridge) === '{"speed":12,"flow":0.7,"fan":0.8}',
		`Cura's overhangs ${JSON.stringify(onSlice.overhangs)} at ${JSON.stringify(onPrinter.overhang)}, bridges ${onSlice.bridges} at ${JSON.stringify(onPrinter.bridge)}`);
	// adaptive layers: off as Cura has them, but on unless set off, down to 0.05, each part as set; Cura's as its variation
	// either way of the layer height and its topography over the line width
	const	set3 = (values: Record<string, unknown>) => overrideSliceSettings(slicing, <T>(k: string) => values[k] as T | undefined).adaptive;
	check(!slicing.adaptive && !set3({adaptiveLayers: false}) && Math.abs(set3({})!.least - 0.05) < 1e-9 && set3({adaptiveLayers: true, thickestLayer: 0.3, layerHang: 0.4})!.most === 0.3
		&& set3({adaptiveLayers: true, layerHang: 0.4})!.hang === 0.4, `adaptive layers ${JSON.stringify(slicing.adaptive)}, set ${JSON.stringify(set3({adaptiveLayers: true}))}`);
	// the widest an outer wall may be where it hangs out: unless set (or true), one and a half times Cura's nozzle; a number, that
	const	widest = (v: unknown) => overrideSliceSettings(slicing, <T>(k: string) => (k === 'overhangWidth' ? v : undefined) as T | undefined).overhangWidth;
	check(slicing.nozzle === 0.4 && !slicing.overhangWidth && widest(0.7) === 0.7 && Math.abs(widest(true)! - 0.6) < 1e-12 && widest(undefined) === widest(true) && widest(false) === undefined,
		`overhang width: nozzle ${slicing.nozzle}, set 0.7 ${widest(0.7)}, true ${widest(true)}, false ${widest(false)}`);
	const	a = onSlice.adaptive;
	check(!!a && Math.abs(a.least - (onSlice.height - 0.05)) < 1e-9 && Math.abs(a.most! - (onSlice.height + 0.05)) < 1e-9 && Math.abs(a.hang! - 0.1 / onSlice.width) < 1e-9
		&& !overrideSliceSettings(onSlice, <T>(k: string) => (k === 'adaptiveLayers' ? false : undefined) as T | undefined).adaptive, `Cura's adaptive layers ${JSON.stringify(a)}`);

	// gap fill on (Cura's walls always fit, whatever Print Thin Walls says: the Creality's has it off), off when set so; the seam as Cura's Z Seam Alignment, its position on the bed
	// (Z Seam X and Y, the Creality's User Specified at the back: half the bed's width, all its depth) and corner preference (theirs
	// Smart Hiding), the kind set (back is at Cura's position)
	const	seam = slicing.seam!, wide = zv('machine_width'), deep = zv('machine_depth'), seamOf = (v: string) => overrideSliceSettings(slicing, <T>(k: string) => (k === 'seam' ? v : undefined) as T | undefined).seam;
	check(slicing.gapFill === undefined && overrideSliceSettings(slicing, <T>(k: string) => (k === 'gapFill' ? false : undefined) as T | undefined).gapFill === false
, `gap fill ${slicing.gapFill}`);
	check(seam.type === 'at' && seam.at!.x === wide / 2 && seam.at!.y === deep && !seam.relative && seam.corner === 'weighted'
		&& seamOf('random')!.type === 'random' && seamOf('back')!.type === 'at' && seamOf('back')!.at!.y === deep && seamOf('corner')!.corner === 'weighted',
		`seam ${JSON.stringify(seam)}, set random ${JSON.stringify(seamOf('random'))}`);
	// a brim's width, in whole loops, over Cura's or where Cura has none; without it Cura's own
	const	brim = (base: typeof slicing, width?: number) => { const a = overrideSliceSettings(base, <T>(k: string) => ({adhesion: 'brim', brimWidth: width} as Record<string, unknown>)[k] as T | undefined).adhesion; return a.type === 'brim' ? a.lines : undefined; };
	const	skirted: typeof slicing = {...slicing, width: 0.4, adhesion: {type: 'skirt', lines: 1, gap: 3, minLength: 250}}, brimmed: typeof slicing = {...skirted, adhesion: {type: 'brim', lines: 20}};
	check(brim(skirted, 6) === 15 && brim(brimmed, 6) === 15 && brim(brimmed) === 20 && brim(brimmed, 0.1) === 1 && brim(skirted) === 8,
		`brim loops ${[brim(skirted, 6), brim(brimmed, 6), brim(brimmed), brim(brimmed, 0.1), brim(skirted)].join()}`);
	// a skirt's and a raft's sizes, over Cura's or where Cura has another kind, the rest of each left as it is
	const	sized = (base: typeof slicing, set: Record<string, unknown>) => overrideSliceSettings(base, <T>(k: string) => set[k] as T | undefined).adhesion;
	const	raft = sized(brimmed, {adhesion: 'raft', raftMargin: 5, raftAirGap: 0.2}), plain = sized(brimmed, {adhesion: 'raft'}), skirt = sized(skirted, {skirtGap: 6, skirtLines: 2, raftMargin: 5});
	check(raft.type === 'raft' && raft.margin === 5 && raft.airgap === 0.2 && raft.layers.length === 3 && plain.type === 'raft' && plain.margin === 15 && plain.airgap === 0.3, `a raft ${JSON.stringify(raft)}`);
	check(JSON.stringify(skirt) === JSON.stringify({type: 'skirt', lines: 2, gap: 6, minLength: 250}), `a skirt ${JSON.stringify(skirt)}`);
	// paired walls and scarf joints are ours alone: off unless set
	const	ours = overrideSliceSettings(slicing, <T>(k: string) => ({pairWalls: true, scarf: 4} as Record<string, unknown>)[k] as T | undefined);
	check(!slicing.pairWalls && !slicing.scarf && ours.pairWalls === true && ours.scarf?.length === 4
		&& !overrideSliceSettings(slicing, <T>(k: string) => (k === 'scarf' ? 0 : undefined) as T | undefined).scarf, `paired walls ${ours.pairWalls}, scarf ${JSON.stringify(ours.scarf)}`);

	// an extruder's formulas see its own values: infill line distance from its 10% infill, not the global stack's 20%
	const settings = new CuraSettings(profile);
	check(settings.value(profile.extruders[0], 'infill_line_distance') === 12 && settings.value(profile.global, 'infill_line_distance') === 6, 'infill line distance per stack');
	// a formula that raises is 0, as SettingFunction makes it
	check(settings.evaluate(new Formula('layer_height / 0'), profile.global) === 0, 'a raising formula is 0');
}

// qualities: those Cura offers the active machine with its extruders' materials and nozzles, and one put in place of Cura's
if (fs.existsSync(path.join(userDir, 'cura.cfg'))) {
	const	own		= resolveActiveCuraSettings(userDir, resources);
	const	types	= own.qualities.map(q => q.type);
	check(own.quality !== undefined && own.quality === own.curaQuality && types.includes(own.quality) && types.length > 1, `Cura's quality ${own.quality} among ${types.join(', ')}`);
	for (const q of own.qualities.filter(q => q.height !== undefined)) {
		const	profile = resolveActiveCuraSettings(userDir, resources, q.type), slicing = extractSliceSettings(profile);
		check(profile.quality === q.type && profile.curaQuality === own.quality && slicing.height === q.height, `${q.name}: layers ${slicing.height}, first ${slicing.first} (${q.height} asked)`);
	}
	const	unknown	= resolveActiveCuraSettings(userDir, resources, 'no such quality');
	check(unknown.quality === own.quality && extractSliceSettings(unknown).height === extractSliceSettings(own).height, `a quality Cura doesn't offer is Cura's: ${unknown.quality}`);
}

console.log(bad ? `${bad} failed` : 'all passed');
process.exit(bad ? 1 : 0);
