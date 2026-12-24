const {openPage} = require('./pagehost');
import * as fs from 'fs';

// A family the host gives the page as data (a workspace's fonts, which no stylesheet names), in headless Chrome (npx tsc -b first, then
// npx ts-node test/fontloadpage.ts): asked to load it, the page asks for each face's file and draws its text in it. The family's file here
// is Courier New's under a name no machine has, so its text being as wide for "iiii" as for "WWWW" says the file is what draws it.
const FAMILY = 'Workspace Test Mono';
const FILES: Record<string, string> = {
	'false': '/System/Library/Fonts/Supplemental/Courier New.ttf',
	'true':  '/System/Library/Fonts/Supplemental/Courier New Bold.ttf',
};

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

(async () => {
	const asked: string[] = [];
	const view = await openPage({
		modules: {t: 'bitmap/layers/layertext.js?internals'},
		host: (m: any, reply: (r: unknown) => void) => {
			if (m.command === 'loadFonts')
				reply(m.families.map((f: string) => f === FAMILY ? {hrefs: [], faces: [{weight: 400, italic: false}, {weight: 700, italic: false}]} : undefined));
			else if (m.command === 'fontData') {
				asked.push(`${m.family} ${m.bold} ${m.italic}`);
				reply(m.family === FAMILY ? new Uint8Array(fs.readFileSync(FILES[m.bold])) : undefined);
			}
		},
	});
	const r = await view.page.evaluate(async (family: string) => {
		const t = (globalThis as any).t, document = (globalThis as any).document;
		const fonts = () => [...document.fonts] as {family: string, weight: string, status: string}[];
		const before = fonts().some(f => f.family === family);
		await t.loadFamilies([family]);
		const c = document.createElement('canvas').getContext('2d');
		const width = (text: string, weight = 400) => { c.font = `${weight} 32px "${family}", sans-serif`; return c.measureText(text).width; };
		return {
			before,
			faces:	fonts().filter(f => f.family === family || f.family === `"${family}"`).map(f => `${f.weight} ${f.status}`),
			narrow:	width('iiii'), wide: width('WWWW'), boldNarrow: width('iiii', 700), boldWide: width('WWWW', 700),
		};
	}, FAMILY);
	check(!r.before, 'the family is not there before');
	check(asked.join() === `${FAMILY} false false,${FAMILY} true false`, `each face asked for as data: ${asked}`);
	check(r.faces.sort().join() === '400 loaded,700 loaded', `faces added: ${r.faces}`);
	check(Math.abs(r.narrow - r.wide) < 0.01 && r.narrow > 70, `text is drawn monospaced from the file: ${r.narrow.toFixed(1)} / ${r.wide.toFixed(1)}`);
	check(Math.abs(r.boldNarrow - r.boldWide) < 0.01, `and in bold: ${r.boldNarrow.toFixed(1)} / ${r.boldWide.toFixed(1)}`);
	await view.close();
	process.exit(bad ? 1 : 0);
})();
