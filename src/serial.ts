// Printing over a serial port to a Marlin printer, with no dependency: the port is a tty device file (opened with fs, set to its baud
// rate with stty, read and written as tty streams). Lines go out numbered and checksummed (Marlin asks for a resend of any it
// misses), a few in flight at once, each answered by an `ok`; temperatures are asked for between them.

import * as fs from 'fs';
import * as tty from 'tty';
import {execFile} from 'child_process';

// the serial devices there are (USB adapters and CDC boards; not the Bluetooth ports macOS lists)
export function listPorts(): string[] {
	let names: string[];
	try {
		names = fs.readdirSync('/dev');
	} catch {
		return [];
	}
	const pattern = process.platform === 'darwin' ? /^cu\.(usb|wch|SLAB)/ : /^tty(USB|ACM)/;
	return names.filter(name => pattern.test(name)).sort().map(name => `/dev/${name}`);
}

function stty(port: string, settings: string[]) {
	return new Promise<void>((resolve, reject) =>
		execFile('stty', [process.platform === 'darwin' ? '-f' : '-F', port, ...settings], error => error ? reject(new Error(`stty ${port}: ${error.message}`)) : resolve())
	);
}

export interface Temperatures { nozzle?: number, nozzleTarget?: number, bed?: number, bedTarget?: number }

export interface PrintEvents {
	progress?(sent: number, total: number): void;	// lines the printer has taken, of all
	temperatures?(t: Temperatures): void;
	message?(line: string): void;					// what the printer says besides oks and temperatures
}

export interface PrintOptions extends PrintEvents {
	baud?:		number;
	lines?:		number;		// lines in flight at once (4)
	bytes?:		number;		// the most bytes in flight (the printer's input buffer is not much more) (200)
	startup?:	number;		// ms to wait for the printer to answer after the port is opened, as many boards restart then (15000)
	poll?:		number;		// ms between temperature requests (2000)
	/** write the program to the printer's SD card (M28 … M29) instead of printing it, and start it from there if `start`: the printer
	 *  then prints on its own and the port is free. `name` is a short (8.3) file name. */
	sd?:		{name: string, start?: boolean};
	/** after the printer answers, ask it to change to this baud rate (M575: only some firmware has it); if it does not, the rate stays */
	faster?:	number;
}

// The program as lines to send: comments and blank lines gone
export function programLines(text: string) {
	const lines: string[] = [];
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.replace(/;.*/, '').trim();
		if (line && !/^M110\b/i.test(line))
			lines.push(line);
	}
	return lines;
}

// The temperatures the program begins by setting (before its first extruding move), as the commands that set them without waiting
function startTemperatures(lines: string[]) {
	let nozzle = 0, bed = 0;
	for (const line of lines) {
		if (/^G0?1\b.*\bE/i.test(line))
			break;
		const set = /^M(104|109|140|190)\b.*?\b[SR]\s*(\d+(?:\.\d+)?)/i.exec(line);
		if (!set)
			continue;
		if (+set[2] > 0 && /^M(104|109)$/.test(`M${set[1]}`))
			nozzle ||= +set[2];
		else if (+set[2] > 0 && /^M(140|190)$/.test(`M${set[1]}`))
			bed ||= +set[2];
	}
	return [...bed ? [`M140 S${bed}`] : [], ...nozzle ? [`M104 S${nozzle}`] : []];
}

function numbered(n: number, line: string) {
	const text = `N${n} ${line}`;
	let sum = 0;
	for (let i = 0; i < text.length; i++)
		sum ^= text.charCodeAt(i);
	return `${text}*${sum}\n`;
}

export function parseTemperatures(line: string): Temperatures | undefined {
	const nozzle = /\bT0?:\s*(-?[\d.]+)\s*(?:\/\s*(-?[\d.]+))?/.exec(line), bed = /\bB:\s*(-?[\d.]+)\s*(?:\/\s*(-?[\d.]+))?/.exec(line);
	if (!nozzle && !bed)
		return undefined;
	const number = (match: RegExpExecArray | null, i: number) => match?.[i] !== undefined ? +match[i] : undefined;
	return {nozzle: number(nozzle, 1), nozzleTarget: number(nozzle, 2), bed: number(bed, 1), bedTarget: number(bed, 2)};
}

