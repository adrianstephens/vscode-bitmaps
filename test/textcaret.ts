const {openPage, pause} = require('./pagehost');
import { choose as chooseItem } from './menuitems';

// The text editor's caret and selection drawn where the text is, warped as it is (textedit.ts drawMarks), and a press in the text box placed on the
// text as it is drawn (indexAt). Run: npx tsc -b, then TS_NODE_TRANSPILE_ONLY=1 npx ts-node test/textcaret.ts

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

const W = 700, H = 500;

(async () => {
	const problems: string[] = [];
	let ready!: () => void;
	const readyP = new Promise<void>(r => ready = r);
	const view = await openPage({
		script: 'bitmap/bitmap.js', width: W, height: H, bitmap: true,
		problems: (m: string) => m.includes('HALF_FLOAT') || m.includes('willReadFrequently') || problems.push(m),
		host: (m: any) => { if (m.command === 'ready') ready(); },
	});
	await readyP;
	const {page, send} = view;

	const W0 = 300, H0 = 160;
	const white = new Uint8ClampedArray(W0 * H0 * 4).fill(255);
	await send({command: 'load', image: {data: white, width: W0, height: H0,
		layers: [{name: 'back', left: 0, top: 0, width: W0, height: H0, opacity: 1, visible: true, blend: 'norm', data: white}]}});
	await pause(700);
	const choose = (ids: string[]) => chooseItem(page, ids);
	await choose(['Layer', 'New text layer']);
	await pause(400);
	await page.keyboard.type('Warped words');		// (the new layer's text is all selected)
	await pause(300);

	// the caret's points (in the window), and the selection's
	const marks = () => page.evaluate(() => {
		const pts = (d: string) => (d.match(/-?[\d.]+/g) ?? []).map(Number).reduce((a: number[][], v: number, i: number) => (i % 2 ? a[a.length - 1].push(v) : a.push([v]), a), []);
		const host = document.querySelector('.textedit-host')!.getBoundingClientRect(), [chosen, caret] = document.querySelectorAll('.textedit-marks path');
		const at = (p: number[]) => ({x: p[0] + host.left, y: p[1] + host.top});
		return {caret: pts(caret.getAttribute('d') ?? '').map(at), chosen: pts(chosen.getAttribute('d') ?? '').map(at)};
	});
	const field = () => page.$eval('.textedit-input', (e: HTMLTextAreaElement) => ({start: e.selectionStart, end: e.selectionEnd, n: e.value.length, focused: document.activeElement === e}));
	const setCaret = (i: number) => page.$eval('.textedit-input', (e: HTMLTextAreaElement, i: number) => { e.focus(); e.setSelectionRange(i, i); e.dispatchEvent(new Event('select')); }, i);
	const caretAt = async (i: number) => { await setCaret(i); await pause(30); return (await marks()).caret; };
	const mid = (c: {x: number, y: number}[]) => ({x: (c[0].x + c[c.length - 1].x) / 2, y: (c[0].y + c[c.length - 1].y) / 2});

	// flat: the caret is upright, and moves across with the text
	const flat0 = await caretAt(0), flat6 = await caretAt(6);
	check(flat0.length >= 2 && flat0.every((p: any) => Math.abs(p.x - flat0[0].x) < 0.5) && flat0[flat0.length - 1].y > flat0[0].y, `flat, the caret is an upright line (${JSON.stringify(flat0)})`);
	check(flat6[0].x > flat0[0].x + 10 && Math.abs(flat6[0].y - flat0[0].y) < 0.5, 'and further along the text, it is further across');

	// warped to an arc (bend 50): the caret at either end is tilted out and lower than at the middle, and follows the bend
	await choose(['Transform', 'Warp Text', 'Style', 'Arc']);
	await pause(400);
	const n = (await field()).n, start = await caretAt(0), end = await caretAt(n), middle = await caretAt(Math.floor(n / 2));
	const lean = (c: {x: number, y: number}[]) => (c[c.length - 1].x - c[0].x) / (c[c.length - 1].y - c[0].y);
	check(start.length > 2 && end.length > 2, `warped, the caret is drawn bent with the text (${start.length} points)`);
	check(lean(start) > 0.2 && lean(end) < -0.2, `the carets at the ends lean out, as the arc's letters do (${lean(start).toFixed(2)}, ${lean(end).toFixed(2)})`);
	check(Math.abs(lean(middle)) < 0.15, `the caret in the middle is upright (${lean(middle).toFixed(2)})`);
	check(mid(start).y > mid(middle).y + 5 && mid(end).y > mid(middle).y + 5, `and lower at the ends than at the middle (${mid(start).y.toFixed(0)}, ${mid(middle).y.toFixed(0)}, ${mid(end).y.toFixed(0)})`);

	// a click on the text (where each caret is drawn) puts the caret there
	let placed = 0;
	for (const i of [0, 2, Math.floor(n / 2), n - 2, n]) {
		const p = mid(await caretAt(i));
		await setCaret(n === i ? 0 : n);
		await page.mouse.click(p.x, p.y);
		await pause(30);
		const f = await field();
		if (f.start === i && f.end === i && f.focused)
			placed++;
		else
			console.log(`  clicked at caret ${i}: got ${f.start}..${f.end}`);
	}
	check(placed === 5, `a click on the warped text puts the caret where it was pressed (${placed} of 5)`);

	// a drag along it chooses the text between, and the selection is drawn bent along it
	const a = mid(await caretAt(1)), b = mid(await caretAt(n - 1));
	await page.mouse.move(a.x, a.y);
	await page.mouse.down();
	for (let k = 1; k <= 6; k++) {
		await page.mouse.move(a.x + (b.x - a.x) * k / 6, a.y + (b.y - a.y) * k / 6);
		await pause(15);
	}
	await page.mouse.up();
	await pause(30);
	const sel = await field(), m = await marks();
	check(sel.start === 1 && sel.end === n - 1, `a drag along the text chooses what is between (${sel.start}..${sel.end})`);
	check(!m.caret.length && m.chosen.length > 10, `and the selection is drawn, bent, with no caret (${m.chosen.length} points)`);
	// (filled as one shape: the middle of the chosen text is in it, and what is well above it is not)
	const inFill = (p: {x: number, y: number}) => page.evaluate(({x, y}: {x: number, y: number}) => {
		const path = document.querySelectorAll('.textedit-marks path')[0] as SVGPathElement, host = document.querySelector('.textedit-host')!.getBoundingClientRect();
		return {subpaths: (path.getAttribute('d')!.match(/M/g) ?? []).length, inside: path.isPointInFill(new DOMPoint(x - host.left, y - host.top))};
	}, p);
	const centre = mid(middle), height = middle[middle.length - 1].y - middle[0].y, filled = await inFill(centre), above = await inFill({x: centre.x, y: centre.y - height * 2});
	check(filled.subpaths === 1 && filled.inside && !above.inside, `and filled as one band over the text (${filled.subpaths} subpath, middle ${filled.inside ? 'in' : 'out'}, above ${above.inside ? 'in' : 'out'})`);

	// a double click is a word
	const w = mid(await caretAt(2));
	await page.mouse.click(w.x, w.y, {count: 2});
	await pause(30);
	const word = await field();
	check(word.start === 0 && word.end === 6, `a double click chooses the word (${word.start}..${word.end})`);

	// with the box not focused, no caret
	await page.$eval('.textedit-input', (e: HTMLTextAreaElement) => e.blur());
	await pause(30);
	check(!(await marks()).caret.length && !(await marks()).chosen.length, 'without the focus, no caret or selection is drawn');

	check(!problems.length, `no page problems (${problems.join(' | ')})`);
	await view.close?.();
	console.log(bad ? `${bad} failed` : 'all ok');
	process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
