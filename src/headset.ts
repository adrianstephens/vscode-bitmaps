// The mesh viewer in a headset: its page (webview/headset.ts, which is meshEditor.ts talking over a WebSocket) served from here to
// the local network, for a Quest's browser to open and enter VR or AR with. It draws the mesh viewer last active in VS Code, and
// follows it: a new model, objects moved, undo and redo, simplification. It only looks: what its page asks that would change the
// document is not done.
//
// WebXR needs a secure page, so it is served over HTTPS, with a certificate made here (self-signed, kept a year) that the headset's
// browser is told once to accept. The address carries a code, kept between runs, so that only a page given the address can see the model.
//
// The native viewer (xrviewer/) is sent the same, over plain TCP to NATIVE_PORT, and is answered as the page is. It connects through
// adb reverse (the headset's own 127.0.0.1) where it can, else over the network: it asks for this with a UDP broadcast to NATIVE_PORT,
// which is answered with this computer's name. It begins with a hello naming itself (a random id it keeps, and what it is); one from
// this computer (adb reverse) is let in, one from elsewhere once VS Code is told to let that headset in (remembered), else it is refused.
import * as vscode from 'vscode';
import * as https from 'https';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as net from 'net';
import * as dgram from 'dgram';
import { execFile } from 'child_process';
import type { Duplex } from 'stream';
import type { IncomingMessage, ServerResponse } from 'http';
import { progress as makeProgress, isAbort, type Progress } from '@isopodlabs/utilities/progress';
import { pageImports } from './extension';

/** What the headset shows: its page's messages (requests when given `progress`) answered as the webview's are; `post` sends to that page alone */
export interface Shown {
	readonly file?: string;		// what it shows (a uri), by which a native viewer keeps where each was left in the room
	headset(message: any, post: (message: any) => void, progress?: Progress): any;
}

/** What a page is in: VR or AR in a headset, or 3D on a Lume Pad's screen */
export type SessionMode = 'immersive-vr' | 'immersive-ar' | 'lume-pad';

/** What the page says of itself, whatever it shows: what went wrong, and a session in the headset begun (drawing once its first frame is)
 * or ended; in AR, how the headset gives the room's depth ('' for not at all) */
export interface HeadsetEvents {
	error(message: string): void;
	session(mode?: SessionMode, drawing?: boolean, room?: string): void;
	/** whether a native viewer that has not been let in before, `name` at `address` on the network, may be (asked once at a time for each) */
	allow(name: string, address: string): Promise<boolean>;
}

/** The page's own markup (the body), as the webview has it */
export interface HeadsetPage {
	title:			string;
	body:			string;
	bodyClass:		string;
	stylesheets:	string[];
}

