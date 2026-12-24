// Stereoscopic disc viewer (View-Master style) with interchangeable 14-image discs.
//
// Viewing: the eyes look along -Z (eye side is +Z). `pairs` stereo pairs (7 by default; 5 gives larger images, see below) sit on
// one disc; the two images of a pair are opposite each other (180 deg apart), one in front of each lens, so the lens spacing
// equals the disc's image-circle diameter.
//
// The disc is a plain round card with no hub: it slides in and out edgewise through a mouth cut in the cover's top and rests in
// a U-shaped cavity just its width. You turn it with your thumb, through a cut-away at the bottom of the viewer that leaves its rim and both
// faces exposed. One small separate part, the detent spring (a thin curved arm with a rounded bump on its tip, on a root block
// that sits in a blind pocket in the cover's floor and is held down by the body), presses on the rim and clicks into one of
// `pairs` shallow notches, so the disc stops with a pair in front of the lenses. The spring pushes the disc against the
// cavity's left-hand side, which is what centres it. It is printed flat (upside down, see print_plate), so its arm stands free with nothing
// to bridge, and it is long and shallow (about 1% strain), so PLA is fine.
//
// What to buy / supply:
//   2 x plano-convex lens, lens_d diameter, focal length lens_f (25 mm diameter, f = 36 mm); curved side towards the eye (flat side seats on the ledge)
//   (no screws or glue: four snap hooks on the cover clip over the tops of four bosses on the body; push the two together)
//   a sheet of tracing paper / thin white plastic (diffuser) and printed transparency film (discs)
//
// Parts (set `part`):  assembly | print_plate | print_plate_view | body | cover | disc | detent_spring | lens_ring | diffuser | lens | film_template
// Print orientations are in print_plate. Body: ceiling plate down, eye cups up. Cover: rim up. Neither needs supports.

part = "print_plate";

// --- assembly view options
disc_pos  = 0;       // 0..pairs-1, which pair is in front of the lenses
cutaway   = false;   // slice the front half away to see inside
explode   = 0;       // mm of separation between parts

// --- optics
lens_d       = 25;   // lens diameter
lens_t       = 6;    // lens centre thickness (for the placeholder and the pocket depth): at f = 36 the 25 mm lens has a ~4.8 mm bulge, so ~1.5 mm at the rim
lens_f       = 36;   // focal length of the lenses
lens_to_disc = lens_f - 6;   // disc front face to the lens's rear face. Slightly under the focal length so the image is
                     // virtual and far away: lens_f - 5 .. lens_f - 8 for a relaxed view (the smaller the gap, the
                     // nearer to the lens's focal plane and the further away, and larger, the image looks)
ipd          = 63;   // distance between lens axes == between the two images of a pair
ior			= 1.52;

// --- disc
disc_d    = 89;
disc_t    = 1.2;
pairs     = 5;       // stereo pairs on the disc: 3, 5 or 7 (it must be odd: the two images of a pair are half a turn apart, and
                     // that only leaves the other images free for the other pairs when the count is odd)
win_rad   = 15;      // image window size across the radius (the image width) ...
win_tan   = 15;      // ... and along the rim (the image height)
                     //   7 pairs: 11 x 10 (at most about 11 tall)    5 pairs: 14 x 12 (at most about 16 tall, 15 wide)
                     //   3 pairs: 15 x 15; the width is limited by the radius, not by the number of pairs
film_in   = min(23, win_r - win_rad / 2 - 1.5);   // film ring recess (inner / outer radius, depth) on the eye-side face
film_out  = max(41, win_r + win_rad / 2 + 1.5);
film_dep  = 0.3;
win_wall  = 2;       // card each side of a window that holds the film (the cover's opening, diffuser and light tunnel follow the window)

