// The .scad commands: a file opened in the mesh viewer beside its text (its 'scad.viewer' view, see MeshViewer.tsx, which draws it as
// its field or its solids and follows its text), its mesh made for saving, and its CSG tree written out.
import * as vscode from 'vscode';
import * as path from 'path';

import { files } from './extension';
import { parse } from './scad/parser';
import { evaluateCsg } from './scad/evaluate';
import { evaluate, solidsOf } from './scad/field';
import { localFonts } from './fonts';
import * as SDF from './scad/sdf';
import { float4 } from '@isopodlabs/maths/vector';
import { withProgress } from '@isopodlabs/vscode_utils/progress';

import { checkMesh, fillHoles, mesher, type Material, type Model } from '@isopodlabs/binary_meshes';
import { MeshViewerProvider } from './MeshViewer';

// the .scad file a command is for: the one it was given (from the title menu), or the active tab's
function scadFile(uri: vscode.Uri | undefined, what: string) {
	if (!uri) {
		const tab = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
		uri = tab instanceof vscode.TabInputCustom || tab instanceof vscode.TabInputText
			? tab.uri : vscode.window.activeTextEditor?.document.uri;
	}
	if (uri?.fsPath.endsWith('.scad'))
		return uri;
	vscode.window.showErrorMessage(`${what}: open a .scad file first.`);
}

export function scadCommands(context: vscode.ExtensionContext) {
	context.subscriptions.push(
		// the viewer is opened beside the text rather than instead of it, so the file stays editable; as a preview tab it is replaced by
		// the next file opened there rather than piling up
		vscode.commands.registerCommand('scad.openPreview', async (uri?: vscode.Uri) => {
			const target = uri ?? vscode.window.activeTextEditor?.document.uri;
			if (target)
				await vscode.commands.executeCommand('vscode.openWith', target, 'scad.viewer', {viewColumn: vscode.ViewColumn.Beside, preview: true, preserveFocus: true});
		}),
		vscode.commands.registerCommand('scad.openMesh', (uri?: vscode.Uri) => {
			uri = scadFile(uri, 'Mesh');
			if (uri)
				exportMesh(uri);
		}),
		vscode.commands.registerCommand('scad.exportCsg', (uri?: vscode.Uri) => {
			uri = scadFile(uri, 'Export CSG');
			if (uri)
				exportCsg(uri, vscode.Uri.file(uri.fsPath.substring(0, uri.fsPath.length - 5) + '.csg'));
		}),
	);
}

// The file's materials as a mesh file gives them: each colour (with its alpha), and the rest of what the viewer draws it
// with as properties, which a 3MF has no place for. The viewer's own grey is 'default', for what no color() reaches.
function meshMaterial(m: SDF.Material, i: number): Material {
	const hex = (v: number) => Math.round(Math.min(Math.max(v, 0), 1) * 255).toString(16).padStart(2, '0');
	return {
		name:		i === 0 ? 'default' : `#${hex(m.rgb.x)}${hex(m.rgb.y)}${hex(m.rgb.z)}`,
		color:		float4(m.rgb.x, m.rgb.y, m.rgb.z, m.opacity),
		properties:	{specular: m.specular, roughness: m.roughness, ior: m.ior, metallic: m.metallic},
	};
}

