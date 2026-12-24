// A .scad file's solids where materials touch, and rotate_extrude() as a solid. Of what a union holds, each clear material is kept
// apart from the rest: every point is in one of them only, what is opaque displacing what is clear and the first written the later (by
// winding numbers, against which shapes the point is in); a face two of them share is drawn once. And in the page: a swept outline
// covers the pixels its own fine mesh does, whole and part of a turn, a ring's hole and outside alike; a thing inside clear water in
// clear glass is seen, and its colour with it.
// Run: npx tsc -b, then npx ts-node -T test/solidmedia.ts   (MESHVIEW_SHOTS=dir keeps the pictures)
const path = require('path');
const Module = require('module');
const loadModule = Module._load;
const anything: any = new Proxy(function () {}, {get: (_, k) => k === '__esModule' ? true : anything, apply: () => anything, construct: () => anything});
Module._load = function (request: string, ...rest: any[]) { return request === 'vscode' ? anything : loadModule.call(this, request, ...rest); };
const { renderData } = require('../out/src/meshmodel.js');
const { scadFileSolids } = require('../out/src/scad/solids.js');
const { FileReader } = require('../out/src/filereader.js');
const { solid } = require('@isopodlabs/binary_meshes');
const { float3 } = require('@isopodlabs/maths/vector');
const { openPage, asset, pause } = require('./pagehost.js');

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };
const make = (code: string) => scadFileSolids(code, path.join(__dirname, 'solidmedia.scad'), new FileReader());

const GLASS = 'color([1, 1, 1, 0], $ior = 1.5)', WATER = 'color([0.8, 0.9, 1, 0], $ior = 1.33)', RED = 'color([1, 0, 0])';
const SHELL = 'difference() { sphere(r = 20); sphere(r = 17); }';

async function apart() {
	const p = (r: number) => float3(0.48, 0.6, 0.64).scale(r);
	const winding = (faces: any[], r: number) => solid.windingNumber(p(r), faces);
	// one object of glass, water and a red ball, in any order: how many times each radius is held by the whole of it, which is once inside
	for (const [name, parts] of [
		['the water overlapping the glass', [`${GLASS} ${SHELL}`, `${WATER} sphere(r = 18.5);`, `${RED} sphere(r = 6);`]],
		['the red ball first', [`${RED} sphere(r = 6);`, `${GLASS} ${SHELL}`, `${WATER} sphere(r = 18.5);`]],
		['the water in the glass exactly', [`${GLASS} ${SHELL}`, `${WATER} sphere(r = 17);`, `${RED} sphere(r = 6);`]],
		['the water and the ball in a group', [`${GLASS} ${SHELL}`, `rotate([0, 0, 40]) { ${WATER} sphere(r = 18.5); ${RED} sphere(r = 6); }`]],
	] as const) {
		const made = await make(`union() { ${parts.join(' ')} }`), faces = made.parts[0];
		check(made.parts.length === 1 && !made.warnings.length, `${name}: one object, nothing said (${made.warnings.join('; ')})`);
		const held = [3, 5.9, 6.1, 12, 16.9, 17.1, 18.4, 18.6, 19.9, 20.1].map(r => winding(faces, r)), want = [1, 1, 1, 1, 1, 1, 1, 1, 1, 0];
		check(held.every((w, i) => Math.abs(w - want[i]) < 1e-6), `${name}: every point is in one material: ${held.map(w => w.toFixed(2)).join(' ')}`);
		// drawn: the glass's two spheres and the ball's, in halves, and nothing twice
		const drawn = made.solids[0].faces, red = drawn.filter((f: any) => f.colour?.[1] === 0), clear = drawn.filter((f: any) => f.colour?.[3] === 0);
		check(red.length === 2 && clear.length === 4 && clear.every((f: any) => f.material.ior === 1.5), `${name}: drawn as ${red.length} red faces and ${clear.length} of glass, the water's being the glass's and the ball's`);
	}
	// what is taken from it is taken from each; and with nothing clear, a union is the one solid it was
	const cut = (await make(`difference() { union() { ${GLASS} ${SHELL} ${WATER} sphere(r = 18.5); ${RED} sphere(r = 6); } translate([0, 0, -30]) cube(60); }`)).parts[0];
	check([3, 12, 18].every(r => Math.abs(winding(cut, r)) < 1e-6 && Math.abs(solid.windingNumber(p(-r), cut) - 1) < 1e-6), 'a cut goes through all of them');
	const plain = (await make('union() { color("red") sphere(r = 6); color("blue") sphere(r = 10); }')).parts[0];
	check(plain.length === 2, `opaque things in a union leave none of what is inside: ${plain.length} faces`);
	const sides = await make('rotate_extrude() translate([-5, 0]) circle(r = 1); rotate_extrude() circle(r = 1);');
	check(sides.parts.length === 1 && Math.abs(solid.windingNumber(float3(5, 0, 0), sides.parts[0]) - 1) < 1e-6 && sides.warnings.some((w: string) => /both sides/.test(w)), 'an outline left of its axis is swept as one right of it, and one across it is left out, and said');
}

