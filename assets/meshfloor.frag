#version 300 es
precision highp float;
// The mesh viewer's background and floor: full-screen passes, the floor giving each pixel the depth of where its ray
// meets the plane z = 0, so it hides what is under it and is hidden by what stands in front of it
in vec2			v_ndc;
uniform vec3	u_half;			// half the size of the box the model is in
uniform vec3	u_origin;		// the camera
uniform mat3	u_basis;		// its right, up and back axes
uniform float	u_fovy;
uniform float	u_aspect;
uniform float	u_near;
uniform float	u_band;
uniform mat4	u_viewProj;

out vec4		fragColor;

//@floor


// The floor's colour between its lines and on them, and how the two lights in the camera's frame (as the models' own
// shading has them) light it
const vec3 FLOOR_BASE = vec3(0.26, 0.28, 0.31);
const vec3 FLOOR_LINE = vec3(0.62, 0.65, 0.70);
vec3 floorColour(float lines) {
	return mix(FLOOR_BASE, FLOOR_LINE, lines);
}
float floorLight() {
	vec3 key	= normalize(u_basis * vec3(-0.4, 0.6, 0.7));
	vec3 fill	= normalize(u_basis * vec3(0.7, -0.2, 0.5));
	return 0.45 + 0.55 * max(key.z, 0.0) + 0.2 * max(fill.z, 0.0);
}
// How much of the floor is still itself this far along the ray: what recedes into the air, rather than what is far
// from the model. Fading by the radius in the plane put a fixed circle of haze around the model, which is not what
// haze does -- it has to move with the view. The form is the exponential that 1/z approximates, which does not need
// clamping to reach the background, with a near plane so the ground the model stands on stays clear. Both distances
// are in the model's own size, so it suits a part and a tray alike.
float floorFade(float dist) {
	float scale = max(max(u_half.x, u_half.y), u_half.z);
	return exp(-max(0.0, dist + scale * 1.5) / (scale * 8.0));
}

void main() {
	vec3	rd = normalize(u_basis * vec3(v_ndc.x * u_aspect / u_fovy, v_ndc.y / u_fovy, -1.0));
	vec3	at;
	float	t = floorHit(u_origin, rd, at);
	if (t <= 0.0)
		discard;
	vec4	clip	= u_viewProj * vec4(at, 1.0);
	float	depth	= clip.z / clip.w * 0.5 + 0.5;
	// in front of the near clip plane: cut away
//	if (depth < 0.0)
//		discard;
	gl_FragDepth	= clamp(depth, 0.0, 1.0);
	float	w		= t * u_pixel;
	float	fade	= floorFade(t);
	// a little of what is under the floor shows through it, as the scad viewer lets it
	vec3	colour	= withAxisLabels(floorColour(floorGrid(at.xy, w)) * floorLight(), at, w, 1.0);
	float	alpha	= fade * 0.9;
	// where the clip plane cuts the floor: its distance from the camera along the view, as the models' shader measures it
	float	glow	= u_near > 0.0 ? 1.0 - smoothstep(0.0, u_band, abs(dot(at - u_origin, -u_basis[2]) - u_near)) : 0.0;

	fragColor = vec4(mix(colour, vec3(0.2, 0.95, 1.0), glow * 0.85) * alpha, alpha);
}
