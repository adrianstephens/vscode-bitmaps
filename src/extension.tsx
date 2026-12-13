import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';

import * as webview from '@isopodlabs/vscode_utils/webview';
import { JSX, CSP, CSPdefault, ImportMap, Nonce } from '@isopodlabs/vscode_utils/jsx-runtime';
import { SCHEME, embedded } from './embedded';
import type { GlyphAtlas } from '../webview/sdfViewer';
import { findFont, addFontSource, makeFileFonts, fontFilesIn, fontsChanged, setFontStore } from './fonts';
import { bakeCharacters, DIGITS } from './glyphatlas';
import { FileReader } from './filereader';
import { setModelStorage } from './models';
import { load, Font } from '@isopodlabs/binary_fonts';

// What `use`/`include`/surface()/import() read through, without blocking the extension host (see FileReader)
export const files = new FileReader(() => vscode.workspace.getConfiguration('scad').get<string[]>('libraryPath') ?? []);

const cascadeUsers = new Set<vscode.WebviewPanel>();
export function cascadeOptions(webviewPanel: vscode.WebviewPanel) {
	cascadeUsers.add(webviewPanel);
	webviewPanel.onDidDispose(() => cascadeUsers.delete(webviewPanel));
	const config	= vscode.workspace.getConfiguration('bitmaps');
	return {
		size:		Math.max(16, Math.min(96, config.get<number>('cascadeIconSize') ?? 32)),
		magnify:	Math.max(1, Math.min(3, config.get<number>('cascadeMagnify') ?? 1.6)),
		glass:		config.get<boolean>('cascadeGlass') ?? false,
	};
}

//-----------------------------------------------------------------------------
// the digits for the floor's axis labels
//-----------------------------------------------------------------------------

// A signed-distance atlas of the characters a number is spelled with, baked (in glyphatlas.ts) from the same glyph curves text() draws
// from, for the raymarcher's floor to sample.

// The fonts most machines have, tried by name before the scan of every installed font findFont() would start with --
// a scan that takes a couple of seconds, which is not a price to pay just to draw some digits.
function commonFont(): Font | undefined {
	const windows = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Fonts');
	const candidates = process.platform === 'darwin'
		? ['/System/Library/Fonts/Helvetica.ttc', '/Library/Fonts/Arial.ttf', '/System/Library/Fonts/Supplemental/Arial.ttf']
		: process.platform === 'win32'
		? [path.join(windows, 'arial.ttf'), path.join(windows, 'segoeui.ttf')]
		: ['/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf', '/usr/share/fonts/TTF/DejaVuSans.ttf'];
	for (const file of candidates) {
		try {
			const result = load(fs.readFileSync(file));
			if (result && !(result instanceof Promise)) {
				const font = result instanceof Font ? result : result.fonts[0];
				if (font.getGlyphMapping())
					return font;
			}
		} catch {
			// not there, or not readable as a font: try the next
		}
	}
}

let atlas: GlyphAtlas | null | undefined;
export function digitAtlas(): GlyphAtlas | undefined {
	if (atlas === undefined) {
		try {
			const font		= commonFont() ?? findFont('Arial', undefined, files, () => {});
			atlas = (font ? bakeCharacters(font, DIGITS) : undefined) ?? null;
		} catch {
			atlas = null;
		}
	}
	return atlas ?? undefined;
}


// what the fit command needs of the viewer it applies to: every viewer has it
export interface Zoomable {
	postMessage(message: {command: 'fitToWindow'}): unknown;
}
let activeViewer: Zoomable | undefined;
export function setActiveViewer(viewer: Zoomable) {
	activeViewer = viewer;
}
/** The viewer the editor commands (like the bitmap editor's title menu) apply to: the one last made active */
export const activeEditor = <T,>() => activeViewer as T | undefined;

export function parseSize(text: string): [number, number] | undefined {
	const m = /^\s*(\d+)\s*[x×,]\s*(\d+)\s*$/.exec(text);
	if (m && +m[1] > 0 && +m[2] > 0 && +m[1] <= 16384 && +m[2] <= 16384)
		return [+m[1], +m[2]];
}

//-----------------------------------------------------------------------------
// other editors
//-----------------------------------------------------------------------------

// An editor may be in another extension: this source is packaged as several (packaging/variants.json), any of which may be installed.

/** Whether an installed extension (this one or another) has the custom editor */
export const hasEditor = (viewType: string) => vscode.extensions.all.some(e =>
	(e.packageJSON?.contributes?.customEditors as {viewType: string}[] | undefined)?.some(c => c.viewType === viewType));

/** Opens uri in the custom editor if one is installed, or else in VS Code's own editor for it */
export function openWith(uri: vscode.Uri, viewType: string, options?: vscode.TextDocumentShowOptions) {
	return hasEditor(viewType)
		? vscode.commands.executeCommand('vscode.openWith', uri, viewType, options)
		: vscode.commands.executeCommand('vscode.open', uri, options);
}

