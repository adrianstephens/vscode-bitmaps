import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as assert from 'assert';
const Module = require('module');

// The extensions packaged from this source (packaging/variants.json), each laid out in a folder of its own as its .vsix would be --
// the files its manifest names, and nothing else, so that anything its code needs but the manifest leaves out cannot be found -- and
// activated, with the vscode API stood in for. Each registers its own editors, the commands its manifest has and no others (two
// installed extensions cannot both register a command), and only the SVG and font editors' variant the file system of their images.
// (npx tsc -b first, then: TS_NODE_TRANSPILE_ONLY=1 npx ts-node test/variants.ts)

const ROOT = path.join(__dirname, '..');
const {config, variantManifest} = require('../packaging/package.js');

let recorded: {commands: string[], editors: string[], schemes: string[]};

// a stand-in for anything: callable, constructible, and with every property
function anything(): any {
	const f = function () {};
	return new Proxy(f, {
		get: (_, p) => p === 'then' ? undefined : p === Symbol.iterator ? [][Symbol.iterator] : p === Symbol.toPrimitive ? () => '' : anything(),
		apply: () => anything(),
		construct: () => anything(),
	});
}
const disposable = {dispose() {}};
const vscode = new Proxy({
	commands:	{registerCommand: (id: string) => (recorded.commands.push(id), disposable), executeCommand: async () => undefined},
	window:		new Proxy({registerCustomEditorProvider: (viewType: string) => (recorded.editors.push(viewType), disposable)}, {get: (t: any, p) => t[p] ?? anything()}),
	workspace:	new Proxy({registerFileSystemProvider: (scheme: string) => (recorded.schemes.push(scheme), disposable)}, {get: (t: any, p) => t[p] ?? anything()}),
}, {get: (t: any, p) => t[p] ?? anything()});

const origLoad = Module._load;
Module._load = function (request: string, ...rest: unknown[]) {
	return request === 'vscode' ? vscode : origLoad.call(this, request, ...rest);
};

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'variants-'));
const registered: Record<string, string[]> = {};
try {
	for (const key of Object.keys(config.variants)) {
		const {manifest, problems} = variantManifest(key);
		assert.deepStrictEqual(problems, [], `${key}: ${problems.join('; ')}`);

		// the extension as installed: what the manifest names, and nothing else
		const dir = path.join(temp, key);
		for (const file of manifest.files as string[])
			fs.cpSync(path.join(ROOT, file), path.join(dir, file), {recursive: true, dereference: true});
		fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest));

		recorded = {commands: [], editors: [], schemes: []};
		const {activate} = require(path.join(dir, manifest.main));
		activate({
			extension:			{packageJSON: manifest},
			subscriptions:		[],
			extensionUri:		anything(),
			globalStorageUri:	anything(),
		});

		const editors	= manifest.contributes.customEditors.map((e: {viewType: string}) => e.viewType).sort();
		const commands	= manifest.contributes.commands.map((c: {command: string}) => c.command).sort();
		assert.deepStrictEqual(recorded.editors.sort(), editors, `${key}: the editors registered`);
		assert.deepStrictEqual([...new Set(recorded.commands)].sort(), commands, `${key}: the commands registered`);
		assert.strictEqual(recorded.commands.length, new Set(recorded.commands).size, `${key}: a command registered twice`);
		assert.deepStrictEqual(recorded.schemes, editors.includes('svg.viewer') || editors.includes('font.viewer') ? ['embedded-image'] : [], `${key}: file systems registered`);
		registered[key] = recorded.commands;
		console.log(`${key}: ${manifest.files.length} files; activated with ${editors.join(', ')} and ${commands.length} commands`);
	}

	// the variants, installed together, do not register the same command
	const all = Object.values(registered).flat();
	assert.strictEqual(all.length, new Set(all).size, `a command in more than one variant: ${all.filter((c, i) => all.indexOf(c) !== i).join(', ')}`);

	// the whole of it (the root package.json, as run in development) has them all
	const root = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
	recorded = {commands: [], editors: [], schemes: []};
	require(path.join(ROOT, root.main)).activate({extension: {packageJSON: root}, subscriptions: [], extensionUri: anything(), globalStorageUri: anything()});
	assert.deepStrictEqual(recorded.editors.sort(), root.contributes.customEditors.map((e: {viewType: string}) => e.viewType).sort(), 'root: the editors registered');
	assert.deepStrictEqual(recorded.commands.sort(), root.contributes.commands.map((c: {command: string}) => c.command).sort(), 'root: the commands registered');
	assert.deepStrictEqual(recorded.schemes, ['embedded-image'], 'root: file systems registered');
	console.log('ok');
} finally {
	fs.rmSync(temp, {recursive: true, force: true});
}
