// The camera the 3D viewers share, and how the pointer moves it. Left drags pan and right drags turn, both about the point
// that was under the cursor when the button went down: a pan keeps that point under the cursor wherever it goes, and a
// turn orbits about it, so it stays where it was clicked. The wheel moves toward or away from the point under the cursor.
// One finger turns, and two pan and zoom.
import { float3, float4, float3x3, float3x4, float4x4, orthonormalise } from '@isopodlabs/maths/vector';
import type { GizmoHooks } from './gizmo.js';
import { Navigate, NavigateHooks, type At, type Press } from './navigate.js';

export interface OrbitHooks extends NavigateHooks {
	anchor(clientX: number, clientY: number): float3;	// the point under the cursor a drag or zoom holds on to
	size():			number;								// how big the model is, which bounds a zoom
}

export const DEFAULT_FOVY = 1 / Math.tan(Math.PI / 6);

export class Orbit extends Navigate<float3, OrbitHooks> {
	basis		= float3x3.identity();		// camera right, up and back
	eye			= float3(0, 0, 6);			// where the camera is
	fovy		= DEFAULT_FOVY;				// the cotangent of half the vertical field of view

	// The ray through a point of the canvas, in the camera's frame and unnormalised, so that a point d in front of the
	// camera and on that ray is at eye + basis * (ray * d).
	ray(clientX: number, clientY: number) {
		const rect	= this.canvas.getBoundingClientRect();
		const s		= this.fovy * rect.height;
		return float3(
			((clientX - rect.left) * 2 - rect.width) / s,
			((rect.bottom - clientY) * 2 - rect.height) / s,
			-1
		);
	}

	// where there is nothing under the cursor to hold on to: the point as far along its ray as center is in front
	along(clientX: number, clientY: number, center: float3, size: number) {
		const depth = Math.max(-center.sub(this.eye).dot(this.basis.z), size * 0.2);
		return this.basis.mul(this.ray(clientX, clientY)).scale(depth).add(this.eye);
	}

	// looking at target from distance away, along basis's back axis
	look(target: float3, distance: number, basis = float3x3.identity()) {
		this.basis	= basis;
		this.eye	= basis.z.scale(distance).add(target);
	}

	// the gizmo's view of this camera (see gizmo.ts): a turn is about the anchor at the middle of the canvas, as a drag's is
	// about the one under the cursor, and keeps the camera's distance from it
	gizmoHooks(): GizmoHooks {
		let pivot = float3(0, 0, 0);
		return {
			begin: () => {
				const rect	= this.canvas.getBoundingClientRect();
				pivot		= this.hooks.anchor(rect.left + rect.width / 2, rect.top + rect.height / 2);
			},
			rotation:		() => this.basis.transpose(),
			setRotation:	rotation => {
				this.basis	= rotation.transpose();
				this.eye	= pivot.add(this.basis.z.scale(this.eye.sub(pivot).len()));
				this.hooks.redraw();
			},
		};
	}

	toview(): float3x4 {
		return this.basis.to3x4(this.eye).inverse();
	}
	projection(center: float3, near?: number): float4x4 {
		const aspect = this.canvas.width / this.canvas.height
		const dist	= this.eye.sub(center).len(), s = this.hooks.size();
		const far	= dist + s * 40;
		near ??= Math.max(s * 1e-3, (dist - s * 2) * 0.5);
		return float4x4.perspective(this.fovy, aspect, near, far);
	}

	// where a point is on the page (relative to the canvas, x/w, y/w), and how far in front of the eye (w; behind it when not positive)
	pixelProjection() {
		// page (CSS) pixels: the backing store is scaled by the device's pixel ratio and the moving render scale
		const width = this.canvas.clientWidth, height = this.canvas.clientHeight;
		const persp = float4x4(
			float4(this.fovy * height / 2, 0, 0, 0),
			float4(0, -this.fovy * height / 2, 0, 0),
			float4(0, 0, -1, -1),
			float4(0, 0, -1, 0)
		);

		return float3.translate(float3(width / 2, height / 2, 0)).to4x4().matmul(persp).matmul(this.toview().to4x4());
	}

	protected anchorAt(clientX: number, clientY: number) {
		return this.hooks.anchor(clientX, clientY);
	}

	// a drag pans (left) or turns about the anchor (right, or a finger)
	protected grab(anchor: float3, event: Press) {
		const rotating	= event.button === 2 || event.pointerType === 'touch';
		// how far in front of the camera the anchor is, which a pan keeps
		const depth		= anchor.sub(this.eye).dot(this.basis.z.neg());
		let last		= {x: event.clientX, y: event.clientY};
		return (e: At) => {
			if (rotating) {
				// in css pixels, so how far a drag turns the model does not depend on the size the frame is drawn at
				const dx = e.clientX - last.x, dy = e.clientY - last.y;
				let turn = float3.rotate(this.basis.y, -dx * 0.01);
				turn = float3.rotate(turn.mul(this.basis.x), -dy * 0.01).matmul(turn);
				this.basis = turn.matmul(this.basis);
				orthonormalise(this.basis);
				this.eye = anchor.add(turn.mul(this.eye.sub(anchor)));
			} else {
				this.eye = anchor.sub(this.basis.mul(this.ray(e.clientX, e.clientY)).scale(depth));
			}
			last = {x: e.clientX, y: e.clientY};
			this.hooks.redraw();
		};
	}

	// (here a factor is of the distance: less than 1 is nearer)
	protected override pinchFactor(apart: number) {
		return 1 / apart;
	}

	protected zoom(anchor: float3, factor: number, event: At, near?: number) {
		const scale		= this.hooks.size();
		const offset	= this.eye.sub(anchor), dist = offset.len();
		// Close to a surface, zooming in stops closing on it by a fraction of the distance -- which never arrives -- and
		// steps along the cursor's ray instead, so it goes through the wall and into whatever is hollow behind it.
		near ??= scale * 0.05;
		const far = scale * 20;
		if (factor < 1 && dist * factor < near) {
			const ray = this.basis.mul(this.ray(event.clientX, event.clientY));
			this.eye = this.eye.add(ray.scale(near * (1 - factor) / ray.len()));
		} else {
			this.eye = anchor.add(offset.scale(Math.min(far, dist * factor) / dist));
		}
	}
}
