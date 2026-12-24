#include "link.h"
#include "host.h"
#include "comms/ip.h"
#include "stream.h"
#include "thread.h"
#include "base/strings.h"
#include "extra/json.h"
#include <sys/random.h>

using namespace iso;

namespace {

const char				ASK[] = "isopod-mesh?";		// (the broadcast asking where VS Code is: see src/headset.ts)

atomic<bool>			stopping, running;
Mutex					lock;			// (for connection, peer and kept)
SOCKET					connection = INVALID_SOCKET;
char					peer[64];		// the computer connected to
dynamic_array<LinkMessage>	kept;
char					hello[160];		// what the headset says first: who it is

bool readAll(SOCKET s, void *to, size_t n) {
	for (auto p = (uint8*)to; n;) {
		size_t got = socket_receive(s, p, n);
		if (got == 0)
			return false;
		p += got;
		n -= got;
	}
	return true;
}

bool writeAll(SOCKET s, const void *from, size_t n) {
	for (auto p = (const uint8*)from; n;) {
		size_t put = socket_send(s, p, n);
		if (put == 0)
			return false;
		p += put;
		n -= put;
	}
	return true;
}

bool sendFramed(SOCKET s, const char *json) {
	uint32 n = uint32(strlen(json));
	return writeAll(s, &n, 4) && writeAll(s, json, n);
}

void keep(LinkMessage &&m) {
	auto w = with(lock);
	kept.push_back(move(m));
}

// a message, unpacked (one that does not unpack is said in the log and skipped): false once the connection has ended
bool receive(SOCKET s, LinkMessage &m) {
	for (;;) {
		uint32 n;
		m = LinkMessage();
		if (!readAll(s, &n, 4) || !readAll(s, m.bytes.create(n), n))
			return false;
		if (messageUnpack(m))
			return true;
		LOGI("a message from VS Code did not unpack (%u bytes)", n);
	}
}

void wait(float seconds) {
	for (int i = 0, n = int(seconds * 10); i < n && !stopping; i++)
		Thread::sleep(0.1f);
}

// The id VS Code knows this headset by, kept in `folder` (made the first time: 16 random bytes in hex), and the hello that says it
void makeHello(const char *folder) {
	char	id[33] = "", file[256];
	iso::_format(file, sizeof file, "%s/link-id", folder);
	{
		FileInput	f(file);
		if (f.exists())
			id[f.readbuff(id, 32)] = 0;
	}
	if (strlen(id) != 32) {
		uint8	bytes[16];
		if (getentropy(bytes, sizeof bytes) != 0)
			LOGI("no random bytes for this headset's id: VS Code may take it for another");
		for (int i = 0; i < 16; i++)
			iso::_format(id + i * 2, 3, "%02x", bytes[i]);
		FileOutput	f(file);
		if (f.exists())
			f.writebuff(id, 32);
	}
	char	name[64] = "";
	hostName(name, sizeof name);
	// (kept to what needs no escaping in JSON)
	for (char *c = name; *c; c++)
		if (*c == '"' || *c == '\\' || *c < ' ')
			*c = ' ';
	iso::_format(hello, sizeof hello, R"({"command":"hello","id":"%s","name":"%s"})", id, *name ? name : "A headset");
}

// VS Code on the network, found by a broadcast to the port that it answers (with its name, and the port to connect to): false if none
// answers within half a second
bool find(int port, IP4::socket_addr &found, char *name, size_t name_size) {
	SOCKET	s = socket_create(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
	if (s == INVALID_SOCKET)
		return false;
	IP4::socket_addr	to(IP4::broadcast, port), from;
	bool		ok = socket_setopt(s, SOL_SOCKET, SO_BROADCAST, 1) && to.send(s, ASK, sizeof(ASK) - 1) > 0;
	char		answer[256];
	int			got = ok && socket_select(0.5f, s) ? from.recv(s, answer, sizeof(answer) - 1) : 0;
	socket_close(s);
	if (got <= 0)
		return false;
	answer[got] = 0;
	try {
		JSONval	j = memory_reader(answer, answer + got).get();
		found = IP4::socket_addr(from.ip, (j / "port").get(port));
		iso::_format(name, name_size, "%s", (j / "name").get("?"));
		return true;
	} catch (const char *error) {
		return false;
	}
}

// connected to `to`, and what it answered the hello with: false if it could not be reached or did not answer (meanwhile the socket is
// `connection`, so that linkStop can end the wait)
bool attempt(const IP4::socket_addr &to, SOCKET &s, LinkMessage &first) {
	s = socket_create(AF_INET, SOCK_STREAM, 0);
	if (s == INVALID_SOCKET)
		return false;
	if (to.connect(s)) {
		with_do(lock, [s]() { connection = s; });
		if (sendFramed(s, hello) && receive(s, first))
			return true;
	}
	with_do(lock, []() { connection = INVALID_SOCKET; });
	socket_close(s);
	s = INVALID_SOCKET;
	return false;
}

bool refused(const LinkMessage &m) {
	try {
		JSONval j = memory_reader((const char*)m.json.p, (const char*)m.json.p + m.json.size()).get();
		return strcmp((j / "command").get(""), "refused") == 0;
	} catch (const char *error) {
		return false;
	}
}

// VS Code counts as there once it has answered the hello: adb reverse takes a connection on the headset (and then ends it) whether
// or not anything on the computer is listening. Through adb reverse where it can, else on the network.
void run(int port) {
	bool said = false;
	while (!stopping) {
		SOCKET		s;
		LinkMessage		first;
		char		name[64] = "this computer";
		IP4::socket_addr	at;
		bool		connected = attempt(IP4::socket_addr(IP4::localhost, port), s, first);
		if (!connected && !stopping && find(port, at, name, sizeof name)) {
			char ip[16];
			iso::_format(ip, sizeof ip, "%d.%d.%d.%d", at.ip[0], at.ip[1], at.ip[2], at.ip[3]);
			LOGI("found VS Code on %s (%s): connecting (VS Code asks whether to let this headset in, the first time)", name, ip);
			connected = attempt(at, s, first);
		}
		if (!connected) {
			if (!said)
				LOGI("waiting for VS Code: through USB (adb reverse tcp:%d tcp:%d) or on the same network, once it shows a model in the headset (Show in Headset)", port, port);
			said = true;
			wait(1);
			continue;
		}
		if (refused(first)) {
			LOGI("VS Code on %s refused this headset (asked again once VS Code restarts)", name);
			socket_close(s);
			with_do(lock, []() { connection = INVALID_SOCKET; });
			wait(10);
			continue;
		}

		socket_setopt(s, IPPROTO_TCP, TCP_NODELAY, 1);
		LOGI("connected to VS Code on %s", name);
		with_do(lock, [&name]() { strncpy(peer, name, sizeof peer - 1); });
		said = false;
		static const char text[] = R"({"command":"connected"})";
		LinkMessage	hello;
		hello.bytes	= const_memory_block(text, sizeof(text) - 1);
		hello.json	= hello.bytes;
		keep(move(hello));
		keep(move(first));
		linkSend(R"({"command":"ready","home":true})");

		for (LinkMessage m; receive(s, m);)
			keep(move(m));

		with_do(lock, []() { connection = INVALID_SOCKET; peer[0] = 0; });
		socket_close(s);
		if (!stopping) {
			LOGI("VS Code went");
			wait(1);
		}
	}
	running = false;
}

}

// a message's parts found in its bytes, each part starting on a multiple of 8: false if they do not fit
bool messageUnpack(LinkMessage &m) {
	auto	b		= (const uint8*)m.bytes;
	size_t	size	= m.bytes.size(), at = 8;
	auto	up8		= [](size_t n) { return (n + 7) & ~size_t(7); };
	if (size < 8)
		return false;
	uint32	json_length	= ((const uint32*)b)[0], count = ((const uint32*)b)[1];
	if (at + json_length > size)
		return false;
	m.json			= const_memory_block(b + at, json_length);
	at				= up8(at + json_length);
	auto	lengths	= (const uint32*)(b + at);
	at				= up8(at + count * 4);
	if (at > size)
		return false;
	for (uint32 i = 0; i < count; i++) {
		if (at + lengths[i] > size)
			return false;
		m.arrays.push_back(const_memory_block(b + at, lengths[i]));
		at = up8(at + lengths[i]);
	}
	return true;
}

void linkStart(int port, const char *data_folder) {
	makeHello(data_folder);
	stopping	= false;
	running		= true;
	RunThread("link", [port]() { run(port); });
}

// (the engine's threads are detached: this waits for it to say it has finished, a second at most)
void linkStop() {
	stopping = true;
	{
		auto w = with(lock);
		if (connection != INVALID_SOCKET)
			shutdown(connection, SHUT_RDWR);
	}
	for (int i = 0; i < 100 && running; i++)
		Thread::sleep(0.01f);
}

void linkSend(const char *json) {
	auto w = with(lock);
	if (connection != INVALID_SOCKET)
		sendFramed(connection, json);
}

bool linkConnected(char *name, size_t size) {
	auto w = with(lock);
	iso::_format(name, size, "%s", (const char*)peer);
	return connection != INVALID_SOCKET && peer[0];
}

dynamic_array<LinkMessage> linkTake() {
	dynamic_array<LinkMessage> taken;
	auto w = with(lock);
	swap(taken, kept);
	return taken;
}
