// The room around the model, where the native viewer has seen it through the headset's cameras (xrviewer/src/environment.cpp): a cube
// map of the room's colours in the directions from a centre near the model, filled in as the headset looks around, premultiplied by
// how much of each direction has been seen; and with it how far the room is in each of those directions (premultiplied the same way),
// so a ray from anywhere near the centre finds the part of the room it would meet, not the part straight out from the centre. A ray that
// leaves the model (reflected or refracted) sees it where it is known. The picture holds the room's light levels (linear; a lamp brighter
// than white), which u_envExposure makes what the camera shows now: environment() gives that as a colour, clipped as the camera's are
// (sRGB, for solid.frag, which shades in colours; linear where ENVIRONMENT_LINEAR is defined, for sdf.frag, which shades in light and
// makes it a colour at the end), roomLight() as light to light the model by (linear, not clipped). The page has no cameras: it leaves u_envOn 0.
// Included by sdf.frag and solid.frag.
uniform highp samplerCube	u_environment;
uniform highp samplerCube	u_envDistance;	// metres from the centre to the room, times how much has been seen (as the colours' alpha)
uniform float				u_envOn;		// 1 where there is the room's picture (in AR)
uniform mat4				u_envFrame;		// the shader's points into the room's (metres), with the picture's centre at the origin
uniform float				u_envExposure;	// a light level of the picture's as what the camera shows now (linear)

const float ENV_LEVELS = 9.0;		// the picture's coarsest level (one texel a face)

// The room's light level seen from `at` in a direction, blurred for a rough surface, and how much of it is known (0: nothing seen yet). Where
// the ray meets the room is found from the distances: the direction from the centre in which the room is as far as the ray's point is
// (a few steps, each taking the distance the last direction found). Where it has not been seen (behind the head, until you turn round)
// it is guessed from what has been seen nearest it: the coarser levels average what has been seen over wider areas (the colours being
// premultiplied), up to a face, and past that the whole room's average.
vec4 roomLevel(vec3 at, vec3 dir, float rough) {
	vec3	d	= normalize(mat3(u_envFrame) * dir), l = d;
	vec3	p	= (u_envFrame * vec4(at, 1.0)).xyz;
	float	b	= dot(p, d), pp = dot(p, p);
	for (int i = 0; i < 4; i++) {
		float	seen	= textureLod(u_environment, l, 0.0).a;
		if (seen < 0.05)
			break;
		float	far		= textureLod(u_envDistance, l, 0.0).r / seen;
		float	disc	= b * b - pp + far * far;
		if (disc < 0.0)
			break;
		l = normalize(p + (sqrt(disc) - b) * d);
	}
	vec4 seen = textureLod(u_environment, l, rough * 7.0);
	if (seen.a > 0.98)
		return vec4(seen.rgb / seen.a, 1.0);
	vec4 wider = vec4(0.0);
	for (float level = floor(rough * 7.0) + 1.0; level <= ENV_LEVELS && wider.a < 0.05; level += 1.0)
		wider = textureLod(u_environment, l, level);
	if (wider.a < 0.05)
		wider = textureLod(u_environment, vec3(1, 0, 0), ENV_LEVELS) + textureLod(u_environment, vec3(-1, 0, 0), ENV_LEVELS)
			+ textureLod(u_environment, vec3(0, 1, 0), ENV_LEVELS) + textureLod(u_environment, vec3(0, -1, 0), ENV_LEVELS)
			+ textureLod(u_environment, vec3(0, 0, 1), ENV_LEVELS) + textureLod(u_environment, vec3(0, 0, -1), ENV_LEVELS);
	if (wider.a <= 0.0)
		return vec4(seen.rgb / max(seen.a, 1e-3), seen.a);
	vec3 guess = wider.rgb / wider.a;
	return vec4(mix(guess, seen.rgb / max(seen.a, 1e-3), seen.a), 1.0);
}

// the room's colour as the camera shows it now, and how much of it is known
vec4 environment(vec3 at, vec3 dir, float rough) {
	if (u_envOn < 0.5)
		return vec4(0.0);
	vec4 level = roomLevel(at, dir, rough);
	vec3 shown = clamp(level.rgb * u_envExposure, 0.0, 1.0);
#ifdef ENVIRONMENT_LINEAR
	return vec4(shown, level.a);
#else
	return vec4(pow(shown, vec3(1.0 / 2.2)), level.a);
#endif
}

// the light reaching `at` from the room along -dir (linear, as bright as the camera shows it now: a lamp past white), where the room's
// picture is known, guessed from what is where it is not; none without a picture
vec3 roomLight(vec3 at, vec3 dir, float rough) {
	if (u_envOn < 0.5)
		return vec3(0.0);
	vec4 level = roomLevel(at, dir, rough);
	return level.rgb * u_envExposure;
}

// `wash` where the room has not been seen, the room where it has
vec3 roomOr(vec3 wash, vec3 at, vec3 dir, float rough) {
	vec4 room = environment(at, dir, rough);
	return mix(wash, room.rgb, room.a);
}
