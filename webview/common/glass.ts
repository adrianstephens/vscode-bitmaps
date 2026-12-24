// Glass over a picture: rounded rectangles (the menu's icons, wherever the page has them this frame) drawn in a canvas of their own laid
// over the picture, with what the picture shows behind each blurred and bent at its rim (assets/glass.frag). The picture is another
// WebGL canvas, which is not kept after it is shown (no preserveDrawingBuffer): its buffer is only good until then, so the picture is taken
// as a texture in the task that drew it: whenever the page draws it with the menu open (OpenBackdrop.draw), as it does when the menu
// opens (Cascade.opened). Between those the icons move over the picture as it was taken.

import { Canvas3D, ShaderProgram, rectGeometry } from './opengl.js';
import { themeColour, RGBtoFloat } from './colour.js';
import { createElement } from '@isopodlabs/vscode_utils/webview/shared.js';

export interface GlassRect {
	x:			number;		// in CSS pixels of the overlay
	y:			number;
	width:		number;
	height:		number;
	radius:		number;
	opacity:	number;
	tint?:		number[];	// laid over the glass: rgb 0..1 and how much of it
}

const FLOATS = 12;		// per instance: rect, (radius, opacity, 0, 0), premultiplied tint

export class Glass {
	canvas3d:	Canvas3D;
	private program:	ShaderProgram;
	private texture:	WebGLTexture;
	private instances:	WebGLBuffer;
	private data		= new Float32Array(FLOATS * 64);

	constructor(private source: HTMLCanvasElement, shaders: {vert: string, frag: string}) {
		// (blending as Canvas3D sets it up: premultiplied over)
		const canvas	= createElement('canvas', { style: {position: 'absolute', left: '0', top: '0', width: '100%', height: '100%', pointerEvents: 'none'}});
		this.canvas3d	= new Canvas3D(canvas, {depth: false, context: {antialias: false, depth: false}});
		this.program	= new ShaderProgram(this.canvas3d.gl, shaders.vert, shaders.frag);
		this.instances	= this.canvas3d.createBuffer();
		const instance = (offset: number) => ({size: 4, buffer: this.instances, stride: FLOATS * 4, offset, divisor: 1});
		this.program.setAttributes({p: rectGeometry, rect: instance(0), shape: instance(16), tint: instance(32)}, rectGeometry.data.length / rectGeometry.size);
		// (blurred by reading coarser levels of it)
		this.texture	= this.canvas3d.createTexture(1, 1, null, {min: 'mipmap', mag: 'linear'});
	}

	// the glass at these rectangles (in the overlay's CSS pixels), over the picture: as it is now if `fresh`, else as it was last taken
	// (which has to be done in the task that drew the picture, or the buffer is gone)
	draw(rects: GlassRect[], base: number[], fresh: boolean) {
		const canvas3d = this.canvas3d;
		canvas3d.resize();
		canvas3d.initViewport();
		canvas3d.clearColour(0, 0, 0, 0);
		if (fresh && this.source.width)		// (even with no glass yet: the picture is only there now)
			canvas3d.updateTextureFrom(this.texture, this.source, true);
		if (!rects.length || !this.source.width)
			return;

		if (this.data.length < rects.length * FLOATS)
			this.data = new Float32Array(Math.max(rects.length, this.data.length / FLOATS * 2) * FLOATS);
		rects.forEach((r, i) => {
			const t = r.tint ?? [0, 0, 0, 0], a = t[3];
			this.data.set([r.x, r.y, r.width, r.height, r.radius, r.opacity, 0, 0, t[0] * a, t[1] * a, t[2] * a, a], i * FLOATS);
		});
		canvas3d.updateBuffer(this.instances, this.data.subarray(0, rects.length * FLOATS));
		canvas3d.bindTexture2D(this.texture);

		const box = canvas3d.canvas.getBoundingClientRect(), src = this.source.getBoundingClientRect();
		const [r, g, b, a] = base;
		this.program.draw({
			backdrop:	0,
			view:		[box.width, box.height],
			source:		[src.left - box.left, src.top - box.top, src.width, src.height],
			base:		[r * a, g * a, b * a, a],
			blurLod:	2.5,
		}, rects.length);
	}

	dispose() {
		this.canvas3d.dispose();
		this.canvas3d.canvas.remove();
	}
}

