// a shallow dome on a disc, and a cone: tops that curve gently
$fn = 96;
intersection() { translate([0, 0, -40]) sphere(45); cylinder(r = 25, h = 10); }
translate([60, 0, 0]) cylinder(r1 = 20, r2 = 4, h = 5);
