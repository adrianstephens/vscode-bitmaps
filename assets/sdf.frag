#version 300 es
#extension GL_GOOGLE_include_directive : enable	// for shader-validator only: readShader removes it
precision highp float;
// A .scad file's field in the mesh viewer, sphere traced. Each pixel's ray comes from u_unproject (as the floor's does, so a headset's
// eyes, which are off centre, and the picker's one-pixel window work alike); where it meets the surface the pixel takes that point's
// depth, so the meshes, solids and floor drawn with it hide it and are hidden by it, and where it meets nothing nothing is drawn.
// It is marched in its own frame, where its distances are true however it is placed: the camera's uniforms are given in that frame.
in vec2			v_ndc;
uniform vec3	u_center;	// the middle of the box the model is in
uniform vec3	u_half;		// and half its size
uniform vec3	u_origin;	// the camera, in the model's own units
uniform mat3	u_basis;	// camera right, up and back axes in the model's space
uniform mat4	u_viewProj;	// from the field's frame
uniform mat4	u_unproject;	// its inverse
uniform mat4	u_model;	// the field's frame to the view's world, where it is placed
uniform vec4	u_cut;		// the clip plane in the field's frame: dot(u_cut.xyz, p) + u_cut.w is how far p is behind it, in the view's units
uniform float	u_floorOn;	// whether a ray bent or reflected by the model sees the floor
uniform float	u_debug;	// 0 the picture, 1 the marching steps taken per pixel
uniform float	u_near;		// how far in front of the camera the clip plane is; 0 for none
uniform float	u_band;		// how thick, behind the plane, the glow where it cuts the surface is
uniform float	u_pick;		// as mesh.frag: 0 the picture; 1 position and instance; 2 the material (the field's "face"); 3 colour
uniform float	u_instance;
uniform float	u_plain;	// 1 to draw every material as the viewer's own (material 0)
uniform float	u_lightBox;	// the light of a box just behind the model, which shines through a translucent material (0 none)
uniform float	u_effort;	// how much of its full marching a ray may do (0: all of it, as the page has it; a headset gives less: see effort())
out vec4		fragColor;

// how much work the pixel cost: the marching steps taken
int				g_steps = 0;
vec3			g_hit = vec3(0.0);	// the point being shaded, for a colour that is a function of the point (see matColor)
vec3			g_normal = vec3(0.0);	// and the surface's normal there

#include "floor.glsl"
#include "sdflib.glsl"
#include "roomdepth.glsl"
#define ENVIRONMENT_LINEAR		// (the field is shaded in linear light, made a colour at the end)
#include "environment.glsl"
#include "lights.glsl"

// The SDF the extension generated from the .scad file is spliced in here: the functions it needs, then map().
// map() returns the distance in .x and the material in .y, and the material functions the palette needs -- matColor,
// matOpacity, matSpec, matRough, matIor, matMetal -- are generated along with it.
#ifdef SHADER_VALIDATOR
#include "sdfstub.glsl"
#endif
//@sdf

// The distance to where the material m ends, negative inside it, from what map() gave: inside another it is how far that is, so
// two that touch have a surface between them like any other. With m negative it is the model's own surface, whatever it is made of.
float mediumDist(vec2 field, float m) {
	return m < 0.0 || abs(field.y - m) < 0.5 ? field.x : abs(field.x);
}

// The surface normal, from the field around the point rather than from any one primitive: out of the material m, or out of
// the model where m is negative (see mediumDist).
vec3 normalAt(vec3 p, float h, float m) {
	// the tetrahedron form: four taps rather than six for the same gradient, at (1,-1,-1), (-1,-1,1), (-1,1,-1) and
	// (1,1,1). They are a loop the compiler cannot unroll (it starts at a uniform's min with 0, which it cannot know is
	// 0), because map() is the whole field written out again wherever it is called: four calls were four copies of
	// it, and half of a big model's compile time.
	vec3 n = vec3(0.0);
	for (int i = min(int(u_debug), 0); i < 4; i++) {
		vec3 e = vec3(i == 0 || i == 3 ? 1.0 : -1.0, i >= 2 ? 1.0 : -1.0, i == 1 || i == 3 ? 1.0 : -1.0);
		n += e * mediumDist(map(p + e * h), m);
	}
	return normalize(n);
}

