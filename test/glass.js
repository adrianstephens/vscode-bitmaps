// The path a ray takes through a transparent medium, and the speckles it must not produce.
//
// A slab has a closed-form answer to test against: the ray that comes out of a parallel-sided slab is parallel to the
// one that went in, only displaced sideways. With a colourless medium (no absorption) and nothing else in the scene,
// what the transmitted ray sees is therefore exactly the background in the *incident* direction, at every angle.
//
// A sphere has a weaker but still decisive invariant: with a colourless sphere and nothing else in the scene,
// everything coming through must be a *background* colour -- the two wash colours mixed, nothing else. A march that
// loses the ray and re-hits the glass returns the surface's own shading instead, which is not on that line. That is
// the speckle, and it is why the sweep goes out to the silhouette: a flat face never makes a refracted ray graze.
//
// Both probes call the template's own throughMedium, trace and normalAt, with the three uniforms the harness cannot
// set substituted for the scene's own box. Each scene needs its own substitution: sharing one leaves trace() testing
// hits against another model's box, which silently makes it find nothing and the test check nothing.
const { makeMap } = require('./glsl.js');
const { evaluate } = require('./scadhost.js');
const { emitGlsl, SDF } = require('../out/src/scad/sdf.js');
const bounds3 = s => new SDF(s).bounds();

let bad = 0;
const check = (ok, msg) => { if (!ok) { console.log(`   FAIL: ${msg}`); bad++; } };

// (the template as the page has it, the floor's functions in it)
const TEMPLATE = require('./pagehost.js').asset('sdf.frag');
// a function of the template: where it is defined (a type and its name at the start of a line), not where it is called
function fromTemplate(name) {
	const def = new RegExp(`^\\w+\\s+${name}\\(`, 'm').exec(TEMPLATE);
	const at = def ? def.index + def[0].length - name.length - 1 : -1;
	if (at < 0)
		throw new Error(`${name} is not in the template`);
	const start = TEMPLATE.lastIndexOf('\n', TEMPLATE.lastIndexOf('\n', at) - 1) + 1;
	let depth = 0, i = TEMPLATE.indexOf('{', at);
	for (; i < TEMPLATE.length; i++) {
		if (TEMPLATE[i] === '{') depth++;
		else if (TEMPLATE[i] === '}' && --depth === 0) break;
	}
	return TEMPLATE.slice(start, i + 1);
}

// build the scene, and a probe function of (eps, scale) that the glass path is called from
function scene(src, probe) {
	const { sdf } = evaluate(src, 'glass.js');
	const g = emitGlsl(sdf);
	const box = bounds3(sdf);
	const half = (['x', 'y', 'z']).map(c => (box.max[c] - box.min[c]) / 2);
	const centre = (['x', 'y', 'z']).map(c => (box.max[c] + box.min[c]) / 2);
	const scale = Math.max(...half);
	const eps = scale * 2e-4;
	const v3 = (v) => `vec3(${v.map(x => x.toFixed(9)).join(', ')})`;
	// the floor is off here -- u_floorOn of 0 -- so this stays a test of the glass path alone; how a bent ray sees
	// the floor is the floor test's business
	const template = ['effort', 'keyTowards', 'fillTowards', 'diffuseLight', 'mediumDist', 'normalAt', 'trace', 'background', 'fresnel', 'localLight', 'floorShade', 'seenAt', 'throughMedium']
		.map(fromTemplate).join('\n')
		.replace(/u_basis/g, 'mat3(1.0)')
		.replace(/u_floorOn/g, '0.0')
		.replace(/u_debug/g, '0.0')
		.replace(/u_effort/g, '0.0')
		// (the lights as the page gives them: lights.glsl)
		.replace(/u_keyLight/g, 'vec4(-0.4, 0.6, 0.7, 1.0)')
		.replace(/u_fillLight/g, 'vec4(0.7, -0.2, 0.5, 0.35)')
		.replace(/u_ambient/g, '0.25')
		.replace(/u_center/g, v3(centre))
		.replace(/u_half/g, v3(half));
	// (and the template's globals, which its functions keep what they find in; and the room's picture as the page has it, none)
	const code = ['int g_steps = 0;', 'vec3 g_hit = vec3(0.0);', 'vec3 g_normal = vec3(0.0);', 'vec3 roomOr(vec3 wash, vec3 at, vec3 dir, float rough) { return wash; }', fromTemplate('opMedia'), fromTemplate('opMediaOver'), ...g.helpers, 'vec2 map(vec3 p) {', ...g.body, '\treturn d;', '}',
		template, probe(eps.toFixed(9), scale.toFixed(9))].join('\n');
	return {probe: makeMap(code, 'probe'), eps, scale, half};
}