async function drawn() {
	const W = 400, H = 300;
	let ready!: () => void;
	const readyP = new Promise<void>(r => ready = r);
	const view = await openPage({script: 'meshEditor.js', width: W, height: H, problems: (m: string) => check(false, `page: ${m}`), host: (m: any, reply: (r: any) => void) => {
		if (m.command === 'getShaders')
			return reply({vert: asset('mesh.vert'), frag: asset('mesh.frag'), beadVert: asset('bead.vert'), beadFrag: asset('bead.frag'),
				solidVert: asset('solid.vert'), solidFrag: asset('solid.frag'), floorVert: asset('sdf.vert'), floorFrag: asset('meshfloor.frag')});
		if (m.command === 'getGlyphs')
			return reply(undefined);
		if (m.command === 'ready')
			ready();
	}});
	const empty = {meshes: [], instances: [], textures: [], info: '', warnings: [], unit: '', up: 'z'};
	const background = ([r, g, b]: number[]) => r < 30 && g < 32 && b < 36;
	try {
		await readyP;
		await view.page.keyboard.press('g');
		await view.page.keyboard.press('l');
		for (const [name, code] of [
			['ring', 'rotate_extrude() translate([12, 0]) circle(r = 5);'],
			['part of a ring', 'rotate([70, 0, 30]) rotate_extrude(angle = 250) translate([12, 0]) circle(r = 5);'],
			['stretched ring', 'scale([1, 0.7, 1.5]) rotate_extrude() translate([10, 0]) scale([1, 0.5]) circle(r = 6);'],
			['vase', 'rotate_extrude() difference() { polygon([[0, 0], [8, 0], [12, 10], [6, 20], [8, 26], [0, 26]]); translate([0, 14]) circle(r = 5); translate([-20, 0]) square(20); }'],
		] as const) {
			const made = await make(code);
			await view.send({command: 'model', ...empty, solids: made.solids});
			await view.send({command: 'fitToWindow'});
			await pause(300);
			const a = await view.shot(`media-${name}`), mesh = solid.tessellate(made.parts[0], {tolerance: 0.03});
			await view.send({command: 'model', ...await renderData({objects: [{name, mesh, children: [], metadata: {}, properties: {}}], build: [{object: {name, mesh, children: [], metadata: {}, properties: {}}}], materials: [], textures: [], metadata: {}, extras: {}}, '.3mf')});
			await pause(300);
			const b = await view.shot(`media-${name}-mesh`), n = a.count((c: number[]) => !background(c));
			// the outline, and how light it is inside it: a face missing or facing the wrong way shows another behind it
			let off = 0, unlike = 0;
			for (let y = 0; y < H; y++)
				for (let x = 0; x < W; x++) {
					const c = a.at(x, y), d = b.at(x, y);
					off += background(c) !== background(d) ? 1 : 0;
					unlike += !background(c) && !background(d) && Math.abs(c[1] - d[1]) > 40 ? 1 : 0;
				}
			check(!made.warnings.length && n > 2000 && off < n * 0.02 && unlike < n * 0.03, `${name}: ${n} pixels, ${off} not where its mesh is, ${unlike} lit unlike it (${made.warnings.join('; ')})`);
		}
		const red = (p: any) => p.count(([r, g, b]: number[]) => r > 60 && r > 2 * g && r > 2 * b);
		const show = async (code: string, name: string) => {
			await view.send({command: 'model', ...empty, solids: (await make(code)).solids});
			await view.send({command: 'fitToWindow'});
			await pause(300);
			return view.shot(name);
		};
		const seen = red(await show(`union() { ${GLASS} ${SHELL} ${WATER} sphere(r = 18.5); ${RED} sphere(r = 6); }`, 'media-in water'));
		check(seen > 500, `a red ball in water in a glass is seen: ${seen} pixels of it`);
	} finally {
		await view.close();
	}
}

Promise.all([apart(), drawn()]).catch(e => check(false, e?.stack ?? String(e))).then(() => {
	console.log(bad ? `${bad} FAILED` : 'all passed');
	process.exit(bad ? 1 : 0);
});