// errors that end a print (the printer has stopped itself, or must be)
const fatal = /^Error:(Printer halted|Heating failed|Thermal Runaway|Err: (MIN|MAX)TEMP|MINTEMP|MAXTEMP|Probing failed|Printer stopped)|^!!/i;
// errors that ask for the line again
const resend = /^Resend:\s*(\d+)/i;

export class PrintJob {
	private fds:	number[] = [];		// the port opened for reading and again for writing, each with its own stream
	private input?:	tty.ReadStream;
	private output?: tty.WriteStream;
	private text	= '';
	private lines:	string[] = [];
	private next	= 0;				// the line to send next (its number is next + 1)
	private done	= 0;				// lines answered
	private flight:	({n: number, bytes: number} | 'poll')[] = [];
	private sending	= false;			// the printer has answered and its line numbers are set back: oks and resends are the program's
	private paused	= false;
	private ended	= false;
	private settle?: ReturnType<typeof setTimeout>;
	private pollTimer?: ReturnType<typeof setInterval>;
	private heard	= Date.now();		// when the printer last said anything
	private finish!: {resolve(): void, reject(error: Error): void};
	private opt:	Required<Pick<PrintOptions, 'baud' | 'lines' | 'bytes' | 'startup' | 'poll'>>;
	private sd?:	{name: string, start?: boolean};
	private first	= 0;				// (to the SD card) the index of the M28 line: what comes before it (the heating) is run, not saved
	private baud:	number;
	private faster?: number;
	private opened	= false;			// (to the SD card) the printer has said it is writing the file: until then nothing else is sent, as it would run
	private heardWriting = false;
	/** resolves when the printer has taken every line (or rejects if it stopped, or the port failed) */
	readonly finished: Promise<void>;

	constructor(readonly port: string, program: string, private events: PrintEvents = {}, options: PrintOptions = {}) {
		this.sd		= options.sd;
		this.lines	= programLines(program);
		// (while the printer is saving, every line it is sent goes into the file, even M105: so no polling, and a file that did not open is found out before the program is sent)
		if (this.sd) {
			// (the temperatures are set before the file is opened, as after it they would be saved and not run; M104/M140 do not wait, so the heating goes on as the file is sent)
			const heat = startTemperatures(this.lines);
			this.first = heat.length;
			this.lines = [...heat, `M28 ${this.sd.name}`, ...this.lines, 'M29', ...(this.sd.start ? [`M23 ${this.sd.name}`, 'M24'] : [])];
		}
		this.baud = options.baud ?? 115200;
		this.faster = options.faster;
		this.opt	= {baud: options.baud ?? 115200, lines: options.lines ?? 4, bytes: options.bytes ?? 200, startup: options.startup ?? 15000, poll: options.poll ?? 2000};
		this.finished = new Promise<void>((resolve, reject) => this.finish = {resolve, reject});
		this.finished.catch(() => {});
	}

	get total()		{ return this.lines.length; }
	get sent()		{ return this.done; }
	get isPaused()	{ return this.paused; }

	/** opens the port and waits for the printer to answer, then sends; resolves once sending has begun (see `finished`) */
	async start() {
		if (process.platform === 'win32')
			throw new Error('printing over a serial port is not supported on Windows');
		// (opening raises DTR, which restarts many boards: -hupcl keeps it from happening again as the port is closed)
		const open = () => fs.openSync(this.port, fs.constants.O_RDWR | fs.constants.O_NOCTTY | fs.constants.O_NONBLOCK);
		this.fds = [open()];
		try {
			if (!tty.isatty(this.fds[0]))
				throw new Error(`${this.port} is not a serial port`);
			this.fds.push(open());
			await stty(this.port, [String(this.baud), 'raw', '-echo', '-hupcl', 'clocal', 'cread', 'cs8', '-parenb', '-crtscts', '-ixon', '-ixoff']);
			this.input	= new tty.ReadStream(this.fds[0]);
			this.output	= new tty.WriteStream(this.fds[1]);
			this.input.setEncoding('latin1');
			this.input.on('data', (chunk: string) => this.receive(chunk));
			this.input.on('error', error => this.stop(error));
			this.output.on('error', error => this.stop(error));
			await this.awake();
			if (this.faster && this.faster !== this.baud)
				await this.switchBaud(this.faster);
		} catch (error) {
			this.close();
			throw error;
		}
		this.sending = true;
		this.write('M110 N0\n');
		this.flight.push('poll');
		this.heard = Date.now();
		// (heating waits are answered with busy: lines and the temperature requests; a minute of nothing is a printer that has stopped)
		this.pollTimer = setInterval(() => {
			if (Date.now() - this.heard > 60000)
				this.stop(new Error('the printer has said nothing for a minute (turned off, or the cable out?)'));
			else if (!this.sd)
				this.ask();
		}, this.opt.poll);
		this.events.progress?.(0, this.lines.length);
		if (!this.lines.length)
			this.complete();
		else
			this.pump();
	}

