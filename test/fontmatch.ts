const {openPage} = require('./pagehost');

// Finding the font of a text layer's pixels, in headless Chrome (npx tsc -b first, then npx ts-node test/fontmatch.ts): text set in
// each of a few faces is the layer's pixels, and the same text (said to be in Arial) is matched against the fonts the machine has: the
// face it was set in should be the first the search lists.
const FACES: [family: string, postscript: string][] = [['Times New Roman', 'TimesNewRomanPSMT'], ['Courier New', 'CourierNewPSMT'], ['Georgia', 'Georgia'], ['Impact', 'Impact'], ['Verdana', 'Verdana']];
const CANDIDATES = ['Arial', 'Times New Roman', 'Courier New', 'Georgia', 'Impact', 'Verdana', 'Trebuchet MS', 'Comic Sans MS', 'Palatino', 'Helvetica'];
// (listed, but none the page can draw the text in: drawn in another font in its place, it is not to be compared as that)
const UNDRAWABLE = ['No Such Font', 'Noto Sans Vai'];

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

(async () => {
	const view = await openPage({
		modules: {t: 'bitmap/layers/layertext.js?internals'}, programs: true,
		host: (m: any, reply: (r: unknown) => void) => {
			if (m.command === 'installedFonts')
				reply([...CANDIDATES, ...UNDRAWABLE].map(family => ({family, style: 'Regular', postscript: family.replace(/ /g, '') + '-Regular'})));
			else if (m.command === 'fontData')
				reply(undefined);		// (all are the machine's: drawn by name)
		},
	});
	for (const [family, postscript] of FACES) {
		const ranked: string[] = await view.page.evaluate(async (postscript: string) => {
			const t = (globalThis as any).t;
			const blocks = t.newTextLayer('t', 'Hamburgefonstiv', {x: 20, y: 70}, 48).blocks;
			const spec = t.readText(blocks);
			spec.runs[0].style.font = postscript;
			const target = t.renderText(spec, t.layoutText(spec));
			spec.runs[0].style.font = 'ArialMT';		// (as a file whose font is not here would say)
			let last: string[] = [];
			const copy = {...spec, runs: spec.runs.map((r: any) => ({...r, style: {...r.style}}))};
			await t.matchFonts(copy, target, (families: string[]) => { last = families; }, () => false);
			return last;
		}, postscript);
		check(ranked[0] === family, `${family}: ${ranked.slice(0, 3).join(', ')}`);
		check(ranked.length === CANDIDATES.length && !ranked.some(f => UNDRAWABLE.includes(f)), `none is a font the text cannot be drawn in (${ranked.length})`);
	}
	await view.close();
	process.exit(bad ? 1 : 0);
})();
