// The mesh viewer: a file read by @isopodlabs/binary_meshes, drawn by webview/meshEditor.ts. The file is watched, and drawn
// again when it changes, as an exported STL is each time it is exported. A .scad file (the 'scad.viewer' view of it) is drawn as
// its field or its solids, made again a moment after each edit to its text.
import * as vscode from 'vscode';
import * as webview from '@isopodlabs/vscode_utils/webview';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { execFile } from 'child_process';
import * as bin from '@isopodlabs/binary';
import { STL, GCode, solid, type Model, type Mesh, type mesher, type SliceSettings, type Arranged } from '@isopodlabs/binary_meshes';
import { float2, float3, float3x4 } from '@isopodlabs/maths/vector';
import { localFonts } from './fonts';
import { tracking } from './filereader';
import { MeshModel, renderData, sliceMenuValues, sliceToGcode, SliceCache, solidsModel, arrange, onBed, type Placing, type SliceQuality } from './meshmodel';
import type { Progress } from '@isopodlabs/utilities/progress';
import { withProgress } from '@isopodlabs/vscode_utils/progress';
import { scadFileSolids } from './scad/solids';
import { parse } from './scad/parser';
import { evaluate, renderScad, partsAt } from './scad/field';
import type { Camera } from './scad/evaluate';
import * as SDF from './scad/sdf';
import type { MessageIn, MessageOut, SolidData, SliceMenuValues, FieldData, CallLoc } from '../webview/meshEditor';

import { JSX } from '@isopodlabs/vscode_utils/jsx-runtime';
import { setActiveViewer, activeEditor, readShader, digitAtlas, webviewPage, files, editedFiles } from './extension';
import { Headset, lumeBacklight, openOnLumePad, type SessionMode } from './headset';
import { PrintJob, listPorts, type Temperatures } from './serial';
import { locateCura, overrideSliceSettings, overridePrinterSettings, defaultSliceSettings, defaultPrinterSettings, resolveActiveCuraSettings, extractSliceSettings, extractPrinterSettings } from './slicing';

// a move by v, as a placement; a placement from its columns, as the page sends them (12 numbers)
const translation = (v: float3) => float3x4(float3(1, 0, 0), float3(0, 1, 0), float3(0, 0, 1), v);
const matrix = (t: number[]) => float3x4(float3(t[0], t[1], t[2]), float3(t[3], t[4], t[5]), float3(t[6], t[7], t[8]), float3(t[9], t[10], t[11]));

// One of what a document draws, other than its meshes (which their model's build places): a solid a .scad file makes, or a .scad file's
// field, with what the page is sent of it, and where it is placed
interface Placed<Shape, Data> {
	shape:	Shape;
	data:	Data;
	at:		float3x4;
}

// Where what a document draws comes from, and whether it is made again as that changes: a file, read again when something else writes
// it; a .scad file's text, made again a moment after each edit to it, drawn as its field or its solids (and the module the menu asked to
// run after the text, those it offers, and the view it asks for); or nothing (an untitled model, G-code sliced here, a .scad file's solids once moved)
type Source =
	| {kind: 'file'}
	| {kind: 'scad', draws: 'field' | 'solids', run?: string, modules?: {names: string[], running?: string}, camera?: Camera}
	| {kind: 'none'};

// the box of a solid, low enough to stand it on the bed (its faces' boxes can leave a curved face's a little high)
function solidBox(s: solid.Solid) {
	const box = solid.solidBounds(s);
	return float3.extent.from([float3(box.min.x, box.min.y, solid.solidExtentZ(s)[0]), box.max]);
}
// the box of a field, where it is placed
function fieldBox({data: {center: c, half: h}, at}: Placed<SDF.Sdf, FieldData>) {
	return float3.extent.from(Array.from({length: 8}, (_, i) => at.mulPos(float3(c.x + (i & 1 ? h.x : -h.x), c.y + (i & 2 ? h.y : -h.y), c.z + (i & 4 ? h.z : -h.z)))));
}

class MeshDocument implements vscode.CustomDocument {
	// What it draws, each placed, numbered in this order (as the page numbers its objects): its meshes (a file's, a model made, G-code's
	// beads), the solids a .scad file makes, a .scad file's field
	meshes	= new MeshModel();
	solids:	Placed<solid.Solid, SolidData>[] = [];
	field?:	Placed<SDF.Sdf, FieldData>;
	source:	Source;
	// whether a .scad file following its text stands what it makes in the middle of the printer's bed (Move onto the bed), worked out
	// afresh each time it is made, so that it stays there as the text changes; else it is where the file has it
	onBed	= false;
	// made by a .scad file (millimetres, z up), as a model made by Open Mesh, or solids once moved, are
	scad	= false;
	// set while this writes the file, so that the watcher does not read back what was just written
	writing = false;
	error?:		string;
	// a G-code document's own text, saved as it is (its model, the beads and travels, is read from it)
	gcode?:		Uint8Array | GCode;		// (or the program, for G-code sliced here, which has no text until it is saved)
	warnings:	string[] = [];
	private fileWatcher?: vscode.FileSystemWatcher;
	private running?:	AbortController;
	private watchers	= new Map<string, vscode.Disposable>();		// the other files its .scad text read, or looked for
	private rerun?:		ReturnType<typeof setTimeout>;
	private edits?:		vscode.Disposable;
	private texts		= new Map<string, string>();		// each edited file's text when it was last made again from

	// not read from a file: there is no file until it is saved
	get untitled()	{ return this.uri.scheme === 'untitled'; }
	get ext() 		{ return path.extname(this.uri.fsPath).toLowerCase(); }
	// the .scad text it follows, if it does
	get follows()	{ return this.source.kind === 'scad' ? this.source : undefined; }

