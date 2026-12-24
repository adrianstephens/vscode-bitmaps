import * as path from 'path';
import * as vscode from 'vscode';
import * as bitmap from '@isopodlabs/binary_bitmaps';
import * as webview from "@isopodlabs/vscode_utils/webview";
import { type Progress, progressOf } from '@isopodlabs/vscode_utils/progress';
import { isAbort } from '@isopodlabs/utilities/progress';
import type { MessageIn, MessageOut, MessageInRpc, RawImage, LayerData, SentPixels, ValuesInfo, PlanesImage, ChannelData } from "../webview/bitmap/bitmap"
import { setActiveViewer, activeEditor, readShader, webviewPage, parseSize, hasEditor, editedFiles } from './extension';
import { SCHEME, embedded } from './embedded';
import { installedFonts, glyphOutlines, fontStylesheets, fontData, makeFont } from './fonts';
import { modelBytes } from './models';
import * as v8 from 'v8';
import * as zlib from 'zlib';
import * as os from 'os';
import * as fs from 'fs';
import { promisify } from 'util';


// The planes of a picture as the page gives it, or of the part of it from pixel `at`: its colour (bytes, or floats: 16 bits, or linear
// light); its grey likewise; or measured values as they are (V, with what they are) and as they are seen (Y, grey through their window:
// what a file of grey or colour is written with)
function rawPlanes(raw: RawImage | LayerData, height: number, at = 0): bitmap.Image['planes'] {
	const width = raw.width, n = width * height, data = raw.data instanceof Uint8ClampedArray ? new Uint8Array(raw.data.buffer, raw.data.byteOffset, raw.data.length) : raw.data;
	const array = data instanceof Float32Array ? Float32Array : undefined, linear = raw.values?.linear;
	if (raw.channels !== 1)
		return {RGBA: {width, height, array, linear, getPixels: async () => data.subarray(at * 4, (at + n) * 4)}};
	// (values with units are measured, whether or not they say so: a backup made before they could)
	if (!raw.values?.measured && raw.values?.units === undefined)
		return {Y: {width, height, array, linear, getPixels: async () => data.subarray(at, at + n)}};

	// (a writer given them takes them as they are seen: grey through their window)
	const values = data.subarray(at, at + n), info = raw.values;
	return {V: {width, height, array: values instanceof Uint8Array ? Uint8Array : values instanceof Int16Array ? Int16Array : values instanceof Uint16Array ? Uint16Array : Float32Array,
		window: info.window, units: info.units, getPixels: async () => values}};
}

class RawImage2 extends bitmap.LayerImage {
	blocks?: bitmap.psd.LayerBlocks;
	guides?: bitmap.psd.Guide[];		// (which PSD.save writes)
	private layers: RawImage2[] | undefined;
	private slices: bitmap.LayerImage[] | undefined;

	// With `sliced`, a texture's faces or slices (one above another) are each a layer of it, as a DDS keeps them; otherwise they
	// are one tall picture, which is how the formats that hold one picture write them. (A layer is a picture's as the page gives it.)
	constructor(raw: RawImage | LayerData, sliced = false) {
		const count	= sliced && 'type' in raw && raw.type && raw.type !== '2d' ? raw.depth : undefined, height = raw.height / (count ?? 1);
		const whole	= rawPlanes(raw, raw.height);
		// (sliced, its values are the slices': it says what they are)
		super('type' in raw && raw.type || '2d', raw.width, height, !count ? whole : whole.V ? {V: {...whole.V, getPixels: undefined}} : {});
		this.slices = count ? Array.from({length: count}, (_, i) => new bitmap.LayerImage('2d', raw.width, height, rawPlanes(raw, height, i * raw.width * height))) : undefined;
		this.layers = 'layers' in raw ? raw.layers?.map(l => {
			const layer = new RawImage2(l);
			layer.name		= l.name;
			layer.left		= l.left;
			layer.top		= l.top;
			layer.opacity	= l.opacity;
			layer.visible	= l.visible;
			layer.blendMode	= l.blend;
			layer.clipped	= l.clipped;
			layer.blocks	= l.blocks;
			layer.vectorMaskDensity = l.vectorMaskDensity;
			layer.vectorMaskFeather = l.vectorMaskFeather;
			if (l.nearness) {
				const near = l.nearness;
				layer.nearness = {getPixels: async () => near};
			}
			if (l.mask) {
				const {data, ...mask} = l.mask;
				layer.mask = {...mask, getPixels: async () => new Uint8Array(data)};
			}
			return layer;
		}) : undefined;
		this.depth	= count ?? ('layers' in raw ? raw.layers?.length : undefined);
		this.guides	= 'guides' in raw ? raw.guides : undefined;
		// (the channels the picture keeps, as amounts 0..1, given as a writer asks)
		this.channels = 'keptChannels' in raw ? raw.keptChannels?.map(({data, ...c}) => ({...c, getPixels: async (array = Uint8Array) =>
			bitmap.toArray({plane: 'A', width: raw.width, height: raw.height, pixels: data}, array).pixels
		})) : undefined;
	}