//--- a slab, against the closed form ---------------------------------------------------------------------
{
	// 40 x 40 across, 10 thick, centred, colourless, with the entry on the +z face and the ray tilted by p.x
	const slab = scene('color("white", 0.0, $ior = 1.5) linear_extrude(height = 10, center = true) square([40, 40], center = true);',
		(eps, scale) => ['vec2 probe(vec3 p) {',
			'\tvec3 rd = normalize(vec3(p.x, 0.0, -p.y));',			// p.x is sin(theta), p.y is cos(theta)
			'\tvec3 at = vec3(0.0, 0.0, p.z);',
			`\tvec3 c = throughMedium(at, vec3(0.0, 0.0, 1.0), rd, 1.5, matColor(1.0), ${eps}, ${scale}, false);`,
			'\treturn vec2(c.x, c.y);',
			'}'].join('\n'));
	const background = (dz) => [0.10, 0.11, 0.13].map((lo, i) => lo + ([0.22, 0.24, 0.28][i] - lo) * Math.min(1, Math.max(0, dz * 0.5 + 0.5)));
	let worst = 0, worstAt = null, jump = 0, jumpAt = null, previous = null, seen = 0;
	for (let deg = 0; deg <= 70; deg += 0.25) {
		const th = deg * Math.PI / 180;
		const c = slab.probe([Math.sin(th), Math.cos(th), slab.half[2]]);
		if (!Number.isFinite(c[0])) { check(false, `the transmitted ray is not finite at ${deg} degrees`); break; }
		seen++;
		const want = background(-Math.cos(th));
		if (Math.abs(c[0] - want[0]) > worst) { worst = Math.abs(c[0] - want[0]); worstAt = deg; }
		if (previous !== null && Math.abs(c[0] - previous) > jump) { jump = Math.abs(c[0] - previous); jumpAt = deg; }
		previous = c[0];
	}
	console.log(`a slab of glass at ${seen} angles: furthest from what a slab must show ${worst.toFixed(4)} at ${worstAt} degrees`);
	console.log(`  largest jump between neighbouring angles ${jump.toFixed(4)} at ${jumpAt} degrees`);
	check(worst < 0.02, `the transmitted ray does not see what is behind the slab (off by ${worst.toFixed(4)} at ${worstAt} degrees)`);
	check(jump < 0.01, `the transmission jumps by ${jump.toFixed(4)} at ${jumpAt} degrees, which is the acne`);
}

//--- a sphere, out to the silhouette ----------------------------------------------------------------------
{
	const R = 20;
	const sphere = scene('color("white", 0.0, $ior = 1.5) sphere(r = 20);', (eps, scale) => ['vec2 probe(vec3 p) {',
		'\tfloat b = p.x;',
		`\tvec3 at = vec3(0.0, b, sqrt(${(R * R).toFixed(9)} - b * b));`,		// an entry point on the +z side
		`\tvec3 rd = normalize(at - vec3(0.0, 0.0, ${(3 * R).toFixed(9)}));`,
		`\tvec3 c = throughMedium(at, normalize(at), rd, 1.5, matColor(1.0), ${eps}, ${scale}, false);`,
		'\treturn vec2(c.x, c.y);',
		'}'].join('\n'));
	// the wash runs from (0.10,0.11,0.13) to (0.22,0.24,0.28), so its red and green channels lie on a line
	const onLine = ([r, g]) => {
		const t = (r - 0.10) / 0.12;
		return t > -0.02 && t < 1.02 && Math.abs(g - (0.11 + 0.13 * t)) < 0.004;
	};
	let offLine = 0, worst = 0, worstAt = null, jump = 0, jumpAt = null, previous = null, seen = 0;
	for (let f = 0; f <= 0.995; f += 0.005) {
		const c = sphere.probe([f * R, 0, 0]);
		if (!Number.isFinite(c[0]) || !Number.isFinite(c[1])) { check(false, `the ray through the glass sphere is not finite at ${(f * 100).toFixed(1)}% of the radius`); break; }
		seen++;
		if (!onLine(c)) {
			offLine++;
			if (Math.abs(c[0] - c[1]) > worst) { worst = Math.abs(c[0] - c[1]); worstAt = f; }
		}
		if (previous !== null && f < 0.9) {
			const d = Math.abs(c[0] - previous[0]) + Math.abs(c[1] - previous[1]);
			if (d > jump) { jump = d; jumpAt = f; }
		}
		previous = c;
	}
	console.log(`a glass sphere at ${seen} points across its radius: ${offLine} do not show the background`);
	if (worstAt !== null)
		console.log(`  furthest off it at ${(worstAt * 100).toFixed(1)}% of the radius; largest jump inside 90% of it ${jump.toFixed(4)}`);
	check(offLine === 0, `${offLine} points through the glass sphere show something other than what is behind it, by up to ${worst.toFixed(3)}`);
	check(jump < 0.02, `the transmitted colour jumps by ${jump.toFixed(4)} between neighbouring points at ${(jumpAt * 100).toFixed(1)}% of the radius, which is the acne`);
}