// A budget of steps or passes, as much of the full one as u_effort says and never below `least`. Through glass one pixel can take the
// field thousands of times (each pass through it a march, and a trace from where it leaves), and a frame waits for its slowest pixels,
// so a headset, whose GPU is far slower than a desktop's, cuts these down rather than the picture's resolution, which does not help.
int effort(int full, int least) {
	return u_effort > 0.0 ? max(int(float(full) * u_effort), least) : full;
}

// Sphere tracing: from where the ray enters the model's box to where it leaves it. The field is a lower bound on
// the distance, so a step can never pass through the surface; a little is held back because the support function a
// Minkowski operand contributes is an approximation near a vertex. The material is picked up at the hit, from the
// same map() call that found it, rather than by asking the field again once the surface has been located.
//
// A camera inside the solid -- zoomed into a wall on its way into something hollow -- would see the wall at no distance
// at all, which fills the view. So a ray that starts inside is carried through to where it comes out, and the march
// starts from there: the wall around the camera is clipped away, as a near plane would. With `section` (a clip plane,
// which the ray starts on) a start inside is instead the cut, and is returned at once with `cut` set, to be drawn as
// the section. The carrying and the march are one loop with one map() in it, as each call is the whole field written
// out again.
float trace(vec3 ro, vec3 rd, out vec3 hit, out float mat, int budget, bool section, out bool cut) {
	vec3	inv		= 1.0 / (rd + vec3(equal(rd, vec3(0.0))) * 1e-20);
	vec3	t0		= (u_center - u_half - ro) * inv;
	vec3	t1		= (u_center + u_half - ro) * inv;
	vec3	lo		= min(t0, t1), hi = max(t0, t1);
	float	scale	= max(max(u_half.x, u_half.y), u_half.z);
	float	eps		= scale * 2e-4;
	mat			= 0.0;
	cut			= false;
	hit			= ro;
	float	tEnter	= max(max(lo.x, lo.y), max(lo.z, 0.0));
	float	tLeave	= min(min(hi.x, hi.y), hi.z);
	if (tEnter > tLeave)
		return -1.0;

	float	t		= tEnter;
	bool	inside	= tEnter == 0.0;		// only a ray that starts in the box can start inside; its first sample says
	int		carried	= 0;
	int		steps	= 0;
	for (int i = 0; i < 512; ++i) {
		hit				= ro + rd * t;
		vec2	field	= map(hit);			// 'sample' is a reserved word in glsl es 3.00
		if (inside) {
			if (field.x < 0.0) {
				if (section) {
					mat		= field.y;
					cut		= true;
					return t;
				}
				t += max(-field.x, eps);
				if (t > tLeave)
					return -1.0;
				carried++;
				if (carried < 128)
					continue;
			} else if (i == 0) {
				inside = false;				// it starts outside, and this is the march's first sample
			}
			if (inside) {
				inside = false;				// out of the wall: the march starts just past it
				t += eps * 2.0;
				continue;
			}
		}
		if (steps >= budget || steps >= 384)
			break;
		steps++;
		g_steps++;
		if (field.x < eps) {
			mat			= field.y;
			return t;
		}
		t += field.x * 0.9;
		if (t > tLeave + scale * 0.05)
			break;
	}
	return -1.0;
}

// The floor is not part of the model: it never enters the field or the bounding box. A plane is a
// closed-form intersection, so it costs one division rather than a march, and the marcher's own hit distance decides
// which of the two is in front.

// How much light reflects off a boundary rather than crossing it, at a given angle: Schlick's approximation, with f0
// the reflectance head-on. A dielectric's f0 comes from its index of refraction, a metal's from its colour.
vec3 fresnel(vec3 f0, float cosTheta) {
	return f0 + (vec3(1.0) - f0) * pow(clamp(1.0 - cosTheta, 0.0, 1.0), 5.0);
}

// over the room, how blurred the room's light coming through a translucent material is (as a roughness): it scatters inside
const float SCATTER		= 0.5;

