// View Solids for real: test/solids/sample.scad made solids by out/src/scad/solids.js, as the mesh viewer makes them, and drawn from
// their surfaces by the compiled page in headless Chrome. Against outside truths: the same solids tessellated finely by binary_meshes
// (solid.tessellate) and drawn as meshes with the same camera cover the same pixels; the points the picker finds lie on the surfaces
// themselves (a ball's on its sphere), not on a grid's chords; and each solid has the package's own winding number of 1 at points
// the file says are inside it and 0 at points outside.
// Run: npx tsc -b, then npx ts-node -T test/solidview.ts   (MESHVIEW_SHOTS=dir keeps the pictures)
const path = require('path');
const fs = require('fs');
const Module = require('module');
const loadModule = Module._load;
const anything: any = new Proxy(function () {}, {get: (_, k) => k === '__esModule' ? true : anything, apply: () => anything, construct: () => anything});
Module._load = function (request: string, ...rest: any[]) { return request === 'vscode' ? anything : loadModule.call(this, request, ...rest); };
const { renderData } = require('../out/src/meshmodel.js');
const meshes = require('@isopodlabs/binary_meshes');
const { openPage, asset, pause } = require('./pagehost.js');

const W = 400, H = 300;
let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

const SCAD = path.join(__dirname, 'solids/sample.scad');

// the file made solids as MeshViewer makes them, reporting progress, read through the extension's file reader
const { scadFileSolids } = require('../out/src/scad/solids.js');
const { FileReader } = require('../out/src/filereader.js');
const { progress: makeProgress } = require('@isopodlabs/utilities/progress');

// the same solids made meshes, as the viewer draws a file's
function tessellated(names: string[], solids: Record<string, any>) {
	const objects = names.map(name => ({name, mesh: meshes.solid.tessellate(solids[name], {tolerance: 2e-3}), children: [], metadata: {}, properties: {}}));
	return {objects, build: objects.map(object => ({object})), materials: [], textures: [], metadata: {}, extras: {}};
}

