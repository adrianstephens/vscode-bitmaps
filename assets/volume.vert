#version 300 es
precision highp float;
precision highp int;
layout(location = 0) in vec2 a_position;
uniform mat4 u_mvp;
uniform vec3 u_size;		// voxels across, down and deep
uniform vec3 u_half;		// the volume is the box from -u_half to u_half
uniform float u_flatten;
out vec3 v_world;
//flat out mat3 v_hullInverse;
flat out vec3 v_hullInverse;

// Unfolding moves each slice (a one voxel thick slab of spheres, scaled to the voxels' shape) rigidly:
//	slice k (centre z_k) is translated by (flatten * dx_k, flatten * dy_k, -flatten * z_k)
// where (dx_k, dy_k) is where its cell of the grid (u_columns across, u_gap voxels between) has its centre,
// so at flatten=1 the slices are laid out in a grid, all on the z=0 plane.
// volume.frag traces the spheres exactly; this draws the box bounding the moved slabs (the volume's box when flatten=0).
uniform int		u_columns;
uniform float	u_gap;

void main() {
	vec3 voxel		= 2.0 * u_half / u_size;
	vec3 pitch		= vec3(u_size.xy + u_gap, 0.5) * voxel;			// between the centres of neighbouring cells
	float rows		= ceil(u_size.z / float(u_columns));
	vec3 reach		= u_flatten * vec3(pitch.xy * 0.5 * (vec2(float(u_columns), rows) - 1.0), pitch.z - u_half.z) - vec3(0, 0, pitch.z);

	vec4 pos		= vec4(a_position, -1.0, 1.0);
	vec4 worldw		= inverse(u_mvp) * pos;

	v_world			= worldw.xyz / worldw.w;
	v_hullInverse	= 1.0 / (u_half + reach);
	gl_Position		= pos;
}
