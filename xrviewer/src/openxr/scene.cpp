// The room's walls, floor, ceiling and furniture from the headset's Space Setup (see scene.h). A query finds the rooms (spaces with a
// room layout), each room's container gives its things' uuids, and a second query loads those; each is made locatable where it is not
// already (answered by an event), then its label, outline and box are read once. Where each is, is asked each frame. (The things are
// not found by a query for their labels, nor by a query for everything: those give only the app's own anchors.)
#include "scene.h"
#include "poses.h"
#include "../host.h"
#include "base/strings.h"

const char* const SCENE_EXTENSIONS[3] = {XR_FB_SCENE_EXTENSION_NAME, XR_FB_SPATIAL_ENTITY_CONTAINER_EXTENSION_NAME, XR_FB_SCENE_CAPTURE_EXTENSION_NAME};

namespace {

PFN_xrQuerySpacesFB					xrQuerySpacesFB_;
PFN_xrRetrieveSpaceQueryResultsFB	xrRetrieveSpaceQueryResultsFB_;
PFN_xrSetSpaceComponentStatusFB		xrSetSpaceComponentStatusFB_;
PFN_xrGetSpaceComponentStatusFB		xrGetSpaceComponentStatusFB_;
PFN_xrGetSpaceSemanticLabelsFB		xrGetSpaceSemanticLabelsFB_;
PFN_xrGetSpaceBoundary2DFB			xrGetSpaceBoundary2DFB_;
PFN_xrGetSpaceBoundingBox3DFB		xrGetSpaceBoundingBox3DFB_;
PFN_xrGetSpaceContainerFB			xrGetSpaceContainerFB_;
PFN_xrRequestSceneCaptureFB			xrRequestSceneCaptureFB_;
XrAsyncRequestIdFB					capturing;

XrSession	session	= XR_NULL_HANDLE;
XrSpace		room	= XR_NULL_HANDLE;		// the reference space

// a thing found: its space, and what was read of it (`space` null for one waiting to be made locatable)
struct Thing {
	XrSpace				space;
	XrAsyncRequestIdFB	locating;			// (0 once it is locatable)
	SceneThing			what;
};
Thing		things[SCENE_MOST];
int			count;
XrAsyncRequestIdFB	finding_rooms, finding;		// the rooms' query, then their things'
XrUuidEXT	wanted[SCENE_MOST];						// the rooms' things
int			wanted_count;

// the labels the runtime is told it may give (later ones than its first version's are given only if named)
const char	*RECOGNISED = "TABLE,COUCH,FLOOR,CEILING,WALL_FACE,WINDOW_FRAME,DOOR_FRAME,STORAGE,BED,SCREEN,LAMP,PLANT,WALL_ART,INVISIBLE_WALL_FACE,OTHER";
const struct { const char *name; int label; } LABELS[] = {
	{"FLOOR", SCENE_FLOOR}, {"CEILING", SCENE_CEILING}, {"WALL_FACE", SCENE_WALL}, {"INVISIBLE_WALL_FACE", SCENE_INVISIBLE_WALL},
	{"TABLE", SCENE_TABLE}, {"DESK", SCENE_TABLE}, {"COUCH", SCENE_COUCH}, {"BED", SCENE_BED}, {"STORAGE", SCENE_STORAGE},
	{"SCREEN", SCENE_SCREEN}, {"LAMP", SCENE_LAMP}, {"PLANT", SCENE_PLANT}, {"WINDOW_FRAME", SCENE_WINDOW}, {"DOOR_FRAME", SCENE_DOOR},
	{"WALL_ART", SCENE_WALL_ART},
};
const char	*NAMES[] = {"other", "floor", "ceiling", "wall", "invisible wall", "table", "couch", "bed", "storage", "screen", "lamp", "plant",
	"window", "door", "wall art"};

bool enabled(XrSpace s, XrSpaceComponentTypeFB component) {
	XrSpaceComponentStatusFB status{XR_TYPE_SPACE_COMPONENT_STATUS_FB};
	return XR_SUCCEEDED(xrGetSpaceComponentStatusFB_(s, component, &status)) && status.enabled;
}

// its first label (a thing may have several, comma separated)
int labelOf(XrSpace s) {
	XrSemanticLabelsSupportInfoFB support{XR_TYPE_SEMANTIC_LABELS_SUPPORT_INFO_FB};
	support.flags = XR_SEMANTIC_LABELS_SUPPORT_MULTIPLE_SEMANTIC_LABELS_BIT_FB | XR_SEMANTIC_LABELS_SUPPORT_ACCEPT_DESK_TO_TABLE_MIGRATION_BIT_FB
		| XR_SEMANTIC_LABELS_SUPPORT_ACCEPT_INVISIBLE_WALL_FACE_BIT_FB;
	support.recognizedLabels = RECOGNISED;
	char text[256];
	XrSemanticLabelsFB labels{XR_TYPE_SEMANTIC_LABELS_FB, &support};
	labels.bufferCapacityInput	= sizeof text - 1;
	labels.buffer				= text;
	if (!enabled(s, XR_SPACE_COMPONENT_TYPE_SEMANTIC_LABELS_FB) || XR_FAILED(xrGetSpaceSemanticLabelsFB_(session, s, &labels)))
		return SCENE_OTHER;
	text[labels.bufferCountOutput < sizeof text ? labels.bufferCountOutput : sizeof text - 1] = 0;
	size_t first = strcspn(text, ",");
	for (auto &l : LABELS)
		if (strlen(l.name) == first && !strncmp(text, l.name, first))
			return l.label;
	return SCENE_OTHER;
}

// what a locatable thing is: its label, outline and box
void read(Thing &t) {
	SceneThing &w = t.what;
	memset(&w, 0, sizeof w);
	w.label = labelOf(t.space);
	if (enabled(t.space, XR_SPACE_COMPONENT_TYPE_BOUNDED_2D_FB)) {
		const int MOST = 512;
		static XrVector2f corners[MOST];
		XrBoundary2DFB outline{XR_TYPE_BOUNDARY_2D_FB};
		if (XR_SUCCEEDED(xrGetSpaceBoundary2DFB_(session, t.space, &outline)) && outline.vertexCountOutput <= uint32_t(MOST)) {
			outline.vertexCapacityInput	= outline.vertexCountOutput;
			outline.vertices			= corners;
			if (XR_SUCCEEDED(xrGetSpaceBoundary2DFB_(session, t.space, &outline))) {
				// (a long outline kept to every so many corners)
				int n = int(outline.vertexCountOutput), step = (n + SCENE_CORNERS - 1) / SCENE_CORNERS;
				for (int i = 0; i < n && w.corners < SCENE_CORNERS; i += step) {
					w.outline[w.corners][0] = corners[i].x;
					w.outline[w.corners][1] = corners[i].y;
					w.corners++;
				}
			}
		}
	}
	XrRect3DfFB box;
	if (enabled(t.space, XR_SPACE_COMPONENT_TYPE_BOUNDED_3D_FB) && XR_SUCCEEDED(xrGetSpaceBoundingBox3DFB_(session, t.space, &box))) {
		w.boxed	= true;
		w.lo[0]	= box.offset.x;
		w.lo[1]	= box.offset.y;
		w.lo[2]	= box.offset.z;
		w.hi[0]	= box.offset.x + box.extent.width;
		w.hi[1]	= box.offset.y + box.extent.height;
		w.hi[2]	= box.offset.z + box.extent.depth;
	}
	LOGI("scene: a %s%s%s", NAMES[w.label], w.corners ? ", outlined" : "", w.boxed ? ", boxed" : "");
}

}

