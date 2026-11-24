#version 300 es
precision highp float;
precision highp int;
precision highp sampler3D;
in vec3 v_world;
flat in mat3 v_hullInverse;	// world -> unit cube of the bounding hull (see volume.vert)
uniform sampler3D	u_texture;
uniform vec3		u_size;		// voxels across, down and deep
uniform vec3		u_half;		// the volume is the box from -u_half to u_half
uniform float		u_opacity;
uniform vec3		u_origin;
uniform vec3		u_light;		// direction towards the light
uniform float		u_flatten;
uniform int			u_columns;	// the unfolded slices are laid out this many across
uniform float		u_gap;		// with this many voxels between them
uniform bool		u_spheres;	// each voxel a sphere (folded only: else a smooth field, sampled along the ray between voxels)
uniform bool		u_grey;		// u_texture is of values (in red), seen through u_window (black at its x, white at its y), as opaque as bright
uniform vec2		u_window;
uniform bool		u_linear;	// the colour is linear light (HDR, which may go beyond 1): shown sRGB, after these
uniform float		u_exposure;	// stops brighter it is shown
uniform int			u_tone;		// how colour beyond white comes in: 0 clipped, 1 Reinhard (by luminance), 2 ACES (Narkowicz's fit)
uniform bool		u_mapped;	// (values) voxels coloured by u_colours, not grey (in 3D: unfolded they become grey)
uniform sampler2D	u_colours;	// the colour map: one texel a unit, from u_hu.x for u_hu.y units
uniform vec2		u_hu;
uniform float		u_clear;	// the colour map is clear up to this value
out vec4 fragColor;

// Each voxel is a sphere (an ellipsoid in the world, where voxels are not cubes, but lit as the sphere it is in voxel space: an
// ellipsoid's normals, end on to long voxels, all but turn from the light). Unfolding (u_flatten 0 -> 1) moves each z slice
// as a rigid slab of them: slice k, centred at z_k, is translated by (flatten * dx_k, flatten * dy_k, -flatten * z_k), where
// (dx_k, dy_k) is its cell's centre in the grid (see volume.vert), ending up in that grid on the z=0 plane - the layout of volume2d.frag.
// Rays are traced through the lattice exactly by walking its grid: every voxel the ray crosses gets one ray/sphere test.
// The walks are in voxel space, where the sphere in voxel v has centre v + 0.5 and radius 0.5, and distances along the ray are in voxels.
// Folded, the voxels can instead be a smooth field (interpolated between their centres), which rays sample in steps.

vec3 light;			// direction towards the light, in voxel space

// (as bitmap.frag shows linear light)
vec3 srgb(vec3 c) {
	return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}
vec3 shown(vec3 c) {
	if (!u_linear)
		return c;
	c = max(c * exp2(u_exposure), 0.0);
	if (u_tone == 1)
		c /= 1.0 + dot(c, vec3(0.2126, 0.7152, 0.0722));
	else if (u_tone == 2)
		c = c * (2.51 * c + 0.03) / (c * (2.43 * c + 0.59) + 0.14);
	return srgb(clamp(c, 0.0, 1.0));
}

// the volume at uv as the 2D view shows it (straight alpha): a voxel's at its centre, between voxels interpolated
vec4 pictureAt(vec3 uv) {
	vec4	texel	= textureLod(u_texture, uv, 0.0);
	return u_grey ? vec4(clamp((texel.r - u_window.x) / (u_window.y - u_window.x), 0.0, 1.0)) : vec4(shown(texel.rgb), texel.a);
}
// and as 3D shows it: through the colour map, if it has one, becoming the picture as it unfolds
vec4 voxelAt(vec3 uv) {
	if (!u_mapped || u_flatten >= 1.0)
		return pictureAt(uv);
	float	value	= textureLod(u_texture, uv, 0.0).r;
	if (value <= u_clear && u_flatten <= 0.0)
		return vec4(0);			// (most of a scan: air and whatever the map leaves out; skipping the map's lookup is worth it)
	vec4	mapped	= textureLod(u_colours, vec2((value - u_hu.x + 0.5) / u_hu.y, 0.5), 0.0);
	return u_flatten > 0.0 ? mix(mapped, pictureAt(uv), u_flatten) : mapped;
}
// what the voxels' surfaces are between: values when they are mapped to colours, else opacity (scaled to be like them)
float densityAt(vec3 p) {
	return u_mapped ? textureLod(u_texture, p / u_size, 0.0).r : pictureAt(p / u_size).a * 1000.0;
}

