// The hand menu's faces, baked when the app is built so it has them with no connection to VS Code: the icons (xrviewer/icons/*.svg,
// in the order given, which is engine.cpp's ICON_* order) and the printable ASCII characters of a font, as the signed-distance atlases
// src/glyphatlas.ts makes. Written as one message in the layout of src/headset.ts's encode() (JSON {icons: IconAtlas, text: GlyphAtlas},
// the typed arrays after it), which the app unpacks as it does what VS Code sends.
//   TS_NODE_TRANSPILE_ONLY=1 npx ts-node xrviewer/tools/menuatlas.ts <out> <font> <icon.svg>...		(from the extension's folder)
import * as fs from 'fs';
import { load, Font } from '@isopodlabs/binary_fonts';
import { bakeIcons, bakeCharacters } from '../../src/glyphatlas';

const [out, fontFile, ...iconFiles] = process.argv.slice(2);

// each file's <svg> element, whose attributes (stroke, its width…) its insides take, as svgFace gives them on the page
const icons = bakeIcons(iconFiles.map(file => {
	const text = fs.readFileSync(file, 'utf8'), at = text.indexOf('<svg');
	if (at < 0)
		throw new Error(`${file}: no <svg> element`);
	return text.slice(at, text.lastIndexOf('</svg>') + 6);
}));

const loaded	= load(fs.readFileSync(fontFile));
if (!loaded || loaded instanceof Promise)
	throw new Error(`${fontFile}: not a font`);
const font		= loaded instanceof Font ? loaded : loaded.fonts[0];
let chars		= '';
for (let c = 32; c < 127; c++)
	chars += String.fromCharCode(c);
const text		= bakeCharacters(font, chars);
if (!text)
	throw new Error(`${fontFile}: has not all of the printable ASCII characters`);

// encode()'s layout: [JSON length, array count] (u32 each), the JSON, each array's byte length (u32), then the arrays, each part
// starting on a multiple of 8 bytes; {"\u0000": index, "t": type} where each array was
const arrays: Uint8Array[] = [];
const json		= Buffer.from(JSON.stringify({icons, text}, function (this: any, key, value) {
	const raw = this[key];
	return raw instanceof Uint8Array ? {'\u0000': arrays.push(raw) - 1, t: 'Uint8Array'} : value;
}));
const pad		= (n: number) => Buffer.alloc((8 - (n & 7)) & 7);
const head		= Buffer.alloc(8);
head.writeUInt32LE(json.length, 0);
head.writeUInt32LE(arrays.length, 4);
const lengths	= Buffer.alloc(arrays.length * 4);
arrays.forEach((a, i) => lengths.writeUInt32LE(a.byteLength, i * 4));
fs.writeFileSync(out, Buffer.concat([head, json, pad(json.length), lengths, pad(lengths.length), ...arrays.flatMap(a => [a, pad(a.byteLength)])]));
console.log(`${out}: ${iconFiles.length} icons (${icons.width}x${icons.height}), ${chars.length} characters (${text.width}x${text.height})`);
