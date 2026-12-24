// What common/guides.ts has drawn on a canvas (the bitmap viewer's #guides, the point editor's .insp-guides): scans of its pixels, in the
// window's pixels, with a test written on r, g, b and a (as the 0-255 of the pixel).

/** The runs (from, to) along a row (`y`) or down a column (`x`) of a canvas where the pixels pass the test. */
export async function runs(page: any, selector: string, line: {x: number} | {y: number}, test: string): Promise<[number, number][]> {
	return page.$eval(selector, (c: HTMLCanvasElement, line: {x?: number, y?: number}, test: string) => {
		const pass	= new Function('r', 'g', 'b', 'a', `return ${test}`) as (...v: number[]) => boolean;
		const k		= c.width / c.clientWidth, across = line.y !== undefined;
		const n		= across ? c.width : c.height;
		const data	= c.getContext('2d')!.getImageData(across ? 0 : Math.round(line.x! * k), across ? Math.round(line.y! * k) : 0, across ? n : 1, across ? 1 : n).data;
		const out: [number, number][] = [];
		let from = -1;
		for (let i = 0; i <= n; i++) {
			const on = i < n && pass(data[i * 4], data[i * 4 + 1], data[i * 4 + 2], data[i * 4 + 3]);
			if (on && from < 0)
				from = i;
			else if (!on && from >= 0) {
				out.push([from / k, i / k]);
				from = -1;
			}
		}
		return out;
	}, line, test);
}

/** Where along a row or column a line the colour of the test crosses it: the middles of its runs (those of a pixel or two: a line along
 *  it is a long one, and is not what it is looked for). */
export async function lines(page: any, selector: string, line: {x: number} | {y: number}, test: string) {
	return (await runs(page, selector, line, test)).filter(([a, b]) => b - a <= 3).map(([a, b]) => (a + b) / 2);
}

/** How many pixels of a canvas pass the test (any that are drawn, as it is). */
export async function drawn(page: any, selector: string, test = 'a > 0'): Promise<number> {
	return page.$eval(selector, (c: HTMLCanvasElement, test: string) => {
		const pass	= new Function('r', 'g', 'b', 'a', `return ${test}`) as (...v: number[]) => boolean;
		const data	= c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
		let n = 0;
		for (let i = 0; i < data.length; i += 4)
			n += +pass(data[i], data[i + 1], data[i + 2], data[i + 3]);
		return n;
	}, test);
}

// the colours the guides are drawn in, as tests tell them apart: a guide (cyan), a ruler (opaque, away from the grid's faint lines)
export const GUIDE = 'a > 200 && b > 200 && r < 60';
export const RULER = 'a > 200';
