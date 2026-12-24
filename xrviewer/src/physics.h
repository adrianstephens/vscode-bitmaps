// The model's objects (each mesh instance, each solid, the field) as solid things in the room: let go, an object falls, lands on the
// floor, a table (the Space Setup's, scene.h) or another object, slides, tips and bounces off walls, furniture and the others, and comes
// to rest; thrown, it flies off as fast as the hand was going; a hand (its fingers and palm, or a controller) pushes it about, and an
// object held knocks the others. Each is a rigid body of its box's size and uniform density, its shape the convex
// hull of the points it is given, rounded or not; round things roll, and stop. Solved by impulses at each point that meets something. Brought in front (or put where its anchor was) every object floats until it is let go, pushed, or
// knocked by another; and objects that overlap there (one sitting in a hollow of another, which its hull fills) pass through each
// other until they are apart. Engine types; all of it in the world (whose objects these are), in metres, up as physicsScene says.
#pragma once
#include "graphics.h"
#include "engine.h"

namespace iso {

const int PHYSICS_MOST = 64;		// objects (those past it float, and nothing meets them)

const int PHYSICS_POINTS = 256;		// an object's (those past it left out)

// Directions spread evenly over the sphere (a Fibonacci spiral), the axes and the box's corners' directions: for choosing the points of a
// shape that has too many, or is round, its furthest in each
const int PHYSICS_DIRECTIONS = 64 + 6 + 8;
const float3 *physicsDirections();

// What is in the world: the room's things (null, 0: none; their poses rigid, their sizes metres), the floor (its frame: on it, its z
// up out of it; null: none known) for a world without a Space Setup floor (with neither, nothing falls: it would never stop), which
// way is up (things fall the other way), and `eye` the head, which is in the room (walls face it)
void	physicsScene(const SceneThing *things, int count, const float3x4 *floor, float3 up, float3 eye);
// How many objects there are (all floating), then each one's shape: the hull of points in its own frame (the one its pose takes
// into the world; copied), grown all round by `round`: a ball is its middle and its radius, a box with rounded edges eight points
void	physicsObjects(int count);
void	physicsShape(int object, const float3 *points, int count, float round = 0);

// something of a hand's that pushes the objects: a ball where it is, how fast it is going, and how big it is (metres)
struct Pusher {
	float3	at, velocity;
	float	radius;
};

// An object held: where it is (its pose), at `time` (seconds), each frame it is held (how it moves, which it knocks the others with
// and is let go with, is taken from these); and where the hands hold it (its own frame), which a soft one keeps to the hands
void	physicsHeld(int object, const float3x4 &pose, double time, const float3 *grips = nullptr, int grip_count = 0);
// An object hung from a hand by one point (in its own frame, where its pose takes it), the hand at `at` (the world's) at `time`, each
// frame it hangs: that point goes where the hand does; the rest falls, swings and knocks into things as it would let go
void	physicsHung(int object, float3 point, float3 at, double time);
// let go (held or hung) at `time`: off it goes as it was moving
void	physicsLetGo(int object, double time);
// every object put somewhere (the model in front of the head, or where its anchor was): each floats there until let go or pushed
void	physicsPlaced();
// whether any object is moving under its own steam (not held, not resting or floating)
bool	physicsMoving();
// the highest of what objects rest on (the floor, a table's top, the top of a box) under `at`, not above it: where it meets the line
// down from `at`; false when nothing is under it
bool	physicsGroundUnder(float3 at, float3 &on);
// an object's lowest point (of its hull, in the world, where it was last placed); false when it has no shape
bool	physicsLowest(int object, float3 &at);
// how far (metres) `at` is from an object's shape (its hull) where `pose` has it: 0 inside it, infinity further than `most`; false when it
// has no shape
bool	physicsDistance(int object, const float3x4 &pose, float3 at, float most, float &distance);
// what the physics has, for the status line: whether there is a floor, and each object's state (f floating, m moving, h held, x left
// out: no pose or no shape, d hung from a hand), its hull's points and its size (metres)
void	physicsDescribe(char *text, int size);
// A soft object is springy: it squashes where it lands or is pressed, sways as it is swung, wobbles, and comes back to its shape. It
// meets things as it would rigid (its hull, above); what bends is a cage of SOFT_SIDE points a side over a box of its own frame (`cage`
// takes the unit cube there), each point pulled back to where the shape has it and to its neighbours, and kept out of the room's things,
// the other objects, the hands' pushers and from the hands that hold it. Null: rigid again.
const int SOFT_SIDE = 4, SOFT_POINTS = SOFT_SIDE * SOFT_SIDE * SOFT_SIDE;
void	physicsSoft(int object, const float3x4 *cage);
// how a soft object is bent: each of its cage's points' move from where its shape has it (in its own frame; x fastest, then y, then z);
// false when it is rigid or not bent (all zero)
bool	physicsBent(int object, float3 *moves);
// once a frame at `time`: the objects' poses (in the world; the held ones' where they are held) moved on, those not held, pushed by
// `pushers` and each other
void	physicsStep(float3x4 *poses, int count, double time, const Pusher *pushers, int pusher_count);

}