(async () => {
	let ready!: () => void;
	const readyP = new Promise<void>(r => ready = r);
	const placed: any[] = [], posted: string[] = [];		// the edits the page sent, and every command
	const view = await openPage({script: 'meshEditor.js', width: W, height: H, problems: (m: string) => check(false, `page: ${m}`), host: (m: any, reply: (r: any) => void) => {
		if (m.command === 'getShaders')
			return reply({vert: asset('mesh.vert'), frag: asset('mesh.frag'), beadVert: asset('bead.vert'), beadFrag: asset('bead.frag'),
				solidVert: asset('solid.vert'), solidFrag: asset('solid.frag'), floorVert: asset('sdf.vert'), floorFrag: asset('meshfloor.frag')});
		if (m.command === 'getGlyphs')
			return reply(undefined);
		posted.push(m.command);
		if (m.command === 'place')
			placed.push(m);
		if (m.command === 'ready')
			ready();
	}});
	const empty = {meshes: [], instances: [], textures: [], info: '', warnings: [], unit: '', up: 'z'};
	try {
		await readyP;
		const t0 = Date.now(), reports: (number | undefined)[] = [];
		const scad = await scadFileSolids(fs.readFileSync(SCAD, 'utf8'), SCAD, new FileReader(), makeProgress({report: (f: number | undefined) => reports.push(f), slice: 0}));
		const names = scad.solids?.map(s => s.name) ?? [];
		check(!scad.error && names.join() === 'bitten,union,cylinder,difference,polygon,polyhedron,intersection,minkowski,offset,minkowski 2,hull,hull 2,hull 3,ball,minkowski 3' && !scad.warnings?.length,
			`sample.scad's objects, in ${Date.now() - t0} ms: ${scad.error ?? names.join(', ')}${scad.warnings?.length ? ` (${scad.warnings.join('; ')})` : ''}`);
		// (what the headset's physics takes each for: every point of its mesh within its hull, and the hull no bigger than they are)
		const loose = scad.solids.map((s: any, i: number) => {
			const points: {x: number, y: number, z: number}[] = meshes.solid.tessellate(scad.parts[i], {tolerance: 2e-3}).points, b = s.hull.balls, h = s.hull.planes;
			const most = (x: number, y: number, z: number) => points.reduce((m, p) => Math.max(m, x * p.x + y * p.y + z * p.z), -Infinity);
			let off = b.length ? 0 : Infinity;
			for (let k = 0; k < h.length; k += 4)
				off = Math.max(off, Math.abs(most(h[k], h[k + 1], h[k + 2]) - h[k + 3]));
			return {name: s.name, off};
		}).filter((s: any) => !(s.off < 0.25));
		check(!loose.length, `each solid's hull fits it: ${loose.map((s: any) => `${s.name} is ${s.off} mm off`).join(', ') || 'all of them'}`);
		check(!!scad.files?.includes(SCAD), `the files it read, to watch: ${scad.files?.map((f: string) => path.basename(f)).join(', ')}`);
		check(reports.length > 20 && reports.every((f, i) => f !== undefined && f >= 0 && f <= 1), `it reports how far it has got: ${reports.length} reports, up to ${Math.max(...reports.map(f => f ?? 0)).toFixed(2)}`);
		const stop = new AbortController();
		const cancelled = await scadFileSolids(fs.readFileSync(SCAD, 'utf8'), SCAD, new FileReader(), makeProgress({signal: stop.signal, slice: 0, report: () => stop.abort()})).then(() => 'finished', (e: any) => e?.name);
		check(cancelled === 'AbortError', `and stops when cancelled: ${cancelled}`);
		// text() is made letters: a word's outlines extruded, its counters holes, and no warning that it is left out
		const word = await scadFileSolids('linear_extrude(2) text("Ob", size = 10);', SCAD, new FileReader());
		const letters = word.parts?.[0] ?? [];
		check(word.parts?.length === 1 && letters.length > 20 && !word.warnings?.some((w: string) => /^text\(\).*left out/.test(w)), `text() is made letters: ${letters.length} faces${word.warnings?.length ? ` (${word.warnings.join('; ')})` : ''}`);
		const solids = scad.solids;

		// the same file's solids, made here
		const { evaluateCsgTree } = require('../out/src/scad/evaluate.js');
		const { scadSolids } = require('../out/src/scad/solids.js');
		const { float3 } = require('@isopodlabs/maths/vector');
		const noFiles = {resolve: () => undefined, read: () => undefined, with: async (r: any) => r()};
		const solidsOf = async (code: string) => {
			const warnings: string[] = [];
			const {objects} = await scadSolids(evaluateCsgTree(code, SCAD, noFiles).nodes, (w: string) => warnings.push(w));
			return {solids: Object.fromEntries(objects.map((o: any) => [o.name, o.solid])), warnings};
		};
		const own = (await solidsOf(fs.readFileSync(SCAD, 'utf8'))).solids;

		await view.page.keyboard.press('g');		// no floor or labels, so that what is not a solid is background
		await view.page.keyboard.press('l');
		const background = ([r, g, b]: number[]) => r < 30 && g < 32 && b < 36;
		const differ = (a: any, b: any) => {
			let n = 0;
			for (let y = 0; y < H; y++)
				for (let x = 0; x < W; x++)
					n += background(a.at(x, y)) !== background(b.at(x, y)) ? 1 : 0;
			return n;
		};

		// each solid alone, then all of them: the solids cover what their fine meshes do, but for a pixel's width along the outline
		const compare = async (all: any[], names: string[], truth: Record<string, any>) => {
			const name = names.length > 1 ? 'all' : names[0];
			await view.send({command: 'model', ...empty, solids: all.filter(s => names.includes(s.name))});
			await view.send({command: 'fitToWindow'});
			await pause(300);
			const drawn = await view.shot(`solid-${name}`);
			const outline = drawn.count((c: number[]) => !background(c));
			await view.send({command: 'model', ...await renderData(tessellated(names, truth), '.3mf')});
			await pause(300);
			const meshed = await view.shot(`mesh-${name}`);
			const off = differ(drawn, meshed);
			check(outline > 2000 && off < outline * 0.02, `${name}: ${outline} pixels drawn, ${off} differ from the tessellated mesh's`);
			return drawn;
		};
		// drawn as their fine meshes are, and with the colours the file gives them
		for (const name of names) {
			const drawn = await compare(solids, [name], own);
			if (name === 'bitten') {
				const orange = drawn.count(([r, g, b]: number[]) => r > 90 && r > g * 1.25 && g > b * 1.4);
				check(orange > 500, `the bite is the orange of the ball that made it: ${orange} pixels`);
			}
		}
		await compare(solids, ['ball', 'bitten', 'union'], own);

		// edges that are no line or conic in either face's parameters: a slanted cut, and round things bored through each other
		const BORED = `difference() { cylinder(r = 10, h = 40, center = true); translate([0, 0, 30]) rotate([30, 0, 0]) cube(40, center = true); rotate([90, 0, 20]) cylinder(r = 6, h = 40, center = true); }
			translate([30, 0, 0]) intersection() { sphere(r = 10); translate([4, 0, 0]) cylinder(r = 8, h = 40, center = true); }
			translate([60, 0, 0]) difference() { cylinder(r1 = 12, r2 = 4, h = 30, center = true); rotate([90, 0, 0]) cylinder(r = 3, h = 40, center = true); }`;
		const bored = (await scadFileSolids(BORED, SCAD, new FileReader())).solids, boredOwn = (await solidsOf(BORED)).solids;
		for (const s of bored)
			await compare(bored, [s.name], boredOwn);

		// the ball, picked: every point found is on its sphere, to far better than a grid's chord (which is up to 0.4 pixel off)
		await view.send({command: 'model', ...empty, solids: solids.filter(s => s.name === 'ball')});
		await view.send({command: 'fitToWindow'});
		await pause(300);
		const offSphere: number[] = [];
		for (let i = 1; i < 20; i++)
			for (let j = 1; j < 15; j++) {
				const tip = await view.tooltipAt(W * i / 20, H * j / 15, 30);
				const m = /^\((-?[\d.]+), (-?[\d.]+), (-?[\d.]+)\)/.exec(tip);
				if (m)
					offSphere.push(Math.abs(Math.hypot(+m[1] + 20, +m[2] - 18, +m[3] - 5) - 5));
			}
		check(offSphere.length > 20 && Math.max(...offSphere) < 2e-3, `${offSphere.length} points picked on the ball: at most ${Math.max(...offSphere).toExponential(1)} off its sphere (the tooltip's 3 decimals)`);
		const tip = await view.tooltipAt(W / 2, H / 2, 30);
		check(/ball, face 0: sphere/.test(tip), `the tooltip names the solid and its surface: ${JSON.stringify(tip.split('\n')[2])}`);

		// the bitten cube with its trims drawn: dark lines appear along its edges and round the bite
		await view.send({command: 'model', ...empty, solids: solids.filter(s => s.name === 'bitten')});
		await view.send({command: 'fitToWindow'});
		await pause(300);
		const dark = ([r, g, b]: number[]) => r < 60 && g < 60 && b < 60 && !background([r, g, b]);
		const plain = (await view.shot('bitten-solid')).count(dark);
		await view.page.keyboard.press('w');
		await pause(300);
		const edged = (await view.shot('bitten-edges')).count(dark);
		check(edged > plain + 300, `solid with edges draws the trims: ${plain} dark pixels, then ${edged}`);
		await view.page.keyboard.press('w');
		await view.page.keyboard.press('w');

		// a .scad's solids come with their placements (where the file's offset puts them), and are chosen by a click, tinted, and moved
		// by a drag, which is sent as an edit of that solid alone (the extension then stops following the file); there is no menu item
		// to disconnect them first
		{
			const pair = solids.filter(s => s.name === 'cylinder' || s.name === 'ball'), which = pair.findIndex(s => s.name === 'cylinder');
			const identity = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], page = view.page;
			const on = async (x: number, y: number) => /cylinder, face/.test(await view.tooltipAt(x, y, 30));
			const menuHas = async (id: string) => {
				await page.mouse.click(5, H - 5, {button: 'right'});
				await pause(400);
				return page.$(`.cascade-button[data-id=${id}]`);
			};
			await view.send({command: 'model', ...empty, solids: pair.map(s => ({...s, transform: identity})), follows: {file: 'sample.scad', draws: 'solids'}});
			await view.send({command: 'fitToWindow'});
			await pause(300);
			// the cylinder's leftmost spot on a grid, away from the handle a choice puts at its middle
			let spot: {x: number, y: number} | undefined;
			for (let i = 1; i < 40 && !spot; i++)
				for (let j = 1; j < 30 && !spot; j++)
					if (await on(W * i / 40, H * j / 30))
						spot = {x: Math.round(W * i / 40) + 4, y: Math.round(H * j / 30)};
			check(!!spot && await on(spot.x, spot.y), `a spot on the cylinder: ${JSON.stringify(spot)}`);
			check(!await menuHas('disconnect'), 'the menu has no disconnect item');
			await page.keyboard.press('Escape');
			await page.mouse.move(5, H - 5);
			await pause(300);
			const before = await view.shot('solids-movable');
			await page.mouse.click(spot!.x, spot!.y);
			await pause(300);
			check(/1 chosen/.test(await view.info()), `a click chooses the cylinder: ${await view.info()}`);
			await page.mouse.move(5, H - 5);
			await pause(300);
			const chosen = await view.shot('solids-chosen');
			const [r0, , b0] = before.at(spot!.x, spot!.y), [r1, , b1] = chosen.at(spot!.x, spot!.y);
			check(r1 - b1 > r0 - b0 + 20, `the chosen cylinder is tinted: red - blue ${r0 - b0} -> ${r1 - b1}`);
			await page.mouse.move(spot!.x, spot!.y);
			await page.mouse.down();
			for (let i = 1; i <= 6; i++)
				await page.mouse.move(spot!.x + 5 * i, spot!.y);
			await page.mouse.up();
			await pause(300);
			const move = placed.at(-1), t = move?.placements[0]?.transform;
			check(placed.length === 1 && move.label === 'Move' && move.placements.length === 1 && move.placements[0].instance === which, `one move of the cylinder alone: ${JSON.stringify(placed.map(p => [p.label, p.placements.map((q: any) => q.instance)]))}`);
			check(t && Math.hypot(t[9], t[10]) > 0.5 && Math.abs(t[11]) < 1e-9, `across the floor, not up: ${t?.slice(9).map((v: number) => v.toFixed(2))}`);
			await page.keyboard.press('Escape');
			await pause(200);
			check(await on(spot!.x + 30, spot!.y) && !await on(spot!.x - 8, spot!.y), 'the cylinder is drawn where it was dragged');
			await view.send({command: 'placements', transforms: [identity, identity]});
			await pause(300);
			check(await on(spot!.x, spot!.y), 'put back by the placements the extension sends');
		}

		// how a face shines, from color()'s arguments or their $ variables: one ball, drawn with each
		{
			const ballIn = async (label: string, code: string) => {
				const made = await scadFileSolids(code, SCAD, new FileReader());
				await view.send({command: 'model', ...empty, solids: made.solids});
				await view.send({command: 'fitToWindow'});
				await pause(300);
				const shot = await view.shot(`solid-${label}`);
				let lit = 0, bright = 0;
				// (the middle of the view, where the ball is, clear of the axes)
				for (let y = 70; y < 230; y++)
					for (let x = 120; x < 280; x++) {
						const c = shot.at(x, y);
						if (!background(c)) {
							lit += c[0] + c[1] + c[2];
							bright += c[0] + c[1] + c[2] > 600 ? 1 : 0;
						}
					}
				return {lit, bright};
			};
			const shiny		= await ballIn('shiny', 'color("firebrick", specular = 1, roughness = 0.2) sphere(5);');
			const dull		= await ballIn('dull', 'color("firebrick", specular = 0) sphere(5);');
			const metal		= await ballIn('metal', 'color("firebrick", metallic = 1, roughness = 0.5) sphere(5);');
			const scoped	= await ballIn('scoped', '$specular = 0; color("firebrick") sphere(5);');
			const over		= await ballIn('over', '$specular = 0; color("firebrick", specular = 1, roughness = 0.2) sphere(5);');
			check(shiny.bright > 15 && !dull.bright, `a smooth specular ball has a highlight and one with none does not: ${shiny.bright} bright pixels against ${dull.bright}`);
			check(metal.lit < dull.lit * 0.9, `a metal has no diffuse: ${metal.lit} against ${dull.lit}`);
			check(scoped.lit === dull.lit, `$specular is as the argument: ${scoped.lit} and ${dull.lit}`);
			check(over.lit === shiny.lit, `and the argument is over the $ variable: ${over.lit} and ${shiny.lit}`);
		}

		// a transparent colour is glass, seen through bent at both its sides: an orange block under a thin clear box shows through it where it
		// is, as large as it is (two parallel walls shift what is behind them a little and bend it not at all), as it does through the same
		// box with an index of 1, which bends nothing; a grey box hides it; half clear, it shows dimmed; and a thick clear slab, slanted,
		// shifts it sideways where one of index 1 does not
		{
			const through = async (label: string, glass: string, block = 'cube(4, center = true)') => {
				const made = await scadFileSolids(`color("orange") ${block}; ${glass};`, SCAD, new FileReader());
				await view.send({command: 'model', ...empty, solids: made.solids});
				await view.send({command: 'fitToWindow'});
				await pause(300);
				const shot = await view.shot(`solid-${label}`);
				let orange = 0, x = 0, y = 0, rim = 0;
				for (let j = 0; j < H; j++)
					for (let i = 0; i < W; i++) {
						const [r, g, b] = shot.at(i, j);
						if (r > 90 && r > g * 1.3 && g > b * 1.5) {
							orange++;
							x += i;
							y += j;
						} else if (!background([r, g, b]) && r + g + b > 150)
							rim++;
					}
				return {orange, x: x / Math.max(orange, 1), y: y / Math.max(orange, 1), rim};
			};
			const box = (c: string) => `color(${c}) difference() { cube(12, center = true); cube(11, center = true); }`;
			const grey = await through('greybox', box('[0.5, 0.5, 0.5]'));
			const flat = await through('flatbox', box('[0.5, 0.5, 0.5, 0], ior = 1'));
			const clear = await through('glassbox', box('[0.5, 0.5, 0.5, 0]'));
			const half = await through('halfbox', box('[0.5, 0.5, 0.5, 0.5]'));
			check(grey.orange < 20 && clear.orange > 1000, `the block shows through a clear box and not a grey one: ${clear.orange} orange pixels against ${grey.orange}`);
			check(Math.abs(clear.orange - flat.orange) < flat.orange * 0.1 && Math.hypot(clear.x - flat.x, clear.y - flat.y) < 3,
				`through thin walls it is where it is and as large: ${clear.orange} pixels about (${clear.x.toFixed(1)}, ${clear.y.toFixed(1)}), unbent ${flat.orange} about (${flat.x.toFixed(1)}, ${flat.y.toFixed(1)})`);
			check(clear.rim > 300, `the clear box's edges reflect: ${clear.rim} light pixels`);
			check(half.orange < clear.orange * 0.5, `half clear, less of the block's orange shows: ${half.orange} pixels`);
			const slab = (ior: number) => `color([0.5, 0.5, 0.5, 0], ior = ${ior}) translate([0, 0, 6]) rotate([0, 50, 0]) cube([20, 20, 6], center = true)`;
			const bent = await through('slab', slab(1.5), 'cube(3, center = true)'), straight = await through('slab1', slab(1), 'cube(3, center = true)');
			check(bent.orange > 100 && straight.orange > 100 && Math.hypot(bent.x - straight.x, bent.y - straight.y) > 3,
				`a thick slanted slab shifts it sideways: about (${bent.x.toFixed(1)}, ${bent.y.toFixed(1)}) against (${straight.x.toFixed(1)}, ${straight.y.toFixed(1)}) unbent`);
		}

		// how long a frame takes, as the menu's timer says
		await view.send({command: 'model', ...empty, solids});
		await view.send({command: 'fitToWindow'});
		await pause(300);
		await view.page.keyboard.press('p');
		await pause(200);
		console.log(`     ${await view.info()}`);

		// where the file says they are solid or not
		const c30 = Math.cos(Math.PI / 6), s30 = Math.sin(Math.PI / 6);
		const points: [string, number[], boolean, string][] = [
			['bitten',		[0, 0, 1],		true,	'below the bite'],
			['bitten',		[4, 4, 9.5],	true,	'a top corner, beside the bite'],
			['bitten',		[0, 0, 9],		false,	'in the bite'],
			['union',		[23, 0, 1],		true,	'in the disc'],
			['union',		[23, 0, 3],		false,	'over the disc'],
			['union',		[19.5, 0, 11],	true,	'in the post near its top, where its radius is 1.625'],
			['union',		[18, 0, 0.01],	true,	'just above the level bottom, in both'],
			['union',		[18, 0, -0.01],	false,	'just below it'],
			['union',		[19.7, 0, 11],	false,	'beside the post there'],
			['cylinder',	[35.7, 0, 4],	true,	"in the hexagon's corner"],
			['cylinder',	[32 + 3.7 * c30, 3.7 * s30, 4], false, "out past the middle of the hexagon's side"],
			['difference',	[-11, 1, 1],	true,	'in the cube'],
			['difference',	[-15, 5, 9],	false,	'in the first ball taken out'],
			['difference',	[-19.5, 5, 5],	false,	'in the second ball taken out, of the first difference'],
			['difference',	[-12, 8, 2],	true,	'between the two'],
			['polygon',		[4.5, 18, 1.5],	true,	"in the frame's side"],
			['polygon',		[0, 18, 1.5],	false,	"in the frame's hole"],
			['polygon',		[4.5, 18, 3.5],	false,	'over the frame'],
			['polyhedron',	[19, 19, 1],	true,	'in the tetrahedron'],
			['polyhedron',	[21, 21, 3],	false,	'past its slanting face'],
			['intersection',	[0, -20, 4.9],		true,	"under the rounded box's flat top"],
			['intersection',	[4.9, -20, 0],		true,	'inside its flat side'],
			['intersection',	[4.6, -15.4, 4.6],	false,	'where its corner is rounded off'],
			['intersection',	[4.6, -20, 4.6],	false,	'where its edge is rounded off'],
			['intersection',	[4, -16, 4],		true,	'inside the rounded corner'],
			['minkowski',	[0, -40, 5],		true,	"in the die's middle"],
			['minkowski',	[6.9, -40, 5],		true,	'just inside its rounded tip'],
			['minkowski',	[7.1, -40, 5],		false,	'just past it'],
			['minkowski',	[3.68, -36.32, 5],	true,	'just inside a face, 5.2 out'],
			['minkowski',	[3.75, -36.25, 5],	false,	'just past it, 5.3 out'],
			['offset',		[24, -17, 1],		true,	"in the rounded rectangle's middle"],
			['offset',		[20.5, -17, 1],		true,	'inside its side'],
			['offset',		[20.1, -19.9, 1],	false,	'where its corner is rounded off'],
			['offset',		[24, -17, 2.5],		false,	'over it'],
			['minkowski 2',	[42.9, -18, 1],		true,	"inside the grown box's side"],
			['minkowski 2',	[42.9, -15.1, 1],	false,	'where its upright edge is rounded off'],
			['minkowski 2',	[39, -18, 2.1],		false,	'over it, not grown upward'],
			['hull',		[-19, -19, 1],		true,	'in the first cube'],
			['hull',		[-16, -19, 3],		true,	'between the cubes'],
			['hull',		[-16, -19, 0.5],	false,	'under the slope between them'],
			['hull 2',		[-42, 1.5, 1],		true,	'in the box'],
			['hull 2',		[-38, 1.5, 1.5],	true,	'between the box and the ball'],
			['hull 2',		[-34.6, 1.5, 1.5],	true,	'just inside the bow'],
			['hull 2',		[-34.4, 1.5, 1.5],	false,	'just past it'],
			['hull 2',		[-36, 1.5, 2.9],	true,	'just under the top of the ball'],
			['hull 2',		[-36, 1.5, 3.1],	false,	'just over it'],
			['hull 2',		[-37, 1.5, -0.1],	false,	'under the flat bottom'],
			['hull 3',		[-43, -18, 1],		true,	'in the square'],
			['hull 3',		[-41, -15.75, 1],	true,	"above the square's corner, under the tangent"],
			['hull 3',		[-41, -15.45, 1],	false,	'above the tangent'],
			['hull 3',		[-32.1, -18, 1],	true,	"just inside the disc's arc"],
			['hull 3',		[-31.9, -18, 1],	false,	'just past it'],
			['hull 3',		[-38, -18, 2.1],	false,	'over it'],
			['ball',		[-20, 18, 9.9],		true,	'just under its top'],
			['ball',		[-16.4, 21.6, 5],	false,	'just outside it, diagonally'],
			['minkowski 3',	[46.6, 20, 3.6],	true,	"just inside the round end's rim, a torus"],
			['minkowski 3',	[46.8, 20, 3.8],	false,	'just past it'],
			['minkowski 3',	[44, 22.9, 2],		true,	"just inside the round end's side"],
		];
		for (const [name, [x, y, z], inside, where] of points) {
			const w = meshes.solid.solidWinding(float3(x, y, z), own[name]);
			check(Math.abs(w - (inside ? 1 : 0)) < 0.01, `${name}, ${where}: winding number ${w.toFixed(3)}`);
		}

		// what an if() holds is drawn at the top level, as the .csg export has it: each thing an object of its own
		const ifs = await solidsOf('if (true) { cube(1); translate([3, 0, 0]) sphere(1); }');
		check(Object.keys(ifs.solids).join() === 'cube,sphere', `an if()'s things are objects of their own: ${Object.keys(ifs.solids).join(', ')}`);

		// a hull is of every shape under its children, through a module call and a for loop: discs side by side, and balls
		const spread = await solidsOf(`
			module discs() for (x = [0, 10]) translate([x, 0]) circle(r = 2);
			linear_extrude(height = 1) hull() discs();
			translate([0, 20, 0]) hull() for (x = [0, 10]) translate([x, 0, 0]) sphere(r = 2);`);
		const between = (name: string, p: number[]) => meshes.solid.solidWinding(float3(p[0], p[1], p[2]), spread.solids[name] ?? []);
		check(!spread.warnings.length && Math.abs(between('hull', [5, 1.9, 0.5]) - 1) < 0.01 && Math.abs(between('hull', [5, 2.1, 0.5])) < 0.01
			&& Math.abs(between('hull 2', [5, 21.9, 0]) - 1) < 0.01 && Math.abs(between('hull 2', [5, 22.1, 0])) < 0.01,
			`a hull of a module's for loop fills between its shapes: ${Object.keys(spread.solids).join(', ')}${spread.warnings.length ? ` (${spread.warnings.join('; ')})` : ''}`);

		// what is not made a solid is said
		const told = await solidsOf('hull() { cylinder(h = 2, r = 1, $fn = 64); translate([3, 0, 0]) cube(1); } square(2); linear_extrude(height = 2, twist = 30) square(1); minkowski() { cylinder(h = 2, r = 1); sphere(1); } cube(3);');
		check(Object.keys(told.solids).join() === 'cube' && ['hull', '2D shape', 'twist', 'minkowski'].every(w => told.warnings.some(t => t.includes(w))),
			`what is left out is said: ${told.warnings.join('; ')}`);
	} finally {
		await view.close();
	}
	console.log(bad ? `${bad} failed` : 'all passed');
	process.exit(bad ? 1 : 0);
})();
