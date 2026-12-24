// A .scad file's field in the mesh viewer's page with its parts named over it, in headless Chrome: a file rendered as MeshViewer renders it, the
// labels checked where they are drawn (the picker, asked at each label's point, finds that part there), one hidden by another part
// dimmed, the tooltip naming the calls a point is in, and a click on a label or a double click on the model asking for the call's line.
import { renderScad, partsAt } from '../src/scad/field';
import { FileReader } from '../src/filereader';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { openPage, asset, pause } = require('./pagehost.js');

let bad = 0;
const check = (ok: boolean, what: string) => { if (!ok) { console.log('FAIL:', what); bad++; } };
const files = new FileReader();
const NAME = '/tmp/parts.scad';
const W = 500, H = 400;

const SOURCE = `
module plate() cube([10, 10, 1]);
module ring() difference() {
	cylinder(r = 3, h = 1, $fn = 48);
	translate([0, 0, -1]) cylinder(r = 2.6, h = 3, $fn = 48);
}
module under() translate([7, 7, -3]) cube([2, 2, 1]);
module layout() {
	plate();
	under();
	translate([20, 5, 0]) ring();
}
layout();
`;
const lineOf = (text: string) => SOURCE.split('\n').findIndex(l => l.includes(text)) + 1;

type Loc = {filename: string, line: number, col: number};

(async () => {
	const rendered = await renderScad(SOURCE, NAME, files);
	let ready: () => void;
	const readied = new Promise<void>(r => ready = r);
	const reveals: Loc[] = [];
	const view = await openPage({script: 'meshEditor.js', width: W, height: H, problems: (m: string) => check(false, m), host: (m: any, reply: (v: unknown) => void) => {
		switch (m.command) {
			case 'getShaders':	return reply({vert: asset('mesh.vert'), frag: asset('mesh.frag'), beadVert: asset('bead.vert'), beadFrag: asset('bead.frag'), solidVert: asset('solid.vert'), solidFrag: asset('solid.frag'), floorVert: asset('sdf.vert'), floorFrag: asset('meshfloor.frag'), fieldFrag: asset('sdf.frag')});
			case 'getGlyphs':	return reply(undefined);
			// (answered a little later, as a big field's walk would be)
			case 'partsAt':		return void setTimeout(() => reply(partsAt(rendered.field!, m.p)), 60);
			case 'reveal':		reveals.push(m.loc); return;
			case 'ready':		ready(); return;
			case 'error':		check(false, `the page reported: ${m.message}`); return;
		}
	}});
	try {
		await readied;
		await view.send({command: 'model', meshes: [], instances: [], textures: [], info: '', warnings: [], unit: 'mm', up: 'z', follows: {file: 'test.scad', draws: 'field'}, field: rendered.model});
		await view.send({command: 'fitToWindow'});
		await pause(800);

		const labels: {name: string, dim: boolean, shown: boolean, hang: number, dot: [number, number], box: [number, number, number, number]}[] = await view.page.evaluate(() => {
			const boxes = [...document.querySelectorAll<HTMLElement>('.scad-label')];
			const dots = [...document.querySelectorAll('#scad-labels circle')];
			return boxes.map((b, i) => {
				const r = b.getBoundingClientRect();
				return {name: b.textContent!, dim: b.classList.contains('occluded-part'), shown: b.style.display !== 'none', hang: +dots[i].getAttribute('cy')! - (b.offsetTop + b.offsetHeight),
					dot: [+dots[i].getAttribute('cx')!, +dots[i].getAttribute('cy')!], box: [r.left, r.top, r.right, r.bottom]};
			});
		});
		check(labels.map(l => l.name).join() === 'plate,under,ring', `labels ${labels.map(l => l.name)}`);
		for (const l of labels)
			check(l.shown && l.box[0] >= 0 && l.box[1] >= 0 && l.box[2] <= W && l.box[3] <= H, `${l.name}'s label is on the page: ${l.box}`);
		const overlap = (a: number[], b: number[]) => a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
		check(labels.every((a, i) => labels.every((b, j) => i === j || !overlap(a.box, b.box))), 'no label covers another');
		// each box sits clear above its point (labels.ts's RISE, 26 pixels), which needs its height measured while shown
		for (const l of labels)
			check(l.hang >= 25.5, `${l.name}'s label hangs ${l.hang} pixels above its point`);

		// seen from above, the part under the plate is hidden by it, and its label dimmed; the others are seen where their labels point
		const under = labels.find(l => l.name === 'under'), plate = labels.find(l => l.name === 'plate'), ring = labels.find(l => l.name === 'ring');
		check(!!under?.dim, 'the label of the part under the plate is dimmed');
		check(!plate?.dim && !ring?.dim, 'the plate\'s and the ring\'s are not');
		for (const l of [plate, ring]) {
			if (!l)
				continue;
			const tip: string = await view.tooltipAt(l.dot[0], l.dot[1], 400);
			const lines = tip.split('\n');
			check(lines[0] === `layout › ${l.name}`, `the tooltip at ${l.name}'s label point begins ${JSON.stringify(lines[0])}`);
			check(lines[1] === `parts.scad:${lineOf(l.name === 'plate' ? '\tplate();' : 'ring();')}`, `and says where its call is: ${JSON.stringify(lines[1])}`);
		}

		// moving across the plate, the tooltip keeps its part lines between answers rather than flickering to the text without them
		{
			await view.page.mouse.move(plate!.dot[0] - 40, plate!.dot[1] + 30);
			await pause(400);
			const seen: string[] = [];
			for (let i = 0; i <= 20; i++) {
				await view.page.mouse.move(plate!.dot[0] - 40 + i * 2, plate!.dot[1] + 30);
				for (let k = 0; k < 3; k++) {
					seen.push(await view.page.$eval('#scad-tooltip', (e: Element) => e.textContent ?? ''));
					await pause(5);
				}
			}
			const without = seen.filter(t => !t.startsWith('layout \u203a plate'));
			check(without.length === 0, `while moving over the plate the tooltip was without its part ${without.length} of ${seen.length} times: ${JSON.stringify(without[0])}`);
		}

		// a click on a label, and a double click on the model, ask for the call to be shown
		const box = plate!.box;
		await view.page.mouse.click((box[0] + box[2]) / 2, (box[1] + box[3]) / 2);
		await pause(200);
		check(reveals.length === 1 && reveals[0].line === lineOf('\tplate();') && reveals[0].filename === NAME, `a click on plate's label asks for ${JSON.stringify(reveals[0])}`);
		await view.page.mouse.click(ring!.dot[0], ring!.dot[1], {count: 2});
		await pause(400);
		check(reveals.length >= 2 && reveals[reveals.length - 1].line === lineOf('ring();'), `a double click on the ring asks for ${JSON.stringify(reveals[reveals.length - 1])}`);

		// l puts them away
		await view.page.mouse.move(2, 2);
		await view.page.keyboard.press('l');
		await pause(300);
		check(await view.page.$eval('#scad-labels', (e: Element) => e.classList.contains('hidden')), 'l hides the labels');
	} finally {
		await view.close();
	}
	console.log(bad ? `${bad} failed` : 'all passed');
	process.exit(bad ? 1 : 0);
})().catch(e => {
	console.error(e);
	process.exit(1);
});