	getLayer(layer: string | number): bitmap.LayerImage | undefined {
		return typeof layer === 'number' ? this.layers?.[layer] ?? this.slices?.[layer] : undefined;
	}
}

// How an edited image is written, by file extension: a type the webview's canvas can encode, or its raw pixels for us to encode here
interface SaveFormat {
	type:		string;
	encode?:	(image: RawImage, progress: Progress, document: BitmapDocument) => Promise<Uint8Array>;
}
const extension = (uri: {path: string}) => path.posix.extname(uri.path).toLowerCase();
function fromRaw(type: {save: (image: bitmap.Image, progress?: Progress) => Promise<Uint8Array>}, sliced = false) {
	return (image: RawImage, progress: Progress) => type.save(new RawImage2(image, sliced), progress);
}
function savefromRaw(type: Parameters<typeof fromRaw>[0]): SaveFormat {
	return {type: 'image/x-rgba', encode: fromRaw(type)};
}
const ddsFromRaw = fromRaw(bitmap.DDS, true);
const jpegFromRaw: SaveFormat = {type: 'image/x-rgba', encode: image => bitmap.JPEG.save(new RawImage2(image))};
const saveFormats: Record<string, SaveFormat> = {
	'.png':		savefromRaw(bitmap.PNG),
	'.jpg':		jpegFromRaw,
	'.jpeg':	jpegFromRaw,
	'.bmp':		savefromRaw(bitmap.BMP),
	'.gif':		savefromRaw(bitmap.GIF),
	'.dds':		{type: 'image/x-rgba', encode: ddsFromRaw},
	'.psd':		savefromRaw(bitmap.PSD),
	'.tga':		savefromRaw(bitmap.TGA),
	'.tif':		savefromRaw(bitmap.TIFF),
	'.tiff':	savefromRaw(bitmap.TIFF),
	'.webp':	savefromRaw(bitmap.WebP),
	'.exr':		{type: 'image/x-rgba', encode: (image, _progress, doc) => bitmap.EXR.save(new RawImage2(image), {float: doc.image instanceof bitmap.EXR && doc.image.float})},
	'.hdr':		savefromRaw(bitmap.HDR),
	'.pfm':		savefromRaw(bitmap.PFM),
};

let untitledCount = 0;

export async function newBitmap() {
	const text = await vscode.window.showInputBox({prompt: 'Size of the new bitmap', value: '512x512', validateInput: s => parseSize(s) ? undefined : 'Width and height in pixels, like 512x512'});
	const size = text && parseSize(text);
	if (size) {
		const [width, height] = size;
		await BitmapViewerProvider.open(`Untitled-${++untitledCount}.png`, new RawImage2({width, height, data: new Uint8ClampedArray(width * height * 4).fill(255)}));
	}
}

const toBuffer = (data: bitmap.Result['pixels']) => new Uint8Array(data).buffer;

