// Where each file's model was left in the room, as spatial anchors saved on the headset (see anchors.h). The list of them is a text
// file in the app's folder: a line for each file, its anchor's uuid, where the model is from the anchor (16 numbers) and the file's
// name. Making, saving, finding and erasing an anchor are each answered later by an event, so each is a request remembered until then.
#include "anchors.h"
#include "poses.h"
#include "../host.h"
#include "stream.h"
#include "base/array.h"
#include "base/strings.h"

using namespace iso;

const char* const ANCHOR_EXTENSIONS[3] = {
	XR_FB_SPATIAL_ENTITY_EXTENSION_NAME, XR_FB_SPATIAL_ENTITY_STORAGE_EXTENSION_NAME, XR_FB_SPATIAL_ENTITY_QUERY_EXTENSION_NAME,
};

namespace {

PFN_xrCreateSpatialAnchorFB			xrCreateSpatialAnchorFB_;
PFN_xrSetSpaceComponentStatusFB		xrSetSpaceComponentStatusFB_;
PFN_xrSaveSpaceFB					xrSaveSpaceFB_;
PFN_xrEraseSpaceFB					xrEraseSpaceFB_;
PFN_xrQuerySpacesFB					xrQuerySpacesFB_;
PFN_xrRetrieveSpaceQueryResultsFB	xrRetrieveSpaceQueryResultsFB_;

XrSession	session	= XR_NULL_HANDLE;
XrSpace		room	= XR_NULL_HANDLE;		// the reference space
char		list_path[512];

// the anchors saved, by file
const int	MAX_FILES = 64, NAME = 512;
struct Kept {
	char		file[NAME];
	XrUuidEXT	uuid;
	float		from[16];		// the model's place from the anchor
};
Kept		kept[MAX_FILES];
int			kept_count;

char		shown[NAME];						// the file shown
XrSpace		anchor		= XR_NULL_HANDLE;		// its anchor, once found (or made), and where its model is from it
float		from[16];
XrSpace		replaced	= XR_NULL_HANDLE;		// the anchor a new one is being made for the shown file in place of, erased once that is saved

// requests answered later (0: none)
XrAsyncRequestIdFB	finding, making, storing, saving, locating;
char		finding_file[NAME], making_file[NAME];
float		making_from[16];
XrSpace		found		= XR_NULL_HANDLE;		// an anchor found, until it can be located

bool		said;		// (what went wrong said once)

void fail(XrResult result, const char* what) {
	if (!said)
		LOGI("anchors: %s failed (%d): models are not kept where they were left", what, result);
	said = true;
}

//--- the list ---

Kept* keptFor(const char* file) {
	for (int i = 0; i < kept_count; i++)
		if (!strcmp(kept[i].file, file))
			return &kept[i];
	return nullptr;
}

int hexDigit(char c) {
	return c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1;
}

// one line of the list: the uuid in hex, 16 numbers, a space and the file's name
bool readLine(const char* p, const char* end, Kept& k) {
	for (int i = 0; i < 16; i++, p += 2) {
		if (p + 2 > end || hexDigit(p[0]) < 0 || hexDigit(p[1]) < 0)
			return false;
		k.uuid.data[i] = uint8_t(hexDigit(p[0]) * 16 + hexDigit(p[1]));
	}
	for (int i = 0; i < 16; i++) {
		size_t n = from_string(p, end, k.from[i]);
		if (!n)
			return false;
		p += n;
	}
	if (p >= end || *p != ' ')
		return false;
	size_t n = min(size_t(end - p - 1), size_t(NAME - 1));
	memcpy(k.file, p + 1, n);
	k.file[n] = 0;
	return true;
}

void readList() {
	kept_count = 0;
	FileInput	f(list_path);
	if (!f.exists())
		return;
	dynamic_array<char>	text(f.length());
	text.resize(f.readbuff(text, text.size()));
	for (const char *p = text.begin(), *e = text.end(); p < e && kept_count < MAX_FILES;) {
		const char*	end = p;
		while (end < e && *end != '\n' && *end != '\r')
			end++;
		if (readLine(p, end, kept[kept_count]))
			kept_count++;
		p = end + 1;
	}
	LOGI("anchors: %d files' models kept where they were left", kept_count);
}

void writeList() {
	FileOutput	f(list_path);
	if (!f.exists()) {
		LOGI("anchors: %s cannot be written", list_path);
		return;
	}
	char	line[NAME + 512];
	for (int i = 0; i < kept_count; i++) {
		size_t	at = 0;
		for (uint8_t b : kept[i].uuid.data)
			at += _format(line + at, sizeof line - at, "%02x", b);
		for (float v : kept[i].from)
			at += _format(line + at, sizeof line - at, " %.9g", v);
		at += _format(line + at, sizeof line - at, " %s\n", kept[i].file);
		f.writebuff(line, at);
	}
}

//--- the steps ---

void drop(XrSpace& s) {
	if (s)
		xrDestroySpace(s);
	s = XR_NULL_HANDLE;
}

// a component of an anchor turned on: true if it already was (else it is asked for, and `request` says when it is)
bool turnOn(XrSpace s, XrSpaceComponentTypeFB component, XrAsyncRequestIdFB& request) {
	XrSpaceComponentStatusSetInfoFB info{XR_TYPE_SPACE_COMPONENT_STATUS_SET_INFO_FB};
	info.componentType	= component;
	info.enabled		= XR_TRUE;
	XrResult result = xrSetSpaceComponentStatusFB_(s, &info, &request);
	if (result == XR_ERROR_SPACE_COMPONENT_STATUS_ALREADY_SET_FB)
		return true;
	if (XR_FAILED(result))
		fail(result, component == XR_SPACE_COMPONENT_TYPE_STORABLE_FB ? "making an anchor storable" : "making an anchor locatable");
	return false;
}

void save(XrSpace s) {
	XrSpaceSaveInfoFB info{XR_TYPE_SPACE_SAVE_INFO_FB};
	info.space				= s;
	info.location			= XR_SPACE_STORAGE_LOCATION_LOCAL_FB;
	info.persistenceMode	= XR_SPACE_PERSISTENCE_MODE_INDEFINITE_FB;
	XrResult result = xrSaveSpaceFB_(session, &info, &saving);
	if (XR_FAILED(result))
		fail(result, "saving an anchor");
}

// an anchor found for the shown file, and located: its model put where it was from it
void use(XrSpace s) {
	const Kept* k = keptFor(shown);
	if (!k || strcmp(finding_file, shown)) {
		drop(s);
		return;
	}
	drop(anchor);
	anchor = s;
	memcpy(from, k->from, sizeof from);
	LOGI("anchors: the model put back where it was left");
}

}