//-----------------------------------------------------------------------------
// the page of a webview
//-----------------------------------------------------------------------------

// The shared styles, an import map for the utilities, the body and the script which runs it. (packaging/package.js reads the import
// map from here, to follow the pages' imports.)
export function webviewPage(webviewPanel: vscode.WebviewPanel, assets: webview.Assets, uri: (name: string) => vscode.Uri, script: string, title: string, body: JSX.Element[], bodyClass?: string, stylesheets: string[] = []) {
	const nonce = Nonce();
	const opts	= cascadeOptions(webviewPanel);
	return '<!DOCTYPE html>' + JSX.render(
		<html lang="en">
			<head>
				<meta charset="UTF-8" />
				<meta name="viewport" content="width=device-width, initial-scale=1.0" />
				<CSP
					csp={[CSPdefault(assets.root), CSP.self, CSP.unsafe_inline]}
					style={[CSPdefault(assets.root), CSP.self, CSP.unsafe_inline, vscode.Uri.parse('https://fonts.googleapis.com'), vscode.Uri.parse('https://cdn.jsdelivr.net'), vscode.Uri.parse('https://api.fontshare.com')]}
					font={[CSPdefault(assets.root), CSP.self, vscode.Uri.parse('https://fonts.gstatic.com'), vscode.Uri.parse('https://cdn.jsdelivr.net'), vscode.Uri.parse('https://cdn.fontshare.com')]}
					script={nonce}
					img={[CSPdefault(assets.root), CSP.self, vscode.Uri.parse('data:')]}
				/>
				<ImportMap nonce={nonce} webview={webviewPanel.webview} map={{
					"@isopodlabs/vscode_utils/webview/": assets.uri('node_modules/@isopodlabs/vscode_utils/dist/webview/'),
					"@isopodlabs/maths/vector": assets.uri('node_modules/@isopodlabs/maths/esm/vector.js'),
					"@isopodlabs/maths/quaternion": assets.uri('node_modules/@isopodlabs/maths/esm/quaternion.js'),
					"@isopodlabs/maths/geometry": assets.uri('node_modules/@isopodlabs/maths/esm/geometry.js'),
					"@isopodlabs/maths/linear": assets.uri('node_modules/@isopodlabs/maths/esm/linear.js'),
					"@isopodlabs/planar": assets.uri('node_modules/@isopodlabs/planar/esm/index.js'),
					"@isopodlabs/binary": assets.uri('node_modules/@isopodlabs/binary/esm/index.js'),
					"@isopodlabs/utilities/progress": assets.uri('node_modules/@isopodlabs/utilities/esm/progress.js'),
					"@isopodlabs/binary_ml/browser": assets.uri('node_modules/@isopodlabs/binary_ml/esm/browser.js'),
					"@isopodlabs/xml": assets.uri('node_modules/@isopodlabs/xml/esm/xml.js'),
					"@isopodlabs/binary_fonts": assets.uri('node_modules/@isopodlabs/binary_fonts/esm/browser.js'),
				}} />
				<link rel="stylesheet" type="text/css" href={uri('node_modules/@isopodlabs/vscode_utils/assets/shared.css')}/>
				{stylesheets.map(name => <link rel="stylesheet" type="text/css" href={uri(name)}/>)}
				<link rel="stylesheet" type="text/css" href={uri('assets/bitmap.css')}/>
				<link rel="stylesheet" type="text/css" href={uri('assets/cascade.css')}/>

				<title>{title}</title>
			</head>
			<body class={bodyClass} style={`--cascade-size:${opts.size}px;--cascade-scale:${opts.size / 32};--cascade-magnify:${opts.magnify};--cascade-glass:${opts.glass ? 1 : 0}`}>
				{body}
				<script type="module" nonce={nonce} src={uri(script)} />
			</body>
		</html>
	);
}

/** A shader's source, with each `#include "file"` (relative to the including file, as shader-validator reads them) replaced by that file's */
export async function readShader(assetPath: vscode.Uri, included = new Set<string>()): Promise<string> {
	const text = new TextDecoder('utf-8').decode(await vscode.workspace.fs.readFile(assetPath));
	const lines = text.split('\n');
	for (let i = 0; i < lines.length; i++) {
		if (/^\s*#extension\s+GL_GOOGLE_include_directive\b/.test(lines[i])) {
			lines[i] = '';	// only shader-validator needs it, to accept #include
			continue;
		}
		const m = /^\s*#include\s+"([^"]+)"/.exec(lines[i]);
		if (m) {
			const uri = vscode.Uri.joinPath(assetPath, '..', m[1]);
			if (included.has(uri.toString()))
				throw new Error(`${m[1]} is included twice (or includes itself), in ${assetPath.path}`);
			lines[i] = await readShader(uri, new Set(included).add(uri.toString()));
		}
	}
	return lines.join('\n');
}


