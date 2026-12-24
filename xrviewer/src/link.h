// The link to VS Code: the mesh viewer's headset server (src/headset.ts), on the computer the headset is plugged into, which
// `adb reverse tcp:8440 tcp:8440` (make deploy) makes the headset's own 127.0.0.1:8440; else one on the network, found by a UDP
// broadcast to the port. Each message is a u32 byte length then the message: ours JSON text, the server's as headset.ts's encode()
// makes them (JSON with its typed arrays apart, after it). Ours begins with a hello naming the headset (a random id kept in the app's
// data folder), which VS Code lets in from the network once told to.
#pragma once
#include "base/array.h"

struct LinkMessage {
	iso::malloc_block							bytes;		// as it came
	iso::const_memory_block						json;		// where the JSON's {"\u0000": i, "t": type} stands for arrays[i]
	iso::dynamic_array<iso::const_memory_block>	arrays;
};

// A thread connects (again a second later while it cannot), counting it done once the server has answered its hello (adb reverse
// takes a connection on the headset whether or not anything is listening on the computer), then says {"command":"ready","home":true}
// (home: followed by fitToWindow, which names the file shown). What comes is kept for linkTake, after a {"command":"connected"} of its
// own at each connection.
void							linkStart(int port, const char *data_folder);
void							linkStop();
void							linkSend(const char *json);		// (lost when not connected)
bool							linkConnected(char *name, size_t size);	// whether it is, and to which computer
iso::dynamic_array<LinkMessage>		linkTake();
// a message's parts found in its bytes (as encode() in src/headset.ts lays them out): false if they do not fit
bool							messageUnpack(LinkMessage &m);
