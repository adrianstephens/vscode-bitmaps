// Checks src/physics.cpp on its own: a 10 cm box dropped on the floor, dropped tilted, dropped on a table, thrown at a wall, pushed by a
// hand, and left floating; then boxes meeting each other: one dropped on another, one thrown at another, one held and swept through
// another, two put overlapping or just touching, a ball dropped on a box, dodecahedra face to face, bars across each other, round things rolling and lying; the world changing under them; and one hung from a hand by a corner; and
// soft ones dropped, set down, pressed by a finger and swung in a hand. Built and run on the Mac (make physicstest) or in the headset's shell
// (make physicstest-quest), not in the app: no display or person needed.
#include "../src/physics.h"
#include <cstdio>
#include <time.h>
#include <cstring>

using namespace iso;

static int failures;
static void check(bool ok, const char *what, float a = 0, float b = 0, float c = 0) {
	printf("%s %s (%.3f %.3f %.3f)\n", ok ? "ok  " : "FAIL", what, a, b, c);
	failures += !ok;
}

static const float	HALF = 0.05f;
static const double	FRAME = 1 / 90.0;

static float3 apply(const float3x4 &m, float3 p) { return m.x * p.x + m.y * p.y + m.z * p.z + m.w; }

static float3x4 at(float3 p, float turn_z = 0) {
	float c = iso::cos(turn_z), s = iso::sin(turn_z);
	return float3x4(float3{c, s, 0}, float3{-s, c, 0}, float3{0, 0, 1}, p);
}

// `count` objects: 10 cm boxes (or, from `balls` on, balls of that size, as the engine gives a sphere: its points in the directions)
static void objects(int count, int balls = 99) {
	physicsObjects(count);
	const float3 *d = physicsDirections();
	for (int k = 0; k < count; k++) {
		if (k >= balls) {
			float3 points[PHYSICS_DIRECTIONS];
			for (int i = 0; i < PHYSICS_DIRECTIONS; i++)
				points[i] = d[i] * HALF;
			physicsShape(k, points, PHYSICS_DIRECTIONS);
			continue;
		}
		float3 corners[8];
		for (int i = 0; i < 8; i++)
			corners[i] = float3{i & 1 ? HALF : -HALF, i & 2 ? HALF : -HALF, i & 4 ? HALF : -HALF};
		physicsShape(k, corners, 8);
	}
}

// steps for `seconds` from `time` (pushers given each frame by `push`, which may also hold objects); true once none is moving
template<typename F> static bool run(float3x4 *poses, int count, double &time, double seconds, F push) {
	for (double end = time + seconds; time < end; time += FRAME) {
		Pusher	p[1];
		int		n = push(time, p);
		physicsStep(poses, count, time, p, n);
	}
	return !physicsMoving();
}
static int unpushed(double, Pusher*) { return 0; }

// let go of each object where it is, as if it had been held there
static void letGo(float3x4 *poses, int count, double time) {
	for (int k = 0; k < count; k++) {
		physicsHeld(k, poses[k], time);
		physicsLetGo(k, time);
	}
}

static SceneThing plane(int label, float3 origin, float3 x, float3 y, float size) {
	SceneThing t;
	memset(&t, 0, sizeof t);
	t.label = label;
	float3 z = cross(x, y);
	float m[16] = {x.x, x.y, x.z, 0, y.x, y.y, y.z, 0, z.x, z.y, z.z, 0, origin.x, origin.y, origin.z, 1};
	memcpy(t.pose, m, sizeof m);
	float c[4][2] = {{-size, -size}, {size, -size}, {size, size}, {-size, size}};
	memcpy(t.outline, c, sizeof c);
	t.corners = 4;
	return t;
}

