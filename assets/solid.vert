#version 300 es
#extension GL_GOOGLE_include_directive : enable	// for shader-validator only: readShader removes it

// The faces of a solid:
// - as their enclosures (see solids.ts's enclose): closed convex meshes a curved one is wholly in, a flat one's quad, a corner a vertex
//   (its point, and the face's number), the curved drawn with their backs culled. A ray to any point of the face enters one, so each pixel
//   is worked out once for each, and solid.frag finds exactly where its ray meets the surface (or that it misses);
// - with SOFT, a bent solid's (an enclosure cannot bend) as a grid made from the vertex's number alone (see surface.glsl for which face
//   it is of): u_grid cells over u_rect of the surface's (u, v), each two triangles, each corner on the bent surface, as many as the face's
//   size on the screen each frame wants. solid.frag finds the surface through them by Newton's method, so the grid shows only at the
//   outline.
precision highp float;
precision highp int;
uniform mat4	u_model;
uniform mat4	u_viewProj;
out vec2		v_uv;
out vec3		v_pos;			// in the model's coordinates, where it is drawn (a bent solid's, bent)
flat out int	v_entry;		// which face drawn (an enclosure's: -1 - the face)
uniform vec3	u_eye;			// the camera, in the model's coordinates

#include "surface.glsl"

#ifndef SOFT
layout(location = 0) in vec4 a_enclosure;

void main() {
	v_entry	= -1 - int(a_enclosure.w);
	v_pos	= a_enclosure.xyz;
	v_uv	= vec2(0.0);
	gl_Position = u_viewProj * u_model * vec4(v_pos, 1.0);
}
#else
#include "soft.glsl"

const ivec2 CORNERS[6] = ivec2[6](ivec2(0, 0), ivec2(1, 0), ivec2(1, 1), ivec2(0, 0), ivec2(1, 1), ivec2(0, 1));

void main() {
	v_entry	= drawnOf(gl_VertexID);
	loadFace(v_entry);
	int		vertex	= gl_VertexID - u_first, cell = vertex / 6, k = vertex % 6;
	ivec2	c		= ivec2(cell % u_grid.x, cell / u_grid.x);
	vec2	lo		= u_rect.xy + vec2(c) * u_cell;
	v_uv	= mix(u_rect.xy, u_rect.zw, vec2(c + CORNERS[k]) / vec2(u_grid));
	vec3 du, dv;
	surface(v_uv, v_pos, du, dv);
	mat3 turn;
	v_pos	= bent(v_pos, turn);
	// (a cell wholly out of the trim is not drawn, nor any pixel near it: what a pixel of the cells either side finds on the surface is
	// kept within two cells of where the grid put it, by solid.frag)
	bool	hidden	= (u_debug & 4) == 0 && coverOut(lo - 2.0 * u_cell, lo + 3.0 * u_cell);
	gl_Position = hidden ? vec4(2.0, 2.0, 2.0, 1.0) : u_viewProj * u_model * vec4(v_pos, 1.0);
}
#endif
