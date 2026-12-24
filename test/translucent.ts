// $translucency: a diffusing plastic lit from behind, as a lithophane is. Drawn with the mesh viewer's real raymarcher (test/render.js)
// from straight above: a white plate in steps 1 to 3 mm thick, Backlit (the viewer's lights turned down, a light box behind), must glow
// as e^(-αt) of each step's thickness. Of the light on its front, what gets through leaves by the back, so a thin step sends back less
// of it, by the same e^(-αt): above an opaque plate's steps, the translucent one's are e^(-αt) of the light behind less the light in
// front. Not Backlit that is white plastic, thicker steps a little brighter; not translucent, the steps all look the same. And only a
// model with something translucent in it pays for the thickness march. Over a room (the native headset viewer's picture of it,
// environment.glsl), the light is the room's: a lamp behind the plate shines through it as e^(-αt), as bright as the room's picture says
// (twice the exposure, twice the light); a lamp in front of it does not, and the thin steps are the darker.
// Run: npx tsc -b, then npx ts-node -T test/translucent.ts
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { evaluate } = require('./scadhost.js');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { render, close, roomCube } = require('./render.js');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { lightUniforms } = require('./pagehost.js');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { emitGlsl } = require('../out/src/scad/sdf.js');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const bitmaps = require('@isopodlabs/binary_bitmaps');

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

const ALPHA = 0.78, STEPS = [1, 1.5, 2, 2.5, 3], W = 64, H = 64;
const plate = (material: string) => `${material} for (i = [0 : ${STEPS.length - 1}]) translate([i * 10, 0, 0]) cube([10, 10, ${STEPS[0]} + i * ${STEPS[1] - STEPS[0]}]);`;

// the lights Backlit, as webview/meshEditor.ts's lightUniforms has them
const BACKLIT = lightUniforms(0.15, 1.4);

// each step's brightness in the middle of its top, linear (the shader writes lit^(1/2.2)): looked at from straight above it, as the
// thickness is measured along the ray (refracted) and an oblique one crosses more
async function steps(material: string, backlit: boolean, extra: {room?: unknown, uniforms?: Record<string, unknown>} = {}) {
	const {sdf} = evaluate(plate(material), 'translucent.scad');
	const out: number[] = [];
	for (const [i, t] of STEPS.entries()) {
		const got = await render(sdf, {width: W, height: H, frames: 1, at: [i * 10 + 5, 5, t], room: extra.room, uniforms: {...(backlit ? BACKLIT : {}), u_floorOn: 0, ...extra.uniforms}});
		if (got.error)
			throw new Error(got.error);
		const image = await (await bitmaps.PNG.load(new Uint8Array(Buffer.from(got.png.split(',')[1], 'base64')))).getPixels({plane: 'RGBA'});
		out.push((image.pixels[(H / 2 * image.width + W / 2) * 4 + 1] / 255) ** (1 / 0.4545));
	}
	return out;
}

