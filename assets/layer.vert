#version 300 es
#extension GL_GOOGLE_include_directive : enable	// for shader-validator only: readShader removes it
precision highp float;
layout(location = 0) in vec2 a_position;	// a square from -1 to 1: one cell of the grid drawn, an instance each
uniform mat4	u_mvp;			// from the layer's own measure (0 to 1 across and down it) to clip space: where it lies, how deep, and the view; or with a warp, from the canvas;
								// or with a relief, from the model
uniform mat3	u_clip;			// from the same to where a clip is measured
uniform vec4	u_span;			// the part of the layer drawn, in its own measure: its corner and its size
uniform ivec2	u_cells;		// the grid's cells across and down, as many as a warp bends, or a relief is drawn on (one, if it is nothing)
uniform vec4	u_part;			// with a warp: the same part, where the warp's carry() takes it from (left, top, right, bottom on the canvas)

// A sheet of the 3D view (view3d.ts) stood out of its plane by a depth, as depth.vert stands the picture out of its own: drawn on a grid,
// each point slid back by how far its nearness says
uniform float		u_relief;	// how far the nearest lies in front of the farthest, in the model's measure (0: none, and nothing else here is used)
uniform sampler2D	u_depth;	// the nearness, over the whole picture
uniform vec2		u_model;	// the picture's size, in the model's measure (its longest side is 1)
uniform vec4		u_sheet;	// where the layer is in the model: its corner and its size
uniform vec3		u_home;		// the camera in front of the picture that the points slide from
uniform float		u_lift;		// how much of the relief lies in front of the sheet's plane (0: its nearest is on it, 1: its farthest)
out vec2		v_uv;
out vec3		v_clip;			// where each point lands there (homogeneous, so that it is interpolated as it should be)
out float		v_step;			// with a relief, how much the depth changes across the cell (layer.frag leaves out an edge)

#include "relief.glsl"

// (a warp's carry(), which puts what is drawn on the canvas first, goes in here: raster.ts's carrying(), which defines CARRIED)
// carry

// where in the picture's depth a point of the grid is
vec2 depthUv(vec2 g) {
	return (u_sheet.xy + (u_span.xy + g * u_span.zw) * u_sheet.zw) / u_model;
}

void main() {
	// where in the part drawn, 0 to 1 across and down: the top row first, as an image has it
	int across	= max(u_cells.x, 1);
	vec2 cell	= vec2(gl_InstanceID % across, gl_InstanceID / across), cells = vec2(across, max(u_cells.y, 1));
	vec2 g		= (cell + vec2(a_position.x * 0.5 + 0.5, 0.5 - a_position.y * 0.5)) / cells;
	v_uv		= u_span.xy + g * u_span.zw;
	v_step		= 0.0;
#ifdef CARRIED
	vec3 q		= carry(mix(u_part.xy, u_part.zw, g));
	v_clip		= q;
	gl_Position	= u_mvp * vec4(q.xy, 0.0, q.z);
#else
	v_clip		= u_clip * vec3(v_uv, 1.0);
	if (u_relief > 0.0) {
		vec2 a	= cell / cells, b = (cell + 1.0) / cells;
		v_step	= cellStep(nearAt(u_depth, depthUv(a)), nearAt(u_depth, depthUv(vec2(b.x, a.y))), nearAt(u_depth, depthUv(vec2(a.x, b.y))), nearAt(u_depth, depthUv(b)));
		float z	= (1.0 - nearAt(u_depth, depthUv(g)) - u_lift) * u_relief;
		gl_Position	= u_mvp * vec4(slid(u_home, u_sheet.xy + v_uv * u_sheet.zw, z), 1.0);
	} else {
		gl_Position	= u_mvp * vec4(v_uv, 0.0, 1.0);
	}
#endif
}
