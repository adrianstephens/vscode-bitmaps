// Fonts beyond the machine's: from the network on demand (Google's, the other open families Fontsource has, Fontshare's) -- the family lists,
// stylesheets, font files, and outlines of text in families the machine lacks -- kept in a store across sessions; and those of a folder of
// font files, given to a page as data. Needs the network (npx ts-node test/fontsources.ts).
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { allFonts, localFonts, fontStylesheets, fontData, glyphOutlines, setFontStore, addFontSource, makeFileFonts, fontFilesIn, fontsChanged } from '../src/fonts';

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

(async () => {
	// (a store of its own, as the extension's, so what is fetched is seen to be kept)
	const kept = fs.mkdtempSync(path.join(os.tmpdir(), 'fontstore-'));
	setFontStore({
		get:	key => fs.promises.readFile(path.join(kept, key)).then(b => new Uint8Array(b), () => undefined),
		set:	(key, bytes) => fs.promises.writeFile(path.join(kept, key), bytes),
	});

	const all = await allFonts();
	const of = (name: string) => all.filter(f => f.source.name === name);
	check(of('Google').length > 4000, `Google faces: ${of('Google').length}`);
	check(of('Fontsource').length > 200, `Fontsource faces: ${of('Fontsource').length}`);
	check(of('Google').every(f => !of('Fontsource').some(g => g.family === f.family)), 'no family is in both');
	check(all.filter(f => f.family === 'Pacifico').every(f => f.source.name === 'Google'), 'Pacifico is Google\'s');

	// Adwaita Mono has 400 and 700 in both slants; Bagnard only 400 upright
	const adwaita = all.filter(f => f.family === 'Adwaita Mono').map(f => f.subfamily);
	check(adwaita.join() === 'Regular,Bold,Italic,Bold Italic', `Adwaita Mono faces: ${adwaita}`);
	check(all.filter(f => f.family === 'Bagnard').map(f => f.subfamily).join() === 'Regular,Bold', 'Bagnard has no italic');

	const [roboto, arial, adwaitaSheet, bagnardSheet] = await fontStylesheets(['Roboto', 'Arial', 'Adwaita Mono', 'Bagnard']);
	check(!!roboto?.hrefs[0].startsWith('https://fonts.googleapis.com/css2?family=Roboto'), `Roboto sheet ${roboto?.hrefs}`);
	check(arial === undefined || all.find(f => f.family === 'Arial')?.source.byName === false, 'Arial needs no sheet (where the machine has it)');
	check(adwaitaSheet?.hrefs.length === 2 && JSON.stringify(adwaitaSheet.faces) === '[{"weight":400,"italic":false},{"weight":700,"italic":false},{"weight":400,"italic":true},{"weight":700,"italic":true}]', `Adwaita Mono sheets ${JSON.stringify(adwaitaSheet)}`);
	check(bagnardSheet?.hrefs.length === 1 && JSON.stringify(bagnardSheet.faces) === '[{"weight":400,"italic":false}]', `Bagnard sheet (its one face) ${JSON.stringify(bagnardSheet)}`);
	for (const sheet of [...adwaitaSheet!.hrefs, ...bagnardSheet!.hrefs]) {
		const css = await (await fetch(sheet)).text();
		const urls = [...css.matchAll(/url\(\.\/([^)]+\.woff2)\)/g)].map(m => new URL(m[1], sheet).href);
		check(urls.length > 0 && (await Promise.all(urls.map(u => fetch(u, {method: 'HEAD'})))).every(r => r.ok), `${sheet}: ${urls.length} woff2 files there`);
	}

	check(((await fontData('Pacifico', false, false, 'Hi'))?.byteLength ?? 0) > 0, 'Pacifico data');
	const regular = await fontData('Adwaita Mono', false, false, 'Hi'), boldItalic = await fontData('Adwaita Mono', true, true, 'Hi');
	check(!!regular && !!boldItalic && regular.byteLength !== boldItalic.byteLength, `Adwaita Mono data ${regular?.byteLength} / bold italic ${boldItalic?.byteLength}`);
	check(((await fontData('Bagnard', true, true, 'Hi'))?.byteLength ?? 0) > 0, 'Bagnard bold italic falls back to its one face');

	// Fontshare's: Satoshi has 300 to 900 in both slants; families Google has too are Google's
	check(of('Fontshare').length > 150, `Fontshare faces: ${of('Fontshare').length}`);
	check(all.filter(f => f.family === 'Poppins').every(f => f.source.name === 'Google'), 'Poppins (in both) is Google\'s');
	const [satoshi] = await fontStylesheets(['Satoshi']);
	check(satoshi?.hrefs.join() === 'https://api.fontshare.com/v2/css?f[]=satoshi@400,700,401,701&display=swap', `Satoshi sheet ${satoshi?.hrefs}`);
	const satoshiCss = await (await fetch(satoshi!.hrefs[0])).text();
	check((satoshiCss.match(/@font-face/g) ?? []).length === 4, 'its stylesheet declares the four faces');
	const satoshiBold = await fontData('Satoshi', true, false, 'Hi');
	check(!!satoshiBold && satoshiBold.byteLength !== (await fontData('Satoshi', false, false, 'Hi'))?.byteLength, `Satoshi bold data ${satoshiBold?.byteLength}`);

	for (const [font, family] of [['Pacifico-Regular', 'Pacifico'], ['AdwaitaMono-Bold', 'Adwaita Mono'], ['CooperHewitt-Regular', 'Cooper Hewitt'], ['Satoshi-Bold', 'Satoshi']]) {
		const r = await glyphOutlines([{font, family, bold: font.endsWith('Bold'), italic: false, size: 20, hscale: 1, vscale: 1, x: 0, y: 0, chars: [{ch: 'H', x: 0}, {ch: 'i', x: 12}]}]);
		check(r.curve.length > 0 && !r.missing, `${family} outlines: ${r.curve.length} points, missing ${r.missing}`);
	}

	// what was fetched is kept: the lists, and the whole files (not Google's, which are for their few characters)
	const stored = fs.readdirSync(kept);
	check(['fontsource.json', 'fontshare.json'].every(f => stored.includes(f)), `lists kept: ${stored.filter(f => f.endsWith('.json'))}`);
	check(stored.some(f => f.startsWith('fontsource_adwaita-mono')) && stored.some(f => f.startsWith('fontshare_satoshi')) && !stored.some(f => f.startsWith('google')), `fonts kept: ${stored.filter(f => !f.endsWith('.json')).length}`);

	// a folder of font files (a TrueType and a WOFF2), ahead of the others: Bagnard is the folder's now, not Fontsource's
	const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'fontfolder-'));
	fs.mkdirSync(path.join(folder, 'inner'));
	const bagnard = new Uint8Array((await fontData('Bagnard', false, false, 'Hi'))!);
	fs.writeFileSync(path.join(folder, 'inner', 'Bagnard.woff2'), bagnard);
	fs.writeFileSync(path.join(folder, 'Pacifico.ttf'), new Uint8Array((await fontData('Pacifico', false, false, 'Hi'))!));
	fs.writeFileSync(path.join(folder, 'notes.txt'), 'not a font');
	addFontSource(makeFileFonts('folder', false, () => fontFilesIn([folder])));

	const inFolder = (await allFonts()).filter(f => f.source.name === 'folder');
	check(inFolder.map(f => f.family).sort().join() === 'Bagnard,Pacifico', `the folder's fonts: ${inFolder.map(f => `${f.family} ${f.subfamily}`)}`);
	check((await allFonts()).filter(f => f.family === 'Bagnard').every(f => f.source.name === 'folder'), 'the folder\'s Bagnard hides Fontsource\'s');
	check((await localFonts()).some(f => f.family === 'Bagnard' && f.filePath?.endsWith('Bagnard.woff2')), 'they are local fonts (for findFont)');
	const [folderSheet] = await fontStylesheets(['Bagnard']);
	check(JSON.stringify(folderSheet) === '{"hrefs":[],"faces":[{"weight":400,"italic":false}]}', `a page is given it as data: ${JSON.stringify(folderSheet)}`);
	const folderData = await fontData('Bagnard', false, false, '');
	check(!!folderData && Buffer.from(folderData).equals(Buffer.from(bagnard)), 'its data is the file');
	const r = await glyphOutlines([{font: inFolder.find(f => f.family === 'Bagnard')!.postscript!, family: 'Bagnard', bold: false, italic: false, size: 20, hscale: 1, vscale: 1, x: 0, y: 0, chars: [{ch: 'H', x: 0}, {ch: 'i', x: 12}]}]);
	check(r.curve.length > 0 && !r.missing, `outlines from the folder's WOFF2: ${r.curve.length} points`);

	fs.unlinkSync(path.join(folder, 'Pacifico.ttf'));
	check((await allFonts()).some(f => f.source.name === 'folder' && f.family === 'Pacifico'), 'a font removed is still listed until fontsChanged');
	fontsChanged();
	check(!(await allFonts()).some(f => f.source.name === 'folder' && f.family === 'Pacifico'), 'and not after');
	check((await allFonts()).some(f => f.family === 'Pacifico' && f.source.name === 'Google'), 'Pacifico is Google\'s again');

	fs.rmSync(kept, {recursive: true});
	fs.rmSync(folder, {recursive: true});
	console.log(bad ? `${bad} failed` : 'all passed');
	process.exitCode = bad ? 1 : 0;
})();
