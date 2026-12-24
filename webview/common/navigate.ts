// How the pointer moves a picture's view: the part the 2D view (pan.ts) and the 3D cameras (orbit.ts) have in common. A press
// of the left button or the right takes hold of the point of the picture under the cursor -- the anchor -- and a drag moves
// the view about it; the wheel zooms about it. What an anchor is, and what holding on to it means, is the view's own: a
// point of the image, or of space. A right button let go without having moved is a click, for a menu.
//
// What has the pointer and the keys over an element is a stack (Input): the view at the bottom, and over it whatever else takes presses
// there -- the tools, an editor, a transform under way. A press, the wheel, a right click, the cursor and a key go to the top of the stack
// first, and down it until one takes them.
//
// Fingers: one is the left button, but its press waits until it moves, or is let go (a tap), so that it can turn out to be something else.
// Held still, it is a right click. With a second it is a pinch, which zooms and moves the view at once; a drag the first had begun ends.

import { float2 } from '@isopodlabs/maths/vector';

const CLICK = 4;	// how far (in window pixels) the pointer may go between press and release for it to be a click
const TAP	= 8;	// and a finger, which is less steady
const HELD	= 500;	// how long (ms) a finger is held still for a right click

// a point of the window; and what a press is, as far as the view is concerned
export interface At { clientX: number; clientY: number }
export interface Press extends At { button: number; pointerType?: string }

// two fingers: the point midway between them, and how far apart they are
export interface Pinch extends At { apart: number }
// what follows a pinch that has been taken, until a finger is lifted
export interface PinchDrag {
	move(to: Pinch): void;
	end(): void;
}

// what follows a press that has been taken, until the button is let go
export interface Drag {
	coalesced?:	boolean;							// it has every point the pointer passed through, not only where it is at each frame
	move?(e: PointerEvent): void;
	end?(e: PointerEvent, moved: boolean): void;	// let go, or the pointer lost (cancelled, or a menu took the release); whether it went further than a click
}

// something in the stack over an element
export interface InputLayerHooks {
	holds?:		boolean;										// it has the picture while it is in the stack: those under it are told (covered)
	press?(e: PointerEvent): Drag | true | undefined;			// it takes the press, and follows it with a drag (or has done what it does with it); undefined: it is for those under it
	hover?(e: PointerEvent): string | undefined;				// the pointer is over it: the cursor it shows there; undefined: what those under it show (which have the pointer too)
	leave?():	void;											// the pointer has gone, or one over it shows its cursor now
	wheel?(e: WheelEvent): boolean;								// it takes the wheel
	pinch?(from: Pinch): PinchDrag | undefined;					// it takes two fingers, and follows them
	menu?(e: MouseEvent): boolean;								// it takes the right click (or a finger held still: its press): the browser's menu is not shown, and those under it do not see it
	key?(e: KeyboardEvent): boolean;							// it takes a key (not one typed into a field, which is the field's)
	keyUp?(e: KeyboardEvent): boolean;
	covered?(by: number | undefined): void;						// the place of the nearest layer over it that holds the picture, or undefined if none does
	draw?(): void;
}

export interface CoordinateInterface {
	toScreen(p: float2):						float2;				// a point of the image, in canvas pixels
	pixelSize():								number;				// how long a canvas pixel is, in the image's pixels
	toImage(x: number, y: number):				float2;				// image coordinates, not whole pixels
}

// where layers are in the stack, from the bottom: 
export const Place = {
	page:		0,	// the page's own (the menu),
	view:		1,	// the view,
	tools:		2,	// the tools,
	editor:		3,	// an editor over the picture,
	guides:		4,	// the grid's strips and the guides (which are there with an editor),
	transform:	5,	// a transform under way,
	panning:	6,	// the view again while it is held on to (Space),
	fan:		7,	// the 3D view of a picture's layers, where a press chooses a sheet
} as const;

const mac = navigator.platform.toLowerCase().includes('mac');
export const command	= (e: {metaKey: boolean, ctrlKey: boolean}) => mac ? e.metaKey : e.ctrlKey;
export const ctrlClick	= (e: {ctrlKey: boolean}) => mac && e.ctrlKey;

// a key typed into a field (or its copy and paste), which is the field's
export function typing(target: EventTarget | null) {
	const t = target as HTMLElement | null;
	return !!t?.tagName && (t.isContentEditable || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT'
		|| (t.tagName === 'INPUT' && !['checkbox', 'radio', 'range', 'button', 'color'].includes((t as HTMLInputElement).type)));
}

