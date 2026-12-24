// Stands in for the extension on a plain web page, for the mesh viewer (see bitmap-host.js): a mesh opened by picker, drop, paste or ?src=url is read
// here by src/meshmodel.ts (bundled for the browser by web/build.js), and the page is given what it draws and what it asks to be simplified to.
// Other files dropped with it are the files it names (an OBJ's .mtl, the images of its textures). Save writes the mesh as simplified, in the
// format chosen beside it.
import {send, download, installHost, digitAtlas, openers, takeHandoff, shaderText} from './common.js';

const $ = id => document.getElementById(id);
const formats = ['.stl', '.obj', '.ply', '.glb', '.gltf', '.3mf'];
const meshExtensions = /\.(stl|off|obj|ply|amf|3mf|gltf|glb|dxf|dwg|gcode)$/i;

// the slicer's settings the menu has changed, kept between visits as the extension keeps them in VS Code's settings (bitmaps.slice)
const sliceSaved = () => { try { return JSON.parse(localStorage.getItem('mesh-slice') ?? '{}'); } catch { return {}; } };
const sliceSettings = () => bundle.overrideSliceSettings(bundle.defaultSliceSettings(), key => sliceSaved()[key]);
let sliced;			// the G-code program shown, when it is a slice of the mesh rather than the file (written as text only to save)
let slicePart;		// the mesh last sliced, with the slicer's work on it, while the model and its tolerance are as they were
let bundle, meshes, name = 'model.stl', ext = '.stl';
let named = new Map();			// the other files, by name

$('mesh-format').replaceChildren(...formats.map(f => new Option(f.slice(1).toUpperCase(), f)));

async function open(files) {
	const list = [...files], main = list.find(f => meshExtensions.test(f.name));
	if (!main) {
		welcome.message(`${list[0]?.name ?? 'that'}: not a mesh format this reads`);
		return;
	}
	try {
		bundle ??= await import('../out/web/mesh.js');
		named = new Map(list.filter(f => f !== main).map(f => [f.name.toLowerCase(), f]));
		const next = new bundle.MeshModel();
		ext = main.name.slice(main.name.lastIndexOf('.')).toLowerCase();
		await next.read(new Uint8Array(await main.arrayBuffer()), ext, async file => {
			const f = named.get(file.split(/[\\/]/).pop().toLowerCase());
			return f && new Uint8Array(await f.arrayBuffer());
		});
		meshes = next;
		sliced = undefined;
		name = main.name;
		$('mesh-name').textContent = name;
		$('mesh-format').value = formats.includes(ext) ? ext : '.stl';
		welcome.remove();
		send({command: 'model', ...await bundle.renderData(meshes.model, ext)});
	} catch (error) {
		console.error(error);
		if (meshes)
			send({command: 'error', message: `${main.name}: ${error?.message ?? error}`});
		else
			welcome.message(`${main.name}: ${error?.message ?? error}`);
	}
}
const welcome = openers('Drop a mesh here (and the files it names), paste one, or', 'Open mesh…', '.stl,.off,.obj,.ply,.amf,.3mf,.gltf,.glb,.dxf,.dwg,.mtl,image/*', file => open([file]), file => meshExtensions.test(file.name));

// dropping more than one file: the mesh and what it names
addEventListener('drop', e => {
	const files = [...(e.dataTransfer?.files ?? [])];
	if (files.length > 1) {
		e.stopImmediatePropagation();
		open(files);
	}
}, true);
$('mesh-open').onclick = () => Object.assign(document.createElement('input'), {type: 'file', multiple: true, onchange: e => open(e.target.files)}).click();

const shaders = async () => {
	const [vert, frag, beadVert, beadFrag, solidVert, solidFrag, floorVert, floorFrag] = await Promise.all(['mesh.vert', 'mesh.frag', 'bead.vert', 'bead.frag', 'solid.vert', 'solid.frag', 'sdf.vert', 'meshfloor.frag'].map(shaderText));
	return {vert, frag, beadVert, beadFrag, solidVert, solidFrag, floorVert, floorFrag};
};