	// onChange is called when the file is changed by something else, as an exported STL is each time it is exported
	constructor(public readonly uri: vscode.Uri, private onChange: () => void) {
		// (a .scad file follows its text, which is what changes when it is saved)
		if (this.ext === '.scad') {
			this.source = {kind: 'scad', draws: 'field'};
			this.follow();
		} else if (!this.untitled) {
			this.source = {kind: 'file'};
			const changed = () => !this.writing && onChange();
			this.fileWatcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(path.dirname(uri.fsPath), path.basename(uri.fsPath)));
			this.fileWatcher.onDidChange(changed);
			this.fileWatcher.onDidCreate(changed);
		} else {
			this.source = {kind: 'none'};
		}
	}

	// made again a moment after each edit to its .scad text, or to any file it read that is open in an editor (read as the editor has it,
	// see FileReader: a text editor's, or an image in the bitmap editor), and when such a file is closed (its unsaved changes given up)
	private follow() {
		const ours = (doc: vscode.TextDocument) => doc.uri.toString() === this.uri.toString() || (doc.uri.scheme === 'file' && this.watchers.has(doc.uri.fsPath));
		// (only when the text is different: VS Code also says a document changed when only its dirty state or the like did, and
		// something can put back the same text)
		const edited = (doc: vscode.TextDocument, event?: vscode.TextDocumentChangeEvent) => {
			const key = doc.uri.toString(), text = doc.getText();
			if (ours(doc) && this.texts.get(key) !== text) {
				this.texts.set(key, text);
				this.again();
			} else if (ours(doc) && event) {
				// TEMP-DEBUG: what VS Code says changed when the text did not
				console.log(`TEMP-DEBUG ${new Date().toISOString()} ${path.basename(doc.uri.fsPath)} unchanged: version ${doc.version}, dirty ${doc.isDirty}, reason ${event.reason}, ${event.contentChanges.length} changes`,
					event.contentChanges.map(c => ({range: `${c.range.start.line}:${c.range.start.character}-${c.range.end.line}:${c.range.end.character}`, offset: c.rangeOffset, length: c.rangeLength, text: JSON.stringify(c.text.slice(0, 200)), textLength: c.text.length})),
					new Error('stack').stack);
			}
		};
		const closed = (doc: vscode.TextDocument) => {
			this.texts.delete(doc.uri.toString());
			if (ours(doc))
				this.again();
		};
		for (const doc of vscode.workspace.textDocuments)
			if (ours(doc))
				this.texts.set(doc.uri.toString(), doc.getText());
		this.edits ??= vscode.Disposable.from(
			vscode.workspace.onDidChangeTextDocument(event => edited(event.document, event)),
			vscode.workspace.onDidCloseTextDocument(closed),
			editedFiles.changed.event(full => this.watchers.has(full) && this.again()),
		);
	}
	// A .scad file's solids kept as they were last made, following its text no more, each where it is: they can then be moved, and are
	// saved as meshes (see MeshViewer.place: the first move of one disconnects them, and its undo step reconnects)
	disconnect() {
		if (!this.follows || !this.solids.length)
			return false;
		this.edits?.dispose();
		this.edits = undefined;
		this.watch([]);
		clearTimeout(this.rerun);
		this.running?.abort();
		this.source = {kind: 'none'};
		this.field = undefined;
		this.scad = true;
		return true;
	}
	// its .scad file followed again, its solids made afresh from the text
	async reconnect() {
		this.source = {kind: 'scad', draws: 'solids'};
		this.follow();
		await this.load();
	}

	// where each thing it draws is placed, numbered as the page numbers them
	placements(): float3x4[] {
		return [...this.meshes.placements(), ...this.solids.map(s => s.at), ...(this.field ? [this.field.at] : [])];
	}
	place(transforms: Map<number, float3x4>) {
		const n = this.meshes.placements().length, own = new Map([...transforms].filter(([i]) => i < n));
		if (own.size)
			this.meshes.place(own);
		this.solids.forEach((s, i) => s.at = transforms.get(n + i) ?? s.at);
		if (this.field)
			this.field.at = transforms.get(n + this.solids.length) ?? this.field.at;
	}
	// what a .scad file following its text made, put where it goes: on the bed, if it is kept there, else where the file has it
	settle() {
		const made = [...this.solids, ...(this.field ? [this.field] : [])];
		made.forEach(t => t.at = float3x4.identity());
		const by = this.onBed ? this.toBed() : undefined;
		if (by)
			made.forEach(t => t.at = translation(by));
	}
	// everything it draws moved by `by` (its meshes' build as a whole, so what the file shares stays shared)
	moveBy(by: float3) {
		const t = translation(by);
		this.meshes.move(by);
		this.solids.forEach(s => s.at = t.mulAffine(s.at));
		if (this.field)
			this.field.at = t.mulAffine(this.field.at);
	}
	// each thing it draws as one to arrange or put on the bed: its meshes' objects, then each solid, then its field
	placings(): Placing[] {
		const n = this.meshes.placements().length;
		return [
			...this.meshes.objects(),
			...this.solids.map((s, i) => {
				const placed = solid.transform(s.shape, s.at);
				return {at: new Map([[n + i, s.at]]), box: solidBox(placed), footprint: () => solid.solidFootprint(placed)};
			}),
			...(this.field ? [{at: new Map([[n + this.solids.length, this.field.at]]), box: fieldBox(this.field), footprint: () => {
				const {min, max} = fieldBox(this.field!);
				return [float2(min.x, min.y), float2(max.x, min.y), float2(max.x, max.y), float2(min.x, max.y)];
			}}] : []),
		];
	}
	// how far to move what it draws for it to stand in the middle of the printer's bed
	toBed(): float3 | undefined {
		return bedMove(this.placings().map(p => p.box));
	}

	// what it draws, where it is placed, to slice: its meshes made one, else its solids (a .scad file following its text is sliced from
	// the text instead, see scadPart)
	async toSlice(): Promise<Mesh | solid.Solid> {
		if (this.solids.length)
			return this.solids.flatMap(s => solid.transform(s.shape, s.at));
		if (this.meshes.model)
			return this.meshes.mesh();
		throw new Error(this.error ?? `${path.basename(this.uri.fsPath)} draws nothing`);
	}
	// what toSlice makes it from, which, while it is the same, it makes the same
	sliceKey(): unknown[] {
		return [this.meshes.model, this.meshes.tolerance, this.error, ...this.solids.flatMap(s => [s.shape, s.at]), this.field?.shape, this.field?.at];
	}

	// what is saved: its meshes, or its solids made meshes
	private saving() {
		if (!this.solids.length)
			return this.meshes;
		const meshes = new MeshModel();
		meshes.use(solidsModel(this.solids.map(s => solid.transform(s.shape, s.at)), this.solids.map(s => s.data)));
		return meshes;
	}

	private again() {
		clearTimeout(this.rerun);
		this.rerun = setTimeout(this.onChange, 250);
	}

	// a model made, not read (Open Mesh)
	init(model: Model) {
		this.scad = true;
		this.meshes.use(model);
	}

	// what it draws made again from where it comes from
	async load() {
		const follows = this.follows;
		if (follows)
			return follows.draws === 'solids' ? this.runScript() : this.renderField();
		if (this.source.kind === 'file')
			await this.read(this.uri, this.ext);
	}
	// its meshes read from a file (its own, or a backup of it)
	async read(uri: vscode.Uri, ext: string) {
		const bytes		= await vscode.workspace.fs.readFile(uri);
		const dir		= path.dirname(uri.fsPath);
		this.gcode		= ext === '.gcode' ? bytes : undefined;
		await this.meshes.read(bytes, ext, async name => {
			try {
				return await fs.promises.readFile(path.resolve(dir, name));
			} catch {
				return undefined;
			}
		});
	}
	// The file's solids made afresh from its text, giving up any run still going. What it made replaces what was drawn (a field, too, once
	// it makes any solids); if it fails, what was drawn stays, with the error, and if it is cancelled, simply stays. Every other file it read
	// is watched, and a change runs it again.
	async runScript() {
		this.running?.abort();
		const running = this.running = new AbortController(), script = this.uri.fsPath, follows = this.follows!;
		try {
			const result	= await makeSolids(this.uri, running.signal);
			this.solids		= result.parts.map((shape, i) => ({shape, data: result.solids[i], at: float3x4.identity()}));
			this.warnings	= result.warnings;
			follows.camera	= result.camera;
			if (this.solids.length)
				this.field	= undefined;
			this.settle();
			this.error		= this.solids.length ? undefined
				: `${path.basename(script)} draws nothing that is made a solid${this.warnings.length ? `: ${this.warnings.join('; ')}` : ''}`;
			this.watch(result.files.filter(f => f !== script));
		} catch (error: any) {
			if (running !== this.running)
				return;
			if (!(error instanceof vscode.CancellationError))
				this.error = String(error?.stack ?? error);
		}
	}

	// The file's field made afresh from its text, giving up any made from an earlier text. What it makes replaces what was drawn; if it
	// fails, what was drawn stays, with the error. A text that draws nothing of itself offers its modules to run. Every other file it read,
	// or looked for and did not find, is watched, and a change runs it again.
	async renderField() {
		this.running?.abort();
		const running = this.running = new AbortController(), follows = this.follows!;
		const {files: reading, read, missing} = tracking(files);
		this.solids = [];
		try {
			await localFonts();
			const text	= (await vscode.workspace.openTextDocument(this.uri)).getText();
			const made	= await renderScad(text, this.uri.fsPath, reading, follows.run, running.signal);
			if (running !== this.running)
				return;
			this.watch([...read, ...missing].filter(f => f !== this.uri.fsPath));
			follows.run		= made.run;
			follows.modules	= {names: !made.drawn || made.run ? made.names : [], running: made.run};
			follows.camera	= made.camera;
			this.warnings	= made.warnings;
			this.field		= made.model && made.field && {shape: made.field, data: made.model, at: float3x4.identity()};
			this.settle();
			this.error		= made.model || made.names.length ? undefined
				: `${path.basename(this.uri.fsPath)} draws nothing${made.warnings.length ? `: ${made.warnings.join('; ')}` : ''}`;
		} catch (error: any) {
			if (running === this.running) {
				this.error = String(error?.message ?? error);
				this.watch([...read, ...missing].filter(f => f !== this.uri.fsPath));
			}
		}
	}

	// VS Code's watchers rather than fs.watch, which follows the file it opened and so misses a file replaced by a rename (as many tools
	// save), and cannot watch for a file not there yet; those kept are kept, rather than made afresh after each edit
	private watch(files: string[]) {
		const wanted = new Set(files);
		for (const [file, w] of this.watchers) {
			if (!wanted.has(file)) {
				w.dispose();
				this.watchers.delete(file);
			}
		}
		for (const file of wanted) {
			if (!this.watchers.has(file)) {
				const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(path.dirname(file)), path.basename(file)));
				const again = () => this.again();
				w.onDidChange(again);
				w.onDidCreate(again);
				w.onDidDelete(again);
				this.watchers.set(file, w);
			}
		}
	}

	async encode(destination: vscode.Uri) {
		if (this.gcode)
			return path.extname(destination.fsPath).toLowerCase() === '.gcode' ? {main: this.gcode instanceof GCode ? GCode.write(this.gcode) : this.gcode} : Promise.reject(new Error('G-code is saved only as .gcode'));
		if (this.follows)
			throw new Error('a .scad file is saved as its text: export its mesh (Open Mesh), or move its solids (which disconnects them) and save those');
		return this.saving().encode(path.basename(destination.fsPath), this.scad);
	}

	async write(destination: vscode.Uri) {
		this.writing = true;
		try {
			// an STL on disk goes out as its facets are made, rather than as one buffer
			if (!this.gcode && destination.scheme === 'file' && path.extname(destination.fsPath).toLowerCase() === '.stl')
				return await this.writeStl(destination.fsPath);
			const {main, mtl} = await this.encode(destination);
			await vscode.workspace.fs.writeFile(destination, main);
			if (mtl)
				await vscode.workspace.fs.writeFile(vscode.Uri.file(destination.fsPath.replace(/\.obj$/i, '.mtl')), mtl);
		} finally {
			// the watcher's event can come after the write returns
			setTimeout(() => this.writing = false, 500);
		}
	}

	async writeStl(file: string) {
		const mesh = await this.saving().mesh();
		const handle = await fs.promises.open(file, 'w');
		try {
			const out = new bin.async.stream(
				async () => 0,
				async (offset, data) => { await handle.write(data, 0, data.length, offset); },
			);
			await STL.saveAsync(out, mesh, path.basename(file, path.extname(file)));
		} finally {
			await handle.close();
		}
	}

	// a G-code document made by slicing rather than read from a file
	useGcode(program: GCode) {
		this.gcode = program;
		this.meshes.use(program.model());
	}

	dispose() {
		this.edits?.dispose();
		this.fileWatcher?.dispose();
		this.watch([]);
		clearTimeout(this.rerun);
		this.running?.abort();
	}
}

