// The model's objects as rigid bodies in the room (see physics.h). Each frame is split into a few steps; in each, gravity, then every
// contact: each hull point of a moving object inside the floor, a wall or a piece of furniture; each pusher touching an object; and where
// two objects' hulls meet (the engine's GJK and EPA, and their faces). Impulses at the contacts (sequential impulses, each contact's total
// kept to pushing, its friction to a cone) are found over a few rounds, then the bodies move on. A contact deeper than a little is pushed
// out over a few steps (a bias on its speed), not at once. An object rests (floats, asleep, and is something the others meet as fixed)
// once it has been touching something and nearly still for a moment; it wakes when a moving or held object, or a pusher, touches it.
// A held object moves as the hand takes it and meets the others as something that is not pushed back; one hung from a hand moves under
// its own steam (falls, swings, knocks into things) but for the point the hand holds, which goes where the hand does (a joint, solved
// with the contacts). A soft one's cage of points bends after each step (bend): pulled back to its shape there and to its neighbours,
// kept to the hands that hold it, pressed in by the pushers that press it and kept out of what it meets.
#include "physics.h"
#include "matrices.h"
#include "base/strings.h"
#include "maths/simplex.h"

namespace iso {

namespace {

const float		GRAVITY		= 9.81f;	// metres a second, each second, against `up`
const int		STEPS		= 4;		// a frame's steps
const int		ROUNDS		= 40;		// rounds of impulses a step (a box landing off-centre on another needs this many)
const float		BOUNCE		= 0.3f;		// how much of its speed into a surface a body keeps coming off it
const float		BOUNCE_FROM	= 0.6f;		// metres a second into it, below which it does not bounce (else it would jitter at rest)
const float		FRICTION	= 0.5f;
const float		ROLLING		= 0.03f;	// how hard it is to roll something round: the turning that stops it, over its radius and how hard it is pressed
const float		SLOP		= 0.002f;	// metres a point may be inside something without being pushed out
const float		PUSH_OUT	= 0.2f;		// the share of how deep it is pushed out each step
const float		MOST_OUT	= 1;		// metres a second, at most, it is pushed out at
const float		MARGIN		= 0.001f;	// metres from something that a point already meets it (not yet touching: it may come no closer
										// than touching in the step); and so a flat object has some thickness
const float		THINNEST	= 0.005f;	// metres: half the size of an object, at least, for its mass and how it turns
const float		WALL_DEPTH	= 0.3f;		// how far behind a wall a point is still pushed out of it (further: it is past it, in another room)
const float		TOP_DEPTH	= 0.1f;		// and behind a surface with no box under it (a table's top alone)
const float		REST_SPEED	= 0.03f, REST_TURN = 0.3f, REST_TIME = 0.4f;
const float		WAKE_SPEED	= 0.03f, WAKE_DEPTH = 4 * SLOP;	// how fast, or how deep, something touching a resting object wakes it
const float		MOST_SPEED	= 10;		// metres a second, thrown
const float		LOST		= 30;		// metres from where it set off, past which it is stopped (it went through something)
const float		HANG_PULL	= 0.3f;		// the share of how far a hung object's point is from the hand it is pulled back each step
const int		MOST_CONTACTS = 2048;
// soft objects (physicsSoft)
const float		SOFT_WAVE	= 10;		// metres a second: an object's size over this is about how long it takes to spring back
const float		SOFT_PULL_MOST = 0.5f;	// the share of the way back to its shape a cage's point is pulled each step, at most (a small object's)
const float		SOFT_LINK	= 0.5f;		// the pull to its neighbours, beside that back to its shape
const float		SOFT_DAMP	= 6;		// per second: how fast a wobble dies away
const float		SOFT_GRIP	= 1.5f;		// cage cells round where a hand holds it that are kept to the hand
const float		SOFT_DENT	= 1.2f;		// and round where something presses it that are pressed in
const float		SOFT_GIVE	= 0.5f, SOFT_GIVE_MOST = 0.02f;	// how far (cage cells; metres at most) a pusher sinks into it before it is pushed
const float		SOFT_STILL	= 0.0002f;	// metres off its shape (and ten times that a second going) below which a cage is taken as unbent
const float		SOFT_JUMP	= 0.2f;		// metres its shape moves in a step past which it was put there, not moved: unbent there
const int		MOST_DENTS	= 64;
const float		SNAP		= 0.0001f;	// metres: how much further than the least way out of each other a face's may be, and be taken instead
const float		FLAT		= 1e-4f;	// how far off a face a point may be, and be on it (of the object's reach)

// the room's things
struct Plane {
	float3x4	frame, inverse;
	bool		everywhere;				// (the floor and the ceiling: no outline needed, and no depth past which it lets go)
	float		depth;
	int			corners;
	float2		outline[SCENE_CORNERS];
};
struct Box {
	float3x4	frame, inverse;
	float3		lo, hi;
};
Plane			planes[SCENE_MOST + 1];
Box				boxes[SCENE_MOST];
int				plane_count, box_count;
bool			floored;				// whether there is a floor (without one nothing falls)
float3			up = {0, 1, 0};			// which way is up (unit), as physicsScene was told

// the objects
enum State { FLOATING, MOVING, HELD, HUNG };
bool moves(State s) { return s == MOVING || s == HUNG; }		// (moved by the physics: gravity, contacts)
struct Past { double time; float3x4 pose; };
const int		PAST = 8;

// a face of an object's hull: its normal (out, unit), how far along that it is, and its corners (in Object::corners), anticlockwise from outside
struct Side {
	float3	n;
	float	out;
	int		first, count;
};

// Its shape is the hull of its points (its core) grown all round by `round`, a ball's radius: 0 for one with sharp edges
struct Object {
	dynamic_array<float3>	points;
	float		round;					// (its own units, as the points)
	dynamic_array<Side>		sides;		// its core's faces (its own frame and units; none if it is a line or a point)
	dynamic_array<uint8>	corners;	// their corners, each one of its points
	float3		middle, half;			// its box
	float		reach;					// how far its furthest point is from its middle
	State		state;
	float3		velocity, spin;			// metres and radians a second, in the room (a held one's: as the hand moves it)
	double		still_since;
	float3		start;					// where it set off from
	bool		touching;				// (this frame)
	bool		off;					// (this frame: its pose is no use, a NaN or of no size, so nothing meets it)
	Past		past[PAST];				// where it was held, the last few frames
	int			pasts;
};
Object			objects[PHYSICS_MOST];
int				object_count;
// what a hung object hangs by: its point (in its own frame) and where the hand had it last frame and has it now (the room's); and this
// step, from its middle to the point, the speed the point is to have along each axis, and how an impulse there changes its speed
struct Joint {
	float3	point, from, to;
	float3	r, target;
	float	k[3];
};
Joint			joints[PHYSICS_MOST];
uint64			ignored[PHYSICS_MOST];	// the pairs that overlapped where they were put, until they are apart (a bit for each other)
bool			fresh;					// put somewhere since the last step (which finds the pairs that overlap)

// A soft object's cage: where each point is in its own frame unbent, and in the room each point, how fast it goes and where its shape
// had it last step; its bend, as physicsBent gives it; its pose at the end of the last frame (a held one goes from there to where the hand
// has it over a frame's steps), where the hands hold it this frame (its own frame), and a cell's size (its own units, the longest side's)
struct Soft {
	bool		on, bent, fresh;
	float3		rest[SOFT_POINTS];
	float3		at[SOFT_POINTS], speed[SOFT_POINTS], goal[SOFT_POINTS];
	float3		moved[SOFT_POINTS];
	float3x4	was;
	float3		grips[2];
	int			grip_count;
	float		cell;
};
Soft			softs[PHYSICS_MOST];
// something pressing a soft object this step: where it meets its hull, the way it presses (in) and how deep
struct Dent {
	int		k;
	float3	at, n;
	float	depth;
};
Dent			dents[MOST_DENTS];
int				dent_count;
// the cage's edges, each two points' numbers: along each axis, and across each cell's body
struct Link { uint8 a, b; };
const int		SOFT_CELLS = (SOFT_SIDE - 1) * (SOFT_SIDE - 1) * (SOFT_SIDE - 1);
Link			links[3 * SOFT_SIDE * SOFT_SIDE * (SOFT_SIDE - 1) + 4 * SOFT_CELLS];
int				link_count;
int				cagePoint(int x, int y, int z) { return x + SOFT_SIDE * (y + SOFT_SIDE * z); }
double			last_time;

bool		sane(float3 v)						{ return all(abs(v) < 1e30f); }		// (false for a NaN too)
bool		sane(const float3x4 &m)				{ return sane(m.x) && sane(m.y) && sane(m.z) && sane(m.w) && len(m.x) > 1e-12f; }

// whether a point of a plane is inside its outline (crossings of a line from it)
bool inside(const Plane &p, float x, float y) {
	bool in = false;
	for (int i = 0, j = p.corners - 1; i < p.corners; j = i++) {
		float2 a = p.outline[i], b = p.outline[j];
		if ((a.y > y) != (b.y > y) && x < a.x + (y - a.y) * (b.x - a.x) / (b.y - a.y))
			in = !in;
	}
	return in;
}

// how deep a point (in an object's frame) is inside its core's faces, and through which it is least deep; negative outside (as far as
// `outside` below zero, past which it stops looking)
float depthIn(const Object &o, float3 p, int &through, float outside = -infinity) {
	through = 0;
	if (!o.sides.size())
		return -infinity;
	float least = infinity;
	for (int i = 0, n = int(o.sides.size()); i < n; i++) {
		float d = o.sides[i].out - dot(p, o.sides[i].n);
		if (d < least) {
			least	= d;
			through	= i;
			if (least < outside)
				break;
		}
	}
	return least;
}

// An object's body this step: where it is and how it is turned, and how it takes an impulse: a box's at its size, of a uniform density
// (its mass the box's volume); none (fixed) unless it moves under its own steam
struct Body {
	float3		c;						// its middle in the room
	float3		axes[3];				// its frame's axes, made unit
	float		scale;					// metres to its units
	float		inv_mass;
	float3		inertia_inv;			// about its own axes
	float3x4	inverse;				// the room into its frame
	float3 inv(float3 v) const {		// the inverse inertia in the room's frame, times v
		float3 l = float3{dot(axes[0], v), dot(axes[1], v), dot(axes[2], v)} * inertia_inv;
		return axes[0] * l.x + axes[1] * l.y + axes[2] * l.z;
	}
};
Body			bodies[PHYSICS_MOST];

void place(int k, const float3x4 &pose) {
	Body	&b	= bodies[k];
	float	s	= len(pose.x);
	b.c			= pose * position3(objects[k].middle);
	b.axes[0]	= pose.x / s;
	b.axes[1]	= pose.y / s;
	b.axes[2]	= pose.z / s;
	b.scale		= s;
	b.inverse	= get_inverse(pose);
	b.inv_mass	= 0;
	b.inertia_inv = float3(zero);
}

void weigh(int k) {
	Body	&b	= bodies[k];
	if (!moves(objects[k].state)) {
		b.inv_mass		= 0;
		b.inertia_inv	= float3(zero);
		return;
	}
	float3	a	= max(objects[k].half * b.scale, float3(THINNEST)), a2 = a * a;
	float	m	= 8 * a.x * a.y * a.z;
	b.inv_mass	= 1 / m;
	b.inertia_inv = float3{3 / (a2.y + a2.z), 3 / (a2.z + a2.x), 3 / (a2.x + a2.y)} / m;
}

float3 velocityAt(int k, float3 r) {
	return objects[k].velocity + cross(objects[k].spin, r);
}

void push(int k, float3 r, float3 impulse) {
	const Body &b = bodies[k];
	if (!b.inv_mass)
		return;
	objects[k].velocity	+= impulse * b.inv_mass;
	objects[k].spin		+= b.inv(cross(r, impulse));
}

struct Contact {
	int		a, b;				// what it is of (a) and what it meets (b: an object, or -1, the room or a hand's)
	float3	ra, rb, n;			// from each middle to it; its normal (out of b)
	float3	t1, t2;				// two ways across it, square to each other and to n, its friction's
	float3	u;					// how fast b is going there, when it is not an object
	float	depth;
	float	target;				// the speed out along n it is to have
	float	kn, k1, k2;			// 1 over how much an impulse along n (and t1, t2) changes the speed there
	float	ln;					// the impulses so far: along n, and across
	float2	lt;
	float	roll, kr;			// how round they are there (metres), and 1 over (at least) how much a turning impulse changes their turning
	float3	lr;					// the turning impulses so far
};
Contact			contacts[MOST_CONTACTS];
int				contact_count;

void add(int a, int b, float3 at, float3 normal, float depth, float3 u = float3(zero)) {
	if (contact_count == MOST_CONTACTS)
		return;
	Contact	&c	= contacts[contact_count++];
	c.a		= a;
	c.b		= b;
	c.ra	= at - bodies[a].c;
	c.rb	= b >= 0 ? at - bodies[b].c : float3(zero);
	c.n		= normal;
	c.u		= u;
	c.depth	= depth;
}

float3 relative(const Contact &c) {
	return velocityAt(c.a, c.ra) - (c.b >= 0 ? velocityAt(c.b, c.rb) : c.u);
}

// 1 over how much an impulse along n at a contact changes the speed between its two there (0: neither moves)
float massAlong(const Contact &c, float3 n) {
	const Body	&a = bodies[c.a];
	float		k = a.inv_mass + dot(n, cross(a.inv(cross(c.ra, n)), c.ra));
	if (c.b >= 0) {
		const Body &b = bodies[c.b];
		k += b.inv_mass + dot(n, cross(b.inv(cross(c.rb, n)), c.rb));
	}
	return k > 1e-12f ? 1 / k : 0;
}

// each of a moving object's points (or the ball round it) inside something of the room's
void roomContacts(int k, const float3x4 &pose) {
	const float	round = objects[k].round * bodies[k].scale;
	for (auto &q : objects[k].points) {
		float3 p = pose * position3(q);
		for (int i = 0; i < plane_count; i++) {
			const Plane &pl = planes[i];
			float3	n = normalise(pl.frame.z), at = p - n * round, l = pl.inverse * position3(at);
			if (l.z < MARGIN && (pl.everywhere || (l.z > -pl.depth && inside(pl, l.x, l.y))))
				add(k, -1, at, n, -l.z);
		}
		for (int i = 0; i < box_count; i++) {
			const Box &bx = boxes[i];
			float3 l = bx.inverse * position3(p);
			if (any(l <= bx.lo - (MARGIN + round)) || any(l >= bx.hi + (MARGIN + round)))
				continue;
			// a ball whose middle is outside: away from the box's nearest point to it
			float3	from = l - min(max(l, bx.lo), bx.hi);
			float	off = len(from);
			if (round && off > 1e-6f) {
				float3 n = normalise((bx.frame * from));
				if (off < round + MARGIN)
					add(k, -1, p - n * round, n, round - off);
				continue;
			}
			// out through the nearest face
			float3	lo = l - bx.lo, hi = bx.hi - l;
			float	d = lo.x;
			float3	axis = float3{-1, 0, 0};
			if (hi.x < d) { d = hi.x; axis = float3{1, 0, 0}; }
			if (lo.y < d) { d = lo.y; axis = float3{0, -1, 0}; }
			if (hi.y < d) { d = hi.y; axis = float3{0, 1, 0}; }
			if (lo.z < d) { d = lo.z; axis = float3{0, 0, -1}; }
			if (hi.z < d) { d = hi.z; axis = float3{0, 0, 1}; }
			axis = normalise((bx.frame * axis));
			add(k, -1, p - axis * round, axis, d + round);
		}
	}
}

// The points of the two being looked at, in the room's directions, from b's middle and over the two's reach (so about 1 in size, which
// the simplex and its tolerances want)
struct Placed {
	float3	points[PHYSICS_POINTS];
	int		count;
	position3 operator()(param(float3) v) const {
		int		best = 0;
		float	most = -infinity;
		for (int i = 0; i < count; i++) {
			float d = dot(points[i], v);
			if (d > most) {
				most	= d;
				best	= i;
			}
		}
		return position3(points[best]);
	}
	float along(float3 v) const { return dot(float3((*this)(v)), v); }
};
Placed			placed[2];				// a's, b's

float3 turned(const Body &b, float3 v) { return b.axes[0] * v.x + b.axes[1] * v.y + b.axes[2] * v.z; }

// How deep a point (the room's) is inside an object, metres (negative outside: how far from it, as far as `outside` below zero, past which
// it is only that), and the way out there: through the nearest face from within its core, else away from the core's nearest point
float depthOf(int k, const float3x4 &pose, float3 p, float3 &out, float outside) {
	const Object	&o = objects[k];
	const Body		&b = bodies[k];
	const float		round = o.round * b.scale, size = o.reach * b.scale;
	out = up;
	if (o.sides.size()) {
		int		through;
		float	in = depthIn(o, b.inverse * position3(p), through, (outside - round) / b.scale) * b.scale;
		out = turned(b, o.sides[through].n);
		if (in >= 0 || in + round < outside)
			return in + round;
	}
	placed[0].count = 0;
	for (auto &q : o.points)
		placed[0].points[placed[0].count++] = (float3(pose * position3(q)) - p) / size;
	simplex_difference<3>	s;
	position3	at, middle;
	float		dist;
	if (!s.gjk(placed[0], [](param(float3)) { return position3(float3(zero)); }, b.c - p, 0, (round - outside) / size, 0, at, middle, dist))
		return outside - MARGIN;
	if (!(dist > 1e-5f))
		return round;
	out = -normalise(float3(at));
	return round - dist * size;
}

// each pusher touching an object (its ball in it): a soft one's dented by it, and pushed once it is in past the give
void pusherContacts(int k, const float3x4 &pose, const Pusher *pushers, int count) {
	const Body	&b = bodies[k];
	float		give = softs[k].on ? min(SOFT_GIVE * softs[k].cell * b.scale, SOFT_GIVE_MOST) : 0;
	for (int i = 0; i < count; i++) {
		const Pusher &p = pushers[i];
		if (!sane(p.at) || !sane(p.velocity) || !(p.radius > 0) || len(p.at - b.c) > objects[k].reach * b.scale + p.radius + MARGIN)
			continue;
		float3	out;
		float	deep = depthOf(k, pose, p.at, out, -(p.radius + MARGIN)), in = deep + p.radius;
		if (in <= -MARGIN)
			continue;
		// (at the object's surface nearest the ball's middle, the object pushed away from it)
		float3	at = p.at + out * deep;
		if (give && in > 0 && dent_count < MOST_DENTS)
			dents[dent_count++] = Dent{k, at, -out, in};
		if (in - give > -MARGIN)
			add(k, -1, at, -out, in - give, p.velocity);
	}
}

bool near(int a, int b) {
	return len(bodies[a].c - bodies[b].c) < objects[a].reach * bodies[a].scale + objects[b].reach * bodies[b].scale + 2 * MARGIN;
}

// How two objects meet: the way to push a out of b the least far (the room's, unit), how far (metres; negative: how far apart they are),
// and a point where they do
struct Meeting {
	float3	way, at;
	float	depth;
};

// How a and b meet; false if they are further than the margin apart. GJK finds how far apart their cores are, and EPA the least way out
// once those overlap (their rounding only adds to how deep they are); where that is all but square to a face of either it is that face's own normal, so that two faces lying on each other
// meet along it exactly (and where neither can tell, the best of all their faces)
bool touching(int a, int b, const float3x4 *poses, Meeting &m) {
	const float	size = objects[a].reach * bodies[a].scale + objects[b].reach * bodies[b].scale, margin = MARGIN / size;
	const float	round = (objects[a].round * bodies[a].scale + objects[b].round * bodies[b].scale) / size;
	for (int side = 0; side < 2; side++) {
		int		k = side ? b : a, i = 0;
		for (auto &q : objects[k].points)
			placed[side].points[i++] = (float3(poses[k] * position3(q)) - bodies[b].c) / size;
		placed[side].count = i;
	}
	Placed					&pa = placed[0], &pb = placed[1];
	simplex_difference<3>	s;
	position3				at_a, at_b;
	float					dist;
	if (!s.gjk(pa, pb, bodies[a].c - bodies[b].c, 0, margin + round, 0, at_a, at_b, dist))
		return false;
	bool	known = !s.full() && dist > 1e-5f;
	// (rounded, only as much further as GJK may be out by: the way really does turn over a rounded edge)
	const float	snap = known && round ? dist * 3e-4f : SNAP / size;
	if (known) {
		m.way	= normalise(float3(at_a) - float3(at_b));
		m.depth	= round - dist;
	} else {
		float3	from_a[4], from_b[4];
		for (int i = 0; i < s.n; i++) {
			from_a[i]	= float3(s.get_vertexA(i));
			from_b[i]	= float3(s.get_vertexB(i));
		}
		float	pen;
		known	= EPAPenetration(convex3(&pa), convex3(&pb), from_a, from_b, s.n, 1e-5f, at_a, at_b, m.way, pen) == 0 && sane(m.way) && sane(float3(at_a));
		m.depth	= round - pen;
		if (!known) {
			// just touching, at a corner or along an edge: the way is as it is once they are a little apart, and how far is asked along it
			const float3	nudge = normalise(bodies[a].c - bodies[b].c) * 0.01f;
			for (int i = 0; i < placed[0].count; i++)
				placed[0].points[i] += nudge;
			simplex_difference<3>	apart;
			known = apart.gjk(pa, pb, nudge, 0, infinity, 0, at_a, at_b, dist) && !apart.full() && dist > 1e-5f;
			for (int i = 0; i < placed[0].count; i++)
				placed[0].points[i] -= nudge;
			if (known) {
				m.way	= normalise(float3(at_a) - float3(at_b));
				m.depth	= pb.along(m.way) + pa.along(-m.way) + round;
			}
		}
	}
	float	least = infinity;
	float3	way = float3(zero);
	for (int side = 0; side < 2; side++) {
		const Object	&o = objects[side ? b : a];
		const Body		&body = bodies[side ? b : a];
		for (auto &f : o.sides) {
			float3	n = turned(body, f.n), out = side ? n : -n;
			if (known && dot(out, m.way) < 0.9f)
				continue;
			float	over = placed[side].along(n) + placed[!side].along(-n) + round;
			if (over < least) {
				least	= over;
				way		= out;
			}
		}
	}
	if (!known || least <= m.depth + snap) {
		if (least == infinity)
			return false;
		m.depth	= least;
		m.way	= way;
		if (!known)
			at_a = pa(-way);
	}
	m.depth	*= size;
	m.at	= float3(at_a) * size + bodies[b].c - m.way * (objects[a].round * bodies[a].scale);
	return m.depth > -MARGIN;
}

// whether two are in each other further than resting on one another would have them
bool overlap(int a, int b, const float3x4 *poses) {
	Meeting m;
	return near(a, b) && touching(a, b, poses, m) && m.depth > SLOP;
}

// the face of an object's core that looks most along v (the room's), its corners there; the two ends of one that is a line
int cornersFacing(int k, float3 v, const float3x4 &pose, float3 *out) {
	const Object	&o = objects[k];
	if (o.points.size() == 2) {
		out[0] = pose * position3(o.points[0]);
		out[1] = pose * position3(o.points[1]);
		return 2;
	}
	const Side		*best = nullptr;
	float			most = -infinity;
	for (auto &f : o.sides) {
		float d = dot(turned(bodies[k], f.n), v);
		if (d > most) {
			most	= d;
			best	= &f;
		}
	}
	for (int i = 0; best && i < best->count; i++)
		out[i] = pose * position3(o.points[o.corners[best->first + i]]);
	return best ? best->count : 0;
}

// The contacts of a and b, all along the way to push a out of b the least far, each as deep as it is along that way: each one's points
// inside the other's faces, and where the edges of the two faces that meet cross (seen along the way), which between them are the corners
// of what the faces share; or where they meet, if there are none
void pairContacts(int a, int b, const float3x4 *poses) {
	Meeting	m;
	if (!touching(a, b, poses, m))
		return;
	const float3	way = m.way;
	const int		had = contact_count;
	const float		round_a = objects[a].round * bodies[a].scale, round_b = objects[b].round * bodies[b].scale;
	// how far each goes along the way: b's furthest, a's least far
	float	b_most = -infinity, a_least = infinity;
	for (auto &q : objects[b].points)
		b_most = max(b_most, dot(poses[b] * position3(q), way) + round_b);
	for (auto &q : objects[a].points)
		a_least = min(a_least, dot(poses[a] * position3(q), way) - round_a);
	for (int side = 0; side < 2; side++) {
		int		x = side ? a : b, y = side ? b : a;
		float	margin = MARGIN / bodies[x].scale;
		for (auto &q : objects[y].points) {
			// (the point of its ball furthest into the other; and that in from the other's surface to its core, whose faces are the flat of it)
			float3	at	= float3(poses[y] * position3(q)) + way * (side ? round_b : -round_a);
			float3	core = at + way * (side ? round_a : -round_b);
			float	in	= side ? dot(at, way) - a_least : b_most - dot(at, way);
			int		through;
			if (in > -MARGIN && depthIn(objects[x], bodies[x].inverse * position3(core), through, -margin) + margin > 0)
				add(a, b, at, way, min(in, m.depth));
		}
	}
	float3	fa[PHYSICS_POINTS], fb[PHYSICS_POINTS];
	int		na = cornersFacing(a, -way, poses[a], fa), nb = cornersFacing(b, way, poses[b], fb);
	for (int i = 0; i < na; i++) {
		float3	p = fa[i], e = fa[(i + 1) % na] - p;
		for (int j = 0; j < nb; j++) {
			float3	q = fb[j], f = fb[(j + 1) % nb] - q;
			float	det = dot(cross(e, f), way);
			if (iso::abs(det) < 1e-4f * len(e) * len(f))
				continue;
			float	s = dot(cross(q - p, f), way) / det, t = dot(cross(q - p, e), way) / det;
			if (s <= 0 || s >= 1 || t <= 0 || t >= 1)
				continue;
			float3	on_a = p + e * s, on_b = q + f * t;
			float	in = dot(on_b - on_a, way) + round_a + round_b;
			if (in > -MARGIN)
				add(a, b, (on_a + on_b + way * (round_b - round_a)) * 0.5f, way, min(in, m.depth));
		}
	}
	if (contact_count == had)
		add(a, b, m.at, way, m.depth);
}

void ignore(int a, int b, bool on) {
	if (on) {
		ignored[a] |= uint64(1) << b;
		ignored[b] |= uint64(1) << a;
	} else {
		ignored[a] &= ~(uint64(1) << b);
		ignored[b] &= ~(uint64(1) << a);
	}
}

// the contacts of two objects (none while they are still apart from overlapping where they were put)
void meet(int a, int b, const float3x4 *poses) {
	if (objects[a].off || objects[b].off || !near(a, b))
		return;
	if (ignored[a] & (uint64(1) << b)) {
		if (overlap(a, b, poses))
			return;
		ignore(a, b, false);
	}
	pairContacts(a, b, poses);
}

void wake(int k) {
	Object &o = objects[k];
	if (o.state != FLOATING)
		return;
	o.state			= MOVING;
	o.still_since	= 0;
	o.start			= bodies[k].c;
}

// the impulses at the contacts, and at each hung object's point (its speed there along each axis as its joint's, which pulls it back to
// the hand: not kept to pushing), over some rounds
void solve(int count) {
	for (int round = 0; round < ROUNDS; round++) {
		for (int k = 0; k < count; k++) {
			if (objects[k].state != HUNG || objects[k].off)
				continue;
			Joint &j = joints[k];
			for (int a = 0; a < 3; a++) {
				float3 e = float3(zero);
				e[a] = 1;
				push(k, j.r, e * ((j.target[a] - velocityAt(k, j.r)[a]) * j.k[a]));
			}
		}
		for (int i = 0; i < contact_count; i++) {
			Contact	&c	= contacts[i];
			if (!c.kn)
				continue;
			float	dn	= (c.target - dot(relative(c), c.n)) * c.kn;
			float	ln	= max(c.ln + dn, 0.f);
			dn		= ln - c.ln;
			c.ln	= ln;
			push(c.a, c.ra, c.n * dn);
			if (c.b >= 0)
				push(c.b, c.rb, c.n * -dn);
			// friction, against the sliding there is now, its total up to FRICTION times the push
			float3	v		= relative(c);
			float2	lt		= c.lt - float2{dot(v, c.t1) * c.k1, dot(v, c.t2) * c.k2};
			float	most	= FRICTION * c.ln, across = len(lt);
			if (across > most)
				lt *= most / across;
			float3	f	= c.t1 * (lt.x - c.lt.x) + c.t2 * (lt.y - c.lt.y);
			c.lt	= lt;
			push(c.a, c.ra, f);
			if (c.b >= 0)
				push(c.b, c.rb, -f);
			// something round turning on the other, against that, its total up to ROLLING times the push at its radius
			if (c.roll) {
				float3	spin	= objects[c.a].spin - (c.b >= 0 ? objects[c.b].spin : float3(zero));
				float3	lr		= c.lr - spin * c.kr;
				float	most	= ROLLING * c.roll * c.ln, turning = len(lr);
				if (turning > most)
					lr *= most / turning;
				objects[c.a].spin += bodies[c.a].inv(lr - c.lr);
				if (c.b >= 0)
					objects[c.b].spin -= bodies[c.b].inv(lr - c.lr);
				c.lr	= lr;
			}
		}
	}
}

// `pose` turned by `rotation` (radians along its axis) about `about` and moved by `move`, its axes kept square and its size kept
void moveBy(float3x4 &pose, float3 about, float3 rotation, float3 move) {
	float	angle = len(rotation);
	float3x4 r = float3x4(float3{1, 0, 0}, float3{0, 1, 0}, float3{0, 0, 1}, float3(zero));
	if (angle > 1e-9f) {
		float3	k = rotation / angle;
		float	c = iso::cos(angle), s = iso::sin(angle), t = 1 - c;
		r = float3x4(
			float3{t * k.x * k.x + c,		t * k.x * k.y + s * k.z,	t * k.x * k.z - s * k.y},
			float3{t * k.x * k.y - s * k.z,	t * k.y * k.y + c,			t * k.y * k.z + s * k.x},
			float3{t * k.x * k.z + s * k.y,	t * k.y * k.z - s * k.x,	t * k.z * k.z + c},
			float3(zero));
	}
	float	size = len(pose.x);
	float	hand = dot(cross(pose.x, pose.y), pose.z) < 0 ? -1.f : 1.f;
	float3	x = normalise((r * pose.x)), y = (r * pose.y);
	y = normalise(y - x * dot(x, y));
	pose.x = x * size;
	pose.y = y * size;
	pose.z = cross(x, y) * (size * hand);
	pose.w = (r * (pose.w - about)) + about + move;
}

// how a held object is moving: from where it was a little before (50 ms, or as long ago as is known) to where it is now
void motion(Object &o) {
	o.velocity = o.spin = float3(zero);
	if (o.pasts < 2)
		return;
	const Past	&now = o.past[o.pasts - 1];
	int			i = o.pasts - 1;
	while (i > 0 && now.time - o.past[i].time < 0.05)
		i--;
	const Past	&then = o.past[i];
	float		dt = float(now.time - then.time);
	if (dt < 1e-3f)
		return;
	o.velocity = ((now.pose * position3(o.middle)) - (then.pose * position3(o.middle))) / dt;
	if (len(o.velocity) > MOST_SPEED)
		o.velocity *= MOST_SPEED / len(o.velocity);
	// the turn between: half the sum of its axes' crossings is the sine of its angle along its axis
	float3	sum = float3(zero);
	sum += cross(normalise(then.pose.x), normalise(now.pose.x));
	sum += cross(normalise(then.pose.y), normalise(now.pose.y));
	sum += cross(normalise(then.pose.z), normalise(now.pose.z));
	sum *= 0.5f;
	float	sine = len(sum);
	if (sine > 1e-6f)
		o.spin = sum / sine * (iso::asin(min(sine, 1.f)) / dt);
}

void makeLinks() {
	if (link_count)
		return;
	const int N = SOFT_SIDE;
	for (int z = 0; z < N; z++)
		for (int y = 0; y < N; y++)
			for (int x = 0; x < N; x++) {
				int i = cagePoint(x, y, z);
				if (x + 1 < N) links[link_count++] = Link{uint8(i), uint8(cagePoint(x + 1, y, z))};
				if (y + 1 < N) links[link_count++] = Link{uint8(i), uint8(cagePoint(x, y + 1, z))};
				if (z + 1 < N) links[link_count++] = Link{uint8(i), uint8(cagePoint(x, y, z + 1))};
				if (x + 1 < N && y + 1 < N && z + 1 < N) {
					links[link_count++] = Link{uint8(i), uint8(cagePoint(x + 1, y + 1, z + 1))};
					links[link_count++] = Link{uint8(cagePoint(x + 1, y, z)), uint8(cagePoint(x, y + 1, z + 1))};
					links[link_count++] = Link{uint8(cagePoint(x, y + 1, z)), uint8(cagePoint(x + 1, y, z + 1))};
					links[link_count++] = Link{uint8(cagePoint(x + 1, y + 1, z)), uint8(cagePoint(x, y, z + 1))};
				}
			}
}

// A soft object's cage point at p kept out of the room's things and the other objects, as far as its shape has it there (g): out of
// them no deeper than that (and the slop), so its shape resting on or in something leaves it unbent
float3 keptOut(int k, float3 p, float3 g, const float3x4 *poses, int count) {
	for (int i = 0; i < plane_count; i++) {
		const Plane &pl = planes[i];
		float3	l = pl.inverse * position3(p);
		float	least = min(float3(pl.inverse * position3(g)).z, 0.f) - SLOP;
		if (l.z < least && (pl.everywhere || (l.z > -pl.depth && inside(pl, l.x, l.y))))
			p += normalise(pl.frame.z) * (least - l.z);
	}
	for (int i = 0; i < box_count; i++) {
		const Box &bx = boxes[i];
		float3 l = bx.inverse * position3(p);
		if (any(l <= bx.lo) || any(l >= bx.hi))
			continue;
		// out through the nearest face, as deep as its shape there is past that face
		float3	lo = l - bx.lo, hi = bx.hi - l, lg = bx.inverse * position3(g);
		int		axis = 0;
		bool	up_side = false;
		float	d = infinity;
		for (int a = 0; a < 3; a++) {
			if (lo[a] < d) { d = lo[a]; axis = a; up_side = false; }
			if (hi[a] < d) { d = hi[a]; axis = a; up_side = true; }
		}
		float	dg = up_side ? bx.hi[axis] - lg[axis] : lg[axis] - bx.lo[axis];
		float	over = d - max(dg, 0.f) - SLOP;
		if (over > 0) {
			float3 n = float3(zero);
			n[axis] = up_side ? 1 : -1;
			p += normalise((bx.frame * n)) * over;
		}
	}
	for (int j = 0; j < count; j++) {
		const Object &o = objects[j];
		if (j == k || o.off || (ignored[k] & (uint64(1) << j)) || len(p - bodies[j].c) > o.reach * bodies[j].scale + SLOP)
			continue;
		float3	out, out_g;
		float	in = depthOf(j, poses[j], p, out, 0);
		if (in <= 0)
			continue;
		float	over = in - max(depthOf(j, poses[j], g, out_g, 0), 0.f) - SLOP;
		if (over > 0)
			p += out * over;
	}
	return p;
}

// a soft object's cage over a step of h seconds, its shape at `pose`: each point goes on as it was going, is pulled back to its shape and
// to its neighbours (each edge back to its length in the shape), kept to the hands that hold it, pressed in by what presses it, and kept
// out of what it meets; its speed relative to its shape's dies away; still and on its shape, it is unbent
void bend(int k, const float3x4 &pose, float h, const float3x4 *poses, int count) {
	Soft	&s	= softs[k];
	Object	&o	= objects[k];
	float3	goal[SOFT_POINTS];
	bool	jumped = false;
	for (int i = 0; i < SOFT_POINTS; i++) {
		goal[i] = pose * position3(s.rest[i]);
		jumped |= len(goal[i] - s.goal[i]) > SOFT_JUMP;
	}
	int		grips = o.state == HUNG ? 1 : o.state == HELD ? s.grip_count : 0;
	bool	dented = false;
	for (int d = 0; d < dent_count && !dented; d++)
		dented = dents[d].k == k;
	if (s.fresh || jumped || !(s.bent || moves(o.state) || o.state == HELD || dented)) {
		for (int i = 0; i < SOFT_POINTS; i++) {
			s.speed[i]	= s.fresh || jumped ? float3(zero) : (goal[i] - s.goal[i]) / h;
			s.at[i]		= s.goal[i] = goal[i];
		}
		s.fresh = s.bent = false;
		return;
	}
	float	scale	= len(pose.x), cell = s.cell * scale;
	float	wave	= SOFT_WAVE / max(cell * (SOFT_SIDE - 1), 1e-3f);
	float	pull	= min(square(wave * h), SOFT_PULL_MOST), link = pull * SOFT_LINK;
	float3	next[SOFT_POINTS];
	for (int i = 0; i < SOFT_POINTS; i++) {
		next[i] = s.at[i] + s.speed[i] * h;
		next[i] += (goal[i] - next[i]) * pull;
	}
	for (int e = 0; e < link_count; e++) {
		const Link &l = links[e];
		float3	d = next[l.b] - next[l.a];
		float	len_now = len(d), len_shape = len(goal[l.b] - goal[l.a]);
		if (len_now > 1e-9f) {
			float3 c = d * ((len_now - len_shape) / len_now * 0.5f * link);
			next[l.a] += c;
			next[l.b] -= c;
		}
	}
	for (int g = 0; g < grips; g++) {
		float3 point = o.state == HUNG ? joints[k].point : s.grips[g];
		for (int i = 0; i < SOFT_POINTS; i++) {
			float w = 1 - len(s.rest[i] - point) / (SOFT_GRIP * s.cell);
			if (w > 0)
				next[i] += (goal[i] - next[i]) * min(w, 1.f);
		}
	}
	for (int d = 0; d < dent_count; d++) {
		const Dent &dn = dents[d];
		if (dn.k != k)
			continue;
		for (int i = 0; i < SOFT_POINTS; i++) {
			float w = 1 - square(len(cross(next[i] - dn.at, dn.n)) / (SOFT_DENT * cell));
			float in = w > 0 ? dn.depth * w - dot(next[i] - goal[i], dn.n) : 0;
			if (in > 0)
				next[i] += dn.n * in;
		}
	}
	bool	still	= true;
	float	damp	= max(1 - SOFT_DAMP * h, 0.f);
	for (int i = 0; i < SOFT_POINTS; i++) {
		next[i] = keptOut(k, next[i], goal[i], poses, count);
		float3 going = (goal[i] - s.goal[i]) / h, v = (next[i] - s.at[i]) / h;
		s.speed[i]	= going + (v - going) * damp;
		s.at[i]		= next[i];
		s.goal[i]	= goal[i];
		still &= len(next[i] - goal[i]) < SOFT_STILL && len(s.speed[i] - going) < 10 * SOFT_STILL;
	}
	s.bent = !still || grips || dented;
	if (!s.bent) {
		for (int i = 0; i < SOFT_POINTS; i++)
			s.at[i] = goal[i];
	}
}

// a pose part of the way from one to another (a held soft object's over a frame's steps: near enough a turn for that short a time)
float3x4 between(const float3x4 &a, const float3x4 &b, float t) {
	return float3x4(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, a.z + (b.z - a.z) * t, a.w + (b.w - a.w) * t);
}

// The normal of the plane turned from one (its normal n) that all an object's points are behind, about a line in it (a point of it and
// the way along it), to the next that all are: over its edge to the right of the way, seen from outside
float3 turnedOver(const Object &o, float3 n, float3 at, float3 way) {
	float3	right	= cross(way, n), next = -right;
	float	least	= infinity;
	for (auto &p : o.points) {
		float	x = dot(p - at, right), y = min(dot(p - at, n), 0.f), l = iso::sqrt(x * x + y * y);
		if (l <= FLAT * o.reach)
			continue;
		// (how far round, from flat out to the right, down, to flat back to the left: 0 to 2)
		float	round = 1 - x / l;
		if (round < least) {
			least	= round;
			next	= (right * x + n * y) / l;
		}
	}
	return normalise(cross(next, way));
}

// The points of an object's on the plane of normal n that all are behind, as the corners of the face there, anticlockwise from outside;
// two if they are in a line, one if there is only one
int faceCorners(const Object &o, float3 n, uint8 *out) {
	const float	near = FLAT * o.reach;
	float		most = -infinity;
	for (auto &p : o.points)
		most = max(most, dot(p, n));
	uint8		on[PHYSICS_POINTS];
	int			count = 0;
	float3		u = normalise(iso::abs(n.x) < 0.7f ? cross(n, float3{1, 0, 0}) : cross(n, float3{0, 1, 0}));
	int			first = 0;
	for (int i = 0; i < int(o.points.size()); i++) {
		if (dot(o.points[i], n) < most - near)
			continue;
		if (count && dot(o.points[i], u) < dot(o.points[on[first]], u))
			first = count;
		on[count++] = uint8(i);
	}
	// from the furthest back along u, each time to the one all the rest are to the left of
	int		corners = 0;
	for (int at = first; corners < count;) {
		out[corners++] = on[at];
		float3	p = o.points[on[at]], way = float3(zero);
		int		next = -1;
		for (int i = 0; i < count; i++) {
			float3	d = o.points[on[i]] - p;
			float	l = len(d);
			if (l <= near)
				continue;
			float	right = next < 0 ? 1.f : dot(cross(d, way), n), wide = near * max(l, len(way));
			if (next < 0 || right > wide || (right > -wide && dot(d, way) > 0 && l > len(way))) {
				next	= i;
				way		= d;
			}
		}
		if (next < 0 || len(o.points[on[next]] - o.points[out[0]]) <= near)
			break;
		at = next;
	}
	return corners;
}

// An object's hull, face by face: from one, over each of its edges to the next
void makeSides(Object &o) {
	static bool	crossed[PHYSICS_POINTS][PHYSICS_POINTS];		// the edges a face has been found along
	o.sides.clear();
	o.corners.clear();
	if (!(o.reach > 0))
		return;
	clear(crossed);
	uint8	loop[PHYSICS_POINTS];
	auto	face = [&](float3 n) {
		int		count = faceCorners(o, n, loop);
		if (count < 3)
			return count;
		for (int i = 0; i < count; i++)
			crossed[loop[i]][loop[(i + 1) % count]] = true;
		float	out = -infinity;
		for (auto &p : o.points)
			out = max(out, dot(p, n));
		for (auto &f : o.sides) {
			if (dot(f.n, n) > 1 - 1e-6f && iso::abs(f.out - out) < FLAT * o.reach)
				return count;
		}
		o.sides.push_back(Side{n, out, int(o.corners.size()), count});
		for (int i = 0; i < count; i++)
			o.corners.push_back(loop[i]);
		return count;
	};
	// the first: the plane on its -x side turned about a point there, then about the edge that finds
	float3	n = float3{-1, 0, 0};
	for (int turns = 0, count; (count = face(n)) < 3; turns++) {
		if (turns == 3)
			return;
		float3	at = o.points[loop[0]];
		n = turnedOver(o, n, at, count == 2 ? normalise(o.points[loop[1]] - at) : normalise(iso::abs(n.x) < 0.7f ? cross(n, float3{1, 0, 0}) : cross(n, float3{0, 1, 0})));
	}
	for (int i = 0; i < int(o.sides.size()) && o.sides.size() < 2 * PHYSICS_POINTS; i++) {
		const Side	f = o.sides[i];
		for (int j = 0; j < f.count; j++) {
			int		a = o.corners[f.first + j], b = o.corners[f.first + (j + 1) % f.count];
			if (!crossed[b][a]) {
				crossed[b][a] = true;
				face(turnedOver(o, f.n, o.points[a], normalise(o.points[b] - o.points[a])));
			}
		}
	}
}

void settle(Object &o) {
	o.state		= FLOATING;
	o.velocity	= o.spin = float3(zero);
	o.pasts		= 0;
}

}

const float3 *physicsDirections() {
	static float3 directions[PHYSICS_DIRECTIONS];
	if (!len(directions[0])) {
		const int spiral = 64;
		for (int i = 0; i < spiral; i++) {
			float z = 1 - (i + 0.5f) * 2 / spiral, r = iso::sqrt(max(1 - z * z, 0.f)), a = i * 2.39996323f;
			directions[i] = float3{r * iso::cos(a), r * iso::sin(a), z};
		}
		const float3 axes[6] = {{1, 0, 0}, {-1, 0, 0}, {0, 1, 0}, {0, -1, 0}, {0, 0, 1}, {0, 0, -1}};
		for (int i = 0; i < 6; i++)
			directions[spiral + i] = axes[i];
		for (int i = 0; i < 8; i++)
			directions[spiral + 6 + i] = normalise(float3{i & 1 ? 1.f : -1.f, i & 2 ? 1.f : -1.f, i & 4 ? 1.f : -1.f});
	}
	return directions;
}

void physicsScene(const SceneThing *things, int count, const float3x4 *floor, float3 up_is, float3 eye) {
	plane_count = box_count = 0;
	floored = false;
	up		= normalise(up_is);
	for (int i = 0; i < count; i++) {
		const SceneThing &t = things[i];
		float3x4	frame = affine(t.pose);
		if (t.boxed && t.label != SCENE_FLOOR && t.label != SCENE_CEILING && t.label != SCENE_WALL && t.label != SCENE_INVISIBLE_WALL) {
			Box &b		= boxes[box_count++];
			b.frame		= frame;
			b.inverse	= get_inverse(frame);
			b.lo		= float3{t.lo[0], t.lo[1], t.lo[2]};
			b.hi		= float3{t.hi[0], t.hi[1], t.hi[2]};
			continue;
		}
		// (windows, doors and pictures are on the walls, which stop the objects before them)
		if (!t.corners || t.label == SCENE_WINDOW || t.label == SCENE_DOOR || t.label == SCENE_WALL_ART)
			continue;
		// (the room's walls, floor and ceiling face the head, which is in it, whichever way the headset gives their normals)
		bool bounding	= t.label == SCENE_FLOOR || t.label == SCENE_CEILING || t.label == SCENE_WALL || t.label == SCENE_INVISIBLE_WALL;
		if (bounding && dot(eye - frame.w, frame.z) < 0)
			frame.z = -frame.z;
		Plane &p		= planes[plane_count++];
		p.frame			= frame;
		p.inverse		= get_inverse(frame);
		p.everywhere	= t.label == SCENE_FLOOR || t.label == SCENE_CEILING;
		p.depth			= t.label == SCENE_WALL || t.label == SCENE_INVISIBLE_WALL ? WALL_DEPTH : TOP_DEPTH;
		p.corners		= t.corners;
		for (int c = 0; c < t.corners; c++)
			p.outline[c] = float2{t.outline[c][0], t.outline[c][1]};
		floored |= t.label == SCENE_FLOOR;
	}
	if (!floored && floor) {
		Plane &p		= planes[plane_count++];
		p.frame			= *floor;
		p.inverse		= get_inverse(p.frame);
		p.everywhere	= true;
		p.corners		= 0;
		floored			= true;
	}
}

void physicsObjects(int count) {
	object_count = min(count, PHYSICS_MOST);
	for (int k = 0; k < object_count; k++) {
		objects[k].points.clear();
		softs[k].on = softs[k].bent = false;
	}
	physicsPlaced();
}

void physicsShape(int k, const float3 *points, int count, float round) {
	if (k < 0 || k >= object_count)
		return;
	Object	&o = objects[k];
	float3	lo(infinity), hi(-infinity);
	for (int i = 0; i < count; i++) {
		lo = min(lo, points[i] - round);
		hi = max(hi, points[i] + round);
	}
	o.round		= round;
	if (count <= 0)
		lo = hi = float3(zero);
	o.middle	= (lo + hi) * 0.5f;
	o.half		= (hi - lo) * 0.5f;
	// (one all but at another's place left out: a face's edges must have a length)
	o.points.clear();
	for (int i = 0; i < count && o.points.size() < PHYSICS_POINTS; i++) {
		bool again = false;
		for (auto &p : o.points)
			again |= len(p - points[i]) <= 2 * FLAT * len(o.half);
		if (!again)
			o.points.push_back(points[i]);
	}
	o.reach		= 0;
	for (auto &p : o.points)
		o.reach = max(o.reach, len(p - o.middle) + round);
	makeSides(o);
	fresh = true;
}

void physicsHeld(int k, const float3x4 &pose, double time, const float3 *grips, int grip_count) {
	if (k < 0 || k >= object_count)
		return;
	Object &o = objects[k];
	Soft &s = softs[k];
	s.grip_count = min(grip_count, 2);
	for (int i = 0; i < s.grip_count; i++)
		s.grips[i] = grips[i];
	if (o.state != HELD)
		o.pasts = 0;
	o.state = HELD;
	if (o.pasts == PAST) {
		for (int i = 1; i < PAST; i++)
			o.past[i - 1] = o.past[i];
		o.pasts--;
	}
	o.past[o.pasts++] = Past{time, pose};
}

void physicsHung(int k, float3 point, float3 at, double time) {
	if (k < 0 || k >= object_count)
		return;
	Object	&o = objects[k];
	Joint	&j = joints[k];
	if (o.state != HUNG) {
		if (o.state == HELD)
			motion(o);		// (off as the hand had it going)
		else if (o.state == FLOATING)
			o.velocity = o.spin = float3(zero);
		o.state			= HUNG;
		o.still_since	= 0;
		o.start			= bodies[k].c;
		o.pasts			= 0;
		j.from			= at;
	} else {
		j.from			= j.to;
	}
	j.point	= point;
	j.to	= at;
}

void physicsLetGo(int k, double time) {
	if (k < 0 || k >= object_count)
		return;
	Object &o = objects[k];
	if (o.state != HUNG)		// (one hung goes on as it is going)
		motion(o);
	o.state			= MOVING;
	o.still_since	= 0;
	o.start			= o.pasts ? ((o.past[o.pasts - 1].pose) * position3(o.middle)) : bodies[k].c;
	o.pasts			= 0;
}

void physicsPlaced() {
	for (int k = 0; k < object_count; k++) {
		settle(objects[k]);
		softs[k].fresh	= true;
		softs[k].bent	= false;
	}
	fresh = true;
}

void physicsSoft(int k, const float3x4 *cage) {
	if (k < 0 || k >= object_count)
		return;
	makeLinks();
	Soft &s		= softs[k];
	s.on		= cage != nullptr;
	s.bent		= false;
	s.fresh		= true;
	s.grip_count = 0;
	if (!cage)
		return;
	const float N = SOFT_SIDE - 1;
	for (int z = 0; z < SOFT_SIDE; z++)
		for (int y = 0; y < SOFT_SIDE; y++)
			for (int x = 0; x < SOFT_SIDE; x++)
				s.rest[cagePoint(x, y, z)] = *cage * position3(float3{x / N, y / N, z / N});
	s.cell = max(max(len(cage->x), len(cage->y)), len(cage->z)) / N;
}

bool physicsBent(int k, float3 *moved) {
	if (k < 0 || k >= object_count || !softs[k].on || !softs[k].bent)
		return false;
	for (int i = 0; i < SOFT_POINTS; i++)
		moved[i] = softs[k].moved[i];
	return true;
}

bool physicsMoving() {
	for (int k = 0; k < object_count; k++) {
		if (moves(objects[k].state))
			return true;
	}
	return false;
}

bool physicsGroundUnder(float3 at, float3 &on) {
	float	best = -infinity;
	auto	under = [&](float3 n, float3 point) {		// (the plane through point, n its normal, facing up)
		float t = dot(point - at, n) / dot(up, n);	// (up from `at` to it: not above)
		if (t <= 0 && t > best) {
			best	= t;
			on		= at + up * t;
		}
	};
	for (int i = 0; i < plane_count; i++) {
		const Plane &p = planes[i];
		float3	n = normalise(p.frame.z), local = p.inverse * position3(at);
		if (dot(n, up) > 0.7f && (p.everywhere || inside(p, local.x, local.y)))
			under(n, p.frame.w);
	}
	for (int i = 0; i < box_count; i++) {
		const Box &b = boxes[i];
		float3	local = b.inverse * position3(at);
		for (int a = 0; a < 3; a++) {
			float3	axis = normalise(b.frame[a]);
			float	along = dot(axis, up);
			int		u = (a + 1) % 3, v = (a + 2) % 3;
			if (iso::abs(along) > 0.7f && local[u] >= b.lo[u] && local[u] <= b.hi[u] && local[v] >= b.lo[v] && local[v] <= b.hi[v]) {
				float3 top = local;
				top[a] = along > 0 ? b.hi[a] : b.lo[a];
				under(along > 0 ? axis : -axis, (b.frame * position3(top)));
			}
		}
	}
	return best > -infinity;
}

void physicsDescribe(char *text, int size) {
	int at = iso::_format(text, size, "physics: %s, %d planes, %d boxes;", floored ? "a floor" : "no floor", plane_count, box_count);
	// (and how far each one's lowest point is above the floor, metres, where it was last placed)
	const Plane *floor = nullptr;
	for (int i = 0; i < plane_count && !floor; i++) {
		if (planes[i].everywhere && dot(normalise(planes[i].frame.z), up) > 0.7f)
			floor = &planes[i];
	}
	for (int k = 0; k < object_count && at < size; k++) {
		const Object &o = objects[k];
		at += iso::_format(text + at, size - at, " %c%d/%.3f", o.off ? 'x' : "fmhd"[o.state], int(o.points.size()), 2 * len(o.half) * bodies[k].scale);
		float3 lowest;
		if (floor && at < size && physicsLowest(k, lowest))
			at += iso::_format(text + at, size - at, "@%+.3f", float3(floor->inverse * position3(lowest)).z);
	}
}

bool physicsLowest(int k, float3 &at) {
	if (k < 0 || k >= object_count || !objects[k].points.size())
		return false;
	float3x4	pose	= get_inverse(bodies[k].inverse);
	float		least	= infinity;
	for (auto &q : objects[k].points) {
		float3 p = float3(pose * position3(q)) - up * (objects[k].round * bodies[k].scale);
		if (dot(p, up) < least) {
			least	= dot(p, up);
			at		= p;
		}
	}
	return true;
}

bool physicsDistance(int k, const float3x4 &pose, float3 at, float most, float &distance) {
	if (k < 0 || k >= object_count || !objects[k].points.size() || !sane(pose) || !sane(at))
		return false;
	place(k, pose);		// (as each step does afresh)
	float3	out;
	distance = max(-depthOf(k, pose, at, out, -most), 0.f);
	if (distance > most)
		distance = infinity;
	return true;
}

void physicsStep(float3x4 *poses, int count, double time, const Pusher *pushers, int pusher_count) {
	count = min(count, object_count);
	float	dt = float(time - last_time);
	last_time = time;
	if (!(dt > 0) || !count)
		return;
	dt = min(dt, 1 / 30.f);
	float	h = dt / STEPS;

	if (exchange(fresh, false)) {
		for (int a = 0; a < count; a++) {
			ignored[a] = 0;
			if (sane(poses[a]))
				place(a, poses[a]);
		}
		for (int a = 0; a < count; a++)
			for (int b = a + 1; b < count; b++)
				ignore(a, b, sane(poses[a]) && sane(poses[b]) && overlap(a, b, poses));
	}

	bool	active = pusher_count > 0;
	for (int k = 0; k < count; k++) {
		Object &o = objects[k];
		o.off = !sane(poses[k]) || !o.points.size();
		if (o.off && o.state != FLOATING)
			settle(o);
		if (o.state == HELD)
			motion(o);
		active |= o.state != FLOATING || (softs[k].on && softs[k].bent);
		o.touching = false;
		if (o.off)
			softs[k].fresh = true;
	}
	// (a soft one's pose last frame: where a held one's shape sets off from over this frame's steps)
	for (int k = 0; k < count; k++) {
		if (softs[k].fresh || !active)
			softs[k].was = poses[k];
		if (!active)
			softs[k].grip_count = 0;
	}
	if (!active)
		return;

	// a moving one under the floor (the floor changed, or it went through) put on it, not pushed up through it
	for (int k = 0; k < count; k++) {
		Object &o = objects[k];
		if (o.off || o.state != MOVING)
			continue;
		for (int i = 0; i < plane_count; i++) {
			const Plane &pl = planes[i];
			float3 out = normalise(pl.frame.z);
			if (!pl.everywhere || dot(out, up) < 0.7f)
				continue;
			float under = 0;
			for (auto &q : o.points)
				under = max(under, o.round * len(poses[k].x) - float3(pl.inverse * position3(float3(poses[k] * position3(q)))).z);
			if (under > TOP_DEPTH) {
				poses[k].w	+= out * under;
				o.velocity	-= out * min(dot(o.velocity, out), 0.f);
				o.start		= poses[k] * position3(o.middle);
			}
		}
	}

	for (int step = 0; step < STEPS; step++) {
		contact_count = dent_count = 0;
		for (int k = 0; k < count; k++) {
			if (!objects[k].off)
				place(k, poses[k]);
		}
		for (int k = 0; k < count; k++) {
			State s = objects[k].state;
			if (objects[k].off)
				continue;
			if (moves(s))
				roomContacts(k, poses[k]);
			if (s != HELD)
				pusherContacts(k, poses[k], pushers, pusher_count);
		}
		// the objects' with each other: a moving or held one's with any other but a held one
		for (int a = 0; a < count; a++) {
			for (int b = a + 1; b < count; b++) {
				State sa = objects[a].state, sb = objects[b].state;
				if (!(sa == FLOATING && sb == FLOATING) && !(sa == HELD && sb == HELD))
					meet(a, b, poses);
			}
		}
		// What is knocked (touched by something going at it, or pressed deep into) by something moving, or by a hand, wakes; not what
		// is only touching something resting on it (the two would wake each other in turn). Woken, it meets the room and the resting
		// objects too this step (which may wake others)
		for (int from = 0; from < contact_count;) {
			int		to = contact_count, woken[PHYSICS_MOST], wakes = 0;
			for (int i = from; i < to; i++) {
				const Contact &c = contacts[i];
				if (len(relative(c)) < WAKE_SPEED && c.depth < WAKE_DEPTH)
					continue;
				int k = c.b < 0 || objects[c.a].state == FLOATING ? c.a : c.b;
				if (objects[k].state == FLOATING) {
					wake(k);
					woken[wakes++] = k;
				}
			}
			for (int i = 0; i < wakes; i++) {
				int k = woken[i];
				roomContacts(k, poses[k]);
				for (int j = 0; j < count; j++) {
					if (objects[j].state == FLOATING)
						meet(k, j, poses);
				}
			}
			from = to;
		}
		for (int k = 0; k < count; k++) {
			weigh(k);
			if (moves(objects[k].state) && floored)
				objects[k].velocity -= up * (GRAVITY * h);
			// (a hung one's point: going as the hand goes, from where it was to where it is over the frame, pulled back to it)
			if (objects[k].state == HUNG && !objects[k].off) {
				Joint	&j		= joints[k];
				float3	at		= poses[k] * position3(j.point);
				float3	hand	= j.from + (j.to - j.from) * (float(step + 1) / STEPS);
				j.r		= at - bodies[k].c;
				j.target = (j.to - j.from) / dt + (hand - at) * (HANG_PULL / h);
				for (int a = 0; a < 3; a++) {
					float3 e = float3(zero);
					e[a] = 1;
					float m = bodies[k].inv_mass + dot(e, cross(bodies[k].inv(cross(j.r, e)), j.r));
					j.k[a] = m > 1e-12f ? 1 / m : 0;
				}
			}
		}
		for (int i = 0; i < contact_count; i++) {
			Contact	&c	= contacts[i];
			float	in	= dot(relative(c), c.n);
			// (not yet touching, within the margin: it may close the gap this step, and no more)
			c.target	= c.depth < 0 ? c.depth / h
				: max(in < -BOUNCE_FROM ? -BOUNCE * in : 0.f, min(PUSH_OUT / h * max(c.depth - SLOP, 0.f), MOST_OUT));
			c.t1		= normalise(abs(c.n.x) < 0.7f ? cross(c.n, float3{1, 0, 0}) : cross(c.n, float3{0, 1, 0}));
			c.t2		= cross(c.n, c.t1);
			c.kn		= massAlong(c, c.n);
			c.k1		= massAlong(c, c.t1);
			c.k2		= massAlong(c, c.t2);
			c.ln		= 0;
			c.lt		= float2(zero);
			auto	quickest = [](int k) { float3 i = bodies[k].inertia_inv; return max(max(i.x, i.y), i.z); };
			float	turns = quickest(c.a) + (c.b >= 0 ? quickest(c.b) : 0.f);
			c.roll		= turns ? max(objects[c.a].round * bodies[c.a].scale, c.b >= 0 ? objects[c.b].round * bodies[c.b].scale : 0.f) : 0;
			c.kr		= turns ? 1 / turns : 0;
			c.lr		= float3(zero);
			objects[c.a].touching = true;
			if (c.b >= 0)
				objects[c.b].touching = true;
		}
		solve(count);
		for (int k = 0; k < count; k++) {
			Object &o = objects[k];
			if (!moves(o.state))
				continue;
			// (a little air, and more turning lost while one with sides rocks on something: so it settles)
			o.velocity	*= 1 - 0.05f * h;
			o.spin		*= 1 - (o.touching && o.sides.size() ? 2.f : 0.1f) * h;
			moveBy(poses[k], bodies[k].c, o.spin * h, o.velocity * h);
		}
		// (a held one's shape goes from where it was held to where it is over the frame, as the hand took it)
		for (int k = 0; k < count; k++) {
			if (softs[k].on && !objects[k].off)
				bend(k, objects[k].state == HELD ? between(softs[k].was, poses[k], float(step + 1) / STEPS) : poses[k], h, poses, count);
		}
	}
	// each soft one's bend in its own frame, for drawing
	for (int k = 0; k < count; k++) {
		Soft &s = softs[k];
		if (!s.on)
			continue;
		s.was			= poses[k];
		s.grip_count	= 0;
		if (s.bent) {
			float3x4 inv = get_inverse(poses[k]);
			for (int i = 0; i < SOFT_POINTS; i++)
				s.moved[i] = float3(inv * position3(s.at[i])) - s.rest[i];
		}
	}

	for (int k = 0; k < count; k++) {
		Object &o = objects[k];
		if (o.state != MOVING)
			continue;
		if (len((poses[k] * position3(o.middle)) - o.start) > LOST) {
			settle(o);
		} else if ((o.touching || !floored) && len(o.velocity) < REST_SPEED && len(o.spin) < REST_TURN) {
			if (!o.still_since)
				o.still_since = time;
			else if (time - o.still_since > REST_TIME)
				settle(o);
		} else {
			o.still_since = 0;
		}
	}
}

}
