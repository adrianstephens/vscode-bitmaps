// Packages the extensions of variants.json from this one source: node packaging/package.js [variant... | pack] [--no-build]
//
// Each variant's manifest is the root package.json cut down to its editors, commands and settings, with "files" naming what its code
// reaches -- followed from extension.js, its editors' modules (as extension.tsx loads them) and their pages (through the import map
// webviewPage writes) -- so the other variants' code, and outputs whose sources have gone, stay out. vsce packages each with
// --manifest (the fork's, github/vscode-vsce, until upstream has it), so package.json itself is never changed.
'use strict';
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const {builtinModules} = require('module');

const ROOT		= path.join(__dirname, '..');
const OUT		= path.join(ROOT, 'out', 'packaging');
const config	= JSON.parse(fs.readFileSync(path.join(__dirname, 'variants.json'), 'utf8'));
const root		= JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const extension	= fs.readFileSync(path.join(ROOT, 'src', 'extension.tsx'), 'utf8');

const rel = file => path.relative(ROOT, file).split(path.sep).join('/');

// the editors' host modules, by viewType, as extension.tsx loads them
const editorModules = Object.fromEntries([...extension.matchAll(/'([\w.]+)':\s*context => (?:new )?\(require\('\.\/(\w+)'\)/g)].map(m => [m[1], `out/src/${m[2]}.js`]));

// the pages' import map, as webviewPage writes it
const importMap = Object.fromEntries([...extension.matchAll(/"(@isopodlabs\/[^"]+)":\s*assets\.uri\('([^']+)'\)/g)].map(m => [m[1], m[2]]));

// the packages' real folders (they may be npm-linked), and where they are in the extension
const packageDirs = new Map(fs.readdirSync(path.join(ROOT, 'node_modules', '@isopodlabs')).map(name =>
	[fs.realpathSync(path.join(ROOT, 'node_modules', '@isopodlabs', name)), `node_modules/@isopodlabs/${name}`]));

/** Where a real file is in the extension, or undefined if it is not in it */
function packaged(file) {
	for (const [dir, at] of packageDirs) {
		if (file.startsWith(dir + path.sep))
			return at + '/' + path.relative(dir, file).split(path.sep).join('/');
	}
	const at = rel(file);
	if (!at.startsWith('..'))
		return at;
}

const isBuiltin = spec => spec === 'vscode' || builtinModules.includes(spec.replace(/^node:/, ''));

// what an extension module requires or resolves (CommonJS: out/src and the packages' dist; a script it runs in a process of its own), and
// the pages it names
const requires	= text => [...text.matchAll(/\brequire(?:\.resolve)?\(\s*["']([^"']+)["']\s*\)/g)].map(m => m[1]);
const pagesOf	= text => [...text.matchAll(/["'](out\/webview\/[\w/]+\.js)["']/g)].map(m => m[1]);
// what a page module imports (ES modules: out/webview and the packages' esm)
const imports	= text => [
	...[...text.matchAll(/^\s*(?:import|export)\s+[\w\s{},*$]*?\bfrom\s*["']([^"']+)["']/gm)].map(m => m[1]),
	...[...text.matchAll(/^\s*import\s*["']([^"']+)["']/gm)].map(m => m[1]),
	...[...text.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)].map(m => m[1]),
];

/** The files a variant's code reaches, and what is wrong with them */
function reach(editors) {
	const mine		= new Set(editors.map(e => editorModules[e]));
	const others	= new Set(Object.values(editorModules).filter(m => !mine.has(m)));
	const files		= new Set();
	const problems	= [];

	const visit = (file, page, from) => {
		const at = packaged(file);
		if (!at)
			return problems.push(`${from} reaches ${file}, which is not in the extension`);
		if (files.has(at))
			return;
		files.add(at);
		// a package's package.json is how node finds its files (main, exports)
		const pkg = /^node_modules\/@isopodlabs\/[^/]+\//.exec(at);
		if (pkg)
			files.add(pkg[0] + 'package.json');
		if (!file.endsWith('.js'))
			return;
		const text = fs.readFileSync(file, 'utf8');

		if (!page) {
			for (const spec of requires(text)) {
				if (isBuiltin(spec))
					continue;
				let target;
				try {
					target = fs.realpathSync(require.resolve(spec, {paths: [path.dirname(file)]}));
				} catch {
					problems.push(`${at}: cannot find ${spec}`);
					continue;
				}
				// extension.js loads only the editors in the manifest; anything else reaching another variant's editor is a problem
				if (others.has(packaged(target))) {
					if (at !== 'out/src/extension.js')
						problems.push(`${at} needs ${packaged(target)}, an editor of another variant`);
					continue;
				}
				visit(target, false, at);
			}
			for (const name of pagesOf(text))
				visit(path.join(ROOT, name), true, at);

		} else {
			for (const spec of imports(text)) {
				let target;
				if (spec.startsWith('.')) {
					target = path.resolve(path.dirname(file), spec);
				} else {
					const key = Object.keys(importMap).find(k => k.endsWith('/') ? spec.startsWith(k) : spec === k);
					if (!key) {
						problems.push(`${at} imports ${spec}, which the pages' import map (webviewPage in extension.tsx) does not have`);
						continue;
					}
					target = path.join(ROOT, importMap[key] + (key.endsWith('/') ? spec.slice(key.length) : ''));
				}
				if (!fs.existsSync(target)) {
					problems.push(`${at} imports ${spec}, which is not there (${rel(target)})`);
					continue;
				}
				visit(fs.realpathSync(target), true, at);
			}
		}
	};

	for (const editor of editors) {
		if (!editorModules[editor])
			problems.push(`extension.tsx does not load ${editor}`);
	}
	for (const file of ['out/src/extension.js', ...mine])
		visit(path.join(ROOT, file), false, 'variants.json');
	return {files, problems};
}

const startsWithAny = (prefixes, name) => prefixes.some(p => p.endsWith('.') ? name.startsWith(p) : name === p);

/** A variant's manifest, and what is wrong with it */
function variantManifest(key) {
	const variant	= config.variants[key];
	const manifest	= structuredClone(root);
	Object.assign(manifest, {name: variant.name, displayName: variant.displayName, description: variant.description});

	const contributes	= manifest.contributes;
	const ours			= command => startsWithAny(variant.commands, command);
	const settings		= [...config.common.settings, ...variant.settings];
	contributes.customEditors	= contributes.customEditors.filter(e => variant.editors.includes(e.viewType));
	contributes.commands		= contributes.commands.filter(c => ours(c.command));
	for (const [where, items] of Object.entries(contributes.menus)) {
		contributes.menus[where] = items.filter(i => ours(i.command));
		if (!contributes.menus[where].length)
			delete contributes.menus[where];
	}
	contributes.configuration.properties = Object.fromEntries(Object.entries(contributes.configuration.properties).filter(([name]) => startsWithAny(settings, name)));

	const {files, problems} = reach(variant.editors);
	manifest.files = [...config.common.files, ...[...files].sort()];
	return {manifest, problems};
}

/** The extension pack's manifest: the variants, and no code */
function packManifest() {
	const {name, displayName, description} = config.pack;
	const {version, publisher, license, icon, repository, homepage, bugs, engines} = root;
	return {
		name, displayName, description, version, publisher, license, icon, repository, homepage, bugs, engines,
		categories:		['Extension Packs'],
		extensionPack:	Object.values(config.variants).map(v => `${publisher}.${v.name}`),
		files:			['LICENSE.txt', icon],
	};
}

/** What the root manifest has that no variant does */
function unclaimed() {
	const variants	= Object.values(config.variants);
	const settings	= [...config.common.settings, ...variants.flatMap(v => v.settings)];
	return [
		...root.contributes.customEditors.filter(e => !variants.some(v => v.editors.includes(e.viewType))).map(e => `editor ${e.viewType}`),
		...root.contributes.commands.filter(c => !variants.some(v => startsWithAny(v.commands, c.command))).map(c => `command ${c.command}`),
		...Object.keys(root.contributes.configuration.properties).filter(name => !startsWithAny(settings, name)).map(name => `setting ${name}`),
	];
}

module.exports = {config, variantManifest, packManifest, unclaimed};

if (require.main === module) {
	const args	= process.argv.slice(2);
	const names	= args.filter(a => !a.startsWith('--'));
	const keys	= names.length ? names : [...Object.keys(config.variants), 'pack'];

	for (const key of keys) {
		if (key !== 'pack' && !config.variants[key])
			throw new Error(`no variant ${key} (there are ${Object.keys(config.variants).join(', ')} and pack)`);
	}
	if (!args.includes('--no-build'))
		cp.execSync('npx tsc -b .', {cwd: ROOT, stdio: 'inherit'});

	for (const missing of unclaimed())
		console.warn(`warning: no variant has the ${missing}`);

	fs.mkdirSync(OUT, {recursive: true});
	for (const key of keys) {
		const {manifest, problems} = key === 'pack' ? {manifest: packManifest(), problems: []} : variantManifest(key);
		if (problems.length) {
			console.error(`${key}:\n  ${problems.join('\n  ')}`);
			process.exitCode = 1;
			continue;
		}
		const file		= path.join(OUT, `${key}.json`);
		const readme	= path.join(__dirname, `${key}.md`);
		fs.writeFileSync(file, JSON.stringify(manifest, null, '\t') + '\n');
		cp.execFileSync('vsce', [
			'package', '--manifest', rel(file), '-o', rel(path.join(OUT, `${manifest.name}-${manifest.version}.vsix`)),
			...fs.existsSync(readme) ? ['--readme-path', rel(readme)] : [],
		], {cwd: ROOT, stdio: 'inherit'});
	}
}
