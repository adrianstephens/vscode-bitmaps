const {openPage} = require('./pagehost');

// The bitmap editor's selection (webview/bitmap/bitmapSelection.ts) on its own, in the headless Chrome page (npx tsc -b first, then
// npx ts-node test/selection.ts): boxes combined (away from the corner of the picture too, where the box of the result is not the
// picture's), inverted and trimmed; polygons with soft edges and holes; a closed curve; outlines.

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

(async () => {
	const problems: string[] = [];
	const view = await openPage({modules: {S: 'bitmap/bitmapSelection.js', V: '@isopodlabs/maths/vector'}, problems: (m: string) => problems.push(m)});

	// each check made in the page: [passed, what]
	const results: [boolean, string][] = await view.evaluate(`() => {
		const {Selection} = S, {float2} = V;
		const out = [];
		const check = (ok, msg) => out.push([!!ok, msg]);
		const size = float2(30, 30);
		const sel = (l, t, r, b) => new Selection(float2.extent.fromSize(float2(l, t), float2(r - l, b - t)));
		// how much is selected, in whole pixels, of a 30 x 30 picture
		const total = s => { let n = 0; for (let y = 0; y < 30; y++) for (let x = 0; x < 30; x++) n += s ? s.at(x, y) : 0; return n / 255; };
		const box = s => s ? [s.min.x, s.min.y, s.max.x, s.max.y].join(',') : 'none';

		// combining, at the corner of the picture and away from it
		for (const [ox, oy] of [[0, 0], [7, 11]]) {
			const a = sel(ox, oy, ox + 10, oy + 10), b = sel(ox + 5, oy + 5, ox + 15, oy + 15);
			const add = Selection.combine(a, b, 'add'), sub = Selection.combine(a, b, 'subtract'), int = Selection.combine(a, b, 'intersect');
			const at = \`at \${ox},\${oy}\`;
			check(total(add) === 175 && add.at(ox, oy) === 255 && add.at(ox + 14, oy + 14) === 255 && add.at(ox + 14, oy) === 0, \`add \${at}: 100 + 100 - 25 (\${total(add)})\`);
			check(total(sub) === 75 && sub.at(ox, oy) === 255 && sub.at(ox + 7, oy + 7) === 0 && box(sub) === box(a), \`subtract \${at}: 100 - 25 (\${total(sub)}, \${box(sub)})\`);
			check(total(int) === 25 && int.at(ox + 7, oy + 7) === 255 && box(int) === [ox + 5, oy + 5, ox + 10, oy + 10].join(','), \`intersect \${at}: 25 (\${total(int)}, \${box(int)})\`);
		}
		{
			const a = sel(0, 0, 10, 10);
			check(Selection.combine(a, sel(20, 20, 25, 25), 'intersect') === undefined, 'intersect of apart is nothing');
			check(Selection.combine(a, sel(0, 0, 10, 10), 'subtract') === undefined, 'subtracting all of it is nothing');
			check(Selection.combine(a, undefined, 'replace') === undefined, 'replace by nothing deselects');
		}

		// inverting: all but it, in the smallest box that holds that
		{
			const inv = sel(3, 4, 13, 14).invert(size);
			check(total(inv) === 800 && inv.at(3, 4) === 0 && inv.at(2, 4) === 255 && box(inv) === '0,0,30,30', \`invert: 900 - 100 (\${total(inv)}, \${box(inv)})\`);
			check(sel(0, 0, 30, 30).invert(size) === undefined, 'inverting all of it is nothing');
			const corner = sel(0, 0, 30, 20).invert(size);
			check(box(corner) === '0,20,30,30' && total(corner) === 300, \`what is left is trimmed to its box (\${box(corner)})\`);
		}

		// polygons: the right area and soft edges; one with a hole (opposite winding) is hollow
		const ring = Selection.fromPolygons([
			[float2(2, 2), float2(22, 2), float2(22, 22), float2(2, 22)],
			[float2(8, 8), float2(8, 16), float2(16, 16), float2(16, 8)]], size);
		{
			const tri = Selection.fromPolygons([[float2(0, 0), float2(20, 0), float2(0, 20)]], size);
			check(Math.abs(total(tri) - 200) < 3, \`triangle area (\${total(tri)})\`);
			check(Math.abs(total(ring) - (400 - 64)) < 0.5 && ring.at(12, 12) === 0 && ring.at(4, 4) === 255, \`a ring has a hole (\${total(ring)})\`);
			const soft = Selection.fromPolygons([[float2(0, 0), float2(10.5, 0), float2(10.5, 10), float2(0, 10)]], size);
			check(soft.at(5, 5) === 255 && Math.abs(soft.at(10, 5) - 128) <= 2 && soft.at(11, 5) === 0, \`a pixel half inside is half selected (\${soft.at(10, 5)})\`);
		}

		// a curve of beziers (a circle of four cubics) is a disc
		{
			const k = 0.5523 * 10, cv = (x, y, flags) => ({x, y, flags});
			const circle = [cv(20, 10, 0), cv(20, 10 + k, 3), cv(10 + k, 20, 3), cv(10, 20, 1), cv(10 - k, 20, 3), cv(0, 10 + k, 3), cv(0, 10, 1),
				cv(0, 10 - k, 3), cv(10 - k, 0, 3), cv(10, 0, 1), cv(10 + k, 0, 3), cv(20, 10 - k, 3)];
			const disc = Selection.curve(circle, size);
			check(disc && Math.abs(total(disc) - Math.PI * 100) < 4, \`a cubic circle is a disc (\${disc && total(disc)})\`);
		}

		// outlines: a box is one loop; a ring is two; an L (made by adding, away from the corner) is six corners
		{
			check(sel(1, 2, 4, 6).outline().length === 1, 'a box has one loop');
			check(ring.outline().length === 2, \`a ring has two loops (\${ring.outline().length})\`);
			const L = Selection.combine(sel(3, 3, 5, 9), sel(3, 7, 9, 9), 'add');
			check(L.outline().length === 1 && L.outline()[0].length === 6, \`an L has one loop of six corners (\${L.outline().map(l => l.length)})\`);
		}
		return out;
	}`);

	for (const [ok, msg] of results)
		check(ok, msg);
	check(!problems.length, `no problems (${problems.join('; ')})`);
	await view.close();
	console.log(bad ? `${bad} FAILED` : 'all ok');
	process.exit(bad ? 1 : 0);
})();
