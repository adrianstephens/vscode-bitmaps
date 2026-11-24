// Work that takes a while, shown over the picture while it goes on. It is of the page and not of a mode, so that what does the work
// (the modes, the tools, the neural networks) can all use it without any of them importing the others.

import { vscode, createElement, RPC, $, type CancelablePromise } from '@isopodlabs/vscode_utils/webview/shared.js';
export type { CancelablePromise };

// What is being worked on, latest last, which is the one shown: a spinner, what it is, and how far it has got where that is known (0..1).
// It fades in only once the work has gone on for a moment, so that what is quick does not flash it; and its spinner turns without the
// page, so it shows the page is busy even while the work keeps the page from doing anything else.
const jobs: {label: string, fraction?: number}[] = [];

let busyBox: HTMLElement | undefined;
const nextFrame = () => new Promise<void>(resolve => { requestAnimationFrame(() => resolve()); setTimeout(resolve, 100); });

export type Progress = (fraction: number) => Promise<void>;

export function scaledProgress(progress: Progress, from: number, to: number) {
	return (p: number) => progress(from + (to - from) * p);
}

/** Work shown over the picture while it goes on, as `label`. The work is told `progress(fraction)` as it gets on, where it knows how far
 *  it has got; waiting on that gives the page a frame to show it, which work that keeps the page busy needs between its parts.
 *  `cancel()` on the result takes the work off the page at once; `progress` then throws an AbortError, which stops the work, and the
 *  promise rejects with it once the work is over (work that never reports runs to its end, with nothing taken of it). */
export function working<T>(label: string, work: (progress: (fraction: number) => Promise<void>) => T | Promise<T>): CancelablePromise<T> {
	if (!busyBox) {
		busyBox = createElement('div', {
			id: 'busy',
			innerHTML: '<svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="8"/></svg><span class="busy-label"></span><span class="busy-bar"><span></span></span>'
		});
		$('viewport').parentElement!.append(busyBox);
	}

	const job: {label: string, fraction?: number} = {label};
	jobs.push(job);

	const busy = busyBox;
	function showWork() {
		const job = jobs[jobs.length - 1];
		busy.classList.toggle('on', !!job);
		if (job) {
			const known = job.fraction !== undefined;
			busy.querySelector('.busy-label')!.textContent = known ? `${job.label} ${Math.round(job.fraction! * 100)}%` : job.label;
			busy.classList.toggle('known', known);
			(busy.querySelector('.busy-bar span') as HTMLElement).style.width = `${(job.fraction ?? 0) * 100}%`;
		}
	}

	let cancelled = false;
	let inner: any;		// what the work returned: if it can be cancelled (an RPC), cancelling reaches it
	const done = () => {
		const i = jobs.indexOf(job);
		if (i >= 0) {
			jobs.splice(i, 1);
			showWork();
		}
	};
	const check = () => {
		if (cancelled)
			throw new DOMException('Cancelled', 'AbortError');
	};

	showWork();
	const promise = (async () => {
		await nextFrame();
		check();
		inner = work(fraction => {
			check();	// (thrown at once, for the callers that do not wait on it)
			job.fraction = fraction;
			showWork();
			return nextFrame();
		});
		const result = await inner;
		check();
		return result;
	})().finally(done) as CancelablePromise<T>;

	promise.cancel = () => {
		cancelled = true;
		inner?.cancel?.();
		done();
	};
	return promise;
}

export class JobQueue {
	queue:	Promise<unknown> = Promise.resolve();
	latest	= new Map<string, {cancel(): void}>();

	add<T>(label: string, work: (progress: Progress) => Promise<T>, supersede?: string): Promise<T | undefined> {
		const before = this.queue;
		const job = working(label, async progress => {
			await before;
			await progress(0);	// (which is cancelled by now if this was superseded while it waited)
			return await work(progress);
		});
		if (supersede) {
			this.latest.get(supersede)?.cancel();
			this.latest.set(supersede, job);
			// (so that it does not keep the result)
			const forget = () => {
				if (this.latest.get(supersede) === job)
					this.latest.delete(supersede);
			};
			job.then(forget, forget);
		}
		this.queue = job.catch(() => {});
		return job.catch(e => {
			if (e?.name !== 'AbortError')
				vscode.postMessage({command: 'error', message: e instanceof Error ? e.message : String(e)});
			return undefined;
		});
	}
}