// What a surface sends back to one eye, from the two analytic lights: a diffuse term, and a specular lobe whose width
// is the roughness. diffuseWeight is how much of the *diffuse* survives -- a transmissive surface scatters almost
// none of it, because what does not reflect goes through -- and it deliberately does not touch the highlight. The
// highlight is the light source reflecting off the surface, which is a reflection and has nothing to do with what
// passes through; scaling it by the transmission is what made glass lose its highlight entirely and show nothing
// until the index was high enough for the traced reflection to be visible on its own.
// This is all a secondary hit gets -- a ray that has already bent once is shaded where it lands rather than traced
// again -- and it calls with a weight of 1, having no transmission of its own to account for.
vec3 localLight(vec3 n, vec3 view, float mat, float diffuseWeight) {
	vec3	base	= matColor(mat);
	float	rough	= clamp(matRough(mat), 0.03, 1.0);
	float	spec	= matSpec(mat);
	float	ior		= max(matIor(mat), 1.0);
	float	metal	= clamp(matMetal(mat), 0.0, 1.0);
	float	ndv		= clamp(dot(n, view), 1e-4, 1.0);
	float	f		= (ior - 1.0) / (ior + 1.0);
	vec3	f0		= mix(vec3(f * f) * spec, base, metal);
	vec3	fres	= fresnel(f0, ndv);

	// the viewer's lights (lights.glsl)
	vec3	key		= keyTowards(), fill = fillTowards();
	float	ndl0	= max(dot(n, key), 0.0), ndl1 = max(dot(n, fill), 0.0);
	// Blinn-Phong with the exponent taken from the roughness: smooth is a small tight highlight, rough is a broad dim
	// one. a rough surface also has no mirror to speak of, which is what the Fresnel term already says at grazing
	float	power	= 2.0 / (rough * rough * rough * rough) - 2.0;
	float	lobe0	= pow(max(dot(n, normalize(key + view)), 0.0), power) * (power + 8.0) / (8.0 * 3.14159265);
	float	lobe1	= pow(max(dot(n, normalize(fill + view)), 0.0), power) * (power + 8.0) / (8.0 * 3.14159265);

	// a metal has no diffuse: what is not reflected is absorbed
	vec3	diffuse	= diffuseWeight * (1.0 - metal) * base * diffuseLight(n);
	vec3	high	= spec * fres * (u_keyLight.w * lobe0 * ndl0 + u_fillLight.w * lobe1 * ndl1);
	return diffuse * (vec3(1.0) - fres) + high;
}


// What is seen from a point in a direction that hits nothing: the room, where the headset's cameras have seen it (environment.glsl), else a
// soft wash, so an empty view still reads as a 3d view rather than a failure. It varies with the direction rather than the screen,
// so a reflected or refracted ray sees a horizon.
vec3 background(vec3 from, vec3 rd) {
	return roomOr(mix(vec3(0.10, 0.11, 0.13), vec3(0.22, 0.24, 0.28), clamp(rd.z * 0.5 + 0.5, 0.0, 1.0)), from, rd, 0.0);
}
// How much of the floor is still itself this far along the ray: what recedes into the air, rather than what is far
// from the model. Fading by the radius in the plane put a fixed circle of haze around the model, which is not what
// haze does -- it has to move with the view. The form is the exponential that 1/z approximates, which does not need
// clamping to reach the background, with a near plane so the ground the model stands on stays clear. Both distances
// are in the model's own size, so it suits a part and a tray alike.
float floorFade(float dist) {
	float scale = max(max(u_half.x, u_half.y), u_half.z);
	return exp(-max(0.0, dist + scale * 1.5) / (scale * 8.0));
}

// The floor's colour between its lines and on them
//const vec3 FLOOR_BASE = vec3(0.26, 0.28, 0.31);
//const vec3 FLOOR_LINE = vec3(0.62, 0.65, 0.70);
const vec3 FLOOR_BASE = vec3(0.0, 0.0, 0.0);
const vec3 FLOOR_LINE = vec3(1.0, 1.0, 1.0);
vec3 floorColour(float lines) {
	return mix(FLOOR_BASE, FLOOR_LINE, lines);
}