int main() {
	const float3	eye = {0, 1.6f, 0}, up = {0, 1, 0};
	const float3x4	ground(float3{1, 0, 0}, float3{0, 0, -1}, float3{0, 1, 0}, float3(zero));		// (its z up)

	{	// dropped from 1 m onto the stage floor: it lands, stops with its bottom on the floor, still square
		objects(1);
		physicsScene(nullptr, 0, &ground, up, eye);
		float3x4 pose = at(float3{0, 1, 0});
		double time = 0;
		letGo(&pose, 1, time);
		bool rest = run(&pose, 1, time, 4, unpushed);
		check(rest, "dropped: comes to rest");
		check(iso::abs(pose.w.y - HALF) < 0.006f, "dropped: rests on the floor", pose.w.y);
		check(pose.y.y > 0.999f, "dropped: still upright", pose.y.y);
	}
	{	// dropped tilted 30 degrees onto a Space Setup floor: it tips onto a face
		objects(1);
		SceneThing floor = plane(SCENE_FLOOR, float3{0, 0, 0}, float3{1, 0, 0}, float3{0, 0, -1}, 3);
		physicsScene(&floor, 1, nullptr, up, eye);
		float3x4 pose = at(float3{0, 0.5f, 0}, 0.5236f);
		double time = 0;
		letGo(&pose, 1, time);
		bool rest = run(&pose, 1, time, 5, unpushed);
		float flat = max(max(iso::abs(pose.x.y), iso::abs(pose.y.y)), iso::abs(pose.z.y));
		check(rest, "tilted: comes to rest");
		check(flat > 0.995f, "tilted: ends on a face", flat);
		check(iso::abs(pose.w.y - HALF) < 0.008f, "tilted: its middle a half above the floor", pose.w.y);
	}
	{	// dropped onto a table (a box 0.75 m high) over the floor: it rests on the table's top
		objects(1);
		SceneThing things[2];
		things[0] = plane(SCENE_FLOOR, float3{0, 0, 0}, float3{1, 0, 0}, float3{0, 0, -1}, 3);
		memset(&things[1], 0, sizeof things[1]);
		things[1].label = SCENE_TABLE;
		float id[16] = {1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1};
		memcpy(things[1].pose, id, sizeof id);
		things[1].boxed = true;
		float lo[3] = {-0.5f, 0, -0.4f}, hi[3] = {0.5f, 0.75f, 0.4f};
		memcpy(things[1].lo, lo, sizeof lo);
		memcpy(things[1].hi, hi, sizeof hi);
		physicsScene(things, 2, nullptr, up, eye);
		float3x4 pose = at(float3{0.1f, 1.2f, 0});
		double time = 0;
		letGo(&pose, 1, time);
		bool rest = run(&pose, 1, time, 4, unpushed);
		check(rest && iso::abs(pose.w.y - (0.75f + HALF)) < 0.008f, "table: rests on its top", pose.w.y);
		float3 low;
		check(physicsLowest(0, low) && iso::abs(low.y - 0.75f) < 0.008f, "table: its lowest point on the top", low.y);
		// (what is under a point: the table's top over it, the floor beside it and beneath it)
		float3 on;
		bool found = physicsGroundUnder(float3{0.2f, 1, 0.1f}, on);
		check(found && iso::abs(on.y - 0.75f) < 1e-5f && iso::abs(on.x - 0.2f) < 1e-5f, "ground under: the table's top", on.x, on.y);
		found = physicsGroundUnder(float3{1, 1, 0}, on);
		check(found && iso::abs(on.y) < 1e-5f, "ground under: the floor beside the table", on.y);
		found = physicsGroundUnder(float3{0, 0.5f, 0}, on);
		check(found && iso::abs(on.y) < 1e-5f, "ground under: the floor beneath the table's top", on.y);
		check(!physicsGroundUnder(float3{0, -0.5f, 0}, on), "ground under: nothing under the floor");
	}
	{	// thrown at 3 m/s at a wall 1 m away (its normal given facing away from the room, which the head sets right): it stops short
		// of the wall and comes to rest on the floor
		objects(1);
		SceneThing things[2];
		things[0] = plane(SCENE_FLOOR, float3{0, 0, 0}, float3{1, 0, 0}, float3{0, 0, -1}, 3);
		things[1] = plane(SCENE_WALL, float3{1, 1, 0}, float3{0, 0, 1}, float3{0, 1, 0}, 2);		// (z = +x: away from the head)
		physicsScene(things, 2, nullptr, up, eye);
		double time = 0;
		float3x4 pose = at(float3{0, 1, 0});
		physicsPlaced();
		for (int i = 0; i < 8; i++, time += FRAME) {
			pose.w.x = float(time * 3);
			physicsHeld(0, pose, time);
		}
		physicsLetGo(0, time - FRAME);
		float most = -1;
		run(&pose, 1, time, 0.6, [&](double, Pusher*) { most = max(most, pose.w.x); return 0; });
		bool rest = run(&pose, 1, time, 5, unpushed);
		check(most < 1 - HALF + 0.02f && most > 0.5f, "thrown: reaches the wall and does not go through it", most);
		check(rest && pose.w.x < 1 && iso::abs(pose.w.y - HALF) < 0.01f, "thrown: comes to rest on the floor", pose.w.x, pose.w.y);
	}
	{	// resting on the floor, a hand's ball sweeps through it at 0.5 m/s: it is pushed along; left alone after, it floats no more
		objects(1);
		physicsScene(nullptr, 0, &ground, up, eye);
		float3x4 pose = at(float3{0, HALF, 0});
		double time = 0;
		run(&pose, 1, time, 0.2, unpushed);
		check(iso::abs(pose.w.x) < 1e-6f && iso::abs(pose.w.y - HALF) < 1e-6f, "floating: does not move unpushed", pose.w.x, pose.w.y);
		double from = time;
		run(&pose, 1, time, 0.6, [&](double t, Pusher *p) {
			p[0] = Pusher{float3{-0.15f + float(t - from) * 0.5f, HALF, 0}, float3{0.5f, 0, 0}, 0.02f};
			return 1;
		});
		run(&pose, 1, time, 3, unpushed);
		check(pose.w.x > 0.05f, "pushed: moved along", pose.w.x);
		check(iso::abs(pose.w.y - HALF) < 0.01f, "pushed: still on the floor", pose.w.y);
	}

	{	// one box resting on the floor, another dropped onto it from 0.5 m: it lands and rests on top, the one below unmoved
		objects(2);
		physicsScene(nullptr, 0, &ground, up, eye);
		float3x4 poses[2] = {at(float3{0, HALF, 0}), at(float3{0.02f, 0.5f, 0})};
		double time = 0;
		physicsHeld(1, poses[1], time);
		physicsLetGo(1, time);
		bool rest = run(poses, 2, time, 5, unpushed);
		check(rest, "stacked: both come to rest");
		check(iso::abs(poses[1].w.y - 3 * HALF) < 0.01f && poses[1].y.y > 0.99f, "stacked: rests square on the other", poses[1].w.y, poses[1].y.y);
		check(iso::abs(poses[0].w.y - HALF) < 0.006f && iso::abs(poses[0].w.x) < 0.01f, "stacked: the one below stays", poses[0].w.x, poses[0].w.y);
	}
	{	// one box resting on the floor, another thrown along the floor at it at 2 m/s: the first is knocked along, and both rest
		objects(2);
		physicsScene(nullptr, 0, &ground, up, eye);
		float3x4 poses[2] = {at(float3{0.4f, HALF, 0}), at(float3{0, HALF + 0.002f, 0})};
		double time = 0;
		for (int i = 0; i < 8; i++, time += FRAME) {
			poses[1].w.x = float(time * 2);
			physicsHeld(1, poses[1], time);
		}
		physicsLetGo(1, time - FRAME);
		bool rest = run(poses, 2, time, 6, unpushed);
		check(rest, "knocked: both come to rest");
		check(poses[0].w.x > 0.45f, "knocked: the one hit moves on", poses[0].w.x);
		check(poses[1].w.x < poses[0].w.x - 2 * HALF + 0.01f, "knocked: the thrown one stays behind it", poses[1].w.x, poses[0].w.x);
		check(iso::abs(poses[0].w.y - HALF) < 0.01f && iso::abs(poses[1].w.y - HALF) < 0.01f, "knocked: both on the floor", poses[0].w.y, poses[1].w.y);
	}
	{	// a held box swept through one resting on the floor at 0.5 m/s: it is pushed out of the way
		objects(2);
		physicsScene(nullptr, 0, &ground, up, eye);
		float3x4 poses[2] = {at(float3{0, HALF, 0}), at(float3{-0.3f, HALF + 0.01f, 0})};
		double time = 0, from = time;
		run(poses, 2, time, 0.8, [&](double t, Pusher*) {
			poses[1].w.x = -0.3f + float(t - from) * 0.5f;
			physicsHeld(1, poses[1], t);
			return 0;
		});
		check(poses[0].w.x > poses[1].w.x + 2 * HALF - 0.02f, "held: the box swept pushes the other ahead of it", poses[0].w.x, poses[1].w.x);
	}
	{	// two boxes put overlapping by half (as in a model where one sits in a hollow of another): let go, both fall together and
		// rest, not flung apart
		objects(2);
		physicsScene(nullptr, 0, &ground, up, eye);
		float3x4 poses[2] = {at(float3{0, 0.3f, 0}), at(float3{HALF, 0.3f, 0})};
		double time = 0;
		letGo(poses, 2, time);
		bool rest = run(poses, 2, time, 4, unpushed);
		float apart = poses[1].w.x - poses[0].w.x;
		check(rest, "overlapping: both come to rest");
		check(iso::abs(apart - HALF) < 0.01f, "overlapping: they stay as they were put", apart);
	}
	{	// a ball dropped onto the edge of a resting box (its middle past the edge): it lands on the edge, rolls off and comes to rest on the floor
		objects(2, 1);
		physicsScene(nullptr, 0, &ground, up, eye);
		float3x4 poses[2] = {at(float3{0, HALF, 0}), at(float3{HALF * 1.3f, 0.4f, 0.01f})};
		double time = 0;
		physicsHeld(1, poses[1], time);
		physicsLetGo(1, time);
		// (its lowest while over the box: on the box's top, not through it)
		float lowest_over = 1;
		run(poses, 2, time, 0.5, [&](double, Pusher*) {
			if (poses[1].w.x < HALF * 1.5f)
				lowest_over = min(lowest_over, poses[1].w.y);
			return 0;
		});
		bool rest = run(poses, 2, time, 8, unpushed);
		check(lowest_over > 2 * HALF + 0.02f, "ball: lands on the edge, not through the box", lowest_over);
		check(rest, "ball: comes to rest");
		check(iso::abs(poses[1].w.y - HALF) < 0.01f && poses[1].w.x > HALF, "ball: rolls off onto the floor", poses[1].w.x, poses[1].w.y);
	}
	{	// the world changed (AR to VR): one resting on a table that has gone stays where it is; one let go a metre under the floor is put on it
		objects(2);
		physicsScene(nullptr, 0, &ground, up, eye);
		float3x4 poses[2] = {at(float3{0, 0.75f + HALF, 0}), at(float3{0.5f, -1, 0})};
		double time = 0;
		physicsPlaced();
		physicsHeld(1, poses[1], time);
		physicsLetGo(1, time);
		float lowest = 1;
		double from = time;
		run(poses, 2, time, 4, [&](double t, Pusher*) {
			if (t > from + 1.5 * FRAME)		// (after the first step, which a run's first call only starts the clock for: not climbing up through the floor)
				lowest = min(lowest, poses[1].w.y);
			return 0;
		});
		check(iso::abs(poses[0].w.y - (0.75f + HALF)) < 1e-6f, "world changed: resting, it stays where it is", poses[0].w.y);
		check(iso::abs(poses[1].w.y - HALF) < 0.006f && lowest > HALF - 0.01f, "world changed: put on the floor from under it", poses[1].w.y, lowest);
	}
	{	// a world whose up is z (VR's): dropped, it lands on its ground (z = 0), still upright
		objects(1);
		const float3x4 z_ground(float3{1, 0, 0}, float3{0, 1, 0}, float3{0, 0, 1}, float3(zero));
		physicsScene(nullptr, 0, &z_ground, float3{0, 0, 1}, float3{0, 0, 1.6f});
		float3x4 pose = at(float3{0.3f, -0.2f, 1});
		double time = 0;
		letGo(&pose, 1, time);
		bool rest = run(&pose, 1, time, 4, unpushed);
		check(rest && iso::abs(pose.w.z - HALF) < 0.006f, "z up: rests on the ground", pose.w.z);
		check(iso::abs(pose.w.x - 0.3f) < 0.01f && iso::abs(pose.w.y + 0.2f) < 0.01f, "z up: falls straight down", pose.w.x, pose.w.y);
	}
	{	// hung from a hand by a corner, a metre up: it swings down until its middle is under the hand, its corner in the hand; the hand
		// moved, it follows; let go, it falls to the floor
		objects(1);
		physicsScene(nullptr, 0, &ground, up, eye);
		float3x4 pose = at(float3{0, 1, 0});
		float3	corner = float3{HALF, HALF, HALF}, hand = apply(pose, corner);
		double	time = 0;
		physicsPlaced();
		run(&pose, 1, time, 6, [&](double t, Pusher*) { physicsHung(0, corner, hand, t); return 0; });
		float3	middle = pose.w, held = apply(pose, corner);
		check(len(held - hand) < 0.005f, "hung: its corner stays in the hand", len(held - hand));
		check(len(float3{middle.x - hand.x, 0, middle.z - hand.z}) < 0.01f && middle.y < hand.y - 0.07f, "hung: swung down, its middle under the hand",
			middle.x - hand.x, middle.y - hand.y, middle.z - hand.z);
		float3	from = hand;
		double	start = time;
		run(&pose, 1, time, 1, [&](double t, Pusher*) {
			hand = from + float3{0.3f, 0, 0} * float(min((t - start) / 0.5, 1.0));
			physicsHung(0, corner, hand, t);
			return 0;
		});
		held = apply(pose, corner);
		check(len(held - hand) < 0.01f, "hung: follows the hand", held.x - hand.x, held.y - hand.y, held.z - hand.z);
		physicsLetGo(0, time);
		bool rest = run(&pose, 1, time, 4, unpushed);
		float3 low;
		check(rest && physicsLowest(0, low) && iso::abs(low.y) < 0.008f, "hung: let go, falls to the floor", low.y);
	}
	{	// two boxes one on the other, as a file has them, touching: the upper let go, it stays there (it does not fall through)
		objects(2);
		physicsScene(nullptr, 0, &ground, up, eye);
		float3x4 poses[2] = {at(float3{0, HALF, 0}), at(float3{0.01f, 3 * HALF, 0})};
		double time = 0;
		physicsPlaced();
		run(poses, 2, time, 0.1, unpushed);
		physicsHeld(1, poses[1], time);
		physicsLetGo(1, time);
		bool rest = run(poses, 2, time, 3, unpushed);
		check(rest && iso::abs(poses[1].w.y - 3 * HALF) < 0.003f, "put touching: let go, it stays on the other", poses[1].w.y);
	}
	{	// two boxes put with an edge of each just touching (a box on its edge, another beside it the same, their edges along each other): what
		// little pushes them is apart, not up or down
		objects(2);
		physicsScene(nullptr, 0, nullptr, up, eye);
		const float across = HALF * iso::sqrt(2.f);
		float3x4 poses[2] = {at(float3{-across, 1, 0}, 0.7853982f), at(float3{across, 1, 0}, 0.7853982f)};
		double time = 0;
		physicsPlaced();
		letGo(poses, 2, time);
		run(poses, 2, time, 0.5, unpushed);
		check(iso::abs(poses[0].w.y - 1) < 0.001f && iso::abs(poses[1].w.y - 1) < 0.001f && poses[1].w.x - poses[0].w.x < 2 * across + 0.002f, "edges just touching: not flung", poses[0].w.y - 1, poses[1].w.x - poses[0].w.x);
	}
	{	// boxes whose own frames they are turned in (their faces square to nothing there), one dropped flat onto the other: no gap between
		const float c = iso::cos(0.7f), s = iso::sin(0.7f);
		const float3x4 turn(float3{c, s * 0.6f, s * 0.8f}, float3{-s, c * 0.6f, c * 0.8f}, float3{0, -0.8f, 0.6f}, float3(zero)), back = get_inverse(turn);
		physicsObjects(2);
		float3 corners[8];
		for (int i = 0; i < 8; i++)
			corners[i] = apply(turn, float3{i & 1 ? HALF : -HALF, i & 2 ? HALF : -HALF, i & 4 ? HALF : -HALF});
		physicsShape(0, corners, 8);
		physicsShape(1, corners, 8);
		physicsScene(nullptr, 0, &ground, up, eye);
		float3x4 poses[2] = {at(float3{0, HALF, 0}) * back, at(float3{0.01f, 3 * HALF + 0.1f, 0.01f}) * back};
		double time = 0;
		physicsHeld(1, poses[1], time);
		physicsLetGo(1, time);
		bool rest = run(poses, 2, time, 4, unpushed);
		check(rest && iso::abs(poses[1].w.y - 3 * HALF) < 0.003f, "turned in their frames: one rests flat on the other", poses[1].w.y);
	}
	{	// two dodecahedra, one dropped onto the other face to face (each 5 cm to a face): it rests there, 10 cm up, neither tipped nor slid
		const float g = (1 + iso::sqrt(5.f)) / 2, in = g * g / iso::sqrt(1 + g * g);
		float3	n = normalise(float3{0, 1, g}), x = float3{1, 0, 0}, y = cross(n, x), points[20];
		int		count = 0, facing = 0;
		for (int i = 0; i < 8; i++)
			points[count++] = float3{i & 1 ? 1.f : -1.f, i & 2 ? 1.f : -1.f, i & 4 ? 1.f : -1.f};
		for (int i = 0; i < 4; i++) {
			float p = i & 1 ? 1.f : -1.f, q = i & 2 ? 1.f : -1.f;
			points[count++] = float3{0, p / g, q * g};
			points[count++] = float3{p / g, q * g, 0};
			points[count++] = float3{p * g, 0, q / g};
		}
		for (auto &p : points)
			facing += dot(p, n) > in - 1e-4f;
		if (facing != 5) {		// (the faces' normals are the other way round of the two)
			n	= normalise(float3{0, g, 1});
			y	= cross(n, x);
		}
		for (auto &p : points)
			p *= 0.05f / in;
		// (its own frame's axes square to none of its faces: turned so that one is up)
		const float3x4 stand(float3{x.x, n.x, -y.x}, float3{x.y, n.y, -y.y}, float3{x.z, n.z, -y.z}, float3(zero));
		physicsObjects(2);
		physicsShape(0, points, 20);
		physicsShape(1, points, 20);
		physicsScene(nullptr, 0, &ground, up, eye);
		float3x4 poses[2] = {at(float3{0, 0.05f, 0}) * stand, at(float3{0.004f, 0.2f, 0.003f}) * stand};
		double time = 0;
		physicsHeld(1, poses[1], time);
		physicsLetGo(1, time);
		bool rest = run(poses, 2, time, 4, unpushed);
		check(rest && iso::abs(poses[1].w.y - 0.15f) < 0.003f && dot(poses[1] * float3(n), up) > 0.9999f, "dodecahedra: one rests on the other's face", poses[1].w.y, dot(poses[1] * float3(n), up));
		check(len(float3{poses[1].w.x - 0.004f, 0, poses[1].w.z - 0.003f}) < 0.003f, "dodecahedra: it does not slide off sideways", poses[1].w.x, poses[1].w.z);
	}
	{	// a long bar dropped across another (no corner of either in the other): it lies on it, level
		physicsObjects(2);
		for (int k = 0; k < 2; k++) {
			float3 corners[8], half = k ? float3{0.15f, 0.01f, 0.01f} : float3{0.01f, 0.01f, 0.15f};
			for (int i = 0; i < 8; i++)
				corners[i] = float3{i & 1 ? half.x : -half.x, i & 2 ? half.y : -half.y, i & 4 ? half.z : -half.z};
			physicsShape(k, corners, 8);
		}
		physicsScene(nullptr, 0, &ground, up, eye);
		float3x4 poses[2] = {at(float3{0, 0.01f, 0}), at(float3{0, 0.1f, 0})};
		double time = 0;
		physicsHeld(1, poses[1], time);
		physicsLetGo(1, time);
		bool rest = run(poses, 2, time, 4, unpushed);
		check(rest && iso::abs(poses[1].w.y - 0.03f) < 0.003f && poses[1].y.y > 0.999f, "crossed bars: one lies level on the other", poses[1].w.y, poses[1].y.y);
	}
	{	// a sheet with no thickness and a bare line, each dropped onto a box: the sheet lies on it, and the line comes to no harm
		objects(3);
		float3 sheet[4] = {{-HALF, 0, -HALF}, {HALF, 0, -HALF}, {HALF, 0, HALF}, {-HALF, 0, HALF}}, line[2] = {{-HALF, 0, 0}, {HALF, 0, 0}};
		physicsShape(1, sheet, 4);
		physicsShape(2, line, 2);
		physicsScene(nullptr, 0, &ground, up, eye);
		float3x4 poses[3] = {at(float3{0, HALF, 0}), at(float3{0.01f, 0.2f, 0}), at(float3{0, 0.3f, 0.01f})};
		double time = 0;
		for (int k = 1; k < 3; k++) {
			physicsHeld(k, poses[k], time);
			physicsLetGo(k, time);
		}
		run(poses, 3, time, 4, unpushed);
		check(iso::abs(poses[1].w.y - 2 * HALF) < 0.004f, "a sheet: lies on the box", poses[1].w.y);
		check(poses[2].w.y > -0.01f && poses[2].w.y < 0.3f, "a line: falls, and stops", poses[2].w.y);
	}
	{	// a finger tip just past a box's corner, nearer than its size to each of the corner's faces but not to the corner: it does not push it
		objects(1);
		physicsScene(nullptr, 0, &ground, up, eye);
		float3x4 pose = at(float3{0, HALF, 0});
		double	time = 0;
		const float tip = 0.02f, off = tip * 0.8f;
		physicsPlaced();
		run(&pose, 1, time, 0.5, [&](double, Pusher *p) { p[0] = Pusher{float3{HALF + off, 2 * HALF + off, HALF + off}, float3(zero), tip}; return 1; });
		check(len(pose.w - float3{0, HALF, 0}) < 1e-6f, "a finger past a corner: does not touch it", len(pose.w - float3{0, HALF, 0}));
	}
	// Round ones: a ball (its middle and its radius), and a 10 cm box with its edges rounded by 1.5 cm
	const float3	middle = float3(zero);
	const float		R = 0.015f;
	float3			inner[8];
	for (int i = 0; i < 8; i++)
		inner[i] = float3{i & 1 ? 1.f : -1.f, i & 2 ? 1.f : -1.f, i & 4 ? 1.f : -1.f} * (HALF - R);
	{	// a ball let go rolling at 0.5 m/s: it rolls (no slipping, no bobbing up and down), slows, and stops by itself within a few metres
		physicsObjects(1);
		physicsShape(0, &middle, 1, HALF);
		physicsScene(nullptr, 0, &ground, up, eye);
		float3x4 pose = at(float3{0, HALF, 0});
		double time = 0;
		for (int i = 0; i < 8; i++, time += FRAME) {
			pose.w.x = float(time * 0.5);
			physicsHeld(0, pose, time);
		}
		physicsLetGo(0, time - FRAME);
		float	high = 0, low = 1, turn = 0, went = 0;
		float3x4 was = pose;
		run(&pose, 1, time, 0.5, unpushed);
		was = pose;
		for (int i = 0; i < 20; i++) {
			run(&pose, 1, time, 0.02, [&](double, Pusher*) { high = max(high, pose.w.y); low = min(low, pose.w.y); return 0; });
			turn += iso::asin(min(len(cross(was.x, pose.x)), 1.f));
			went += pose.w.x - was.w.x;
			was = pose;
		}
		check(went > 0.02f && iso::abs(turn * HALF / went - 1) < 0.05f, "ball: rolls without slipping", went, turn * HALF);
		check(high - low < 0.0005f && iso::abs(low - HALF) < 0.003f, "ball: rolls level", low, high);
		bool rest = run(&pose, 1, time, 8, unpushed);
		check(rest && pose.w.x > 0.2f && pose.w.x < 4, "ball: stops by itself", pose.w.x);
	}
	{	// a rounded box dropped tilted: it lies flat on its face, as high as a sharp one; and another dropped on it lies flat on that
		physicsObjects(2);
		physicsShape(0, inner, 8, R);
		physicsShape(1, inner, 8, R);
		physicsScene(nullptr, 0, &ground, up, eye);
		float3x4 poses[2] = {at(float3{0, 0.3f, 0}, 0.3f), at(float3{2, HALF, 0})};
		double time = 0;
		letGo(poses, 1, time);
		bool rest = run(poses, 2, time, 5, unpushed);
		float flat = max(max(iso::abs(poses[0].x.y), iso::abs(poses[0].y.y)), iso::abs(poses[0].z.y));
		check(rest && flat > 0.999f && iso::abs(poses[0].w.y - HALF) < 0.004f, "rounded box: lies on its face", poses[0].w.y, flat);
		poses[1].w = poses[0].w + float3{0.01f, 0.2f, 0.01f};
		physicsHeld(1, poses[1], time);
		physicsLetGo(1, time);
		rest = run(poses, 2, time, 4, unpushed);
		check(rest && iso::abs(poses[1].w.y - 3 * HALF) < 0.005f && poses[1].y.y > 0.999f, "rounded boxes: one flat on the other", poses[1].w.y, poses[1].y.y);
	}
	{	// a finger tip where a sharp box's corner would be, but outside the rounded one: it does not push it; a little further in it does
		physicsObjects(1);
		physicsShape(0, inner, 8, R);
		physicsScene(nullptr, 0, &ground, up, eye);
		float3x4 pose = at(float3{0, HALF, 0});
		double	time = 0;
		const float tip = 0.005f, gap = (R + tip) / iso::sqrt(3.f);		// (its middle this far along each axis from the inner corner: touching)
		float3	corner = pose.w + float3(HALF - R);
		physicsPlaced();
		run(&pose, 1, time, 0.5, [&](double, Pusher *p) { p[0] = Pusher{corner + float3(gap + 0.001f), float3(zero), tip}; return 1; });
		check(len(pose.w - float3{0, HALF, 0}) < 1e-6f, "rounded corner: a finger just off it does not touch", len(pose.w - float3{0, HALF, 0}));
		run(&pose, 1, time, 0.5, [&](double, Pusher *p) { p[0] = Pusher{corner + float3(gap - 0.006f), float3(zero), tip}; return 1; });
		check(len(pose.w - float3{0, HALF, 0}) > 0.001f, "rounded corner: a finger in it pushes", len(pose.w - float3{0, HALF, 0}));
	}
	{	// a round-ended rod (a line and a radius) dropped across a bar: it lies on it, level
		physicsObjects(2);
		float3 bar[8], rod[2] = {{-0.1f, 0, 0}, {0.1f, 0, 0}};
		for (int i = 0; i < 8; i++)
			bar[i] = float3{i & 1 ? 0.02f : -0.02f, i & 2 ? 0.01f : -0.01f, i & 4 ? 0.15f : -0.15f};
		physicsShape(0, bar, 8);
		physicsShape(1, rod, 2, 0.01f);
		physicsScene(nullptr, 0, &ground, up, eye);
		float3x4 poses[2] = {at(float3{0, 0.01f, 0}), at(float3{0, 0.1f, 0})};
		double time = 0;
		physicsHeld(1, poses[1], time);
		physicsLetGo(1, time);
		bool rest = run(poses, 2, time, 4, unpushed);
		check(rest && iso::abs(poses[1].w.y - 0.03f) < 0.004f && iso::abs(poses[1].x.y) < 0.02f, "rod: lies level across a bar", poses[1].w.y, poses[1].x.y);
	}
	{	// a ball rolled off a table (a box 0.75 m high): over its edge, down to the floor, and not through anything
		physicsObjects(1);
		physicsShape(0, &middle, 1, HALF);
		SceneThing things[2];
		things[0] = plane(SCENE_FLOOR, float3{0, 0, 0}, float3{1, 0, 0}, float3{0, 0, -1}, 5);
		memset(&things[1], 0, sizeof things[1]);
		things[1].label = SCENE_TABLE;
		float id[16] = {1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1};
		memcpy(things[1].pose, id, sizeof id);
		things[1].boxed = true;
		float lo[3] = {-0.5f, 0, -0.4f}, hi[3] = {0.5f, 0.75f, 0.4f};
		memcpy(things[1].lo, lo, sizeof lo);
		memcpy(things[1].hi, hi, sizeof hi);
		physicsScene(things, 2, nullptr, up, eye);
		float3x4 pose = at(float3{0.3f, 0.75f + HALF, 0});
		double time = 0;
		for (int i = 0; i < 8; i++, time += FRAME) {
			pose.w.x = 0.3f + float(time * 0.8);
			physicsHeld(0, pose, time);
		}
		physicsLetGo(0, time - FRAME);
		float nearest = 1;		// (its middle to the table's edge)
		run(&pose, 1, time, 2, [&](double, Pusher*) { nearest = min(nearest, len(float2{pose.w.x - min(pose.w.x, 0.5f), pose.w.y - min(pose.w.y, 0.75f)})); return 0; });
		bool rest = run(&pose, 1, time, 10, unpushed);
		check(nearest > HALF - 0.006f, "ball: over a table's edge, not through it", nearest);
		check(rest && pose.w.x > 0.5f + HALF && iso::abs(pose.w.y - HALF) < 0.004f, "ball: ends on the floor", pose.w.x, pose.w.y);
	}
	{	// how long the two of the most points (balls) take, lying together on the floor against a held one: a step's worst
		objects(3, 0);
		physicsScene(nullptr, 0, &ground, up, eye);
		float3x4 poses[3] = {at(float3{0, HALF, 0}), at(float3{2 * HALF, HALF, 0}), at(float3{HALF, 2.7f * HALF, 0})};
		double	time = 0;
		physicsPlaced();
		run(poses, 3, time, 0.1, unpushed);
		letGo(poses, 2, time);
		timespec t0, t1;
		clock_gettime(CLOCK_MONOTONIC, &t0);
		const int frames = 200;
		for (int i = 0; i < frames; i++, time += FRAME) {
			physicsHeld(2, poses[2], time);
			physicsStep(poses, 3, time, nullptr, 0);
		}
		clock_gettime(CLOCK_MONOTONIC, &t1);
		float ms = ((t1.tv_sec - t0.tv_sec) * 1e3f + (t1.tv_nsec - t0.tv_nsec) * 1e-6f) / frames;
		check(ms < 2, "three balls touching: milliseconds a frame", ms);
	}
	// Soft: a 10 cm box's cage over its box
	const float3x4 cage(float3{2 * HALF, 0, 0}, float3{0, 2 * HALF, 0}, float3{0, 0, 2 * HALF}, float3(-HALF));
	auto	bendOf = [](float3 *moves) { return physicsBent(0, moves); };
	auto	most = [](const float3 *moves) { float m = 0; for (int i = 0; i < SOFT_POINTS; i++) m = max(m, len(moves[i])); return m; };
	auto	top = [](const float3 *moves) { float m = 0; for (int z = 0; z < SOFT_SIDE; z++) for (int x = 0; x < SOFT_SIDE; x++) m += moves[x + SOFT_SIDE * (SOFT_SIDE - 1 + SOFT_SIDE * z)].y; return m / (SOFT_SIDE * SOFT_SIDE); };
	{	// dropped from 30 cm: it squashes as it lands (its top comes down further than its bottom), wobbles, comes back to its shape,
		// and rests where a rigid one would
		objects(1);
		physicsScene(nullptr, 0, &ground, up, eye);
		physicsSoft(0, &cage);
		float3x4 pose = at(float3{0, 0.3f + HALF, 0});
		double	time = 0;
		float	squash = 0, widest = 0;
		letGo(&pose, 1, time);
		bool rest = run(&pose, 1, time, 4, [&](double, Pusher*) {
			float3 m[SOFT_POINTS];
			if (bendOf(m)) {
				squash = min(squash, top(m));
				widest = max(widest, most(m));
			}
			return 0;
		});
		float3 m[SOFT_POINTS];
		check(squash < -0.004f, "soft dropped: its top squashes down as it lands", squash);
		check(widest < HALF, "soft dropped: bent less than half its size", widest);
		check(rest && !bendOf(m), "soft dropped: comes to rest, back to its shape");
		check(iso::abs(pose.w.y - HALF) < 0.006f && pose.y.y > 0.999f, "soft dropped: rests on the floor, upright", pose.w.y, pose.y.y);
	}
	{	// set down on the floor: it stays unbent (its cage's bottom is not pushed by the floor it rests on)
		objects(1);
		physicsScene(nullptr, 0, &ground, up, eye);
		physicsSoft(0, &cage);
		float3x4 pose = at(float3{0, HALF, 0});
		double	time = 0;
		float	widest = 0;
		letGo(&pose, 1, time);
		run(&pose, 1, time, 2, [&](double, Pusher*) { float3 m[SOFT_POINTS]; if (bendOf(m)) widest = max(widest, most(m)); return 0; });
		check(widest < 0.001f, "soft set down: stays unbent", widest);
	}
	{	// resting on the floor, pressed 1 cm into its top by a finger tip: it dents there while pressed, stays on the floor, and springs
		// back when the finger goes
		objects(1);
		physicsScene(nullptr, 0, &ground, up, eye);
		physicsSoft(0, &cage);
		float3x4 pose = at(float3{0, HALF, 0});
		double	time = 0, start;
		letGo(&pose, 1, time);
		run(&pose, 1, time, 1, unpushed);
		const float tip = 0.01f;
		float	dent = 0;
		start = time;
		run(&pose, 1, time, 1, [&](double t, Pusher *p) {
			float in = 0.01f * float(min((t - start) / 0.3, 1.0));
			p[0] = Pusher{float3{0, 2 * HALF + tip - in, 0}, float3{0, t - start < 0.3 ? -0.033f : 0.f, 0}, tip};
			float3 m[SOFT_POINTS];
			if (bendOf(m))
				dent = min(dent, m[1 + SOFT_SIDE * (SOFT_SIDE - 1 + SOFT_SIDE * 1)].y);
			return 1;
		});
		check(dent < -0.003f, "soft pressed: dents under the finger", dent);
		check(iso::abs(pose.w.y - HALF) < 0.006f, "soft pressed: stays on the floor", pose.w.y);
		float3 m[SOFT_POINTS];
		run(&pose, 1, time, 3, unpushed);
		check(!bendOf(m), "soft pressed: springs back once let be");
	}
	{	// held by a corner and swung 30 cm sideways in a fifth of a second: the far side lags (bends), the corner in the hand does not; held
		// still, it comes back to its shape
		objects(1);
		physicsScene(nullptr, 0, &ground, up, eye);
		physicsSoft(0, &cage);
		float3x4 pose = at(float3{0, 1, 0});
		float3	grip = float3{HALF, HALF, HALF};
		double	time = 0, start = 0;
		float	far_lag = 0, held_lag = 0;
		run(&pose, 1, time, 0.5, [&](double t, Pusher*) {
			pose.w = float3{0.3f * float(min((t - start) / 0.2, 1.0)), 1, 0};
			physicsHeld(0, pose, t, &grip, 1);
			float3 m[SOFT_POINTS];
			if (bendOf(m)) {
				far_lag	= max(far_lag, len(m[0]));
				held_lag = max(held_lag, len(m[SOFT_POINTS - 1]));
			}
			return 0;
		});
		check(far_lag > 0.003f, "soft swung: its far side lags", far_lag);
		check(held_lag < 0.001f, "soft swung: the corner in the hand stays there", held_lag);
		run(&pose, 1, time, 2, [&](double t, Pusher*) { physicsHeld(0, pose, t, &grip, 1); return 0; });
		float3 m[SOFT_POINTS];
		check(!bendOf(m) || most(m) < 0.0005f, "soft swung: held still, back to its shape", bendOf(m) ? most(m) : 0);
		physicsSoft(0, nullptr);
		check(!bendOf(m), "made rigid: not bent");
	}
	{	// how far a point is from an object: from a turned box's face, edge and corner, inside it, and past the most asked for
		objects(1);
		const float3x4	pose = at(float3{0.2f, 1, 0.3f}, 0.5f);
		auto	from = [&](float3 p, float most = 0.1f) {
			float d = -1;
			return physicsDistance(0, pose, apply(pose, p), most, d) ? d : -1;
		};
		auto	is = [&](const char *what, float d, float want) { check(iso::abs(d - want) < 1e-4f, what, d, want); };
		is("distance: from a face", from(float3{HALF + 0.02f, 0.01f, 0}), 0.02f);
		is("distance: from an edge", from(float3{HALF + 0.03f, HALF + 0.04f, 0.01f}), 0.05f);
		is("distance: from a corner", from(float3{HALF + 0.02f, HALF + 0.02f, HALF + 0.01f}), 0.03f);
		is("distance: inside", from(float3{0.01f, 0.02f, 0}), 0);
		check(from(float3{HALF + 0.12f, 0, 0}) == infinity, "distance: further than asked");
		// a ball (its middle, grown), twice the size: from its surface, not its box's corner
		const float3	middle(zero);
		physicsShape(0, &middle, 1, HALF);
		const float3x4	twice(float3{2, 0, 0}, float3{0, 2, 0}, float3{0, 0, 2}, float3{0, 1, 0});
		const float3	corner = float3(2 * HALF);
		float	d = -1;
		physicsDistance(0, twice, twice.w + corner, 0.2f, d);
		is("distance: a ball from its box's corner", d, len(corner) - 2 * HALF);
		physicsDistance(0, twice, twice.w + float3{0.09f, 0, 0}, 0.2f, d);
		is("distance: inside a ball", d, 0);
		physicsObjects(1);
		check(!physicsDistance(0, twice, middle, 1, d), "distance: none without a shape");
	}
	printf("%s\n", failures ? "FAILED" : "all ok");
	return failures ? 1 : 0;
}