const FIRST_PORT	= 8443;
const NATIVE_PORT	= 8440;
const NATIVE_ASK	= 'isopod-mesh?';	// (the native viewer's broadcast, asking where VS Code is)
const TYPES: Record<string, string> = {'.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.frag': 'text/plain', '.vert': 'text/plain', '.glsl': 'text/plain', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.svg': 'image/svg+xml', '.png': 'image/png'};
// what the page may load: its scripts, the extension's assets and the packages' (nothing else of the extension's folder)
const SERVED		= /^(out\/webview|assets|node_modules\/@isopodlabs)\//;

/** A headset connected: the page over a WebSocket, or the native viewer */
interface Peer {
	running:	Map<number, AbortController>;	// its requests being worked on
	send(message: unknown): void;
	close(): void;
}

export class Headset {
	private server?:	https.Server;
	private native?:	net.Server;
	private finder?:	dgram.Socket;
	private asking		= new Map<string, Promise<boolean>>();	// the native viewers VS Code is asking about, by id
	private refused		= new Set<string>();					// and those it was told to refuse (until VS Code restarts)
	private clients		= new Set<Peer>();
	private shown?:		Shown;
	private readonly code:	string;
	port = 0;

	constructor(private readonly context: vscode.ExtensionContext, private readonly page: HeadsetPage, private readonly events: HeadsetEvents) {
		let code = context.globalState.get<string>('headset.code');
		if (!code) {
			code = crypto.randomBytes(4).toString('hex');
			context.globalState.update('headset.code', code);
		}
		this.code = code;
	}

	get running() { return !!this.server; }

	/** The page's addresses: one for each of this computer's addresses on the local network, the likeliest (Wi-Fi or Ethernet) first */
	addresses() {
		const ips = Object.entries(os.networkInterfaces())
			.flatMap(([name, list]) => (list ?? []).filter(a => a.family === 'IPv4' && !a.internal).map(a => ({name, ip: a.address})))
			.sort((a, b) => +!/^(en|eth|wlan|wi-?fi)/i.test(a.name) - +!/^(en|eth|wlan|wi-?fi)/i.test(b.name));
		return [...ips.map(a => a.ip), 'localhost'].map(host => `https://${host}:${this.port}/${this.code}/`);
	}

	async start() {
		if (this.server)
			return;
		const {key, cert} = await this.certificate();
		const server = https.createServer({key, cert}, (req, res) => this.request(req, res));
		server.on('upgrade', (req, socket) => this.upgrade(req, socket));
		// the port it had before, so an address the headset's browser keeps still works; else the first free one from 8443
		const before = this.context.globalState.get<number>('headset.port');
		for (const port of [...before ? [before] : [], ...Array.from({length: 20}, (_, i) => FIRST_PORT + i)]) {
			const error = await new Promise<NodeJS.ErrnoException | undefined>(resolve => {
				server.once('error', resolve);
				server.listen(port, () => { server.off('error', resolve); resolve(undefined); });
			});
			if (!error) {
				this.port = port;
				this.server = server;
				this.context.globalState.update('headset.port', port);
				await this.listenNative();
				return;
			}
			if (error.code !== 'EADDRINUSE')
				throw error;
		}
		throw new Error(`no free port from ${FIRST_PORT}`);
	}

	// the native viewer's connections (through adb reverse, or over the network) and its broadcasts asking where this is; without them
	// if another VS Code has the port
	private async listenNative() {
		const server = net.createServer(socket => {
			let hello = true;
			const client: NativeClient = new NativeClient(socket, text => {
				if (hello) {
					hello = false;
					this.hello(client, socket, text);
				} else if (this.clients.has(client)) {
					this.received(client, text);
				}
			}, () => this.clients.delete(client));
		});
		const error = await new Promise<NodeJS.ErrnoException | undefined>(resolve => {
			server.once('error', resolve);
			server.listen(NATIVE_PORT, () => { server.off('error', resolve); resolve(undefined); });
		});
		if (error) {
			this.events.error(`the native viewer cannot connect: port ${NATIVE_PORT} is ${error.code === 'EADDRINUSE' ? 'in use (by another VS Code window?)' : `not open (${error.message})`}`);
			return;
		}
		this.native = server;
		const finder = dgram.createSocket({type: 'udp4', reuseAddr: true});
		finder.on('message', (data, from) => {
			if (data.toString() === NATIVE_ASK)
				finder.send(JSON.stringify({name: os.hostname(), port: NATIVE_PORT}), from.port, from.address);
		});
		finder.on('error', error => {
			this.events.error(`the native viewer cannot find this over the network (${error.message}): it can still connect through adb reverse`);
			finder.close();
			if (this.finder === finder)
				this.finder = undefined;
		});
		finder.bind(NATIVE_PORT);
		this.finder = finder;
	}

	// A native viewer's first message, naming itself: let in at once from this computer (through adb reverse), else if it was before,
	// else once VS Code is told to (the headset waits meanwhile); refused if VS Code was told to refuse it, or if it does not say who it is
	private async hello(client: NativeClient, socket: net.Socket, text: string) {
		let id = '', name = 'A headset';
		try {
			const hello = JSON.parse(text);
			if (hello.command === 'hello' && typeof hello.id === 'string') {
				id		= hello.id;
				name	= typeof hello.name === 'string' && hello.name ? hello.name.slice(0, 60) : name;
			}
		} catch {}
		const address	= (socket.remoteAddress ?? '').replace(/^::ffff:/, '');
		const local		= address === '127.0.0.1' || address === '::1';
		const allowed	= this.context.globalState.get<string[]>('headset.allowed') ?? [];
		let allow		= local || allowed.includes(id);
		if (!allow && id && !this.refused.has(id)) {
			let asking = this.asking.get(id);
			if (!asking) {
				asking = this.events.allow(name, address).catch(() => false);
				this.asking.set(id, asking);
			}
			allow = await asking;
			if (this.asking.get(id) === asking) {
				this.asking.delete(id);
				if (allow)
					this.context.globalState.update('headset.allowed', [...new Set([...this.context.globalState.get<string[]>('headset.allowed') ?? [], id])]);
				else
					this.refused.add(id);
			}
		}
		if (socket.destroyed || !this.native)
			return;
		if (!allow) {
			client.send({command: 'refused'});
			client.close();
			return;
		}
		this.clients.add(client);
		client.send({command: 'build', build: this.build()});
	}

	stop() {
		for (const client of this.clients)
			client.close();
		this.clients.clear();
		this.server?.close();
		this.server = undefined;
		this.native?.close();
		this.native = undefined;
		this.finder?.close();
		this.finder = undefined;
	}

	/** Shows `shown` (on a headset that is connected now, or later) in place of what it showed, from the view it starts from */
	show(shown: Shown) {
		if (this.shown === shown)
			return;
		this.shown = shown;
		for (const client of this.clients)
			this.ready(client, true);
	}
	/** `shown` has gone: the headset keeps its last picture until another is shown */
	hidden(shown: Shown) {
		if (this.shown === shown)
			this.shown = undefined;
	}
	/** What `from` posts its own page, sent to the headset's too if it is what the headset shows */
	post(from: Shown, message: unknown) {
		if (from === this.shown)
			for (const client of this.clients)
				client.send(message);
	}

	// what to draw, for a page that has just connected or that shows something else now
	private async ready(client: Peer, home: boolean) {
		const shown = this.shown;
		if (!shown)
			return;
		try {
			await shown.headset({command: 'ready'}, m => client.send(m));
			if (home)
				client.send({command: 'fitToWindow', file: shown.file});
		} catch (error) {
			console.error('headset:', error);
		}
	}

	private request(req: IncomingMessage, res: ServerResponse) {
		const prefix = `/${this.code}/`;
		let rel: string;
		try {
			rel = decodeURIComponent(new URL(req.url ?? '/', 'https://headset').pathname);
		} catch {
			return res.writeHead(400).end();
		}
		if (!rel.startsWith(prefix))
			return res.writeHead(404, {'content-type': 'text/plain'}).end('not found: the address has a code after the port, as VS Code gives it');
		rel = rel.slice(prefix.length);
		if (rel === '' || rel === 'index.html')
			return res.writeHead(200, {'content-type': 'text/html', 'cache-control': 'no-cache'}).end(this.html());
		if (!SERVED.test(rel) || rel.split('/').includes('..'))
			return res.writeHead(404).end();
		const file = path.join(this.context.extensionPath, rel);
		fs.stat(file, (err, stat) => {
			if (err || !stat.isFile())
				return res.writeHead(404).end();
			res.writeHead(200, {'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-cache'});
			fs.createReadStream(file).pipe(res);
		});
	}

	private html() {
		const {title, body, bodyClass, stylesheets} = this.page;
		const imports = pageImports({uri: rel => `/${this.code}/${rel}`});
		const build = this.build();
		const links = ['node_modules/@isopodlabs/vscode_utils/assets/shared.css', ...stylesheets, 'assets/bitmap.css', 'assets/cascade.css']
			.map(href => `<link rel="stylesheet" href="${href}">`).join('\n');
		return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="build" content="${build}">
<title>${title}</title>
<link rel="icon" href="data:,">
<script type="importmap">${JSON.stringify({imports})}</script>
${links}
<style>
	:root { --vscode-editor-background: #1e1e1e; --vscode-foreground: #cccccc; --vscode-editor-font-family: ui-monospace, Menlo, Consolas, monospace; --vscode-font-family: sans-serif; }
	html, body { height: 100%; margin: 0; background: var(--vscode-editor-background); color: var(--vscode-foreground); }
	#headset-status { position: fixed; top: 8px; left: 50%; transform: translateX(-50%); font: 16px sans-serif; color: #e8a040; }
</style>
</head>
<body class="${bodyClass}" style="--cascade-size:32px;--cascade-scale:1;--cascade-magnify:1.6;--cascade-glass:0">
${body}
<div id="headset-status"></div>
<script type="module" src="out/webview/headset.js"></script>
</body>
</html>`;
	}

	// What the page runs, as when it was last built: a page left open in the headset while this was rebuilt and restarted reconnects
	// with its old scripts and shaders, and reloads itself on being told a different one
	private build() {
		const newest = (dir: string, of: RegExp) => Math.max(...fs.readdirSync(path.join(this.context.extensionPath, dir))
			.filter(f => of.test(f)).map(f => fs.statSync(path.join(this.context.extensionPath, dir, f)).mtimeMs));
		return String(Math.max(newest('out/webview', /^(headset|meshEditor)\.js$/), newest('assets', /\.(vert|frag|glsl)$/)));
	}

	private upgrade(req: IncomingMessage, socket: Duplex) {
		const key = req.headers['sec-websocket-key'];
		if (req.url !== `/${this.code}/ws` || typeof key !== 'string' || req.headers.upgrade?.toLowerCase() !== 'websocket') {
			socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
			return;
		}
		const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
		socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
		const client: Client = new Client(socket, text => this.received(client, text), () => this.clients.delete(client));
		this.clients.add(client);
		client.send({command: 'build', build: this.build()});
	}

	// a message from a page, answered as the webview's base class answers its page's (see vscode_utils webview.ts)
	private async received(client: Peer, text: string) {
		let message: any;
		try {
			message = JSON.parse(text);
		} catch {
			return;
		}
		if ('resultId' in message)		// (nothing here asks the page anything)
			return;
		if ('cancel' in message) {
			client.running.get(message.cancel)?.abort();
			return;
		}
		// (the native viewer asks to be told the file shown, and puts it in front or back where it was left: home)
		if (message.command === 'ready')
			return this.ready(client, message.home === true);
		// (said whether or not anything is shown)
		if (message.command === 'error')
			return this.events.error(String(message.message));
		if (message.command === 'xr')
			return this.events.session(message.mode, message.drawing, message.room === undefined ? undefined : String(message.room));
		const shown = this.shown, post = (m: unknown) => client.send(m);
		if (!shown)
			return message.requestId !== undefined && post({resultId: message.requestId, error: {name: 'Error', message: 'nothing is shown'}});
		if (message.requestId === undefined) {
			try {
				await shown.headset(message, post);
			} catch (error) {
				console.error('headset:', error);
			}
			return;
		}
		const id = message.requestId as number, controller = new AbortController();
		client.running.set(id, controller);
		try {
			const result = await shown.headset(message, post, makeProgress({signal: controller.signal, report: (fraction, stage) => post({progressId: id, fraction, stage})}));
			if (!controller.signal.aborted)
				post({resultId: id, result});
		} catch (e: any) {
			if (!controller.signal.aborted)
				post({resultId: id, error: {name: isAbort(e) || e instanceof vscode.CancellationError ? 'AbortError' : e?.name ?? 'Error', message: e?.message ?? String(e)}});
		} finally {
			client.running.delete(id);
		}
	}

	// The key and certificate the page is served with, made once and kept (in the extension's global storage) for a year
	private async certificate() {
		const file = path.join(this.context.globalStorageUri.fsPath, 'headset-certificate.json');
		try {
			const kept = JSON.parse(await fs.promises.readFile(file, 'utf8'));
			if (kept.expires > Date.now() + 86400000)
				return kept as {key: string, cert: string};
		} catch {}
		const made = selfSigned('Mesh viewer (VS Code)', ['localhost'], 365);
		await fs.promises.mkdir(path.dirname(file), {recursive: true});
		await fs.promises.writeFile(file, JSON.stringify(made), {mode: 0o600});
		return made;
	}
}

//--- a Lume Pad ----------------------------------------------------------------
//
// The 2020 Lume Pad (LPD-10W), an Android tablet whose screen shows 3D without glasses: the page weaves its four views (see the page's
// "on a Lume Pad"), but the backlight that parts them is switched by a service of the tablet's own firmware, which a web page cannot
// reach. So it is asked from here, over USB.

const LUME_LIGHTS = ['shell', 'service', 'call', 'leia_lights_service', '2', 'i32'];	// setBacklightMode(int), of android.leia.ILeiaLightsService

async function adb(...args: string[]) {
	const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
	const run = (command: string) => new Promise<string>((resolve, reject) => execFile(command, args, {timeout: 10000}, (error, out, err) => error ? reject(Object.assign(error, {message: err.trim() || error.message})) : resolve(out)));
	return run('adb').catch(error => {
		if (error.code !== 'ENOENT')
			throw error;
		if (sdk)
			return run(path.join(sdk, 'platform-tools', 'adb'));
		throw new Error('adb (Android\'s platform tools) was not found');
	});
}

async function lumePad(...args: string[]) {
	const serial = /^(\S+)\s+device\b.*\bmodel:LPD_10W\b/m.exec(await adb('devices', '-l'))?.[1];
	if (!serial)
		throw new Error('no Lume Pad is connected by USB with USB debugging on');
	return adb('-s', serial, ...args);
}

/** The Lume Pad's backlight made 3D's, or 2D's again */
export const lumeBacklight = (on: boolean) => lumePad(...LUME_LIGHTS, on ? '3' : '2');

/** The page at `address` (on localhost, `port`) opened in the Lume Pad's browser, over USB */
export async function openOnLumePad(address: string, port: number) {
	await lumePad('reverse', `tcp:${port}`, `tcp:${port}`);
	await lumePad('shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', `${address}?lume`);
}

//--- the WebSocket -------------------------------------------------------------
//
// Just what the page needs (RFC 6455): its messages, text or fragmented, pings and close; ours to it, binary. A page's message is small,
// so one past 16 MB ends the connection.

const MOST_IN = 16 << 20;

class Client implements Peer {
	running = new Map<number, AbortController>();
	private pending: Buffer	= Buffer.alloc(0);
	private fragments:	Buffer[] = [];

	constructor(private readonly socket: Duplex, private readonly received: (text: string) => void, closed: () => void) {
		socket.on('data', (chunk: Buffer) => this.data(chunk));
		socket.on('close', () => {
			for (const controller of this.running.values())
				controller.abort();
			closed();
		});
		socket.on('error', () => socket.destroy());
	}

	close() {
		this.write(8, [Buffer.from([0x03, 0xe9])]);		// 1001: going away
		this.socket.end();
	}

	send(message: unknown) {
		if (this.socket.writable)
			this.write(2, encode(message));
	}

	private write(opcode: number, parts: Uint8Array[]) {
		const n = parts.reduce((n, p) => n + p.length, 0);
		let head: Buffer;
		if (n < 126) {
			head = Buffer.from([0x80 | opcode, n]);
		} else if (n < 65536) {
			head = Buffer.from([0x80 | opcode, 126, n >> 8, n & 255]);
		} else {
			head = Buffer.alloc(10);
			head[0] = 0x80 | opcode;
			head[1] = 127;
			head.writeBigUInt64BE(BigInt(n), 2);
		}
		this.socket.cork();
		this.socket.write(head);
		for (const part of parts)
			this.socket.write(part);
		this.socket.uncork();
	}

	private data(chunk: Buffer) {
		this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
		for (;;) {
			const b = this.pending;
			if (b.length < 2)
				return;
			let length = b[1] & 127, at = 2;
			if (length === 126) {
				if (b.length < 4)
					return;
				length = b.readUInt16BE(2);
				at = 4;
			} else if (length === 127) {
				if (b.length < 10)
					return;
				length = Number(b.readBigUInt64BE(2));
				at = 10;
			}
			if (length > MOST_IN) {
				this.socket.destroy();
				return;
			}
			const masked = b[1] & 0x80, mask = masked ? b.subarray(at, at + 4) : undefined;
			if (masked)
				at += 4;
			if (b.length < at + length)
				return;
			const payload = Buffer.from(b.subarray(at, at + length));
			if (mask)
				for (let i = 0; i < payload.length; i++)
					payload[i] ^= mask[i & 3];
			this.pending = b.subarray(at + length);
			this.frame(!!(b[0] & 0x80), b[0] & 15, payload);
		}
	}

	private frame(fin: boolean, opcode: number, payload: Buffer) {
		switch (opcode) {
			case 8:		// close: answered, and ended
				this.write(8, [payload.subarray(0, 2)]);
				this.socket.end();
				return;
			case 9:		// ping
				this.write(10, [payload]);
				return;
			case 10:	// pong
				return;
		}
		this.fragments.push(payload);
		if (this.fragments.reduce((n, f) => n + f.length, 0) > MOST_IN) {
			this.socket.destroy();
			return;
		}
		if (fin) {
			const text = Buffer.concat(this.fragments).toString('utf8');
			this.fragments = [];
			this.received(text);
		}
	}
}

//--- the native viewer --------------------------------------------------------
//
// Plain TCP, each message a u32 (little-endian) byte length then the message: ours as encode() makes it, its JSON text.

class NativeClient implements Peer {
	running = new Map<number, AbortController>();
	private pending: Buffer = Buffer.alloc(0);

	constructor(private readonly socket: net.Socket, private readonly received: (text: string) => void, closed: () => void) {
		socket.setNoDelay(true);
		socket.on('data', chunk => this.data(chunk));
		socket.on('close', () => {
			for (const controller of this.running.values())
				controller.abort();
			closed();
		});
		socket.on('error', () => socket.destroy());
	}

	close() {
		this.socket.end();
	}

	send(message: unknown) {
		if (!this.socket.writable)
			return;
		const parts = encode(message), head = Buffer.alloc(4);
		head.writeUInt32LE(parts.reduce((n, p) => n + p.length, 0));
		this.socket.cork();
		this.socket.write(head);
		for (const part of parts)
			this.socket.write(part);
		this.socket.uncork();
	}

	private data(chunk: Buffer) {
		this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
		while (this.pending.length >= 4) {
			const n = this.pending.readUInt32LE(0);
			if (n > MOST_IN) {
				this.socket.destroy();
				return;
			}
			if (this.pending.length < 4 + n)
				return;
			const text = this.pending.toString('utf8', 4, 4 + n);
			this.pending = this.pending.subarray(4 + n);
			this.received(text);
		}
	}
}

/** A message as one binary WebSocket message, which webview/headset.ts unpacks: [JSON length, array count] (u32 each), the JSON, each
 *  array's byte length (u32), then the arrays, each part starting on a multiple of 8 bytes. The JSON has {"\u0000": index, "t": type}
 *  where each typed array was, and is otherwise what VS Code sends a webview (JSON, its typed arrays kept as they are). */
export function encode(message: unknown): Uint8Array[] {
	const arrays: ArrayBufferView[] = [];
	const json = Buffer.from(JSON.stringify(message, function (this: any, key, value) {
		const raw = this[key];		// (a Buffer's toJSON has made `value` something else)
		if (ArrayBuffer.isView(raw))
			return {'\u0000': arrays.push(raw) - 1, t: Buffer.isBuffer(raw) ? 'Uint8Array' : raw.constructor.name};
		return value;
	}) ?? 'null');
	const pad = (n: number) => Buffer.alloc((8 - (n & 7)) & 7);
	const head = Buffer.alloc(8);
	head.writeUInt32LE(json.length, 0);
	head.writeUInt32LE(arrays.length, 4);
	const lengths = Buffer.alloc(arrays.length * 4);
	arrays.forEach((a, i) => lengths.writeUInt32LE(a.byteLength, i * 4));
	return [head, json, pad(json.length), lengths, pad(lengths.length),
		...arrays.flatMap(a => [new Uint8Array(a.buffer, a.byteOffset, a.byteLength), pad(a.byteLength)])];
}

//--- a self-signed certificate -----------------------------------------------
//
// Node makes keys but not certificates, so the certificate's DER is written here: an EC P-256 key, signed by itself, naming `hosts`
// and this computer's addresses (a browser warns of it anyway, as no one it trusts signed it; it is accepted once).

function der(tag: number, ...parts: Buffer[]) {
	const body = Buffer.concat(parts), n = body.length;
	const length = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 255];
	return Buffer.concat([Buffer.from([tag, ...length]), body]);
}
const sequence	= (...parts: Buffer[]) => der(0x30, ...parts);
const integer	= (b: Buffer) => der(0x02, b[0] & 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b);
const utf8		= (s: string) => der(0x0c, Buffer.from(s, 'utf8'));
const utcTime	= (d: Date) => der(0x17, Buffer.from(d.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z'));
function oid(dotted: string) {
	const [a, b, ...rest] = dotted.split('.').map(Number);
	const base128 = (v: number) => { const out = [v & 127]; while ((v = Math.floor(v / 128))) out.unshift(128 | (v & 127)); return out; };
	return der(0x06, Buffer.from([40 * a + b, ...rest.flatMap(base128)]));
}

export function selfSigned(name: string, hosts: string[], days: number) {
	const {privateKey, publicKey} = crypto.generateKeyPairSync('ec', {namedCurve: 'prime256v1'});
	const ecdsaSha256	= sequence(oid('1.2.840.10045.4.3.2'));
	const subject		= sequence(der(0x31, sequence(oid('2.5.4.3'), utf8(name))));
	const now			= Date.now();
	const ips			= Object.values(os.networkInterfaces()).flatMap(list => (list ?? []).filter(a => a.family === 'IPv4').map(a => a.address));
	const altNames		= sequence(...hosts.map(h => der(0x82, Buffer.from(h))), ...ips.map(ip => der(0x87, Buffer.from(ip.split('.').map(Number)))));
	const serial		= crypto.randomBytes(16);
	serial[0] &= 0x7f;
	const tbs = sequence(
		der(0xa0, integer(Buffer.from([2]))),							// v3
		integer(serial),
		ecdsaSha256,
		subject,														// issuer: itself
		sequence(utcTime(new Date(now - 86400000)), utcTime(new Date(now + days * 86400000))),
		subject,
		publicKey.export({type: 'spki', format: 'der'}),
		der(0xa3, sequence(sequence(oid('2.5.29.17'), der(0x04, altNames)))),	// subjectAltName
	);
	const signature = crypto.sign('sha256', tbs, privateKey);
	const cert = sequence(tbs, ecdsaSha256, der(0x03, Buffer.from([0]), signature));
	const pem = `-----BEGIN CERTIFICATE-----\n${cert.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`;
	return {key: privateKey.export({type: 'pkcs8', format: 'pem'}) as string, cert: pem, expires: now + days * 86400000};
}
