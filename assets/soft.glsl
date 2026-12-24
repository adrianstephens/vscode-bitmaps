// A soft object bent (the headset's physics squashes and wobbles it: xrviewer's physicsBent), only where SOFT is defined (xrviewer's
// programs; the page draws everything rigid): each point of the model moved as the points of a cage over its box around it are moved,
// the cage SOFT_SIDE points a side from u_cageLo across u_cageSize (the model's coordinates), x fastest, then y, then z. Nothing moves
// where u_soft is 0.
const int		SOFT_SIDE = 4;
uniform float	u_soft;
uniform vec3	u_cageLo;
uniform vec3	u_cageSize;
uniform vec3	u_cage[SOFT_SIDE * SOFT_SIDE * SOFT_SIDE];

vec3 cageMove(ivec3 c) {
	return u_cage[c.x + SOFT_SIDE * (c.y + SOFT_SIDE * c.z)];
}

// p moved, and how the move turns directions there (its Jacobian: a normal turns by its inverse transpose)
vec3 bent(vec3 p, out mat3 turn) {
	turn = mat3(1.0);
	if (u_soft < 0.5)
		return p;
	vec3	size	= max(u_cageSize, vec3(1e-9));
	vec3	t		= (p - u_cageLo) / size * float(SOFT_SIDE - 1);
	vec3	tc		= clamp(t, 0.0, float(SOFT_SIDE - 1));
	ivec3	c		= min(ivec3(tc), ivec3(SOFT_SIDE - 2));
	vec3	f		= tc - vec3(c);
	vec3	m000 = cageMove(c), m100 = cageMove(c + ivec3(1, 0, 0)), m010 = cageMove(c + ivec3(0, 1, 0)), m110 = cageMove(c + ivec3(1, 1, 0));
	vec3	m001 = cageMove(c + ivec3(0, 0, 1)), m101 = cageMove(c + ivec3(1, 0, 1)), m011 = cageMove(c + ivec3(0, 1, 1)), m111 = cageMove(c + ivec3(1, 1, 1));
	vec3	y0z0 = mix(m000, m100, f.x), y1z0 = mix(m010, m110, f.x), y0z1 = mix(m001, m101, f.x), y1z1 = mix(m011, m111, f.x);
	vec3	z0 = mix(y0z0, y1z0, f.y), z1 = mix(y0z1, y1z1, f.y);
	vec3	move = mix(z0, z1, f.z);
	// (along each axis, as far as the cage reaches: beyond it the move is the cage's side's)
	vec3	per = mix(vec3(0.0), float(SOFT_SIDE - 1) / size, equal(t, tc));
	vec3	dx = mix(mix(m100 - m000, m110 - m010, f.y), mix(m101 - m001, m111 - m011, f.y), f.z);
	vec3	dy = mix(y1z0 - y0z0, y1z1 - y0z1, f.z);
	vec3	dz = z1 - z0;
	turn = mat3(1.0) + mat3(dx * per.x, dy * per.y, dz * per.z);
	return p + move;
}
