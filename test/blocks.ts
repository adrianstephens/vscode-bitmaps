const {openPage} = require('./pagehost');
import { readFileSync } from 'fs';

// Block-compressed textures (a DDS's BC1-BC7) made pixels and made from pixels on the GPU, in the headless Chrome page (npx tsc -b
// first, then npx ts-node test/blocks.ts). Decoding: random blocks of each format (all of BC6H's and BC7's modes, the reserved ones
// too) give what bcdec gives, exactly (test/blocks, made by its make.py). Encoding: a picture of gradients, edges and noise made blocks
// of each format comes back near what it was; levels of mipmaps go down to 1 x 1 (a volume's slices halving too), an sRGB format's
// averaged in linear light.

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

const W = 62, H = 38;
const FIXTURES = ['BC1_UNORM', 'BC2_UNORM', 'BC3_UNORM', 'BC4_UNORM', 'BC4_SNORM', 'BC5_UNORM', 'BC5_SNORM', 'BC6H_UF16', 'BC6H_SF16', 'BC7_UNORM'];

const half = (h: number) => {
	const e = (h >> 10) & 31, m = h & 1023, s = h & 0x8000 ? -1 : 1;
	return e === 0 ? s * m * 2 ** -24 : e === 31 ? (m ? NaN : s * Infinity) : s * 2 ** (e - 15) * (1 + m / 1024);
};
// a signed value (-127..127) as the page gives it, in a byte
const unsign = (b: number) => Math.round((b - 127.5) * 254 / 255);

type Decoded = {data: number[], channels: number, linear?: boolean};

