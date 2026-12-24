// The bitmap editor's transforms, which are not its tools: a free transform or warp of the current layer (or of what is selected of
// it) or of the whole picture, dragged by its box (transformbox.ts) and applied with Enter. While a transform is under way it has the
// pointer, and Enter and Escape: the tools (paint.ts) give way to it. The flips, turns and crop of the whole document are carries of it too,
// done at once (document).

import { createElement } from '@isopodlabs/vscode_utils/webview/shared.js';
import { float2, float3, float3x3 } from '@isopodlabs/maths/vector';
import { Shape } from './raster.js';
import { History, type HistoryEntry } from '../common/history.js';
import { Input, Place, InputLayer, type Drag, type CoordinateInterface } from '../common/navigate.js';
import { CascadeItem, svgFace, choiceItem, icons as cascadeIcons } from '../common/cascade.js';
import { TransformMode, HANDLE, BoxTransform, modeChoices, transformIcons, type Carry, type TransformLimit } from '../common/transformbox.js';

// A transform under way, as the viewer has it: what is being transformed, and the showing of it as it is carried
export interface TransformSession {
	box:		float2.extent;				// what is being transformed, in canvas coordinates
	label:		string;						// what the edit it comes to is called
	selection?:	Shape;						// the selection which what is transformed is the part of, if it is
	pinned?:	boolean;					// the box itself is not to be moved (the whole document is where it is, whatever is done to it)
	grows?(from: float2, to: float2): number | undefined;	// how much bigger what stands at `from` looks standing at `to` (nearer or farther): the box moved
											// is made so much bigger about its foot, the middle of its bottom edge
	update(carry: Carry): void;				// it is carried by this, from canvas coordinates: the viewer shows it so (and draws the tools again)
	end(carry?: Carry, keep?: float2.extent): HistoryEntry | undefined | Promise<HistoryEntry | undefined>;	// it is no longer carried; if it is to be left carried by `carry`, that is done (which may change the picture's size: to what is
																		// carried of `keep`, if a session of the whole picture is given it), and how to undo and redo it
}

// what the transforms need of the viewer they are part of
export interface TransformHost extends CoordinateInterface {
	snap?(p: float2):							float2;				// a point moved onto the guides near it
	snapMove?(d: float2, box: float2.extent):	float2;				// a move of a box made so that its edges or middle land on guides near them
}

export class Transformer {
	private overlay: HTMLCanvasElement;
	//private ctx:	CanvasRenderingContext2D;
	private active	= false;
	private mode:	TransformMode = 'free';
	private xf:		{id: string, session: TransformSession, box: BoxTransform} | undefined;	// a transform under way
	private input:	InputLayer | undefined;	// (which has the pointer, over the tools, until this gives it back)
	private ending: Promise<void> = Promise.resolve();

	constructor(private canvas: HTMLCanvasElement, private host: TransformHost, private readonly history: History) {
		this.overlay = createElement('canvas', {id: 'transform', className: 'overlay'});
		canvas.after(this.overlay);
	}

	// whether there is anything to transform
	get isEnabled() {
		return this.active;
	}

	enabled(on: boolean) {
		this.active = on;
		this.overlay.classList.toggle('hidden', !on);
		if (!on)
			this.end(false);
	}

	resize(size: float2) {
		this.overlay.width	= size.x;
		this.overlay.height	= size.y;
	}

	// a transform is under way (its box and handles may be anywhere, including off the picture)
	get transforming() {
		return !!this.xf;
	}

	//-------------------------------------------------------------------------
	// the menu
	//-------------------------------------------------------------------------

	// the Transform item, of what begins a transform (nothing, if there is nothing to transform; and nothing while transforms are off, unless
	// `shown`: what it has is then what needs no box, as the caller says)
	menu(children: CascadeItem[], shown = this.active): CascadeItem[] {
		return shown && children.length ? [{
			id:			'transform',
			face:		() => svgFace(cascadeIcons.transform),
			caption:	() => 'Transform',
			active:		() => !!this.xf,
			children:	() => children,
		}] : [];
	}

