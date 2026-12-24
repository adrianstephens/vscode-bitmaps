const {openPage, pause} = require('./pagehost');
import * as items from './menuitems';

// The channels a picture keeps beside its colour (a PSD's alpha channels), in the bitmap viewer's page, in headless Chrome (npx tsc -p webview/tsconfig.json
// first, then npx ts-node test/keptchannels.ts): those it is loaded with go back with what is saved; Select > Channels loads one as the selection (or adds,
// takes, intersects), saves the selection as a new one or into one, and deletes one, each an edit that undoes; View > Channels shows them
// (veils of their colours, or alone in grey); a crop or a turn of the whole picture carries
// them; and on a picture of layers, a layer's mask and depth are made from one, and saved as new ones.

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

const W = 700, H = 500, w = 40, h = 30;
const left	= Float32Array.from({length: w * h}, (_, i) => (i % w) < w / 2 ? 1 : 0);		// the left half
const top	= Float32Array.from({length: w * h}, (_, i) => i < w * h / 2 ? 1 : 0);			// the top half
const ramp	= Float32Array.from({length: w * h}, (_, i) => (i % w) / (w - 1));				// dark to light across

let answer: string | undefined = 'Mine';		// (what the user types when a name is asked for)

(async () => {
	const problems: string[] = [];
	let ready!: () => void;
	const readyP = new Promise<void>(r => ready = r);
	const view = await openPage({
		script: 'bitmap/bitmap.js', width: W, height: H, bitmap: true,
		problems: (m: string) => m.includes('HALF_FLOAT') || m.includes('willReadFrequently') || m.includes('GPU stall') || problems.push(m),
		host: (m: any, reply: (r: unknown) => void) => m.command === 'ready' ? ready() : m.command === 'askText' ? reply(answer) : undefined,
	});
	await readyP;
	const {page, send} = view;
	const inPage = (fn: string) => page.evaluate(`(async () => { const {mode, Mode} = await import('/out/webview/bitmap/modes.js'); ${fn} })()` as any);
	const names		= (): Promise<string[]> => inPage(`return Mode.channels.map(c => c.name)`);
	const value		= (name: string, x: number, y: number): Promise<number> => inPage(`const c = Mode.channels.find(c => c.name === ${JSON.stringify(name)}); return c.pixels.data[${y} * c.pixels.width + ${x}]`);
	const size		= (name: string): Promise<[number, number]> => inPage(`const c = Mode.channels.find(c => c.name === ${JSON.stringify(name)}); return [c.pixels.width, c.pixels.height]`);
	const selected	= (x: number, y: number): Promise<number> => inPage(`const s = mode.selection(); return s ? s.at(${x}, ${y}) : 0`);
	const undo		= async () => { await send({command: 'undo'}); await pause(200); };
	const choose	= async (path: (string | number)[]) => { await items.choose(page, path); await pause(200); };

	const data = new Uint8ClampedArray(w * h * 4);
	for (let i = 0; i < w * h; i++)
		data.set([200, 100, 50, 255], i * 4);
	const keptChannels = [
		{name: 'Alpha 1', data: left.slice(), opacity: 0.5, colour: [1, 0, 0]},
		{name: 'Top', data: top.slice()},
		{name: 'Ink', data: ramp.slice(), spot: true, colour: [0, 0.5, 1], opacity: 1},
	];

	//-------------------------------------------------------------------------
	// a plain picture
	//-------------------------------------------------------------------------
	await send({command: 'load', image: {data, width: w, height: h, keptChannels}});
	await pause(700);

	check((await names()).join() === 'Alpha 1,Top,Ink', `the channels it is loaded with are kept (${await names()})`);
	const raw = await inPage(`const r = mode.raw(); return r.keptChannels.map(c => [c.name, c.data.length, c.data[5], c.data[30], !!c.spot, c.colour?.join(), c.opacity])`);
	check(JSON.stringify(raw) === JSON.stringify([['Alpha 1', w * h, 1, 0, false, '1,0,0', 0.5], ['Top', w * h, 1, 1, false, undefined, undefined], ['Ink', w * h, ramp[5], ramp[30], true, '0,0.5,1', 1]].map(r => r.map(v => v === undefined ? null : v))),
		`and go back with what is saved, as they came (${JSON.stringify(raw)})`);
	const captions = await items.captions(page, ['Select', 'Channels']);
	check(captions.length === 3 && captions[0].startsWith('Alpha 1') && captions[2].includes('spot colour'), `Select > Channels lists them, with no selection to save (${captions.join(' | ')})`);

	// loaded as the selection, then met with another
	await choose(['Select', 'Channels', 'Alpha 1', 'Load as the selection']);
	check(await selected(5, 25) === 255 && await selected(30, 5) === 0, 'one is loaded as the selection');
	await choose(['Select', 'Channels', 'Top', 'Intersect with the selection']);
	check(await selected(5, 5) === 255 && await selected(5, 25) === 0 && await selected(30, 5) === 0, 'and another intersected with it');
	await choose(['Select', 'Channels', 'Top', 'Add to the selection']);
	check(await selected(30, 5) === 255 && await selected(5, 25) === 0, 'added to it');
	await choose(['Select', 'Channels', 'Alpha 1', 'Take from the selection']);
	check(await selected(30, 5) === 255 && await selected(5, 5) === 0, 'and taken from it');
	await choose(['Select', 'Channels', 'Ink']);
	check(Math.abs(await selected(20, 20) - Math.round(ramp[20] * 255)) <= 1, `a click on one loads it, as soft as it is (${await selected(20, 20)})`);

	// the selection saved as a new one, and into one; one deleted; each undone
	await items.run(page, 'selectAll');
	await pause(100);
	await choose(['Select', 'Channels', 'Save the selection as a new channel']);
	check((await names()).join() === 'Alpha 1,Top,Ink,Alpha' && await value('Alpha', 35, 25) === 1, `the selection is saved as a new one (${await names()})`);
	await undo();
	check((await names()).join() === 'Alpha 1,Top,Ink', 'which undoes');
	await choose(['Select', 'Channels', 'Top', 'Save the selection into it']);
	check(await value('Top', 35, 25) === 1, 'saved into one, in place of what it had');
	await undo();
	check(await value('Top', 35, 25) === 0, 'which undoes');
	await choose(['Document', 'Ink', 'Delete the channel']);
	check((await names()).join() === 'Alpha 1,Top', 'one is deleted');
	await undo();
	check((await names()).join() === 'Alpha 1,Top,Ink', 'which undoes');

	// seen (View > Channels, after red, green, blue and alpha): a veil of each one's colour where it is dark; alone, in grey; several alone, over white
	const seen = async (x: number, y: number) => {
		const p = await inPage(`const {float2} = await import('@isopodlabs/maths/vector'); const p = mode.toScreen(float2(${x + 0.5}, ${y + 0.5})); return [p.x, p.y]`) as [number, number];
		return Array.from((await view.shot()).at(Math.round(p[0]), Math.round(p[1]))).slice(0, 3) as number[];
	};
	const close = (got: number[], want: number[]) => got.every((v, i) => Math.abs(v - want[i]) <= 3);
	const viewCaptions = await items.captions(page, ['View', 'Channels']);
	check(viewCaptions.slice(5).join() === 'Alpha 1: off,Top: off,Ink: off', `View > Channels lists them after the colour's, none shown (${viewCaptions.join(' | ')})`);
	await choose(['View', 'Channels', 'Alpha 1']);
	const [inside, outside] = [await seen(5, 15), await seen(30, 15)];
	check(close(inside, [200, 100, 50]) && close(outside, [228, 50, 25]), `one shown is a half red veil over what it does not select (${inside} | ${outside})`);
	await choose(['View', 'Channels', 'Alpha 1']);
	await choose(['View', 'Channels', 'Ink']);
	check(close(await seen(39, 15), [0, 128, 255]) && close(await seen(0, 15), [200, 100, 50]), `a spot colour's is its ink, as solid as it is (${await seen(39, 15)} | ${await seen(0, 15)})`);
	for (const c of ['Red', 'Green', 'Blue', 'Alpha', 'Ink', 'Alpha 1'])
		await choose(['View', 'Channels', c]);
	check(close(await seen(5, 15), [255, 255, 255]) && close(await seen(30, 15), [0, 0, 0]), `one alone is grey, white where it selects (${await seen(5, 15)} | ${await seen(30, 15)})`);
	await choose(['View', 'Channels', 'Top']);
	check(close(await seen(5, 5), [255, 255, 255]) && close(await seen(30, 5), [255, 128, 128]) && close(await seen(30, 25), [255, 64, 64]),
		`two alone are their veils over white (${await seen(5, 5)} | ${await seen(30, 5)} | ${await seen(30, 25)})`);
	check((await items.captions(page, ['View'])).some(c => c === 'Channels: none + Alpha 1, Top'), 'and the caption says what is shown');
	await choose(['View', 'Channels', 'All']);
	check(close(await seen(5, 5), [200, 100, 50]) && close(await seen(30, 25), [228, 50, 25].map((v, i) => Math.round(v * 0.5 + [255, 0, 0][i] * 0.5))),
		`over the colour again, both veils (${await seen(5, 5)} | ${await seen(30, 25)})`);
	for (const c of ['Alpha 1', 'Top'])
		await choose(['View', 'Channels', c]);

	// The document, at the root of a flat picture's menu (it has no layers to choose among): a click on it does nothing while the picture is
	// painted; a new channel is painted (alone, white where it is selected), renamed, its options changed, duplicated, moved, transformed and
	// deleted; and a click on the document paints the picture again
	const top_ = async () => (await items.captions(page, [])) as string[];
	const tools = async () => (await top_()).filter(c => /^(Select|Paint|Retouch|Draw|Filters|Colours)\b/.test(c));
	check(!(await top_()).some(c => c.startsWith('Layer')) && (await top_()).includes('Document (its channels)'), `a flat picture has no layer strip, and the document at the root (${await top_()})`);
	check((await tools()).length === 6, `with the picture painted there are the tools (${await tools()})`);
	await choose(['Document']);
	check((await tools()).length === 6 && await inPage(`return mode.target() === mode.image`), 'and a click on the document leaves it so');
	await choose(['Document', 'New channel']);
	const painted = (): Promise<string | undefined> => inPage(`return mode.paintedChannel()?.name`);
	check((await names()).join() === 'Alpha 1,Top,Ink,Alpha' && await painted() === 'Alpha', `a new channel is made, and painted (${await names()}; ${await painted()})`);
	check((await tools()).length === 6 && (await items.captions(page, ['Transform'])).some(c => c.startsWith('Free Transform of the channel')), 'the tools are there again, and the transform is of the channel');
	await inPage(`const {Selection} = await import('/out/webview/bitmap/bitmapSelection.js'); const {float2} = await import('@isopodlabs/maths/vector');
		mode.setSelection(new Selection(new float2.extent(float2(10, 5), float2(30, 20))))`);
	await items.run(page, 'invert');
	await pause(200);
	check(await value('Alpha', 15, 10) === 1 && await value('Alpha', 5, 10) === 0, 'an operation of the tools is on it');
	check(close(await seen(15, 10), [255, 255, 255]) && close(await seen(5, 10), [0, 0, 0]), `and it is seen alone, white where selected (${await seen(15, 10)} | ${await seen(5, 10)})`);
	await inPage(`mode.setSelection(undefined)`);
	await choose(['Paint', 'Pencil']);
	const at = async (x: number, y: number) => inPage(`const {float2} = await import('@isopodlabs/maths/vector'); const p = mode.toScreen(float2(${x + 0.5}, ${y + 0.5})); return [p.x, p.y]`) as Promise<[number, number]>;
	await page.mouse.move(...await at(12, 12));
	await page.mouse.down();
	await page.mouse.move(...await at(25, 12), {steps: 6});
	await page.mouse.up();
	await pause(300);
	check(await value('Alpha', 18, 12) === 0 && await value('Alpha', 18, 19) === 1, `a stroke of the pencil paints it (black: not selected) (${await value('Alpha', 18, 12)})`);
	await undo();
	check(await value('Alpha', 18, 12) === 1, 'which undoes');
	await choose(['Document', 'Alpha (being painted)', 'Rename']);
	await pause(200);
	check((await names()).includes('Mine') && await painted() === 'Mine', `it is renamed, and still painted (${await names()})`);
	await choose(['Document', 'Mine', 'Its colour shows', 'Selected areas']);
	check(await inPage(`return Mode.channels.find(c => c.name === 'Mine').inverted`) === true, 'its colour is made to show what is selected');
	await choose(['Document', 'Mine', 'Duplicate']);
	check((await names()).join() === 'Alpha 1,Top,Ink,Mine,Mine copy' && await value('Mine copy', 15, 10) === 1 && await inPage(`return Mode.channels.find(c => c.name === 'Mine copy').inverted`) === true,
		`duplicated, with its options (${await names()})`);
	await choose(['Document', 'Mine copy', 'Move up']);
	check((await names()).join() === 'Alpha 1,Top,Ink,Mine copy,Mine', `moved up (${await names()})`);
	await inPage(`const {float3x3} = await import('@isopodlabs/maths/vector'); const s = mode.channelTransform(mode.paintedChannel()); const m = float3x3.translate({x: 5, y: 0}); s.update(m); await s.end(m)`);
	await pause(200);
	check(await value('Mine', 33, 10) === 1 && await value('Mine', 12, 10) === 0, 'the channel painted is transformed alone');
	for (let i = 0; i < 5; i++)		// (the transform, the move, the duplicate, the colour's showing and the rename)
		await undo();
	check((await names()).join() === 'Alpha 1,Top,Ink,Alpha' && await value('Alpha', 15, 10) === 1, `which all undoes (${await names()})`);
	answer = undefined;
	await choose(['Document', 'Alpha (being painted)', 'Rename']);
	await pause(200);
	check((await names()).includes('Alpha'), 'a rename given up leaves it as it was');
	check((await top_()).some(c => c.startsWith('Document: Alpha (its channel, being painted')), 'the document says which channel is painted');
	await choose(['Document']);
	check(await painted() === undefined && (await tools()).length === 6 && await inPage(`return mode.target() === mode.image`), 'a click on the document paints the picture again');
	await choose(['Document', 'Alpha (click to paint it)', 'Delete the channel']);
	for (let i = 0; i < 3; i++)		// (the delete, the invert and the new channel)
		await undo();
	check((await names()).join() === 'Alpha 1,Top,Ink', 'and the new one is gone with an undo');

	// carried with the picture: cropped (to the selection's box), and turned
	await inPage(`const {Selection} = await import('/out/webview/bitmap/bitmapSelection.js'); const {float2} = await import('@isopodlabs/maths/vector');
		mode.setSelection(new Selection(new float2.extent(float2(10, 5), float2(30, 20))))`);
	await items.run(page, 'crop');
	await pause(300);
	check(JSON.stringify(await size('Alpha 1')) === '[20,15]', `a crop crops them (${await size('Alpha 1')})`);
	check(await value('Alpha 1', 9, 3) === 1 && await value('Alpha 1', 10, 3) === 0, 'where they were: the left half\'s edge moves with the crop');
	await undo();
	check(JSON.stringify(await size('Alpha 1')) === `[${w},${h}]` && await value('Alpha 1', 19, 3) === 1, 'which undoes');
	check((await items.captions(page, ['Transform'])).includes('Rotate 90° Clockwise of what is selected'), 'with something selected, a turn is of it');
	await inPage(`mode.setSelection(undefined)`);
	check((await items.captions(page, ['Transform'])).includes('Rotate 90° Clockwise of all of the picture'), 'and with nothing, of all of the picture');
	await items.run(page, 'rotateClockwise');
	await pause(300);
	check(JSON.stringify(await size('Top')) === `[${h},${w}]` && await value('Top', h - 1, 5) === 1 && await value('Top', 0, 5) === 0, 'a turn turns them (the top half is now on the right)');
	await undo();

	// a new layer (from the document, as a flat picture has no strip) makes it a picture of layers: the picture its background, the new one
	// empty, current, over it; the channels kept; an undo makes it flat again
	await choose(['Document', 'New layer']);
	const layered = await inPage(`return mode.stack && [mode.stack.layers.map(l => l.name).join(), mode.layer?.name, mode.layer.image.data.every(v => v === 0), mode.stack.layers[0].image.data[0]]`);
	check(JSON.stringify(layered) === '["Background,Layer 1","Layer 1",true,200]', `a new layer makes it a picture of layers, over the picture (${JSON.stringify(layered)})`);
	check((await names()).join() === 'Alpha 1,Top,Ink', 'which keeps the channels');
	await undo();
	check(await inPage(`return !mode.stack && mode.image.data[0] === 200`), 'and which undoes');

	//-------------------------------------------------------------------------
	// a picture of layers: masks and depth from channels, and saved as them
	//-------------------------------------------------------------------------
	await send({command: 'load', image: {data, width: w, height: h, keptChannels, layers: [{name: 'pic', left: 0, top: 0, width: w, height: h, opacity: 1, visible: true, blend: 'norm', data}]}});
	await pause(700);
	check((await names()).join() === 'Alpha 1,Top,Ink', 'a picture of layers keeps them too');
	const layerRaw = await inPage(`return mode.raw().keptChannels?.length`);
	check(layerRaw === 3, 'and they go back with it');

	await choose(['Layer', 'pic', 'Add mask', 'From a channel', 'Alpha 1']);
	const mask = await inPage(`const m = mode.stack.layers[0].mask; return m && [m.image.data[5 * m.image.width + 5], m.image.data[5 * m.image.width + 35]]`);
	check(JSON.stringify(mask) === '[255,0]', `a layer's mask is made from one (${mask})`);
	await choose(['Layer', 'pic', 'Mask', 'Save as a channel']);
	check((await names()).includes('pic mask') && await value('pic mask', 5, 5) === 1 && await value('pic mask', 35, 5) === 0, `and the mask saved as a new one (${await names()})`);
	const maskHides = await inPage(`return mode.values.hidden.every(h => h)`);
	await choose(['Layer', 'pic']);
	const leftMask = await inPage(`return mode.values.hidden`);
	check(maskHides && JSON.stringify(leftMask) === '[false,false,false,false]', `the picture's colour, hidden while the mask is painted, is seen again once the layer is chosen (${leftMask})`);

	await choose(['Layer', 'pic', 'Add depth', 'From a channel', 'Ink']);
	const near = await inPage(`const n = mode.stack.layers[0].nearness; return n && [n.data[20], n.data[39]]`);
	check(!!near && Math.abs(near[0] - ramp[20]) < 1e-6 && near[1] === 1, `a layer's depth is made from one (${near})`);
	await choose(['Layer', 'pic', 'Depth', 'Save as a channel']);
	check((await names()).includes('pic depth') && Math.abs(await value('pic depth', 20, 3) - ramp[20]) < 1e-6, 'and the depth saved as a new one');
	await undo();
	check(!(await names()).includes('pic depth'), 'which undoes');

	// the layer's depth seen (View > Channels, beside its mask): a half red veil over what is far, or alone in grey, white nearest
	await choose(['View', 'Channels', 'All']);
	if (await items.active(page, ['View', 'Channels', 'Mask']))
		await choose(['View', 'Channels', 'Mask']);
	const before = await seen(0, 15);
	await choose(['View', 'Channels', 'Depth']);
	check(close(before, [200, 100, 50]) && close(await seen(0, 15), [228, 50, 25]), `a layer's depth shown is a veil over what is far (${before} → ${await seen(0, 15)})`);
	for (const c of ['Red', 'Green', 'Blue', 'Alpha'])
		await choose(['View', 'Channels', c]);
	const grey = [await seen(0, 15), await seen(20, 15), await seen(39, 15)].map(p => p[0]);
	check(grey[0] <= 3 && Math.abs(grey[1] - ramp[20] * 255) <= 3 && grey[2] >= 252, `and alone it is grey, white nearest (${grey})`);
	await choose(['View', 'Channels', 'All']);
	await choose(['View', 'Channels', 'Depth']);

	// the document in a picture of layers: under them in the strip; chosen, the layer's editors and tools are gone, and the transform is of all of it
	await choose(['Layer', 'Document']);
	check(!(await tools()).length && (await items.captions(page, ['Transform'])).some(c => c.startsWith('Free Transform of all of the picture')), 'the document of a picture of layers is chosen as one is');
	await choose(['Layer', 'Document', 'Top']);
	check(await painted() === 'Top' && await inPage(`return mode.target() === Mode.channels.find(c => c.name === 'Top').pixels`), 'and a channel of it is painted');
	await choose(['Layer', 'pic']);
	check(await painted() === undefined && await inPage(`return mode.target() === mode.stack.layers[0].image`), 'choosing a layer leaves it');
	await choose(['Layer', 'Document', 'New channel']);
	await choose(['Layer', 'pic']);
	const hiddenNow = await inPage(`return mode.values.hidden`);
	check(JSON.stringify(hiddenNow) === '[false,false,false,false]' && close(await seen(0, 15), [200, 100, 50]), `and the picture's colour is seen again after a new channel (${hiddenNow}, ${await seen(0, 15)})`);
	await undo();

	// carried with the whole picture of layers: a flip with the document chosen
	await inPage(`mode.setSelection(undefined)`);
	await choose(['Layer', 'Document']);
	await items.run(page, 'flipHorizontal');
	await pause(300);
	check(await value('Alpha 1', w - 1, 3) === 1 && await value('Alpha 1', 0, 3) === 0, 'a flip of the picture of layers flips them');
	await undo();
	check(await value('Alpha 1', 0, 3) === 1, 'which undoes');
	await choose(['Layer', 'pic']);

	// a layer's transparency loaded as the selection, and met with a channel's
	const piece = new Uint8ClampedArray(20 * 10 * 4);
	for (let i = 0; i < 20 * 10; i++)
		piece.set([0, 200, 0, i % 20 === 19 ? 128 : 255], i * 4);
	await send({command: 'load', image: {data, width: w, height: h, keptChannels, layers: [
		{name: 'pic', left: 0, top: 0, width: w, height: h, opacity: 1, visible: true, blend: 'norm', data},
		{name: 'piece', left: 10, top: 5, width: 20, height: 10, opacity: 1, visible: true, blend: 'norm', data: piece},
	]}});
	await pause(700);
	await choose(['Layer', 'piece', 'Transparency']);
	check(await selected(15, 10) === 255 && await selected(29, 10) === 128 && await selected(5, 10) === 0 && await selected(15, 20) === 0,
		`a click on a layer's transparency loads it as the selection, where the layer is (${await selected(15, 10)}, ${await selected(29, 10)}, ${await selected(5, 10)})`);
	await choose(['Select', 'Channels', 'Alpha 1', 'Intersect with the selection']);
	check(await selected(15, 10) === 255 && await selected(25, 10) === 0, 'and a channel met with it');
	await choose(['Layer', 'piece', 'Transparency', 'Add to the selection']);
	check(await selected(25, 10) === 255, 'it added to the selection');
	await choose(['Layer', 'pic', 'Transparency', 'Take from the selection']);
	check(await selected(15, 10) === 0, 'and another layer\'s taken from it');
	await undo();
	check(await selected(15, 10) === 255, 'which undoes');

	// flips and turns are of what is chosen: a layer about the middle of what it draws, a channel being painted, or (above) all of it
	await inPage(`mode.setSelection(undefined)`);
	await choose(['Layer', 'piece']);
	// (the layer's alpha at a point of the canvas, and where its pixels are)
	const alphaAt = (x: number, y: number): Promise<number> => inPage(`const l = mode.stack.layers[1], {width, height, data} = l.image, i = ${x} - l.left, j = ${y} - l.top; return i >= 0 && j >= 0 && i < width && j < height ? data[(j * width + i) * 4 + 3] : 0`);
	check((await items.captions(page, ['Transform'])).includes('Flip Horizontal of the layer'), 'with a layer chosen, the flip says it is of the layer');
	await items.run(page, 'flipHorizontal');
	await pause(300);
	check(await alphaAt(10, 10) === 128 && await alphaAt(29, 10) === 255 && await alphaAt(9, 10) === 0 && await alphaAt(30, 10) === 0 && await value('Alpha 1', 0, 3) === 1,
		`a flip of a layer mirrors it where it is, and leaves the rest (${await alphaAt(10, 10)}, ${await alphaAt(29, 10)})`);
	await undo();
	check(await alphaAt(29, 10) === 128, 'which undoes');
	await items.run(page, 'rotateClockwise');
	await pause(300);
	// (20 by 10 at (10, 5), its middle at (20, 10): 10 by 20 at (15, 0), what was its right edge now along its bottom)
	check(await alphaAt(15, 0) === 255 && await alphaAt(24, 19) === 128 && await alphaAt(14, 10) === 0 && await alphaAt(25, 10) === 0 && await alphaAt(20, 4) === 255,
		`a turn of a layer turns it about its middle (${await alphaAt(15, 0)}, ${await alphaAt(24, 19)}, ${await alphaAt(14, 10)}, ${await alphaAt(25, 10)})`);
	await undo();
	await choose(['Layer', 'Document', 'Alpha 1']);
	await items.run(page, 'flipHorizontal');
	await pause(300);
	check(await value('Alpha 1', w - 1, 3) === 1 && await value('Alpha 1', 0, 3) === 0 && await alphaAt(29, 10) === 128, 'and a flip of a channel being painted flips only it');
	await undo();
	check(await value('Alpha 1', 0, 3) === 1, 'which undoes');

	check(!problems.length, `no page errors${problems.length ? ': ' + problems.join(' / ') : ''}`);
	await view.close?.();
	process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