// The floor's own colour: the grid, the two lights, the darkening where the model is near it, and the haze that
// dissolves it into the background with distance. Every ray that meets the floor gets this, not only the first one.
// The floor only hides the background: whatever of the model is on the far side of it is seen through it, tinted,
// with the grid and the numbers still drawn over it. through is 1 when there is such a hit, and behind is its colour.
vec3 floorShade(vec3 rd, float ft, vec3 at, vec3 behind, float through) {
	float	w		= ft * u_pixel;
	float	lines	= floorGrid(at.xy, w);
	// The field's own distance at that point stands in for a contact shadow: the model is near if that distance is
	// small. Its reach is a length in the model's own units rather than in pixels -- tied to the pixel size, the
	// shadow shrank to nothing as the camera came closer -- with a floor of a few pixels so that it does not vanish
	// from a distance either.
	float	near	= map(at).x;
	float	reach	= max(max(max(u_half.x, u_half.y), u_half.z) * 0.3, w * 6.0);
	float	shade	= diffuseLight(vec3(0.0, 0.0, 1.0));
	float	contact	= 0.4 + 0.6 * smoothstep(0.0, reach, near);
	float	fade	= floorFade(ft);
	vec3	past	= mix(mix(behind, vec3(0.30, 0.42, 0.60), 0.3), FLOOR_LINE * shade, lines * 0.8);
	vec3	surface	= mix(floorColour(lines) * shade * contact, past, through);
	return withAxisLabels(u_origin, mix(mix(background(at, rd), behind, through), surface, fade), at, w, fade);
}

// What a ray sees: the floor and the model, whichever is in front, or the background if neither. Only the first ray
// needs the hit itself -- its normal, its material, whether it is glass -- so main() does its own tracing; every ray
// bent or bounced from there wants the colour alone, and this is where the floor joins in for them. n is the model's
// normal at the hit, which the caller has (see throughMedium).
vec3 seenAt(vec3 ro, vec3 rd, float t, vec3 hit, float mat, vec3 n) {
	vec3	model = background(ro, rd);
	if (t >= 0.0) {
		g_hit		= hit;
		g_normal	= n;
		model		= localLight(n, -rd, mat, 1.0);
	}
	if (u_floorOn > 0.5) {
		vec3	at;
		float	ft = floorHit(ro, rd, at);
		if (ft > 0.0 && (t < 0.0 || ft < t))
			return floorShade(rd, ft, at, model, t < 0.0 ? 0.0 : 1.0);
	}
	return model;
}