	// An item which begins a transform (of what `begin` makes a session of), and has its mode chosen in its strip. Choosing a mode starts
	// the transform unless it is already under way (what is `limit`ed is not offered the modes beyond it: a text layer's own transform can be
	// distorted, with perspective, but not warped, which needs it made into pixels); a warp that has been bent is applied before another mode is begun
	item(id: string, icon: string, caption: string, begin: () => TransformSession | undefined, limit: TransformLimit = 'any'): CascadeItem {
		const active = this.xf?.id === id;
		const mode = choiceItem({caption: 'Mode', get: () => this.mode, set: v => {
			this.mode = v;
			if (!active || !this.xf!.box.setMode(v))
				this.start(id, begin, limit);
			return false;
		}}, modeChoices(limit));
		return {
			id,
			face:		() => svgFace(active ? transformIcons[this.mode] : icon),
			caption:	() => caption,
			active:		() => active,
			select:		() => this.start(id, begin, limit),
			children:	mode.children,
		};
	}

	//-------------------------------------------------------------------------
	// free transform
	//-------------------------------------------------------------------------

	private async start(id: string, begin: () => TransformSession | undefined, limit: TransformLimit) {
		await this.end(true);	// (made an edit before the next is begun, which takes its pixels)
		const session = begin();
		if (!session)
			return;
		const box = new BoxTransform(session.box, this.mode, limit);
		this.mode = box.mode;
		this.xf = {id, session, box};
		this.input = Input.on(this.canvas).add({holds: true, press: e => this.press(e), hover: e => this.hover(e), key: e => this.key(e), draw: () => this.draw()}, Place.transform);
		session.update(box.carry);
	}

	// apply it (as an edit) or not, and give the pointer back to the tools
	// What a session that `begin` makes is of, flipped or turned, or cropped to `keep` (only a session of the whole picture can be), at once and
	// as one edit called `op` (after a transform under way, which is applied first). The whole picture (a session that is pinned) is turned
	// onto a canvas turned with it; anything else (a layer, what is selected, a channel) about the middle of its box, kept to whole pixels.
	async atOnce(op: string, begin: () => TransformSession | undefined, keep?: float2.extent) {
		const turn = op === 'rotateClockwise' || op === 'rotateAnticlockwise';
		if (!(turn || op === 'flipHorizontal' || op === 'flipVertical' || (op === 'crop' && keep)))
			return false;
		await this.end(true);
		const session = begin();
		if (!session)
			return false;
		if (op === 'crop' && !session.pinned) {
			await session.end();
			return false;
		}
		// (the box's own coordinates, from its corner, carried to the corner it then has)
		const {min} = session.box, {x: W, y: H} = session.box.size();
		const c = session.box.centre().sub(float2(H / 2, W / 2)), corner = !turn || session.pinned ? min : float2(Math.round(c.x), Math.round(c.y));
		const carry
			= op === 'flipHorizontal'		? float3x3(float3(-1, 0, 0), float3(0, 1, 0), float3(W, 0, 1))
			: op === 'flipVertical'			? float3x3(float3(1, 0, 0), float3(0, -1, 0), float3(0, H, 1))
			: op === 'rotateClockwise'		? float3x3(float3(0, 1, 0), float3(-1, 0, 0), float3(H, 0, 1))
			: op === 'rotateAnticlockwise'	? float3x3(float3(0, -1, 0), float3(1, 0, 0), float3(0, W, 1))
			: float3x3.translate(keep!.min.neg());
		const entry = await session.end(op === 'crop' ? carry : float3x3.translate(corner).matmul(carry).matmul(float3x3.translate(min.neg())), op === 'crop' ? keep : undefined);
		if (entry)
			this.history.push(entry, op);
		return true;
	}

	// (the transform is over at once, and its edit made when the pixels are carried, which takes a while the first time)
	end(apply: boolean): Promise<void> {
		if (!this.xf)
			return this.ending;
		const {session, box} = this.xf;
		this.xf = undefined;
		this.input?.remove();
		this.input = undefined;
		this.draw();
		const entry = session.end(apply && box.moved ? box.carry : undefined);
		return this.ending = Promise.all([this.ending, entry]).then(([, entry]) => {
			if (entry)
				this.history.push(entry, box.mode === 'warp' ? 'Warp' : session.label);
		});
	}

	private partAt(p: float2) {
		return this.xf!.box.part(p, HANDLE * (window.devicePixelRatio || 1) * this.host.pixelSize());
	}

	// what the pointer would take hold of
	private hover(e: PointerEvent) {
		const xf = this.xf;
		return xf && xf.box.cursor(this.partAt(this.host.toImage(e.clientX, e.clientY)), xf.session.pinned ? 'default' : 'move');
	}