// a glass icon's corners, as a fraction of its smaller side: the stylesheet's --cascade-corner (which its own border-radius uses too)
const cornerOf = (style: CSSStyleDeclaration) => parseFloat(style.getPropertyValue('--cascade-corner')) || 0.15;
const GLASS_IDLE	= 4;	// frames the glass is left as it is for before the loop stops

interface OpenBackdrop {
	close(): void;
	draw(): void;
	refresh(): void;
}

interface Backdrop {
	prepare?(): void;		// the menu is about to be wanted (the setting is on)
	open(root: HTMLElement): OpenBackdrop;
	disable(): void;
}

export class GlassBackdrop implements Backdrop {
	private glass?:		Promise<Glass | undefined>;
	private ready?:		Glass;		// the glass, once its shaders have come

	constructor(private source: HTMLCanvasElement, private shaders: () => Promise<{vert: string, frag: string}>) {
		if (parseFloat(getComputedStyle(document.body).getPropertyValue('--cascade-glass')) > 0)
			this.prepare();
	}

	// Makes the glass, which a menu can only use once it is made: the picture is taken as the page draws it, and a menu is drawn over
	// by the page as it opens (Cascade.opened), when there is no time to wait for shaders.
	prepare() {
		const made: Promise<Glass | undefined> = this.glass ??= this.shaders().then(code => {
			const glass = new Glass(this.source, code);
			if (this.glass === made)
				this.ready = glass;
			else
				glass.dispose();		// (disabled meanwhile)
			return glass;
		}).catch(error => {
			console.error('cascade glass:', error);
			return undefined;
		});
	}

	open(root: HTMLElement): OpenBackdrop {
		this.prepare();
		const glass = this.ready;
		if (!glass)		// (this one has plain icons, as the glass is made for the next)
			return {draw() {}, refresh() {}, close() {}};
		if (glass.canvas3d.canvas.parentElement !== root)
			root.prepend(glass.canvas3d.canvas);

		let prevKey	= '';			// what was last drawn, as text, to see whether it has changed
		let idle	= 0;			// frames since it changed; the loop stops after GLASS_IDLE
		let frame	= 0;			// the animation frame requested (0 if none)
		let open	= true;
		let fresh	= false;		// the picture has just been drawn, so is to be taken

		const rects: GlassRect[] = [];
		const style		= getComputedStyle(root);
		const base		= [...RGBtoFloat(themeColour(style, '--vscode-editorWidget-background', '#252526')), 0.3];
		const corner	= cornerOf(style);
		const accent	= [...RGBtoFloat(themeColour(style, '--vscode-focusBorder', '#0078d4')), 0.4];

		const loop = () => {
			frame = 0;
			if (!open)
				return;
			const origin	= root.getBoundingClientRect();
			rects.length = 0;
			// (a slider's bar slides out from behind its owner, cut off by a clip-path that the glass would not follow: it is a plain button)
			for (const b of Array.from(root.querySelectorAll<HTMLElement>('.cascade-strip:not(.tape) .cascade-button'))) {
				const r			= b.getBoundingClientRect();
				const opacity	= parseFloat(getComputedStyle(b).opacity);
				if (opacity >= 0.01 && r.width >= 1)
					rects.push({
						x:			r.left - origin.left,
						y:			r.top - origin.top,
						width:		r.width,
						height:		r.height,
						radius:		corner * Math.min(r.width, r.height),
						opacity,
						tint:		b.classList.contains('active') ? accent : b.classList.contains('unknown') ? [...accent.slice(0, 3), 0.15] : b.classList.contains('open') ? [1,1,1,0.14] : undefined,
					});
			}
			const key = JSON.stringify(rects);
			if (key !== prevKey || fresh) {
				prevKey = key;
				idle	= 0;
				glass.draw(rects, base, fresh);
				fresh	= false;
			} else if (idle++ >= GLASS_IDLE) {
				return;
			}
			frame = requestAnimationFrame(loop);
		};

		const kick = () => {
			idle = 0;
			if (!frame)
				frame = requestAnimationFrame(loop);
		};

		root.classList.add('glass');
		root.addEventListener('transitionrun', kick);
		kick();

		return {
			draw: () => {
			// the picture has just been drawn: the glass over it, at once (while its buffer is there)
			if (open) {
				fresh = true;
				cancelAnimationFrame(frame);
				loop();
			}},
			refresh: kick,
			close: () => {
				open = false;
				root.removeEventListener('transitionrun', kick);
				cancelAnimationFrame(frame);
				root.classList.remove('glass');
			}
		};
	}
	disable() {
		this.ready?.dispose();
		this.ready = this.glass = undefined;
	}

}

