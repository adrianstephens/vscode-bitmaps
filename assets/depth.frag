#version 300 es
precision highp float;
uniform sampler2D	u_texture;		// the picture (not premultiplied)
uniform float		u_cut;			// a cell across which the depth changes by more than this is not drawn: the picture is not stretched over an edge
uniform float		u_near;			// above 0: how near what is seen is (in red, green and blue) is drawn, not the picture
in vec2				v_uv;
in float			v_step;
in float			v_near;
out vec4			fragColor;

void main() {
	if (v_step > u_cut)
		discard;
	vec4 c = texture(u_texture, v_uv);
	if (c.a <= 0.0)
		discard;		// (nothing there: what is behind it, even of its own surface, is not hidden)
	fragColor = vec4((u_near > 0.0 ? vec3(v_near) : c.rgb) * c.a, c.a);		// (drawn over what is below, which the canvas blends premultiplied)
}