// The mesh sliced and shown as G-code. Slicing cannot be stopped part way, so a request during one is sliced once it is done.
let slicing, sliceAgain = false, resliceTimer;
function sliceNow() {
	if (slicing) {
		sliceAgain = true;
		return;
	}
	slicing = (async () => {
		do {
			sliceAgain = false;
			const source = meshes;
			try {
				if (slicePart?.model !== source.model || slicePart.tolerance !== source.tolerance)
					slicePart = {model: source.model, tolerance: source.tolerance, mesh: await source.mesh(), cache: new bundle.SliceCache()};
				const program = await bundle.sliceToGcode(name, slicePart.mesh, sliceSettings(), bundle.defaultPrinterSettings(), slicePart.cache);
				if (meshes !== source)		// another file was opened meanwhile
					break;
				sliced = program;
				send({command: 'model', ...await bundle.renderData(program.model(), '.gcode')});
			} catch (error) {
				send({command: 'error', message: `Slice: ${error?.message ?? error}`});
			}
		} while (sliceAgain);
		slicing = undefined;
	})();
}
function resliceSoon() {
	clearTimeout(resliceTimer);
	resliceTimer = setTimeout(sliceNow, 300);
}

async function command(message, progress) {
	switch (message.command) {
		case 'ready': {
			const src = new URLSearchParams(location.search).get('src');
			if (src)
				open([Object.assign(await (await fetch(src)).blob(), {name: src.split('/').pop()})]);
			else if (location.search.includes('handoff')) {
				const file = await takeHandoff();
				if (file)
					open([file]);
			}
			break;
		}
		case 'getShaders':
			return message.type === 'glass' ? {vert: await shaderText('glass.vert'), frag: await shaderText('glass.frag')} : message.type === 'xrdepth' ? {frag: await shaderText('xrdepth.frag')} : shaders();
		case 'getGlyphs':
			return digitAtlas();
		case 'simplify': {
			const current = meshes?.model;
			const result = await meshes?.simplify(message.maxError, progress) ?? [];
			if (meshes?.model === current)
				meshes.tolerance = message.maxError;
			return result;
		}
		case 'getSlice':
			return bundle && meshes && ext !== '.gcode' && ext !== '.bgcode' ? bundle.sliceMenuValues(sliceSettings()) : null;
		case 'setSlice':
			localStorage.setItem('mesh-slice', JSON.stringify({...sliceSaved(), [message.key]: message.value}));
			if (sliced)			// the slice shown is made again, a moment after the last change
				resliceSoon();
			return bundle.sliceMenuValues(sliceSettings());
		case 'sliceNow':
			sliceNow();
			break;
		case 'toBed': {		// moved to stand in the middle of the printer's bed (sliced again, if a slice is shown)
			const {bed} = bundle.defaultPrinterSettings(), offset = meshes && bundle.onBed(meshes.objects().map(o => o.box), bed.x / 2, bed.y / 2);
			if (offset) {
				meshes.move(offset);
				if (sliced)
					sliceNow();
				else
					send({command: 'model', ...await bundle.renderData(meshes.model, ext)});
			}
			break;
		}
		case 'error':
			console.error(message.message);
			break;
	}
}

installHost(command);

async function save() {
	if (sliced) {			// a slice is saved as the G-code it is
		download(new Blob([bundle.GCode.write(sliced)]), name.replace(/\.\w+$/, '') + '.gcode', {pick: false});
		return;
	}
	if (!meshes)
		return;
	const format = $('mesh-format').value, base = name.replace(/\.\w+$/, '');
	try {
		const {main, mtl} = await meshes.encode(base + format);
		download(new Blob([main]), base + format, {pick: false});
		if (mtl)
			download(new Blob([mtl]), base + '.mtl', {pick: false});
	} catch (error) {
		send({command: 'error', message: `${error?.message ?? error}`});
	}
}
$('mesh-save').onclick = save;
addEventListener('keydown', e => {
	if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
		e.preventDefault();
		save();
	}
});

await import('../out/webview/meshEditor.js');
