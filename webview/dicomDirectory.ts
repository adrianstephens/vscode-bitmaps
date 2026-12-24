import { vscode } from '@isopodlabs/vscode_utils/webview/shared.js';
import { Tree } from '@isopodlabs/vscode_utils/webview/tree.js';

// The series of a DICOMDIR, as a tree of patients, studies and series (the extension draws it): choosing a series opens it in the bitmap editor.

export type DirectoryOut = {command: 'open', series: string};

const root = document.getElementById('directory')!;
const post = (message: DirectoryOut) => vscode.postMessage(message);
const tree = new Tree(root, () => {});

const seriesOf = (row: Element | null) => row?.closest<HTMLElement>('.series')?.dataset.series;

root.tabIndex = 0;
tree.enableKeyboardNavigation(() => {});

root.addEventListener('click', event => {
	const row = (event.target as HTMLElement).closest<HTMLElement>('.select');
	if (!row)
		return;
	tree.setCursor(row);
	const series = seriesOf(row);
	if (series)
		post({command: 'open', series});
	else if (row.parentElement?.classList.contains('caret'))
		tree.toggle(row.parentElement);
});

root.addEventListener('keydown', event => {
	const series = event.key === 'Enter' ? seriesOf(tree.cursor) : undefined;
	if (series)
		post({command: 'open', series});
});