	// asks until the printer answers (a restarting board says nothing for a few seconds, and what it is sent meanwhile is lost)
	private awake() {
		return new Promise<void>((resolve, reject) => {
			const timeout	= setTimeout(() => { clean(); reject(new Error(`${this.port} did not answer (is it the printer, at ${this.baud} baud?)`)); }, this.opt.startup);
			const ask		= setInterval(() => this.write('\nM105\n'), 500);
			const clean		= () => { clearTimeout(timeout); clearInterval(ask); clearTimeout(quiet); this.input?.off('data', heard); };
			let quiet: ReturnType<typeof setTimeout> | undefined, answered = false;
			const heard		= (chunk: string) => {
				answered ||= /\bok\b/.test(chunk);
				// answered, and then quiet for a moment: what else it says as it starts, and the oks of the asking, are let go
				if (answered) {
					clearInterval(ask);
					clearTimeout(quiet);
					quiet = setTimeout(() => { clean(); resolve(); }, 400);
				}
			};
			this.input!.on('data', heard);
			this.write('\nM105\n');
		});
	}

	// asks the printer to change its baud rate (M575) and follows it; a printer without the command (or that does not take the rate) keeps
	// the old one. If it changed and cannot be heard, the old rate is tried again, and then it is an error
	private async switchBaud(rate: number) {
		const old = this.baud;
		const listen = (ms: number, ask?: string) => new Promise<string>(resolve => {
			let heard = '';
			const on = (chunk: string) => { heard += chunk; if (ask && /\bok\b/.test(heard)) done(); };
			const done = () => { clearTimeout(timer); clearInterval(again); this.input?.off('data', on); resolve(heard); };
			const timer = setTimeout(done, ms), again = setInterval(() => ask && this.write(ask), 300);
			this.input!.on('data', on);
			if (ask) this.write(ask);
		});
		this.write(`\nM575 P0 B${rate}\n`);
		const reply = await listen(600);
		if (/unknown command/i.test(reply)) {
			this.events.message?.(`the printer has no M575: staying at ${old} baud`);
			return;
		}
		await stty(this.port, [String(rate)]);
		this.baud = rate;
		if (/\bok\b/.test(await listen(1500, '\nM105\n'))) {
			this.events.message?.(`now at ${rate} baud`);
			return;
		}
		// (it did not change, or not to that: back to where it was)
		await stty(this.port, [String(old)]);
		this.baud = old;
		if (!/\bok\b/.test(await listen(1500, '\nM105\n')))
			throw new Error(`the printer changed its baud rate to something other than ${rate} and can no longer be heard (turn it off and on)`);
		this.events.message?.(`the printer did not take ${rate} baud: staying at ${old}`);
	}

	private write(text: string) {
		this.output?.write(text, 'latin1');
	}

	private ask() {
		// one request at a time, none while the printer is behind
		if (this.ended || this.flight.includes('poll'))
			return;
		this.flight.push('poll');
		this.write('M105\n');
	}

	private bytesInFlight() {
		return this.flight.reduce((sum, f) => sum + (f === 'poll' ? 5 : f.bytes), 0);
	}

