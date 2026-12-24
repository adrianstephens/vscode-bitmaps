// Stands in for the extension on a plain web page: the bitmap editor's messages to the extension (acquireVsCodeApi().postMessage)
// are answered here, and what the extension would send is posted back to the page as a window message.
// Files are opened by picker, drop, paste or ?src=url; what the browser can decode itself (PNG, JPEG, GIF, WebP) is loaded through
// createImageBitmap, and the rest is read by @isopodlabs/binary_bitmaps. Ctrl/Cmd+S saves.
import {send, download, request, installHost, openers, takeHandoff, handOff, saveControls, shaderText} from './common.js';

// the networks the AI tools run, by name (as src/models.ts); fetched once and kept by the browser's cache
const models = {
	'sam-encoder':	'https://huggingface.co/Acly/MobileSAM/resolve/main/mobile_sam_image_encoder.onnx',
	'sam-decoder':	'https://huggingface.co/Acly/MobileSAM/resolve/main/sam_mask_decoder_single.onnx',
	'lama':			'https://huggingface.co/Carve/LaMa-ONNX/resolve/main/lama_fp32.onnx',
	'depth':		'https://huggingface.co/onnx-community/depth-anything-v2-small/resolve/main/onnx/model.onnx',
	'esrgan':		'https://huggingface.co/CoderViking/realesr-general-x4v3-onnx/resolve/main/realesr-general-x4v3.onnx',
	// (github.com/.../raw redirects here, but sends an empty Access-Control-Allow-Origin on the way, which a page rejects)
	...Object.fromEntries(['mosaic', 'candy', 'rain-princess', 'udnie', 'pointilism'].map(style =>
		[`style-${style}`, `https://media.githubusercontent.com/media/onnx/models/main/validated/vision/style_transfer/fast_neural_style/model/${style}-9.onnx`])),
	// GitHub's release downloads send no CORS headers, so a page can't fetch them: web/serve.js fetches them for it
	'adain-vgg':	'/models/vgg_normalised.pth',
	'adain-decoder':	'/models/decoder.pth',
	'glyph-reader':		'https://huggingface.co/isopodlabs/font-models/resolve/main/glyph-reader.onnx',
	'glyph-writer':		'https://huggingface.co/isopodlabs/font-models/resolve/main/glyph-writer.onnx',
};

let isOpen = false;
let current = {name: 'image.png', type: 'image/png'};	// what the open file is called, for saving

// the browser decodes what it can (PNG, JPEG, GIF, WebP); the rest is read by @isopodlabs/binary_bitmaps
const native = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

// What the page is sent of an image or a layer (as pixelsOf in BitmapViewer.tsx): measured values (V) as they are, at their own depth,
// with what they are; a grey one's (its planes all Y) one channel; any other's colour as rgba. Grey and colour go as bytes, or as floats
// (1 white) when there are more than 8 bits of them or they are linear light (HDR)
async function pixelsOf(image) {
	const names = Object.keys(image.planes), planes = Object.values(image.planes);
	const linear = planes.some(p => p?.linear) || undefined, deep = linear || planes.some(p => p?.array && p.array !== Uint8Array);
	const values = image.planes.V;
	if (values && names.every(k => k === 'V' || k === 'Y')) {
		const {pixels, width, height} = await image.getPixels({plane: 'V', array: values.array ?? Uint8Array});
		return {data: pixels, width, height, channels: 1, values: {measured: true, window: values.window, units: values.units}};
	}
	const grey = names.every(k => k === 'Y');
	const {pixels, width, height} = await image.getPixels({plane: grey ? 'Y' : 'RGBA', array: deep ? Float32Array : Uint8Array});
	return {data: pixels, width, height, ...grey ? {channels: 1} : {}, ...linear ? {values: {linear}} : {}};
}
// what VS Code's messaging drops on the way to the page, and structured clone refuses
const withoutFunctions = o => Object.fromEntries(Object.entries(o).filter(([, v]) => typeof v !== 'function'));
const toBuffer = pixels => new Uint8Array(pixels).buffer;

