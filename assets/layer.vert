#version 300 es
precision highp float;
layout(location = 0) in vec2 a_position;	// a square from -1 to 1: one cell of the grid drawn, an instance each
uniform mat4	u_mvp;			// from the layer's own measure (0 to 1 across and down it) to clip space: where it lies, how deep, and the view; or with a warp, from the canvas
uniform mat3	u_clip;			// from the same to where a clip is measured
uniform vec4	u_span;			// the part of the layer drawn, in its own measure: its corner and its size
uniform ivec2	u_cells;		// the grid's cells across and down, as many as a warp bends (one, if it is nothing)
uniform vec4	u_part;			// with a warp: the same part, where the warp's carry() takes it from (left, top, right, bottom on the canvas)
out vec2		v_uv;
out vec3		v_clip;			// where each point lands there (homogeneous, so that it is interpolated as it should be)

// (a warp's carry(), which puts what is drawn on the canvas first, goes in here: raster.ts's carrying(), which defines CARRIED)
// carry

void main() {
	// where in the part drawn, 0 to 1 across and down: the top row first, as an image has it
	int across	= max(u_cells.x, 1);
	vec2 g		= (vec2(gl_InstanceID % across, gl_InstanceID / across) + vec2(a_position.x * 0.5 + 0.5, 0.5 - a_position.y * 0.5)) / vec2(across, max(u_cells.y, 1));
	v_uv		= u_span.xy + g * u_span.zw;
#ifdef CARRIED
	vec3 q		= carry(mix(u_part.xy, u_part.zw, g));
	v_clip		= q;
	gl_Position	= u_mvp * vec4(q.xy, 0.0, q.z);
#else
	v_clip		= u_clip * vec3(v_uv, 1.0);
	gl_Position	= u_mvp * vec4(v_uv, 0.0, 1.0);
#endif
}
