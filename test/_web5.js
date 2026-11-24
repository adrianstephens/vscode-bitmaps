const puppeteer = require('puppeteer-core');
(async () => {
	const browser = await puppeteer.launch({executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true});
	const page = await browser.newPage(); await page.setViewport({width: 1000, height: 700});
	page.on('pageerror', e => console.log('PAGE ERROR', e.message));
	const url = 'https://www.orbiscrude.com/editors/web/bitmap.html';
	const state = () => page.evaluate(() => ({ls: localStorage.getItem('web-editors.settings'), v: getComputedStyle(document.body).getPropertyValue('--cascade-glass'), checked: [...document.querySelectorAll('#web-settings input')].map(i => i.type + ':' + (i.type === 'checkbox' ? i.checked : i.value))}));
	await page.goto(url, {waitUntil: 'networkidle2'});
	console.log('fresh   ', await state());
	await page.click('#web-settings > button');
	await page.click('#web-settings input[type=checkbox]');
	console.log('ticked  ', await state());
	await page.reload({waitUntil: 'networkidle2'});
	console.log('reloaded', await state());
	await browser.close();
})();
