// The lights that the models and the floor are lit by: two lights in the camera's own frame, so a model stays lit as it is turned, and light
// from all round. The page sends them (webview/meshEditor.ts lightUniforms: Backlit turns them all down), and so does the native headset
// viewer (xrviewer/src/engine.cpp setLights), which leaves at 0 any uniform it does not set. Included where u_basis (the camera's right,
// up and back axes) is declared: mesh.frag, solid.frag, bead.frag, meshfloor.frag, sdf.frag.
uniform vec4	u_keyLight;		// the direction towards it in the camera's frame (right, up, back), and its strength
uniform vec4	u_fillLight;	// the same for the second light
uniform float	u_ambient;		// the light from all round

// the direction towards each light, in the frame the shader works in
vec3 keyTowards() {
	return normalize(u_basis * u_keyLight.xyz);
}

vec3 fillTowards() {
	return normalize(u_basis * u_fillLight.xyz);
}

// The light that a matte surface facing n sends back: what reaches it from all round, and 0.85 of what each light puts on it
float diffuseLight(vec3 n) {
	return u_ambient + 0.85 * (u_keyLight.w * max(dot(n, keyTowards()), 0.0) + u_fillLight.w * max(dot(n, fillTowards()), 0.0));
}