// --- housing
tol       = 0.8;     // radial clearance round the disc (0.3 wedged on a real print; a printed disc flares at its first layer and a printed cavity comes out small)
cover_t   = 3;
boss_h    = 8;       // the body's bosses stand this tall above its plate; the cover's snap hooks reach over their tops
hook_t    = 1.6;     // hook arm thickness (radially), its width is 80 degrees round the boss
hook_in   = 0.5;     // how far the barb reaches over the boss's top edge
cav_h     = 2.4;     // the disc's layer
nose_r    = 14;
lens_ring_t = 2;
access_y  = 20;      // the cover is cut away above this y, leaving the mouth for the disc
thumb_r   = 16;      // the cut-away at the bottom for your thumb: a circle this size ...
thumb_to  = 38;      // ... that reaches in to this radius from the disc's centre

// --- the detent spring and the disc's notches
det_a     = 10;      // angle (CCW from +X, seen from the eye side) where the spring's bump meets the rim
det_len   = 21;      // the arm runs from the bump round to its root, this many degrees
det_t     = 1.3;     // arm thickness (in the plane): thin and long, so it bends easily
det_bump  = 1.0;     // bump radius
spring_z0 = 1.0;     // height of the spring's root block's bottom, down in its pocket in the cover's floor
notch_r   = 1.1;     // notch radius (a semicircle cut in the disc's rim)
det_pre   = 0.35;    // the bump's free position is this far inside the rim's circle: its preload

// --- derived
win_r    = ipd / 2;
open_w   = win_rad + 2 * win_wall;     // the cover's light opening, the diffuser's seat and the light tunnel follow the window
open_h   = win_tan + 2 * win_wall;
tunnel_r = max(9.2, hypot2(win_rad, win_tan) / 2 + 1.8);
steps    = 2 * pairs;                 // windows
pitch    = 360 / steps;               // 25.7: window to window
adv      = 360 / pairs;               // 51.4: one pair to the next
rim_r    = disc_d / 2;
cav_r    = rim_r + tol;               // the cavity is a U: a half circle round the disc's lower half, straight sides up to the mouth
cup_r    = lens_d / 2 + 6;            // the eye cups' outside at the eye end ...
cup_base = max(cup_r, tunnel_r + 1.6); // ... and at the plate: flared out only when a big window's light tunnel needs it
recess_r = rim_r + 4;                 // the spring's recess in the cavity's wall reaches out to here
body_r   = max(win_r + cup_base, recess_r + 2) + 0.5;
disc_z   = cover_t + (cav_h - disc_t) / 2;
ceil_z   = cover_t + cav_h;
lens_z   = disc_z + disc_t + lens_to_disc;
end_z    = lens_z + lens_t + lens_ring_t;
bore_r   = lens_d / 2 + 0.15;
ledge_r  = lens_d / 2 - 1.5;
det_rc   = rim_r + 1.5;               // the arm's centre line
det_rb   = rim_r - det_pre;           // the bump's centre, free

function hypot2(a, b) = sqrt(a * a + b * b);
function pol(r, a) = [r * cos(a), r * sin(a)];
function pol3(r, a, z) = [r * cos(a), r * sin(a), z];

// A ring cut to its angle by a three-point wedge: exact circles, so no chord error, and much faster in the viewer than a
// polygon of dozens of points. (a2 - a1 must be under 180.)
module ring_sector(r1, r2, a1, a2) {
	R = r2 / cos((a2 - a1) / 2) + 1;
	intersection() {
		difference() { circle(r = r2); circle(r = r1); }
		polygon([[0, 0], pol(R, a1), pol(R, a2)]);
	}
}

// ---------------------------------------------------------------- disc

// the film's frame for one image, with the chamfered corner that shows which way up it goes; the far window of a
// pair is the same shape turned half a turn. Only the film template draws it: the disc's windows are plain
// rectangles of the same size, which the viewer draws much faster.
module window(i) {
	rotate(i % 2 == 0 ? 0 : 180)
		polygon([[-win_rad / 2 + 2, win_tan / 2], [win_rad / 2, win_tan / 2], [win_rad / 2, -win_tan / 2],
		         [-win_rad / 2, -win_tan / 2], [-win_rad / 2, win_tan / 2 - 2]]);
}

module windows() {
	for (i = [0:steps - 1])
		rotate(i * pitch) translate([win_r, 0]) square([win_rad, win_tan], center = true);
}

