// Drawing through the engine (/Volumes/DevSSD/dev/shared, its OpenGL back end): the model VS Code's mesh viewer shows (see link.h), on
// an Output: a headset (openxr/) or a window (mac/). Matrices are column-major 4x4.
#pragma once
#include "graphics.h"

// What the hands are doing this frame: each one (left, right) holding (trigger, grip or pinch), and where (its grip pose in the reference
// space, when known), and a bare hand's forefinger's tip (its poke pose: the finger along -z); and which buttons were pressed since the
// last frame: A or X, B or Y
struct Hands {
	bool	held[2], posed[2], bare[2];		// (bare: a hand, not a controller; it takes hold only near the model)
	float	pose[2][16];
	bool	poked[2];
	float	poke[2][16];
	bool	jointed[2];						// each hand's joints (XR_EXT_hand_tracking's 26) and its size against its mesh's, when tracked
	float	joints[2][26][16];
	float	scale[2];
	bool	poised[2];						// a bare hand about to pinch (it does not push the model about)
	bool	home, floor;
};

// What the headset's Space Setup says is in the room (scene.h): each thing's kind, where its own frame is in the reference space, its
// outline (walls, floor, ceiling, a table's top: corners in its own x-y plane, its z the plane's normal, out into the room) and its box
// (furniture: lo and hi in its own frame)
enum SceneLabel {
	SCENE_OTHER, SCENE_FLOOR, SCENE_CEILING, SCENE_WALL, SCENE_INVISIBLE_WALL, SCENE_TABLE, SCENE_COUCH, SCENE_BED, SCENE_STORAGE,
	SCENE_SCREEN, SCENE_LAMP, SCENE_PLANT, SCENE_WINDOW, SCENE_DOOR, SCENE_WALL_ART,
};
const int SCENE_CORNERS = 64, SCENE_MOST = 96;
struct SceneThing {
	int		label;
	float	pose[16];
	int		corners;
	float	outline[SCENE_CORNERS][2];
	bool	boxed;
	float	lo[3], hi[3];
};
// The headset's depth scan of the room (XR_META_environment_depth): a GL 2D array texture of depth buffer values, a layer for each eye
// (left, right), each with the matrix taking the reference space into its clip space; and the near and far of their projections (far
// 0: infinitely far)
struct RoomScan {
	GLuint	texture;
	int		width, height;
	float	proj[2][16];
	float	near_far[2];
};

// A frame from the passthrough camera, and where it was seen from when it was taken
struct CameraView {
	GLuint	picture;				// an external texture (GL_TEXTURE_EXTERNAL_OES), good until the next is asked for
	int		width, height;
	float	lens[4];				// focal lengths and centre in pixels, row 0 at the top
	float	to_camera[9];			// the reference space's directions into the camera's (x right, y down, z ahead; a column-major 3x3)
	float	camera_at[3];			// where the camera was in the reference space
	float	exposure;				// the light it took in: its exposure time in seconds times its sensitivity over ISO 100 (0: not said),
};									// which makes its pixels light levels

// What is known as a frame begins: the head (its pose in the reference space), the hands, and the floor's height in the reference space
// where it is known (a headset's stage space), for a room without a Space Setup
struct Frame {
	float	head[16];
	Hands	hands;
	bool	floor_known;
	float	floor_y;
};

// One picture to draw: into `image` (a GL texture) of the given size, seen from `eye` (its pose in the reference space)
struct View {
	GLuint	image;
	int		width, height;
	float	projection[16], eye[16];
};

// What the model is shown on, in the shape of the engine's RenderOutput (platforms/pc/render_output.h): asked for all of this by
// engineDraw, once a frame, in this order. What only a headset has is left as it is by the others.
struct Output {
	virtual			~Output() {}
	virtual bool	BeginFrame(Frame &frame) = 0;		// (false: nothing to draw on now; EndFrame follows all the same)
	// between AR, over the room's passthrough, and VR, drawn opaque with a floor
	virtual bool	OverRoom() const					{ return false; }
	virtual void	SwitchRoom()						{}
	// the room's things now, into `things` (at most `most`): how many (0: no Space Setup); and the headset's Space Setup brought up
	virtual int		RoomThings(SceneThing *things, int most)	{ return 0; }
	virtual void	SetUpRoom()							{}
	// The VR view kept as it was left for each file (VS Code's uri, "" for none): the file shown changed; its view (the world in the
	// reference space) let go or moved; and what it is to be put back to now, if anything
	virtual void	FileShown(const char *file)			{}
	virtual void	ViewLeft(const float view[16])		{}
	virtual bool	ViewKept(float view[16])			{ return false; }
	// this frame's depth scan (what of the model is behind something in the room fades in AR, and the room's picture knows how far the
	// room is), and the camera's newest frame, if one came (which adds to the room's picture that solids reflect in AR)
	virtual bool	Scan(RoomScan &scan)				{ return false; }
	virtual bool	Camera(CameraView &camera)			{ return false; }
	// its pictures, each asked for, drawn, and given back: a headset's are the left eye's, then the right's
	virtual int		Views() const						{ return 1; }
	virtual bool	GetView(int i, View &view) = 0;
	virtual void	ViewDrawn(int i)					{}
	virtual void	EndFrame() = 0;
};

void	engineInit(const char *data_folder);	// (GL ready; where the link keeps the id VS Code knows this viewer by)
void	engineStop();
// a hand's mesh (0 left, 1 right; XR_FB_hand_tracking_mesh), drawn in VR where the hand is: its joints' rest poses (each a 4x4), its
// vertices (positions and normals, 3 each), the four joints that move each and how much (4 each), and its triangles
void	engineHandMesh(int hand, int joints, const float *bind, int vertices, const float *positions, const float *normals,
	const float *blend_joints, const float *blend_weights, int indices, const iso::uint16 *index);
// a frame: what VS Code has sent taken in, the hands followed (they hold and move the objects, and a bare left hand turned to the head
// brings up a menu on it, its buttons pressed by the right forefinger), the objects moved on, and each of the output's views drawn
void	engineDraw(Output &output);
// where the line from `from` along `along` (a unit) first comes to one of the objects, no further than `most`, all in the reference
// space: false when it meets none
bool	engineMeets(const float from[3], const float along[3], float most, float at[3]);
// a line for the log: VS Code, the model, the room's picture
void	engineStatus(char *text, size_t size);
