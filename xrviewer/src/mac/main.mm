// The viewer in a window on the Mac: what VR shows, with no headset. The camera looks from where a headset would be when it is put on,
// and the mouse is the right hand: dragged from an object it holds it (with Option it turns it, and the wheel takes it nearer or
// further), from anywhere else it goes round what is in the middle of the view; the right button slides the view and the wheel goes
// nearer or further. H puts everything back where it started, F shows or hides the floor.
#include "../engine.h"
#include "../matrices.h"
#include "../host.h"
#include "base/strings.h"
#include <signal.h>
#include <stdarg.h>
#include <unistd.h>
#import <Cocoa/Cocoa.h>
#import <QuartzCore/QuartzCore.h>

using iso::float3;
using iso::float3x4;
using iso::cross;
using iso::normalise;
using iso::len;
using iso::exchange;
using iso::clear;

//-----------------------------------------------------------------------------
// what the viewer asks of the system
//-----------------------------------------------------------------------------

void hostLog(const char *format, ...) {
	va_list args;
	va_start(args, format);
	vfprintf(stderr, format, args);
	va_end(args);
	fputc('\n', stderr);
}

// (beside the program)
iso::malloc_block hostAsset(const char *name) {
	NSString			*folder = NSBundle.mainBundle.executablePath.stringByDeletingLastPathComponent;
	NSData				*data = [NSData dataWithContentsOfFile: [folder stringByAppendingPathComponent: @(name)]];
	iso::malloc_block	block;
	if (data.length)
		memcpy(block.create(data.length), data.bytes, data.length);
	return block;
}

// the environment's XRVIEWER_<name>
void hostSetting(const char *name, char (&value)[HOST_SETTING]) {
	char	variable[64];
	iso::_format(variable, sizeof variable, "XRVIEWER_%s", name);
	const char *set = getenv(variable);
	iso::_format(value, sizeof value, "%s", set ? set : "");
}

void hostName(char *name, size_t size) {
	gethostname(name, size);
	name[size - 1] = 0;
}

//-----------------------------------------------------------------------------
// the window as what the engine draws on
//-----------------------------------------------------------------------------

namespace {

const float	HALF_VIEW	= 0.5f;			// the tangent of half the view's height's angle
const float	LOOK_DOWN	= -0.611f;		// how far down it first looks (35 degrees: the engine puts the objects there in VR, see LOOK_DOWN_SIN)
const float	FURTHEST	= 100;

struct Window : Output {
	NSOpenGLContext	*context;
	int				width = 0, height = 0;		// in pixels
	GLuint			picture = 0, frame_buffer = 0;

	// the camera, in the reference space (y up; the head is at its origin, looking along -z), and how far in front what it goes round is
	float3			eye;
	float			yaw, pitch, pivot;

	// the mouse as the right hand: where it holds, its turn, and how far in front of the camera that is
	bool			holding = false;
	float3			held_at;
	float			held_depth;
	float3x4		held_turn;
	bool			home = false, floor = false;		// (keys pressed since the last frame)

	Window() { look(); }

	// where it first looks from
	void look() {
		eye		= float3{0, 0, 0};
		yaw		= 0;
		pitch	= LOOK_DOWN;
		pivot	= 0.6f;
	}
	float3x4 camera() const {
		float	cy = iso::cos(yaw), sy = iso::sin(yaw), cp = iso::cos(pitch), sp = iso::sin(pitch);
		float3	right{cy, 0, -sy}, ahead{-sy * cp, sp, -cy * cp};
		return float3x4(right, cross(right, ahead), -ahead, eye);
	}
	// what of the view is at x, y (each -1 to 1, y up), one unit in front of the camera, from it
	float3 through(float x, float y) const {
		float3x4 c = camera();
		return c.x * (x * HALF_VIEW * width / height) + c.y * (y * HALF_VIEW) - c.z;
	}