(async () => {
	const problems: string[] = [];
	const view = await openPage({modules: {B: 'bitmap/blocks.js'}, problems: (m: string) => problems.push(m)});
	const decode = (texture: object): Promise<Decoded> => view.evaluate(`async t => { const raw = await B.fromBlocks(t); return {data: Array.from(raw.data), channels: raw.channels ?? 4, linear: raw.values?.linear}; }`, texture);
	const encode = (raw: object, format: string, levels: number): Promise<{mips: number[][], width: number, height: number, depth: number}> =>
		view.evaluate(`async (raw, format, levels) => { const t = await B.toBlocks(raw, format, levels); return {...t, mips: t.mips.map(m => Array.from(m))}; }`, raw, format, levels);

	//-------------------------------------------------------------------------
	// decoding, against bcdec

	for (const format of FIXTURES) {
		const blocks = new Uint8Array(readFileSync(`${__dirname}/blocks/${format}.blocks`)), ref = readFileSync(`${__dirname}/blocks/${format}.ref`);
		const got = await decode({type: '2d', width: W, height: H, depth: 1, format, mips: [blocks]});
		const kind = +format[2], signed = /SNORM|SF16/.test(format);
		let wrong = 0, first = '';
		for (let i = 0; i < W * H; i++) {
			const px = got.data.slice(i * got.channels, (i + 1) * got.channels);
			const want = kind === 6 ? [0, 1, 2].map(c => half(ref.readUInt16LE((i * 3 + c) * 2))).concat(1)
				: kind === 4 ? [signed ? ref.readInt8(i) : ref[i]]
				: kind === 5 ? [ref[signed ? 'readInt8' : 'readUInt8'](i * 2), ref[signed ? 'readInt8' : 'readUInt8'](i * 2 + 1), signed ? 0 : 0, 255]
				: [...ref.subarray(i * 4, i * 4 + 4)];
			const seen = signed && kind !== 6 ? px.map((v, c) => c < (kind === 5 ? 2 : 1) ? unsign(v) : v) : px;
			if (seen.some((v, c) => v !== want[c])) {
				first ||= `pixel ${i % W},${Math.floor(i / W)}: ${seen} for ${want}`;
				wrong++;
			}
		}
		check(wrong === 0 && got.channels === (kind === 4 ? 1 : 4) && !!got.linear === (kind === 6), `${format} decodes as bcdec does (${wrong} of ${W * H} pixels differ${first ? `; ${first}` : ''})`);
	}

	//-------------------------------------------------------------------------
	// encoding

	// gradients across the top, edges of colour in the middle, noise below; alpha a gradient over the lower half (for the formats with
	// alpha), else opaque; and the same as linear light up to 4 (for BC6H)
	const PW = 70, PH = 46;
	let seed = 7;
	const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
	const picture = (alpha: boolean) => {
		const data = new Uint8ClampedArray(PW * PH * 4);
		for (let y = 0; y < PH; y++) {
			for (let x = 0; x < PW; x++) {
				const i = (y * PW + x) * 4;
				const c = y < 16 ? [x * 255 / PW, y * 255 / 16, 255 - x * 255 / PW]
					: y < 32 ? ((x >> 3) + (y >> 3)) & 1 ? [230, 40, 20] : [20, 90, 200]
					: [128 + (random() - 0.5) * 60, 100 + (random() - 0.5) * 60, 60 + (random() - 0.5) * 60];
				data.set([...c, alpha && y >= PH / 2 ? x * 255 / PW : 255], i);
			}
		}
		return data;
	};
	const opaque = picture(false), translucent = picture(true);
	// linear light from 1/8 to 8 across, in tints changing every 8 rows (for SF16, negated on the right)
	const TINTS = [[1, 0.8, 0.6], [0.5, 0.7, 1], [1, 1, 1], [0.9, 0.3, 0.2], [0.2, 0.9, 0.4], [0.6, 0.6, 0.9]];
	const hdr = (negative: boolean) => Float32Array.from({length: PW * PH * 4}, (_, i) => {
		const x = (i >> 2) % PW, y = Math.floor((i >> 2) / PW), c = i & 3;
		return c === 3 ? 1 : 2 ** (x / PW * 6 - 3) * TINTS[(y >> 3) % TINTS.length][c] * (negative && x >= PW / 2 ? -1 : 1);
	});
	const psnr = (a: ArrayLike<number>, b: ArrayLike<number>, n: number, channels: number[], of = 4, bOf = 4) => {
		let sum = 0;
		for (let i = 0; i < n; i++)
			for (const c of channels)
				sum += (a[i * of + c] - b[i * bOf + c]) ** 2;
		return 10 * Math.log10(255 * 255 / (sum / (n * channels.length)));
	};

	const quality: [string, Uint8ClampedArray | Float32Array, number[], number][] = [
		['BC1_UNORM', opaque, [0, 1, 2], 30], ['BC2_UNORM', translucent, [0, 1, 2, 3], 30], ['BC3_UNORM', translucent, [0, 1, 2, 3], 30],
		['BC4_UNORM', opaque, [0], 40], ['BC5_UNORM', opaque, [0, 1], 40], ['BC7_UNORM', opaque, [0, 1, 2], 34], ['BC7_UNORM', translucent, [0, 1, 2, 3], 34],
	];
	for (const [format, data, channels, least] of quality) {
		const t = await encode({data, width: PW, height: PH}, format, 1);
		const got = await decode({...t, mips: [new Uint8Array(t.mips[0])]});
		const db = psnr(got.data, data, PW * PH, channels, got.channels);
		check(db >= least, `${format}${data === translucent ? ' (with alpha)' : ''} comes back within ${db.toFixed(1)} dB`);
	}
	// BC1's alpha is on or off
	{
		const t = await encode({data: translucent, width: PW, height: PH}, 'BC1_UNORM', 1);
		const got = await decode({...t, mips: [new Uint8Array(t.mips[0])]});
		const wrong = Array.from({length: PW * PH}, (_, i) => got.data[i * 4 + 3] !== (translucent[i * 4 + 3] >= 128 ? 255 : 0)).filter(x => x).length;
		check(wrong === 0, `BC1 makes alpha under half transparent, the rest opaque (${wrong} wrong)`);
	}
	// signed: the page's bytes, -1..1 as 0..1, back as they were
	for (const format of ['BC4_SNORM', 'BC5_SNORM']) {
		const t = await encode({data: opaque, width: PW, height: PH}, format, 1);
		const got = await decode({...t, mips: [new Uint8Array(t.mips[0])]});
		const db = psnr(got.data, opaque, PW * PH, format.startsWith('BC4') ? [0] : [0, 1], got.channels);
		check(db >= 38, `${format} comes back within ${db.toFixed(1)} dB`);
	}
	// BC6H: linear light beyond 1 (and below 0, signed), within a few per cent, by many of its modes; and the picture above made linear
	// light, whose blocks of gradients across and down no one line through them fits, less near
	const bc6 = async (data: Float32Array, format: string) => {
		const t = await encode({data, width: PW, height: PH, values: {linear: true}}, format, 1);
		const got = await decode({...t, mips: [new Uint8Array(t.mips[0])]});
		let worst = 0, sum = 0;
		for (let i = 0; i < PW * PH; i++) {
			for (let c = 0; c < 3; c++) {
				const e = Math.abs(got.data[i * 4 + c] - data[i * 4 + c]) / Math.max(Math.abs(data[i * 4 + c]), 0.05);
				worst = Math.max(worst, e);
				sum += e;
			}
		}
		// (a block's mode: its first 2 bits, or 5 where those are 2 or 3)
		const modes = new Set(Array.from({length: t.mips[0].length / 16}, (_, b) => t.mips[0][b * 16]).map(v => (v & 3) < 2 ? v & 3 : v & 31));
		return {linear: got.linear, mean: sum / (PW * PH * 3), worst, modes: modes.size};
	};
	for (const format of ['BC6H_UF16', 'BC6H_SF16']) {
		const {linear, mean, worst, modes} = await bc6(hdr(format === 'BC6H_SF16'), format);
		check(linear === true && mean < 0.01 && worst < 0.1 && modes > 1, `${format} keeps linear light (mean error ${(mean * 100).toFixed(2)}%, worst ${(worst * 100).toFixed(1)}%, by ${modes} modes)`);
	}
	{
		const {mean, worst, modes} = await bc6(Float32Array.from(opaque, (v, i) => (i & 3) === 3 ? 1 : (v / 255) ** 2.2 * 4), 'BC6H_UF16');
		check(mean < 0.07 && modes > 1, `and of a harder picture (mean error ${(mean * 100).toFixed(2)}%, worst ${(worst * 100).toFixed(1)}%, by ${modes} modes)`);
	}

	//-------------------------------------------------------------------------
	// levels

	const blockBytes = (w: number, h: number, bytes: number) => ((w + 3) >> 2) * ((h + 3) >> 2) * bytes;
	{
		const t = await encode({data: opaque, width: PW, height: PH}, 'BC7_UNORM', 0);
		const sizes = t.mips.map(m => m.length), want = Array.from({length: 7}, (_, i) => blockBytes(Math.max(1, PW >> i), Math.max(1, PH >> i), 16));
		check(sizes.join() === want.join(), `all the levels of ${PW} x ${PH}, down to 1 x 1 (${sizes})`);
		const t2 = await encode({data: opaque, width: PW, height: PH}, 'BC7_UNORM', 3);
		check(t2.mips.length === 3, `or as many as asked for (${t2.mips.length})`);
	}
	{
		// a volume 8 x 8 x 4 of BC1: slices 4, 2, 1, 1
		const S = 8, D = 4, data = new Uint8ClampedArray(S * S * D * 4).map((_, i) => (i & 3) === 3 ? 255 : (i * 37) & 255);
		const t = await encode({data, width: S, height: S * D, type: '3d', depth: D}, 'BC1_UNORM', 0);
		const sizes = t.mips.map(m => m.length), want = [0, 1, 2, 3].map(i => blockBytes(S >> i, S >> i, 8) * Math.max(1, D >> i));
		check(sizes.join() === want.join() && t.depth === D && t.height === S, `a volume's levels halve its slices too (${sizes})`);
	}
	{
		// black and white pixels average to mid grey in linear light (188) for an sRGB format, to 128 for any other
		const S = 16, data = new Uint8ClampedArray(S * S * 4).map((_, i) => (i & 3) === 3 ? 255 : ((i >> 2) + ((i >> 2) / S | 0)) & 1 ? 255 : 0);
		const level1 = async (format: string) => {
			const t = await encode({data, width: S, height: S}, format, 2);
			return (await decode({...t, width: S / 2, height: S / 2, mips: [new Uint8Array(t.mips[1])]})).data[0];
		};
		const [srgb, unorm] = [await level1('BC7_UNORM_SRGB'), await level1('BC7_UNORM')];
		check(Math.abs(srgb - 188) <= 2 && Math.abs(unorm - 128) <= 2, `sRGB levels are averaged in linear light (${srgb}), others as they are (${unorm})`);
	}

	check(problems.length === 0, `no problems in the page${problems.length ? `: ${problems.slice(0, 3).join('; ')}` : ''}`);
	await view.close();
	console.log(bad ? `${bad} failed` : 'all passed');
	process.exit(bad ? 1 : 0);
})();