// The series of a DICOMDIR (as a disc of scans has) as a volume of its slices (or its one image); the scans are the files given with it, found by
// the path the directory names. More than one series: the user is asked which.
async function dicomSeries(bitmaps, data, files) {
	const series = [];
	const find = records => records.forEach(r => r.type === 'SERIES' ? series.push(r) : find(r.children));
	find(bitmaps.DICOM.directory(data));
	const items = series.map(r => ({
		label:	[r.data.string('SeriesNumber'), r.data.string('SeriesDescription')].filter(s => s).join(' ') || 'Series',
		info:	`${r.data.string('Modality') ?? ''} ${r.children.length} image${r.children.length === 1 ? '' : 's'}`,
		files:	r.children.flatMap(c => c.file ? [c.file] : []),
	})).filter(i => i.files.length);
	if (!items.length)
		throw new Error('The DICOMDIR names no images.');
	let chosen = items[0];
	if (items.length > 1) {
		const answer = prompt(`Series to open:\n${items.map((i, n) => `${n + 1}: ${i.label} (${i.info})`).join('\n')}`, '1');
		chosen = items[(+answer || 0) - 1];
		if (!chosen)
			throw new Error('No series was chosen.');
	}
	// the files' names are relative to the DICOMDIR's folder; what was given may be that folder (with its name before) or its files
	const byPath = new Map(files.map(f => [(f.path ?? f.name).toLowerCase(), f]));
	const find1 = ids => {
		const want = ids.join('/').toLowerCase();
		const name = ids[ids.length - 1].toLowerCase();
		// the folder's path, else (the files dropped loose) the name alone
		return byPath.get(want) ?? [...byPath].find(([p]) => p.endsWith('/' + want))?.[1] ?? files.find(f => f.name.toLowerCase() === name);
	};
	const given = chosen.files.map(find1);
	if (given.some(f => !f))
		throw new Error(`A DICOMDIR names the scans in its folder: drop the folder (or its files with the DICOMDIR) on the page. Missing ${chosen.files.find((_, i) => !given[i]).join('/')}.`);
	const scans = await Promise.all(given.map(async f => new Uint8Array(await f.arrayBuffer())));
	return scans.length === 1 ? bitmaps.DICOM.load(scans[0]) : bitmaps.DICOM.volume(scans);
}

