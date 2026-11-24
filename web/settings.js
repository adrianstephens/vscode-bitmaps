// The settings of the web pages, which VS Code's own settings stand in for in the extension: kept in localStorage (so every editor page
// shares them), applied as the CSS variables the extension sets on the body, and altered from the Settings icon of the cascade menus.
// Only the settings that mean something in a browser are here: the extension's folder settings (fonts, models, OpenSCAD libraries)
// name directories of the machine, which a page has no way to read.

const KEY = 'web-editors.settings';

// as package.json's bitmaps.cascadeIconSize, bitmaps.cascadeMagnify and bitmaps.cascadeGlass (a `toggle` is kept as 0 or 1)
export const definitions = [
	{name: 'cascadeIconSize', label: 'Menu icon size', description: 'Size in pixels of the icons in the pop-up (cascade) menus.',
		default: 32, min: 16, max: 96, step: 1, apply: (style, v) => { style.setProperty('--cascade-size', `${v}px`); style.setProperty('--cascade-scale', String(v / 32)); }},
	{name: 'cascadeMagnify', label: 'Menu icon magnification', description: 'How much the menu icons grow as the pointer passes along them, as the Mac\'s dock does: 1 turns it off.',
		default: 1.6, min: 1, max: 3, step: 0.1, apply: (style, v) => style.setProperty('--cascade-magnify', String(v))},
	{name: 'cascadeGlass', label: 'Menu icons as glass', description: 'Draw the menu icons as glass over the picture (blurred and bent at their rims) instead of plain buttons.',
		toggle: true, default: 0, min: 0, max: 1, step: 1, apply: (style, v) => style.setProperty('--cascade-glass', String(v))},
];

const clamp = (d, v) => Number.isFinite(v) ? Math.min(d.max, Math.max(d.min, v)) : d.default;

// what is stored (a value for each name, the default for one that is missing or wrong)
export function loadSettings() {
	let stored = {};
	try { stored = JSON.parse(localStorage.getItem(KEY) ?? '{}') ?? {}; } catch {}
	return Object.fromEntries(definitions.map(d => [d.name, clamp(d, typeof stored[d.name] === 'number' ? stored[d.name] : d.default)]));
}

export function saveSettings(settings) {
	try { localStorage.setItem(KEY, JSON.stringify(settings)); } catch {}	// (a private window may refuse; the settings then last as long as the page)
}

export function applySettings(settings) {
	for (const d of definitions)
		d.apply(document.body.style, settings[d.name]);
	// (the pages' own menus, told as the extension tells them of VS Code's settings; the glass is made on this)
	postMessage({command: 'cascadeOptions', size: settings.cascadeIconSize, magnify: settings.cascadeMagnify, glass: !!settings.cascadeGlass}, '*');
}

let settings;
/** Applies the stored settings to the page. They are altered from the cascade menus' Settings icon (settingsItem). */
export function installSettings() {
	if (settings)
		return settings;
	settings = loadSettings();
	const start = () => applySettings(settings);
	if (document.body)
		start();
	else
		addEventListener('DOMContentLoaded', start, {once: true});
	// another page's change (settings are shared by every editor page)
	addEventListener('storage', e => {
		if (e.key === KEY) {
			Object.assign(settings, loadSettings());
			applySettings(settings);
		}
	});
	return settings;
}

const gear = '<circle cx="8" cy="8" r="2.500"/><path d="M8 1.500v2M8 12.500v2M1.500 8h2M12.500 8h2M3.400 3.400l1.400 1.400M11.200 11.200l1.400 1.400M3.400 12.600l1.400-1.400M11.200 4.800l1.400-1.400"/>';
const reset = '<path d="M3 8a5 5 0 1 0 1.500-3.500M3 2.500v3h3"/>';

/** The Settings icon for the cascade menus: a strip of the settings, as sliders and a switch, and one that puts them back. `cascade` is the page's cascade module. */
export function settingsItem({svgFace, sliderItem, toggleItem, opItem}) {
	const set = (d, v) => { settings[d.name] = v; applySettings(settings); saveSettings(settings); };
	const labels = {cascadeIconSize: 'size', cascadeMagnify: 'zoom'};
	return {
		id:			'web-settings',
		face:		() => svgFace(gear),
		caption:	() => 'Settings',
		children:	() => [
			...definitions.map(d => d.toggle
				? toggleItem({caption: d.label, face: svgFace('<rect x="1.500" y="4" width="13" height="8" rx="4"/><circle cx="11" cy="8" r="2" fill="currentColor"/>'), get: () => !!settings[d.name], set: v => set(d, +v)})
				: sliderItem({caption: d.label, label: labels[d.name] ?? d.name, min: d.min, max: d.max, markers: 10, resolution: d.step, format: v => String(+v.toFixed(2)), get: () => settings[d.name], set: v => set(d, clamp(d, v))})),
			opItem(reset, 'Reset to defaults', () => { for (const d of definitions) set(d, d.default); }, 'reset'),
		],
	};
}