void anchorsStart(XrInstance instance, XrSession s, XrSpace space, const char* folder) {
	auto load = [instance](const char* name, auto& f) { xrGetInstanceProcAddr(instance, name, (PFN_xrVoidFunction*)&f); };
	load("xrCreateSpatialAnchorFB", xrCreateSpatialAnchorFB_);
	load("xrSetSpaceComponentStatusFB", xrSetSpaceComponentStatusFB_);
	load("xrSaveSpaceFB", xrSaveSpaceFB_);
	load("xrEraseSpaceFB", xrEraseSpaceFB_);
	load("xrQuerySpacesFB", xrQuerySpacesFB_);
	load("xrRetrieveSpaceQueryResultsFB", xrRetrieveSpaceQueryResultsFB_);
	if (!xrCreateSpatialAnchorFB_ || !xrSetSpaceComponentStatusFB_ || !xrSaveSpaceFB_ || !xrEraseSpaceFB_ || !xrQuerySpacesFB_ || !xrRetrieveSpaceQueryResultsFB_) {
		LOGI("anchors: not offered, so models are not kept where they were left");
		return;
	}
	session	= s;
	room	= space;
	_format(list_path, sizeof list_path, "%s/anchors.txt", folder);
	readList();
	shown[0] = 0;
}

void anchorsStop() {
	drop(anchor);
	drop(replaced);
	drop(found);
	finding = making = storing = saving = locating = 0;
	session = XR_NULL_HANDLE;
}

