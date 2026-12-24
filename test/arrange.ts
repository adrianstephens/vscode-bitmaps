// arrange() (npx tsc -b first, then npx ts-node -T test/arrange.ts): objects placed apart on the bed for the head, then sliced,
// print as the pieces it says, each object only turned about z and moved across the bed; one that only fits turned is turned, ones
// that need no turn are not; too many to fit apart are spread over the bed, so that tapering ones print in turn where they narrow.
// A .scad's solids, as a View Solids document disconnected from its file has them: arranged by their footprints and sliced where they
// were moved to, and saved as a model of named, coloured meshes
const { MeshModel, arrange, solidsModel } = require('../out/src/meshmodel.js');
const { scadFileSolids } = require('../out/src/scad/solids.js');
const { FileReader } = require('../out/src/filereader.js');
const { slice, sliceDefaults, solid } = require('@isopodlabs/binary_meshes');
const { float2, float3, float3x4 } = require('@isopodlabs/maths/vector');

let bad = 0;
const check = (ok: boolean, what: string) => { console.log(ok ? 'ok  ' : 'FAIL', what); if (!ok) bad++; };

// a box from c - s to c + s, outward
const box = (c: any, s: any) => {
	const points = [0, 1, 2, 3, 4, 5, 6, 7].map(k => float3(c.x + (k & 1 ? s.x : -s.x), c.y + (k & 2 ? s.y : -s.y), c.z + (k & 4 ? s.z : -s.z)));
	return {points, faces: [[0, 2, 3, 1], [4, 5, 7, 6], [0, 1, 5, 4], [2, 6, 7, 3], [0, 4, 6, 2], [1, 3, 7, 5]]};
};
const modelOf = (meshes: any[]) => {
	const objects = meshes.map((mesh, i) => ({name: `box ${i}`, mesh, children: [], metadata: {}, properties: {}}));
	return {metadata: {}, materials: [], textures: [], objects, build: objects.map(object => ({object})), extras: {}};
};

// a square pyramid, its base 2s across, its apex h up, standing at c
const pyramid = (c: any, s: number, h: number) => {
	const points = [0, 1, 2, 3].map(k => float3(c.x + (k & 1 ? s : -s), c.y + (k & 2 ? s : -s), c.z)).concat([float3(c.x, c.y, c.z + h)]);
	return {points, faces: [[0, 2, 3, 1], [0, 1, 4], [1, 3, 4], [3, 2, 4], [2, 0, 4]]};
};
// how many pieces each layer prints
const piecesBy = (layers: any[]) => layers.map((l: any) => new Set(l.paths.filter((p: any) => p.piece !== undefined).map((p: any) => p.piece)).size);

// the user's head (Cura's Ender-3 S1 Pro polygon, in the bed's y), 2 mm under it, on a 220 mm bed
const settings = {...sliceDefaults, width: 0.45, height: 0.2, first: 0.2, clearance: 2, head: [[-26, 34], [-26, -32], [32, -32], [32, 34]].map(([x, y]) => float2(x, y))};
const bed = float2(220, 220);

async function arranged(count: number, size: number, with_ = settings, make = (i: number) => box(float3(i * 3, -i * 2, size / 2 + (i % 2)), float3(size / 2, size / 2 * (1 + (i % 3) / 4), size / 2))) {
	const meshes = new MeshModel();
	// all piled at the origin, some off the bed and raised, to be moved
	meshes.model = modelOf(Array.from({length: count}, (_, i) => make(i)));
	const before = meshes.placements();
	const result = arrange(meshes.objects(), with_, bed);
	meshes.place(result.transforms);
	const after = meshes.placements();
	const layers = await slice(await meshes.mesh(), with_);
	const by = piecesBy(layers), pieces = Math.max(...by);
	// every point keeps its height, and its distance across from the first point
	const moved = after.every((m: any, i: number) => {
		const pts = meshes.model.objects[i].mesh.points, was = pts.map((p: any) => before[i].mulPos(p)), now = pts.map((p: any) => m.mulPos(p));
		return now.every((p: any, k: number) => Math.abs(p.z - was[k].z) < 1e-9 && Math.abs(p.xy.sub(now[0].xy).len() - was[k].xy.sub(was[0].xy).len()) < 1e-9);
	});
	// how far each is turned about z, in degrees
	const turns = after.map((m: any, i: number) => {
		const x = m.mulDir(float3(1, 0, 0)), w = before[i].mulDir(float3(1, 0, 0));
		return Math.atan2(w.x * x.y - w.y * x.x, w.x * x.x + w.y * x.y) * 180 / Math.PI;
	});
	const boxes = after.map((m: any, i: number) => float3.extent.from(meshes.model.objects[i].mesh.points.map((p: any) => m.mulPos(p))));
	return {result, pieces, by, moved, boxes, turns};
}

