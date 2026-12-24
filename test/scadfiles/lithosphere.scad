// a lithophane on a ball 50 mm across, lit from inside (an LED: no flame in plastic), the photo on its front (+y) and seen the right
// way round from there. As litho.scad: 0.6 mm thick where the photo is brightest (luma 1), thicker by 2.4 mm per unit of darkness;
// everywhere else 3 mm, the most, so only the photo lets light through. The bottom is cut off flat 15 mm below the middle, so it
// stands on a ring 3.9 mm wide and the light goes in through the hole (32 mm across); from there up the sides lean out no more
// than 37°, the photo kept to where they face the front (at most 41° off it at its corners)
map = texture("/Users/adrianstephens/Pictures/passport.jpg", repeat = false);
//px = 2038; py = 2620;				// the photo's size in pixels

function luma(c) = 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
function lerp(a, b, t) = a * (1 - t) + b * t;

R		= 25;						// the outside, where it is thickest
thin	= 0.6;						// where the photo is white
deep	= 2.4;						// more where it is black
inner	= R - thin - deep;
cut		= 15;						// the bottom cut off this far below the middle
ph		= 40;						// the photo's height, as seen from the front
//pw		= ph * px / py;				// and width
edge	= .75;						// over which the photo fades into the opaque surround

// how far into the photo's rectangle (x, z) is, and so how much of the photo there is there: none behind or outside it
function into(x, z) = 1 - pow(abs(x / pw * 2), 3) - pow(abs(z / ph * 2), 3);
function shown(x, y, z) = y <= 0 ? 0 : max(0, min(1, into(x, z) / edge));

function picture(map, x, y, z)		= lerp(1, luma(map(0.5 - x / (ph * map.size.x / map.size.y), 0.5 + z / ph)), shown(x, y, z));
function pictureA(a, map, x, y, z)	= picture(map, cos(a) * x + sin(a) * y, -sin(a) * x + cos(a) * y, z);

// (what is above the cut kept, rather than what is below taken away, so that its box is the ball's above the cut, which Move onto
// the bed stands on the bed)
translate([0, 0, cut])
intersection() {
	difference() {
		// seen from the front (looking along -y), x runs to the left: the photo's u along -x; its rows are bottom-up, v along z
		//displace(function(x, y, z) -deep * lerp(1, luma(map(0.5 - x / pw, 0.5 + z / ph)), shown(x, y, z)))
		displace(function(x, y, z) -deep * min(pictureA(0, map, x, y, z), pictureA(120, map, x, y, z), pictureA(240, map, x, y, z)) )
			sphere(r = R);
		sphere(r = inner);
		cylinder(r = 10, h = 100); 
	}
	//translate([-R, -R, -cut])
	//	cube([2 * R, 2 * R, R + cut]);
}
