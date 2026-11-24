// The start page: a file dropped, pasted or chosen here is handed to the editor page for its type.
import {openers, handOff} from './common.js';

// the web page of each editor (by its custom editor's viewType in package.json); `page` is missing for an editor that has no web page yet.
// The file names each one opens are that editor's selectors in package.json, the same list the extension uses
const pages = {'bitmap.viewer': 'bitmap.html', 'svg.viewer': 'svg.html', 'font.viewer': 'font.html', 'mesh.viewer': 'mesh.html', 'scad.viewer': 'scad.html'};
const editors = (await (await fetch('../package.json')).json()).contributes.customEditors.map(e => ({
	name:		e.displayName,
	page:		pages[e.viewType],
	patterns:	e.selector.map(s => s.filenamePattern.toLowerCase()),
}));
// a pattern is '*.ext' or a whole name (DICOMDIR)
const matches = (pattern, name) => pattern.startsWith('*') ? name.endsWith(pattern.slice(1)) : name === pattern;
const editorFor = name => {
	name = name.toLowerCase();
	return editors.find(e => e.patterns.some(p => matches(p, name)));
};

document.getElementById('types').textContent = editors.filter(e => e.page).map(e => `${e.name}: ${e.patterns.map(p => p.replace(/^\*\./, '')).join(', ')}`).join('   ·   ');

const welcome = openers('Drop a file here, paste one, or', 'Open file…', '', async (file, files) => {
	const editor = editorFor(file.name);
	if (!editor)
		return welcome.message(`${file.name}: not a type any editor here opens`);
	if (!editor.page)
		return welcome.message(`${file.name}: the ${editor.name.toLowerCase()} is not available on the web yet`);
	await handOff(file, files);
	location.href = `./${editor.page}?handoff`;
}, file => !!editorFor(file.name) || file.type.startsWith('image/'));