// What the page is sent of an image (or of a layer): a scan's measured values (V) as they are, at their own depth, with what they are;
// a grey one's (one whose planes are all Y) one channel; any other's colour as rgba. Grey and colour go as bytes, or as floats (1
// white) when the file has more than 8 bits of them or they are linear light (HDR, which may go beyond 1)
async function pixelsOf(image: bitmap.Image): Promise<SentPixels & {values?: ValuesInfo}> {
	const names = Object.keys(image.planes) as bitmap.PlaneName[], planes = Object.values(image.planes);
	const linear = planes.some(p => p?.linear) || undefined, deep = linear || planes.some(p => p?.array && p.array !== Uint8Array);
	const values = image.planes.V;
	if (values && names.every(k => k === 'V' || k === 'Y')) {
		const {pixels, width, height} = await image.getPixels({plane: 'V', array: values.array ?? Uint8Array});
		if (pixels instanceof Uint8Array || pixels instanceof Int16Array || pixels instanceof Uint16Array || pixels instanceof Float32Array)
			return {
				data: pixels as Uint8Array<ArrayBuffer> | Int16Array<ArrayBuffer> | Uint16Array<ArrayBuffer> | Float32Array<ArrayBuffer>, width, height, channels: 1,
				values:	{measured: true, window: values.window, units: values.units},
			};
	}
	const grey = names.every(k => k === 'Y');
	const {pixels, width, height} = await image.getPixels({plane: grey ? 'Y' : 'RGBA', array: deep ? Float32Array : Uint8Array});
	return {data: pixels as Uint8Array<ArrayBuffer> | Float32Array<ArrayBuffer>, width, height, ...grey ? {channels: 1} as const : {}, ...linear ? {values: {linear}} : {}};
}

// A picture of Y, Cb and Cr planes (and A), of bytes or 16 bits, as them and how they are made RGB (JPEG's way, unless its colour says)
async function planesOf(image: bitmap.Image): Promise<PlanesImage | undefined> {
	const {Y, Cb, Cr, A} = image.planes;
	if (!Y || !Cb || !Cr)
		return undefined;
	const planes = await Promise.all(([['Y', Y], ['Cb', Cb], ['Cr', Cr], ...A ? [['A', A]] as const : []] as const).map(async ([plane, p]) =>
		({width: p.width, height: p.height, samples: await p.getPixels!({plane, array: p.array})})));
	const ints = (p: typeof planes[number]): p is PlanesImage['planes'][number] => p.samples instanceof Uint8Array || p.samples instanceof Uint16Array;
	return planes.every(ints) ? {width: image.width, height: image.height, colour: image.colour ?? {kind: 'jpeg'}, planes} : undefined;
}

interface Backup {
	raw:				RawImage;
	layersNotEditable:	boolean;
	blocks?:			Blocks;
}

// How a .dds of the document is written as blocks (see the page's blocks.ts): their format, and how many levels of mipmaps (0: all)
interface Blocks {
	format:	bitmap.dds.BlockFormat;
	levels:	number;
}
// The ways Save As can write a .dds: uncompressed, or (made on the GPU) as blocks with all their levels; the document's own way first
const ddsChoices: {label: string, description: string, format?: bitmap.dds.BlockFormat}[] = [
	{label: 'Uncompressed',	description: 'RGBA: bytes, 16 bits or floats a channel'},
	{label: 'BC1 (DXT1)',	description: 'colour, its alpha on or off: 4 bits a pixel',			format: 'BC1_UNORM'},
	{label: 'BC2 (DXT3)',	description: 'colour, and alpha of 16 levels: 8 bits a pixel',		format: 'BC2_UNORM'},
	{label: 'BC3 (DXT5)',	description: 'colour and smooth alpha: 8 bits a pixel',				format: 'BC3_UNORM'},
	{label: 'BC4',			description: 'grey (the red): 4 bits a pixel',						format: 'BC4_UNORM'},
	{label: 'BC5',			description: 'red and green, as of a normal map: 8 bits a pixel',	format: 'BC5_UNORM'},
	{label: 'BC6H',			description: 'HDR colour, no alpha: 8 bits a pixel',				format: 'BC6H_UF16'},
	{label: 'BC7',			description: 'colour and alpha at the best quality: 8 bits a pixel',	format: 'BC7_UNORM'},
	{label: 'BC7 sRGB',		description: 'BC7, marked as sRGB colour',							format: 'BC7_UNORM_SRGB'},
];
async function chooseBlocks(current: Blocks | undefined): Promise<Blocks | undefined> {
	const own		= ddsChoices.find(c => c.format === current?.format) ?? (current ? {label: current.format, description: '', format: current.format} : ddsChoices[0]);
	const chosen	= await vscode.window.showQuickPick([{...own, description: `${own.description} (as it is now)`}, ...ddsChoices.filter(c => c !== own)], {title: 'Save the DDS as'});
	if (!chosen)
		throw new vscode.CancellationError();
	return chosen.format && {format: chosen.format, levels: chosen.format === current?.format ? current.levels : 0};
}
const deflate = promisify(zlib.deflate), inflate = promisify(zlib.inflate);

