#version 300 es
#extension GL_GOOGLE_include_directive : enable	// for shader-validator only: readShader removes it
precision highp float;
precision highp int;
layout(location = 0) in vec2 a_position;	// a square from -1 to 1: one cell of the grid drawn, an instance each (as layer.vert's)
uniform mat4		u_mvp;			// from the model (the picture's longest side 1, x across, y down, z toward the viewer's far side) to clip space
uniform sampler2D	u_depth;		// how near each pixel looks: white nearest (below 0 where there is nothing, which is not drawn)
uniform vec2		u_picture;		// the picture's size, in pixels
uniform vec2		u_model;		// and the model's: the picture's size over its longest side
uniform ivec2		u_cells;		// the grid's cells across and down
uniform vec3		u_home;			// where the camera stood when the view began, straight in front of the picture, in the model's measure
uniform float		u_relief;		// how far the nearest lies in front of the farthest, in the model's measure
uniform float		u_wall;			// above 0: a cell across which the depth changes by more than this shows what is at its farthest corner (the picture stretched
									// across a near edge shows what is behind the edge, not the edge)
out vec2			v_uv;
out float			v_step;			// how much the depth changes across the cell this vertex is of: a lot is an edge, which the picture is cut along
out float			v_near;			// how near it is (what depth.frag draws in place of the picture, if it is asked to)

#include "relief.glsl"

void main() {
	int across	= max(u_cells.x, 1);
	vec2 cell	= vec2(gl_InstanceID % across, gl_InstanceID / across), cells = vec2(across, max(u_cells.y, 1));
	vec2 g		= (cell + vec2(a_position.x * 0.5 + 0.5, 0.5 - a_position.y * 0.5)) / cells;
	vec2 a		= cell / cells, b = (cell + 1.0) / cells;
	float d00	= nearAt(u_depth, a), d10 = nearAt(u_depth, vec2(b.x, a.y)), d01 = nearAt(u_depth, vec2(a.x, b.y)), d11 = nearAt(u_depth, b);
	v_step		= cellStep(d00, d10, d01, d11);
	v_uv		= g;
	if (u_wall > 0.0 && v_step > u_wall) {
		float far	= min(min(d00, d10), min(d01, d11));
		vec2 corner	= far == d00 ? a : far == d10 ? vec2(b.x, a.y) : far == d01 ? vec2(a.x, b.y) : b;
		// (half a pixel out of the cell from the corner: on it, the texture would be as much the pixel inside)
		v_uv		= corner + sign(corner - (a + b) * 0.5) * 0.5 / u_picture;
	}
	v_near		= nearAt(u_depth, g);
	gl_Position	= u_mvp * vec4(slid(u_home, g * u_model, (1.0 - v_near) * u_relief), 1.0);
}
