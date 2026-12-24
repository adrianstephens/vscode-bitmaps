// The warps' carry() in GLSL against their at() in JS (common/transformbox.ts's MeshWarp): a bent patch (Warp), and every text warp style
// (layertext.ts's TextCarry) with distortions, set across and down the page. Each carry() is run on the real GPU over a grid of points of
// its box, one pixel each into a target of floats, and read back. And the pixels: an affine patch (which is exact) carries a picture as
// its matrix does, drawn by drawQuad (the layer program made with the patch's carry()) and made by meshWarp (textwarp's, on layer.vert too).
// Run: npx tsc -p webview, then npx ts-node test/carryglsl.ts
const {openPage} = require('./pagehost');

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

(async () => {
	const view = await openPage({programs: true, modules: {M: 'bitmap/modes.js', R: 'bitmap/raster.js', B: 'common/transformbox.js', t: 'bitmap/layers/layertext.js?internals', G: '@isopodlabs/maths/geometry', V: '@isopodlabs/maths/vector'}, problems: (m: string) => m.includes('willReadFrequently') || check(false, m)});
	const r = await view.evaluate(async () => {
		const {R, B, t, G, V} = window as any, {float2} = V, gl: WebGL2RenderingContext = R.canvas3d.gl;
		gl.getExtension('EXT_color_buffer_float');
		const N = 24;		// points a side

		// where carry() puts each point of a grid over the warp's box, and where at() does: the largest distance between them
		const compare = (warp: any) => {
			const vert = `#version 300 es
				precision highp float;
				in vec2 a_position;
				out vec3 v_q;
				#define CARRIED
				${warp.vs}
				void main() {
					v_q = carry(a_position);
					gl_Position = vec4((float(gl_VertexID % ${N}) + 0.5) / ${N}.0 * 2.0 - 1.0, (float(gl_VertexID / ${N}) + 0.5) / ${N}.0 * 2.0 - 1.0, 0.0, 1.0);
					gl_PointSize = 1.0;
				}`;
			const frag = '#version 300 es\nprecision highp float;\nin vec3 v_q;\nout vec4 colour;\nvoid main() { colour = vec4(v_q, 1.0); }';
			const program = R.canvas3d.createProgram(vert, frag, {size: 2, data: new Float32Array(6)});
			const points: any[] = [], {min, max} = warp.box;
			for (let j = 0; j < N; j++)
				for (let i = 0; i < N; i++)
					points.push(float2(min.x + (max.x - min.x) * i / (N - 1), min.y + (max.y - min.y) * j / (N - 1)));
			const target = R.canvas3d.createOffscreen(N, N, 'rgba32f');
			target.begin();
			gl.disable(gl.BLEND);
			program.use(warp.uniforms());
			const buffer = gl.createBuffer(), array = gl.createVertexArray();
			gl.bindVertexArray(array);
			gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
			gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(points.flatMap(p => [p.x, p.y])), gl.STATIC_DRAW);
			const at = gl.getAttribLocation(program.program, 'a_position');
			gl.enableVertexAttribArray(at);
			gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 0, 0);
			gl.drawArrays(gl.POINTS, 0, points.length);
			const got = new Float32Array(N * N * 4);
			gl.readPixels(0, 0, N, N, gl.RGBA, gl.FLOAT, got);
			gl.bindVertexArray(null);
			target.end();
			target.delete();
			let worst = 0, span = 0;
			points.forEach((p, k) => {
				const js = warp.at(p), w = got[k * 4 + 2];
				worst = Math.max(worst, Math.hypot(got[k * 4] / w - js.x, got[k * 4 + 1] / w - js.y));
				span = Math.max(span, Math.abs(js.x), Math.abs(js.y));
			});
			return {worst, span};
		};

		const out: Record<string, {worst: number, span: number}> = {};

		// a patch: a grid moved about
		const box = new float2.extent(float2(10, 20), float2(310, 220));
		const grid = B.Warp.grid(box).map((p: any, k: number) => p.add(float2(Math.sin(k * 1.7) * 40, Math.cos(k * 2.3) * 30)));
		const row = (k: number) => new G.bezier3(grid[k], grid[k + 1], grid[k + 2], grid[k + 3]);
		out.patch = compare(new B.Warp(box, new G.bezier3(row(0), row(4), row(8), row(12))));

		// each text style, bent each way, with distortions, across and down; through a turned and scaled transform, from a flat text
		// drawn 2 pixels to its unit
		const area = new float2.extent(float2(-40, -30), float2(260, 50));
		for (const style of t.WARP_STYLES)
			for (const bend of [60, -45])
				for (const down of [false, true]) {
					const spec = {transform: [1.2, 0.3, -0.25, 1.1, 400, 300], warp: {style, bend, horizontal: 20, vertical: -15, down}};
					out[`${style} ${bend}${down ? ' down' : ''}`] = compare(new t.TextCarry(float2.extent.fromSize(float2(0, 0), area.size().scale(2)), spec, area, 2, float2(100, 50)));
				}
		// and with perspective (the divisor a point's transform has), alone and with a bend
		for (const [style, bend] of [['warpArc', 0], ['warpFlag', 40]])
			out[`perspective ${style} ${bend}`] = compare(new t.TextCarry(float2.extent.fromSize(float2(0, 0), area.size().scale(2)), {transform: [1.2, 0.3, -0.25, 1.1, 400, 300], perspective: [0.002, -0.0015], warp: {style, bend, horizontal: 0, vertical: 0, down: false}}, area, 2, float2(100, 50)));

		return {carry: out};
	});
	for (const [name, {worst, span}] of Object.entries(r.carry as Record<string, {worst: number, span: number}>))
		check(worst < 1e-4 * Math.max(1, span), `${name}: carry() is at() (${worst.toExponential(1)} apart, over ${span.toFixed(0)})`);
	await view.close?.();
	console.log(bad ? `${bad} failed` : 'all passed');
	process.exit(bad ? 1 : 0);
})();