async function decode(blob, ext, files = []) {
	// (but a PNG of 16 bits, which the browser would make bytes of: its IHDR's bit depth)
	const deepPng = ext === '.png' && new Uint8Array(await blob.slice(24, 25).arrayBuffer())[0] === 16;
	if (native.has(ext) && !deepPng) {
		const bitmap = await createImageBitmap(blob, {premultiplyAlpha: 'none', colorSpaceConversion: 'none'});
		const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d', {willReadFrequently: true});
		ctx.drawImage(bitmap, 0, 0);
		const {width, height, data} = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
		return {command: 'load', image: {width, height, data}};
	}

	const bitmaps	= await import('@isopodlabs/binary_bitmaps');
	const data		= new Uint8Array(await blob.arrayBuffer());
	const formats	= {'.bmp': bitmaps.BMP, '.dds': bitmaps.DDS, '.psd': bitmaps.PSD, '.tga': bitmaps.TGA, '.tif': bitmaps.TIFF, '.tiff': bitmaps.TIFF, '.heic': bitmaps.HEIC, '.heif': bitmaps.HEIC,
		'.exr': bitmaps.EXR, '.hdr': bitmaps.HDR, '.pfm': bitmaps.PFM, '.png': bitmaps.PNG};
	const format	= formats[ext];
	if (ext === 'DICOMDIR' || ext === '.dcm') {
		const image = ext === '.dcm' ? bitmaps.DICOM.load(data) : await dicomSeries(bitmaps, data, files);
		return {command: 'load', image: {...await pixelsOf(image), type: image.type, depth: image.depth, spacing: image instanceof bitmaps.DICOMVolume ? image.spacing : undefined}};
	}
	if (!format)
		throw new Error(`Unsupported file type: ${ext}`);
	const image		= await format.load(data);
	let layers;
	// (the channels a PSD keeps beside its colour, as amounts 0..1)
	const keptChannels = image.channels && await Promise.all(image.channels.map(async ({getPixels, ...c}) => ({...c, data: new Float32Array(await getPixels(Float32Array))})));

	if (ext === '.psd') {
		// layers can be edited and put back if they are plain 8-bit RGB
		const count = image.psd.layerAndMaskInfo?.layerInfo?.layers.length ?? 0;
		if (count && image.psd.depth === 8 && image.psd.colorMode === 'RGB') {
			layers = [];
			for (let i = 0, layer; (layer = image.getLayer(i)); i++) {
				const {name, left, top, opacity, visible, blendMode, clipped, blocks} = layer;
				layers.push({
					...await pixelsOf(layer),
					name, left, top, opacity, visible, blend: blendMode, clipped, blocks,
					mask: layer.mask && withoutFunctions({...layer.mask, data: toBuffer(await layer.mask.getPixels())}),
					nearness: layer.nearness && await layer.nearness.getPixels(),
					vectorMaskDensity: layer.vectorMaskDensity, vectorMaskFeather: layer.vectorMaskFeather,
				});
			}
		}
	}

	return {command: 'load', image: {...await pixelsOf(image), type: image.type, depth: image.depth, layers, keptChannels}};
}

async function open(blob, name = 'image', files = []) {
	current = {name, type: blob.type || 'image/png'};
	try {
		send(await decode(blob, name.toUpperCase() === 'DICOMDIR' ? 'DICOMDIR' : name.slice(name.lastIndexOf('.')).toLowerCase(), files));
		welcome.remove();
		isOpen = true;
	} catch (error) {
		console.error(error);
		welcome.message(`${name}: ${error.message ?? error}`);
	}
}

// what is shown until a file is open
const welcome = openers('Drop an image here, paste one, or', 'Open image…', '', (file, files) => open(file, file.name, files), file => file.type.startsWith('image/') || /\.(exr|hdr|pfm)$/i.test(file.name));

// Once an image is open, one dropped on the page opens in a new tab; with Shift held it goes to the editor as usual (becoming a layer, a slice...).
// (the window is opened before the file is stored, as a popup opened later may be blocked; if it is blocked the editor gets the drop)
addEventListener('drop', e => {
	const file = Array.from(e.dataTransfer?.files ?? []).find(f => f.type.startsWith('image/') || /DICOMDIR|(\.(bmp|dds|psd|tga|tiff?|heic|heif))$/i.test(f.name));
	if (!isOpen || e.shiftKey || !file)
		return;
	const tab = window.open('', '_blank');
	if (!tab)
		return;
	e.preventDefault();
	e.stopPropagation();
	document.getElementById('bitmap-stage')?.classList.remove('dropping');
	handOff(file).then(() => { tab.location.href = './bitmap.html?handoff'; }, () => tab.close());
}, true);

// the fonts the editor has: the machine's (which Chromium lets a page list, once the user allows it) and the network's (src/fonts.ts)
const fonts = await import('../out/web/fonts.js');