(async () => {
	// six 20 mm boxes: all apart, six pieces, on the bed
	{
		const {result, pieces, moved, boxes} = await arranged(6, 20);
		check(result.objects === 6 && result.apart && !result.overrun, `six boxes all apart`);
		check(pieces === 6, `the slicer prints them as six pieces (${pieces})`);
		check(moved, 'each only turned about z and moved across the bed');
		check(boxes.every((b: any) => b.min.x >= 0 && b.min.y >= 0 && b.max.x <= bed.x && b.max.y <= bed.y), 'all on the bed');
	}
	// four cubes: no turn makes them fit any better, so none is turned
	{
		const {result, turns} = await arranged(4, 20, settings, i => box(float3(i * 3, -i * 2, 10), float3(10, 10, 10)));
		check(result.apart && turns.every((t: number) => Math.abs(t) < 1e-9), `four cubes apart, none turned (${turns.map((t: number) => t.toFixed(1)).join(', ')})`);
	}
	// a rod longer than the bed and a cube: the rod lies across the bed's diagonal, the cube apart from it in a corner
	{
		const {result, pieces, boxes, turns} = await arranged(2, 10, settings, i => i ? box(float3(0, 0, 5), float3(5, 5, 5)) : box(float3(0, 0, 4), float3(125, 4, 4)));
		check(result.apart && !result.overrun && pieces === 2, `a 250 mm rod and a cube fit apart on the 220 mm bed (${pieces} pieces)`);
		check(Math.abs(turns[0]) % 90 > 20 && Math.abs(turns[0]) % 90 < 70, `the rod turned across the bed (${turns[0].toFixed(1)}°)`);
		check(boxes.every((b: any) => b.min.x >= -1e-6 && b.min.y >= -1e-6 && b.max.x <= bed.x + 1e-6 && b.max.y <= bed.y + 1e-6), 'both on the bed');
	}
	// twenty: not all fit apart; spread over the bed, keeping apart as far as they all fit
	{
		const {result, boxes} = await arranged(20, 20);
		check(result.objects === 20 && !result.apart && !result.overrun, 'twenty boxes do not fit apart, but fit on the bed');
		check(boxes.every((b: any) => b.min.x >= -1e-6 && b.min.y >= -1e-6 && b.max.x <= bed.x + 1e-6 && b.max.y <= bed.y + 1e-6), 'all on the bed');
		const gap = Math.min(...boxes.flatMap((a: any, i: number) => boxes.slice(i + 1).map((b: any) => Math.max(b.min.x - a.max.x, a.min.x - b.max.x, b.min.y - a.max.y, a.min.y - b.max.y))));
		const wide = Math.max(...boxes.map((b: any) => b.max.x)) - Math.min(...boxes.map((b: any) => b.min.x));
		const deep = Math.max(...boxes.map((b: any) => b.max.y)) - Math.min(...boxes.map((b: any) => b.min.y));
		check(gap > 10 && wide > 0.9 * bed.x && deep > 0.9 * bed.y, `spread over the bed (${wide.toFixed(1)} × ${deep.toFixed(1)}), at least ${gap.toFixed(1)} mm apart`);
	}
	// seven pyramids 52 mm across, three of which with the head's gaps need more than the bed: spread, they print together at the
	// bottom, where they are too close for the head, and in turn, seven pieces, higher up where they narrow
	{
		const {result, by} = await arranged(7, 52, settings, i => pyramid(float3(i * 5, 0, 0), 26, 30));
		check(!result.apart && !result.overrun, 'seven pyramids do not fit apart');
		const low = by.slice(1, 4), high = by.slice(20, 140);
		check(low.every((n: number) => n < 7) && high.every((n: number) => n === 7), `together at the bottom (${[...new Set(low)].join(', ')} pieces), seven apart higher up`);
	}
	// no head, 10 mm under the nozzle: the cone's reach, the same each way
	{
		const cone = {...settings, head: undefined, clearance: 10};
		const {result, pieces} = await arranged(9, 20, cone);
		check(result.apart && pieces === 9, `the cone's reach: nine boxes apart, printed as ${pieces} pieces`);
	}
	// nothing to keep apart for: no head, no clearance
	{
		const meshes = new MeshModel();
		meshes.model = modelOf([box(float3(0, 0, 5), float3(5, 5, 5)), box(float3(0, 0, 5), float3(5, 5, 5))]);
		check(arrange(meshes.objects(), {...settings, head: undefined, clearance: undefined}, bed) === undefined, 'no head and no clearance: nothing to arrange for');
	}
	// a .scad's three solids, one coloured: arranged apart by their footprints, sliced where they were moved as three pieces, and saved as a
	// 3MF of three named objects (the colour its material), which reads back with each object where it was moved
	{
		const scad = 'cube(15); translate([5, 5, 0]) color("red") cylinder(r = 6, h = 12); translate([8, 0, 6]) sphere(6);';
		const made = await scadFileSolids(scad, '/three.scad', new FileReader());
		const arranged = arrange(made.parts.map((p: any, i: number) => ({at: new Map([[i, float3x4.identity()]]), box: solid.solidBounds(p), footprint: () => solid.solidFootprint(p)})), settings, bed);
		const parts = made.parts.map((p: any, i: number) => solid.transform(p, arranged.transforms.get(i)));
		const layers = await slice(parts.flat(), settings);
		const pieces = Math.max(...layers.map((l: any) => new Set(l.paths.filter((p: any) => p.piece !== undefined).map((p: any) => p.piece)).size));
		check(made.parts.length === 3 && arranged.apart && pieces === 3, `three solids arranged apart, sliced as ${pieces} pieces`);
		const meshes = new MeshModel();
		meshes.use(solidsModel(parts, made.solids));
		const {main} = await meshes.encode('three.3mf', true);
		const back = new MeshModel();
		await back.read(main, '.3mf', async () => undefined);
		const names = back.model.objects.filter((o: any) => o.mesh).map((o: any) => o.name);
		const red = back.model.materials.filter((m: any) => m.color && m.color.x > 0.9 && m.color.y < 0.1);
		check(names.join() === made.solids.map((s: any) => s.name).join() && red.length === 1, `saved as a 3MF of ${names.join(', ')}, with ${back.model.materials.length} material(s), red among them`);
		const centres = back.placements().map((m: any, i: number) => float3.extent.from(back.model.objects[i].mesh.points.map((p: any) => m.mulPos(p))).centre());
		const moved = parts.map((p: any) => solid.solidBounds(p).centre());
		check(centres.every((c: any, i: number) => c.sub(moved[i]).len() < 0.5), `each where it was moved to: ${centres.map((c: any) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join('; ')}`);
	}
	if (bad)
		process.exit(1);
})();