//--- media that touch: water in a glass, and something opaque in the water --------------------------------
// Everything is about the origin and the rays are parallel, coming down -z at b from the axis, so Snell's law gives where each goes: at
// each sphere b = n r sin(angle) on both sides of it. What comes out, and so the background it sees, is turned by twice what the
// surfaces it crosses going in turn it; and a ball of radius r in the water is seen out to b = n r, right to its edge.
{
	const R = 20, INNER = 17, BALL = 6, GLASS = 1.5, WATER = 1.33;
	const glass = `color([1, 1, 1, 0], $ior = ${GLASS})`, water = `color([1, 1, 1, 0], $ior = ${WATER})`, red = 'color([1, 0, 0], $specular = 0)';
	const shell = `${glass} difference() { sphere(r = ${R}); sphere(r = ${INNER}); }`;
	const probe = (eps, scale) => ['vec2 probe(vec3 p) {',
		`\tvec3 at = vec3(p.x, 0.0, sqrt(${(R * R).toFixed(9)} - p.x * p.x));`,
		`\tvec3 c = throughMedium(at, normalize(at), vec3(0.0, 0.0, -1.0), p.y, vec3(1.0), ${eps}, ${scale}, false);`,
		'\treturn vec2(c.x, c.y);',
		'}'].join('\n');
	const bend = (b, r, n1, n2) => Math.asin(b / (n1 * r)) - Math.asin(b / (n2 * r));
	const seen = turn => 0.10 + 0.12 * (0.5 - 0.5 * Math.cos(turn));
	const full = b => seen(2 * (bend(b, R, 1, GLASS) + bend(b, INNER, GLASS, WATER)));
	const isRed = ([r, g]) => r > 2 * g;

	// out to where the ray still gets into the water; `want` is the red the background has there
	const follows = (name, src, want, ior = GLASS) => {
		const s = scene(src, probe);
		let worst = 0, worstAt = 0;
		for (let b = 0.1; b < R * 0.98; b += 0.2) {
			const off = Math.abs(s.probe([b, ior, 0])[0] - want(b));
			if (!(off <= worst)) { worst = off; worstAt = b; }
		}
		console.log(`${name}: furthest from Snell's law ${worst.toFixed(4)}, at ${(worstAt / R * 100).toFixed(0)}% of the radius`);
		check(worst < 0.004, `${name}: a ray is not where Snell's law puts it`);
	};
	follows('water filling a glass, overlapping it', `${shell} ${water} sphere(r = ${(R + INNER) / 2});`, full);
	follows('water filling a glass exactly', `${shell} ${water} sphere(r = ${INNER});`, full);
	follows('water filling a glass, in frames of their own', `translate([1, 2, 3]) translate([-1, -2, -3]) { rotate([0, 0, 30]) ${shell} rotate([10, 0, 0]) ${water} sphere(r = ${INNER + 1}); }`, full);
	follows('water in two overlapping halves', `${shell} ${water} { intersection() { sphere(r = ${INNER + 1}); translate([-50, -50, -50]) cube([100, 100, 55]); } intersection() { sphere(r = ${INNER + 1}); translate([-50, -50, -5]) cube([100, 100, 55]); } }`, full);
	const solid = b => seen(2 * bend(b, R, 1, GLASS));
	follows('an intersection with another material', `intersection() { ${glass} sphere(r = ${R}); color([0, 1, 0]) cube(${3 * R}, center = true); }`, solid);

	// the ball, seen to its edge and no further, wherever it is written
	const ball = `${red} sphere(r = ${BALL});`, edge = WATER * BALL;
	for (const [name, src] of [
		['after the water', `${shell} ${water} sphere(r = ${INNER + 1}); ${ball}`],
		['before it', `${ball} ${shell} ${water} sphere(r = ${INNER + 1});`],
		['in one module with the water', `${shell} translate([0, 0, 0.0001]) { ${water} sphere(r = ${INNER + 1}); ${ball} }`],
		['in one module with the glass, after the water', `${water} sphere(r = ${INNER}); translate([0, 0, 0.0001]) { ${ball} ${shell} }`],
	]) {
		const s = scene(src, probe);
		let first = Infinity, last = -1, wrong = 0;
		for (let b = 0.05; b < INNER; b += 0.05) {
			const c = s.probe([b, GLASS, 0]);
			if (isRed(c)) last = b; else first = Math.min(first, b);
			if (!isRed(c) && b > edge + 0.1 && Math.abs(c[0] - full(b)) > 0.004) wrong++;
		}
		console.log(`a ball in the water, written ${name}: seen out to ${last.toFixed(2)}, which should be ${edge.toFixed(2)}`);
		check(Math.abs(last - edge) < 0.1 && first > last, `the ball is seen from ${first.toFixed(2)} to ${last.toFixed(2)}`);
		check(!wrong, `${wrong} rays past the ball are not where Snell's law puts them`);
	}

	// where nothing is transparent, or everything is one material, the materials are not kept apart
	for (const src of [`${red} sphere(r = 5); color("blue") cube(8);`, `${glass} { sphere(r = 5); cube(8); }`]) {
		const g = emitGlsl(evaluate(src, 'glass.js').sdf);
		check(![...g.helpers, ...g.body].join('\n').includes('opMedia'), `${src} pays for keeping its materials apart`);
	}
}

console.log(bad ? `${bad} FAILED` : 'ok: a ray crosses glass without losing itself, whether the surface is flat or curved');
process.exit(bad ? 1 : 0);
