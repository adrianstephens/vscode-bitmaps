// How a picture's depth stands it out of its plane in the 3D view (view3d.ts): depth.vert's grid over the whole picture, and layer.vert's over a
// sheet of the stack. The depth is a nearness, white nearest, below 0 where there is nothing (which is not drawn).

float nearAt(sampler2D depth, vec2 uv) {
	return texture(depth, clamp(uv, 0.0, 1.0)).r;
}

// how much the nearness changes across a cell, from its four corners: a lot is an edge, which the picture is cut along (and more than
// anything if a corner has nothing)
float cellStep(float d00, float d10, float d01, float d11) {
	float lo = min(min(d00, d10), min(d01, d11));
	return lo < 0.0 ? 1e6 : max(max(d00, d10), max(d01, d11)) - lo;
}

// A point of the plane (z = 0) taken back to z, along its line from the camera that stood in front of the picture (`home`, at a negative
// z): from there it is still where the flat picture has it (perspective would else make the near parts larger), and from anywhere else
// the depth shows as parallax
vec3 slid(vec3 home, vec2 flat_, float z) {
	return home + (vec3(flat_, 0.0) - home) * ((z - home.z) / -home.z);
}
