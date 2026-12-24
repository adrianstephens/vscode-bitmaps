// include<> splices a file's definitions in where it stands, and the parser's warnings (a missing include, a reassignment)
// come back with the run's others rather than on the console, so a run the file reader throws away says nothing
//   npx tsc -b; npx ts-node -T test/scadinclude.ts
const fs = require('fs');
const os = require('os');
const path = require('path');
const { evaluateCsg } = require('../out/src/scad/evaluate.js');
const { FileReader } = require('../out/src/filereader.js');

let bad = 0;
function check(ok: boolean, msg: string) {
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`);
	bad += +!ok;
}

(async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scadinclude-'));
	fs.writeFileSync(path.join(dir, 'lib.scad'), 'size = 3;\nmodule box() cube(size);\n');
	const printed: string[] = [], warn = console.warn;
	console.warn = (...args: any[]) => printed.push(args.join(' '));
	const files = new FileReader(), run = (code: string) => files.with(() => evaluateCsg(code, path.join(dir, 'main.scad'), files));

	const included = await run('include <lib.scad>\nbox();\ncube(size + 1);\n');
	check(/cube\(size = \[3, 3, 3\]/.test(included.csg) && /cube\(size = \[4, 4, 4\]/.test(included.csg) && !included.warnings.length,
		`an included module and variable: ${included.csg.trim().replace(/\n\s*/g, ' ')}; ${included.warnings.join('; ')}`);

	const missing = await run('use <nowhere.scad>\ninclude <neither.scad>\na = 1;\na = 2;\ncube(a);\n');
	const said = (word: string) => missing.warnings.filter((w: string) => w.includes(word)).length;
	check(said('nowhere.scad') === 1 && said('neither.scad') === 1 && said('reassignment of variable a') === 1 && /cube\(size = \[2, 2, 2\]/.test(missing.csg),
		`missing files and a reassignment, each said once: ${missing.warnings.join('; ')}`);
	console.warn = warn;
	check(!printed.length, `nothing printed: ${printed.join('; ')}`);
	fs.rmSync(dir, {recursive: true});

	console.log(bad ? `${bad} failed` : 'all passed');
	process.exitCode = bad ? 1 : 0;
})();
