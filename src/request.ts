/** fetch, for what comes from the network. VS Code's own first has a worker read the system's certificates, and in an extension host started by
 *  the debugger (--inspect-brk) that worker waits for a debugger of its own, which never comes: nothing fetched there would ever arrive, nor
 *  its signal be heeded. So there it is the fetch that VS Code's is in place of. */
export const request: typeof fetch = (input, init) => {
	const {process, __vscodeOriginalFetch} = globalThis as any;		// (a web page has neither)
	const debugged = process?.execArgv?.some((arg: string) => arg.startsWith('--inspect-brk'));
	return (debugged && __vscodeOriginalFetch || fetch)(input, init);
};