//-----------------------------------------------------------------------------
// fonts beyond the machine's
//-----------------------------------------------------------------------------

const FONT_GLOB = '**/*.{ttf,otf,ttc,otc,woff,woff2,TTF,OTF,TTC,OTC,WOFF,WOFF2}';

// The fonts of the workspace and of the folders the settings name (a folder's path may start with ~, or be the workspace's), ahead of the
// machine's; and the fonts and lists of families fetched from the network, kept in the extension's own storage.
function fontSources(context: vscode.ExtensionContext) {
	const folders = () => (vscode.workspace.getConfiguration('bitmaps').get<string[]>('fontFolders') ?? []).map(folder => {
		folder = folder.replace(/^~(?=$|[/\\])/, os.homedir());
		return path.isAbsolute(folder) ? folder : path.join(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir(), folder);
	});
	addFontSource(makeFileFonts('workspace', false, async () => [...new Set([
		...(await vscode.workspace.findFiles(FONT_GLOB, '**/node_modules/**', 5000)).map(uri => uri.fsPath),
		...await fontFilesIn(folders()),
	])]));

	const dir = vscode.Uri.joinPath(context.globalStorageUri, 'fonts').fsPath;
	setFontStore({
		get:	key => fs.promises.readFile(path.join(dir, key)).then(b => new Uint8Array(b.buffer, b.byteOffset, b.byteLength), () => undefined),
		set:	async (key, bytes) => {
			await fs.promises.mkdir(dir, {recursive: true});
			await fs.promises.writeFile(path.join(dir, key), bytes);
		},
	});

	const watcher = vscode.workspace.createFileSystemWatcher(FONT_GLOB);
	context.subscriptions.push(
		watcher, watcher.onDidCreate(fontsChanged), watcher.onDidDelete(fontsChanged), watcher.onDidChange(fontsChanged),
		vscode.workspace.onDidChangeWorkspaceFolders(fontsChanged),
		vscode.workspace.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration('bitmaps.fontFolders'))
				fontsChanged();
		}),
	);
}

// The editors, by viewType, each loaded only when this extension's manifest has it: each variant packaged from this source
// (packaging/variants.json) has a few of them, and leaves the others' code out. An editor registers its own commands.
const editors: Record<string, (context: vscode.ExtensionContext) => unknown> = {
	'bitmap.viewer':	context => new (require('./BitmapViewer') as typeof import('./BitmapViewer')).BitmapViewerProvider(context),
	'dicomdir.viewer':	context => new (require('./DicomDirViewer') as typeof import('./DicomDirViewer')).DirectoryViewerProvider(context),
	'gguf.viewer':		context => new (require('./GgufViewer') as typeof import('./GgufViewer')).GgufViewerProvider(context),
	'scad.viewer':		context => new (require('./ScadViewer') as typeof import('./ScadViewer')).ScadViewerProvider(context),
	'mesh.viewer':		context => new (require('./MeshViewer') as typeof import('./MeshViewer')).MeshViewerProvider(context),
	'font.viewer':		context => new (require('./FontViewer') as typeof import('./FontViewer')).FontViewerProvider(context),
	'svg.viewer':		context => new (require('./SvgViewer') as typeof import('./SvgViewer')).SvgViewerProvider(context),
};

// Fit to window, for whichever viewer is active: one command for each variant's editors (as two installed extensions cannot both
// register one)
const FIT_COMMANDS = ['bitmap.fit', 'mesh.fit', 'svg.fit'];

export function activate(context: vscode.ExtensionContext) {
	const contributes	= context.extension.packageJSON.contributes ?? {};
	const viewTypes		= new Set<string>((contributes.customEditors ?? []).map((e: {viewType: string}) => e.viewType));
	const commands		= new Set<string>((contributes.commands ?? []).map((c: {command: string}) => c.command));

	fontSources(context);
	setModelStorage(context.globalStorageUri);

	for (const viewType of viewTypes)
		editors[viewType]?.(context);

	// the images inside SVGs and fonts, which the bitmap editor (perhaps another extension's) opens
	if (viewTypes.has('svg.viewer') || viewTypes.has('font.viewer'))
		context.subscriptions.push(vscode.workspace.registerFileSystemProvider(SCHEME, embedded, {isCaseSensitive: true}));

	context.subscriptions.push(
		vscode.workspace.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration('bitmaps.cascadeIconSize') || e.affectsConfiguration('bitmaps.cascadeMagnify') || e.affectsConfiguration('bitmaps.cascadeGlass'))
				cascadeUsers.forEach(panel => panel.webview.postMessage({command: 'cascadeOptions', ...cascadeOptions(panel)}));
		}),
		...FIT_COMMANDS.filter(id => commands.has(id)).map(id => vscode.commands.registerCommand(id, () => activeViewer?.postMessage({command: 'fitToWindow'}))),
	);
}

export function deactivate() {
}