// the page's markup, in VS Code and in the headset's page (see headset.ts)
const pageBody = () => [
	<div id="main">
		<canvas id="viewport" />
		<div id="scad-tooltip" class="hidden" />
		<div id="scad-info" />
		<pre id="scad-error" class="hidden" />
	</div>,
];

class MeshViewer extends webview.Panel<MessageOut, MessageIn> {
	constructor(webviewPanel: vscode.WebviewPanel, assets: webview.Assets, public document: MeshDocument, private changed: (label: string, undo: () => void, redo: () => void) => void) {
		super(webviewPanel, assets);

		webviewPanel.webview.options = {enableScripts: true, localResourceRoots: assets.localRoots()};
		webviewPanel.webview.html = webviewPage(webviewPanel, assets, name => this.webviewUri(name), 'out/webview/meshEditor.js', `Mesh · ${path.basename(document.uri.fsPath)}`, pageBody(), 'tensors', ['assets/scad.css']);

	}

	// (what the page is sent, the headset's page is too while it shows this)
	postMessage(message: MessageIn) {
		super.postMessage(message);
		MeshViewerProvider.provider.headset?.post(this, message);
	}

	get file() { return this.document.uri.toString(); }

	// What the headset's page asks (see headset.ts): only what draws the document, never what changes it
	async headset(message: MessageOut, post: (message: MessageIn) => void, progress?: Progress) {
		switch (message.command) {
			case 'ready': {
				await this.upload(post);
				const maxError = this.document.meshes.tolerance;
				if (maxError)
					post({command: 'tolerance', maxError});
				return;
			}
			case 'getShaders':
			case 'getGlyphs':
				return this.command(message);
			case 'simplify':
				return this.document.meshes.simplify(message.maxError, progress);
			case 'getSlice':
				return null;
		}
	}

	edited(label: string, undo = ()=>{}, redo = ()=>{}) {
		this.changed(label, undo, redo);
	}

	// Placements given new transforms, an undoable edit; sent to the page unless it shows them already. What was sliced from it is sliced
	// again. The first move of a .scad file's solids disconnects them from its text (sent to the page again, which then shows no
	// following), and its undo step connects them again, made afresh from the text.
	private async place(label: string, after: Map<number, float3x4>, send: boolean) {
		const doc = this.document, before = doc.placements(), provider = MeshViewerProvider.provider;
		if (doc.disconnect()) {
			const disconnect = async () => {
				doc.disconnect();
				doc.place(after);
				await this.upload();
				provider.resliceSoon(doc.uri);
			};
			doc.place(after);
			await this.upload();
			provider.resliceSoon(doc.uri);
			vscode.window.setStatusBarMessage(`${path.basename(doc.uri.fsPath)}'s solids no longer follow its text: undo the move to follow it again`, 6000);
			this.changed(label, async () => {
				await doc.reconnect();
				await this.upload();
				provider.resliceSoon(doc.uri);
			}, disconnect);
			return;
		}
		const set = (transforms: Map<number, float3x4>, send: boolean) => {
			doc.place(transforms);
			// (the page that made them shows them already; the headset's does not)
			const message = {command: 'placements' as const, transforms: doc.placements().map(m => m.flat())};
			if (send)
				this.postMessage(message);
			else
				provider.headset?.post(this, message);
			provider.resliceSoon(doc.uri);
		};
		set(after, send);
		this.changed(label, () => set(new Map(before.entries()), true), () => set(after, true));
	}

	// what the page draws, sent to it (or to `post`: the headset's page): the meshes, the solids and the field, each where it is placed,
	// and the .scad file it follows
	async upload(post = (message: MessageIn) => this.postMessage(message)) {
		const doc = this.document, follows = doc.follows;
		const data = doc.meshes.model ? await renderData(doc.meshes.model, doc.ext) : {meshes: [], instances: [], textures: [], info: '', warnings: [], unit: follows || doc.solids.length ? 'mm' : '', up: 'z' as const};
		post({command: 'model', ...data, warnings: [...data.warnings, ...doc.warnings],
			solids:		doc.solids.map(s => ({...s.data, transform: s.at.flat()})),
			field:		doc.field && {...doc.field.data, transform: doc.field.at.flat()},
			follows:	follows && {file: path.basename(doc.uri.fsPath), draws: follows.draws, modules: follows.modules, camera: follows.camera, placed: doc.onBed},
		});
		if (doc.error)
			post({command: 'error', message: doc.error});
	}

	// A drag makes a result after result, which are one change: it is made an undo step once the results stop coming, from the
	// tolerance it began at to the one it reached.
	private simplifying?: {from: number, to: number, timer: ReturnType<typeof setTimeout>};
	private simplified(from: number, to: number) {
		const s = this.simplifying;
		if (s)
			clearTimeout(s.timer);
		const begin = s?.from ?? from;
		const timer = setTimeout(() => {
			this.simplifying = undefined;
			if (begin !== to)
				this.changed('Simplify', () => this.setTolerance(begin), () => this.setTolerance(to));
		}, 1000);
		this.simplifying = {from: begin, to, timer};
	}

	// the tolerance set from outside the page (undo, redo, revert)
	setTolerance(maxError: number) {
		this.document.meshes.tolerance = maxError;
		this.postMessage({command: 'tolerance', maxError});
	}

	sliceable() {
		return !this.document.gcode || MeshViewerProvider.provider.slicedFrom.has(this.document.uri.toString());
	}