(async () => {
	try {
		const translucent = `color("white", $translucency = ${ALPHA})`;

		check(emitGlsl(evaluate(plate(translucent), 't.scad').sdf).helpers.join('\n').includes('#define TRANSLUCENT'), 'a translucent model asks for the thickness march');
		check(!emitGlsl(evaluate(plate('color("white")'), 't.scad').sdf).helpers.join('\n').includes('TRANSLUCENT'), 'an opaque one does not');
		check(emitGlsl(evaluate(`$translucency = ${ALPHA}; cube(1);`, 't.scad').sdf).helpers.join('\n').includes('#define TRANSLUCENT'), 'the $ variable for a whole scope does as color()\'s argument');

		// the same white plate, opaque: only the room's dim front light, which the translucent one has under its glow
		const opaque = await steps('color("white")', true);
		const room = opaque[0];
		check(Math.max(...opaque) - Math.min(...opaque) < 0.01 && room < 0.3, `backlit, an opaque plate's steps look alike and dim (${opaque.map(l => l.toFixed(3)).join(' ')})`);

		const lit = await steps(translucent, true), glow = lit.map(l => l - room);
		const alphas = glow.slice(1).map((g, i) => Math.log(glow[i] / g) / (STEPS[i + 1] - STEPS[i]));
		const overall = Math.log(glow[0] / glow[glow.length - 1]) / (STEPS[STEPS.length - 1] - STEPS[0]);
		console.log(`     backlit steps ${lit.map(l => l.toFixed(3)).join(' ')}; α from each ${alphas.map(a => a.toFixed(3)).join(' ')}, overall ${overall.toFixed(3)}`);
		check(glow.every((g, i) => !i || g < glow[i - 1]), 'backlit, each thicker step is darker');
		check(alphas.every(a => Math.abs(a - ALPHA) < 0.1 * ALPHA) && Math.abs(overall - ALPHA) < 0.03 * ALPHA, `and the glow falls as e^(-${ALPHA}t)`);

		// not backlit: the viewer's lights in front and the dim background behind, white plastic whose thin steps are a little darker
		const plain = (await steps('color("white")', false))[0], front = await steps(translucent, false), lost = front.map(l => plain - l);
		const frontAlpha = Math.log(lost[0] / lost[lost.length - 1]) / (STEPS[STEPS.length - 1] - STEPS[0]);
		console.log(`     not backlit: steps ${front.map(l => l.toFixed(3)).join(' ')} (opaque ${plain.toFixed(3)}); α ${frontAlpha.toFixed(3)}`);
		check(front.every((l, i) => !i || l > front[i - 1]) && front.every(l => l > 0.5 * plain) && Math.abs(frontAlpha - ALPHA) < 0.1 * ALPHA,
			'not backlit, white plastic: each thinner step darker by e^(-αt), as what gets through goes out the back');

		// over a room: the plate (mm) in a room of metres, seen from above, so behind it is down (-z)
		const over = (light: (x: number, y: number, z: number) => number[], exposure = 1) => ({room: roomCube(light), uniforms: {
			u_envOn: 1, u_envExposure: exposure, u_envFrame: [0.001, 0, 0, 0, 0, 0.001, 0, 0, 0, 0, 0.001, 0, 0, 0, 0, 1],
		}});
		const LAMP = 1.2, DIM = 0.05;
		const behind = (_x: number, _y: number, z: number) => z < -0.5 ? [LAMP, LAMP, LAMP] : [DIM, DIM, DIM];
		// (a dimmer lamp in front, so the face it lights is not white: what comes through is then still seen)
		const before = (_x: number, _y: number, z: number) => z > 0.5 ? [0.4, 0.4, 0.4] : [DIM, DIM, DIM];
		// (each step is the same front light plus what comes through: the differences between steps are the light through alone)
		const fall = (l: number[]) => l.slice(0, -2).map((d, i) => Math.log((l[i] - l[i + 1]) / (l[i + 1] - l[i + 2])) / (STEPS[i + 1] - STEPS[i]));
		const roomLit = await steps(translucent, false, over(behind));
		const roomAlphas = fall(roomLit);
		console.log(`     a lamp behind: steps ${roomLit.map(l => l.toFixed(3)).join(' ')}; α ${roomAlphas.map(a => a.toFixed(3)).join(' ')}`);
		const overallRoom = Math.log((roomLit[0] - roomLit[2]) / (roomLit[2] - roomLit[4])) / (STEPS[2] - STEPS[0]);
		// (each step's α is from differences of differences of 8-bit pixels: only the overall one is close)
		check(roomLit.every((l, i) => !i || l < roomLit[i - 1]) && roomAlphas.every(a => Math.abs(a - ALPHA) < 0.25 * ALPHA)
			&& Math.abs(overallRoom - ALPHA) < 0.06 * ALPHA, `over the room, a lamp behind shines through as e^(-${ALPHA}t) (overall ${overallRoom.toFixed(3)})`);
		// (in front, the lamp lights the plate's face, the same on every step; only the dim room behind it comes through)
		// (in front, the lamp lights the plate's face; what of it gets through goes out the back, and only the dim room comes through)
		const lampFront = await steps(translucent, false, over(before));
		const overallFront = Math.log((lampFront[2] - lampFront[0]) / (lampFront[4] - lampFront[2])) / (STEPS[2] - STEPS[0]);
		check(lampFront.every((l, i) => !i || l > lampFront[i - 1]) && Math.abs(overallFront - ALPHA) < 0.15 * ALPHA,
			`a lamp in front does not shine through: the thin steps are the darker, by e^(-${ALPHA}t) (overall ${overallFront.toFixed(3)}; ${lampFront.map(l => l.toFixed(3)).join(' ')})`);
		const brighter = await steps(translucent, false, over(behind, 2));
		const ratios = brighter.map((l, i) => l / roomLit[i]);
		check(ratios.every(r => Math.abs(r - 2) < 0.1) || brighter.some(l => l > 0.99), `twice the exposure, twice the light (${ratios.map(r => r.toFixed(2)).join(' ')})`);
	} finally {
		await close();
	}
	console.log(bad ? `${bad} failed` : 'all ok');
	process.exit(bad ? 1 : 0);
})();
