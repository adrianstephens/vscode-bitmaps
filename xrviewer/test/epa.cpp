// Checks the engine's GJK + EPA (common/maths/simplex: penetration, which the engine's coll_gjk calls) on shapes whose overlap is known:
// boxes side by side, a turned box's corner in a box's face, long thin turned boxes (a non-uniform matrix), a ball on a box, a box inside
// a box, and boxes apart. Each shape is made the way coll_gjk makes it: a canonical shape (a cube from -1 to 1, a unit ball) moved by a
// matrix. Built and run on the Mac (make epatest) or in the headset's shell (make epatest-quest).
#include "maths/simplex.h"
#include <cstdio>

using namespace iso;

static int failures;
static void check(bool ok, const char *what, float a = 0, float b = 0, float c = 0) {
	printf("%s %s (%.4f %.4f %.4f)\n", ok ? "ok  " : "FAIL", what, a, b, c);
	failures += !ok;
}

static float3x4 block(float3 centre, float3 half, float turn_z = 0) {
	float c = iso::cos(turn_z), s = iso::sin(turn_z);
	return float3x4(float3{c, s, 0} * half.x, float3{-s, c, 0} * half.y, float3{0, 0, half.z}, centre);
}

struct Shape {
	float3x4	m;
	float3x3	along;
	bool		ball;
	Shape(const float3x4 &m, bool ball = false) : m(m), along(transpose((float3x3)m)), ball(ball) {}
	position3 operator()(param(float3) v) const {
		float3 d = along * v;
		return m * position3(ball ? normalise(d) : sign1(d));
	}
};

struct Result {
	bool		hit;
	position3	pa, pb;
	float3		normal;
	float		depth;
};

static Result overlap(const Shape &a, const Shape &b) {
	Result	r;
	auto	fa = [&](param(float3) v) { return a(v); };
	auto	fb = [&](param(float3) v) { return b(v); };
	r.hit = penetration(fa, fb, r.pa, r.pb, r.normal, r.depth);
	return r;
}

static bool near(float a, float b, float tol) { return abs(a - b) <= tol; }
static bool near(float3 a, float3 b, float tol) { return len(a - b) <= tol; }

// the answer's own consistency: pb = pa + normal * depth, and moving A by normal * depth leaves the two just touching
static void consistent(const char *what, const Shape &a, const Shape &b, const Result &r, float tol) {
	char	name[100];
	snprintf(name, sizeof(name), "%s: pb = pa + normal depth", what);
	check(near(float3(r.pb.v), float3(r.pa.v) + r.normal * r.depth, tol), name, len(float3(r.pb.v) - float3(r.pa.v) - r.normal * r.depth));
	Shape	moved(translate(r.normal * (r.depth + tol * 2)) * a.m, a.ball);
	position3 pa, pb; float3 n; float d;
	auto	fa = [&](param(float3) v) { return moved(v); };
	auto	fb = [&](param(float3) v) { return b(v); };
	snprintf(name, sizeof(name), "%s: apart once A is moved out", what);
	check(!penetration(fa, fb, pa, pb, n, d), name);
}

