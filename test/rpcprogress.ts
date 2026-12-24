const {openPage, pause} = require('./pagehost');

// The page's side of a request to the extension (vscode_utils' RPC, and working() over it), in headless Chrome (npx tsc -b first, then
// npx ts-node -O '{"lib":["es2022","dom"]}' test/rpcprogress.ts): what the extension reports of its work reaches the Progress the request
// was given; an error it sends rejects (an AbortError as one); and the request's signal aborting, or working()'s cancel(), stops the wait
// at once and tells the extension which request it was.

let bad = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

(async () => {
	const problems: string[] = [], asked: any[] = [], cancels: number[] = [];
	let view: any;
	view = await openPage({
		modules: {S: '@isopodlabs/vscode_utils/webview/shared.js', U: '@isopodlabs/utilities/progress', W: 'common/work.js'},
		problems: (m: string) => problems.push(m),
		host: async (m: any, reply: (result: unknown) => void) => {
			if ('cancel' in m)
				return void cancels.push(m.cancel);
			asked.push(m);
			switch (m.command) {
				case 'ok':
					await view.send({progressId: m.requestId, fraction: 0.5, stage: 'half way'});
					await pause(30);
					return reply(42);
				case 'fail':
					return view.send({resultId: m.requestId, error: {name: 'RangeError', message: 'out of range'}});
				case 'abort':
					return view.send({resultId: m.requestId, error: {name: 'AbortError', message: 'given up'}});
				case 'slow':
					return;		// (answered only by being cancelled)
			}
		},
	});

	const run = (fn: string) => view.page.evaluate(`(async () => { const {S, U, W} = window; ${fn} })()`);

	const ok = await run(`
		const seen = [];
		const result = await S.RPC({command: 'ok'}, U.progress({report: (f, s) => seen.push([f, s])}));
		return {result, seen};
	`);
	check(ok.result === 42, `the answer comes back (${ok.result})`);
	check(ok.seen.some(([f, s]: [number, string]) => f === 0.5 && s === 'half way'), `what the extension reports reaches the request's progress (${JSON.stringify(ok.seen)})`);

	const failed = await run(`return S.RPC({command: 'fail'}).then(() => 'resolved', e => [e.name, e.message]);`);
	check(failed[0] === 'RangeError' && failed[1] === 'out of range', `an error the extension sends rejects with it (${failed})`);

	const aborted = await run(`return S.RPC({command: 'abort'}).then(() => 'resolved', e => [e.name, U.isAbort(e)]);`);
	check(aborted[1] === true, `an AbortError the extension sends rejects as one (${aborted})`);

	const before = cancels.length;
	const stopped = await run(`
		const c = new AbortController(), started = performance.now();
		const asking = S.RPC({command: 'slow'}, U.progress({signal: c.signal}));
		setTimeout(() => c.abort(), 50);
		return asking.then(() => 'resolved', e => [U.isAbort(e), performance.now() - started]);
	`);
	await pause(50);
	const slow = asked.filter(m => m.command === 'slow');
	check(stopped[0] === true && stopped[1] < 500, `the signal aborting stops the wait at once, with an AbortError (${stopped})`);
	check(cancels.length === before + 1 && cancels.at(-1) === slow.at(-1)?.requestId, `and tells the extension which request (${cancels.at(-1)} of ${slow.at(-1)?.requestId})`);

	const job = await run(`
		const asking = W.working('Asking', p => S.RPC({command: 'slow'}, p));
		setTimeout(() => asking.cancel(), 150);
		return asking.then(() => 'resolved', e => U.isAbort(e));
	`);
	await pause(50);
	check(job === true && cancels.length === before + 2 && cancels.at(-1) === asked.filter(m => m.command === 'slow').at(-1)?.requestId, `working()'s cancel reaches the request it is waiting on (${job}, ${cancels.length - before} cancels)`);
	const busy = await view.page.$eval('#busy', (e: Element) => e.classList.contains('on'));
	check(!busy, 'and the work is taken off the page');

	check(problems.length === 0, `no problems ${problems.join('; ')}`);
	await view.page.browser().close();
	console.log(bad ? `${bad} failed` : 'all passed');
	process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
