import {PrintJob} from '../src/serial';
import * as cp from 'child_process';
// A fake Marlin on a pty with an SD card: after M28 every line (even M105) goes into the file until M29, as Marlin does. With the card
// out, M28 only says ok, and what follows would run live
const py = cp.spawn('python3', ['-u', '-c', `
import os,pty,tty,sys
m,s=pty.openpty(); print(os.ttyname(s),flush=True); tty.setraw(s)
buf=b''; saving=None; file=[]; live=[]; card=True; started=None
while True:
    d=os.read(m,4096)
    if not d: break
    buf+=d
    while b'\\n' in buf:
        l,buf=buf.split(b'\\n',1); l=l.strip().decode()
        if not l: continue
        if l.startswith('N') and '*' in l:
            body,cs=l.rsplit('*',1); x=0
            for c in body: x^=ord(c)
            cmd=body.split(' ',1)[1]
            if x!=int(cs): os.write(m,b'Error:checksum mismatch\\nResend: 1\\nok\\n'); continue
        else: cmd=l
        if saving is not None and not cmd.startswith('M29'): file.append(cmd); os.write(m,b'ok\\n'); continue
        if cmd=='M110 N0': file=[]; live=[]; started=None; os.write(m,b'ok\\n')
        elif cmd.startswith('M575'): os.write(m,b'ok\\n' if 'B250000' in cmd else b'echo:Unknown command: "M575"\\nok\\n')
        elif cmd=='M105': os.write(m,b'ok T:20.0 /0.0 B:20.0 /0.0\\n')
        elif cmd.startswith('M28'):
            card = 'NOCARD' not in cmd
            if card: saving=cmd.split(' ')[1]; os.write(m,b'echo:Writing to file: '+saving.encode()+b'\\nok\\n')
            else: os.write(m,b'ok\\n')
        elif cmd.startswith('M29'): saving=None; os.write(m,b'Done saving file.\\nok\\n')
        elif cmd.startswith('M23'): os.write(m,b'echo:File opened\\nok\\n')
        elif cmd=='M24': started=True; os.write(m,b'echo:Starting\\nok\\n')
        elif cmd.startswith('M30'): file=[]; os.write(m,b'ok\\n')
        else:
            live.append(cmd); os.write(m,b'ok\\n')
        if cmd=='M24' or cmd.startswith('M30') or (cmd.startswith('M28') and not card): print('STATE file='+'|'.join(file)+' live='+'|'.join(live)+' started='+str(started),flush=True)
        if cmd.startswith('M30'): started=None
`], {stdio: ['ignore', 'pipe', 'inherit']});
let received = '';
py.stdout.on('data', d => received += d);
py.stdout.once('data', async d => {
	const port = d.toString().trim().split('\n')[0];
	const prog = ['; hi', 'M140 S60', 'M104 S200', 'M190 S60', 'M109 S200', 'G28', ...Array.from({length: 20}, (_, i) => `G1 X${i} E${i}`)].join('\n');
	const body = ['M140 S60', 'M104 S200', 'M190 S60', 'M109 S200', 'G28', ...Array.from({length: 20}, (_, i) => `G1 X${i} E${i}`)].join('|');
	let failed = 0;
	const check = (ok: boolean, what: string, extra = '') => { console.log(ok ? `ok: ${what}` : `FAILED: ${what} ${extra}`); failed += ok ? 0 : 1; };
	let last: string[] = [], faster: number | undefined = 250000;
	const run = async (name = 'TEST.GCO'): Promise<string | undefined> => {
		received = '';
		const messages: string[] = [];
		const job = new PrintJob(port, prog, {message: m => messages.push(m)}, {startup: 5000, faster, sd: {name, start: true}});
		last = messages;
		const timeout = setTimeout(() => job.cancel(), 20000);
		const error = await job.start().then(() => job.finished).then(() => undefined, (e: Error) => e.message);
		clearTimeout(timeout);
		await new Promise(r => setTimeout(r, 400));
		return error;
	};
	let error = await run();
	check(!error, 'upload finished', String(error));
	check(!error && received.includes(`file=${body}`) && received.includes('live=M140 S60|M104 S200 ') && received.includes('started=True'), 'file holds the program only (no M105, no M29); only the heating ran live; then started', received);
	check(last.some(m => /now at 250000/.test(m)), 'switched to the faster baud rate the printer took', last.join(' '));
	error = await run('NOCARD.GCO');
	check(!!error && /did not open/.test(error) && !received.includes('started=True') && received.includes('live=M140 S60|M104 S200') && !received.includes('G28'), 'no card: stops before sending the program', `${error} ${received}`);
	faster = 300000;
	error = await run();
	check(!error && last.some(m => /no M575/.test(m)), 'a printer without M575 stays at its rate', `${error} ${last.join(' ')}`);
	py.kill(); process.exit(failed ? 1 : 0);
});