// a smooth round card, with a shallow notch in its rim for each pair for the spring's bump to click into
module disc() {
	difference() {
		linear_extrude(disc_t) difference() {
			circle(r = rim_r);
			windows();
			for (j = [0:pairs - 1]) translate(pol(rim_r, det_a + j * adv)) circle(r = notch_r);
		}
		// film recess on the eye-side face
		translate([0, 0, disc_t - film_dep])
			linear_extrude(film_dep + 0.5) difference() {
				circle(r = film_out);
				circle(r = film_in);
			}
	}
}

// Cut lines / frame outlines to print on transparency film (2-D). Cut the outer circle, glue the ring
// into the recess, windows are drawn as 0.2 mm outlines so the picture can be positioned.
module film_template() {
	difference() {
		circle(r = film_out - 0.2);
		circle(r = film_in + 0.2);
	}
	// frame guides
	for (i = [0:steps - 1])
		rotate(i * pitch) translate([win_r, 0])
			difference() { offset(delta = 0.3) window(i); window(i); }
}

// ---------------------------------------------------------------- cover

// The pin ears: two just under the cut that opens the cover's top, two either side of the thumb's cut-away.
ear_top    = asin((access_y - 5.5) / (body_r + 0.5));
ear_angles = [ear_top, 180 - ear_top, 240, 300];

module cover_outline() {
	circle(r = body_r);
	for (a = ear_angles) translate(pol(body_r + 0.5, a)) circle(r = 5);
}

// The detent spring, seen from above: a curved arm concentric with the disc, free everywhere but its root, with a short neck and
// a round bump at the end that presses on the disc's rim; the root is a block that sits in a pocket in the cover's floor. It all
// lives in a recess in the cavity's wall, with room for the arm to swing out as the bump rides onto the rim.
module spring_block_2d() { ring_sector(rim_r + 0.9, recess_r - 0.2, det_a - det_len - 6, det_a - det_len + 1.5); }

// the disc's layer: a U the disc's width that holds its lower half and lets it slide in from the top, and the spring's recess
module cavity_2d() {
	circle(r = cav_r);
	translate([-cav_r, 0]) square([2 * cav_r, 100]);
	ring_sector(cav_r - 1, recess_r, det_a - det_len - 7, det_a + 3);
}

module detent_2d() {
	ring_sector(det_rc - det_t / 2, det_rc + det_t / 2, det_a - det_len - 1, det_a);
	rotate(det_a) {
		translate([det_rb, -det_t / 2]) square([det_rc - det_rb, det_t]);
		translate([det_rb, 0]) circle(r = det_bump);
	}
}

// the spring as it sits in the viewer: the block from its pocket up to 0.2 mm under the body's plate, the arm 0.3 mm above the
// cover's floor (so it slides freely over it) and as tall as the block
spring_top = ceil_z - 0.2;
module detent_spring() {
	translate([0, 0, spring_z0]) linear_extrude(spring_top - spring_z0) spring_block_2d();
	translate([0, 0, cover_t + 0.3]) linear_extrude(spring_top - cover_t - 0.3) detent_2d();
}

// the spring as it prints: upside down, its arm and its block both on the bed (the same orientation, the same coordinates)
module detent_spring_local() { translate([0, 0, spring_top]) rotate([180, 0, 0]) detent_spring(); }

module spring_pocket() {
	translate([0, 0, spring_z0 - 0.1]) linear_extrude(cover_t - spring_z0 + 0.6)
		ring_sector(rim_r + 0.75, recess_r - 0.05, det_a - det_len - 6.15, det_a - det_len + 1.65);   // spring_block_2d, 0.15 mm roomier
}