	async command(message: MessageOut, progress?: Progress) {
		switch (message.command) {
			case 'getShaders': {
				if (message.type === 'glass')
					return {vert: await readShader(this.localUri('assets/glass.vert')), frag: await readShader(this.localUri('assets/glass.frag'))};
				if (message.type === 'xrdepth')
					return {frag: await readShader(this.localUri('assets/xrdepth.frag'))};
				if (message.type === 'weave')
					return {frag: await readShader(this.localUri('assets/weave.frag'))};
				return {
					vert:		await readShader(this.localUri('assets/mesh.vert')),
					frag:		await readShader(this.localUri('assets/mesh.frag')),
					beadVert:	await readShader(this.localUri('assets/bead.vert')),
					beadFrag:	await readShader(this.localUri('assets/bead.frag')),
					solidVert:	await readShader(this.localUri('assets/solid.vert')),
					solidFrag:	await readShader(this.localUri('assets/solid.frag')),
					floorVert:	await readShader(this.localUri('assets/sdf.vert')),
					floorFrag:	await readShader(this.localUri('assets/meshfloor.frag')),
					fieldFrag:	await readShader(this.localUri('assets/sdf.frag')),
				};
			}
			
			case 'getGlyphs':
				return digitAtlas();

			// (a G-code file that was not sliced here has nothing to slice again)
			case 'getSlice':
				return this.sliceable() ? menuValues() : null;

			case 'setSlice':
				await setSliceSetting(message.key, message.value);
				return this.sliceable() ? menuValues() : null;

			case 'sliceNow':
				await vscode.commands.executeCommand('mesh.slice', this.document.uri);
				return;

			// Moved onto the middle of the printer's bed, an undoable edit; what was sliced from it is sliced again. A .scad file following its
			// text is kept there instead, which is no edit of the file (see keepOnBed)
			case 'toBed': {
				const doc = this.document;
				if (doc.follows) {
					await MeshViewerProvider.provider.keepOnBed(this, true);
					return;
				}
				const by = doc.toBed();
				if (!by || by.len() < 1e-9)
					return;
				const move = async (v: float3) => {
					doc.moveBy(v);
					await this.upload();
					MeshViewerProvider.provider.resliceSoon(doc.uri);
				};
				await move(by);
				this.changed('Move onto the bed', () => move(by.neg()), () => move(by));
				return;
			}

			// instances given new transforms by the page (which shows them already), an undoable edit; what was sliced from it is sliced again
			case 'place':
				await this.place(message.label, new Map(message.placements.map(({instance, transform}) => [instance, matrix(transform)])), false);
				return;

			// a .scad file following its text where the file has it again
			case 'toOrigin':
				if (this.document.follows)
					await MeshViewerProvider.provider.keepOnBed(this, false);
				return;

			// a .scad file drawn as its field or its solids
			case 'draw':
				await MeshViewerProvider.provider.setDraws(this, message.as);
				return;

			// a .scad file's module run after its text (or none: the file as it is)
			case 'run':
				if (this.document.follows) {
					this.document.follows.run = message.name;
					await this.document.renderField();
					await this.upload();
				}
				return;

			// (a point in the field's own frame)
			case 'partsAt':
				return this.document.field ? partsAt(this.document.field.shape, message.p) : [];

			case 'reveal':
				await revealCall(message.loc);
				return;

			// the objects placed apart for the head, as the slice settings have it (then sent to the page), an undoable edit
			case 'arrange': {
				const {settings, printer} = sliceSetup(), arranged = arrange(this.document.placings(), settings, float2(printer.bed.x, printer.bed.y));
				if (!arranged) {
					vscode.window.showInformationMessage(this.document.placements().length < 2 ? 'Arrange: there is only one object'
						: 'Arrange: set the head clearance (bitmaps.slice.headClearance), or use a Cura printer with a head polygon, so there is a distance to keep');
					return;
				}
				await this.place('Arrange for the head', arranged.transforms, true);
				const {objects, apart, overrun} = arranged;
				if (overrun)
					vscode.window.showWarningMessage(`Arrange: the ${objects} objects do not fit on the bed even close together; they are put in rows over its edges`);
				else if (!apart)
					vscode.window.showInformationMessage(`Arrange: the ${objects} objects do not all fit apart for the head, so they are spread over the bed; they print in turn only where they are narrow enough`);
				else if (!settings.clearance)
					vscode.window.showInformationMessage('Arrange: the objects are apart, but are printed in turn only with a head clearance set (bitmaps.slice.headClearance)');
				return;
			}

			case 'simplify': {
				const meshes0 = this.document.meshes;
				const model = meshes0.model;
				// given up if the file is read again meanwhile (or the page stops waiting)
				const meshes = await meshes0.simplify(message.maxError, progress);
				const before = meshes0.tolerance, after = message.maxError;
				if (model && meshes0.model === model && before !== after) {
					meshes0.tolerance = after;
					this.simplified(before, after);
					MeshViewerProvider.provider.headset?.post(this, {command: 'tolerance', maxError: after});
				}
				return meshes;
			}
			case 'ready':
				this.upload();
				break;
			case 'error':
				vscode.window.showErrorMessage(`Mesh viewer: ${message.message}`);
				break;
		}
	}
}

// Where a call is written, selected in the editor that shows its file, or in one opened beside the viewer
async function revealCall(loc: CallLoc) {
	const document	= await vscode.workspace.openTextDocument(vscode.Uri.file(loc.filename));
	const shown		= vscode.window.visibleTextEditors.find(e => e.document === document);
	const at		= new vscode.Position(Math.max(0, loc.line - 1), Math.max(0, loc.col - 1));
	await vscode.window.showTextDocument(document, {viewColumn: shown?.viewColumn ?? vscode.ViewColumn.Beside, selection: new vscode.Range(at, at), preserveFocus: false});
}

