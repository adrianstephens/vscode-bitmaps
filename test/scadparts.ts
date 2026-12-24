// The parts of a scad model: the calls that drew it, named over the picture, under the cursor, and as an export's objects. What is
// checked: which calls are labelled and where they are written; that a label hangs from the surface the model shows as that part (and
// is left out where the part is all cut away); what the surface at a point is part of; that naming the calls changes nothing the shader
// draws; that a mesh comes apart into its solids, hollows kept in theirs, named for their parts; and that a 3MF and an OBJ written from
// the mesh viewer's model keep those objects and names.
import { float3 } from '@isopodlabs/maths/vector';
import { mesher, ThreeMF, OBJ, checkMesh, volume, type Model } from '@isopodlabs/binary_meshes';
import { renderScad, solidsOf, evaluate } from '../src/scad/field';
import { parse } from '../src/scad/parser';
import * as SDF from '../src/scad/sdf';
import { FileReader } from '../src/filereader';
import { MeshModel } from '../src/meshmodel';

let bad = 0;
const check = (ok: boolean, what: string) => { if (!ok) { console.log('FAIL:', what); bad++; } };
const files = new FileReader();
const NAME = '/tmp/parts.scad';

const field = (source: string) => files.with(() => evaluate(parse(source, NAME, files), NAME, files, {$preview: false}));
const lineOf = (source: string, text: string) => source.split('\n').findIndex(l => l.includes(text)) + 1;

const LAYOUT = `
module plate() cube([10, 10, 1]);
module ring() difference() {
	cylinder(r = 3, h = 1, $fn = 48);
	translate([0, 0, -1]) cylinder(r = 2.6, h = 3, $fn = 48);
}
module layout() {
	plate();
	translate([20, 5, 0])
		ring();
	translate([30, 0, 0]) cube(2, $label = "block");
}
`;