module cover() {
	difference() {
		union() {
			linear_extrude(cover_t) cover_outline();
			// the wall round the disc's layer, printed upright with the cover so neither part needs supports. It holds the
			// disc's rim directly: the spring pushes the disc against its left-hand side
			translate([0, 0, cover_t - 0.01]) linear_extrude(cav_h + 0.01) circle(r = body_r);
			// the ears are raised to the rim's height, where the body's bosses meet them, so the plate sits square
			for (a = ear_angles) translate(pol3(body_r + 0.5, a, cover_t - 0.01))
				cylinder(r = 5, h = cav_h + 0.01);
		}
		// the disc's layer (cut after the raised ears, which would otherwise reach into the U's straight sides)
		translate([0, 0, cover_t]) linear_extrude(cav_h + 1) cavity_2d();
		spring_pocket();
		// light openings with a recess for the diffuser
		for (s = [-1, 1]) translate([s * win_r, 0, 0]) {
			translate([-open_w / 2, -open_h / 2, -1]) cube([open_w, open_h, cover_t + 2]);
			translate([-open_w / 2 - 2, -open_h / 2 - 2, cover_t - 0.8]) cube([open_w + 4, open_h + 4, 1]);
		}
		// the mouth: the cover's top third is cut away so the disc can slide in and out
		translate([-100, access_y, -1]) cube([200, 100, 40]);
		// the thumb's cut-away
		translate([0, -(thumb_to + thumb_r), -1]) cylinder(r = thumb_r, h = 40);
	}
	// the snap hooks (after the cuts: they stand outside the disc's way, beside the ears)
	for (a = ear_angles) translate(pol3(body_r + 0.5, a, 0)) rotate(a) hook();
}

// A snap hook on the outer side of an ear: a foot that grows from the ear, then a thin arm, wrapping 80 degrees round the
// body's boss with 0.3 mm to spare, whose barb reaches 0.5 mm over the boss's top edge. Pushing the body on bends the arm out
// (about 1.3 % strain, over its whole length) and the barb clicks over the boss. Its underside is a 45 degree slope, so it prints
// without supports, and its top is a 45 degree lead-in. Everything is in the ear's frame, +X pointing away from the viewer's centre.
module hook() {
	zt = ceil_z + boss_h;          // the boss's top
	z0 = zt - 0.3;                 // the barb's lowest point
	rb = 5.3;                      // the arm's inner radius (the boss is 5)
	ri = 5 - hook_in;              // the barb's innermost radius
	linear_extrude(ceil_z) ring_sector(4, rb + hook_t, -40, 40);
	translate([0, 0, ceil_z - 0.01]) linear_extrude(z0 - ceil_z + 0.01) ring_sector(rb, rb + hook_t, -40, 40);
	translate([0, 0, z0]) intersection() {
		linear_extrude(2) ring_sector(ri - 0.5, rb + hook_t, -40, 40);
		difference() {
			cylinder(r = rb + hook_t, h = 2);
			cylinder(r1 = rb, r2 = ri, h = rb - ri);                                  // the 45 degree underside
			translate([0, 0, rb - ri - 0.01]) cylinder(r = ri, h = 0.42);             // its flat inner face
			translate([0, 0, rb - ri + 0.4]) cylinder(r1 = ri, r2 = ri + 1.6, h = 1.6); // the lead-in
		}
	}
}

module diffuser() {
	linear_extrude(0.6) square([open_w + 3.6, open_h + 3.6], center = true);
}

// ---------------------------------------------------------------- body

module body_outline() { cover_outline(); }

module body() {
	difference() {
		union() {
			// bosses on the eye side of the plate, which the cover's snap hooks clip over
			for (a = ear_angles) translate(pol3(body_r + 0.5, a, ceil_z - 0.01))
				cylinder(r = 5, h = boss_h + 0.01);
			// ceiling and the wedge up to the eye cups
			// (a plate and two cones, not a hull(), which the viewer can only draw approximately)
			translate([0, 0, ceil_z - 0.01]) cylinder(r = body_r, h = 3);
			for (s = [-1, 1]) translate([s * win_r, 0, ceil_z - 0.01])
				cylinder(r1 = cup_base, r2 = cup_r, h = end_z - ceil_z + 0.01);
		}
		// light tunnels from the disc windows to the lens pockets
		for (s = [-1, 1]) translate([s * win_r, 0, 0]) {
			translate([0, 0, ceil_z - 0.1]) cylinder(r1 = tunnel_r, r2 = ledge_r, h = lens_z - ceil_z + 0.1);
			// lens pocket
			translate([0, 0, lens_z]) cylinder(r = bore_r, h = end_z - lens_z + 1);
			// flare the eye end
			translate([0, 0, end_z - 2]) cylinder(r1 = bore_r, r2 = bore_r + 4.5, h = 3);
		}
		// nose
		translate([0, -nose_r - 8, lens_z - 10]) cylinder(r = nose_r + 3, h = 30);
		// the thumb's cut-away
		translate([0, -(thumb_to + thumb_r), ceil_z - 1]) cylinder(r = thumb_r, h = 10);
		// cut off above the mouth, as the cover is, so the disc's top edge is clear to pull it out by
		translate([-100, access_y, ceil_z - 1]) cube([200, 100, end_z]);
	}
}