// The series of a DICOMDIR (as a disc of scans has) which have images, in the order of the directory, each with the id the DICOMDIR editor
// opens it by: its instance UID, or where it is in the list if it has none
export function dicomSeries(records: bitmap.dicom.DirectoryRecord[]) {
	const series: {id: string, record: bitmap.dicom.DirectoryRecord}[] = [];
	const find = (records: bitmap.dicom.DirectoryRecord[]) => records.forEach(record => {
		if (record.type !== 'SERIES')
			find(record.children);
		else if (record.children.some(c => c.file))
			series.push({id: record.data.string('SeriesInstanceUID') ?? `n${series.length}`, record});
	});
	find(records);
	return series;
}
export const seriesLabel = (r: bitmap.dicom.DirectoryRecord) => [r.data.string('SeriesNumber'), r.data.string('SeriesDescription')].filter(s => s).join(' ') || 'Series';

class BitmapDocument implements vscode.CustomDocument {
	fileWatcher: vscode.Disposable | undefined;
	image?: bitmap.Image;
	announced = false;	// not read from a file: there is no file until it is saved
	
	get untitled() { return this.uri.scheme === 'untitled'; }
	get ext() 		{ return path.basename(this.uri.fsPath).toUpperCase() === 'DICOMDIR' ? 'DICOMDIR' : path.extname(this.uri.fsPath).toLowerCase(); }

	// a PSD whose layers can't be edited (they are not 8-bit RGB) is shown flat, and must not be saved over as if it were
	layersNotEditable = false;
	spacing?:	[number, number, number];		// a scan's, between its voxels (which only its DICOM files and a backup keep)
	layers:		LayerData[] | undefined;
	guides:		bitmap.psd.Guide[] | undefined;		// lines across the picture, which a PSD keeps
	channels:	ChannelData[] | undefined;			// those it keeps beside its colour, which a PSD has (alpha and spot channels)
	blocks?:	Blocks;		// a DDS's, of a block-compressed format, which saving keeps

	// what a series of a DICOMDIR is called (the tab's title)
	title?:		string;

	// set while this writes the file, so that the watcher does not read back what was just written (which would lose the undo history)
	private writing = false;
	// counts its edits since it was last saved, reverted or read (undefined: none), so that what reads the file (a .scad's texture(),
	// say) can read it as edited, unsaved (see editedFiles)
	edit?:	number;
	private edits = 0;
	edited(saved = false) {
		this.edit = saved ? undefined : ++this.edits;
		if (this.uri.scheme === 'file')
			editedFiles.changed.fire(this.uri.fsPath);
	}