(async () => {
	// labels: the parts inside the one call the file makes, each where its call is written, hung from its own top
	{
		const source = LAYOUT + 'layout();\n';
		const r = await renderScad(source, NAME, files);
		const labels = r.model!.labels;
		check(labels.map(l => l.name).join() === 'plate,ring,block', `labelled ${labels.map(l => l.name)}`);
		check(labels[0]?.loc?.line === lineOf(source, '	plate();'), `plate's call is on line ${labels[0]?.loc?.line}`);
		check(labels[1]?.loc?.line === lineOf(source, '		ring();'), `ring's call (the second line of its statement) is on line ${labels[1]?.loc?.line}`);
		check(labels[2]?.loc?.line === lineOf(source, '$label'), `block's call is on line ${labels[2]?.loc?.line}`);
		for (const l of labels) {
			const p = float3(l.anchor.x, l.anchor.y, l.anchor.z);
			check(Math.abs(new SDF.SDF(r.field!).eval(p)) < 0.02, `${l.name}'s anchor is on the surface`);
			const parts = SDF.partsAt(r.field!, p).map(p => p.name);
			check(parts.join() === `layout,${l.name}`, `${l.name}'s anchor is in ${parts}`);
		}
		const ring = labels[1];
		check(!!ring && Math.hypot(ring.anchor.x - 20, ring.anchor.y - 5) > 2.55 && ring.anchor.z > 0.99, 'the ring\'s label hangs from its rim, not the hole');

		check(SDF.partsAt(r.field!, float3(5, 5, 1)).map(p => p.name).join() === 'layout,plate', 'the top of the plate is in layout, then plate');

		// a label does not hang from where another part stands on its part
		const stood = await renderScad('module plate() cube([40, 40, 2]);\nmodule post() cylinder(r = 3, h = 20);\nplate();\ntranslate([20, 20, 2]) post();\n', NAME, files);
		const plate = stood.model!.labels.find(l => l.name === 'plate');
		check(!!plate && Math.hypot(plate.anchor.x - 20, plate.anchor.y - 20) > 3, `the plate's label hangs clear of the post: ${JSON.stringify(plate?.anchor)}`);
		check(SDF.partsAt(r.field!, float3(31, 1, 2)).map(p => p.name).join() === 'layout,block', 'the top of the block is in layout, then block');
	}

	// a part the model cuts all away has no label; one drawn alone is labelled, not the helpers it is made of
	{
		const cut = await renderScad(LAYOUT + 'difference() { layout(); translate([-1, -1, -1]) cube([12, 12, 5]); }\n', NAME, files);
		check(cut.model!.labels.map(l => l.name).join() === 'ring,block', `with the plate cut away, labelled ${cut.model!.labels.map(l => l.name)}`);
		const alone = await renderScad(LAYOUT + 'module body() difference() { union() { plate(); cube(1); } cylinder(r = 1, h = 9); }\nbody();\n', NAME, files);
		check(alone.model!.labels.map(l => l.name).join() === 'body', `body() alone labelled ${alone.model!.labels.map(l => l.name)}`);
		const bad = await field('module m() cube(1);\nm($label = 3);\n');
		check(bad.warnings.some(w => w.includes('$label')), 'a $label that is not a string is reported');
	}

	// the shader is the same whether the shapes are drawn by modules or written out
	{
		const modules = await renderScad(`
module a() translate([1, 0, 0]) cube(2);
module b() color("red") sphere(1);
a();
translate([0, 4, 0]) b();
for (i = [0 : 9]) translate([i * 3, 9, 0]) a();
`, NAME, files);
		const inline = await renderScad(`
translate([1, 0, 0]) cube(2);
translate([0, 4, 0]) color("red") sphere(1);
for (i = [0 : 9]) translate([i * 3, 9, 0]) translate([1, 0, 0]) cube(2);
`, NAME, files);
		check(modules.model!.code === inline.model!.code, 'the generated map() does not change for the calls being named');
		check(modules.model!.data.length === inline.model!.data.length && modules.model!.data.every((v, i) => v === inline.model!.data[i]), 'nor does the batch data');
	}

	// an export's solids: one a part, a hollow kept in its solid, touching parts one solid named for what they are inside
	{
		const source = LAYOUT + `
module box() difference() { cube(6, center = true); sphere(2, $fn = 24); }
module stack() { cube([4, 4, 1]); translate([1, 1, 1]) cube(2); }
module peg() cylinder(r = 1, h = 3, $fn = 24);
module fused() { plate(); translate([5, 5, 1]) peg(); }
module outline() cylinder(r = 3, h = 1, $fn = 24);
module disc() outline();
module all() { layout(); translate([0, 30, 3]) box(); translate([20, 30, 0]) stack(); translate([40, 30, 0]) fused(); translate([60, 30, 0]) disc(); }
all();
`;
		const r = await field(source);
		const mesh = await mesher.meshAdaptive(r.sdf, {cells: 512, tolerance: 0.02});
		const solids = solidsOf(mesh, r.sdf.root, 'parts');
		const names = solids.map(s => s.name).sort();
		check(names.join() === 'block,box,disc,fused,plate,ring,stack', `solids ${names} (a module drawn through one helper named for itself)`);
		const box = solids.find(s => s.name === 'box');
		const v = box && volume(box.mesh);
		check(!!v && Math.abs(v - (216 - 4 / 3 * Math.PI * 8)) < 2, `the box keeps its hollow (volume ${v?.toFixed(1)})`);
		for (const s of solids)
			check(checkMesh(s.mesh).open === 0, `${s.name} is closed`);

		// the mesh viewer's model of them, saved
		const objects = solids.map(({name, mesh}) => ({name, mesh, children: [], metadata: {}, properties: {}}));
		const model: Model = {metadata: {}, materials: [], textures: [], objects, build: objects.map(object => ({object})), extras: {}};
		const meshes = new MeshModel();
		meshes.use(model);
		const threemf = await ThreeMF.read((await meshes.encode('parts.3mf', true)).main);
		check(threemf.objects.map(o => o.name).sort().join() === names.join(), `the 3MF's objects are ${threemf.objects.map(o => o.name)}`);
		check(threemf.objects.every(o => o.mesh && checkMesh(o.mesh).open === 0), 'and each is closed');
		check(threemf.objects.reduce((n, o) => n + (o.mesh?.faces.length ?? 0), 0) === solids.reduce((n, s) => n + s.mesh.faces.length, 0), 'with every triangle');
		const obj = await OBJ.read((await meshes.encode('parts.obj', true)).main);
		const sets = obj.objects.flatMap(o => Object.keys(o.mesh?.faceSets?.object ?? {}));
		check(sets.sort().join() === names.join(), `the OBJ's o statements are ${sets}`);
	}

	console.log(bad ? `${bad} failed` : 'all passed');
	process.exit(bad ? 1 : 0);
})();