// The view through a medium: bend in at the surface, march to wherever it leaves, and if the far side turns it back
// inside by total internal reflection, keep going until it gets out or runs out of bounces. The colour is what the
// medium swallows on the way -- Beer-Lambert, using the surface colour as the absorption spectrum, so a red
// transparent color() is red glass rather than a red-tinted surface. Returns a weight of zero if the ray cannot enter.
// With `mirror` it is the reflection instead: the ray bounced off the surface at `at`, and what it lands on.
//
// Every step off a surface is taken along the surface's own normal, never along the ray. A refracted ray can leave a
// surface almost tangentially -- at the rim of a sphere, where the surface curves away from it -- and a step along
// such a ray stays outside the surface it just entered, so the next thing it finds is that same surface. That is
// surface acne: the ray sees the glass instead of what is behind it. Measured along the normal, the start is on the
// right side of the surface whatever the angle.
//
// It is one loop that is in one of two places each time round: inside a medium, marching to its far side and leaving
// it (or turned back in), or landed where the ray that left went, entering that if it is another transmissive surface
// or else shading it. The march, the normal and the trace are each written once, because each map() in them is the
// whole field written out again, and so is each call of a function with one in it.
//
// A medium can end against another rather than in air: water in a glass, a fish in the water. map() is nought there too and
// changes material (see opMedia), so the march is of the distance to where its own material ends, and what is just past that says
// what the ray goes into: air, another medium, which bends it by the two indices, or something opaque, which is what is seen.
vec3 throughMedium(vec3 at, vec3 n, vec3 rd, float ior, vec3 base, float eps, float scale, bool mirror) {
	vec3	dir		= mirror ? reflect(rd, n) : refract(rd, n, 1.0 / ior);
	vec3	tint	= vec3(1.0);
	if (length(dir) < 1e-6)
		return vec3(0.0);
	vec3	from	= at - n * eps * 2.0;				// just inside, along the normal
	vec3	q		= at;								// where the ray leaves the medium it is in
	vec3	out0	= at + n * eps * 4.0;				// and the ray it leaves along, which for a reflection is the bounce
	vec3	next	= dir;
	vec3	hit		= at;
	float	mat		= 0.0;
	float	t		= -1.0;
	bool	floorFirst = false;
	bool	landed	= false;
	bool	cut;
	float	medium	= -1.0;								// the material being marched through, once the march is in it
	bool	touching = false;							// what the ray landed on is against the medium, with no air between: n is its normal
	int		passes	= 0;								// stretches inside a medium: at most eight, each a bounce or a crossing into air
	for (int k = min(int(u_debug), 0); k < 17; k++) {
		if (!landed && !mirror) {
			if (passes >= effort(8, 2))
				break;
			passes++;
			// Inside, the field is negative and its magnitude is the distance to the surface being left. The march has
			// to have gone somewhere before "near the surface" can mean "through it": without that, a start that is a
			// hair inside counts as an exit and the ray never crosses anything. And the field is only a bound, so a
			// step can carry past a surface: between the last point that was inside and the first that is not, the
			// crossing is found by halving (eight times), or a thin or concave wall lets the ray out through the
			// wrong side. The halving is the same loop as the march.
			vec3	back	= from;
			float	travelled = 0.0;
			bool	left	= false;
			int		halving	= -1;
			q = from;
			for (int i = 0; i < 200; i++) {
				vec3	p	= halving < 0 ? q : 0.5 * (back + q);
				vec2	field = map(p);
				if (medium < 0.0 && field.x < 0.0) {
					// what it is in is what is here: at the surface, that was the nearest face's
					if (matOpacity(field.y) >= 0.99) {
						touching	= true;
						mat			= field.y;
						break;
					}
					medium	= field.y;
					ior		= max(matIor(medium), 1.0);
					base	= matColor(medium);
				}
				float	d	= mediumDist(field, medium);
				if (halving >= 0) {
					if (d > 0.0)
						q = p;
					else
						back = p;
					halving++;
					if (halving == 8) {
						left = true;
						break;
					}
					continue;
				}
				if (d > -eps * 0.5 && travelled > eps * 4.0) {
					if (d > 0.0) {
						halving = 0;
						continue;
					}
					left = true;
					break;
				}
				back = q;
				float step = max(-d * 0.8, eps * 0.25);
				q += dir * step;
				travelled += step;
				if (i >= effort(192, 32) - 1)
					break;									// 192 samples (or the effort's) and still inside
			}
			if (touching) {
				hit		= q;
				t		= 0.0;
				landed	= true;
				continue;
			}
			tint *= exp(-(1.0 - base) * travelled * 0.08);
			if (!left)
				return background(q, dir) * tint;			// lost inside something too thin to march through
		}

		// the normal at the far side of the medium being left, or where the ray that left it landed
		bool	needed	= landed ? t >= 0.0 && !touching : !mirror;
		vec3	nn		= needed ? normalAt(landed ? hit : q, landed ? scale * 5e-4 : eps, landed ? -1.0 : medium) : n;

		if (landed) {
			// another transmissive surface is entered, and marched through in turn; anything else is what is seen
			if (t >= 0.0 && !floorFirst && !mirror && matOpacity(mat) < 0.99) {
				float	ior2	= max(matIor(mat), 1.0);
				vec3	into	= refract(next, nn, 1.0 / ior2);
				if (length(into) > 1e-6) {
					g_hit	= hit;
					ior		= ior2;
					base	= matColor(mat);
					medium	= -1.0;
					n		= nn;
					dir		= into;
					next	= into;
					from	= hit - nn * eps * 2.0;
					landed	= false;
					continue;
				}
			}
			return tint * seenAt(out0, next, t, hit, mat, nn);
		}

		bool	turned	= false;						// back into the medium, if it is air outside
		if (!mirror) {
			next = refract(dir, -nn, ior);
			turned = length(next) < 1e-6;
			if (turned)
				next = dir;
			out0 = q + nn * eps * 2.0;					// leave along the normal, not along the ray
		}
		// and see what is there: the floor, the background, an opaque surface -- or another transmissive one. A trace that starts in
		// something is cut there at once, saying what it is; one that is only asking that has no steps
		t			= trace(out0, next, hit, mat, turned ? 0 : effort(128, 48), !mirror, cut);
		if (!mirror) {
			if (cut) {
				if (matOpacity(mat) >= 0.99) {
					touching	= true;
					landed		= true;
					n			= -nn;
					next		= dir;
					hit			= q;
					floorFirst	= false;
					continue;
				}
				// into another medium (or more of the same, on the far side of nothing), which is no crossing into air
				bool	same = abs(mat - medium) < 0.5;
				next		= same ? dir : refract(dir, -nn, ior / max(matIor(mat), 1.0));
				turned		= length(next) < 1e-6;
				if (!turned) {
					passes--;
					g_hit	= q;
					n		= -nn;
					medium	= -1.0;
					dir		= next;
					from	= out0;
					continue;
				}
			}
			if (turned) {
				dir		= reflect(dir, -nn);				// total internal reflection: stay inside
				from	= q - nn * eps * 2.0;
				continue;
			}
		}
		floorFirst	= false;
		if (t >= 0.0 && u_floorOn > 0.5) {
			vec3	fat;
			float	ft = floorHit(out0, next, fat);
			floorFirst = ft > 0.0 && ft < t;
		}
		landed = true;
	}
	return background(from, dir) * tint;
}