void anchorsShow(const char* file) {
	if (!session || !strcmp(file, shown))
		return;
	_format(shown, NAME, "%s", file);
	drop(anchor);
	drop(replaced);
	const Kept* k = keptFor(file);
	if (!k)
		return;
	XrSpaceStorageLocationFilterInfoFB	where{XR_TYPE_SPACE_STORAGE_LOCATION_FILTER_INFO_FB};
	where.location	= XR_SPACE_STORAGE_LOCATION_LOCAL_FB;
	XrUuidEXT		uuid = k->uuid;
	XrSpaceUuidFilterInfoFB				which{XR_TYPE_SPACE_UUID_FILTER_INFO_FB};
	which.next		= &where;
	which.uuidCount	= 1;
	which.uuids		= &uuid;
	XrSpaceQueryInfoFB					query{XR_TYPE_SPACE_QUERY_INFO_FB};
	query.queryAction		= XR_SPACE_QUERY_ACTION_LOAD_FB;
	query.maxResultCount	= 1;
	query.filter			= (XrSpaceFilterInfoBaseHeaderFB*)&which;
	XrResult result = xrQuerySpacesFB_(session, (XrSpaceQueryInfoBaseHeaderFB*)&query, &finding);
	if (XR_FAILED(result))
		fail(result, "looking for an anchor");
	_format(finding_file, NAME, "%s", file);
}

void anchorsKeep(const float model[16], XrTime time) {
	if (!session || !shown[0])
		return;
	// the anchor where the model's origin is, turned as the reference space is; the model's place from it
	XrSpatialAnchorCreateInfoFB info{XR_TYPE_SPATIAL_ANCHOR_CREATE_INFO_FB};
	info.space					= room;
	info.poseInSpace.orientation.w = 1;
	info.poseInSpace.position	= {model[12], model[13], model[14]};
	info.time					= time;
	XrResult result = xrCreateSpatialAnchorFB_(session, &info, &making);
	if (XR_FAILED(result)) {
		fail(result, "making an anchor");
		return;
	}
	memcpy(making_from, model, sizeof making_from);
	making_from[12] = making_from[13] = making_from[14] = 0;
	_format(making_file, NAME, "%s", shown);
	// (the old anchor no longer places the model; erased once the new one is saved)
	if (anchor) {
		drop(replaced);
		replaced	= anchor;
		anchor		= XR_NULL_HANDLE;
	}
	finding = 0;
}

bool anchorsPlace(XrTime time, float model[16]) {
	if (!anchor)
		return false;
	XrSpaceLocation location{XR_TYPE_SPACE_LOCATION};
	if (XR_FAILED(xrLocateSpace(anchor, room, time, &location)))
		return false;
	const XrSpaceLocationFlags valid = XR_SPACE_LOCATION_POSITION_VALID_BIT | XR_SPACE_LOCATION_ORIENTATION_VALID_BIT;
	if ((location.locationFlags & valid) != valid)
		return false;
	store(model, iso::float4x4(poseMatrix(location.pose)) * matrix(from));
	return true;
}