//-----------------------------------------------------------------------------
// glass by the browser
//-----------------------------------------------------------------------------

// Glass over whatever the page shows behind the menu (an SVG drawing, other elements), with no picture of its own to take it from: each
// icon's backdrop-filter is an SVG filter (Chromium only) doing what assets/glass.frag does: what is behind is blurred, bent towards the
// rim by a displacement map (the lens of glass.frag, made once), split a little into its colours there, and made more vivid. The tint,
// the rim's light and the shadow are the stylesheet's (.cascade.glass-css). The filter is in the icons' own units (objectBoundingBox), so
// it grows with them as they are magnified.

const LENS_ID		= 'cascade-lens';
const LENS_SIZE		= 128;		// the displacement map's pixels across
const LENS_BEND		= 0.275;	// the most the rim is bent, as a fraction of the icon's side (glass.frag: depth * 0.55, depth half the side)
const LENS_CHROMA	= [1, 1.06, 1.12];	// red, green and blue bent this much more each (as glass.frag)

// The displacement map: red and green the bend along x and y about a half, towards the middle from further in near the rim (a convex lens)
function lensMap(corner: number) {
	const N = LENS_SIZE, h = N / 2, r = corner * N;
	const sdf = (x: number, y: number) => {
		const dx = Math.abs(x - h) - (h - r), dy = Math.abs(y - h) - (h - r);
		return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - r;
	};
	const canvas = createElement('canvas', {width: N, height: N});
	const ctx = canvas.getContext('2d')!, image = ctx.createImageData(N, N);
	for (let y = 0; y < N; y++) {
		for (let x = 0; x < N; x++) {
			const px = x + 0.5, py = y + 0.5;
			const nx = sdf(px + 0.5, py) - sdf(px - 0.5, py), ny = sdf(px, py + 0.5) - sdf(px, py - 0.5), len = Math.hypot(nx, ny) || 1;
			const inward	= Math.min(Math.max(-sdf(px, py) / (h * 0.5), 0), 1);		// 0 at the rim, 1 well inside
			const bend		= (1 - inward) ** 3;
			const i = (y * N + x) * 4;
			image.data[i]		= 128 - 127 * bend * nx / len;
			image.data[i + 1]	= 128 - 127 * bend * ny / len;
			image.data[i + 2]	= 128;
			image.data[i + 3]	= 255;
		}
	}
	ctx.putImageData(image, 0, 0);
	return canvas.toDataURL();
}

// the filter, put in the document once
function lensFilter(corner: number) {
	if (document.getElementById(LENS_ID))
		return;
	const channel = (i: number) => [0, 1, 2].map(j => `${[0, 0, 0, 0].map((_, k) => j === i && k === i ? 1 : 0).join(' ')} 0`).join(' ') + ' 0 0 0 1 0';
	const defs = createElement('div', {style: {position: 'absolute', width: '0', height: '0', overflow: 'hidden'}});
	defs.innerHTML = `<svg width="0" height="0" aria-hidden="true"><defs>
		<filter id="${LENS_ID}" primitiveUnits="objectBoundingBox" x="0" y="0" width="1" height="1" color-interpolation-filters="sRGB">
			<feImage href="${lensMap(corner)}" x="0" y="0" width="1" height="1" preserveAspectRatio="none" result="map"/>
			<feGaussianBlur in="SourceGraphic" stdDeviation="0.07" edgeMode="duplicate" result="blur"/>
			${LENS_CHROMA.map((k, i) => `
			<feDisplacementMap in="blur" in2="map" scale="${2 * LENS_BEND * k}" xChannelSelector="R" yChannelSelector="G"/>
			<feColorMatrix type="matrix" values="${channel(i)}" result="c${i}"/>`).join('')}
			<feComposite in="c0" in2="c1" operator="arithmetic" k2="1" k3="1" result="rg"/>
			<feComposite in="rg" in2="c2" operator="arithmetic" k2="1" k3="1"/>
			<feColorMatrix type="saturate" values="1.5"/>
		</filter>
	</defs></svg>`;
	document.body.append(defs);
}

export class CssBackdrop implements Backdrop {
	open(root: HTMLElement): OpenBackdrop {
		lensFilter(cornerOf(getComputedStyle(root)));
		root.classList.add('glass-css');
		return {
			draw:		() => {},
			refresh:	() => {},
			close:		() => root.classList.remove('glass-css'),
		};
	}
	disable(): void {
		
	}
}