	// onChange is called when the file is changed by something else
	constructor(public readonly uri: vscode.Uri, onChange: () => void) {
		const changed = () => !this.writing && onChange();
		if (uri.scheme === SCHEME && embedded.has(uri)) {
			this.fileWatcher = embedded.onChange(uri, changed);
		} else if (uri.scheme === SCHEME) {
			// an image of another extension's (the SVG and font editors may be one), told of through VS Code
			const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.joinPath(uri, '..'), path.posix.basename(uri.path)));
			watcher.onDidChange(changed);
			this.fileWatcher = watcher;
		} else if (!this.untitled) {
			const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(path.dirname(uri.fsPath), path.basename(uri.fsPath)));
			watcher.onDidChange(changed);
			watcher.onDidCreate(changed);
			this.fileWatcher = watcher;
		}
	}

	init(image: bitmap.Image) {
		this.image = image;
	}

	async load(uri: vscode.Uri = this.uri, ext = this.ext) {
		const data = await vscode.workspace.fs.readFile(uri);
		switch (ext) {
			case '.bmp':
				this.image = bitmap.BMP.load(data);
				break;

			case '.png':
				this.image = await bitmap.PNG.load(data);
				break;

			case '.jpg':
			case '.jpeg':
				this.image = bitmap.JPEG.load(data);
				break;

			case '.gif':
				this.image = bitmap.GIF.load(data);
				break;

			case '.dds': {
				const dds = bitmap.DDS.load(data), blocks = dds.blocks;
				this.image	= dds;
				this.blocks	= blocks && {format: blocks.format, levels: blocks.mips.length};
				break;
			}

			case '.psd': {
				const psd = await bitmap.PSD.load(data);
				this.guides = psd.guides();
				this.channels = psd.channels && await Promise.all(psd.channels.map(async ({getPixels, ...c}) => ({...c, data: new Float32Array(await getPixels(Float32Array))})));
				// layers can be edited and put back if they are plain RGB (of bytes, 16 bits or floats)
				const count = psd.psd.layerAndMaskInfo?.layerInfo?.layers.length ?? 0;
				const editable = [8, 16, 32].includes(psd.psd.depth) && psd.psd.colorMode === 'RGB';
				this.layersNotEditable = count > 0 && !editable;
				if (count && editable) {
					this.layers = [];
					for (let i = 0, layer: bitmap.psd.PSDLayerImage | undefined; (layer = psd.getLayer(i)); i++) {
						const {name, left, top, opacity, visible, blendMode, clipped, blocks} = layer;
						this.layers.push({
							...await pixelsOf(layer),
							name: name!, left: left!, top: top!, opacity: opacity!, visible: visible!, blend: blendMode!, clipped, blocks,
							mask: layer.mask && {...layer.mask, data: toBuffer(await layer.mask.getPixels())},
							nearness: layer.nearness && new Float32Array(await layer.nearness.getPixels()),
							vectorMaskDensity: layer.vectorMaskDensity, vectorMaskFeather: layer.vectorMaskFeather,
						});
					}
				}
				this.image = psd;
				break;
			}
			case '.tga':
				this.image = bitmap.TGA.load(data);
				break;

			case '.tif':
			case '.tiff':
				this.image = bitmap.TIFF.load(data);
				break;

			case '.webp':
				this.image = bitmap.WebP.load(data);
				break;

			case '.heic':
			case '.heif':
				this.image = bitmap.HEIC.load(data);
				break;

			case '.exr':
				this.image = bitmap.EXR.load(data);
				break;

			case '.hdr':
				this.image = bitmap.HDR.load(data);
				break;

			case '.pfm':
				this.image = bitmap.PFM.load(data);
				break;

			case '.dcm':
				this.image = bitmap.DICOM.load(data);
				break;

			case 'DICOMDIR': {
				// One series of the DICOMDIR (as a disc of scans has), which the DICOMDIR editor chose (the uri's query), as a volume of its
				// slices (or its one image); with none chosen, the first
				const series = dicomSeries(bitmap.DICOM.directory(data));
				const id = /(?:^|&)series=([^&]*)/.exec(uri.query)?.[1];
				const chosen = id === undefined ? series[0] : series.find(s => s.id === id);
				if (!chosen)
					throw new Error(id === undefined ? 'The DICOMDIR has no images.' : 'This series is no longer in the DICOMDIR.');

				this.title = `${seriesLabel(chosen.record)} \u00b7 ${path.basename(path.dirname(uri.fsPath))}`;
				const folder = vscode.Uri.joinPath(uri.with({query: ''}), '..');
				const files = await Promise.all(chosen.record.children.flatMap(c => c.file ? [c.file] : []).map(f => vscode.workspace.fs.readFile(vscode.Uri.joinPath(folder, ...f))));
				this.image = files.length === 1 ? bitmap.DICOM.load(files[0]) : bitmap.DICOM.volume(files);
				break;
			}

			default:
				throw new Error(`Unsupported file type: ${ext}`);
		}
		this.spacing = this.image instanceof bitmap.DICOMVolume ? this.image.spacing : undefined;
	}

	// the image as the webview has it, encoded as a file
	async encode(format: SaveFormat, cancellation: vscode.CancellationToken) {
		const ed = BitmapViewerProvider.provider.getEditor(this);
		const result = ed && await ed.RPC({ command: 'getTexture', type: format.type });
		if (!result)
			throw new Error('The image could not be read back from the editor.');
		if ('data' in result)
			return format.encode!(result, progressOf(cancellation), this).catch(e => { throw isAbort(e) ? new vscode.CancellationError() : e; });
		return new Uint8Array(result);
	}

	// the image as the webview has it, as a DDS of blocks
	async encodeBlocks(blocks: Blocks) {
		const ed = BitmapViewerProvider.provider.getEditor(this);
		const texture = ed && await ed.RPC({command: 'getBlocks', ...blocks});
		if (!texture)
			throw new Error('The image could not be read back from the editor.');
		return bitmap.DDS.saveBlocks(texture);
	}

	// (`choose`: a .dds is written as the user chooses, which it is written as from then on)
	async write(destination: vscode.Uri, cancellation: vscode.CancellationToken, choose = false) {
		const format = saveFormats[extension(destination)];
		if (!format)
			throw new Error(`Bitmap Explorer can't save ${extension(destination) || 'this'} files; use Save As to choose another type.`);
		if (extension(destination) === '.psd' && this.layersNotEditable)
			throw new Error('The layers of this PSD cannot be edited (only RGB layers can), so saving would flatten it; use Save As to write it under another name.');
		const dds = extension(destination) === '.dds';
		if (dds && choose)
			this.blocks = await chooseBlocks(this.blocks);
		const bytes = dds && this.blocks ? await this.encodeBlocks(this.blocks) : await this.encode(format, cancellation);
		this.writing = true;
		try {
			await vscode.workspace.fs.writeFile(destination, bytes);
			if (destination.toString() === this.uri.toString())
				this.edited(true);
		} finally {
			// the watcher's event can come after the write returns
			setTimeout(() => this.writing = false, 500);
		}
		return bytes;
	}

	// A backup of unsaved edits is the image as the page gave it (which is everything it has: layers, masks, blocks, guides), with what
	// the document knows besides, serialized as it is rather than written as a file
	static async backup(raw: RawImage, document: BitmapDocument) {
		const backup: Backup = {raw, layersNotEditable: document.layersNotEditable, blocks: document.blocks};
		return new Uint8Array(await deflate(v8.serialize(backup), {level: 1}));
	}
	async restore(uri: vscode.Uri) {
		const {raw, layersNotEditable, blocks}: Backup = v8.deserialize(await inflate(await vscode.workspace.fs.readFile(uri)));
		// the picture the layers make (or a texture's faces or slices) is the image; the layers go to the page as a file's do
		this.image				= new RawImage2({...raw, layers: undefined}, true);
		this.layers				= raw.layers?.length ? raw.layers : undefined;
		this.guides				= raw.guides;
		this.channels			= raw.keptChannels;
		this.spacing			= raw.spacing;
		this.layersNotEditable	= layersNotEditable;
		this.blocks				= blocks;
	}

	// the file as it would be saved now (see editedFiles)
	async unsaved() {
		const format = saveFormats[extension(this.uri)];
		if (!format)
			throw new Error(`${extension(this.uri)} is not written`);
		return extension(this.uri) === '.dds' && this.blocks ? this.encodeBlocks(this.blocks) : this.encode(format, new vscode.CancellationTokenSource().token);
	}

	dispose(): void {
		this.fileWatcher?.dispose();
		if (this.edit !== undefined)
			this.edited(true);
	}
}


