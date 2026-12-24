
// a lithophane 50 mm across: 0.6 mm where the photo is brightest (luma 1), thicker by 2.4 mm per unit of darkness
thin	= 0.6;						// where the photo is white
deep	= 2.4;						// more where it is black

part = "taylor";

function luma(c) = 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
// (written with t once, rather than a * (1 - t) + b * t: the same value, but the range displace() works out for h from its parts
// is then exact, and so is the box -- with t twice it cannot tell the two terms move together, and the box grows)
function lerp(a, b, t) = a + (b - a) * t;
function hermite(x) = x * x * (3 - 2 * x);

function smoothstep(edge0, edge1, x) = clamp01(hermite(clamp01((x - edge0) / (edge1 - edge0))));

function clamp01(a) = max(0, min(1, a));
// how far into the photo's rectangle (x, z) is, and so how much of the photo there is there: none behind or outside it
function into(x, z) = 1 - pow(abs(x * 2), 3) - pow(abs(z * 2), 3);

function picture(map, x, y)	= lerp(deep, thin, luma(map(x, y)));

module litho(map, w = 50) {
	color("white", $translucency = 0.78)
	scale([w, w * map.size.y / map.size.x, 1]) surface_fn(
		function(x, y) picture(map, x, y),
		x = [0, 1], y = [0, 1],
	);
}


module litho_sphere(map, R=25, ph = R * 1.6) {
	edge	= .75;						// over which the photo fades into the opaque surround

	function picture2(map, x, y)		= lerp(1, luma(map(0.5 - x, 0.5 + y)), smoothstep(0, edge, into(x, y)));
	function picture3(map, x, y, z)		= -lerp(thin, deep, y <= 0 ? 1 : picture2(map, x / (ph * map.size.x / map.size.y), z / ph));

	color("white", $translucency = 0.78)
	difference() {
		// seen from the front (looking along -y), x runs to the left: the photo's u along -x; its rows are bottom-up, v along z
		displace(function(x, y, z) picture3( map, x, y, z))
			sphere(r = R);
		sphere(r = R - thin - deep);
	}
}

// lo, hi: the luma taken as black and as white, so a map that uses only part of the range (the moon's runs 0.48 to 0.92
// between its 1st and 99th percentiles) still spans the whole of thin..deep
module litho_sphere1(map, R=25, lo = 0.45, hi = 0.93) {
	// an equirectangular map: u is longitude, v latitude, both 0..1
	function shade(x, y, z)	= clamp01((luma(map(atan2(y, x) / 360 + 0.5, atan2(z, sqrt(x * x + y * y)) / 180 + 0.5)) - lo) / (hi - lo));
	color("white", $translucency = 0.78)
	difference() {
		displace(function(x, y, z) -lerp(thin, deep, shade(x, y, z)))
			sphere(r = R);
		sphere(r = R - thin - deep);
	}
}

module litho_sphere3(map1, map2, map3, R=25, ph = R * 1.6) {
	edge	= .75;						// over which the photo fades into the opaque surround

	function picture2(map, x, y)		= lerp(1, luma(map(0.5 - x, 0.5 + y)), smoothstep(0, edge, into(x, y)));
	function picture3(map, x, y, z)		= -lerp(thin, deep, y <= 0 ? 1 : picture2(map, x / (ph * map.size.x / map.size.y), z / ph));
	function pictureA(a, map, x, y, z)	= picture3(map, cos(a) * x + sin(a) * y, -sin(a) * x + cos(a) * y, z);

	difference() {
		// seen from the front (looking along -y), x runs to the left: the photo's u along -x; its rows are bottom-up, v along z
		displace(function(x, y, z) max(
			pictureA(0, map1, x, y, z),
			pictureA(120, map2, x, y, z),
			pictureA(240, map3, x, y, z),
		))
			sphere(r = R);
		sphere(r = R - thin - deep);
	}
}

if (part=="moon") {
	litho_sphere1(texture("/Users/adrianstephens/Downloads/lroc_color_2k.jpg"));

} else if (part=="stephens") {

	translate([0,0,0])
		litho(texture("/Users/adrianstephens/Downloads/IMG_5469.png"));
	translate([0,100,0])
		litho_sphere(texture("/Users/adrianstephens/Downloads/IMG_5469.png"));

	translate([60,0,0])
		litho(texture("face200.png"));
	translate([60,100,0])
		litho_sphere(texture("face200.png"));

	translate([120,0,0])
		litho(texture("/Users/adrianstephens/Downloads/passport.png"));
	translate([120,100,0])
		litho_sphere(texture("/Users/adrianstephens/Downloads/passport.png"));

	translate([0,200,0])
		litho_sphere3(
			texture("/Users/adrianstephens/Downloads/IMG_5469.png"),
			texture("face200.png"),
			texture("/Users/adrianstephens/Downloads/passport.png")
		);
} else if (part == "taylor") {
	/*
	litho(texture("/Users/adrianstephens/Pictures/carol.jpg", size=256));
	translate([60,0,0])
		litho(texture("/Users/adrianstephens/Pictures/steve2.jpg", size=256));
	translate([120,0,0])
		litho(texture("/Users/adrianstephens/Pictures/emme.jpg", size=256));
*/
intersection() {
    translate([-60, -60, 75]) cube([120, 120, 30]);
	translate([0, 0, 50])
	color("white", $translucency = 0.78)
    // your existing model here
	difference() {
		union() {
			difference() {
				sphere(r=50);
				sphere(r=49.4);
			};
			/*
			litho_sphere3(
				texture("/Users/adrianstephens/Pictures/carol.jpg", size=256),
				texture("/Users/adrianstephens/Pictures/steve2.jpg", size=256),
				texture("/Users/adrianstephens/Pictures/emme.png", size=256),
				50
			);*/
			translate([0, 0, -50])
			cylinder(r = 31, h = 14);
		};
		translate([0, 0, -60])		cylinder(r = 29, h = 60); 
		translate([0, 0, -60])		cylinder(r = 30, h = 15); 
	}
}
}