// When the page last gained the focus. Clicking an inactive window activates it first, so the page has the focus when that click arrives,
// but the click's time (when it was made) is before the focus's: a press from before the focus is the one that gave it, not meant for the tools
let focusedAt = -Infinity;
window.addEventListener('focus', e => focusedAt = e.timeStamp);

export interface InputLayer {
	enabled:	boolean;
	layer:		InputLayerHooks;
	place:		number;
	by?:		number
	remove():	void;
};

export class Input {
	private static readonly all = new WeakMap<HTMLElement | SVGElement, Input>();

	// the stack over an element (made the first time it is asked for)
	static on(element: HTMLElement | SVGElement) {
		let input = this.all.get(element);
		if (!input)
			this.all.set(element, input = new Input(element));
		return input;
	}

	private layers:		InputLayer[] = [];				// from the top
	private hovered		= new Set<InputLayerHooks>();	// those the pointer is over, as the last move had it
	private drag:		Drag | undefined;				// a press being followed
	private finish:		((e?: PointerEvent) => void) | undefined;	// ends it, where the pointer is or where it last was
	private last:		{e: PointerEvent, element: HTMLElement} | undefined;	// where the pointer last moved, for the cursor
	private fingers		= new Map<number, PointerEvent>();	// those down, where each is now
	private waiting:	number | undefined;					// the timer of a finger whose press has yet to be made
	private pinching:	PinchDrag | undefined;

	private constructor(element: HTMLElement | SVGElement) {
		this.include(element);
		window.addEventListener('keydown', e => {
			if (!e.defaultPrevented && !typing(e.target) && this.layers.some(({layer, enabled}) => enabled && layer.key?.(e)))
				e.preventDefault();
		});
		window.addEventListener('keyup', e => {
			if (this.layers.some(({layer, enabled}) => enabled && layer.keyUp?.(e)))
				e.preventDefault();
		});
	}

	// Another element whose pointer is this stack's: something over the first, as part of the picture (an editor's drawing)
	include(element: HTMLElement | SVGElement) {
		const el = element as HTMLElement;		// (as one or the other has, it has a style)
		Input.all.set(el, this);
		el.addEventListener('pointerdown', e => {
			if (!document.hasFocus() || e.timeStamp <= focusedAt)
				return;
			if (e.pointerType === 'touch')
				this.finger(e, el);
			else if (!this.fingers.size)
				this.down(e, el);
		});
		el.addEventListener('pointermove', e => {
			if (e.pointerType === 'touch')		// (a finger is only there while it is down)
				return;
			this.last = {e, element: el};
			if (!this.drag)
				this.hover(e, el);
		});
		el.addEventListener('pointerleave', () => {
			if (!this.drag)
				this.leave(new Set());
		});
		el.addEventListener('wheel', e => {
			if (this.layers.some(({layer, enabled}) => enabled && layer.wheel?.(e)))
				e.preventDefault();
		}, {passive: false});
		el.addEventListener('contextmenu', e => {
			// (some browsers send this for a finger held still, some do not: see finger)
			if (!document.hasFocus() || (e as PointerEvent).pointerType === 'touch' || (this.layers.some(({layer, enabled}) => enabled && layer.menu?.(e))))
				e.preventDefault();
		});
	}

	// A layer, over those already at its place, until the function this gives back is called
	add(layer: InputLayerHooks, place: number = Place.view): InputLayer {
		const i = this.layers.findIndex(l => l.place <= place);
		const layer1: InputLayer = {enabled: true, place, layer, remove: () => {
			const i = this.layers.findIndex(l => l.layer === layer);
			if (i >= 0) {
				this.layers.splice(i, 1);
				if (this.hovered.delete(layer))
					layer.leave?.();
				this.changed();
			}
		}};
		this.layers.splice(i < 0 ? this.layers.length : i, 0, layer1);
		this.changed();
		return layer1;
	}

	// A press, offered to the layers at or under a place, from the top, until one takes it
	press(e: PointerEvent, place = Infinity): Drag | true | undefined {
		for (const l of this.layers) {
			const taken = l.place <= place ? l.enabled && l.layer.press?.(e) : undefined;
			if (taken)
				return taken;
		}
	}

	// a press taken by a layer is being followed (or fingers are down)
	get dragging() {
		return !!this.drag || this.fingers.size > 0;
	}

	// the cursor shown again, as the layers have it now (one has changed what it shows)
	refresh() {
		if (this.last && !this.drag)
			this.hover(this.last.e, this.last.element);
	}
	draw() {
		for (const {layer, enabled} of this.layers) {
			if (enabled)
				layer.draw?.();
		}
	}