class BitmapViewer extends webview.Panel<MessageOut, MessageIn, MessageInRpc> {
	constructor(
		webviewPanel: vscode.WebviewPanel,
		assets: webview.Assets,
		public document: BitmapDocument,
		private onEdited: (label: string) => void,
	) {
		super(webviewPanel, assets);

		webviewPanel.webview.options = {
			enableScripts: true,
			localResourceRoots: assets.localRoots(),
		};

		webviewPanel.webview.html = webviewPage(webviewPanel, assets, name => this.webviewUri(name), 'out/webview/bitmap/bitmap.js', 'Bitmap Viewer', [
			<div id="bitmap-root">
				<div id="bitmap-main">
					<div id="bitmap-stage">
						<canvas id="viewport" />
					</div>
				</div>
			</div>,
		], undefined, ['assets/pathedit.css']);
	}

	edited(label: string) {
		this.onEdited(label);
	}

	// markup the page has made of the picture: written to a file of the user's choosing, and opened in the SVG editor
	async command(message: MessageOut) {
		switch (message.command) {
			case 'getShader': {
				return {
					asset: await readShader(this.localUri('assets/' + message.name)),
				};
			}
			case 'installedFonts':
				return installedFonts(message.local);

			case 'askText':
				return vscode.window.showInputBox({prompt: message.prompt, value: message.value});

			case 'model': {
				const data = await modelBytes(message.name);
				return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
			}

			case 'glyphOutlines':
				return glyphOutlines(message.runs);

			case 'fontData':
				return fontData(message.family, message.bold, message.italic, message.text);

			case 'makeFont':
				return makeFont(message.font);

			case 'loadFonts':
				return fontStylesheets(message.families);

			case 'ready':
				this.upload();
				break;

			case 'edited':
				this.edited(message.label);
				break;

			case 'error':
				vscode.window.showErrorMessage(message.message);
				break;
			case 'openImage': {
				// opened unsaved, so that Save As is what chooses the file
				const base = path.posix.basename(this.document.uri.path, path.posix.extname(this.document.uri.path));
				await BitmapViewerProvider.open(`${base}${message.suffix}.png`, new RawImage2({width: message.width, height: message.height, data: new Uint8ClampedArray(message.data)}));
				break;
			}
			case 'saveSvg': {
				// opened unsaved, so that Save As is what chooses the file
				const base = this.document.uri;
				const name = path.posix.basename(base.path, path.posix.extname(base.path)) + '.svg';
				// the SVG editor may be another extension's; without it, the SVG is text
				if (hasEditor('svg.viewer'))
					await vscode.commands.executeCommand('svg.openText', name, message.text);
				else
					await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({language: 'xml', content: message.text}));
				break;
			}
		}
	}

	// (a DDS of blocks goes as its first level's blocks, a picture of Y, Cb and Cr as its planes: the page makes them pixels)
	async upload() {
		const image = this.document.image, {layers, guides, channels: keptChannels, spacing} = this.document, blocks = image instanceof bitmap.DDS && image.blocks;
		const planes = !blocks && image && await planesOf(image);
		if (blocks)
			this.postMessage({command: 'load', image: {...blocks, mips: [blocks.mips[0].slice()]}});
		else if (planes)
			this.postMessage({command: 'load', image: {...planes, orientation: image.orientation}});
		else if (image)
			this.postMessage({command: 'load', image: {...await pixelsOf(image), type: image.type, depth: image.depth, layers, guides, keptChannels, spacing, orientation: image.orientation}});
	}
}

