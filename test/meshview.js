// The mesh viewer's page for real, in headless Chrome: the compiled out/webview/meshEditor.js, sent what the extension would
// send it (renderData over models read by @isopodlabs/binary_meshes), and the picture it draws checked pixel by pixel --
// colours, textures the right way up, instances, the floor -- its picker asked what is where, and its camera moved.
//   MESHVIEW_FILES=a.stl:b.3mf...  draws those files instead, reporting how long each took
//   MESHVIEW_SHOTS=dir             keeps the pictures
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
// (renderData is the mesh model's, src/meshmodel.ts; vscode, where something it loads asks for it, is only stood in for)
const Module = require('module');
const loadModule = Module._load;
const anything = new Proxy(function () {}, {get: (_, k) => k === '__esModule' ? true : anything, apply: () => anything, construct: () => anything});
Module._load = function (request, ...rest) { return request === 'vscode' ? anything : loadModule.call(this, request, ...rest); };
const { renderData } = require('../out/src/meshmodel.js');
const meshes = require('@isopodlabs/binary_meshes');
const { openPage, asset, pause } = require('./pagehost.js');

const W = 400, H = 300;
let bad = 0;
const check = (ok, msg) => { if (!ok) { console.log(`   FAIL: ${msg}`); bad++; } };
const encode = s => new TextEncoder().encode(s);

// a 2x2 texture: red, green / blue, white, as a PNG (row 0 the top)
function png2x2() {
	const crc = buf => {
		let crc = 0xffffffff;
		for (const b of buf) {
			let c = (crc ^ b) & 0xff;
			for (let k = 0; k < 8; k++)
				c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
			crc = (crc >>> 8) ^ c;
		}
		return (crc ^ 0xffffffff) >>> 0;
	};
	const chunk = (type, data) => {
		const len = Buffer.alloc(4), sum = Buffer.alloc(4), body = Buffer.concat([Buffer.from(type), data]);
		len.writeUInt32BE(data.length);
		sum.writeUInt32BE(crc(body));
		return Buffer.concat([len, body, sum]);
	};
	const ihdr = Buffer.from([0, 0, 0, 2, 0, 0, 0, 2, 8, 6, 0, 0, 0]);
	const rows = Buffer.from([0, 255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 0, 255, 255, 255, 255, 255, 255]);
	return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]));
}

