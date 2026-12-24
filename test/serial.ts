import {PrintJob} from '../src/serial';
import * as cp from 'child_process';
// A fake Marlin on a pty: numbers checked, one "bad" line asks for a resend, M105 answered with temperatures. Two prints in turn, as
// a printer left on prints them: the second begins with the printer expecting the numbers after the first's
const py = cp.spawn('python3', ['-u', '-c', `
import os,pty,tty,sys,time
m,s=pty.openpty(); print(os.ttyname(s),flush=True); tty.setraw(s)
last=0; buf=b''; got=[]; flip=False; ct=0; reset=False
while True:
    d=os.read(m,4096)
    if not d: break
    buf+=d
    while b'\\n' in buf:
        l,buf=buf.split(b'\\n',1); l=l.strip().decode()
        if not l: continue
        if l.startswith('N') and '*' in l and not reset: print('EARLY '+l,flush=True)
        if l.startswith('N') and '*' in l:
            body,cs=l.rsplit('*',1); x=0
            for c in body: x^=ord(c)
            n=int(body[1:].split(' ')[0]); cmd=body.split(' ',1)[1]
            if x!=int(cs): os.write(m,b'Error:checksum mismatch\\nResend: %d\\nok\\n'%(last+1)); continue
            if cmd=='M110 N0': last=0; os.write(m,b'ok\\n'); continue
            ct+=1
            if ct==7 and not flip: flip=True; os.write(m,b'Error:Line Number is not Last Line Number+1, Last Line: %d\\nResend: %d\\nok\\n'%(last,last+1)); continue
            if n!=last+1: os.write(m,b'Error:Line Number is not Last Line Number+1, Last Line: %d\\nResend: %d\\nok\\n'%(last,last+1)); continue
            last=n; got.append(cmd); os.write(m,b'ok\\n')
            if cmd=='G4 END': print('GOT '+'|'.join(got),flush=True); got=[]; reset=False
        elif l=='M110 N0': last=0; reset=True; os.write(m,b'ok\\n')
        elif l=='M105': os.write(m,b'ok T:200.1 /210.0 B:60.0 /60.0\\n')
        else: sys.stderr.write('RAW '+l+'\\n')
`], {stdio: ['ignore', 'pipe', 'inherit']});
let received = '';
py.stdout.on('data', d => received += d);
py.stdout.once('data', async d => {
	const port = d.toString().trim().split('\n')[0];
	const prog = ['; hi', 'G28', ...Array.from({length: 30}, (_, i) => `G1 X${i} Y${i} E${i/10}`), 'G4 END'].join('\n');
	const expected = ['G28', ...Array.from({length: 30}, (_, i) => `G1 X${i} Y${i} E${i/10}`), 'G4 END'].join('|');
	let failed = 0;
	for (const which of ['first', 'second']) {
		received = '';
		const job = new PrintJob(port, prog, {message: m => console.log('msg', m)}, {startup: 5000});
		const timeout = setTimeout(() => job.cancel(), 20000);
		const error = await job.start().then(() => job.finished).then(() => undefined, (e: Error) => e.message);
		clearTimeout(timeout);
		await new Promise(r => setTimeout(r, 200));
		const ok = !error && job.sent === job.total && received.includes('GOT ' + expected) && !received.includes('EARLY');
		console.log(ok ? `ok: ${which} print: every line arrived once, in order, across a resend` : `FAILED: ${which} print: ${error ?? ''} ${job.sent}/${job.total}\n${received}`);
		failed += ok ? 0 : 1;
	}
	py.kill(); process.exit(failed ? 1 : 0);
});