// A link opened in the system's browser as it is written (env.openExternal takes a Uri, which may encode its query again)
function openLink(link: string) {
	const [command, args] = process.platform === 'darwin' ? ['open', [link]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', link]] : ['xdg-open', [link]];
	execFile(command, args as string[], error => error && vscode.window.showErrorMessage(`Could not open ${link}: ${error.message}`));
}

// the solids of a .scad file's text as its editor has it (saved or not)
async function makeSolids(script: vscode.Uri, signal?: AbortSignal) {
	const text = (await vscode.workspace.openTextDocument(script)).getText();
	return withProgress(`Making ${path.basename(script.fsPath)}'s solids`, progress => scadFileSolids(text, script.fsPath, files, progress), undefined, signal);
}

// What a .scad file's text draws, to slice: its solids, exact and quick (seven lettered dice in under a minute), unless they leave
// something out (displace, a minkowski or hull they cannot make, a failed boolean), when the field the preview draws, which has it all
async function scadPart(script: vscode.Uri, signal?: AbortSignal) {
	const made	= await makeSolids(script, signal);
	const parts	= made.parts.flat(), short = made.warnings.find(w => /left out|not taken away|drawn overlapping/.test(w));
	if (parts.length && !short)
		return parts;
	vscode.window.setStatusBarMessage(`Slicing ${path.basename(script.fsPath)} through its field: ${short ?? 'it makes no solids'}`, 8000);
	return makeField(script);
}

// how far to move things in these boxes for them to stand together in the middle of the printer's bed
function bedMove(boxes: float3.extent[]) {
	const {printer} = sliceSetup();
	return onBed(boxes, printer.bed.x / 2, printer.bed.y / 2);
}

// a part (solids, or a field) stood in the middle of the printer's bed, by its own box
function standOnBed<T extends solid.Solid | mesher.SDF | undefined>(part: T): T {
	const box	= !part ? undefined : Array.isArray(part) ? solidBox(part) : (part as unknown as SDF.SDF).bounds();
	const by	= box && bedMove([box]);
	if (!part || !by)
		return part;
	return (Array.isArray(part) ? solid.transform(part, translation(by))
		: new SDF.SDF({k: 'domain', m: translation(by), scale: 1, body: (part as unknown as SDF.SDF).root})) as T;
}

// whether a .scad file is kept on the bed, kept for the file in the workspace's state
const onBedKey = (uri: vscode.Uri) => `scadOnBed:${uri.toString()}`;
// and what it is drawn as, when that is its solids
const drawsKey = (uri: vscode.Uri) => `scadDraws:${uri.toString()}`;

// the field a .scad file's text draws (as its editor has it, saved or not), as the preview and Export Mesh have it: text, displace and all
async function makeField(script: vscode.Uri) {
	await localFonts();
	const text		= (await vscode.workspace.openTextDocument(script)).getText();
	const file		= await files.with(() => parse(text, script.fsPath, files));
	const result	= await files.with(() => evaluate(file, script.fsPath, files, {$preview: false}));
	return result.sdf.bounds() ? result.sdf : undefined;
}

// a bitmaps.slice setting only where it has been set: one with no default reads as its type's (0, false, ''), which would override Cura's
function sliceSetting<T>(key: string) {
	const set = vscode.workspace.getConfiguration('bitmaps.slice').inspect<T>(key);
	return set?.workspaceFolderValue ?? set?.workspaceValue ?? set?.globalValue;
}

// The active Cura machine's settings, in the quality bitmaps.slice.quality names if Cura offers it, read once (a tenth of a second or
// so) and again when the folders set (bitmaps.cura) or the quality change, or anything in Cura's folder of the user's settings does, as
// when Cura saves; with no Cura to read, the slicer's own
let cura: {key: string, settings: ReturnType<typeof defaultSliceSettings>, printer: ReturnType<typeof defaultPrinterSettings>, quality?: SliceQuality, watcher?: fs.FSWatcher} | undefined;
function curaSetup() {
	const config = vscode.workspace.getConfiguration('bitmaps.cura'), quality = sliceSetting<string>('quality');
	const key = JSON.stringify([config.get<string>('userDir'), config.get<string>('resourcesDir'), quality]);
	if (cura?.key !== key) {
		cura?.watcher?.close();
		try {
			const found		= locateCura(config.get<string>('userDir'), config.get<string>('resourcesDir'));
			const profile	= resolveActiveCuraSettings(found.userDir, found.resourcesDir, quality);
			const watcher	= fs.watch(found.userDir, {recursive: true}, () => { watcher.close(); cura = undefined; });
			cura = {key, settings: extractSliceSettings(profile), printer: extractPrinterSettings(profile), watcher,
				quality: {quality: profile.quality, cura: profile.curaQuality, qualities: profile.qualities}};
		} catch (e) {
			// no Cura to read: the settings (bitmaps.slice, bitmaps.printer) over the slicer's own defaults
			vscode.window.setStatusBarMessage(`Slicing without Cura's settings: ${e instanceof Error ? e.message : e}`, 8000);
			cura = {key, settings: defaultSliceSettings(), printer: defaultPrinterSettings()};
		}
	}
	return {settings: {...cura.settings}, printer: structuredClone(cura.printer), quality: cura.quality};
}

// The slicer's settings and the printer's: the active Cura machine's (or the slicer's own with no Cura), and over them those of VS Code's
// settings (bitmaps.slice) and the printer file (bitmaps.printer.file)
function sliceSetup() {
	let {settings, printer, quality} = curaSetup();
	settings	= overrideSliceSettings(settings, sliceSetting);

	// the printer file: a path that may start with ~, or be relative to the workspace
	let file = vscode.workspace.getConfiguration('bitmaps.printer').get<string>('file')?.trim();
	if (file) {
		file = file.replace(/^~(?=$|[/\\])/, os.homedir());
		if (!path.isAbsolute(file))
			file = path.join(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir(), file);
		try {
			printer = overridePrinterSettings(printer, JSON.parse(fs.readFileSync(file, 'utf8')));
		} catch (e) {
			throw new Error(`Printer file ${file}: ${e instanceof Error ? e.message : e}`);
		}
	}
	return {settings, printer, quality};
}

// the slicer settings the page's menu shows, with Cura's qualities, which are set, and Cura's own (what those would be if not)
const menuValues = (): SliceMenuValues => {
	const {settings, quality} = sliceSetup();
	const values = sliceMenuValues(settings, quality);
	// (as set, not as the whole loops it comes to)
	values.brimWidth = sliceSetting<number>('brimWidth') ?? values.brimWidth;
	return {...values, own: (Object.keys(values) as (keyof SliceMenuValues)[]).filter(key => sliceSetting(key) != null), cura: sliceMenuValues(curaSetup().settings)};
};

// where a setting can be set, most particular first
const scopes = [
	['workspaceFolderValue', vscode.ConfigurationTarget.WorkspaceFolder],
	['workspaceValue', vscode.ConfigurationTarget.Workspace],
	['globalValue', vscode.ConfigurationTarget.Global],
] as const;

// A setting of the menu changed where it is set most particularly, else for the user; taken away, from everywhere it is set. A quality
// is a layer height (and the first layer's) as well, so choosing one takes away those; and choosing Cura's own takes the quality away,
// to follow Cura's again
async function setSliceSetting(key: keyof SliceMenuValues, value: SliceMenuValues[keyof SliceMenuValues] | undefined) {
	const config = vscode.workspace.getConfiguration('bitmaps.slice');
	const setIn	= (key: string) => scopes.filter(([field]) => config.inspect(key)?.[field] !== undefined).map(([, target]) => target);
	const unset	= async (key: string) => { for (const target of setIn(key)) await config.update(key, undefined, target); };
	if (key === 'quality') {
		await unset('layerHeight');
		await unset('firstLayerHeight');
		if (value === curaSetup().quality?.cura)
			value = undefined;
	}
	if (value === undefined)
		await unset(key);
	else
		await config.update(key, value, setIn(key)[0] ?? vscode.ConfigurationTarget.Global);
}

// a part sliced to G-code, until `signal` (or the notification's Cancel) stops it
function toGcode(name: string, part: Mesh | solid.Solid | mesher.SDF, cache?: SliceCache, signal?: AbortSignal) {
	const {settings, printer} = sliceSetup();
	return withProgress(`Slicing ${name}`, progress => sliceToGcode(name, part, settings, printer, cache, progress), undefined, signal);
}

type HeadsetChoice = vscode.QuickPickItem & {run: () => unknown};
interface HeadsetAsking { name: string; address: string; answer: (allow: boolean) => void }

export class MeshViewerProvider implements vscode.CustomEditorProvider<MeshDocument> {
	static provider: MeshViewerProvider;
	pending			= new Map<string, Model>();
	pendingDraws	= new Map<string, 'field' | 'solids'>();	// what a .scad file about to be opened is drawn as
	pendingGcode	= new Map<string, GCode>();
	slicedFrom		= new Map<string, vscode.Uri>();		// the G-code documents made by slicing, and what they were sliced from
	// by what they were sliced from: the part last sliced, what it was made from (when that changes it is made again), and the slicer's work on it
	private sliceParts	= new Map<string, {from: unknown[], part: Mesh | solid.Solid | mesher.SDF, cache: SliceCache}>();
	editors			= new Map<string, MeshViewer>();
	headset?:		Headset;				// the page served to a headset, once asked for (mesh.headset)
	private headsetPick?:	vscode.QuickPick<HeadsetChoice>;	// its pop-down, while it shows
	private headsetAsking:	HeadsetAsking[] = [];				// the native viewers asking to be let in, over the network
	private headsetState:	{mode?: SessionMode, drawing?: boolean, room?: string} = {};	// its page's session
	private active?:	MeshViewer;			// the editor last active, which the headset shows
	private headsetStatus?: vscode.StatusBarItem;
	private job?:		PrintJob;				// the print under way over a serial port (mesh.print)
	private printStatus?: vscode.StatusBarItem;
	private printLog?:	vscode.OutputChannel;	// what the printer says that is not an ok or temperatures, and how a print ended
	private readonly assets: webview.Assets;
	private readonly memento: vscode.Memento;			// the workspace's, which keeps where each .scad file is put
	private readonly changeEmitter = new vscode.EventEmitter<vscode.CustomDocumentEditEvent<MeshDocument>>();
	readonly onDidChangeCustomDocument = this.changeEmitter.event;

	constructor(context: vscode.ExtensionContext) {
		MeshViewerProvider.provider = this;
		this.assets = new webview.Assets(context.extensionUri);
		this.memento = context.workspaceState;
		context.subscriptions.push(
			vscode.window.registerCustomEditorProvider('mesh.viewer', this, {webviewOptions: {retainContextWhenHidden: true}}),
			// a .scad file in the same viewer, which is not what it is opened in unless asked (it is text, edited as text)
			vscode.window.registerCustomEditorProvider('scad.viewer', this, {webviewOptions: {retainContextWhenHidden: true}}),
			vscode.workspace.onDidChangeConfiguration(e => {
				if (e.affectsConfiguration('bitmaps.slice') || e.affectsConfiguration('bitmaps.cura') || e.affectsConfiguration('bitmaps.printer')) {
					try {
						const values = menuValues();
						this.editors.forEach(editor => editor.sliceable() && editor.postMessage({command: 'slice', values}));
					} catch {}
					this.resliceSoon();
				}
			}),
			// an edit to a .scad file that was sliced
			vscode.workspace.onDidChangeTextDocument(e => {
				if (e.contentChanges.length)
					this.resliceSoon(e.document.uri);
			}),
			// The solids a .scad file draws (see scad/solids.ts), drawn from their surfaces and drawn again a moment after each edit to it, or
			// a change to a file they read: the file in this viewer, beside its text, drawn as its solids
			vscode.commands.registerCommand('mesh.viewSolids', async (uri?: vscode.Uri) => {
				const script = uri ?? vscode.window.activeTextEditor?.document.uri;
				if (script) {
					const open = this.editors.get(script.toString());
					if (open) {
						await this.setDraws(open, 'solids');
						open.reveal();
						return;
					}
					this.pendingDraws.set(script.toString(), 'solids');
					await vscode.commands.executeCommand('vscode.openWith', script, 'scad.viewer', {viewColumn: vscode.ViewColumn.Beside, preview: false});
				}
			}),
			// An open model, a .scad file, or a View Solids' solids, sliced, as an untitled G-code document beside it: a new one, or the one
			// sliced before, again. A .scad file is sliced through its solids, or the field its preview draws where they leave
			// something out (see scadPart); slicing from the View Solids slices its solids
			vscode.commands.registerCommand('mesh.slice', async (uri?: vscode.Uri) => {
				uri ??= vscode.window.activeTextEditor?.document.uri ?? activeEditor<{document?: {uri?: vscode.Uri}}>()?.document?.uri;
				if (uri)
					await this.slice(uri);
			}),
			vscode.commands.registerCommand('mesh.print', () => this.print()),
			vscode.commands.registerCommand('mesh.printToSD', () => this.print(true)),
			vscode.commands.registerCommand('mesh.printControl', () => this.printControl()),
			vscode.commands.registerCommand('mesh.headset', (uri?: vscode.Uri) => this.showInHeadset(context, uri)),
			vscode.commands.registerCommand('mesh.headsetStop', () => this.stopHeadset()),
			{dispose: () => { this.stopHeadset(); this.job?.cancel(); this.printStatus?.dispose(); }},
		);
	}

	// The mesh viewer the command came from (the title bar's button gives its file; else the tab in front, else the one last active),
	// in a headset: the page served to the local network (see headset.ts), and where to open it
	private async showInHeadset(context: vscode.ExtensionContext, uri?: vscode.Uri) {
		const tab = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
		const from = uri instanceof vscode.Uri ? uri : tab instanceof vscode.TabInputCustom ? tab.uri : undefined;
		const editor = (from && this.editors.get(from.toString())) || this.active;
		const headset = this.headset ??= new Headset(context, {title: 'Mesh viewer', body: pageBody().map(element => JSX.render(element)).join(''), bodyClass: 'tensors', stylesheets: ['assets/scad.css']}, {
			error:		message => vscode.window.showErrorMessage(`Headset: ${message}`),
			session:	(mode, drawing, room) => this.headsetSession(mode, drawing, room),
			allow:		(name, address) => new Promise<boolean>(answer => {
				this.headsetAsking.push({name, address, answer});
				this.headsetAsked();
			}),
		});
		try {
			await headset.start();
		} catch (error: any) {
			vscode.window.showErrorMessage(`Headset: ${error?.message ?? error}`);
			return;
		}
		if (editor)
			headset.show(editor);
		const addresses = headset.addresses(), [address] = addresses;
		// the address stays in the status bar while it is served (a notification can be missed, or hidden by Do Not Disturb)
		if (!this.headsetStatus) {
			this.headsetStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
			this.headsetStatus.command = 'mesh.headset';
		}
		this.headsetShown();
		this.headsetStatus.show();

		const pick = this.headsetPick = vscode.window.createQuickPick<HeadsetChoice>();
		pick.title			= 'Open the address in the headset\'s browser, accept its certificate warning once, then Enter VR';
		pick.placeholder	= `${address} (choose one to copy it)`;
		pick.items			= this.headsetChoices();
		pick.onDidAccept(() => {
			const [choice] = pick.selectedItems;
			pick.hide();
			choice?.run();
		});
		pick.onDidHide(() => {
			pick.dispose();
			if (this.headsetPick === pick)
				this.headsetPick = undefined;
		});
		pick.show();
	}

	// what the headset's pop-down offers: letting in the native viewers asking to (over the network), the page's addresses, stopping
	private headsetChoices(): HeadsetChoice[] {
		const headset = this.headset!, addresses = headset.addresses(), [address] = addresses;
		const usb = addresses.at(-1)!, adb = `adb reverse tcp:${headset.port} tcp:${headset.port}`;
		const answer = (asking: HeadsetAsking, allow: boolean) => {
			this.headsetAsking = this.headsetAsking.filter(a => a !== asking);
			asking.answer(allow);
			this.headsetAsked();
		};
		return [
			...this.headsetAsking.flatMap(asking => [
				{label: `$(check) Let in ${asking.name} (${asking.address})`, description: 'the native viewer, over the network: remembered', run: () => answer(asking, true)},
				{label: `$(close) Refuse ${asking.name} (${asking.address})`, description: 'until VS Code restarts', run: () => answer(asking, false)},
			]),
			...this.headsetAsking.length ? [{label: '', kind: vscode.QuickPickItemKind.Separator, run: () => {}}] : [],
			...addresses.slice(0, -1).map((a, i) => ({label: `$(copy) ${a}`, description: i ? '' : 'this computer on the network', run: () => vscode.env.clipboard.writeText(a)})),
			// adb's reverse forwarding makes the headset's localhost this computer's, which needs no network (and no firewall's leave)
			{label: `$(plug) ${usb}`, description: `over USB: copies "${adb}" to run first`, run: async () => {
				await vscode.env.clipboard.writeText(adb);
				vscode.window.showInformationMessage(`With the headset plugged in (developer mode on), run the command copied (${adb}), then open ${usb} in its browser.`);
			}},
			// Meta's Web Launch: the page it opens offers to open the address in the headset's browser (signed in to the same account, the headset on)
			{label: '$(link-external) Send to Quest', description: 'opens Meta\'s Web Launch page in your browser, which sends the address to the headset', run: () => openLink(`https://www.oculus.com/open_url/?url=${encodeURIComponent(address)}`)},
			{label: '$(device-mobile) Open on a Lume Pad', description: 'over USB (USB debugging on): opens it in the tablet\'s Chrome, which has a 3D button', run: () =>
				openOnLumePad(usb, headset.port).catch(error => vscode.window.showErrorMessage(`Lume Pad: ${error.message}`))
			},
			{label: '$(debug-stop) Stop showing in the headset', run: () => this.stopHeadset()},
		];
	}

	// a native viewer asking to be let in, or answered: in the status bar while any asks (clicking it gives the pop-down, which asks)
	private headsetAsked() {
		if (this.headsetPick)
			this.headsetPick.items = this.headsetChoices();
		this.headsetShown();
	}

	// the headset's page in a session or not: in VR or AR (and whether its first frame has been drawn), and in AR how the headset gives
	// the room's depth. On a Lume Pad, in 3D or not, which its backlight is switched for
	headsetSession(mode?: SessionMode, drawing?: boolean, room?: string) {
		const lume = mode === 'lume-pad';
		if (lume || this.headsetState.mode === 'lume-pad')
			lumeBacklight(lume).catch(error => vscode.window.showErrorMessage(`Lume Pad: its 3D backlight could not be switched ${lume ? 'on' : 'off'}: ${error.message}`));
		this.headsetState = {mode, drawing, room};
		this.headsetShown();
	}

	// what the headset is doing, in the status bar: a native viewer asking to be let in; else its page's session (in AR, whether the room
	// hides the model, and how the headset gives its depth, in the tooltip), or the address it is served at
	private headsetShown() {
		const {mode, drawing, room} = this.headsetState;
		const status = this.headsetStatus, address = this.headset?.addresses()[0];
		if (!status || !address)
			return;
		const [asking] = this.headsetAsking;
		status.backgroundColor = asking && new vscode.ThemeColor('statusBarItem.warningBackground');
		if (asking) {
			status.text		= `$(bell-dot) ${asking.name} asks to connect`;
			status.tooltip	= `${asking.name} at ${asking.address} asks to show the mesh viewer (the native viewer, over the network): click to let it in or refuse`;
			return;
		}
		const kind = mode === 'immersive-ar' ? 'AR' : mode === 'lume-pad' ? '3D' : 'VR';
		status.text = mode ? `$(broadcast) in ${kind}${!drawing ? ' (starting…)' : room === undefined ? '' : room ? ', room depth' : ', no room depth'}` : `$(broadcast) ${address}`;
		status.tooltip = !mode ? `The mesh viewer is served to a headset at ${address} (click for its addresses, or to stop)`
			: room === undefined ? `The mesh viewer is in ${kind} in the headset (click for its addresses, or to stop)`
			: room ? `The room's depth: ${room} (B or Y: the room hides the model, or not)` : 'The headset gives no depth of the room';
	}

	// The G-code of the editor last active sent to the printer over a serial port (bitmaps.printer.port and baud): in the status bar while
	// it goes, where clicking offers pause and cancel
	// With `toSD`, the file is written to the printer's SD card instead and started from there, so that the printer prints on its own
	private async print(toSD = false) {
		const gcode = this.active?.document.gcode;
		if (!gcode)
			return vscode.window.showErrorMessage('Print: open G-code, or slice a model, first (a .bgcode file is not sent)');
		if (this.job)
			return vscode.window.showErrorMessage('Print: a print is already going; cancel it first');
		const config = vscode.workspace.getConfiguration('bitmaps.printer'), name = path.basename(this.active!.document.uri.fsPath);
		let port = config.get<string>('port')?.trim();
		if (!port) {
			const ports = listPorts();
			if (!ports.length)
				return vscode.window.showErrorMessage('Print: no serial port found (is the printer connected by USB?)');
			port = ports.length === 1 ? ports[0] : await vscode.window.showQuickPick(ports, {title: 'Print: serial port'});
			if (!port)
				return;
		}
		const baud = config.get<number>('baud') ?? 115200;
		// (the card's file name is short, 8.3: the printer may not take a long one)
		const card = toSD ? `${path.basename(name, path.extname(name)).replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 8) || 'PRINT'}.GCO` : undefined;
		const verb = toSD ? 'Send' : 'Print';
		if (await vscode.window.showWarningMessage(toSD
			? `Send ${name} to the SD card on ${port} at ${baud} baud as ${card}, and start printing it from there? The bed must be clear, and the card in (some printers restart as the port is opened).`
			: `Print ${name} on ${port} at ${baud} baud? The bed must be clear (some printers restart as the port is opened).`, {modal: true}, verb) !== verb)
			return;
		const status = this.printStatus ??= vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 99);
		status.command = 'mesh.printControl';
		let sent = 0, total = 1, temperatures: Temperatures = {};
		const show = () => {
			const t = (value?: number, target?: number) => value === undefined ? '' : `${Math.round(value)}${target ? `/${Math.round(target)}` : ''}°`;
			status.text = `$(${toSD ? 'save' : 'play'}) ${Math.floor(100 * sent / total)}%  ${t(temperatures.nozzle, temperatures.nozzleTarget)} ${t(temperatures.bed, temperatures.bedTarget)}${this.job?.isPaused ? '  paused' : ''}`;
		};
		const log = this.printLog ??= vscode.window.createOutputChannel('Printer');
		log.appendLine(`--- ${new Date().toLocaleTimeString()} ${name} on ${port}`);
		const text = new TextDecoder().decode(gcode instanceof GCode ? GCode.write(gcode) : gcode);
		const job = this.job = new PrintJob(port, text, {
			progress:		(n, all) => { sent = n; total = all || 1; show(); },
			temperatures:	t => { temperatures = {...temperatures, ...t}; show(); },
			message:		line => log.appendLine(line),
		}, {
			baud,
			faster:	config.get<number>('fasterBaud') || undefined,
			lines:	config.get<number>('lines') || undefined,
			bytes:	config.get<number>('bytes') || undefined,
			sd:		card ? {name: card, start: true} : undefined,
		});
		const began = Date.now();
		status.text = '$(sync~spin) Printer';
		status.show();
		try {
			await vscode.window.withProgress({location: vscode.ProgressLocation.Notification, title: `Connecting to ${port}`}, () => job.start());
			vscode.window.showInformationMessage(toSD ? `Sending ${name} to the SD card (${job.total} lines)` : `Printing ${name} (${job.total} lines)`);
			await job.finished;
			const seconds = (Date.now() - began) / 1000;
			log.appendLine(`sent ${job.total} lines in ${seconds.toFixed(1)} s (${Math.round(job.total / seconds)} lines/s)`);
			vscode.window.showInformationMessage(toSD ? `${name} is on the SD card as ${card} and the printer is starting it: the port is free` : `${name} is sent: the printer has the last of it`);
		} catch (error: any) {
			log.appendLine(`ended: ${error?.message ?? error}`);
			if (error?.message !== 'cancelled')
				vscode.window.showErrorMessage(`Print: ${error?.message ?? error}`);
		} finally {
			this.job = undefined;
			status.hide();
		}
	}

	private async printControl() {
		const job = this.job;
		if (!job)
			return;
		const choice = await vscode.window.showQuickPick([job.isPaused ? 'Resume' : 'Pause', 'Cancel print (heaters off)'], {title: `Printing: ${job.sent} of ${job.total} lines`});
		if (choice === 'Pause')
			job.pause();
		else if (choice === 'Resume')
			job.resume();
		else if (choice)
			job.cancel();
	}

	private stopHeadset() {
		this.headsetSession();
		this.headset?.stop();
		this.headsetStatus?.hide();
	}

	private activate(editor: MeshViewer) {
		setActiveViewer(editor);
		this.active = editor;
		this.headset?.show(editor);
	}

	// What a .scad file following its text is drawn as (its field or its solids), kept for the file in the workspace, so that it is drawn
	// so again when it is opened again (as VS Code does on starting)
	async setDraws(editor: MeshViewer, draws: 'field' | 'solids') {
		const doc = editor.document;
		if (!doc.follows || doc.follows.draws === draws)
			return;
		doc.follows.draws = draws;
		await this.memento.update(drawsKey(doc.uri), draws === 'solids' ? draws : undefined);
		await doc.load();
		await editor.upload();
	}

	// Whether a .scad file following its text is kept on the bed (Move onto the bed): no edit of the file, so not an undo step, but kept
	// for the file in the workspace, for when it is opened again; what was sliced from it is sliced again
	async keepOnBed(editor: MeshViewer, on: boolean) {
		const doc = editor.document;
		doc.onBed = on;
		doc.settle();
		await this.memento.update(onBedKey(doc.uri), on || undefined);
		await editor.upload();
		this.resliceSoon(doc.uri);
	}

	// What a document draws (or, for G-code sliced here, what it was sliced from) sliced, as an untitled G-code document beside it: a new
	// one, or the one sliced before, again (shown, unless `quietly`, as when the settings change)
	async slice(uri: vscode.Uri, quietly = false) {
		// slicing the G-code is slicing what it was made from again (it has no solids of its own)
		uri = this.slicedFrom.get(uri.toString()) ?? uri;
		// a slice of the same thing still under way is of what it was before: stopped
		const source = uri.toString(), running = new AbortController();
		this.slicing.get(source)?.abort();
		this.slicing.set(source, running);
		// (a .scad file following its text, or not open, is sliced from its text, on the bed if it is kept there; anything else as it is drawn)
		const scad = path.extname(uri.fsPath).toLowerCase() === '.scad', shown = this.editors.get(uri.toString())?.document;
		const name = path.basename(uri.fsPath).replace(/(\.[^.]*)?$/, '');
		try {
			// what was sliced last, and what was worked out on the way, while what it was made from is as it was
			const doc	= scad && (!shown || shown.follows) ? undefined : shown;
			const bed	= !doc && shown?.onBed ? sliceSetup().printer.bed : undefined;
			const from	= doc ? doc.sliceKey() : [(await vscode.workspace.openTextDocument(uri)).version, bed?.x, bed?.y];
			let last	= this.sliceParts.get(uri.toString());
			if (!last || last.from.length !== from.length || last.from.some((x, i) => x !== from[i])) {
				const made = scad && !doc ? await scadPart(uri, running.signal) : undefined;
				const part = doc ? await doc.toSlice() : bed ? standOnBed(made) : made;
				if (!part)
					throw new Error(`${name} draws nothing to slice`);
				this.sliceParts.set(uri.toString(), last = {from, part, cache: new SliceCache()});
			}
			const program	= await toGcode(name, last.part, last.cache, running.signal);
			const out	= vscode.Uri.from({scheme: 'untitled', path: `/${name}.gcode`}), key = out.toString();
			const open	= this.editors.get(key);
			this.slicedFrom.set(key, uri);
			if (open) {
				open.document.useGcode(program);
				await open.upload();
				if (!quietly)
					open.reveal();
				return;
			}
			if (quietly)
				return;
			this.pendingGcode.set(key, program);
			await vscode.commands.executeCommand('vscode.openWith', out, 'mesh.viewer', {viewColumn: vscode.ViewColumn.Beside, preview: false});
		} catch (error: any) {
			if (!(error instanceof vscode.CancellationError))
				vscode.window.showErrorMessage(`Slice: ${error?.message ?? error}`);
		} finally {
			if (this.slicing.get(source) === running)
				this.slicing.delete(source);
		}
	}

	// The G-code documents sliced here and still open sliced again a moment after the settings change (`from` not given) or what one
	// was sliced from changes (a document's uris: what it is and the .scad it follows). A slice under way of what has changed is stopped
	// at once, as what it makes is out of date; the loop then goes on to the new one.
	private slicing = new Map<string, AbortController>();		// by what is being sliced
	private resliceTimer?: ReturnType<typeof setTimeout>;
	private reslicing?: Promise<void>;
	private resliceFrom?: Set<string> | 'all';
	resliceSoon(...from: (vscode.Uri | undefined)[]) {
		const sources = from.filter(uri => uri).map(uri => uri!.toString());
		if (this.resliceFrom !== 'all') {
			if (!from.length)
				this.resliceFrom = 'all';
			else if (sources.some(source => [...this.slicedFrom.values()].some(uri => uri.toString() === source)))
				this.resliceFrom = new Set([...this.resliceFrom ?? [], ...sources]);
		}
		if (!this.resliceFrom)
			return;
		for (const [source, running] of this.slicing)
			if (this.resliceFrom === 'all' || this.resliceFrom.has(source))
				running.abort();
		clearTimeout(this.resliceTimer);
		this.resliceTimer = setTimeout(() => {
			this.reslicing ??= (async () => {
				while (this.resliceFrom) {
					const from = this.resliceFrom;
					this.resliceFrom = undefined;
					for (const [key, uri] of this.slicedFrom) {
						if (this.editors.has(key) && (from === 'all' || from.has(uri.toString())))
							await this.slice(uri, true);
					}
				}
				this.reslicing = undefined;
			})();
		}, 50);
	}

	async openCustomDocument(uri: vscode.Uri, openContext: vscode.CustomDocumentOpenContext) {
		const key = uri.toString();
		const doc = new MeshDocument(uri, async () => {
			try {
				await doc.load();
				await this.editors.get(key)?.upload();
				this.resliceSoon(doc.uri);
			} catch (error) {
				console.error('Failed to reload mesh document', error);
			}
		});

		if (this.pendingGcode.has(key)) {
			doc.useGcode(this.pendingGcode.get(key)!);
			this.pendingGcode.delete(key);
		} else if (doc.follows) {
			doc.onBed = !!this.memento.get<boolean>(onBedKey(uri));
			// as View Solids asks, else as it was last drawn
			const draws = this.pendingDraws.get(key) ?? this.memento.get<'solids'>(drawsKey(uri)) ?? 'field';
			this.pendingDraws.delete(key);
			doc.follows.draws = draws;
			await this.memento.update(drawsKey(uri), draws === 'solids' ? draws : undefined);
			await doc.load();
		} else if (this.pending.has(key)) {
			doc.init(this.pending.get(key)!);
			this.pending.delete(key);
		} else if (openContext.backupId) {
			await doc.read(vscode.Uri.parse(openContext.backupId), '.stl');
		} else {
			await doc.load();
		}

		return doc;
	}

	// (a .scad file's moved solids are saved as a mesh, where the user says: the .scad is its text)
	async saveCustomDocument(document: MeshDocument) {
		if (document.ext !== '.scad')
			return document.write(document.uri);
		const destination = await vscode.window.showSaveDialog({
			defaultUri:	vscode.Uri.file(document.uri.fsPath.replace(/\.scad$/i, '.3mf')),
			filters:	{'Meshes': ['3mf', 'stl', 'obj', 'ply', 'off', 'amf', 'glb', 'gltf']},
			title:		`Save ${path.basename(document.uri.fsPath)}'s moved solids as a mesh`,
		});
		if (!destination)
			throw new vscode.CancellationError();
		await this.saveCustomDocumentAs(document, destination);
	}

	async saveCustomDocumentAs(document: MeshDocument, destination: vscode.Uri) {
		if (path.extname(destination.fsPath).toLowerCase() === '.scad')
			throw new Error('a .scad file is saved as its text, in its text editor: save its solids as a mesh (3MF, STL, ...)');
		await document.write(destination);
	}

	// the file read again (its placements and all), or for a model that has no file, its simplification undone
	async revertCustomDocument(document: MeshDocument) {
		const editor = this.editors.get(document.uri.toString());
		// (a .scad file's moved solids follow its text again)
		if (document.ext === '.scad' && !document.follows) {
			await document.reconnect();
			await editor?.upload();
		} else if (document.untitled) {
			editor?.setTolerance(0);
		} else {
			await document.load();
			await editor?.upload();
		}
	}

	async backupCustomDocument(document: MeshDocument, context: vscode.CustomDocumentBackupContext) {
		await vscode.workspace.fs.writeFile(context.destination, (await document.encode(vscode.Uri.file('backup.stl'))).main);
		return {
			id: context.destination.toString(),
			delete: async () => { try { await vscode.workspace.fs.delete(context.destination); } catch {} },
		};
	}

	async resolveCustomEditor(document: MeshDocument, webviewPanel: vscode.WebviewPanel) {
		// the floor's numbers are drawn in a font found among those installed
		await localFonts();
		const editor = new MeshViewer(webviewPanel, this.assets, document, (label, undo, redo) => this.changeEmitter.fire({
			document, label, undo, redo
		}));
		this.editors.set(document.uri.toString(), editor);

		// (an editor VS Code restores in a tab behind another is made, but not active)
		if (webviewPanel.active)
			this.activate(editor);
		webviewPanel.onDidDispose(() => {
			this.editors.delete(document.uri.toString());
			this.headset?.hidden(editor);
			if (this.active === editor)
				this.active = undefined;
			// the slicer's work on a part is let go once no open G-code document was sliced from it
			const sliced = new Set([...this.slicedFrom].filter(([key]) => this.editors.has(key)).map(([, uri]) => uri.toString()));
			for (const source of this.sliceParts.keys()) {
				if (!sliced.has(source))
					this.sliceParts.delete(source);
			}
		});
		webviewPanel.onDidChangeViewState(event => {
			if (event.webviewPanel.active)
				this.activate(editor);
		});
	}

	static async open(name: string, model: Model) {
		const provider = this.provider;
		const uri = vscode.Uri.from({scheme: 'untitled', path: '/'+ name}), key = uri.toString();
		// already open from an earlier run: it shows the new one
		const open = provider.editors.get(key);
		if (open) {
			open.document.init(model);
			await open.upload();
			provider.resliceSoon(uri);
		} else {
			provider.pending.set(key, model);
		}
		await vscode.commands.executeCommand('vscode.openWith', uri, 'mesh.viewer', {viewColumn: vscode.ViewColumn.Beside, preview: false});
		provider.editors.get(key)?.edited('Generate');
	}

}
