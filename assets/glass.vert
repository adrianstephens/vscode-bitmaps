#version 300 es
// One rounded rectangle of the menu's glass, an instance of the quad that covers it and its shadow. Everything is in CSS pixels
// of the overlay (y down).
in vec2 p;				// the quad's corners, -1..1
in vec4 rect;			// x, y, width, height
in vec4 shape;			// corner radius, opacity, and the two not used
in vec4 tint;			// colour laid over the glass (premultiplied: rgb already has its alpha)
uniform vec2 view;		// the overlay's size

flat out vec4 v_rect;
flat out vec4 v_shape;
flat out vec4 v_tint;
out vec2 v_px;

const float PAD = 12.0;	// room around the rectangle for its shadow

void main() {
	vec2 centre = rect.xy + rect.zw * 0.5;
	v_px	= centre + p * (rect.zw * 0.5 + PAD);
	v_rect	= rect;
	v_shape	= shape;
	v_tint	= tint;
	vec2 n	= v_px / view * 2.0 - 1.0;
	gl_Position = vec4(n.x, -n.y, 0.0, 1.0);
}