	private hover(e: PointerEvent, element: HTMLElement) {
		let cursor: string | undefined;
		const now = new Set<InputLayerHooks>();
		for (const {layer, enabled} of this.layers) {
			if (enabled && layer.hover) {
				now.add(layer);
				if ((cursor = layer.hover?.(e)) !== undefined)
					break;
			}
		}
		this.leave(now);
		element.style.cursor = cursor ?? '';
	}

	// those the pointer was over and is not now are told
	private leave(now: Set<InputLayerHooks>) {
		for (const layer of this.hovered) {
			if (!now.has(layer))
				layer.leave?.();
		}
		this.hovered = now;
	}

	// those which care are told what holds the picture over them, and the cursor is shown as it now is
	private changed() {
		let over: number | undefined;
		for (const l of this.layers) {
			if (l.by !== over) {
				l.by = over;
				l.layer.covered?.(over);
			}
			if (l.layer.holds && l.enabled)
				over = l.place;
		}
		this.refresh();
	}

	private finger(down: PointerEvent, element: HTMLElement) {
		if (this.drag && !this.fingers.size)		// (the mouse or a pen has it)
			return;
		this.fingers.set(down.pointerId, down);
		element.setPointerCapture(down.pointerId);

		// the press, if it was waiting to be made
		const press = () => {
			if (this.waiting === undefined)
				return false;
			clearTimeout(this.waiting);
			this.waiting = undefined;
			return true;
		};
		const between = (): Pinch => {
			const [a, b] = this.fingers.values();
			return {clientX: (a.clientX + b.clientX) / 2, clientY: (a.clientY + b.clientY) / 2, apart: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)};
		};

		if (this.fingers.size === 1) {
			this.waiting = window.setTimeout(() => {
				this.waiting = undefined;
				this.layers.some(({layer, enabled}) => enabled && layer.menu?.(down));
			}, HELD);
		} else {
			press();
			this.finish?.();
			if (this.fingers.size === 2) {
				const from = between();
				for (const {layer, enabled} of this.layers)
					if (enabled && (this.pinching = layer.pinch?.(from)))
						break;
			}
		}

		const move = (e: PointerEvent) => {
			if (e.pointerId !== down.pointerId)
				return;
			this.fingers.set(e.pointerId, e);
			if (this.pinching)
				this.pinching.move(between());
			else if (this.waiting !== undefined && Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) >= TAP && press())
				this.down(down, element);
		};
		const up = (e: PointerEvent) => {
			if (e.pointerId !== down.pointerId)
				return;
			element.removeEventListener('pointermove', move);
			element.removeEventListener('pointerup', up);
			element.removeEventListener('pointercancel', up);
			element.removeEventListener('lostpointercapture', up);
			if (press() && e.type === 'pointerup') {
				this.down(down, element);
				this.finish?.(e);
			}
			this.fingers.delete(e.pointerId);
			this.pinching?.end();
			this.pinching = undefined;
		};
		element.addEventListener('pointermove', move);
		element.addEventListener('pointerup', up);
		element.addEventListener('pointercancel', up);
		element.addEventListener('lostpointercapture', up);
	}

	private down(down: PointerEvent, element: HTMLElement) {
		// (Ctrl with the left button, on a Mac, is the right button's click: it is for the menu, not for a drag)
		if (this.drag || (down.button === 0 && ctrlClick(down)))
			return;
		const drag = this.press(down);
		if (!drag || drag === true)
			return;

		if (down.pointerType !== 'touch')		// (a finger's is taken already)
			element.setPointerCapture(down.pointerId);
		this.drag = drag;
		let moved = false, last = down;
		const move = (e: PointerEvent) => {
			if (e.pointerId !== down.pointerId)
				return;
			moved ||= Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) >= CLICK;
			const events = drag.coalesced ? e.getCoalescedEvents?.() ?? [] : [];
			for (const c of events.length ? events : [e])
				drag.move?.(c);
			last = e;
		};
		// the end of a drag is the pointer's release, or its capture being lost (a context menu opening takes the release)
		const end = (e: PointerEvent) => {
			if (e.pointerId === down.pointerId)
				finish(e);
		};
		const finish = this.finish = (e = last) => {
			if (this.drag !== drag)
				return;
			this.drag = this.finish = undefined;
			element.removeEventListener('pointermove', move);
			element.removeEventListener('pointerup', end);
			element.removeEventListener('pointercancel', end);
			element.removeEventListener('lostpointercapture', end);
			drag.end?.(e, moved);
			this.refresh();
		};
		element.addEventListener('pointermove', move);
		element.addEventListener('pointerup', end);
		element.addEventListener('pointercancel', end);
		element.addEventListener('lostpointercapture', end);
	}
}