#ifdef TRANSLUCENT
// How much of the model the light that comes out at a point of its surface crossed: from the light behind it, along the way it leaves
// towards the eye, which inside is the view's ray refracted (`dir`). Along the normal instead, the steep sides of a lithophane's relief
// leave sideways through the bump into the dark room in front, and glow white. For the same reason a gap of air shorter than `gap` is
// still in front of the model (between bumps of its relief, where an oblique ray crosses one and goes on into the next or the plate
// under it), and the plastic past it counts; a longer run of air is where the light is (behind a plate, a lamp's hollow), and ends it.
// The plastic scatters, so nothing of the shape of what is behind is seen through it: only how much got through.
// The field inside a displaced surface is a weak bound (a photo's slopes are steep), so a march by the field alone crawls. Its strides
// are at least a tenth of 1/α, which skips only what is too thin to show, and each crossing is then found by halving to within eps:
// all in one loop with one map(), as normalAt's is, since each map() is the whole field written out again. Past 12/α of plastic
// nothing gets through, so the march stops there. (Only for a model that has something translucent in it.)
float thicknessAt(vec3 at, vec3 n, vec3 dir, float eps, float alpha) {
	vec3	from	= at - n * eps * 2.0;			// just inside, along the normal (as throughMedium starts)
	float	most	= 12.0 / alpha, least = 0.1 / alpha, gap = 3.0 / alpha;
	float	total	= 0.0;							// the plastic crossed before the stretch the march is in
	bool	inside	= false;						// which the march is in: the hit can be a little outside a weak bound, so it starts out
	bool	entered	= false;
	float	since	= 0.0;							// where the stretch began
	float	same	= 0.0;							// the furthest known to be in the stretch
	float	other	= -1.0;							// and the nearest known to be past it, once one is
	float	next	= 0.0;
	for (int i = min(int(u_debug), 0); i < 200; i++) {
		float	s	= other < 0.0 ? next : 0.5 * (same + other);
		float	d	= map(from + dir * s).x;
		if ((d <= 0.0) == inside) {
			same = s;
			if (other < 0.0) {
				next = s + max(abs(d) * 0.8, entered ? least : eps);
				if (inside && total + next - since > most)
					return most;
				if (!inside && entered && next - since > gap)
					return total;
			}
		} else {
			other = s;
		}
		if (other >= 0.0 && other - same < eps) {
			// the crossing, out of the plastic or into it
			float	x	= 0.5 * (same + other);
			if (inside)
				total += x - since;
			inside	= !inside;
			entered	= true;
			since	= same = x;
			other	= -1.0;
			next	= x + eps;
		}
	}
	return total + (inside ? next - since : 0.0);
}
#endif