	bool take(float x, float y) {
		float3		to = through(x, y), along = normalise(to);
		const float	from[3] = {eye.x, eye.y, eye.z}, dir[3] = {along.x, along.y, along.z};
		float		at[3];
		if (!height || !engineMeets(from, dir, FURTHEST, at))
			return false;
		holding		= true;
		held_at		= float3{at[0], at[1], at[2]};
		held_depth	= len(held_at - eye) / len(to);
		held_turn	= float3x4(iso::identity);
		return true;
	}
	void carry(float x, float y) {
		held_at = eye + through(x, y) * held_depth;
	}
	// about the camera's own axes: across by `x` and up by `y` (radians)
	void turnHeld(float x, float y) {
		float3x4	c = camera();
		c.w			= float3{0, 0, 0};
		float		cx = iso::cos(x), sx = iso::sin(x), cy = iso::cos(-y), sy = iso::sin(-y);
		float3x4	turn = float3x4(float3{cx, 0, -sx}, float3{0, 1, 0}, float3{sx, 0, cx}, float3{0, 0, 0})
			* float3x4(float3{1, 0, 0}, float3{0, cy, sy}, float3{0, -sy, cy}, float3{0, 0, 0});
		held_turn	= c * turn * get_inverse(c) * held_turn;
	}
	// what it goes round: what is in the middle of the view, if anything is
	void aim() {
		float3		along = through(0, 0);
		const float	from[3] = {eye.x, eye.y, eye.z}, dir[3] = {along.x, along.y, along.z};
		float		at[3];
		if (height && engineMeets(from, dir, FURTHEST, at))
			pivot = len(float3{at[0], at[1], at[2]} - eye);
	}
	void goRound(float x, float y) {
		float3	about = eye + through(0, 0) * pivot;
		yaw		-= x;
		pitch	= iso::clamp(pitch + y, -1.55f, 1.55f);
		eye		= about - through(0, 0) * pivot;
	}
	void slide(float x, float y) {
		float3x4 c = camera();
		eye = eye - (c.x * (x * width / height) + c.y * y) * (HALF_VIEW * pivot);
	}
	void nearer(float by) {
		float	to = iso::clamp(pivot * iso::exp(-by), 0.02f, FURTHEST / 2);
		eye		= eye + through(0, 0) * (pivot - to);
		pivot	= to;
	}

	bool BeginFrame(Frame &frame) override {
		if (!width || !height)
			return false;
		clear(frame);
		if (home)
			look();
		// (where a headset would be, not the camera: the objects are put in front of it when they are placed)
		store(frame.head, float3x4(iso::identity));
		Hands &hands	= frame.hands;
		hands.home		= exchange(home, false);
		hands.floor		= exchange(floor, false);
		hands.held[1]	= hands.posed[1] = holding;
		float3x4 hand	= held_turn;
		hand.w			= held_at;
		for (int i = 0; i < 2; i++) {
			store(hands.pose[i], i && holding ? hand : float3x4(iso::identity));
			store(hands.poke[i], float3x4(iso::identity));
			hands.scale[i] = 1;
		}
		return true;
	}
	void FileShown(const char *file) override {
		look();
		holding = false;
	}

	// (the engine draws into a texture, which is put in the window at the end)
	bool GetView(int i, View &view) override {
		static int	made[2];
		if (made[0] != width || made[1] != height) {
			made[0]	= width;
			made[1]	= height;
			if (!frame_buffer)
				glGenFramebuffers(1, &frame_buffer);
			if (!picture)
				glGenTextures(1, &picture);
			GLint bound = 0;
			glGetIntegerv(GL_TEXTURE_BINDING_2D, &bound);
			glBindTexture(GL_TEXTURE_2D, picture);
			glTexImage2D(GL_TEXTURE_2D, 0, GL_SRGB8_ALPHA8, width, height, 0, GL_RGBA, GL_UNSIGNED_BYTE, nullptr);
			glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAX_LEVEL, 0);
			glBindTexture(GL_TEXTURE_2D, bound);
		}
		float	up = HALF_VIEW, across = up * width / height;
		view.image	= picture;
		view.width	= width;
		view.height	= height;
		store(view.projection, projectionOf(-across, across, -up, up, 0.01f, FURTHEST));
		store(view.eye, camera());
		return true;
	}
	void EndFrame() override {
		if (!picture)
			return;
		glBindFramebuffer(GL_READ_FRAMEBUFFER, frame_buffer);
		glFramebufferTexture2D(GL_READ_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, picture, 0);
		glBindFramebuffer(GL_DRAW_FRAMEBUFFER, 0);
		glBlitFramebuffer(0, 0, width, height, 0, 0, width, height, GL_COLOR_BUFFER_BIT, GL_NEAREST);
		glBindFramebuffer(GL_READ_FRAMEBUFFER, 0);
		[context flushBuffer];
	}
};

}

//-----------------------------------------------------------------------------
// the window
//-----------------------------------------------------------------------------

@interface ViewerView : NSOpenGLView
@end

@implementation ViewerView {
	Window			window;
	CADisplayLink	*link;
}

- (instancetype)initWithFrame:(NSRect)rect {
	const NSOpenGLPixelFormatAttribute wanted[] = {
		NSOpenGLPFAOpenGLProfile, NSOpenGLProfileVersion4_1Core, NSOpenGLPFADoubleBuffer, NSOpenGLPFAAccelerated,
		NSOpenGLPFAColorSize, 24, NSOpenGLPFAAlphaSize, 8, 0
	};
	self = [super initWithFrame: rect pixelFormat: [[NSOpenGLPixelFormat alloc] initWithAttributes: wanted]];
	self.wantsBestResolutionOpenGLSurface = YES;
	return self;
}

