// What the web pages of the editors share: the stand-in for the extension's messaging, downloads, opening files and reading shapes.
import {installSettings, settingsItem} from './settings.js';
import {progress, isAbort} from '@isopodlabs/utilities/progress';

// a path or basic shape as the points the SVG editor takes, left open where a contour's last point is ON_END (the pages have no SVG parser)
export async function shapePoints(name, attributes) {
	const {parseSVGshape, makeCurve, bezier3Curve} = await import('@isopodlabs/binary_fonts');
	return bezier3Curve(makeCurve(parseSVGshape({name, attributes}, true) ?? {run() {}}), 1e-6);
}

// The digits the floor's axes are numbered with, baked into an atlas (src/glyphatlas.ts) from the font the pages carry; undefined if that
// cannot be had, and the floor goes without numbers. Made once.
let atlas;
export const digitAtlas = () => atlas ??= (async () => {
	try {
		const {digitAtlasOf} = await import('../out/web/glyphatlas.js');
		const response = await fetch('../assets/inter-digits.woff');
		return response.ok ? await digitAtlasOf(new Uint8Array(await response.arrayBuffer())) : undefined;
	} catch (error) {
		console.warn('the floor has no numbers:', error.message ?? error);
	}
})();

// The items of the page's fixed menu icon: Settings, and (once a page gives it) Save and Save as… (where the browser has a save dialog),
// which opens a menu of its own over them.
const hostItems = [];
let button, cascade;
const loadCascade = () => import('../out/webview/common/cascade.js');

// (the menu closes itself on a press away from it, which this button is: so look before it does, from a listener made before it has one)
let wasOpen = false, looking = false;
function lookBefore() {
	if (looking)
		return;
	looking = true;
	addEventListener('pointerdown', e => { wasOpen = !!button?.contains(e.target) && !!cascade?.isOpen; }, true);
}

async function addButton() {
	if (button)
		return;
	const m = await loadCascade();
	cascade = new m.Cascade(document.body, () => hostItems.flatMap(make => make(m)));
	button = Object.assign(document.createElement('button'), {id: 'web-menu', title: 'Settings and save', innerHTML: m.svgFace(menuIcon)});
	button.onclick = () => {
		if (wasOpen)
			return;
		const r = button.getBoundingClientRect();
		cascade.open(r.left + r.width / 2, r.bottom + 4);
	};
	document.body.append(button);
}
const addWhenReady = () => lookBefore() ?? document.body ? addButton() : addEventListener('DOMContentLoaded', addButton, {once: true});
const menuIcon = '<circle cx="8" cy="8" r="2.500"/><path d="M8 1.500v2M8 12.500v2M1.500 8h2M12.500 8h2M3.400 3.400l1.400 1.400M11.200 11.200l1.400 1.400M3.400 12.600l1.400-1.400M11.200 4.800l1.400-1.400"/>';

/** Settings in the page's fixed menu (installHost does it). */
function settingsMenu() {
	hostItems.push(m => [settingsItem(m)]);
	addWhenReady();
}

/** Save and Save as… in the page's fixed menu, for the pages that have no toolbar of their own. `save` is called with no arguments. */
export function saveControls(save) {
	const run = () => Promise.resolve(save()).catch(error => console.error(error));
	hostItems.unshift(({opItem}) => [
		opItem(saveIcon, 'Save (Ctrl/Cmd+S)', () => { run(); }, 'web-save'),
		...canPick() ? [opItem(saveAsIcon, 'Save as… (choose where, and the format by the name\'s extension)', () => { forgetSaved(); run(); }, 'web-save-as')] : [],
	]);
	addWhenReady();
}
const saveIcon = '<path d="M2.500 2.500h9l2 2v9h-11zM5 2.500v3.500h5v-3.500M5 13.500v-4h6v4"/>';
const saveAsIcon = '<path d="M8 2v8M4.500 6.500L8 10l3.500-3.500M2.500 13.500h11"/>';