export interface NavigateHooks {
	redraw():		void;								// the view has moved
	dragStart?():	void;
	contextMenu?(clientX: number, clientY: number): void;	// a right click (not a drag)
	click?(clientX: number, clientY: number): void;			// a left click (not a drag)
	zoomed?(clientX: number, clientY: number): void;
	home?():		void;								// the view put where it starts
}

// (a layer of the pointer's stack, which whoever has the view puts there)
export abstract class Navigate<A, H extends NavigateHooks = NavigateHooks, E extends Element = HTMLCanvasElement> implements InputLayerHooks {
	dragging	= false;
//	enabled		= true;						// a view which is not in use leaves the pointer and the wheel to the page

	constructor(public canvas: E, protected hooks: H) {}

	// the point of the picture under a point of the window, which a drag or a zoom holds on to
	protected abstract anchorAt(clientX: number, clientY: number): A;
	// a press of this button on the anchor: how the view follows the pointer from then on; undefined if the button does
	// nothing to the view
	protected abstract grab(anchor: A, event: Press): ((event: At) => void) | undefined;
	// the view zoomed about the anchor, by this factor (as the wheel or a pinch gives it); in 3D, no nearer to it than `near`
	protected abstract zoom(anchor: A, factor: number, event: At, near?: number): void;

	// the view put where it starts, or to fit what it shows; or to the size things are (for a 2D view, 100%)
	fit() {
		this.hooks.home?.();
	}
	reset() {
		this.fit();
	}

	// Hold on to the point under the pointer: the drag that moves the view about it, which does nothing more when it is let go. (What
	// something over the picture, with its own idea of a click, uses.)
	hold(event: PointerEvent): Drag | undefined {
		if (event.button !== 0 && event.button !== 2)
			return;
		const move = this.grab(this.anchorAt(event.clientX, event.clientY), event);
		if (!move)
			return;
		this.dragging = true;
		this.hooks.dragStart?.();
		return {move, end: () => { this.dragging = false; }};
	}

	press(event: PointerEvent): Drag | undefined {
		const hold = this.hold(event);
		if (!hold)
			return;
		return {
			move: hold.move,
			end: (e, moved) => {
				hold.end?.(e, moved);
				if (!moved) {
					if (event.button === 2)
						this.hooks.contextMenu?.(event.clientX, event.clientY);
					else
						this.hooks.click?.(event.clientX, event.clientY);
				}
			},
		};
	}

	// (a right click is a turn of the camera, or a click for the menu: which, it knows when the button is let go; a finger's is the menu's)
	menu(event: MouseEvent) {
		if ((event as PointerEvent).pointerType === 'touch')
			this.hooks.contextMenu?.(event.clientX, event.clientY);
		return !!this.hooks.contextMenu;
	}

	// Two fingers hold on to the point between them: it stays between them as they move, and what is around it grows as they part
	pinch(from: Pinch): PinchDrag {
		const anchor = this.anchorAt(from.clientX, from.clientY);
		this.dragging = true;
		this.hooks.dragStart?.();
		return {
			move: to => {
				this.zoom(anchor, this.pinchFactor(Math.max(to.apart, 1) / Math.max(from.apart, 1)), from, 0);
				this.grab(anchor, {button: 0, clientX: from.clientX, clientY: from.clientY})?.(to);
				from = to;
				this.hooks.redraw();
			},
			end: () => { this.dragging = false; },
		};
	}

	// how far fingers this many times as far apart zoom
	protected pinchFactor(apart: number) {
		return apart;
	}

	// how far the wheel zooms (more than 1 is nearer)
	protected wheelFactor(event: WheelEvent) {
		return 1.01 ** -event.deltaY;
	}

	// the view zoomed about a point of the window, which stays where it is (a key, or the wheel)
	zoomAbout(clientX: number, clientY: number, factor: number) {
		this.zoom(this.anchorAt(clientX, clientY), factor, {clientX, clientY});
		this.hooks.redraw();
		this.hooks.zoomed?.(clientX, clientY);
	}

	wheel(event: WheelEvent) {
		this.zoomAbout(event.clientX, event.clientY, this.wheelFactor(event));
		return true;
	}
}
