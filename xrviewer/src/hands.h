// What is drawn of the hands, and on them. A menu of buttons on the left hand, drawn as the mesh viewer's cascade menus are (webview/common/cascade.ts, assets/cascade.css): a
// strip of rounded icons that come in one after another, grow under the finger as the Mac's dock's do, show a caption beside the one
// under it, and mark those that are on. It comes up while the bare left hand's palm is turned to the head, lying flat on the palm and
// running toward the fingers, and the right forefinger presses its buttons by pushing into them.
#pragma once
#include "graphics.h"

namespace iso {

struct MenuItem {
	int			icon;		// its icon in the icon atlas, or -1 for `text` as its face
	const char	*text;		// (short: "AR")
	const char	*caption;
	bool		active;		// marked, as a toggle that is on
};

// The atlases src/glyphatlas.ts bakes (into the APK, see engine.cpp): the icons' (bakeIcons: square cells of `cell` texels in a row, each the 16-unit view
// box with `margin` units round it, the edge 0.5 and `spread` units either way), and the characters' (bakeCharacters: cells `cellW`
// wide, each `cell_em` = {x0, y0, width, height} in ems, a character centred in the pitch; its advances in ems)
void	menuIcons(const uint8 *data, int width, int height, int cell, float margin, float spread);
void	menuText(const uint8 *data, int width, int height, int cellW, const float cell_em[4], float pitch, float spread, const char *chars, const float *advances);

// the hands as the menu needs them (the reference space): the left hand's grip pose (its x away from the palm), the right forefinger's
// tip (its poke pose: the finger along -z)
struct MenuHands {
	bool		left, tip;
	float3x4	grip, poke;
};
// once a frame, at `time` (seconds): whether it is up, and which of `items` the forefinger pressed (-1: none)
int		menuFrame(const MenuItem *items, int count, const float3x4 &head, const MenuHands &hands, double time);
// drawn over what is in the eye's frame buffer (bound): `to_clip` the reference space into the eye's clip space, `eye` where it is
void	menuDraw(const float4x4 &to_clip, float3 eye);

// A notice from the computer, held in front of the head a little below the middle of the view, over everything (in the menu's
// style): `text` its lines at each '|' (and wrapped where they are long; empty: none). noticeFrame once a frame, with the head's pose,
// noticeDraw for each eye as menuDraw.
void	noticeFrame(const char *text, const float3x4 &head);
void	noticeDraw(const float4x4 &to_clip, float3 eye);

// The hands drawn where they are (in VR, where they are not seen): each hand's mesh (engineHandMesh) moved by its joints, softly lit,
// a little translucent, against the depth of what is drawn already. `joints[i]` hand i's 26 joints (4x4s; null where it is not tracked),
// `scale[i]` its size against its mesh's.
void	handsDraw(const float4x4 &to_clip, float3 eye, const float (*const joints[2])[16], const float scale[2]);

}