static void query(const XrSpaceFilterInfoBaseHeaderFB *filter, XrAsyncRequestIdFB &request, const char *what) {
	XrSpaceQueryInfoFB query{XR_TYPE_SPACE_QUERY_INFO_FB};
	query.queryAction		= XR_SPACE_QUERY_ACTION_LOAD_FB;
	query.maxResultCount	= SCENE_MOST;
	query.filter			= filter;
	XrResult result = xrQuerySpacesFB_(session, (XrSpaceQueryInfoBaseHeaderFB*)&query, &request);
	if (XR_FAILED(result))
		LOGI("scene: looking for %s failed (%d)", what, result);
}

// a room's things' uuids, added to those wanted
static void contents(XrSpace s) {
	XrSpaceContainerFB container{XR_TYPE_SPACE_CONTAINER_FB};
	if (XR_FAILED(xrGetSpaceContainerFB_(session, s, &container)) || !container.uuidCountOutput)
		return;
	static XrUuidEXT uuids[SCENE_MOST * 2];
	container.uuidCapacityInput	= container.uuidCountOutput < SCENE_MOST * 2 ? container.uuidCountOutput : SCENE_MOST * 2;
	container.uuids				= uuids;
	if (XR_FAILED(xrGetSpaceContainerFB_(session, s, &container)))
		return;
	for (uint32_t i = 0; i < container.uuidCountOutput && wanted_count < SCENE_MOST; i++)
		wanted[wanted_count++] = uuids[i];
}

