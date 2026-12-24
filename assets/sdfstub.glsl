// Stand-ins for what the extension generates from a .scad file (emitGlsl in src/scad/sdf.ts), so shader-validator can
// check sdf.frag and sdfpick.frag on their own. They include this only under SHADER_VALIDATOR, which only the
// validator defines (.vscode/settings.json); the real code is spliced in at the marker after that.

vec2	map(vec3 p)			{ return vec2(length(p) - 1.0, 0.0); }	// the distance in .x, the material in .y
vec3	matColor(float m)	{ return vec3(1.0); }
float	matOpacity(float m)	{ return 1.0; }
float	matSpec(float m)	{ return 0.5; }
float	matRough(float m)	{ return 0.5; }
float	matIor(float m)		{ return 1.5; }
float	matMetal(float m)	{ return 0.0; }
#define TRANSLUCENT
float	matTranslucency(float m)	{ return 0.0; }
