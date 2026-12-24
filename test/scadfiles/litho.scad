// a lithophane 50 mm across: 0.6 mm where the photo is brightest (luma 1), thicker by 2.4 mm per unit of darkness
w = 50;
//px = 200; py = 198;
//px = 2038; py=2620;
px = 2448; py=3264;
union() {
	cube([w, w * py / px, 0.6]);
	translate([0, 0, 0.6 + 2.4]) scale([w / (px - 1), w * py / px / (py - 1), 0.024]) surface(
		//"face200.png",
		//"/Users/adrianstephens/Downloads/passport.png",
		"/Users/adrianstephens/Downloads/IMG_5469.png",
		invert = true
	);
}