// Names over a 3D view (the scad viewer's parts, the mesh viewer's objects), each in a box hung by a line from a point of the model,
// kept above it as the view turns. A label whose point the model hides is dimmed: that is asked of the page's picker once the view has
// been still a moment, since a pick a label each frame would cost a moving view too much. The styles are scad.css's.
import { createElement, createSVGElement, setAttributes } from '@isopodlabs/vscode_utils/webview/shared.js';
import { float3, float4, float4x4 } from '@isopodlabs/maths/vector';
import type { Orbit } from './orbit.js';

export interface Label {
	name:		string;
	anchor:		{x: number, y: number, z: number};
	title?:		string;			// what hovering over it says, when it has more to say than its name
}

export interface LabelHooks {
	seen(clientX: number, clientY: number): float3 | undefined;		// the model's surface seen at a point of the page, if any
	click?(label: Label): void;
}

// how far a box sits above and to the right of its point, in pixels; how long the view is still before the labels are checked
const RISE		= 26;
const SHIFT		= 10;
const SETTLE_MS	= 150;
// how far from its point (in pixels at its distance) the surface seen there may be for the point to count as seen
const SEEN_PIXELS = 4;

class Item {
	anchor: float3;
	box:	HTMLElement;
	line:	SVGLineElement;
	dot:	SVGCircleElement;
	occluded = false;		// the model hides its point: drawn dimmed
	
	constructor(public label: Label, click?: (label: Label)=>void) {
		this.anchor	= float3(label.anchor.x, label.anchor.y, label.anchor.z);
		this.box	= createElement('div', {
			className:		'scad-label',
			textContent:	label.name,
			title:			label.title ?? label.name,
		});
		if (click)
			this.box.addEventListener('click', () => click(label));
		this.line	= createSVGElement('line');
		this.dot	= createSVGElement('circle', {'r': '2.5'});
	}

	place(x: number, y: number, top: number) {
		const h = this.box.offsetHeight, left = x + SHIFT;
		this.box.style.left	= `${left}px`;
		this.box.style.top	= `${top}px`;
		setAttributes(this.line,	{x1: x,	y1: y, x2: left, y2: top + h });
		setAttributes(this.dot,		{cx: x,	cy: y});
	}
	show(show: boolean) {
		this.box.style.display = this.line.style.display = this.dot.style.display = show ? '' : 'none';
	}
	check(
		proj: float4x4,
		pixel: number,
		seenhook: (v: float4) => float3 | undefined,
	) {
		const at = proj.mul(this.anchor.extend(1));
		if (at.w < 1e-6)
			return;
		const seen = seenhook(at);
		this.occluded = !seen || seen.sub(this.anchor).len() > SEEN_PIXELS * pixel * at.w;
		for (const e of [this.box, this.line, this.dot])
			e.classList.toggle('occluded-part', this.occluded);
	}
}

export class Labels {
	on			= true;
	private layer	= createElement('div');
	private leaders	= createSVGElement('svg');
	private items:	Item[] = [];
	private settle?: ReturnType<typeof setTimeout>;

	constructor(private orbit: Orbit, private hooks: LabelHooks) {
		this.layer.id = 'scad-labels';
		this.layer.append(this.leaders);
		orbit.canvas.after(this.layer);
	}

	get count() {
		return this.items.length;
	}

	set(labels: Label[]) {
		for (const i of this.items) {
			i.box.remove();
			i.line.remove();
			i.dot.remove();
		}
		this.items = labels.map(label => {
			const item = new Item(label, this.hooks.click);
			this.leaders.append(item.line, item.dot);
			this.layer.append(item.box);
			return item;
		});
	}

	// Each label where the view now puts it: its box above its point, moved up past those already placed and the other labels' points,
	// so none covers another or where another points. Which the model hides is asked once the view stops.
	place() {
		const show = this.on && this.items.length > 0;
		this.layer.classList.toggle('hidden', !show);
		clearTimeout(this.settle);
		if (!show)
			return;
		const proj = this.orbit.pixelProjection();
		// those behind the eye are not drawn; the rest are shown before their boxes are measured
		const shown = this.items.flatMap(item => {
			const at = proj.mul(item.anchor.extend(1));
			const ahead = at.w >= 1e-6;
			item.show(ahead);
			return ahead ? [{item, x: at.x / at.w, y: at.y / at.w}] : [];
		}).sort((a, b) => a.y - b.y);

		const placed: DOMRect[] = [];
		const points = shown.map(({x, y}) => new DOMRect(x - 4, y - 4, 8, 8));
		for (const [n, {item, x, y}] of shown.entries()) {
			const box = item.box;
			const w = box.offsetWidth, h = box.offsetHeight, left = x + SHIFT;
			let top = y - RISE - h;
			for (let moved = true; moved;) {
				moved = false;
				for (const r of [...placed, ...points.filter((_, i) => i !== n)]) {
					if (left < r.right && left + w > r.left && top < r.bottom && top + h > r.top) {
						top = r.top - h - 2;
						moved = true;
					}
				}
			}
			placed.push(new DOMRect(left, top, w, h));
			item.place(x, y, top);
		}
		this.settle = setTimeout(() => this.check(), SETTLE_MS);
	}

	// which points the model hides: those where the surface seen is not the point
	private check() {
		const proj = this.orbit.pixelProjection();
		const rect = this.orbit.canvas.getBoundingClientRect();
		const pixel = 2 / (this.orbit.fovy * rect.height);
		const seen = (at: float4) => this.hooks.seen(rect.left + at.x / at.w, rect.top + at.y / at.w);
		for (const item of this.items)
			item.check(proj, pixel, seen);
	}
}