// The mesh of the file, opened in the mesh viewer as it is made, with the colours it has and the seams between them kept as
// edges. Nothing is written until it is saved from there, where the file name's extension is what chooses the format.
export async function exportMesh(target: vscode.Uri) {
	const format	= 'mesh';
	// what the file says now, saved or not -- the same text the preview draws
	const document = await vscode.workspace.openTextDocument(target);

	try {
		await localFonts();
		// a final export, not the live preview -- OpenSCAD's own $preview is false for this too
		const file		= await files.with(() => parse(document.getText(), target.fsPath, files));
		const result	= await files.with(() => evaluate(file, target.fsPath, files, {$preview: false}));
		const sdf		= result.sdf;
		const box		= sdf.bounds()!;

		if (!box)
			throw `nothing is drawn: no geometry reached the top level (check the conditions around it)`;

		const size		= box.max.sub(box.min);
		const longest	= Math.max(size.x, size.y, size.z);

		// How fine: how far the mesh may lie from the surface where it is not divided further. Flat faces are exact whatever it
		// is, and the cells at creases and thin features are a few times smaller than it, so what it costs is the length of the
		// curved and creased parts, not the area of the model.
		const choices = [
			{label: 'Draft', tolerance: 0.1, detail: 'quick, for a look'},
			{label: 'Standard', tolerance: 0.02, detail: 'a good default'},
			{label: 'Fine', tolerance: 0.005, detail: 'smooth curves; slower, and a larger file'},
		].map(c => ({...c, description: `within ${c.tolerance} mm`}));
		const picked = await vscode.window.showQuickPick(choices, {
			title: `Mesh -- ${size.x.toFixed(1)} x ${size.y.toFixed(1)} x ${size.z.toFixed(1)} mm`,
			placeHolder: 'How finely to mesh the model',
		});
		if (!picked)
			return;

		// next to the source, as OpenSCAD puts it, and replaced each time: it is an output of the file, not something to keep

		const started	= Date.now();
		// only a file with a color() (or a $ material) in it has anything to say about colour
		const palette	= sdf.materials();
		const materials	= palette.length > 1;
		const meshed	= await withProgress('Meshing', progress =>
			mesher.meshAdaptive(sdf, {
				materials,
				// the smallest cells, a few times the tolerance
				cells: Math.min(8192, Math.max(256, Math.ceil(longest / (picked.tolerance * 4)))),
				tolerance: picked.tolerance,
				progress,
			})
		);

		if (!meshed.faces.length)
			throw 'the model produced no surface. Try a finer setting.';

		// A cube holds one vertex, so where the surface passes through it twice (a filament, a sheet thinner than the cube, a
		// pinch) the mesh is left with holes and folds. Shut the holes; what is left is the folds.
		const openBefore = checkMesh(meshed).open;
		const mesh = await withProgress('Filling holes', progress => fillHoles(meshed, {progress})) as typeof meshed;

		// the materials the faces have, in the order of the palette, and no others
		const used = materials ? palette.map((_, i) => i).filter(i => mesh.faceMaterials!.includes(i)) : [];
		const index = new Map(used.map((m, k) => [m, k]));
		if (materials)
			mesh.faceMaterials = mesh.faceMaterials!.map(m => index.get(m) ?? -1);
		const fns = used.filter(i => palette[i].colorFn).length;
		const solids = solidsOf(mesh, sdf.root, path.basename(target.fsPath, '.scad'));
		const objects = solids.map(({name, mesh}) => ({name, mesh, children: [], metadata: {}, properties: {}}));
		const model: Model = {
			unit:		'mm',
			metadata:	{},
			materials:	used.map(i => meshMaterial(palette[i], i)),
			textures:	[],
			objects,
			build:		objects.map(object => ({object})),
			extras:		{},
		};
		let extra = used.length ? ` in ${used.length} material${used.length > 1 ? 's' : ''}` : '';
		if (solids.length > 1)
			extra += `, as ${solids.length} objects (${solids.map(s => s.name).join(', ')})`;
		if (fns)
			extra += ` (${fns > 1 ? `${fns} colours that are` : 'a colour that is'} a function of the point, as one colour each)`;

		// (shown beside the source, as an unsaved .stl until it is given a name)
		await MeshViewerProvider.open(path.basename(target.fsPath, '.scad'), model);

		const stats		= checkMesh(mesh);
		const filled	= openBefore - stats.open;
		const seconds	= ((Date.now() - started) / 1000).toFixed(1);
		const problems	= [
			stats.open			? `${stats.open} open edges` : '',
			stats.nonManifold	? `${stats.nonManifold} non-manifold edges` : '',
			stats.inconsistent	? `${stats.inconsistent} flipped edges` : '',
		].filter(Boolean);

		const summary = `Meshed ${stats.triangles.toLocaleString()} triangles${extra} (within ${picked.tolerance} mm, ${seconds} s${filled > 0 ? `; ${filled.toLocaleString()} open edges filled` : ''}); Save As to write it`;
		// a wall or gap thinner than the finest cell passes between its corners, and is left out rather than drawn wrong
		const thin = mesh.thin ? ` ${mesh.thin.toLocaleString()} of the finest cells (${mesh.cell.toPrecision(2)} mm) hold a wall or gap thinner than they are, which the mesh leaves out; a finer setting would keep it.` : '';
		if (problems.length)
			vscode.window.showWarningMessage(`${summary}. The surface is not perfectly closed (${problems.join(', ')}); most slicers repair this, but check the preview.${thin}`);
		else if (thin)
			vscode.window.showWarningMessage(`${summary}. Closed surface, volume ${stats.volume.toFixed(1)} mm³.${thin}`);
		else
			vscode.window.showInformationMessage(`${summary}. Closed surface, volume ${stats.volume.toFixed(1)} mm³.`);

	} catch (error: any) {
		if (error instanceof vscode.CancellationError)
			return;
		if (error instanceof mesher.TooFine)
			vscode.window.showErrorMessage(`Mesh: this model is too detailed to mesh that finely (${error.message}). Try a coarser setting.`);
		else
			vscode.window.showErrorMessage(`Mesh: ${error?.message ?? error}`);
	}
}

export async function exportCsg(target: vscode.Uri, destination: vscode.Uri) {
	try {
		const document	= await vscode.workspace.openTextDocument(target);
		const result	= await files.with(() => evaluateCsg(document.getText(), target.fsPath, files));
		await vscode.workspace.fs.writeFile(destination, Buffer.from(result.csg, 'utf8'));
		await vscode.commands.executeCommand('vscode.open', destination, {viewColumn: vscode.ViewColumn.Beside, preview: false});
		if (result.warnings.length)
			vscode.window.showWarningMessage(`Exported ${path.basename(destination.fsPath)}, with: ${result.warnings.join('; ')}`);
		else
			vscode.window.showInformationMessage(`Exported ${path.basename(destination.fsPath)}`);
	} catch (error: any) {
		vscode.window.showErrorMessage(`Export CSG: ${error?.message ?? error}`);
	}
}
