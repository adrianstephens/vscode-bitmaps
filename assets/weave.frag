#version 300 es
// Four views woven for a Lume Pad's screen (the 2020 one, LPD-10W): its light goes four ways, a column of the screen each in turn, so each
// view has every fourth column, and a picture as coarse as the 4 x 4 pixels the four share. u_views has them two by two, view 0 (the
// leftmost camera's) at the bottom left. Each way gets a little of its neighbours' light too, which is taken off (as linear light), as
// Leia's own WebGL SDK does with these amounts.
precision highp float;
precision highp int;

uniform sampler2D	u_views;
uniform vec2		u_size;			// the canvas's, in pixels: one of the screen's each
uniform int			u_column;		// the screen's column its first is

in vec2 v_ndc;
out vec4 fragColor;

vec3 woven(ivec2 p) {
	int		column	= p.x + u_column, view = column & 3;
	vec2	middle	= vec2(column - view - u_column, p.y & ~3) + 2.0;
	vec2	uv		= clamp(middle / u_size, 2.0 / u_size, 1.0 - 2.0 / u_size);
	return pow(texture(u_views, (uv + vec2(view & 1, view >> 1)) * 0.5).rgb, vec3(2.2));
}

void main() {
	ivec2	p = ivec2(gl_FragCoord.xy), x = ivec2(1, 0), y = ivec2(0, 1);
	vec3	c = woven(p)
		- 0.050 * (woven(p + x) + woven(p - x))
		- 0.015 * (woven(p + 2 * x) + woven(p - 2 * x))
		- 0.032 * (woven(p + y) + woven(p - y))
		- 0.020 * (woven(p + 2 * y) + woven(p - 2 * y));
	fragColor = vec4(pow(clamp(c, 0.0, 1.0), vec3(1.0 / 2.2)), 1.0);
}
