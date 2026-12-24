// The hands, as a headset's hand tracking has them (in the reference space, predicted for the frame, so without the depth sensor's lag):
// each a set of capsules over its joints' spheres, and one for the forearm, back from the wrist, which tracking does not give.

uniform vec4	u_hands[52];	// each hand's 25 joints, in WebXR's order, then where its forearm ends: xyz, and the radius there
uniform vec2	u_handOn;		// 1 for each hand tracked

// the joints each capsule runs between: the fingers' bones from the wrist, across the palm, and the forearm
const ivec2 HAND_BONES[31] = ivec2[31](
	ivec2(0, 1), ivec2(1, 2), ivec2(2, 3), ivec2(3, 4),								// thumb
	ivec2(0, 5), ivec2(5, 6), ivec2(6, 7), ivec2(7, 8), ivec2(8, 9),				// index
	ivec2(0, 10), ivec2(10, 11), ivec2(11, 12), ivec2(12, 13), ivec2(13, 14),		// middle
	ivec2(0, 15), ivec2(15, 16), ivec2(16, 17), ivec2(17, 18), ivec2(18, 19),		// ring
	ivec2(0, 20), ivec2(20, 21), ivec2(21, 22), ivec2(22, 23), ivec2(23, 24),		// little
	ivec2(5, 10), ivec2(10, 15), ivec2(15, 20), ivec2(6, 11), ivec2(11, 16), ivec2(16, 21),	// the palm: the metacarpals' bases, the knuckles
	ivec2(0, 25)																	// the forearm
);

// how far p is outside hand h (negative: inside it)
float handGap(int h, vec3 p) {
	float gap = 1e9;
	for (int i = 0; i < 31; i++) {
		vec4	a	= u_hands[h * 26 + HAND_BONES[i].x], b = u_hands[h * 26 + HAND_BONES[i].y];
		vec3	ab	= b.xyz - a.xyz;
		float	t = clamp(dot(p - a.xyz, ab) / max(dot(ab, ab), 1e-12), 0.0, 1.0);
		gap = min(gap, length(p - a.xyz - ab * t) - mix(a.w, b.w, t));
	}
	return gap;
}

// how far the sight line from e to p passes outside the hands (negative: through one of them, before p or at it)
float handsSightGap(vec3 e, vec3 p) {
	float	gap = 1e9;
	vec3	d1	= p - e;
	float	aa	= max(dot(d1, d1), 1e-12);
	for (int h = 0; h < 2; h++) {
		if (u_handOn[h] < 0.5)
			continue;
		for (int i = 0; i < 31; i++) {
			vec4	a = u_hands[h * 26 + HAND_BONES[i].x], b = u_hands[h * 26 + HAND_BONES[i].y];
			// the nearest points of the segments e-p and a-b (as Ericson's Real-Time Collision Detection has it)
			vec3	d2	= b.xyz - a.xyz, r = e - a.xyz;
			float	ee	= max(dot(d2, d2), 1e-12), f = dot(d2, r), c = dot(d1, r), bb = dot(d1, d2), denom = aa * ee - bb * bb;
			float	s	= denom > 1e-12 ? clamp((bb * f - c * ee) / denom, 0.0, 1.0) : 0.0;
			float	t	= (bb * s + f) / ee;
			if (t < 0.0) {
				t = 0.0;
				s = clamp(-c / aa, 0.0, 1.0);
			} else if (t > 1.0) {
				t = 1.0;
				s = clamp((bb - c) / aa, 0.0, 1.0);
			}
			gap = min(gap, length(e + d1 * s - a.xyz - d2 * t) - mix(a.w, b.w, t));
		}
	}
	return gap;
}
