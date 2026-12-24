// A glass fish bowl, with water and a goldfish in it. Millimetres; the bowl stands on z = 0.
//
// The water simply overlaps the glass and the fish: what is opaque displaces what is clear, and of two clear things the one written
// first displaces the other, so the glass comes before the water.
// The $ variables in color() are this viewer's; its alpha of 0 is clear glass here, and invisible in OpenSCAD (set clear = 0.3 there).

/* [Show] */
show_bowl	= true;
show_water	= true;
show_fish	= true;

/* [Bowl] */
bowl_r		= 60;		// outside radius
wall		= 2.5;		// glass thickness
base_drop	= 50;		// from the bowl's centre down to the table
floor_t		= 4;		// glass thickness of the flat bottom
mouth_z		= 42;		// from the bowl's centre up to the rim

/* [Water] */
water_z		= 24;		// from the bowl's centre up to the water's surface

/* [Fish] */
fish_scale	= 0.85;
fish_at		= [2, 0, -6];	// from the bowl's centre
fish_turn	= [0, 6, 20];	// nose up a little, and turned towards the viewer

/* [Quality] */
clear		= 0;
$fn			= 96;

// ---- bowl ----

inner_r	= bowl_r - wall;
mouth_r	= sqrt(pow(bowl_r - wall / 2, 2) - pow(mouth_z, 2));	// the middle of the wall, where the mouth cuts it

module ball_between(r, low, high)
	intersection() {
		sphere(r = r);
		translate([-r, -r, low]) cube([2 * r, 2 * r, high - low]);
	}

module bowl() {
	difference() {
		ball_between(bowl_r, -base_drop, mouth_z);
		ball_between(inner_r, floor_t - base_drop, bowl_r);
	}
	// a rolled rim, a little thicker than the wall
	translate([0, 0, mouth_z])
		rotate_extrude() translate([mouth_r, 0]) circle(r = wall * 0.9);
}

// into the middle of the glass, which displaces it
module water()
	ball_between(bowl_r - wall / 2, floor_t / 2 - base_drop, water_z);

// ---- fish: nose towards -x, up is z ----

body_l	= 40;
body_r	= 11;		// half its height
body_w	= 0.6;		// width over height

// half the body's height, t from the nose (0) to the root of the tail (1)
function body_at(t) = body_r * 2.6 * sqrt(t) * (1 - t) + 2.6 * t;

function bezier(a, b, c, d, n = 10) = [for (i = [0 : n - 1]) let(t = i / n, s = 1 - t)
	s*s*s * a + 3*s*s*t * b + 3*s*t*t * c + t*t*t * d];

module body()
	scale([1, body_w, 1])
		rotate([0, 90, 0]) rotate_extrude()
			polygon([[0, -body_l / 2],
				for (i = [1 : 24]) let(t = pow(i / 24, 2)) [body_at(t), (t - 0.5) * body_l],
				[0, body_l / 2]]);

// a fin drawn in x and z, standing in the plane y = 0
module fin(points, thick = 0.9)
	rotate([90, 0, 0])
		linear_extrude(thick, center = true)
			offset(r = 0.4) polygon(points);

tail = concat(
	bezier([0, 0], [6, 3], [10, 14], [22, 16]),
	bezier([22, 16], [20, 9], [15, 4], [14, 0]),
	bezier([14, 0], [15, -4], [20, -9], [22, -16]),
	bezier([22, -16], [10, -14], [6, -3], [0, 0]));

dorsal = concat(
	bezier([-9, 7], [-7, 15], [-3, 18], [2, 17]),
	bezier([2, 17], [5, 14], [8, 11], [13, 9]),
	bezier([13, 9], [12, 7], [11, 5], [10, 3]),
	[[-6, 3]]);

anal = concat(
	bezier([5, -5], [8, -10], [11, -14], [16, -14]),
	bezier([16, -14], [14, -10], [14, -6], [13, -2]));

paired = concat(
	bezier([0, 0], [4, 2], [9, 2], [12, -2]),
	bezier([12, -2], [9, -6], [4, -6], [0, -2]));

module fins() {
	for (side = [-1, 1])									// a fantail: two leaves, a little apart
		translate([body_l / 2 - 3, 0, 0]) rotate([0, 0, side * 9]) fin(tail);
	fin(dorsal);
	fin(anal);
	for (side = [-1, 1]) {
		translate([-7, side * 5.6, -3]) rotate([side * 25, 15, side * 35]) fin(paired);		// pectoral
		translate([-1, side * 3, -9]) rotate([side * 25, 40, side * 15]) scale([0.8, 1, 0.8]) fin(paired);	// pelvic
	}
}

module eyes(r, out)
	for (side = [-1, 1])
		translate([-14.2, side * out, 2]) sphere(r = r, $fn = 32);

module fish() {
	// orange above, paling to gold on the belly (plain orange where a colour can not be a function: as solids, and in OpenSCAD)
	color([1, 0.5, 0.12], $roughness = 0.3, $specular = 1) color(function(x, y, z) let(t = min(1, max(0, (z + 9) / 12))) [1, 0.72 - 0.42 * t, 0.3 - 0.27 * t], $roughness = 0.3, $specular = 1)
		body();
	color([1, 0.42, 0.08], $roughness = 0.45) fins();
	color([1, 0.85, 0.45], $roughness = 0.2) eyes(2.3, 4.5);
	color([0.02, 0.02, 0.03], $roughness = 0.1, $specular = 1) eyes(1.5, 5.6);
}

module place_fish()
	translate(fish_at) rotate(fish_turn) scale(fish_scale) children();

// ---- all of it ----

translate([0, 0, base_drop]) {
	if (show_bowl)
		color([0.95, 1, 0.97, clear], $ior = 1.5, $roughness = 0.05, $specular = 1) bowl();
	if (show_water)
		color([0.94, 0.985, 1, clear], $ior = 1.33, $roughness = 0.05, $specular = 1) water();
	if (show_fish)
		place_fish() fish();
}