// the extension's side of the conversation
async function command(message) {
	switch (message.command) {
		case 'getShader':
			return { asset: await shaderText(message.name) };
		case 'model': {
			const r = await fetch(models[message.name]);
			if (!r.ok)
				throw new Error(`${message.name}: ${r.status}`);
			return r.arrayBuffer();
		}
		case 'installedFonts':
			return fonts.installedFonts(message.local);
		case 'askText':
			return prompt(message.prompt, message.value) ?? undefined;
		case 'glyphOutlines':
			return fonts.glyphOutlines(message.runs);
		case 'fontData':
			return fonts.fontData(message.family, message.bold, message.italic, message.text);
		case 'makeFont':
			return fonts.makeFont(message.font);
		case 'loadFonts':
			return fonts.fontStylesheets(message.families);
		case 'ready': {
			const src = new URLSearchParams(location.search).get('src');
			if (src)
				open(await (await fetch(src)).blob(), src.split('/').pop());
			else if (location.search.includes('handoff')) {
				const file = await takeHandoff();
				if (file)
					open(file, file.name, file.siblings);
			}
			break;
		}
		case 'error':
			alert(message.message);
			break;
		case 'edited':
			break;
		case 'saveSvg':
			download(new Blob([message.text], {type: 'image/svg+xml'}), current.name.replace(/\.\w+$/, '') + '.svg');
			break;
		case 'openImage': {
			// (a picture made from this one, a stereo pair: downloaded, as a PNG)
			const canvas = new OffscreenCanvas(message.width, message.height);
			canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(message.data), message.width, message.height), 0, 0);
			download(await canvas.convertToBlob({type: 'image/png'}), current.name.replace(/\.\w+$/, '') + message.suffix + '.png');
			break;
		}
		default:
			throw new Error(`'${message.command}' is not available on the web yet`);
	}
}

// An image as @isopodlabs/binary_bitmaps writes it, from the raw pixels (and layers) the page gives (as RawImage2 in BitmapViewer.tsx).
// With `sliced`, a texture's faces or slices (one above another) are each a layer of it, as a DDS keeps them; otherwise one tall picture.
function rawImage(bitmaps, raw, sliced = false) {
	const n			= raw.channels === 1 ? 1 : 4;
	const count		= sliced && raw.type && raw.type !== '2d' ? raw.depth : undefined, height = raw.height / (count ?? 1), size = raw.width * height * n;
	// (the picture's samples come as a typed array, a layer's as an ArrayBuffer of bytes: bytes, or floats (16 bits, or linear light); one
	// channel is grey)
	const samples	= raw.data instanceof Float32Array ? raw.data : ArrayBuffer.isView(raw.data) ? new Uint8Array(raw.data.buffer, raw.data.byteOffset, raw.data.byteLength) : new Uint8Array(raw.data);
	const array		= samples instanceof Float32Array ? Float32Array : undefined, linear = raw.values?.linear;
	// (measured values are given as they are, with their window, which a writer sees them through)
	const {measured, window, units} = raw.values ?? {};
	const planes	= data => ({[n === 4 ? 'RGBA' : measured ? 'V' : 'Y']: {width: raw.width, height, array, linear, window, units, getPixels: async () => data}});
	const image		= new bitmaps.LayerImage(raw.type ?? '2d', raw.width, height, count ? {} : planes(samples));
	const slices	= count && Array.from({length: count}, (_, i) => new bitmaps.LayerImage('2d', raw.width, height, planes(samples.subarray(i * size, (i + 1) * size))));
	const layers = raw.layers?.map(l => {
		const layer = rawImage(bitmaps, l);
		Object.assign(layer, {name: l.name, left: l.left, top: l.top, opacity: l.opacity, visible: l.visible, blendMode: l.blend, clipped: l.clipped, blocks: l.blocks, vectorMaskDensity: l.vectorMaskDensity, vectorMaskFeather: l.vectorMaskFeather});
		if (l.mask) {
			const {data, ...mask} = l.mask;
			layer.mask = {...mask, getPixels: async () => new Uint8Array(data)};
		}
		if (l.nearness) {
			const near = l.nearness;
			layer.nearness = {getPixels: async () => near};
		}
		return layer;
	});
	image.getLayer	= i => typeof i === 'number' ? layers?.[i] ?? slices?.[i] : undefined;
	image.depth		= count ?? layers?.length;
	image.channels	= raw.keptChannels?.map(({data, ...c}) => ({...c, getPixels: async (array = Uint8Array) => bitmaps.toArray({plane: 'A', width: raw.width, height: raw.height, pixels: data}, array).pixels}));
	return image;
}