(async () => {
	const placed = [];		// the edits the page sent: instances given new transforms
	let ready;
	const readyPromise = new Promise(r => ready = r);
	// the extension's side: the shaders assembled as MeshViewer's getShaders does
	const view = await openPage({script: 'meshEditor.js', width: W, height: H, problems: m => check(false, m), host: (m, reply) => {
		if (m.command === 'getShaders')
			return reply({vert: asset('mesh.vert'), frag: asset('mesh.frag'), beadVert: asset('bead.vert'), beadFrag: asset('bead.frag'), solidVert: asset('solid.vert'), solidFrag: asset('solid.frag'), floorVert: asset('sdf.vert'), floorFrag: asset('meshfloor.frag')});
		if (m.command === 'getGlyphs')
			return reply(undefined);
		if (m.command === 'place')
			placed.push(m);
		if (m.command === 'ready')
			ready();
		else if (m.command === 'error')
			check(false, `the page reported: ${m.message}`);
	}});
	try {
		await readyPromise;
		// a new model keeps the camera, as a reload of the same file does; fit, as the toolbar's button does, to see it
		const show = async (model, format, name, fit = false) => {
			const message = {command: 'model', ...await renderData(await model, format)};		// (a reader's model may be on its way)
			await view.send(message);
			if (fit)
				await view.send({command: 'fitToWindow'});
			await pause(300);
			return {message, ...await view.shot(name), info: await view.info()};
		};

		for (const file of process.env.MESHVIEW_FILES?.split(':') ?? []) {
			const t0 = Date.now(), ext = path.extname(file).toLowerCase(), dir = path.dirname(file);
			const model = await meshes.formatOf(ext).read(new Uint8Array(fs.readFileSync(file)), {file: n => fs.existsSync(path.resolve(dir, n)) ? new Uint8Array(fs.readFileSync(path.resolve(dir, n))) : undefined});
			const t1 = Date.now();
			const {message, info} = await show(model, ext, path.basename(file), true);
			const bytes = message.meshes.reduce((n, m) => n + [m.positions, m.colors, m.faces, m.normals, m.uvs, m.lines, m.beads?.ends, m.beads?.sizes, m.beads?.colors].reduce((k, a) => k + (a?.byteLength ?? 0), 0), 0);
			console.log(`${path.basename(file)}: read ${t1 - t0} ms, prepared and drawn ${Date.now() - t1} ms, ${(bytes / 1e6).toFixed(1)} MB sent; ${info}`);
		}
		if (process.env.MESHVIEW_FILES)
			return;

		//--- a red cube, its faces coloured by the file ---------------------------------------------------------
		{
			const P = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]].map(p => p.map(v => v * 10));
			const F = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]];
			const off = `OFF\n8 6 0\n${P.map(p => p.join(' ')).join('\n')}\n${F.map(f => `4 ${f.join(' ')} 255 0 0`).join('\n')}\n`;
			const {at, width, height, info, count} = await show(meshes.OFF.read(encode(off)), '.off', 'cube');
			const [r, g, b] = at(width >> 1, height >> 1);
			check(r > 120 && g < 60 && b < 60, `the cube's middle should be lit red, not ${[r, g, b]}`);
			const corner = at(3, 3);
			check(corner[0] < 90 && Math.abs(corner[0] - corner[2]) < 40, `the top corner should be background, not ${corner}`);
			check(/OFF · 1 mesh · 12 triangles/.test(info), `info: ${info}`);
			const tip = await view.tooltipAt(W / 2, H / 2);
			check(/face \d/.test(tip) && /rgb\(255, 0, 0\)/.test(tip), `the tooltip should say the face and its colour: ${JSON.stringify(tip)}`);
			// the floor, below and around the cube, is drawn: somewhere along the bottom is floor-grey, not background
			const lower = [...Array(20)].map((_, i) => at(Math.round(width * (i + 0.5) / 20), height - 20));
			check(lower.some(([r, g, b]) => r > 40 && Math.abs(r - g) < 25 && Math.abs(g - b) < 30), `the floor should show near the bottom: ${JSON.stringify(lower.slice(0, 5))}`);

			// the camera: zooming in on the cube makes more of the picture red, and turning moves where it is
			const red = ([r, g, b]) => r > 100 && g < 60 && b < 60;
			const before = count(red);
			await view.zoom(W / 2, H / 2, 60);		// the wheel toward you (positive) closes in
			const zoomed = await view.shot('cube-zoomed');
			check(zoomed.count(red) > before * 1.5, `zooming in should enlarge the cube: ${before} red pixels, then ${zoomed.count(red)}`);
			await view.turn(W / 2, H / 2, 120, 0);
			const turned = await view.shot('cube-turned');
			const samples = [...Array(15)].flatMap((_, i) => [...Array(12)].map((_, j) => [Math.round(W * (i + 0.5) / 15), Math.round(H * (j + 0.5) / 12)]));
			const moved = samples.filter(([x, y]) => red(zoomed.at(x, y)) !== red(turned.at(x, y))).length;
			check(moved > 5, `turning should change the picture: ${moved} of ${samples.length} samples changed`);
			console.log(`red cube: middle ${[r, g, b]}, tooltip ${JSON.stringify(tip.split('\n')[2])}; zoom ${before} -> ${zoomed.count(red)} red pixels, turn changed ${moved} samples`);
		}

		//--- a textured quad: an OBJ, its .mtl and its PNG read through the file callback ------------------------
		{
			const files = {'q.mtl': encode('newmtl t\nKd 1 1 1\nmap_Kd t.png\n'), 't.png': png2x2()};
			const obj = 'mtllib q.mtl\nv -10 -10 0\nv 10 -10 0\nv 10 10 0\nv -10 10 0\nvt 0 0\nvt 1 0\nvt 1 1\nvt 0 1\nusemtl t\nf 1/1 2/2 3/3 4/4\n';
			const {message} = await show(meshes.OBJ.read(encode(obj), {file: n => files[n]}), '.obj', 'quad', true);
			check(message.textures.length === 1 && message.textures[0]?.width === 2, `the texture should be decoded: ${JSON.stringify(message.warnings)}`);
			check(message.meshes[0].runs[0].texture === 0, 'the quad should be one textured run');
			await view.page.keyboard.press('u');		// OBJ is y up by default; this quad lies in z = 0, so stand it z up
			await view.page.keyboard.press('g');		// and without the floor, which it lies in
			await pause(300);
			// which way up (three corners fix it: a flip or a mirror changes one): v runs up the image, so the image's top
			// row (red, green) is at y > 0 and its bottom (blue, white) at y < 0. Points of the quad are found by the
			// picker, which says where each is and its colour there.
			const seen = {};
			for (let i = 1; i < 16; i++)
				for (let j = 1; j < 12; j++) {
					const tip = await view.tooltipAt(W * i / 16, H * j / 12, 40);
					const m = /^\((-?[\d.]+), (-?[\d.]+), [^)]*\)[\s\S]*rgb\((\d+), (\d+), (\d+)\)/.exec(tip);
					if (!m)
						continue;
					const [x, y, ...c] = m.slice(1).map(Number);
					// near a corner a texel's own colour dominates what linear filtering blends in from its neighbours
					if (Math.abs(x) > 6 && Math.abs(y) > 6)
						seen[`${y > 0 ? 'top' : 'bottom'} ${x > 0 ? 'right' : 'left'}`] = Math.min(...c) > 170 ? 'white' : ['red', 'green', 'blue'][c.indexOf(Math.max(...c))];
				}
			const expect = {'top left': 'red', 'top right': 'green', 'bottom left': 'blue', 'bottom right': 'white'};
			check(Object.keys(seen).length >= 3 && Object.entries(seen).every(([k, c]) => expect[k] === c), `the texture should be the right way up: ${JSON.stringify(seen)}`);
			await view.page.keyboard.press('g');
			console.log(`textured quad: ${JSON.stringify(seen)}`);
		}

		//--- a block inserted twice, from a DXF: one mesh, two instances ------------------------------------------
		{
			const pt = (n, [x, y, z]) => [10 + n, x, 20 + n, y, 30 + n, z];
			const face = corners => [0, '3DFACE', 8, '0', 62, 3, ...corners.flatMap((c, i) => pt(i, c))];
			const box = [[[0, 0, 0], [5, 0, 0], [5, 5, 0], [0, 5, 0]], [[0, 0, 0], [5, 0, 0], [5, 0, 5], [0, 0, 5]], [[0, 0, 0], [0, 5, 0], [0, 5, 5], [0, 0, 5]]];
			const dxf = [
				0, 'SECTION', 2, 'BLOCKS', 0, 'BLOCK', 8, '0', 2, 'b', 70, 0, ...pt(0, [0, 0, 0]), ...box.flatMap(face), 0, 'ENDBLK', 0, 'ENDSEC',
				0, 'SECTION', 2, 'ENTITIES',
				0, 'INSERT', 8, '0', 2, 'b', ...pt(0, [-10, 0, 0]), 0, 'INSERT', 8, '0', 2, 'b', ...pt(0, [10, 0, 0]),
				0, 'ENDSEC', 0, 'EOF',
			].join('\n');
			const {message, at, width, height, info} = await show(meshes.DXF.read(encode(dxf)), '.dxf', 'inserts', true);
			check(message.meshes.filter(m => m.faces.length).length === 1 && message.instances.filter(i => message.meshes[i.mesh].faces.length).length === 2, `one block mesh placed twice: ${info}`);
			// both copies drawn green: the left and right halves each have green in them
			const greenIn = (x0, x1) => [...Array(40)].some((_, i) => [...Array(30)].some((_, j) => {
				const [r, g, b] = at(Math.round(x0 + (x1 - x0) * i / 40), Math.round(height * j / 30));
				return g > 1.6 * r && g > 1.6 * b;
			}));
			check(greenIn(0, width / 2) && greenIn(width / 2, width), 'both inserts should be drawn');
			console.log(`DXF: ${info}`);

			//--- choosing the right-hand copy and moving it: by dragging it, then by the handle's Z arrow; Escape gives a drag up ---
			const page = view.page, green = ([r, g, b]) => g > 1.6 * r && g > 1.6 * b;
			let spot;
			for (let x = width - 1; x > width / 2 && !spot; x--)
				for (let y = 0; y < height && !spot; y++)
					if (green(at(x, y)) && green(at(x - 3, y)) && green(at(x - 6, y)))
						spot = {x: x - 3, y};
			const instanceAt = async (x, y) => Number(/\(([^)]*)\)/.exec(await view.tooltipAt(x, y))?.[1].split(',')[0]) > 0 ? 1 : 0;		// (by which side of x = 0 it is)
			const right = message.instances.findIndex(i => i.transform.w.x > 0);
			check(spot && await instanceAt(spot.x, spot.y) === 1, `a spot on the right-hand copy: ${JSON.stringify(spot)}`);
			await page.mouse.click(spot.x, spot.y);
			await pause(300);
			const chosen = await view.shot('inserts-chosen');
			check(/1 chosen/.test(await view.info()), `a click should choose the copy: ${await view.info()}`);
			const [r0] = at(spot.x, spot.y), [r1] = chosen.at(spot.x, spot.y);
			check(r1 > r0 + 20, `the chosen copy should be tinted: red ${r0} -> ${r1}`);

			const drag = async (from, to, escape = false) => {
				await page.mouse.move(from.x, from.y);
				await page.mouse.down();
				for (let i = 1; i <= 6; i++) {
					await page.mouse.move(from.x + (to.x - from.x) * i / 6, from.y + (to.y - from.y) * i / 6);
					if (escape && i === 4)
						await page.keyboard.press('Escape');
				}
				await page.mouse.up();
				await pause(300);
			};
			// across the floor: its height stays, it goes right, the other copy stays put
			await drag(spot, {x: spot.x + 30, y: spot.y});
			const moved = placed.at(-1), t = moved?.placements[0]?.transform;
			check(placed.length === 1 && moved.label === 'Move' && moved.placements.length === 1 && moved.placements[0].instance === right, `one move of the right copy: ${JSON.stringify(placed)}`);
			check(t && t[9] > 10.5 && Math.abs(t[11]) < 1e-6, `it should move right across the floor, not up: ${t?.slice(9)}`);

			// a drag given up with Escape sends nothing
			await drag(spot, {x: spot.x + 40, y: spot.y + 20}, true);
			check(placed.length === 1, `a drag given up should send nothing: ${placed.length} edits`);

			// the handle's middle is the bright dot (away from the corner's axes, whose letters are white too), and its Z arrow the blue
			// above it: dragged further along itself, it raises the copy
			const middle = shot => {
				let dot, best = 0;
				for (let y = 0; y < height; y++)
					for (let x = 0; x < width; x++) {
						const [r, g, b] = shot.at(x, y), v = Math.min(r, g, b);
						if (v > 225 && v > best && !(x > width - 90 && y < 90))
							best = v, dot = {x, y};
					}
				return dot;
			};
			let shot = await view.shot('inserts-handle'), dot = middle(shot);
			let arrow, far = 0;
			for (let y = dot ? dot.y - 60 : 0; dot && y < dot.y - 20; y++)
				for (let x = dot.x - 40; x <= dot.x + 40; x++) {
					const [r, g, b] = shot.at(x, y), d = Math.hypot(x - dot.x, y - dot.y);
					if (Math.abs(r - 83) < 30 && Math.abs(g - 155) < 30 && b > 215 && d > 30 && d < 60 && d > far)
						far = d, arrow = {x, y};
				}
			check(arrow, `the handle's Z arrow should be above its middle: dot ${JSON.stringify(dot)}`);
			if (arrow) {
				const along = {x: (arrow.x - dot.x) / far, y: (arrow.y - dot.y) / far};
				await drag(arrow, {x: arrow.x + along.x * 30, y: arrow.y + along.y * 30});
				const raised = placed.at(-1).placements[0]?.transform;
				check(placed.length === 2 && raised && raised[11] > 0.5 && Math.abs(raised[9] - t[9]) < 1e-6, `the Z arrow should raise it, and only that: ${raised?.slice(9)}`);
			}

			// undone, as the extension sends back the transforms it had: drawn where it was
			await view.send({command: 'placements', transforms: message.instances.map(i => [i.transform.x, i.transform.y, i.transform.z, i.transform.w].flatMap(c => [c.x, c.y, c.z]))});
			await pause(300);
			// (the same picture as when it was chosen, but for the handle's part the pointer is over)
			await page.mouse.move(5, height - 40);
			await pause(300);
			const undone = await view.shot('inserts-undone');
			let differ = 0;
			for (let y = 0; y < height; y++)
				for (let x = 0; x < width; x++)
					differ += chosen.at(x, y).reduce((d, v, i) => d + Math.abs(v - undone.at(x, y)[i]), 0) > 60 ? 1 : 0;
			check(differ < width * height * 0.01, `undone, the copy should be drawn where it was: ${differ} pixels differ`);

			// the Z ring (the blue round it, its near half below the middle) dragged round: a turn about Z, about the middle of the copy
			shot = undone;
			dot = middle(shot);
			let ring;
			for (let y = dot ? dot.y + 20 : height; y < height; y++)
				for (let x = 0; x < width; x++) {
					const [r, g, b] = shot.at(x, y), d = Math.hypot(x - dot.x, y - dot.y);
					// (away from the other rings, which cross it)
					const clear = () => [...Array(21)].every((_, i) => [...Array(21)].every((_, j) => {
						const [r, g, b] = shot.at(Math.min(width - 1, Math.max(0, x + i - 10)), Math.min(height - 1, Math.max(0, y + j - 10)));
						return !(g > 120 && g > r + 40 && g > b + 40) && !(r > 150 && r > g + 60 && r > b + 60);
					}));
					if (!ring && Math.abs(r - 83) < 30 && Math.abs(g - 155) < 30 && b > 215 && d > 90 && d < 150 && clear())
						ring = {x, y, d};
				}
			check(ring, 'the Z ring should be below the middle of the handle');
			if (ring) {
				const n = placed.length, tangent = {x: -(ring.y - dot.y) / ring.d, y: (ring.x - dot.x) / ring.d};
				await drag(ring, {x: ring.x + tangent.x * 40, y: ring.y + tangent.y * 40});
				const turn = placed.at(-1), m = turn?.placements[0]?.transform;
				const centre = m && [0, 1, 2].map(k => m[k] * 2.5 + m[3 + k] * 2.5 + m[6 + k] * 2.5 + m[9 + k]);
				check(placed.length === n + 1 && turn.label === 'Rotate' && Math.abs(m[1]) > 0.05 && Math.abs(m[2]) < 1e-6 && Math.abs(m[8] - 1) < 1e-6 && Math.abs(Math.hypot(m[0], m[1]) - 1) < 1e-6,
					`the Z ring should turn the copy about Z: ${JSON.stringify(m)}`);
				check(centre && Math.hypot(centre[0] - 12.5, centre[1] - 2.5, centre[2] - 2.5) < 1e-4, `turned about its middle, which stays at (12.5, 2.5, 2.5): ${centre}`);
			}
			await page.keyboard.press('Escape');
			await pause(100);
			check(!/chosen/.test(await view.info()), `Escape should choose none: ${await view.info()}`);
			console.log(`choose and move: tinted red ${r0} -> ${r1}, moved to x ${t?.[9].toFixed(2)}, raised ${placed[1]?.placements[0].transform[11].toFixed(2)}, turned ${(Math.atan2(placed[2]?.placements[0].transform[1], placed[2]?.placements[0].transform[0]) * 180 / Math.PI).toFixed(1)}°`);
		}

		//--- G-code: three layers of top infill zigzagging over a square, each move drawn as its bead in the feature's colour ---
		{
			const zigzag = z => [';LAYER_CHANGE', `G1 Z${z}`, 'G1 X0 Y0', ...[...Array(25)].flatMap((_, i) => [`G1 X${i % 2 ? 0 : 10} Y${i * 0.4} E0.5`, `G1 Y${(i + 1) * 0.4} E0.02`])];
			const gcode = ['G28', 'M83', ';TYPE:Top solid infill', ';WIDTH:0.45', ';HEIGHT:0.2', ...zigzag(0.2), ...zigzag(0.4), ...zigzag(0.6)].join('\n');
			const {at, width, height, info} = await show(meshes.GCode.read(encode(gcode)), '.gcode', 'gcode', true);
			const [r, g, b] = at(width >> 1, height >> 1);
			check(r > 1.6 * g && r > 1.6 * b, `the middle should be top infill red, not ${[r, g, b]}`);
			check(/GCODE · 1 mesh · 150 extruded moves/.test(info) && /line segments/.test(info) && /millimeter/.test(info), `info: ${info}`);
			const tip = await view.tooltipAt(W / 2, H / 2);
			check(/move \d+: material Top solid infill/.test(tip) && /layer 3/.test(tip), `the tooltip should say the move, its feature and the top layer: ${JSON.stringify(tip)}`);
			// the top layer's beads are 0.4 to 0.6 high, rounded, so what is seen from above is within them
			const z = Number(/^\(([^)]*)\)/.exec(tip)?.[1].split(',')[2]);
			check(z > 0.4 && z <= 0.6 + 1e-4, `the bead under the cursor should be in the top layer: z ${z}`);
			console.log(`G-code: ${info}`);

			// the drawing sequence: playing draws the print from its first move, so after a moment less of it is red than when all is drawn
			const reds = async () => {
				const {at} = await view.shot('gcode-seq');
				let n = 0;
				for (let y = 0; y < height; y += 4)
					for (let x = 0; x < width; x += 4) {
						const [r, g, b] = at(x, y);
						n += r > 1.6 * g && r > 1.6 * b ? 1 : 0;
					}
				return n;
			};
			const all = await reds();
			await view.page.mouse.click(40, H - 40, {button: 'right'});
			await pause(500);
			await view.page.click('.cascade-button[data-id=sequence]');
			await pause(300);
			await view.page.click('.cascade-button[data-id=sequence-play]');
			await pause(1500);
			await view.page.click('.cascade-button[data-id=sequence-play]');
			await pause(300);
			const part = await reds();
			check(all > 0 && part < all * 0.6 && part > 0, `a print being drawn should show part of its beads: ${part} of ${all} red samples`);
			console.log(`drawing sequence: ${part} of ${all} red samples after 1.5 s of play`);
		}
	} finally {
		await view.close();
	}
	console.log(bad ? `${bad} FAILED` : 'ok: the mesh viewer draws colours, textures and instances, over the floor, says what is under the cursor, and moves');
	process.exit(bad ? 1 : 0);
})().catch(e => {
	console.error(e);
	process.exit(1);
});
