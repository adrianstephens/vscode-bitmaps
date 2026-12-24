// A .scad file's field in the mesh viewer's page for real, in headless Chrome, as meshview.js does meshes: a model evaluated and
// generated as MeshViewer does for a .scad file, the page's picture checked, its picker asked what is under the cursor, and its camera
// zoomed and turned.
const { evaluate } = require('./scadhost.js');
const { emitGlsl, SDF } = require('../out/src/scad/sdf.js');
const bounds3 = s => new SDF(s).bounds();
const { openPage, asset, pause } = require('./pagehost.js');

const W = 400, H = 300;
let bad = 0;
const check = (ok, msg) => { if (!ok) { console.log(`   FAIL: ${msg}`); bad++; } };

// the 'model' message MeshViewer's upload makes of a .scad file drawn as its field
function sdfMessage(source) {
	const {sdf, warnings, camera} = evaluate(source, '/tmp/test.scad');
	const box = bounds3(sdf), {helpers, body, data} = emitGlsl(sdf);
	const plain = v => ({x: v.x, y: v.y, z: v.z});
	return {
		command: 'model', meshes: [], instances: [], textures: [], info: '', warnings, unit: 'mm', up: 'z', follows: {file: 'test.scad', draws: 'field', camera},
		field: {
			code:		[...helpers, 'vec2 map(vec3 p) {', ...body, '\treturn d;', '}'].join('\n'),
			data,
			center:		plain(box.max.add(box.min).scale(0.5)),
			half:		plain(box.max.sub(box.min).scale(0.5)),
			info:		'test', labels: [],
		},
	};
}

(async () => {
	let ready;
	const asked = [];		// the points the page asked the parts of
	const readyPromise = new Promise(r => ready = r);
	const view = await openPage({script: 'meshEditor.js', width: W, height: H, problems: m => check(false, m), host: (m, reply) => {
		if (m.command === 'getShaders')
			return reply({vert: asset('mesh.vert'), frag: asset('mesh.frag'), beadVert: asset('bead.vert'), beadFrag: asset('bead.frag'), solidVert: asset('solid.vert'), solidFrag: asset('solid.frag'), floorVert: asset('sdf.vert'), floorFrag: asset('meshfloor.frag'), fieldFrag: asset('sdf.frag')});
		if (m.command === 'partsAt') {
			asked.push(m.p);
			return reply([]);
		}
		if (m.command === 'getGlyphs')
			return reply(undefined);
		if (m.command === 'ready')
			ready();
		else if (m.command === 'error')
			check(false, `the page reported: ${m.message}`);
	}});
	try {
		await readyPromise;
		await view.send(sdfMessage('color("red") cube(10, center = true);'));
		await view.send({command: 'fitToWindow'});
		// a field is drawn smaller while the view moves, so wait for the full-size frame
		await pause(600);
		const first = await view.shot('scad');
		const red = ([r, g, b]) => r > 100 && g < 70 && b < 70;
		check(red(first.at(W >> 1, H >> 1)), `the cube's middle should be red, not ${first.at(W >> 1, H >> 1)}`);
		const tip = await view.tooltipAt(W / 2, H / 2);
		check(/material/.test(tip), `the tooltip should describe the model: ${JSON.stringify(tip)}`);
		const before = first.count(red);
		await view.zoom(W / 2, H / 2, 60);
		await pause(300);
		const zoomed = await view.shot('scad-zoomed');
		check(zoomed.count(red) > before * 1.5, `zooming in should enlarge the cube: ${before} red pixels, then ${zoomed.count(red)}`);
		await view.turn(W / 2, H / 2, 120, 0);
		await pause(300);
		const turned = await view.shot('scad-turned');
		const samples = [...Array(15)].flatMap((_, i) => [...Array(12)].map((_, j) => [Math.round(W * (i + 0.5) / 15), Math.round(H * (j + 0.5) / 12)]));
		const moved = samples.filter(([x, y]) => red(zoomed.at(x, y)) !== red(turned.at(x, y))).length;
		check(moved > 5, `turning should change the picture: ${moved} of ${samples.length} samples changed`);
		// a second model with a big union draws from its own data: the batch texture was once made only for the first, which a model after it then walked
		await view.send(sdfMessage('for (i = [0:19]) color("green") translate([i * 5, 0, 0]) sphere(2);'));
		await pause(600);
		await view.send(sdfMessage('for (i = [0:19]) color("red") translate([i * 5, 0, 0]) cube(5.5, center = true);'));
		await pause(600);
		const second = await view.shot('scad-second-batch');
		check(red(second.at(W >> 1, H >> 1)), `a second batched model should draw its own boxes: the middle is ${second.at(W >> 1, H >> 1)}`);
		check(second.count(red) > 1500, `and as red as they are: ${second.count(red)} red pixels`);
		// a field placed as any object is (here doubled and moved along x), drawn and picked there, its parts asked of in its own frame
		const placed = sdfMessage('color("red") cube(10, center = true);');
		placed.field.transform = [2, 0, 0,  0, 2, 0,  0, 0, 2,  30, 0, 0];
		await view.send(placed);
		await view.send({command: 'fitToWindow'});
		await pause(600);
		const big = await view.shot('scad-placed');
		check(red(big.at(W >> 1, H >> 1)), `a placed field should be framed and drawn: the middle is ${big.at(W >> 1, H >> 1)}`);
		asked.length = 0;
		const at = (await view.tooltipAt(W / 2, H / 2)).match(/\((-?[\d.]+), (-?[\d.]+), (-?[\d.]+)\)/)?.slice(1).map(Number);
		await pause(300);
		const own = asked.at(-1);
		check(at && at[0] > 19.9 && at[0] < 40.1 && Math.max(Math.abs(at[1]), Math.abs(at[2])) < 10.1 && [at[0] - 30, at[1], at[2]].some(v => Math.abs(Math.abs(v) - 10) < 0.05),
			`picked on the doubled cube's surface around x 30: ${at}`);
		check(own && at && Math.abs(own.x - (at[0] - 30) / 2) < 0.02 && Math.abs(own.y - at[1] / 2) < 0.02 && Math.abs(own.z - at[2] / 2) < 0.02,
			`its parts asked of in its own frame: ${JSON.stringify(own)} for ${at}`);
		console.log(`scad cube: tooltip ${JSON.stringify(tip.split('\n')[0])}; zoom ${before} -> ${zoomed.count(red)} red pixels, turn changed ${moved} samples`);
	} finally {
		await view.close();
	}
	console.log(bad ? `${bad} FAILED` : 'ok: the scad viewer draws, picks, zooms and turns');
	process.exit(bad ? 1 : 0);
})().catch(e => {
	console.error(e);
	process.exit(1);
});