// (a shader with each #include "file" replaced by the file's, as the extension's readShader does)
export const shaderText = async name => {
	const r = await fetch(`../assets/${name}`);
	if (!r.ok)
		throw new Error(`${name}: ${r.status}`);
	const source = (await r.text()).replace(/^[ \t]*#extension\s+GL_GOOGLE_include_directive\b.*$/gm, ''), files = new Map();	// (that line is only for shader-validator)
	for (const [, file] of source.matchAll(/^[ \t]*#include\s+"([^"]+)"/gm))
		files.set(file, await shaderText(file));
	return source.replace(/^[ \t]*#include\s+"([^"]+)"/gm, (_, file) => files.get(file));
};

export const send = message => window.postMessage(message, '*');

// The file the page last saved through the browser's save dialog (Chrome and Edge), which a later save of the same name writes over
// without asking again. Other browsers have only a download.
let saved;
export const forgetSaved = () => { saved = undefined; };
export const canPick = () => 'showSaveFilePicker' in window;

function downloadLink(blob, name) {
	const a = Object.assign(document.createElement('a'), {href: URL.createObjectURL(blob), download: name});
	document.body.append(a);
	a.click();
	a.remove();
	setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

const extensionOf = name => name.includes('.') ? name.slice(name.lastIndexOf('.')).toLowerCase() : '';

/** Saves a file: to the one the person chose before for this name, or to one they choose now (where the browser has a save dialog),
 *  or else as a download. `source` is the blob, or a function of the extension the file is to have (as the person named it in the
 *  dialog, or the name's own when there is none) that makes it, so the format can follow the name; it may give nothing, and
 *  nothing is saved. `types` are the dialog's [{description, accept: {mime: [extensions]}}] (by the name's own extension if none).
 *  `pick: false` always downloads (for a save of several files). */
export async function download(source, name, {pick = true, types} = {}) {
	const make = typeof source === 'function' ? source : () => source;
	if (!pick || !canPick()) {
		const blob = await make(extensionOf(name));
		return blob && downloadLink(blob, name);
	}
	try {
		if (saved?.name !== name) {
			const ext = extensionOf(name);
			saved = {name, handle: await showSaveFilePicker({
				suggestedName: name,
				types: types ?? (ext ? [{description: ext.slice(1).toUpperCase() + ' file', accept: {'application/octet-stream': [ext]}}] : undefined),
			})};
		}
		const blob = await make(extensionOf(saved.handle.name));
		if (!blob)
			return;
		const out = await saved.handle.createWritable();
		await out.write(blob);
		await out.close();
	} catch (error) {
		if (error?.name === 'AbortError')		// the dialog was cancelled
			return;
		console.warn('saving to a file failed, downloading instead:', error);
		saved = undefined;
		const blob = await make(extensionOf(name));
		if (blob)
			downloadLink(blob, name);
	}
}

// requests this side has made of the page, by id, waiting for its {resultId, result}
const pending = new Map();
let nextId = 1 << 20;	// apart from the page's own request ids
export const request = message => new Promise(resolve => { const requestId = nextId++; pending.set(requestId, resolve); send({...message, requestId}); });

// A file handed from the start page to an editor page, which a navigation cannot carry, through IndexedDB
const handoffStore = () => new Promise((resolve, reject) => {
	const open = indexedDB.open('web-editors', 1);
	open.onupgradeneeded = () => open.result.createObjectStore('handoff');
	open.onsuccess = () => resolve(open.result);
	open.onerror = () => reject(open.error);
});
const handoffDo = async (mode, f) => {
	const db = await handoffStore();
	return new Promise((resolve, reject) => {
		const t = db.transaction('handoff', mode), result = f(t.objectStore('handoff'));
		t.oncomplete = () => { db.close(); resolve(result.result); };
		t.onerror = () => reject(t.error);
	});
};
/** `files` are all that were given with `file` (a DICOMDIR's scans): they go along, with their paths */
export const handOff = (file, files = []) => handoffDo('readwrite', store => store.put({file, name: file.name, siblings: files.filter(f => f !== file).map(f => ({file: f, path: f.path ?? f.name}))}, 'file'));
/** The file the start page handed over, once (it is taken); a File of its name. */
export async function takeHandoff() {
	const entry = await handoffDo('readwrite', store => { const r = store.get('file'); store.delete('file'); return r; });
	return entry && Object.assign(new File([entry.file], entry.name, {type: entry.file.type}), {
		siblings: (entry.siblings ?? []).map(s => Object.assign(new File([s.file], s.file.name, {type: s.file.type}), {path: s.path})),
	});
}

// The files of a drop, the folders in it opened (each file's `path` is relative to what was dropped). Read at once: the drop's items are gone after an await.
async function droppedFiles(transfer) {
	const walk = async (entry, dir) => {
		if (entry.isFile)
			return [await new Promise((resolve, reject) => entry.file(resolve, reject))].map(f => Object.assign(f, {path: dir + f.name}));
		const reader = entry.createReader(), all = [];
		for (let batch; (batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject))).length;)
			all.push(...batch);
		return (await Promise.all(all.map(e => walk(e, `${dir}${entry.name}/`)))).flat();
	};
	const entries = [...transfer.items].map(i => i.webkitGetAsEntry?.()).filter(e => e);
	return entries.length ? (await Promise.all(entries.map(e => walk(e, '')))).flat() : [...transfer.files];
}
// the file to open of several: a DICOMDIR names the others (its scans), else the first
const mainFile = files => files.find(f => f.name.toUpperCase() === 'DICOMDIR') ?? files[0];

// What is shown until a file is open: a prompt and a button to choose one, and the page takes files dropped or pasted too.
// `open` is given the file (and all the files given with it: a folder's); `accepts` says which of the pasted files are for it. The result's `message` shows an error in place of the prompt.
export function openers(prompt, button, accept, open, accepts = () => true) {
	const welcome = Object.assign(document.createElement('div'), {innerHTML: `<p>${prompt}</p><button>${button}</button>`});
	welcome.style.cssText = 'position:fixed;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;z-index:10;font:14px sans-serif;color:#888;pointer-events:none';
	const line = welcome.firstChild, choose = welcome.querySelector('button');
	choose.style.cssText = 'pointer-events:auto;padding:6px 14px;border:1px solid #888;border-radius:4px;background:none;color:inherit;font:inherit;cursor:pointer';
	choose.onclick = () => Object.assign(document.createElement('input'), {type: 'file', accept, multiple: true, onchange(e) { const files = [...e.target.files]; if (files.length) open(mainFile(files), files); }}).click();
	document.body.append(welcome);

	addEventListener('paste', e => { const f = [...e.clipboardData.files].find(accepts); if (f) open(f, [f]); });
	addEventListener('dragover', e => e.preventDefault());
	addEventListener('drop', async e => {
		e.preventDefault();
		const files = e.dataTransfer ? await droppedFiles(e.dataTransfer) : [];
		if (files.length)
			open(mainFile(files), files);
	});
	return {remove: () => welcome.remove(), message: text => { line.textContent = text; welcome.style.display = ''; }};
}

// What acquireVsCodeApi gives the page, with `command` for the extension's side of the conversation: it is given each message the
// page posts, and what it returns (or throws) answers a request, as the extension's webview.ts does: {resultId, result} or {resultId,
// error}, with a Progress for the request that reports {progressId, fraction, stage} and throws once the page sends {cancel}.
export function installHost(command) {
	installSettings();
	settingsMenu();
	const running = new Map();		// the page's requests being worked on, by id, each with its AbortController
	window.acquireVsCodeApi = () => ({
		postMessage: async message => {
			if ('resultId' in message) {				// the page answering a request of ours
				pending.get(message.resultId)?.(message.result);
				pending.delete(message.resultId);
				return;
			}
			if ('cancel' in message) {
				running.get(message.cancel)?.abort();
				return;
			}
			const id = message.requestId;
			if (id === undefined) {
				try {
					await command(message);
				} catch (error) {
					console.error(error);
				}
				return;
			}
			const controller = new AbortController();
			running.set(id, controller);
			try {
				const result = await command(message, progress({signal: controller.signal, report: (fraction, stage) => send({progressId: id, fraction, stage})}));
				if (!controller.signal.aborted)
					send({resultId: id, result});
			} catch (error) {
				if (!isAbort(error))
					console.error(error);
				if (!controller.signal.aborted)
					send({resultId: id, error: {name: error?.name ?? 'Error', message: error?.message ?? String(error)}});
			} finally {
				running.delete(id);
			}
		},
		getState: () => undefined,
		setState: () => {},
	});
}
