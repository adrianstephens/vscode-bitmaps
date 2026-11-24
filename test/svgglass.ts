// The SVG editor's menu drawn as glass by the browser (CssBackdrop in common/glass.ts, the #cascade-lens backdrop-filter), in headless
// Chrome: the page made with --cascade-glass on, as a webview's is with bitmaps.cascadeGlass; the drawing (red on the left, blue on the
// right) shows through an icon, bent at its rim; the plain buttons without the setting; and the setting changed while the page is open.
// Run: npx tsc -b, then npx ts-node -T test/svgglass.ts   (SVGGLASS_SHOT=x.png keeps a picture of the glass)
const fs = require('fs');
const {openPage, pause} = require('./pagehost');
let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

const W = 800, H = 500;
const DRAWING = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300" viewBox="0 0 400 300">
	<rect id="red" width="200" height="300" fill="#ff0000"/><rect id="blue" x="200" width="200" height="300" fill="#0000ff"/>
	<g fill="#ffffff">${Array.from({length: 20}, (_, i) => `<rect x="${i * 20}" y="140" width="10" height="20"/>`).join('')}</g>
</svg>`;
const BODY = `<div id="svg-body"><div id="svg-side"><div id="svg-tree" class="layer-tree"></div><div id="svg-props" class="layer-props"></div></div>`
	+ `<div id="svg-splitter" class="splitter"></div><div id="svg-main"><div id="insp-view"></div></div></div><pre id="scad-error" class="hidden"></pre>`;
const STYLES = ['/node_modules/@isopodlabs/vscode_utils/assets/shared.css', '/node_modules/@isopodlabs/vscode_utils/assets/tree.css', 'bitmap.css', 'pathedit.css', 'font.css', 'svg.css', 'cascade.css'];

async function open(glass: boolean) {
	// (the page is ready once it has loaded, which openPage waits for)
	const view = await openPage({script: 'svgEditor.js', width: W, height: H, body: BODY, styles: STYLES, bodyStyle: `--cascade-size:32px;--cascade-scale:1;--cascade-magnify:1.6;--cascade-glass:${glass ? 1 : 0}`,
		problems: (m: string) => check(false, `page: ${m}`),
	});
	await view.send({command: 'svg', text: DRAWING, file: 'glass.svg'});
	await pause(800);
	return view;
}

// where a part of the drawing is on the screen
const placeOf = (page: any, id: string) => page.evaluate((id: string) => {
	const r = document.querySelector(`#insp-view rect[id$="${id}"]`)!.getBoundingClientRect();
	return {x: r.x, y: r.y, width: r.width, height: r.height};
}, id);

// the menu brought up at (x, y), and what is on the screen then with the icons' faces hidden, with the first strip's icons
async function menuAt(view: any, x: number, y: number) {
	const {page} = view;
	await page.mouse.click(x, y, {button: 'right'});
	await pause(600);
	await page.addStyleTag({content: '.cascade-button svg, .cascade-caption { visibility: hidden !important }'});
	const buttons = await page.$$eval('.cascade:not(.hidden) .cascade-strip.shown .cascade-button', (bs: Element[]) => bs.map(b => {
		const r = b.getBoundingClientRect();
		return {x: r.x, y: r.y, width: r.width, height: r.height};
	}));
	const shot = await view.shot('glass');
	const root = await page.$eval('.cascade', (e: Element) => ({className: e.className, filter: getComputedStyle(e.querySelector('.cascade-button')!).backdropFilter}));
	return {buttons, shot, root};
}

(async () => {
	//--- with the setting on
	let view = await open(true);
	const red = await placeOf(view.page, 'red');
	check(red.width > 50, `the drawing is shown (red ${Math.round(red.width)}x${Math.round(red.height)})`);
	const at = {x: red.x + red.width * 0.3, y: red.y + red.height * 0.25};
	let m = await menuAt(view, at.x, at.y);
	check(/glass-css/.test(m.root.className), `the menu is drawn as glass by the browser (${m.root.className})`);
	check(/url\(.*cascade-lens/.test(m.root.filter), `its icons' backdrop is the lens filter (${m.root.filter})`);
	check(await view.page.$('#cascade-lens feDisplacementMap') !== null, 'the lens filter is in the page');
	check(m.buttons.length > 2, `the menu's icons are out (${m.buttons.length})`);
	if (process.env.SVGGLASS_SHOT)
		fs.writeFileSync(process.env.SVGGLASS_SHOT, await view.page.screenshot({type: 'png'}));

	// an icon wholly over the red: the red shows through its middle (blurred, tinted a little), and not the widget's grey
	const over = m.buttons.find((b: any) => b.x > red.x + 4 && b.x + b.width < red.x + red.width - 4);
	check(!!over, 'an icon is over the red');
	if (over) {
		const c = m.shot.at(Math.round(over.x + over.width / 2), Math.round(over.y + over.height / 2));
		check(c[0] > 150 && c[0] > c[2] + 80, `the red shows through the glass (${c})`);
	}

	// the lens: an icon with its left rim just over the red and the rest over the blue, against the same with the lens's bend taken out
	// (the filter's displacements made 0): bent, the rim shows what is further in, the blue; unbent, the red beside it. Its middle is the
	// same either way.
	await view.page.keyboard.press('Escape');
	await pause(200);
	const size = m.buttons[0].width;
	m = await menuAt(view, red.x + red.width + size / 2 - 2, at.y);
	const icon = m.buttons[0];
	const rim = {x: Math.round(icon.x + 1.5), y: Math.round(icon.y + icon.height / 2)}, middle = {x: Math.round(icon.x + icon.width / 2), y: rim.y};
	const bent = {rim: m.shot.at(rim.x, rim.y), middle: m.shot.at(middle.x, middle.y)};
	await view.page.evaluate(() => document.querySelectorAll('#cascade-lens feDisplacementMap').forEach(e => e.setAttribute('scale', '0')));
	await pause(200);
	const shot = await view.shot();
	const flat = {rim: shot.at(rim.x, rim.y), middle: shot.at(middle.x, middle.y)};
	const blueness = (c: number[]) => c[2] - c[0];
	check(blueness(bent.rim) > blueness(flat.rim) + 40, `the rim is bent: it shows the blue further in (${bent.rim}), not the red under it (${flat.rim})`);
	check(Math.abs(blueness(bent.middle) - blueness(flat.middle)) < 12, `the middle is not bent (${bent.middle} and ${flat.middle})`);
	await view.close();

	//--- with the setting off: plain buttons, with no glass
	view = await open(false);
	m = await menuAt(view, at.x, at.y);
	check(!/glass/.test(m.root.className), `without the setting the buttons are plain (${m.root.className})`);
	const plain = m.buttons.find((b: any) => b.x > red.x + 4 && b.x + b.width < red.x + red.width - 4);
	if (plain) {
		const c = m.shot.at(Math.round(plain.x + plain.width / 2), Math.round(plain.y + plain.height / 2));
		check(c[0] < 120, `a plain button hides the red (${c})`);
	}

	// the setting turned on while the page is open (the extension's cascadeOptions): glass from the next time the menu is opened
	await view.page.keyboard.press('Escape');
	await pause(200);
	await view.send({command: 'cascadeOptions', size: 32, magnify: 1.6, glass: true});
	m = await menuAt(view, at.x, at.y);
	check(/glass-css/.test(m.root.className), `turned on while open, the menu is then glass (${m.root.className})`);
	await view.close();

	console.log(bad ? `${bad} failed` : 'all passed');
	process.exit(bad ? 1 : 0);
})();