	// A press, which a transform under way takes: a drag of the box, from where it was when the drag began, by what is under the
	// pointer and the mode
	private press(event: PointerEvent): Drag | true | undefined {
		const xf = this.xf;
		if (!xf || event.button !== 0)
			return;
		const start = this.host.toImage(event.clientX, event.clientY);
		const part = this.partAt(start);
		if (event.detail === 2 && (part.kind === 'inside' || part.kind === 'surface')) {
			this.end(true);
			return true;
		}
		// the whole document is where it is, whatever is done to it
		if (part.kind === 'inside' && xf.session.pinned)
			return true;
		// (by whole pixels, so that a layer only moved is not resampled; its edges or middle to guides near them, and a handle to them too)
		const bounds	= float2.extent.from(xf.box.quad);
		const to		= xf.box.drag(part, start, d => {
			d = this.host.snapMove?.(d, bounds) ?? d;
			return float2(Math.round(d.x), Math.round(d.y));
		});
		const q			= xf.box.quad;
		const handle	= part.kind === 'corner' ? q[part.i] : part.kind === 'edge' ? q[part.i].add(q[(part.i + 1) % 4]).scale(0.5) : part.kind === 'grid' ? xf.box.grid?.[part.i] : undefined;
		const off		= handle?.sub(start);	// (the handle is what lands on a guide, not the pointer)
		// (a box moved that stands somewhere: made bigger or smaller about its foot as it goes nearer or farther)
		const grows		= part.kind === 'inside' && !xf.box.grid ? xf.session.grows : undefined;
		const foot		= (q: float2[]) => q[2].add(q[3]).scale(0.5);
		const from		= foot(q);
		return {move: e => {
			let p = this.host.toImage(e.clientX, e.clientY);
			if (off && this.host.snap)
				p = this.host.snap(p.add(off)).sub(off);
			if (to(p, e)) {
				if (grows) {
					const at = foot(xf.box.quad), s = grows(from, at) ?? 1;
					xf.box.quad = xf.box.quad.map(c => at.add(c.sub(at).scale(s)));
				}
				xf.session.update(xf.box.carry);
			}
		}};
	}

	// Enter applies it, and Escape does not
	private key(e: KeyboardEvent) {
		if (e.key !== 'Enter' && e.key !== 'Escape')
			return false;
		this.end(e.key === 'Enter');
		return true;
	}

	//-------------------------------------------------------------------------
	// overlay: the box
	//-------------------------------------------------------------------------

	private draw() {
		const ctx = this.overlay.getContext('2d')!;

		ctx.clearRect(0, 0, this.overlay.width, this.overlay.height);
		const xf = this.xf;
		if (!this.active || !xf)
			return;

		const screen		= (p: float2) => this.host.toScreen(p);
		const pixelRatio	= window.devicePixelRatio || 1;
		const {edge, lines, handles} = xf.box.outline();

		// the box, with lines through it in thirds (or the warp's grid), and its handles
		ctx.save();
		ctx.globalAlpha = 0.5;
		ctx.lineWidth	= pixelRatio;
		ctx.strokeStyle = '#fff';
		ctx.beginPath();
		for (const [a, b] of lines) {
			const p = screen(a), q = screen(b);
			ctx.moveTo(p.x, p.y);
			ctx.lineTo(q.x, q.y);
		}
		ctx.stroke();
		ctx.restore();

		// the edge, white under black dashes
		const drawEdge = () => {
			ctx.beginPath();
			edge.map(screen).forEach((p, i) => i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y));
			ctx.closePath();
		};
		ctx.lineWidth = pixelRatio;
		ctx.setLineDash([]);
		ctx.strokeStyle = '#fff';
		drawEdge();
		ctx.stroke();
		ctx.setLineDash([4 * pixelRatio, 4 * pixelRatio]);
		ctx.strokeStyle = '#000';
		drawEdge();
		ctx.stroke();

		const r = 3.5 * pixelRatio;
		ctx.setLineDash([]);
		for (const h of handles.map(screen)) {
			ctx.fillStyle = '#fff';
			ctx.strokeStyle = '#000';
			ctx.fillRect(h.x - r, h.y - r, 2 * r, 2 * r);
			ctx.strokeRect(h.x - r, h.y - r, 2 * r, 2 * r);
		}
	}
}
