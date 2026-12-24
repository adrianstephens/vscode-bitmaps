// Solids for View Solids (and test/solidview.ts): each thing drawn at the top level is an object.

// a block with a ball taken out of its top
module bitten() {
	difference() {
		translate([-5, -5, 0]) cube(10);
		color("orange") translate([0, 0, 10]) sphere(r = 4);
	}
}
bitten();

// a post standing on a disc, their bottoms level (coincident faces), a tapered cylinder (a cone's frustum), and a hexagonal one
color([0.4, 0.7, 0.5]) translate([18, 0, 0]) union() {
	cylinder(h = 2, r = 6);
	cylinder(h = 12, r1 = 3, r2 = 1.5);
}
translate([32, 0, 0]) cylinder(h = 8, r = 4, $fn = 6);

// a cube with two balls taken out (one difference of the result of another)
translate([-20, 0, 0]) difference() {
	cube(10);
	translate([5, 5, 10]) sphere(4);
	translate([0, 5, 5]) sphere(3);
}

// a square frame, extruded, and a tetrahedron
translate([0, 18, 0]) linear_extrude(height = 3) polygon([[-6, -6], [6, -6], [6, 6], [-6, 6], [-3, -3], [3, -3], [3, 3], [-3, 3]], [[0, 1, 2, 3], [4, 5, 6, 7]]);
translate([18, 18, 0]) polyhedron([[0, 0, 0], [8, 0, 0], [0, 8, 0], [0, 0, 8]], [[0, 1, 2], [0, 3, 1], [0, 2, 3], [1, 3, 2]]);

// a box rounded by minkowski(), cut to a cube it just fits: its edges touch the cube's faces
translate([0, -20, 0]) intersection() {
	cube(10, center = true);
	minkowski() {
		cube(6, center = true);
		sphere(r = 2);
	}
}

// a die: a rhombic dodecahedron (a cube's corners and the points beyond its faces' middles) grown by a ball
translate([0, -40, 5]) minkowski() {
	polyhedron(
		[[-3, -3, -3], [3, -3, -3], [3, 3, -3], [-3, 3, -3], [-3, -3, 3], [3, -3, 3], [3, 3, 3], [-3, 3, 3], [-6, 0, 0], [6, 0, 0], [0, -6, 0], [0, 6, 0], [0, 0, -6], [0, 0, 6]],
		[[6, 9, 5, 13], [7, 11, 6, 13], [4, 8, 7, 13], [5, 10, 4, 13], [1, 9, 2, 12], [2, 11, 3, 12], [3, 8, 0, 12], [0, 10, 1, 12], [1, 10, 5, 9], [0, 8, 4, 10], [3, 11, 7, 8], [2, 9, 6, 11]]);
	sphere(r = 1);
}

// a rectangle shrunk square then grown round: its corners rounded, extruded
translate([20, -20, 0]) linear_extrude(height = 2) offset(r = 1) offset(delta = -1) square([8, 6]);

// a box grown by a flat disc: its upright edges rounded
translate([36, -20, 0]) minkowski() {
	cube([6, 4, 2]);
	scale([1, 1, 0]) sphere(r = 1);
}

// two cubes' hull
translate([-20, -20, 0]) hull() {
	cube(2);
	translate([6, 0, 4]) cube(2);
}

// a box with a ball at its bow, hulled
translate([-45, 0, 0]) hull() {
	cube([6, 3, 2]);
	translate([9, 1.5, 1.5]) sphere(r = 1.5);
}

// a square and a round disc hulled, extruded: the tangent from the square's corner meets the disc's arc
translate([-45, -20, 0]) linear_extrude(height = 2) hull() {
	square(4);
	translate([10, 2]) circle(r = 3);
}

// a ball standing on the floor
module ball() sphere(r = 5);
translate([-20, 18, 5]) ball();

// a slab with a round end grown by a ball: its straight sides rounded by cylinders, its round end by tori
translate([36, 18, 1]) minkowski() {
	linear_extrude(height = 2) hull() {
		square(4);
		translate([8, 2]) circle(r = 2);
	}
	sphere(r = 1);
}
