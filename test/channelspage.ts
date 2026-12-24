const {openPage, pause} = require('./pagehost');
import * as items from './menuitems';

// View > Channels, in the headless Chrome page (npx tsc -b first, then npx ts-node test/channelspage.ts): red, green, blue and alpha
// each shown or hidden; one of them alone is seen as grey (alpha as it is); with alpha hidden the colour is opaque; All shows them
// all again. Each picture starts with them all (the choice is the picture's). Linear light has them too, with Exposure; grey has none.

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

const W = 500, H = 400, S = 64;

(async () => {
	const problems: string[] = [];
	let ready!: () => void;
	const readyP = new Promise<void>(r => ready = r);
	const view = await openPage({
		script: 'bitmap/bitmap.js', width: W, height: H, bitmap: true,
		problems: (m: string) => m.includes('willReadFrequently') || problems.push(m),
		host: (m: any) => m.command === 'ready' && ready(),
	});
	await readyP;
	const {page, send, shot} = view;
	const inPage = (fn: string) => page.evaluate(`(async () => { const {mode} = await import('/out/webview/bitmap/modes.js'); ${fn} })()` as any);
	const solid = (c: number[]) => Uint8ClampedArray.from({length: S * S * 4}, (_, i) => c[i & 3]);
	const load = async (image: object) => {
		await send({command: 'load', image});
		await pause(500);
	};
	// the picture's middle, as seen
	const seen = async () => {
		const [x, y] = await inPage(`const {float2} = await import('@isopodlabs/maths/vector'); const p = mode.toScreen(float2(${S / 2}, ${S / 2})); return [p.x, p.y]`) as [number, number];
		return (await shot()).at(Math.round(x), Math.round(y));
	};
	const toggle = async (channel: string) => {
		await items.choose(page, ['View', 'Channels', channel]);
		await pause(150);
	};
	const same = (got: number[], want: number[]) => got.every((v, i) => Math.abs(v - want[i]) <= 1);

	await load({data: solid([200, 120, 40, 255]), width: S, height: S});
	check(same(await seen(), [200, 120, 40]), `all the channels shown, it is its colour (${await seen()})`);
	check((await items.captions(page, ['View'])).includes('Channels: all'), 'View has Channels');

	await toggle('Red');
	check(same(await seen(), [0, 120, 40]), `red hidden (${await seen()})`);
	await toggle('Green');
	check(same(await seen(), [0, 0, 40]), `and green (${await seen()})`);
	check((await items.captions(page, ['View'])).includes('Channels: Blue, Alpha'), `the item says what is shown (${(await items.captions(page, ['View'])).find(c => c.startsWith('Channels'))})`);
	await toggle('Alpha');
	check(same(await seen(), [40, 40, 40]), `blue alone is grey (${await seen()})`);
	await items.choose(page, ['View', 'Channels', 'All']);
	await pause(150);
	check(same(await seen(), [200, 120, 40]), `All shows them all again (${await seen()})`);

	// alpha alone, of a half transparent picture: grey as it is; and its colour with alpha hidden, opaque
	await load({data: solid([200, 120, 40, 128]), width: S, height: S});
	check((await items.captions(page, ['View'])).includes('Channels: all'), 'a new picture starts with them all');
	for (const c of ['Red', 'Green', 'Blue'])
		await toggle(c);
	check(same(await seen(), [128, 128, 128]), `alpha alone is grey (${await seen()})`);
	await items.choose(page, ['View', 'Channels', 'All']);
	await toggle('Alpha');
	check(same(await seen(), [200, 120, 40]), `with alpha hidden the colour is opaque (${await seen()})`);

	// linear light: Channels and Exposure; green alone, through the exposure
	await load({data: Float32Array.from({length: S * S * 4}, (_, i) => [0.1, 2, 0.5, 1][i & 3]), width: S, height: S, values: {linear: true}});
	const hdr = await items.captions(page, ['View']);
	check(hdr.includes('Channels: all') && hdr.some(c => c.startsWith('Exposure')), `linear light has Channels and Exposure (${hdr.filter(c => /Channels|Exposure/.test(c))})`);
	await items.choose(page, ['View', 'Tone', 'Clipped at white']);
	await inPage(`mode.values.exposure = -2; mode.redraw();`);
	for (const c of ['Red', 'Blue', 'Alpha'])
		await toggle(c);
	check(same(await seen(), [188, 188, 188]), `green alone is grey, seen through the exposure (${await seen()})`);

	// grey has no channels
	await load({data: new Uint8Array(S * S).fill(90), width: S, height: S, channels: 1});
	check(!(await items.captions(page, ['View'])).some(c => c.startsWith('Channels')), 'grey has no Channels');

	check(problems.length === 0, `no page problems${problems.length ? ': ' + problems.join('; ') : ''}`);
	await view.close();
	console.log(bad ? `${bad} failed` : 'all ok');
	process.exit(bad ? 1 : 0);
})();
