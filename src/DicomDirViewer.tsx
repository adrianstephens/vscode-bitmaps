import * as path from 'path';
import * as vscode from 'vscode';
import * as bitmap from '@isopodlabs/binary_bitmaps';
import * as webview from '@isopodlabs/vscode_utils/webview';
import type { JSX } from '@isopodlabs/vscode_utils/jsx-runtime';
import { dicomSeries, seriesLabel } from './BitmapViewer';
import { webviewPage } from './extension';
import type { DirectoryOut } from '../webview/dicomDirectory';

type Record = bitmap.dicom.DirectoryRecord;

// A DICOMDIR (as a disc of scans has) is a list of its series, each of which opens in the bitmap editor
class DirectoryDocument implements vscode.CustomDocument {
	constructor(public readonly uri: vscode.Uri, public readonly records: Record[]) {}
	dispose() {}

	static async open(uri: vscode.Uri) {
		return new DirectoryDocument(uri, bitmap.DICOM.directory(await vscode.workspace.fs.readFile(uri)));
	}
}

const group = (name: string, detail: string | undefined, children: JSX.Element[]) =>
	<div class="caret caret-down">
		<span class="select">{name}{detail && <span class="detail">{detail}</span>}</span>
		<div class="children">{children}</div>
	</div>;

const text = (r: Record, ...names: Parameters<Record['data']['string']>[0][]) => names.map(n => r.data.string(n)).filter(s => s).join(' ');

class DirectoryViewer extends webview.Panel<DirectoryOut, never> {
	constructor(webviewPanel: vscode.WebviewPanel, assets: webview.Assets, public document: DirectoryDocument) {
		super(webviewPanel, assets);
		webviewPanel.webview.options = {enableScripts: true, localResourceRoots: assets.localRoots()};

		const ids = new Map(dicomSeries(document.records).map(s => [s.record, s.id]));

		// patients and studies are shown as they hold series; a series by what it is of and how many images it has
		const rows = (records: Record[]): JSX.Element[] => records.flatMap(r => {
			const id = ids.get(r);
			if (id !== undefined) {
				const images = r.children.filter(c => c.file).length;
				return [<div class="select series" data-series={id} title={text(r, 'SeriesDescription')}>
					{seriesLabel(r)}
					<span class="detail">{`${r.data.string('Modality') ?? ''} ${images} image${images === 1 ? '' : 's'}`}</span>
				</div>];
			}
			const children = rows(r.children);
			if (!children.length)
				return [];
			return [group(
				(r.type === 'PATIENT' ? text(r, 'PatientName') : r.type === 'STUDY' ? text(r, 'StudyDescription') : '') || r.type.toLowerCase(),
				r.type === 'STUDY' ? text(r, 'StudyDate') : undefined,
				children)];
		});

		webviewPanel.webview.html = webviewPage(webviewPanel, assets, name => this.webviewUri(name), 'out/webview/dicomDirectory.js', 'DICOMDIR', [
			<div id="directory">{rows(document.records)}</div>,
		], 'dicomdir', ['node_modules/@isopodlabs/vscode_utils/assets/tree.css']);
	}

	async command(message: DirectoryOut) {
		if (message.command === 'open') {
			// beside the list, so choosing another series replaces the one just looked at
			await vscode.commands.executeCommand('vscode.openWith', this.document.uri.with({query: `series=${message.series}`}), 'bitmap.viewer', {viewColumn: vscode.ViewColumn.Beside, preview: true});
		}
	}
}

export class DirectoryViewerProvider implements vscode.CustomReadonlyEditorProvider<DirectoryDocument> {
	private readonly assets: webview.Assets;

	constructor(context: vscode.ExtensionContext) {
		this.assets = new webview.Assets(context.extensionUri);
		context.subscriptions.push(vscode.window.registerCustomEditorProvider('dicomdir.viewer', this, {webviewOptions: {retainContextWhenHidden: true}, supportsMultipleEditorsPerDocument: true}));
	}

	openCustomDocument(uri: vscode.Uri) {
		return DirectoryDocument.open(uri);
	}

	async resolveCustomEditor(document: DirectoryDocument, webviewPanel: vscode.WebviewPanel) {
		new DirectoryViewer(webviewPanel, this.assets, document);
	}
}