- (void)prepareOpenGL {
	[super prepareOpenGL];
	[self.openGLContext makeCurrentContext];
	LOGI("%s, OpenGL %s", glGetString(GL_RENDERER), glGetString(GL_VERSION));
	// (the core profile draws nothing without a vertex array object: this one is the engine's, as GL ES's own is)
	GLuint array;
	glGenVertexArrays(1, &array);
	glBindVertexArray(array);

	window.context = self.openGLContext;
	NSString *folder = [NSSearchPathForDirectoriesInDomains(NSApplicationSupportDirectory, NSUserDomainMask, YES).firstObject stringByAppendingPathComponent: @"xrviewer"];
	[NSFileManager.defaultManager createDirectoryAtPath: folder withIntermediateDirectories: YES attributes: nil error: nil];
	engineInit(folder.UTF8String);

	link = [self displayLinkWithTarget: self selector: @selector(frame:)];
	[link addToRunLoop: NSRunLoop.mainRunLoop forMode: NSRunLoopCommonModes];
}

- (void)frame:(CADisplayLink*)sender {
	[self.openGLContext makeCurrentContext];
	NSSize size		= [self convertSizeToBacking: self.bounds.size];
	window.width	= int(size.width);
	window.height	= int(size.height);
	engineDraw(window);

	// every 10 seconds, a line saying how things are
	static CFTimeInterval	said = sender.timestamp;
	static int				frames;
	frames++;
	if (sender.timestamp - said >= 10) {
		char	engine[1024];
		engineStatus(engine, sizeof engine);
		LOGI("status: %.0f fps; %s", frames / (sender.timestamp - said), engine);
		said	= sender.timestamp;
		frames	= 0;
	}
}

- (BOOL)acceptsFirstResponder	{ return YES; }

// the mouse in the view, each way from -1 to 1
- (NSPoint)at:(NSEvent*)event {
	NSPoint	p	= [self convertPoint: event.locationInWindow fromView: nil];
	NSSize	s	= self.bounds.size;
	return NSMakePoint(p.x / s.width * 2 - 1, p.y / s.height * 2 - 1);
}

- (void)mouseDown:(NSEvent*)event {
	NSPoint	p = [self at: event];
	if (!window.take(p.x, p.y))
		window.aim();
}
- (void)mouseDragged:(NSEvent*)event {
	NSPoint	p = [self at: event];
	if (!window.holding)
		window.goRound(event.deltaX * 0.01f, -event.deltaY * 0.01f);
	else if (event.modifierFlags & NSEventModifierFlagOption)
		window.turnHeld(event.deltaX * 0.01f, -event.deltaY * 0.01f);
	else
		window.carry(p.x, p.y);
}
- (void)mouseUp:(NSEvent*)event {
	window.holding = false;
}
- (void)rightMouseDown:(NSEvent*)event {
	window.aim();
}
- (void)rightMouseDragged:(NSEvent*)event {
	NSSize	s = self.bounds.size;
	window.slide(event.deltaX * 2 / s.width, -event.deltaY * 2 / s.height);
}
- (void)scrollWheel:(NSEvent*)event {
	float	by = event.scrollingDeltaY * (event.hasPreciseScrollingDeltas ? 0.005f : 0.05f);
	if (window.holding) {
		NSPoint	p = [self at: event];
		window.held_depth *= iso::exp(by);
		window.carry(p.x, p.y);
	} else {
		window.nearer(by);
	}
}
- (void)magnifyWithEvent:(NSEvent*)event {
	window.nearer(event.magnification);
}
- (void)keyDown:(NSEvent*)event {
	NSString	*key = event.charactersIgnoringModifiers.lowercaseString;
	if ([key isEqual: @"h"])
		window.home = true;
	else if ([key isEqual: @"f"])
		window.floor = true;
	else
		[super keyDown: event];
}

@end

@interface ViewerApp : NSObject<NSApplicationDelegate>
@end

@implementation ViewerApp
- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication*)app	{ return YES; }
- (void)applicationWillTerminate:(NSNotification*)note						{ engineStop(); }
@end

int main() {
	signal(SIGPIPE, SIG_IGN);		// (VS Code gone as it is written to: an error from the write, not the end of this)
	@autoreleasepool {
		NSApplication	*app = NSApplication.sharedApplication;
		ViewerApp		*delegate = [ViewerApp new];
		app.delegate	= delegate;
		app.activationPolicy = NSApplicationActivationPolicyRegular;

		NSMenu	*bar = [NSMenu new], *menu = [NSMenu new];
		[menu addItemWithTitle: @"Quit xrviewer" action: @selector(terminate:) keyEquivalent: @"q"];
		[bar addItemWithTitle: @"" action: nil keyEquivalent: @""].submenu = menu;
		app.mainMenu = bar;

		NSRect		rect	= NSMakeRect(0, 0, 1000, 800);
		NSWindow	*window	= [[NSWindow alloc] initWithContentRect: rect
			styleMask: NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable
			backing: NSBackingStoreBuffered defer: NO];
		window.releasedWhenClosed = NO;
		window.title		= @"xrviewer";
		window.contentView	= [[ViewerView alloc] initWithFrame: rect];
		[window makeFirstResponder: window.contentView];
		[window center];
		[window makeKeyAndOrderFront: nil];
		[app activate];
		[app run];
	}
	return 0;
}