// The colour of the first hit on the model: its lights, and for a metal or a transmissive material, what it reflects
// and what is seen through it.
vec3 shadeHit(vec3 rd, vec3 hit, vec3 n, float mat, float scale, float eps) {
	g_hit			= hit;
	g_normal		= n;
	vec3	view	= -rd;
	vec3	base	= matColor(mat);
	float	opacity	= clamp(matOpacity(mat), 0.0, 1.0);
	float	metal	= clamp(matMetal(mat), 0.0, 1.0);
	float	ior		= max(matIor(mat), 1.0);
	float	spec	= matSpec(mat);
	float	f		= (ior - 1.0) / (ior + 1.0);
	vec3	f0		= mix(vec3(f * f) * spec, base, metal);
	vec3	fres	= fresnel(f0, clamp(dot(n, view), 1e-4, 1.0));
	// An experiment: alpha as the transmission whatever the material, with no contribution from metal. A conductor's
	// Fresnel term already reflects most of the light, so this is close to a no-op for a bright metal and leaks the
	// complementary colour through a tinted one -- which is what the (1 - metal) factor was there to prevent.
	float	transmit = 1.0 - opacity;

	// The material the hit carries: index 0 is the viewer's own, and each color() or `$` variable in the file is
	// another, chosen by the operand that decided the field at that point (see the generated matColor and friends).
	// Only the diffuse is what passes through: the surface keeps the part of its response the transmission does not
	// take, and the highlight is kept whole, being a reflection like any other.
	float	kept	= 1.0 - transmit;
	vec3	glow	= vec3(0.0);

#ifdef TRANSLUCENT
	// A translucent material scatters what enters it: of the light on its front, what gets through, e^(-αt) as a lithophane is calibrated,
	// leaves by the back rather than coming back (a white plastic absorbs next to nothing), and the light behind it comes through to the
	// eye by the same e^(-αt): what is behind along the refracted ray, from where it enters on the far side, blurred as the plastic
	// scatters. With lights in front and a dim background that is white plastic in relief, thin parts a little darker; with a light behind
	// it (the light box, a lamp or a window in the room) the picture. Over the room its front is lit by the room too, not by the viewer's
	// two lights (which alone make a white plate white, leaving nothing for the light through it to show): what reaches it from all round,
	// and the room it mirrors, blurred by its roughness.
	float	alpha	= matTranslucency(mat);
	if (alpha > 0.0) {
		vec3	dir		= refract(rd, n, 1.0 / ior);
		dir				= length(dir) > 1e-6 ? normalize(dir) : rd;
		float	t		= thicknessAt(hit, n, dir, eps, alpha);
		float	through	= exp(-alpha * t);
		vec3	exit	= hit + dir * t;
		kept	*= 1.0 - through;
		glow	= base * through * ((u_envOn > 0.5 ? roomLight(exit, dir, SCATTER) : background(exit, dir)) + u_lightBox);
		if (u_envOn > 0.5)
			return base * (1.0 - metal) * kept * roomLight(hit, n, 1.0) * (vec3(1.0) - fres)
				+ spec * fres * roomLight(hit, reflect(rd, n), clamp(matRough(mat), 0.03, 1.0)) + glow;
	}
#endif

	vec3	lit		= localLight(n, view, mat, kept) + glow;

	// A metal reflects the scene as well as the lights; a transmissive surface reflects and transmits.
	if (transmit > 0.01 || metal > 0.01) {
		// what reflects -- one more surface, shaded where it lands -- and what is seen through: one call for both, in a
		// loop the compiler cannot unroll, as throughMedium holds the field several times over
		vec3	mirror	= vec3(0.0);
		vec3	through	= vec3(0.0);
		for (int k = min(int(u_debug), 0); k < 2; k++) {
			if (k == 1 && transmit <= 0.01)
				break;
			vec3	c	= throughMedium(hit, n, rd, ior, base, eps, scale, k == 0);
			if (k == 0)
				mirror = c;
			else
				through = c;
		}
		lit += fres * mirror;
		if (transmit > 0.01) {
			// a ray that cannot get in at all -- the eye inside the glass, past the critical angle -- is all
			// reflection, so what the transmission would have carried stays on this side of the surface
			lit += length(through) < 1e-6 ? (vec3(1.0) - fres) * mirror : (1.0 - fres) * transmit * through;
		}
	}

	return lit;
}

