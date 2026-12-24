const {openPage} = require('./pagehost');
import { readFileSync } from 'fs';
import * as bitmap from '@isopodlabs/binary_bitmaps';

// Pictures sent to the page as an Image of binary_bitmaps has them (its planes of Y, Cb and Cr, and A, with its `colour`: as the
// extension's upload sends them) and made RGB there on the GPU, in the headless Chrome page (npx tsc -b first, then npx ts-node
// test/planar.ts): each is what the Image's own getPixels makes of it (which the package's tests hold to libjpeg's colour arithmetic,
// libwebp and libheif): JPEGs exactly; lossy WebPs, with alpha or not, exactly; HEICs exactly where libheif's arithmetic is of integers,
// and within one step of their depth where it is of floats (which a GPU may fuse). Pictures of grey, and lossless WebPs, have no such planes.

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

const FIXTURES = '/Volumes/DevSSD/dev/packages/binary_bitmaps/test';
const files = [
	'test.jpg', 'test422.jpg', 'pillow/norestart.jpg', 'pillow/restart.jpg',
	...['lossy', 'lossy-low', 'lossy-high', 'lossy-simple', 'lossy-nofilter', 'lossy-partitions', 'lossy-alpha', 'lossy-alpha-filtered'].map(n => `webp/${n}.webp`),
	...['alpha', 'apple', 'aq', 'c422', 'c444', 'deep10', 'grid', 'odd', 'orient3', 'orient5', 'orient6', 'q50', 'q90', 'nosignhide', 'ctu16', 'tskip',
		'lossless', 'bt709', 'limited', 'limited709', 'ycgco', 'deep10-limited'].map(n => `heic/${n}.heic`),
];
const load = (file: string): bitmap.Image => {
	const data = new Uint8Array(readFileSync(`${FIXTURES}/${file}`));
	return file.endsWith('.jpg') ? bitmap.JPEG.load(data) : file.endsWith('.webp') ? bitmap.WebP.load(data) : bitmap.HEIC.load(data);
};

// (as the extension's upload sends them)
async function planesOf(image: bitmap.Image) {
	const {Y, Cb, Cr, A} = image.planes;
	if (!Y || !Cb || !Cr)
		return undefined;
	const planes = await Promise.all((A ? [Y, Cb, Cr, A] : [Y, Cb, Cr]).map(async (p, i) => ({width: p.width, height: p.height, samples: await p.getPixels!({plane: (['Y', 'Cb', 'Cr', 'A'] as const)[i], array: p.array})})));
	return {width: image.width, height: image.height, colour: image.colour ?? {kind: 'jpeg' as const}, planes};
}

(async () => {
	const problems: string[] = [];
	const view = await openPage({modules: {B: 'bitmap/blocks.js'}, problems: (m: string) => problems.push(m)});

	for (const file of files) {
		const image = load(file), planar = await planesOf(image);
		if (!planar) {
			check(false, `${file} has planes`);
			continue;
		}
		const heif = planar.colour.kind === 'heif' ? planar.colour : undefined, deep = !!heif && heif.bitDepth > 8;
		const exact = !heif || heif.matrix === 0 || heif.matrix === 8 || !!heif.fixed;
		const want = (await image.getPixels({plane: 'RGBA', array: deep ? Float32Array : Uint8Array})).pixels;
		const step = deep ? 1 / ((1 << heif!.bitDepth) - 1) : 1;
		const got = await view.evaluate(`async (planar, want) => {
			const raw = await B.fromPlanar(planar);
			let differ = 0, most = 0, first = '';
			for (let i = 0; i < want.length; i++) {
				const d = Math.abs(raw.data[i] - want[i]);
				if (d > 0) {
					differ++;
					first ||= 'sample ' + i + ': ' + raw.data[i] + ' for ' + want[i];
				}
				most = Math.max(most, d);
			}
			return {differ, most, first, kind: raw.data.constructor.name, length: raw.data.length};
		}`, planar, want);
		const sent = planar.planes.reduce((n, p) => n + p.samples.byteLength, 0);
		check(got.kind === want.constructor.name.replace('Uint8Array', 'Uint8ClampedArray') && got.length === want.length && (exact ? got.differ === 0 : got.most <= step * 1.0001),
			`${file}: ${planar.colour.kind}${heif ? ` (matrix ${heif.matrix}, ${heif.fullRange ? 'full' : 'limited'}, ${heif.bitDepth} bits${heif.fixed ? ', fixed' : ''})` : ''} as the reader makes it${got.differ ? `, but ${got.differ} of ${want.length} by up to ${(got.most / step).toFixed(2)} step (${got.first})` : ''}; ${(sent / 1024).toFixed(0)} KB sent for ${(want.length * (deep ? 4 : 1) / 1024).toFixed(0)}`);
	}

	for (const [file, why] of [['heic/grey.heic', 'grey'], ['webp/lossless.webp', 'lossless']])
		check(!await planesOf(load(file)), `${file} (${why}) has no planes of Y, Cb and Cr`);

	check(problems.length === 0, `no page problems${problems.length ? ': ' + problems.join('; ') : ''}`);
	await view.close();
	console.log(bad ? `${bad} failed` : 'all ok');
	process.exit(bad ? 1 : 0);
})();