int main() {
	{	// two cubes side by side, overlapping by 0.5 along x
		Shape a(block(float3{1.5f, 0, 0}, float3{1, 1, 1})), b(block(float3{0, 0, 0}, float3{1, 1, 1}));
		Result r = overlap(a, b);
		check(r.hit, "cubes: overlap");
		check(near(r.depth, 0.5f, 1e-4f), "cubes: depth 0.5", r.depth);
		check(near(r.normal, float3{1, 0, 0}, 1e-4f), "cubes: normal +x", r.normal.x, r.normal.y, r.normal.z);
		check(near(r.pa.v.x, 0.5f, 1e-4f) && near(r.pb.v.x, 1.f, 1e-4f), "cubes: A's deepest at x 0.5, B's at x 1", r.pa.v.x, r.pb.v.x);
		consistent("cubes", a, b, r, 1e-3f);

		Result s = overlap(b, a);
		check(s.hit && near(s.depth, 0.5f, 1e-4f) && near(s.normal, float3{-1, 0, 0}, 1e-4f), "cubes swapped: depth 0.5, normal -x", s.depth, s.normal.x);
	}
	{	// B turned 45° about z: its edge (x = √2) pokes 0.514 into A's face at x = 0.9; leaving along B's face normals would take 1.07
		Shape a(block(float3{1.9f, 0, 0}, float3{1, 1, 1})), b(block(float3{0, 0, 0}, float3{1, 1, 1}, pi / 4));
		Result r = overlap(a, b);
		float want = iso::sqrt(2.f) - 0.9f;
		check(r.hit && near(r.depth, want, 1e-4f), "turned cube's edge: depth √2 - 0.9", r.depth, want);
		check(near(r.normal, float3{1, 0, 0}, 1e-4f), "turned cube's edge: normal +x", r.normal.x, r.normal.y, r.normal.z);
		consistent("turned cube's edge", a, b, r, 1e-3f);
	}
	{	// a long thin box (half 3 × 0.5 × 0.5) turned 30°, with another the same 0.8 along its local y: they overlap 0.2 face to face
		float	turn = pi / 6;
		float3	y{-iso::sin(turn), iso::cos(turn), 0};
		Shape a(block(y * 0.8f + float3{0.3f, 0.1f, 0}, float3{3, 0.5f, 0.5f}, turn)), b(block(float3{0.3f, 0.1f, 0}, float3{3, 0.5f, 0.5f}, turn));
		Result r = overlap(a, b);
		check(r.hit && near(r.depth, 0.2f, 1e-4f), "thin turned boxes: depth 0.2", r.depth);
		check(near(r.normal, y, 1e-4f), "thin turned boxes: normal along their y", r.normal.x, r.normal.y, r.normal.z);
		consistent("thin turned boxes", a, b, r, 1e-3f);
	}
	{	// a ball of radius 1 sunk 0.3 into a box's top (EPA approximates the ball by facets, so to a looser tolerance)
		Shape a(block(float3{0.2f, -0.1f, 1.7f}, float3{1, 1, 1}), true), b(block(float3{0, 0, 0}, float3{2, 2, 1}));
		Result r = overlap(a, b);
		check(r.hit && near(r.depth, 0.3f, 3e-3f), "ball on a box: depth 0.3", r.depth);
		check(near(r.normal, float3{0, 0, 1}, 1e-2f), "ball on a box: normal +z", r.normal.x, r.normal.y, r.normal.z);
		check(near(float3(r.pa.v), float3{0.2f, -0.1f, 0.7f}, 3e-2f), "ball on a box: ball's deepest point under its centre", r.pa.v.x, r.pa.v.y, r.pa.v.z);
		consistent("ball on a box", a, b, r, 3e-3f);
	}
	{	// a small box deep inside a big one, nearer its +y side: out through +y
		Shape a(block(float3{0.5f, 1.2f, 0}, float3{0.5f, 0.5f, 0.5f})), b(block(float3{0, 0, 0}, float3{3, 2, 4}));
		Result r = overlap(a, b);
		check(r.hit && near(r.depth, 2 - 1.2f + 0.5f, 1e-4f), "box inside a box: depth 1.3", r.depth);
		check(near(r.normal, float3{0, 1, 0}, 1e-4f), "box inside a box: normal +y", r.normal.x, r.normal.y, r.normal.z);
		consistent("box inside a box", a, b, r, 1e-3f);
	}
	{	// apart: 0.1 between them, and apart diagonally
		Shape a(block(float3{2.1f, 0, 0}, float3{1, 1, 1})), b(block(float3{0, 0, 0}, float3{1, 1, 1}));
		check(!overlap(a, b).hit, "cubes 0.1 apart");
		Shape c(block(float3{1.6f, 1.6f, 0}, float3{1, 1, 1}), true), d(block(float3{0, 0, 0}, float3{1, 1, 1}, pi / 4));
		check(!overlap(c, d).hit, "ball beside a turned cube's face");
	}

	{	// how far apart, when asked for no more than so much: two small cubes 0.3 apart (their middles 0.4) are found within 0.5, and not within 0.2
		Shape a(block(float3{0.4f, 0, 0}, float3{0.05f, 0.05f, 0.05f})), b(block(float3{0, 0, 0}, float3{0.05f, 0.05f, 0.05f}));
		position3 pa, pb;
		float	dist = 0;
		simplex_difference<3> within, beyond;
		bool	found = within.gjk(a, b, float3{1, 0, 0}, 0, 0.5f, 0, pa, pb, dist);
		check(found && near(dist, 0.3f, 1e-4f), "cubes apart: 0.3, asked within 0.5", dist);
		check(!beyond.gjk(a, b, float3{1, 0, 0}, 0, 0.2f, 0, pa, pb, dist), "cubes apart: not within 0.2");
	}
	printf(failures ? "%d failed\n" : "all ok\n", failures);
	return failures != 0;
}
