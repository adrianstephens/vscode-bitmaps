#version 300 es
// An extruded move of a 3D print, as the box it fits in; bead.frag finds the bead itself within
in vec3		a_corner;	// of the cube from -1 to 1
in vec3		a_from;		// the top of the bead's centre line at the move's start
in vec3		a_to;		// and at its end
in vec2		a_size;		// width and height
in vec4		a_color;
in vec3		a_join;		// the direction of the move this one carries on from (0 for none), and 1 where a path stops
uniform mat4	u_model;
uniform mat4	u_viewProj;
out vec3		v_pos;		// in the model's coordinates
flat out vec3	v_from;
flat out vec3	v_to;
flat out vec2	v_size;
flat out vec4	v_color;
flat out float	v_index;
flat out vec3	v_join;

void main() {
	vec2 d		= a_to.xy - a_from.xy;
	vec2 u		= normalize(d);
	float side	= max(a_size.x, a_size.y) * 0.5;
	vec3 c		= a_corner * 0.5 + 0.5;
	// along the move with its round ends, across it, and from the bottom of the lower end to the top of the higher;
	// u, its left and up are right-handed, so the box's faces keep the cube's winding
	vec2 xy		= a_from.xy + u * mix(-side, length(d) + side, c.x) + vec2(-u.y, u.x) * mix(-side, side, c.y);
	v_pos		= vec3(xy, mix(min(a_from.z, a_to.z) - a_size.y, max(a_from.z, a_to.z), c.z));
	v_from		= a_from;
	v_to		= a_to;
	v_size		= a_size;
	v_color		= a_color;
	v_index		= float(gl_InstanceID);
	v_join		= a_join;
	gl_Position	= u_viewProj * u_model * vec4(v_pos, 1.0);
}