// ---------------------------------------------------------------- lenses

module lens_ring() {
	difference() {
		cylinder(r = bore_r - 0.05, h = lens_ring_t);
		translate([0, 0, -1]) cylinder(r = ledge_r + 0.5, h = lens_ring_t + 2);
	}
}

// placeholder plano-convex lens (just for the assembly view), curved side toward the eye: with the image almost at
// the focal plane the light leaving towards the eye is nearly parallel, and the curved side is best faced to that side
module lens() {
	R = 0.52 * lens_f;     // radius of curvature of the convex face: f = R / (n - 1), n = 1.52 for crown glass
	translate([0, 0, lens_t]) mirror([0, 0, 1]) intersection() {
		cylinder(d = lens_d, h = lens_t);
		translate([0, 0, R - 0.5]) sphere(r = R);
	}
}

// ---------------------------------------------------------------- assembly

module assembled() {
	ex = explode;
	color("#ccd") translate([0, 0, -ex]) cover();
	color("#eee") translate([0, 0, disc_z - ex / 2]) rotate(-disc_pos * adv) disc();
	color("#adf") body();
	color("#9c9") translate([0, 0, -ex / 2]) detent_spring();
	for (s = [-1, 1]) {
		color([0,0,0,0], $ior=ior) translate([s * win_r, 0, lens_z + ex]) lens();
		color("#555") translate([s * win_r, 0, lens_z + lens_t + 2 * ex]) lens_ring();
		color("#fff") translate([s * win_r - open_w / 2 - 1.8, -open_h / 2 - 1.8, cover_t - 0.8 - ex]) cube([open_w + 3.6, open_h + 3.6, 0.6]);
	}
}

// Everything on one 220 x 220 mm bed (Ender 3 S1 Pro), laid out from the bed's corner (0, 0), at least 8 mm from the edges
// (slicers keep objects out of a border for the skirt) and about 3 mm apart. Print each part as drawn: cover rim up, body
// plate down, the rest flat. None needs supports. Export `print_plate`; `print_plate_view` also draws the bed's outline, for
// looking at only.
bed = 220;

module print_plate() {
	translate([65.5, 65.5, -ceil_z]) body();
	translate([150, 165, 0]) cover();
	translate([167.5, 53, 0]) disc();
//	translate([30, 160, 0]) lens_ring();
//	translate([30, 190, 0]) lens_ring();
//	translate([143.9, 153, 0]) rotate(90) detent_spring_local();
//	translate([62, 160, 0]) diffuser();
//	translate([62, 190, 0]) diffuser();
}

module print_plate_view() {
	print_plate();
	linear_extrude(0.2) difference() {
		square(bed);
		translate([1, 1]) square(bed - 2);
	}
}

if (part == "assembly") {
	difference() {
		assembled();
		if (cutaway) translate([-200, 0, -50]) cube([400, 400, 300]);
	}
}
else if (part == "print_plate") print_plate();
else if (part == "print_plate_view") print_plate_view();
else if (part == "body") body();
else if (part == "cover") cover();
else if (part == "disc") disc();
else if (part == "detent_spring") detent_spring_local();
else if (part == "lens_ring") lens_ring();
else if (part == "diffuser") diffuser();
else if (part == "lens") lens();
else if (part == "film_template") film_template();