bool anchorsEvent(const XrEventDataBuffer& event) {
	switch (event.type) {
		case XR_TYPE_EVENT_DATA_SPATIAL_ANCHOR_CREATE_COMPLETE_FB: {
			auto& e = (const XrEventDataSpatialAnchorCreateCompleteFB&)event;
			if (e.requestId != making) {
				if (XR_SUCCEEDED(e.result))
					xrDestroySpace(e.space);		// (one made before the last; not wanted)
				return true;
			}
			making = 0;
			if (XR_FAILED(e.result)) {
				fail(e.result, "making an anchor");
				return true;
			}
			// placing the model from now on, if its file is still shown, and saved
			if (!strcmp(making_file, shown)) {
				drop(anchor);
				anchor = e.space;
				memcpy(from, making_from, sizeof from);
			}
			if (turnOn(e.space, XR_SPACE_COMPONENT_TYPE_STORABLE_FB, storing))
				save(e.space);
			return true;
		}
		case XR_TYPE_EVENT_DATA_SPACE_SET_STATUS_COMPLETE_FB: {
			auto& e = (const XrEventDataSpaceSetStatusCompleteFB&)event;
			if (e.requestId == storing) {
				storing = 0;
				if (XR_SUCCEEDED(e.result))
					save(e.space);
				else
					fail(e.result, "making an anchor storable");
			} else if (e.requestId == locating) {
				locating = 0;
				if (XR_SUCCEEDED(e.result) && e.space == found) {
					XrSpace s = found;
					found = XR_NULL_HANDLE;
					use(s);
				} else {
					fail(e.result, "making an anchor locatable");
				}
			}
			return true;
		}
		case XR_TYPE_EVENT_DATA_SPACE_SAVE_COMPLETE_FB: {
			auto& e = (const XrEventDataSpaceSaveCompleteFB&)event;
			if (e.requestId != saving)
				return true;
			saving = 0;
			if (XR_FAILED(e.result)) {
				fail(e.result, "saving an anchor");
				return true;
			}
			Kept* k = keptFor(making_file);
			if (!k) {
				k = &kept[kept_count < MAX_FILES ? kept_count++ : MAX_FILES - 1];
				_format(k->file, NAME, "%s", making_file);
			}
			k->uuid = e.uuid;
			memcpy(k->from, making_from, sizeof k->from);
			writeList();
			if (e.space != anchor)
				xrDestroySpace(e.space);
			// the one it replaces erased from the headset
			if (replaced) {
				XrSpaceEraseInfoFB erase{XR_TYPE_SPACE_ERASE_INFO_FB};
				erase.space		= replaced;
				erase.location	= XR_SPACE_STORAGE_LOCATION_LOCAL_FB;
				XrAsyncRequestIdFB request;
				if (XR_FAILED(xrEraseSpaceFB_(session, &erase, &request)))
					drop(replaced);
			}
			return true;
		}
		case XR_TYPE_EVENT_DATA_SPACE_ERASE_COMPLETE_FB: {
			auto& e = (const XrEventDataSpaceEraseCompleteFB&)event;
			if (e.space == replaced)
				drop(replaced);
			return true;
		}
		case XR_TYPE_EVENT_DATA_SPACE_QUERY_RESULTS_AVAILABLE_FB: {
			auto& e = (const XrEventDataSpaceQueryResultsAvailableFB&)event;
			if (e.requestId != finding)
				return true;
			XrSpaceQueryResultFB	results[4];
			XrSpaceQueryResultsFB	got{XR_TYPE_SPACE_QUERY_RESULTS_FB};
			got.resultCapacityInput	= 4;
			got.results				= results;
			if (XR_FAILED(xrRetrieveSpaceQueryResultsFB_(session, e.requestId, &got)))
				return true;
			for (uint32_t i = 0; i < got.resultCountOutput; i++) {
				XrSpace s = results[i].space;
				if (i > 0 || strcmp(finding_file, shown)) {
					xrDestroySpace(s);
				} else if (turnOn(s, XR_SPACE_COMPONENT_TYPE_LOCATABLE_FB, locating)) {
					use(s);
				} else {
					drop(found);
					found = s;
				}
			}
			return true;
		}
		case XR_TYPE_EVENT_DATA_SPACE_QUERY_COMPLETE_FB: {
			auto& e = (const XrEventDataSpaceQueryCompleteFB&)event;
			if (e.requestId == finding) {
				finding = 0;
				if (XR_FAILED(e.result))
					LOGI("anchors: the anchor for %s was not found (%d)", shown, e.result);
			}
			return true;
		}
		default:
			return false;
	}
}