vec2 intersectBox(vec3 ro, vec3 rd) {
	vec3	t0		= (vec3(-1) - ro) / rd;
	vec3	t1		= (vec3( 1) - ro) / rd;
	vec3	tmin	= min(t0, t1);
	vec3	tmax	= max(t0, t1);
	return vec2(
		max(max(tmin.x, tmin.y), tmin.z),
		min(min(tmax.x, tmax.y), tmax.z)
	);
}

// Composites a sphere the ray passes through into accum, shaded on the surface the viewer sees.
// q is the ray's start relative to the sphere's centre, rd its direction (both in voxel space), voxel the sphere's voxel coordinates.
// If the ray starts inside the sphere the viewer is looking at its inside surface, where the ray leaves it.
void sphere(inout vec4 accum, vec3 q, vec3 rd, vec4 samp) {
	float	b			= dot(q, rd);
	float	c			= dot(q, q) - 0.5 * 0.5;
	float	h			= sqrt(max(b * b - c, 0.0));
	bool	inside		= c < -1e-4;

	vec3	normal		= (q + (inside ? -b + h : -b - h) * rd) * (inside ? -2.0 : 2.0);	// facing the viewer
	float	diffuse		= max(dot(normal, light), 0.0);
	vec3	halfDir		= normalize(light - rd);						// -rd points towards the viewer
	float	specular	= pow(max(dot(normal, halfDir), 0.0), 64.0);

	vec3	colour		= mix(samp.rgb * diffuse + specular, samp.rgb, u_flatten);	// flat and unlit when unfolded, like the 2D view
	float	chord		= (-b + h) - (inside ? 0.0 : -b - h);
	float	alpha		= 1.0 - pow(max(1.0 - samp.a * u_opacity, 0.0), max(chord, 1e-4));
	accum	+= (1.0 - accum.a) * vec4(colour, 1) * alpha;
}

