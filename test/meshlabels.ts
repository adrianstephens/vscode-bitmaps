// The mesh viewer naming its objects over the view as the scad viewer names its parts, in headless Chrome: a model of named boxes made
// into the page's data as MeshViewer makes it, the labels checked where they are drawn (the picker, asked at each label's point, finds
// that object there), the one under another dimmed, the plate's label clear of the post standing on it, the labels kept through a change
// of up axis, and none for a model with one named object.
import { float3 } from '@isopodlabs/maths/vector';
import type { Mesh, Model } from '@isopodlabs/binary_meshes';
import { renderData } from '../src/meshmodel';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { openPage, asset, pause } = require('./pagehost.js');

let bad = 0;
const check = (ok: boolean, what: string) => { if (!ok) { console.log('FAIL:', what); bad++; } };
const W = 500, H = 400;

// a box from a to b, its faces wound outward
function box(a: number[], b: number[]): Mesh {
	const points = [0, 1, 2, 3, 4, 5, 6, 7].map(i => float3(i & 1 ? b[0] : a[0], i & 2 ? b[1] : a[1], i & 4 ? b[2] : a[2]));
	return {points, faces: [[0, 2, 3, 1], [4, 5, 7, 6], [0, 1, 5, 4], [2, 6, 7, 3], [0, 4, 6, 2], [1, 3, 7, 5]]};
}
function model(objects: [string, Mesh][]): Model {
	const objs = objects.map(([name, mesh]) => ({name, mesh, children: [], metadata: {}, properties: {}}));
	return {unit: 'mm', metadata: {}, materials: [], textures: [], objects: objs, build: objs.map(object => ({object})), extras: {}};
}

type Seen = {name: string, dim: boolean, shown: boolean, dot: [number, number]};
const seen = (page: any): Promise<Seen[]> => page.evaluate(() => {
	const boxes = [...document.querySelectorAll<HTMLElement>('.scad-label')], dots = [...document.querySelectorAll('#scad-labels circle')];
	return boxes.map((b, i) => ({name: b.textContent!, dim: b.classList.contains('occluded-part'), shown: b.style.display !== 'none' && !document.getElementById('scad-labels')!.classList.contains('hidden'),
		dot: [+dots[i].getAttribute('cx')!, +dots[i].getAttribute('cy')!]}));
});

(async () => {
	let ready!: () => void;
	const readied = new Promise<void>(r => ready = r);
	const view = await openPage({script: 'meshEditor.js', width: W, height: H, problems: (m: string) => check(false, m), host: (m: any, reply: (r: unknown) => void) => {
		if (m.command === 'getShaders')
			return reply({vert: asset('mesh.vert'), frag: asset('mesh.frag'), beadVert: asset('bead.vert'), beadFrag: asset('bead.frag'), solidVert: asset('solid.vert'), solidFrag: asset('solid.frag'), floorVert: asset('sdf.vert'), floorFrag: asset('meshfloor.frag')});
		if (m.command === 'getGlyphs')
			return reply(undefined);
		if (m.command === 'ready')
			ready();
	}});
	try {
		await readied;
		await view.send({command: 'model', ...await renderData(model([
			['plate', box([0, 0, 0], [40, 40, 2])],
			['post', box([27, 27, 2], [33, 33, 20])],
			['block', box([50, 0, 0], [56, 6, 6])],
			['under', box([5, 5, -6], [10, 10, -3])],
		]), '.3mf')});
		await view.send({command: 'fitToWindow'});
		await pause(800);

		const labels = await seen(view.page);
		check(labels.map(l => l.name).sort().join() === 'block,plate,post,under', `labels ${labels.map(l => l.name)}`);
		const by = (name: string) => labels.find(l => l.name === name)!;
		check(!!by('under')?.dim, 'the box under the plate is dimmed');
		check(['plate', 'post', 'block'].every(n => by(n) && !by(n).dim), 'the others are not');

		// the picker, at each seen label's point, finds that object (the tooltip names it)
		for (const name of ['plate', 'post', 'block']) {
			const l = by(name);
			if (!l)
				continue;
			const tip: string = await view.tooltipAt(l.dot[0], l.dot[1], 300);
			check(tip.split('\n')[2]?.startsWith(`${name},`), `at ${name}'s label point the tooltip says ${JSON.stringify(tip.split('\n')[2])}`);
		}

		// turned on its side (y up), the labels are found again
		await view.page.mouse.move(2, 2);
		await view.page.keyboard.press('u');
		await pause(600);
		const turned = await seen(view.page);
		check(turned.length === 4 && turned.filter(l => l.shown).length >= 3, `after u, ${turned.filter(l => l.shown).length} of ${turned.length} labels shown`);

		await view.page.keyboard.press('l');
		await pause(200);
		check((await seen(view.page)).every(l => !l.shown), 'l hides them');

		// one named object is not labelled
		await view.send({command: 'model', ...await renderData(model([['plate', box([0, 0, 0], [40, 40, 2])]]), '.3mf')});
		await pause(400);
		check((await seen(view.page)).length === 0, 'a model of one object has no labels');
	} finally {
		await view.close();
	}
	console.log(bad ? `${bad} failed` : 'all passed');
	process.exit(bad ? 1 : 0);
})().catch(e => {
	console.error(e);
	process.exit(1);
});
