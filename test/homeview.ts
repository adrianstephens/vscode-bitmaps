// The view a model opens in is the same whatever it is drawn as: a .scad file's field, its solids, and the same solids as a mesh file's
// meshes cover the same pixels of the compiled page in headless Chrome, both as the page frames a model itself and where the file asks
// for a view with $vpt, $vpr, $vpd or $vpf (which a mesh has no say in).
// Run: npx tsc -b, then npx ts-node -T test/homeview.ts   (MESHVIEW_SHOTS=dir keeps the pictures)
const Module = require('module');
const loadModule = Module._load;
const anything: any = new Proxy(function () {}, {get: (_, k) => k === '__esModule' ? true : anything, apply: () => anything, construct: () => anything});
Module._load = function (request: string, ...rest: any[]) { return request === 'vscode' ? anything : loadModule.call(this, request, ...rest); };
const { renderData, solidsModel } = require('../out/src/meshmodel.js');
const { scadFileSolids } = require('../out/src/scad/solids.js');
const { renderScad } = require('../out/src/scad/field.js');
const { FileReader } = require('../out/src/filereader.js');
const { openPage, asset, pause } = require('./pagehost.js');

const W = 400, H = 300;
let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

const MODEL = 'color("red") translate([20, 5, 0]) { cube([30, 20, 10]); translate([5, 5, 10]) cylinder(h = 15, r = 4, $fn = 64); }';
const empty = {meshes: [], instances: [], textures: [], info: '', warnings: [], unit: 'mm', up: 'z'};
const red = ([r, g, b]: number[]) => r > 60 && g < r / 2 && b < r / 2;

// the model message of each way a .scad text is drawn, as MeshViewer's upload makes them, and of its solids made meshes
async function messages(text: string) {
	const files	= new FileReader(), file = '/tmp/home.scad';
	const field	= await renderScad(text, file, files);
	const made	= await scadFileSolids(text, file, files);
	return {
		field:	{...empty, field: field.model, follows: {file: 'home.scad', draws: 'field', camera: field.camera}},
		solids:	{...empty, solids: made.solids, follows: {file: 'home.scad', draws: 'solids', camera: made.camera}},
		meshes:	await renderData(solidsModel(made.parts, made.solids), '.3mf'),
	};
}

(async () => {
	// each drawn by a page of its own, as it opens: no Fit to window
	async function opened(name: string, message: any): Promise<boolean[]> {
		let ready!: () => void;
		const readied = new Promise<void>(r => ready = r);
		const view = await openPage({script: 'meshEditor.js', width: W, height: H, problems: (m: string) => check(false, `page: ${m}`), host: (m: any, reply: (r: any) => void) => {
			if (m.command === 'getShaders')
				reply({vert: asset('mesh.vert'), frag: asset('mesh.frag'), beadVert: asset('bead.vert'), beadFrag: asset('bead.frag'), solidVert: asset('solid.vert'), solidFrag: asset('solid.frag'), floorVert: asset('sdf.vert'), floorFrag: asset('meshfloor.frag'), fieldFrag: asset('sdf.frag')});
			else if (m.command === 'getGlyphs')
				reply(undefined);
			else if (m.command === 'ready')
				ready();
			else if (m.command === 'error')
				check(false, `the page reported: ${m.message}`);
		}});
		try {
			await readied;
			await view.send({command: 'model', ...message});
			await pause(800);
			const shot = await view.shot(name);
			return Array.from({length: W * H}, (_, i) => red(shot.at(i % W, Math.floor(i / W))));
		} finally {
			await view.close();
		}
	}
	const count		= (a: boolean[]) => a.filter(v => v).length;
	const differ	= (a: boolean[], b: boolean[]) => a.filter((v, i) => v !== b[i]).length;

	const plain		= await messages(MODEL);
	const asking	= await messages(`$vpt = [35, 15, 5]; $vpr = [0, 0, 0]; $vpd = 200;\n${MODEL}`);
	const [field, solids, mesh, field2, solids2] = await Promise.all([
		opened('home-field', plain.field), opened('home-solids', plain.solids), opened('home-meshes', plain.meshes),
		opened('home-asked-field', asking.field), opened('home-asked-solids', asking.solids),
	]);
	const n = count(field), few = n * 0.03;
	check(n > W * H * 0.05, `the model fills a good part of the picture: ${n} pixels`);
	check(differ(field, solids) < few, `field and solids open alike: ${differ(field, solids)} pixels differ`);
	check(differ(field, mesh) < few, `field and meshes open alike: ${differ(field, mesh)} pixels differ`);
	// from 200 straight above, through a 22.5 degree lens: the 30 x 20 top, 5 above the 5 aimed at, is so many pixels
	const pixels = 30 * 20 * (H / 2 / Math.tan(22.5 / 2 * Math.PI / 180) / 195) ** 2, m = count(field2);
	check(Math.abs(m / pixels - 1) < 0.1, `the view asked for: ${m} pixels, about ${pixels.toFixed(0)}`);
	check(differ(field2, solids2) < m * 0.03, `is the solids' too: ${differ(field2, solids2)} pixels differ`);
	console.log(bad ? `${bad} FAILED` : 'ok');
	process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
