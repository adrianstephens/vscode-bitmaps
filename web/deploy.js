// Copies the web editors to a static web server's folder (node web/deploy.js <folder> [--no-build] [--index] [--models <dir>]):
// everything the pages load, in the layout their relative paths expect (web/, assets/, out/webview/, out/web/ and the packages they map
// in node_modules/@isopodlabs/, which are symlinks here and are copied as real folders). The pages then run from <folder>/web/index.html.
//   --no-build      do not build first (npm run build-link, node web/build.js)
//   --index         also write <folder>/index.html, which goes on to web/index.html (not by default: the folder may hold a site)
//   --models <dir>  also copy the style-transfer networks (vgg_normalised.pth, decoder.pth) in <dir> to <folder>/models, which a static
//                   host cannot fetch from GitHub for the page as web/serve.js does
// What is copied replaces what is there of web/, assets/, out/webview/, out/web/ and the packages; nothing else in <folder> is touched.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const args = process.argv.slice(2);
const flag = name => args.includes(name);
const option = name => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
const target = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--models');
if (!target) {
	console.error('usage: node web/deploy.js <folder> [--no-build] [--index] [--models <dir>]');
	process.exit(1);
}

const run = (command, commandArgs) => {
	const result = spawnSync(command, commandArgs, {cwd: root, stdio: 'inherit', shell: process.platform === 'win32'});
	if (result.status !== 0) {
		console.error(`web/deploy: ${command} ${commandArgs.join(' ')} failed (${result.status ?? result.signal})`);
		process.exit(1);
	}
};
if (!flag('--no-build')) {
	run('npm', ['run', 'build-link']);
	run('node', ['web/build.js']);
}

// not worth sending: type declarations and source maps (the bundles carry theirs inline), and the server's log
const wanted = name => !/\.(d\.ts|map)$/.test(name) && name !== 'serve.log';
let copied = 0;
function copy(from, to) {
	const real = fs.realpathSync(from);
	if (fs.statSync(real).isDirectory()) {
		fs.mkdirSync(to, {recursive: true});
		for (const name of fs.readdirSync(real))
			copy(path.join(from, name), path.join(to, name));
	} else if (wanted(path.basename(from))) {
		fs.mkdirSync(path.dirname(to), {recursive: true});
		fs.copyFileSync(real, to);
		copied++;
	}
}
// (a network share, SMB, renames a file that something still has open to .smbdelete…, which stays until it is closed and makes the folder
// 'not empty': removing again a moment later finds it gone)
const remove = dir => fs.rmSync(dir, {recursive: true, force: true, maxRetries: 10, retryDelay: 300});
const replace = (from, to) => {
	if (!fs.existsSync(from))
		throw new Error(`${path.relative(root, from)} is missing (build first)`);
	remove(to);
	copy(from, to);
};

// the packages the pages' import maps name, found there so that this list cannot fall behind them
const packages = new Set();
for (const page of fs.readdirSync(__dirname).filter(f => f.endsWith('.html')))
	for (const [, name] of fs.readFileSync(path.join(__dirname, page), 'utf8').matchAll(/node_modules\/@isopodlabs\/([\w.-]+)\//g))
		packages.add(name);

try {
	for (const dir of ['web', 'assets', 'out/webview', 'out/web'])
		replace(path.join(root, dir), path.join(target, dir));
	for (const name of packages) {
		const from = path.join(root, 'node_modules', '@isopodlabs', name), to = path.join(target, 'node_modules', '@isopodlabs', name);
		remove(to);
		for (const part of ['esm', 'dist', 'assets'])		// (what a page loads: the modules, and a stylesheet)
			if (fs.existsSync(path.join(from, part)))
				copy(path.join(from, part), path.join(to, part));
	}
	const models = option('--models');
	if (models) {
		for (const file of ['vgg_normalised.pth', 'decoder.pth'])
			copy(path.join(models, file), path.join(target, 'models', file));
	}
	if (flag('--index'))
		fs.writeFileSync(path.join(target, 'index.html'), '<!DOCTYPE html><meta charset="utf-8"><meta http-equiv="refresh" content="0; url=web/index.html"><a href="web/index.html">Editors</a>\n');
} catch (error) {
	console.error(`web/deploy: ${error.message ?? error}`);
	process.exit(1);
}
console.log(`web/deploy: ${copied} files (${[...packages].join(', ')}) to ${target}; open ${path.join(target, 'web', 'index.html')} from the site`);