static void findRooms();

void sceneStart(XrInstance instance, XrSession s, XrSpace space) {
	auto load = [instance](const char* name, auto& f) { xrGetInstanceProcAddr(instance, name, (PFN_xrVoidFunction*)&f); };
	load("xrQuerySpacesFB", xrQuerySpacesFB_);
	load("xrRetrieveSpaceQueryResultsFB", xrRetrieveSpaceQueryResultsFB_);
	load("xrSetSpaceComponentStatusFB", xrSetSpaceComponentStatusFB_);
	load("xrGetSpaceComponentStatusFB", xrGetSpaceComponentStatusFB_);
	load("xrGetSpaceSemanticLabelsFB", xrGetSpaceSemanticLabelsFB_);
	load("xrGetSpaceBoundary2DFB", xrGetSpaceBoundary2DFB_);
	load("xrGetSpaceBoundingBox3DFB", xrGetSpaceBoundingBox3DFB_);
	load("xrGetSpaceContainerFB", xrGetSpaceContainerFB_);
	load("xrRequestSceneCaptureFB", xrRequestSceneCaptureFB_);
	if (!xrQuerySpacesFB_ || !xrRetrieveSpaceQueryResultsFB_ || !xrSetSpaceComponentStatusFB_ || !xrGetSpaceComponentStatusFB_
		|| !xrGetSpaceSemanticLabelsFB_ || !xrGetSpaceBoundary2DFB_ || !xrGetSpaceBoundingBox3DFB_ || !xrGetSpaceContainerFB_) {
		LOGI("scene: not offered, so the model has nothing in the room to rest on but the floor");
		return;
	}
	session	= s;
	room	= space;
	findRooms();
}

void sceneCapture() {
	if (!session || !xrRequestSceneCaptureFB_ || capturing)
		return;
	XrSceneCaptureRequestInfoFB info{XR_TYPE_SCENE_CAPTURE_REQUEST_INFO_FB};
	XrResult result = xrRequestSceneCaptureFB_(session, &info, &capturing);
	LOGI("scene: Space Setup %s (%d)", XR_SUCCEEDED(result) ? "brought up" : "could not be brought up", result);
	if (XR_FAILED(result))
		capturing = 0;
}

// the rooms looked for (their things are looked for once they are found), what was found before let go
static void findRooms() {
	for (int i = 0; i < count; i++)
		if (things[i].space)
			xrDestroySpace(things[i].space);
	count = wanted_count = 0;
	XrSpaceStorageLocationFilterInfoFB	where{XR_TYPE_SPACE_STORAGE_LOCATION_FILTER_INFO_FB};
	where.location	= XR_SPACE_STORAGE_LOCATION_LOCAL_FB;
	XrSpaceComponentFilterInfoFB		which{XR_TYPE_SPACE_COMPONENT_FILTER_INFO_FB};
	which.next			= &where;
	which.componentType	= XR_SPACE_COMPONENT_TYPE_ROOM_LAYOUT_FB;
	query((XrSpaceFilterInfoBaseHeaderFB*)&which, finding_rooms, "the rooms");
}

void sceneStop() {
	for (int i = 0; i < count; i++)
		if (things[i].space)
			xrDestroySpace(things[i].space);
	count	= wanted_count = 0;
	finding	= finding_rooms = 0;
	session	= XR_NULL_HANDLE;
}

