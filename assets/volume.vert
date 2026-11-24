#version 300 es
precision highp float;
precision highp int;
layout(location = 0) in vec3 a_position;
uniform mat4 u_mvp;
uniform vec3 u_size;		// voxels across, down and deep
uniform vec3 u_half;		// the volume is the box from -u_half to u_half
uniform float u_flatten;
out vec3 v_world;
flat out mat3 v_hullInverse;

// Unfolding moves each slice (a one voxel thick slab of spheres, scaled to the voxels' shape) rigidly:
//	slice k (centre z_k) is translated by (flatten * dx_k, flatten * dy_k, -flatten * z_k)
// where (dx_k, dy_k) is where its cell of the grid (u_columns across, u_gap voxels between) has its centre,
// so at flatten=1 the slices are laid out in a grid, all on the z=0 plane.
// volume.frag traces the spheres exactly; this draws the box bounding the moved slabs (the volume's box when flatten=0).
uniform int		u_columns;
uniform float	u_gap;

void main() {
	vec3 voxel		= 2.0 * u_half / u_size;
	vec2 pitch		= (u_size.xy + u_gap) * voxel.xy;			// between the centres of neighbouring cells
	float rows		= ceil(u_size.z / float(u_columns));
	vec2 reach		= u_flatten * pitch * 0.5 * vec2(float(u_columns) - 1.0, rows - 1.0);
	float r			= 0.5 * voxel.z;
	float thick		= (1.0 - u_flatten) * (u_half.z - r) + r;	// the slabs' z extent

	mat3 hull		= mat3(vec3(u_half.x + reach.x, 0, 0), vec3(0, u_half.y + reach.y, 0), vec3(0, 0, thick));
	vec3 world		= hull * a_position;
	v_world			= world;
	v_hullInverse	= inverse(hull);
	gl_Position		= u_mvp * vec4(world, 1.0);
}
