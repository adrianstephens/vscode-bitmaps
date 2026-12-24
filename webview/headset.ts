// The mesh viewer's page in a headset's browser (served by src/headset.ts): the page itself (meshEditor.ts), talking to the
// extension over a WebSocket where in VS Code it would post messages. What the extension sends comes as one binary message, the JSON
// and then its typed arrays, which are made views of it again (see encode in src/headset.ts); what the page sends goes as JSON. If the
// connection drops (VS Code closed, the network gone) it is made again, and the page asks for what to draw afresh.

const status = document.getElementById('headset-status')!;
const url = new URL('ws', location.href);
url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';

const ARRAYS: Record<string, new (buffer: ArrayBuffer, offset: number, length: number) => ArrayBufferView> = {
	Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array,
};

let socket: WebSocket | undefined;
let unsent: string[] = [];
let connected = false;

function connect() {
	const s = socket = new WebSocket(url);
	s.binaryType = 'arraybuffer';
	s.onopen = () => {
		status.textContent = '';
		// after a drop, what to draw is asked for again (the page asked once, as it started)
		if (connected)
			unsent.push(JSON.stringify({command: 'ready'}));
		connected = true;
		for (const text of unsent)
			s.send(text);
		unsent = [];
	};
	s.onmessage = event => {
		const data = typeof event.data === 'string' ? JSON.parse(event.data) : unpack(event.data as ArrayBuffer);
		if (data?.command === 'build') {
			if (data.build !== document.querySelector<HTMLMetaElement>('meta[name=build]')?.content)
				location.reload();
			return;
		}
		window.dispatchEvent(new MessageEvent('message', {data}));
	};
	s.onclose = () => {
		if (socket !== s)
			return;
		socket = undefined;
		status.textContent = 'VS Code is not answering: trying again…';
		setTimeout(connect, 2000);
	};
}

// A message as encode wrote it: [JSON length, array count] (u32 each), the JSON, then each array's byte length (u32), then the arrays,
// each part starting on a multiple of 8 bytes. The JSON has {"\u0000": index, "t": type} where each array was.
function unpack(data: ArrayBuffer) {
	const head = new DataView(data), jsonLength = head.getUint32(0, true), count = head.getUint32(4, true);
	const align = (n: number) => (n + 7) & ~7;
	let at = 8;
	const json = new TextDecoder().decode(new Uint8Array(data, at, jsonLength));
	at = align(at + jsonLength);
	const lengths = Array.from({length: count}, (_, i) => head.getUint32(at + i * 4, true));
	at = align(at + count * 4);
	const offsets = lengths.map(n => { const o = at; at = align(at + n); return o; });
	return JSON.parse(json, (_key, value) => {
		if (value && typeof value === 'object' && '\u0000' in value) {
			const i = value['\u0000'], Type = ARRAYS[value.t] ?? Uint8Array;
			return new Type(data, offsets[i], lengths[i] / ((Type as unknown as {BYTES_PER_ELEMENT: number}).BYTES_PER_ELEMENT));
		}
		return value;
	});
}

(window as unknown as {acquireVsCodeApi: () => unknown}).acquireVsCodeApi = () => ({
	postMessage(message: unknown) {
		const text = JSON.stringify(message);
		if (socket?.readyState === WebSocket.OPEN)
			socket.send(text);
		else
			unsent.push(text);
	},
	getState:	() => undefined,
	setState:	() => {},
});

// what goes wrong on the headset, said in VS Code (the headset's own console cannot be seen from inside VR)
const report = (message: string) => (window as unknown as {acquireVsCodeApi: () => {postMessage(m: unknown): void}}).acquireVsCodeApi().postMessage({command: 'error', message});
addEventListener('error', e => report(`${e.message} (${e.filename?.split('/').pop()}:${e.lineno})`));
addEventListener('unhandledrejection', e => report(`${e.reason?.stack ?? e.reason}`));
// the GPU giving up the picture (a frame that took it too long), and the page held up by one piece of work: once each
const canvas = document.querySelector('canvas'), gpu = () => {
	const gl = canvas?.getContext('webgl2'), info = gl?.getExtension('WEBGL_debug_renderer_info');
	return info ? gl!.getParameter(info.UNMASKED_RENDERER_WEBGL) : 'its GPU';
};
canvas?.addEventListener('webglcontextlost', () => report(`the headset's browser lost the picture (WebGL context lost, on ${gpu()}): drawing took it too long, or failed`), {once: true});
let held = false;
try {
	new PerformanceObserver(list => {
		const longest = Math.max(...list.getEntries().map(e => e.duration));
		if (longest > 1000 && !held) {
			held = true;
			report(`the headset's page was held up for ${(longest / 1000).toFixed(1)} s at once (on ${gpu()})`);
		}
	}).observe({type: 'longtask', buffered: true});
} catch {}		// (no long task timing in this browser)

connect();
import('./meshEditor.js');

export {};