bool sceneEvent(const XrEventDataBuffer& event) {
	if (!session)
		return false;
	switch (event.type) {
		case XR_TYPE_EVENT_DATA_SCENE_CAPTURE_COMPLETE_FB: {
			auto& e = (const XrEventDataSceneCaptureCompleteFB&)event;
			if (e.requestId != capturing)
				return false;
			capturing = 0;
			LOGI("scene: Space Setup done (%d): the room looked for again", e.result);
			findRooms();
			return true;
		}
		case XR_TYPE_EVENT_DATA_SPACE_QUERY_RESULTS_AVAILABLE_FB: {
			auto& e = (const XrEventDataSpaceQueryResultsAvailableFB&)event;
			if (e.requestId != finding && e.requestId != finding_rooms)
				return false;
			static XrSpaceQueryResultFB	results[SCENE_MOST];
			XrSpaceQueryResultsFB		got{XR_TYPE_SPACE_QUERY_RESULTS_FB};
			got.resultCapacityInput	= SCENE_MOST;
			got.results				= results;
			if (XR_FAILED(xrRetrieveSpaceQueryResultsFB_(session, e.requestId, &got)))
				return true;
			if (e.requestId == finding_rooms) {
				for (uint32_t i = 0; i < got.resultCountOutput; i++) {
					contents(results[i].space);
					xrDestroySpace(results[i].space);
				}
				return true;
			}
			for (uint32_t i = 0; i < got.resultCountOutput; i++) {
				XrSpace s = results[i].space;
				if (count == SCENE_MOST) {
					xrDestroySpace(s);
					continue;
				}
				Thing &t = things[count++];
				t.space		= s;
				t.locating	= 0;
				XrSpaceComponentStatusSetInfoFB info{XR_TYPE_SPACE_COMPONENT_STATUS_SET_INFO_FB};
				info.componentType	= XR_SPACE_COMPONENT_TYPE_LOCATABLE_FB;
				info.enabled		= XR_TRUE;
				XrResult result = enabled(s, XR_SPACE_COMPONENT_TYPE_LOCATABLE_FB) ? XR_ERROR_SPACE_COMPONENT_STATUS_ALREADY_SET_FB
					: xrSetSpaceComponentStatusFB_(s, &info, &t.locating);
				if (result == XR_ERROR_SPACE_COMPONENT_STATUS_ALREADY_SET_FB) {
					t.locating = 0;
					read(t);
				} else if (XR_FAILED(result)) {
					xrDestroySpace(s);
					count--;
				}
			}
			return true;
		}
		case XR_TYPE_EVENT_DATA_SPACE_QUERY_COMPLETE_FB: {
			auto& e = (const XrEventDataSpaceQueryCompleteFB&)event;
			if (e.requestId == finding_rooms) {
				finding_rooms = 0;
				if (!wanted_count) {
					LOGI("scene: no room (%d): run Space Setup on the headset for walls and tables to rest the model on", e.result);
					return true;
				}
				XrSpaceStorageLocationFilterInfoFB	where{XR_TYPE_SPACE_STORAGE_LOCATION_FILTER_INFO_FB};
				where.location	= XR_SPACE_STORAGE_LOCATION_LOCAL_FB;
				XrSpaceUuidFilterInfoFB				which{XR_TYPE_SPACE_UUID_FILTER_INFO_FB};
				which.next		= &where;
				which.uuidCount	= uint32_t(wanted_count);
				which.uuids		= wanted;
				query((XrSpaceFilterInfoBaseHeaderFB*)&which, finding, "the room's things");
				return true;
			}
			if (e.requestId != finding)
				return false;
			finding = 0;
			if (XR_FAILED(e.result) || !count)
				LOGI("scene: nothing found (%d): run Space Setup on the headset for walls and tables to rest the model on", e.result);
			else
				LOGI("scene: %d things in the room", count);
			return true;
		}
		case XR_TYPE_EVENT_DATA_SPACE_SET_STATUS_COMPLETE_FB: {
			auto& e = (const XrEventDataSpaceSetStatusCompleteFB&)event;
			for (int i = 0; i < count; i++) {
				Thing &t = things[i];
				if (!t.locating || t.locating != e.requestId)
					continue;
				t.locating = 0;
				if (XR_SUCCEEDED(e.result)) {
					read(t);
				} else {
					xrDestroySpace(t.space);
					things[i] = things[--count];
				}
				return true;
			}
			return false;
		}
		default:
			return false;
	}
}

int sceneLocate(XrTime time, SceneThing* out, int most) {
	int n = 0;
	const XrSpaceLocationFlags valid = XR_SPACE_LOCATION_POSITION_VALID_BIT | XR_SPACE_LOCATION_ORIENTATION_VALID_BIT;
	for (int i = 0; i < count && n < most; i++) {
		Thing &t = things[i];
		if (t.locating)
			continue;
		XrSpaceLocation where{XR_TYPE_SPACE_LOCATION};
		if (XR_FAILED(xrLocateSpace(t.space, room, time, &where)) || (where.locationFlags & valid) != valid)
			continue;
		out[n] = t.what;
		store(out[n].pose, poseMatrix(where.pose));
		n++;
	}
	return n;
}