	private pump() {
		while (this.sending && !this.paused && (!this.sd || this.opened || this.next <= this.first) && !this.ended && !this.settle && this.next < this.lines.length && this.flight.length < this.opt.lines) {
			const text = numbered(this.next + 1, this.lines[this.next]);
			if (this.flight.length && this.bytesInFlight() + text.length > this.opt.bytes)
				break;
			this.flight.push({n: this.next + 1, bytes: text.length});
			this.next++;
			this.write(text);
		}
	}

	private receive(chunk: string) {
		this.heard = Date.now();
		this.text += chunk;
		const parts = this.text.split(/\r?\n/);
		this.text = parts.pop()!;
		for (const line of parts)
			this.line(line.trim());
	}

	private line(line: string) {
		if (!line || this.ended)
			return;
		const temperatures = parseTemperatures(line);
		if (temperatures)
			this.events.temperatures?.(temperatures);
		const again = resend.exec(line);
		// (while waiting for the printer to answer, its oks and resends are for the asking: a printer that has printed before expects
		// the numbers after its last print's, so the program can't begin until M110 has set them back)
		if (!this.sending && (again || /^ok\b/i.test(line)))
			return;
		if (again) {
			// the lines after it that were in flight are answered with errors too: let them come, then go on from the one asked for
			this.next = Math.max(0, Math.min(this.next, +again[1] - 1));
			this.resettle();
			return;
		}
		if (fatal.test(line)) {
			this.events.message?.(line);
			this.stop(new Error(line));
			return;
		}
		if (this.sd && !this.opened && /Writing to file/i.test(line))
			this.heardWriting = true;
		if (/^ok\b/i.test(line)) {
			if (this.settle)
				return;
			const f = this.flight.shift();
			if (f && f !== 'poll')
				this.done = f.n;
			if (this.sd && !this.opened && this.done > this.first) {
				if (!this.heardWriting)
					return this.stop(new Error(`the printer did not open ${this.sd.name} on its SD card (is a card in, and is the name short enough?)`));
				this.opened = true;
			}
			this.events.progress?.(this.done, this.lines.length);
			if (this.done >= this.lines.length && this.next >= this.lines.length)
				this.complete();
			else
				this.pump();
			return;
		}
		// (a line of temperatures that is not an ok's is a report, and `busy:` and `echo:` lines are not shown)
		if (!temperatures && !/^(busy:|echo:|wait$|start$|Error:(Line Number|checksum|No Checksum|No Line Number))/i.test(line))
			this.events.message?.(line);
		if (this.settle)
			this.resettle();
	}

	// after a resend request: until the printer has been quiet for a moment, what it says is of lines that are sent again
	private resettle() {
		clearTimeout(this.settle);
		this.settle = setTimeout(() => {
			this.settle = undefined;
			this.flight = [];
			this.pump();
		}, 150);
	}

	pause()		{ this.paused = true; }
	resume()	{ this.paused = false; this.pump(); }

	/** stops the print: nothing more is sent, the heaters are turned off and the motors released */
	cancel() {
		if (this.ended)
			return;
		this.ended = true;
		this.shutdown();
		this.finish.reject(new Error('cancelled'));
		setTimeout(() => this.close(), 300);
	}

	private shutdown() {
		// (the planner's moves are stopped if the firmware has M410; without it, the unknown command is only echoed)
		if (this.sd) {
			// (what is sent while a file is open goes into it: it is closed, and the part of it there is deleted)
			this.write(`\nM29\nM30 ${this.sd.name}\n`);
			return;
		}
		this.write('\nM410\nM104 S0\nM140 S0\nM107\nM84\n');
	}

	private complete() {
		if (this.ended)
			return;
		this.ended = true;
		this.close();
		this.finish.resolve();
	}

	private stop(error: Error) {
		if (this.ended)
			return;
		this.ended = true;
		try { this.shutdown(); } catch {}
		setTimeout(() => this.close(), 300);
		this.finish.reject(error);
	}

	private close() {
		clearInterval(this.pollTimer);
		clearTimeout(this.settle);
		// (destroying a tty stream closes only the descriptor libuv made for it: the ones opened here are closed here, or the port stays
		// held by this process and the printer cannot be opened again until it is restarted)
		this.input?.destroy();
		this.output?.destroy();
		this.input = this.output = undefined;
		for (const fd of this.fds)
			try { fs.closeSync(fd); } catch {}
		this.fds = [];
	}
}
