// Work that takes a while, shown over the picture while it goes on. It is of the page and not of a mode, so that what does the work
// (the modes, the tools, the neural networks) can all use it without any of them importing the others.

import { vscode, createElement, $ } from '@isopodlabs/vscode_utils/webview/shared.js';
import { progress as makeProgress, part, isAbort, type Progress } from '@isopodlabs/utilities/progress';
export { part, isAbort, type Progress };

/** A promise that can be cancelled: it then rejects with an AbortError. */
export type CancelablePromise<T> = Promise<T> & {cancel(): void};

// What is being worked on, latest last, which is the one shown: a spinner, what it is, and how far it has got where that is known (0..1).
// It fades in only once the work has gone on for a moment, so that what is quick does not flash it; and its spinner turns without the
// page, so it shows the page is busy even while the work keeps the page from doing anything else.
const jobs: {label: string, fraction?: number}[] = [];

let busyBox: HTMLElement | undefined;
const nextFrame = () => new Promise<void>(resolve => { requestAnimationFrame(() => resolve()); setTimeout(resolve, 100); });

/** Work shown over the picture while it goes on, as `label` (or the stage the work names). The work is given a Progress to tell
 *  as it gets on: that waits for a frame once the work has had its slice, which work that keeps the page busy needs to let it show.
 *  `cancel()` on the result takes the work off the page at once and aborts the progress's signal; `progress` then throws an
 *  AbortError, which stops the work (an RPC given it stops waiting and tells the extension), and the promise rejects with it. */
export function working<T>(label: string, work: (progress: Progress) => T | Promise<T>): CancelablePromise<T> {
	if (!busyBox) {
		busyBox = createElement('div', {
			id: 'busy',
			innerHTML: '<svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="8"/></svg><span class="busy-label"></span><span class="busy-bar"><span></span></span>'
		});
		$('viewport').parentElement!.append(busyBox);
	}

	const job: {label: string, fraction?: number} = {label};
	const controller = new AbortController();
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

	const done = () => {
		const i = jobs.indexOf(job);
		if (i >= 0) {
			jobs.splice(i, 1);
			showWork();
		}
	};
	const progress = makeProgress({
		signal: controller.signal,
		pause:	nextFrame,
		report: (fraction, stage) => {
			job.label		= stage ?? label;
			job.fraction	= fraction;
			showWork();
		},
	});

	showWork();
	const promise = (async () => {
		await nextFrame();
		controller.signal.throwIfAborted();
		const result = await work(progress);
		controller.signal.throwIfAborted();
		return result;
	})().finally(done) as CancelablePromise<T>;

	promise.cancel = () => {
		controller.abort();
		done();
	};
	return promise;
}

export class JobQueue {
	queue:	Promise<unknown> = Promise.resolve();
	latest	= new Map<string, {cancel(): void}>();

	// (`after` is done after each job, however it ends, before the next begins)
	constructor(private after?: () => Promise<void>) {}

	add<T>(label: string, work: (progress: Progress) => Promise<T>, supersede?: string): Promise<T | undefined> {
		const before = this.queue;
		const job = working(label, async progress => {
			await before;
			try {
				await progress(0);	// (which is cancelled by now if this was superseded while it waited)
				return await work(progress);
			} finally {
				await this.after?.();
			}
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
			if (!isAbort(e))
				vscode.postMessage({command: 'error', message: e instanceof Error ? e.message : String(e)});
			return undefined;
		});
	}
}