const escapeHtml = (s: string) => s.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);

// The picture as a page of its own in the browser, which asks to print it as it opens (the browser's dialog is where the printer is
// chosen: VS Code has no print API, and a webview cannot print).
async function printBitmap() {
	const editor = activeEditor<BitmapViewer>();
	const png = editor && await editor.RPC({command: 'getTexture', type: 'image/png'});
	if (!png || 'data' in png)
		return void vscode.window.showErrorMessage('There is no picture to print.');
	const name = path.posix.basename(editor.document.uri.path);
	const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'bitmap-print-'));
	const file = path.join(dir, 'print.html');
	await fs.promises.writeFile(file, `<!doctype html>
<html><head><meta charset="utf-8"><title>${escapeHtml(name)}</title>
<style>
@page { margin: 10mm; }
html, body { margin: 0; height: 100%; }
body { display: flex; align-items: center; justify-content: center; }
img { max-width: 100%; max-height: 100vh; object-fit: contain; image-rendering: auto; }
@media print { img { max-height: 100vh; } }
</style></head>
<body><img src="data:image/png;base64,${Buffer.from(png).toString('base64')}" onload="setTimeout(() => print(), 100)"></body></html>`);
	await vscode.env.openExternal(vscode.Uri.file(file));
}

const IMAGE_OPS = ['fill', 'clear', 'invert', 'flipHorizontal', 'flipVertical', 'rotateClockwise', 'rotateAnticlockwise', 'crop', 'selectAll', 'deselect', 'newLayer', 'deleteLayer', 'raiseLayer', 'lowerLayer', 'mergeDown', 'mergeVisible', 'flattenImage', 'toCubemap'];

export class BitmapViewerProvider implements vscode.CustomEditorProvider {
	static provider: BitmapViewerProvider;
	private readonly assets: webview.Assets;
	private _onDidChangeCustomDocument = new vscode.EventEmitter<vscode.CustomDocumentEditEvent<BitmapDocument>>();
	pending = new Map<string, bitmap.Image>();
	editors = new Set<BitmapViewer>();

	get onDidChangeCustomDocument() {
		return this._onDidChangeCustomDocument.event;
	}

	constructor(private readonly context: vscode.ExtensionContext) {
		BitmapViewerProvider.provider = this;
		this.assets = new webview.Assets(context.extensionUri);
		// the whole-image operations (from the title menu), done by the viewer; only its menu offers them, so the active viewer is one
		// that takes them
		const imageOp = (op: string) => () => activeEditor<{postMessage(message: MessageIn): unknown}>()?.postMessage({command: 'imageOp', op});
		context.subscriptions.push(
			vscode.window.registerCustomEditorProvider('bitmap.viewer', this, { webviewOptions: { retainContextWhenHidden: true } }),
			...IMAGE_OPS.map(op => vscode.commands.registerCommand(`bitmap.${op}`, imageOp(op))),
			vscode.commands.registerCommand('bitmap.new', newBitmap),
			vscode.commands.registerCommand('bitmap.print', printBitmap),
		);
		// an image being edited, unsaved, read as it would be saved (a .scad's texture(), say)
		editedFiles.sources.add(full => {
			const doc = [...this.editors].map(e => e.document).find(d => d.edit !== undefined && d.uri.scheme === 'file' && d.uri.fsPath === full);
			return doc && {version: doc.edit!, bytes: () => doc.unsaved()};
		});
	}