// how an edited image is written, by file extension: a type the page's canvas can encode, or its raw pixels for the package to
// (every one by the package, which writes grey, 16 bits and linear light as each format can)
const saveFormats = {
	'.png': {format: 'PNG', mime: 'image/png'},	'.jpg': {format: 'JPEG', mime: 'image/jpeg'},	'.jpeg': {format: 'JPEG', mime: 'image/jpeg'},
	'.bmp': {format: 'BMP'},		'.gif': {format: 'GIF'},		'.dds': {format: 'DDS'},	'.psd': {format: 'PSD'},
	'.tga': {format: 'TGA'},		'.tif': {format: 'TIFF'},		'.tiff': {format: 'TIFF'},	'.webp': {format: 'WebP'},
	'.exr': {format: 'EXR'},		'.hdr': {format: 'HDR'},		'.pfm': {format: 'PFM'},
};
const extensionOf = name => name.slice(name.lastIndexOf('.')).toLowerCase();

// the dialog's choices of type (a type of the canvas's, or the package's own)
const saveTypes = [['.png', 'PNG'], ['.jpg', 'JPEG'], ['.webp', 'WebP'], ['.gif', 'GIF'], ['.bmp', 'BMP'], ['.tga', 'TGA'], ['.tif', 'TIFF'], ['.dds', 'DDS'], ['.psd', 'Photoshop'], ['.exr', 'OpenEXR'], ['.hdr', 'Radiance HDR'], ['.pfm', 'Portable float map']]
	.map(([ext, description]) => ({description, accept: {[saveFormats[ext].mime ?? 'application/octet-stream']: [ext, ...ext === '.jpg' ? ['.jpeg'] : ext === '.tif' ? ['.tiff'] : []]}}));

// the image as the format of an extension, or PNG when that can't be written
async function encode(ext) {
	const how = saveFormats[ext] ?? saveFormats['.png'];
	const bitmaps	= await import('@isopodlabs/binary_bitmaps');
	const raw		= await request({command: 'getTexture', type: 'image/x-rgba'});
	// (JPEG's second argument is its options; PSD's, a yielder, which the others ignore)
	const image		= raw && rawImage(bitmaps, raw, how.format === 'DDS');
	return image && new Blob([await (how.format === 'JPEG' ? bitmaps.JPEG.save(image) : bitmaps[how.format].save(image, progress()))]);
}

// Save: to the file the person chose, in the format its extension names (Save as… and the dialog's types choose it), or where there
// is no dialog in the format of the file it came from (PNG if that can't be written)
window.save = () => {
	const ext = extensionOf(current.name);
	return download(encode, current.name.replace(/\.\w+$/, '') + (saveFormats[ext] ? ext : '.png'), {types: saveTypes});
};
saveControls(window.save);
// Cmd/Ctrl+S saves; Cmd/Ctrl+Z and Shift+Cmd/Ctrl+Z (or Cmd/Ctrl+Y) are VS Code's undo and redo, which it sends the page as messages (not
// while a field, or text being edited, has the keys)
addEventListener('keydown', e => {
	const t = e.target;
	if (!(e.metaKey || e.ctrlKey) || t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName))
		return;
	const key = e.key.toLowerCase();
	if (key === 's') {
		e.preventDefault();
		window.save().catch(error => console.error(error));
	} else if (key === 'z' || key === 'y') {
		e.preventDefault();
		send({command: key === 'z' && !e.shiftKey ? 'undo' : 'redo'});
	}
});

installHost(command);

await import('../out/webview/bitmap/bitmap.js');