void main() {
	float	unfold	= u_flatten;
	ivec3	isize	= ivec3(u_size);
	vec3	toVoxels	= u_size / (2.0 * u_half);
	light			= normalize(u_light * toVoxels);

	// trace within the bounding hull of the unfolded slices; it is an affine image of the cube, so t is the same along the world ray
	vec3	rayWorld	= normalize(v_world - u_origin);
	vec2	bounds	= intersectBox(v_hullInverse * u_origin, v_hullInverse * rayWorld);
	bounds.x		= max(bounds.x, 0.0);
	if (bounds.x > bounds.y)
		discard;

	vec3	ray0	= u_origin + rayWorld * bounds.x;
	vec3	ray1	= u_origin + rayWorld * bounds.y;
	vec4	accum	= vec4(0.0);

	vec3	rd		= normalize(rayWorld * toVoxels);
	vec3	sgn		= mix(vec3(-1.0), vec3(1.0), greaterThanEqual(rd, vec3(0.0)));
	vec3	rdSafe	= sgn * max(abs(rd), 1e-7);
	vec3	tDelta	= 1.0 / abs(rdSafe);				// ray distance to cross a voxel along each axis
	ivec3	stp		= ivec3(sgn);

	if (unfold <= 0.0 && !u_spheres) {
		// Not unfolded, and smooth: sampled every half voxel along the ray (from a point jittered per pixel, so the steps
		// make no rings), each sample as opaque as its stretch of ray, lit where the density changes by the way it changes
		const float	STEP	= 0.5;
		vec3	origin	= (ray0 + u_half) * toVoxels;
		float	end		= length((ray1 - ray0) * toVoxels);
		float	t		= STEP * fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
		vec3	halfDir	= normalize(u_light - rayWorld);

		for (int i = 0; i < 16384 && t < end && accum.a < 0.98; ++i, t += STEP) {
			vec3	p		= origin + rd * t;
			vec4	samp	= voxelAt(p / u_size);
			float	alpha	= 1.0 - pow(max(1.0 - samp.a * u_opacity, 0.0), STEP);
			if (alpha <= 0.0)
				continue;
			// the gradient of density, a voxel either way; its surface's normal is the world's (the voxels are not cubes)
			vec3	grad	= vec3(
				densityAt(p + vec3(1, 0, 0)) - densityAt(p - vec3(1, 0, 0)),
				densityAt(p + vec3(0, 1, 0)) - densityAt(p - vec3(0, 1, 0)),
				densityAt(p + vec3(0, 0, 1)) - densityAt(p - vec3(0, 0, 1))
			) * 0.5;
			vec3	normal	= -normalize(grad * toVoxels + 1e-9);
			normal	*= dot(normal, rayWorld) > 0.0 ? -1.0 : 1.0;		// facing the viewer
			float	lit		= 0.25 + 0.75 * max(dot(normal, u_light), 0.0);
			float	shine	= 0.3 * pow(max(dot(normal, halfDir), 0.0), 32.0);
			float	surface	= smoothstep(10.0, 100.0, length(grad));		// (as sharply as it changes, in units a voxel)
			accum	+= (1.0 - accum.a) * vec4(mix(samp.rgb, samp.rgb * lit + shine, surface), 1) * alpha;
		}

	} else if (unfold <= 0.0) {
		// Not unfolded, as spheres: one lattice; walk its voxels (Amanatides & Woo) front to back.
		vec3	origin	= (ray0 + u_half) * toVoxels;
		ivec3	voxel	= ivec3(clamp(floor(origin), vec3(0.0), u_size - 1.0));
		vec3	tMax	= (vec3(voxel) + step(0.0, sgn) - origin) * sgn * tDelta;	// ray distance to the next voxel boundary on each axis

		for (int i = 0; i < 8192; ++i) {
			vec3	q		= origin - (vec3(voxel) + 0.5);
			float	b		= dot(q, rd);
			float	disc	= b * b - dot(q, q) + 0.5 * 0.5;
			if (disc >= 0.0 && -b + sqrt(disc) > 0.0)
				sphere(accum, q, rd, voxelAt((vec3(voxel) + 0.5) / u_size));
			int		axis	= tMax.x < tMax.y && tMax.x < tMax.z ? 0 : tMax.y < tMax.z ? 1 : 2;
			voxel[axis] += stp[axis];
			tMax[axis]	+= tDelta[axis];
			if (accum.a >= 0.95 || voxel[axis] < 0 || voxel[axis] >= isize[axis])
				break;
		}

	} else {
		// Unfolded: each slice is its own one voxel thick lattice, translated rigidly, so walk the slices the ray crosses
		// and, in each, the voxels of the layer. Slices are taken in order of depth along the ray; where they overlap
		// this is only approximately front to back (which matters only for translucent voxels, within a voxel).

		// range of slices which could be touched by the ray, by z extent, and by the columns and rows its extent in x and y reaches
		vec3	voxelSize	= 2.0 * u_half / u_size;
		float	squash	= 1.0 / max(1.0 - unfold, 1e-4);	// slice z spacing is (1 - unfold) times normal
		vec2	pitch	= (u_size.xy + u_gap) * voxelSize.xy;	// between the centres of neighbouring cells
		vec2	stretch	= 1.0 / max(unfold * pitch, 1e-6);
		float	cols	= float(u_columns), rows = ceil(u_size.z / cols);
		float	rz		= 0.5 * voxelSize.z;
		vec2	xRange	= vec2(min(ray0.x, ray1.x), max(ray0.x, ray1.x));
		vec2	yRange	= vec2(min(ray0.y, ray1.y), max(ray0.y, ray1.y));
		vec2	zRange	= vec2(min(ray0.z, ray1.z), max(ray0.z, ray1.z));
		vec2	kz		= ((zRange + vec2(-rz, rz)) * squash + u_half.z) / voxelSize.z - 0.5;	// slice k is centred at (k + 0.5) * voxel - half
		vec2	cx		= (xRange + vec2(-u_half.x, u_half.x)) * stretch.x + (cols - 1.0) * 0.5;
		vec2	cy		= (yRange + vec2(-u_half.y, u_half.y)) * stretch.y + (rows - 1.0) * 0.5;
		float	kLo		= ceil(max(kz.x, 0.0) - 0.001);
		float	kHi		= floor(min(kz.y, u_size.z - 1.0) + 0.001);
		float	count	= kHi - kLo + 1.0;
		vec4	cells	= vec4(ceil(cx.x - 0.001), ceil(cy.x - 0.001), floor(cx.y + 0.001), floor(cy.y + 0.001));	// first and last column and row

		// slices are taken in order of z (which is how the slabs are ordered when they overlap, as they do until nearly unfolded)
		bool 	ascending	= rd.z > 0.0;
		float	chord		= length((ray1 - ray0) * toVoxels);	// in voxels

		for (int n = 0; n < 8192; ++n) {
			if (float(n) >= count || accum.a >= 0.95)
				break;

			float	k		= ascending ? kLo + float(n) : kHi - float(n);
			float	row		= floor((k + 0.5) / cols), col = k - row * cols;
			if (col < cells.x || col > cells.z || row < cells.y || row > cells.w)
				continue;
			float	zk		= (k + 0.5) * voxelSize.z - u_half.z;
			vec3	shift	= vec3((col - (cols - 1.0) * 0.5) * pitch.x, (row - (rows - 1.0) * 0.5) * pitch.y, -zk);
			vec3	origin	= (ray0 - unfold * shift + u_half) * toVoxels;	// ray start in the slice's voxel space

			// the part of the ray inside the slice's layer of voxels
			vec3	tA		= (vec3(0.0, 0.0, k) - origin) / rdSafe;
			vec3	tB		= (vec3(u_size.xy, k + 1.0) - origin) / rdSafe;
			vec3	tMin	= min(tA, tB);
			vec3	tMaxB	= max(tA, tB);
			float	s0		= max(max(max(tMin.x, tMin.y), tMin.z), 0.0);
			float	s1		= min(min(min(tMaxB.x, tMaxB.y), tMaxB.z), chord);
			if (s0 >= s1)
				continue;

			// walk that part in x and y (Amanatides & Woo in 2D)
			vec3	p		= origin + rd * s0;
			ivec2	cell	= ivec2(clamp(floor(p.xy), vec2(0.0), u_size.xy - 1.0));
			vec2	tMax	= s0 + (vec2(cell) + step(0.0, sgn.xy) - p.xy) * sgn.xy * tDelta.xy;
			float	sCur	= s0;

			for (int i = 0; i < 8192; ++i) {
				if (accum.a >= 0.95 || sCur >= s1)
					break;

				vec3	q		= origin - vec3(vec2(cell) + 0.5, k + 0.5);
				float	b		= dot(q, rd);
				float	disc	= b * b - dot(q, q) + 0.5 * 0.5;
				if (disc >= 0.0 && -b + sqrt(disc) > 0.0)
					sphere(accum, q, rd, voxelAt(((vec3(vec2(cell), k)) + 0.5) / u_size));

				int axis = tMax.x < tMax.y ? 0 : 1;
				sCur	= tMax[axis];
				tMax[axis]	+= tDelta[axis];
				cell[axis]	+= stp[axis];
				if (cell[axis] < 0 || cell[axis] >= isize[axis])
					break;
			}
		}
	}

	fragColor = accum;
}