	private async reloadDocument(document: BitmapDocument) {
		try {
			await document.load();
			for (const editor of this.editors) {
				if (editor.document === document)
					editor.upload();
			}
		} catch (error) {
			console.error('Failed to reload bitmap document', error);
		}
	}

	async saveCustomDocument(document: BitmapDocument, cancellation: vscode.CancellationToken) {
		await document.write(document.uri, cancellation);
	}

	async saveCustomDocumentAs(document: BitmapDocument, destination: vscode.Uri, cancellation: vscode.CancellationToken) {
		await document.write(destination, cancellation, true);
	}

	async revertCustomDocument(document: BitmapDocument, cancellation: vscode.CancellationToken) {
		await this.reloadDocument(document);
		document.edited(true);
	}

	async backupCustomDocument(document: BitmapDocument, context: vscode.CustomDocumentBackupContext, cancellation: vscode.CancellationToken) {
		const editor	= this.getEditor(document);
		const raw		= editor && await editor.RPC({command: 'getTexture', type: 'image/x-rgba'});
		if (!raw || !('data' in raw))
			throw new Error('The image could not be read back from the editor.');
		await vscode.workspace.fs.writeFile(context.destination, await BitmapDocument.backup(raw, document));
		return {
			id:		context.destination.toString(),
			delete: async () => { try { await vscode.workspace.fs.delete(context.destination); } catch {} }
		}
	}

	async openCustomDocument(uri: vscode.Uri, openContext: vscode.CustomDocumentOpenContext): Promise<vscode.CustomDocument> {
		const doc = new BitmapDocument(uri, () => this.reloadDocument(doc));

		// unsaved changes come first, if VS Code is restoring them (an untitled picture has nothing else after a restart)
		if (openContext.backupId) {
			await doc.restore(vscode.Uri.parse(openContext.backupId));
		} else if (uri.scheme === 'untitled') {
			const image = this.pending.get(uri.toString());
			this.pending.delete(uri.toString());
			if (image)
				doc.init(image);
		} else {
			await doc.load(uri);
		}
		return doc;
	}

	async resolveCustomEditor(document: BitmapDocument, webviewPanel: vscode.WebviewPanel): Promise<void> {
		const editor: BitmapViewer = new BitmapViewer(webviewPanel, this.assets, document, label => {
			this._onDidChangeCustomDocument.fire({
				document,
				label,
				undo: () => { editor.postMessage({ command: 'undo' }); document.edited(); },
				redo: () => { editor.postMessage({ command: 'redo' }); document.edited(); },
			});
			document.edited();
		});
		this.editors.add(editor);
		setActiveViewer(editor);
		if (document.title)
			webviewPanel.title = document.title;

		webviewPanel.onDidDispose(() => {
			this.editors.delete(editor);
		});

		webviewPanel.onDidChangeViewState(event => {
			if (event.webviewPanel.active)
				setActiveViewer(editor);
		});
	}

	getEditor(document: BitmapDocument) {
		for (const editor of this.editors) {
			if (editor.document === document)
				return editor;
		}
	}
	getEditorFor(uri: vscode.Uri) {
		const key = uri.toString();
		for (const editor of this.editors) {
			if (editor.document.uri.toString() === key)
				return editor;
		}
	}

	static async open(name: string, image: bitmap.Image) {
		const provider = this.provider;
		const uri = vscode.Uri.from({scheme: 'untitled', path: '/'+ name}), key = uri.toString();
		// already open from an earlier run: it shows the new one
		const open = provider.getEditorFor(uri);
		if (open) {
			open.document.init(image);
			await open.upload();
		} else {
			provider.pending.set(key, image);
		}
		await vscode.commands.executeCommand('vscode.openWith', uri, 'bitmap.viewer', {viewColumn: vscode.ViewColumn.Beside, preview: false});
		provider.getEditorFor(uri)?.edited('New');
	}

}