// blue for little work through green to red for a lot
vec3 heat(float x) {
	x = clamp(x, 0.0, 1.0);
	return clamp(vec3(x * 2.0 - 1.0, 1.0 - abs(x * 2.0 - 1.0), 1.0 - x * 2.0), 0.0, 1.0);
}

const vec3 CUT = vec3(0.2, 0.95, 1.0);

void main() {
	vec4	far		= u_unproject * vec4(v_ndc, 1.0, 1.0);
	vec3	rd		= normalize(far.xyz / far.w - u_origin);
	float	scale	= max(max(u_half.x, u_half.y), u_half.z);
	float	eps		= scale * 2e-4;

	// From the clip plane, when there is one (a distance along the view's axis, as the meshes' clip is): what is in front of it is
	// cut away, and where the plane is inside the model, the cut is drawn there, glowing, as a section.
	float	skip	= u_near > 0.0 ? max(-(dot(u_cut.xyz, u_origin) + u_cut.w) / max(dot(u_cut.xyz, rd), 1e-6), 0.0) : 0.0;
	vec3	ro		= u_origin + rd * skip;
	vec3	hit;
	float	mat;
	bool	cut;
	float	t		= trace(ro, rd, hit, mat, effort(384, 128), u_near > 0.0, cut);
	if (u_plain > 0.5)
		mat = 0.0;

	if (t < 0.0) {
		// the steps a pixel that meets nothing took, behind everything else
		if (u_debug > 0.5 && u_pick < 0.5) {
			gl_FragDepth = 1.0;
			fragColor = vec4(heat(float(g_steps) / 96.0), 1.0);
			return;
		}
		discard;
	}
	vec4	clip	= u_viewProj * vec4(hit, 1.0);
	float	depth	= clamp(clip.z / clip.w * 0.5 + 0.5, 0.0, 1.0);
	gl_FragDepth	= depth;

	if (u_pick > 0.5 && u_pick < 1.5) {
		fragColor = vec4((u_model * vec4(hit, 1.0)).xyz, u_instance);
		return;
	}
	if (u_pick > 1.5 && u_pick < 2.5) {
		fragColor = vec4(mat, 0.0, 0.0, 1.0);
		return;
	}
	if (u_debug > 0.5 && u_pick < 2.5) {
		fragColor = vec4(heat(float(g_steps) / 96.0), 1.0);
		return;
	}

	// the normal, worked out in one place for the pick and the picture alike (see normalAt); a cut faces the eye
	vec3	n		= cut ? -rd : normalAt(hit, scale * 5e-4, -1.0);
	g_hit			= hit;
	g_normal		= n;
	if (u_pick > 2.5) {
		fragColor	= vec4(matColor(mat), matOpacity(mat));
		return;
	}

	vec3	lit;
	if (cut) {
		lit		= mix(matColor(mat), CUT, 0.6);
	} else {
		lit		= shadeHit(rd, hit, n, mat, scale, eps);
		// where the clip plane cuts the surface: whatever lies within the band behind the plane glows
		if (u_near > 0.0)
			lit	= mix(lit, CUT, 0.85 * (1.0 - smoothstep(0.0, u_band, dot(u_cut.xyz, hit) + u_cut.w)));
	}
	fragColor = roomed(vec4(pow(clamp(lit, 0.0, 1.0), vec3(0.4545)), 1.0), depth);
}
