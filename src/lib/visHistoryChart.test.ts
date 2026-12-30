import { expect } from "chai";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { ModuleKind, ScriptTarget, transpileModule } from "typescript";

type Point = [number, number];
type Entry = { ts: number; val: number | null };
interface Query {
	start?: number;
	end: number;
	count: number;
	aggregate?: "average" | "none";
	step?: number;
	returnNewestEntries?: boolean;
}
interface Bindings {
	niceStep(distance: number): number;
	scale(min: number, max: number): { min: number; max: number; step: number };
	historyLoad(
		device: { oid(id: string): string; has(id: string): boolean; val(id: string): unknown },
		data: { historyInstance: string },
		range: string,
		done: (series: Record<string, Point[]>, notes: string[]) => void,
	): void;
	historyDraw(root: unknown, device: unknown, series: Record<string, Point[]>, range: string): void;
}

const TARGET = "control-status.set_temperature";
const TEMPERATURE = "control-status.ambient_temperature";
const POWER = "consumption.power";
const HOUR = 3600000;

// Load the VIS 1 widget script with a stand-in for the VIS runtime.
function loadWidgets(conn: Record<string, unknown>, runtime: Record<string, unknown> = {}): Bindings {
	const source = readFileSync(join(__dirname, "../../src-vis/millheater.ts"), "utf8");
	const code = transpileModule(source, {
		compilerOptions: { module: ModuleKind.None, target: ScriptTarget.ES2015 },
	}).outputText;
	const vis = { language: "en", binds: {} as Record<string, Bindings>, conn };
	const texts = { "No recording": { en: "off %s" }, "No values": { en: "empty %s" } };
	runInNewContext(code, { vis, window: { millheaterTexts: texts }, $: {}, ...runtime });
	return vis.binds.millheater;
}

describe("VIS history chart: loading", () => {
	// Load 24 h from an adapter that records changes only.
	const load = async (
		records: Record<string, Entry[]>,
		current: Record<string, unknown>,
		enabled: Record<string, boolean> = {},
	): Promise<{ series: Record<string, Point[]>; notes: string[]; queries: Query[] }> => {
		const queries: Query[] = [];
		const widgets = loadWidgets({
			getObject: (id: string, callback: (error: unknown, object: unknown) => void) =>
				callback(null, { common: { custom: { "history.0": { enabled: enabled[id] ?? true } } } }),
			getHistory: (id: string, query: Query, callback: (error: unknown, result: Entry[]) => void) => {
				queries.push(query);
				const all = (records[id] ?? []).filter(e => e.ts >= (query.start ?? 0) && e.ts <= query.end);
				callback(null, query.returnNewestEntries ? all.slice(-query.count) : all);
			},
		});
		return new Promise(resolve =>
			widgets.historyLoad(
				{ oid: id => id, has: () => false, val: id => current[id] ?? null },
				{ historyInstance: "history.0" },
				"24h",
				(series, notes) => resolve({ series, notes, queries }),
			),
		);
	};
	const now = Date.now();
	const states = { [TARGET]: 21, [TEMPERATURE]: 22.5, [POWER]: 0, "consumption.power_status": "ok" };
	const records = {
		[TARGET]: [{ ts: now - 140 * HOUR, val: 21 }],
		[TEMPERATURE]: [
			{ ts: now - 30 * HOUR, val: 22 },
			{ ts: now - 10 * HOUR, val: 22.5 },
		],
		[POWER]: [{ ts: now - 50 * HOUR, val: 0 }],
	};
	const values = (points: Point[]): number[] => points.map(p => p[1]);

	it("draws a value that did not change in the period as a horizontal line, without a hint", async () => {
		const { series, notes } = await load(records, states);
		expect(notes).to.have.length(0);
		expect(values(series.target)).to.deep.equal([21, 21]);
		expect(values(series.power)).to.deep.equal([0, 0]);
		expect(series.target[1][0] - series.target[0][0]).to.equal(24 * HOUR);
	});

	it("holds the previous value until the first change in the period", async () => {
		const { series } = await load(records, states);
		expect(values(series.temp)).to.deep.equal([22, 22, 22.5, 22.5]);
		expect(series.temp[1][0]).to.equal(series.temp[2][0]);
	});

	it("does not ask for an earlier value when the entries cover the start of the period", async () => {
		const early = [{ ts: now - 24 * HOUR - 1000, val: 21 }];
		const queries: Query[] = [];
		const widgets = loadWidgets({
			getObject: (_id: string, callback: (error: unknown, object: unknown) => void) =>
				callback(null, { common: { custom: { "history.0": { enabled: true } } } }),
			getHistory: (_id: string, query: Query, callback: (error: unknown, result: Entry[]) => void) => {
				queries.push(query);
				callback(null, early);
			},
		});
		const series = await new Promise<Record<string, Point[]>>(resolve =>
			widgets.historyLoad(
				{ oid: id => id, has: () => false, val: () => 21 },
				{ historyInstance: "history.0" },
				"24h",
				resolve,
			),
		);
		expect(values(series.target)).to.deep.equal([21, 21]);
		expect(queries.some(query => query.returnNewestEntries)).to.equal(false);
	});

	it("checks the recording setting even when an entry covers the period start", async () => {
		const widgets = loadWidgets({
			getObject: (_id: string, callback: (error: unknown, object: unknown) => void) =>
				callback(null, { common: { custom: { "history.0": { enabled: false } } } }),
			getHistory: (id: string, query: Query, callback: (error: unknown, result: Entry[]) => void) => {
				if (query.returnNewestEntries) {
					return expect.fail("must not query an older value when recording is disabled");
				}
				const ts = query.start as number;
				const value = id === TARGET ? 21 : id === TEMPERATURE ? 22 : 0;
				const entries =
					id === TARGET
						? [{ ts, val: value }]
						: [
								{ ts, val: value },
								{ ts: ts + 1000, val: value },
							];
				callback(null, entries);
			},
		});
		const current: Record<string, unknown> = {
			[TARGET]: null,
			[TEMPERATURE]: 22,
			[POWER]: 0,
			"consumption.power_status": "ok",
		};
		const { series, notes } = await new Promise<{ series: Record<string, Point[]>; notes: string[] }>(resolve =>
			widgets.historyLoad(
				{ oid: id => id, has: () => false, val: id => current[id] ?? null },
				{ historyInstance: "history.0" },
				"24h",
				(series, notes) => resolve({ series, notes }),
			),
		);
		expect(notes).to.deep.equal([`off ${TARGET}`]);
		expect(values(series.target)).to.deep.equal([21]);
	});

	it("asks for exactly one earlier entry", async () => {
		const { queries } = await load(records, states);
		const before = queries.filter(q => q.returnNewestEntries);
		expect(before).to.have.length(3);
		expect(before.every(q => q.count === 1 && q.start === undefined)).to.equal(true);
	});

	it("still asks to switch the recording on when it is off, and does not use its old values", async () => {
		const { series, notes } = await load(records, states, { [TARGET]: false });
		expect(notes).to.deep.equal([`off ${TARGET}`]);
		expect(values(series.target)).to.deep.equal([21]);
	});

	it("says that there are no values yet when the recording has just been switched on", async () => {
		const { notes } = await load({ ...records, [TARGET]: [] }, states);
		expect(notes).to.deep.equal([`empty ${TARGET}`]);
	});

	it("does not draw the 0 °C target of the mode Off", async () => {
		const off = { ...records, [TARGET]: [{ ts: now - 50 * HOUR, val: 0 }] };
		const { series } = await load(off, { ...states, [TARGET]: 0 });
		expect(series.target).to.have.length(0);
	});

	it("uses hourly means for the 7-day chart and keeps the target history raw", async () => {
		const now = Date.now();
		const day = 24 * HOUR;
		const records: Record<string, Entry[]> = {
			[TARGET]: [
				{ ts: now - 8 * day, val: 21 },
				{ ts: now - 5 * day, val: 22 },
			],
			[TEMPERATURE]: [
				{ ts: now - 8 * day, val: 19 },
				{ ts: now - 6 * day, val: 20 },
			],
			[POWER]: [
				{ ts: now - 8 * day, val: 0 },
				{ ts: now - day, val: 300 },
			],
		};
		const queries: Query[] = [];
		const widgets = loadWidgets({
			getObject: (_id: string, callback: (error: unknown, object: unknown) => void) =>
				callback(null, { common: { custom: { "history.0": { enabled: true } } } }),
			getHistory: (id: string, query: Query, callback: (error: unknown, result: Entry[]) => void) => {
				queries.push(query);
				const all = records[id] ?? [];
				const selected = all.filter(
					entry => entry.ts <= query.end && (query.start === undefined || entry.ts >= query.start),
				);
				callback(null, query.returnNewestEntries ? selected.slice(-query.count) : selected);
			},
		});
		const current: Record<string, unknown> = {
			[TARGET]: 22,
			[TEMPERATURE]: 20,
			[POWER]: 350,
			"consumption.power_status": "ok",
		};
		const { series } = await new Promise<{ series: Record<string, Point[]> }>(resolve =>
			widgets.historyLoad(
				{ oid: id => id, has: () => false, val: id => current[id] ?? null },
				{ historyInstance: "history.0" },
				"7d",
				series => resolve({ series }),
			),
		);
		const periodQueries = queries.filter(query => query.start !== undefined && query.count === 50000);
		expect(periodQueries.map(query => query.aggregate)).to.deep.equal(["average", "none", "average"]);
		expect(periodQueries[0].step).to.equal(HOUR);
		expect(periodQueries[1].step).to.equal(undefined);
		expect(periodQueries[2].step).to.equal(HOUR);
		expect(values(series.target)).to.deep.equal([21, 21, 22, 22]);
	});
});

describe("VIS history chart: axes", () => {
	const widgets = loadWidgets({});

	it("rounds a distance up to 1, 2, 5, 10, 20, 50 ...", () => {
		const steps = [0.2, 1, 1.5, 3, 7, 25, 158, 200, 380].map(d => widgets.niceStep(d));
		expect(steps).to.deep.equal([1, 1, 2, 5, 10, 50, 200, 200, 500]);
	});

	it("puts every temperature line on a whole degree and encloses all values", () => {
		for (let min = -5; min < 30; min += 0.3) {
			for (const span of [2, 2.7, 3.9, 4.1, 6, 11.5, 30]) {
				const { min: from, max: to, step } = widgets.scale(min, min + span);
				expect(from).to.be.at.most(min);
				expect(to).to.be.at.least(min + span);
				expect([from, to, step].every(Number.isInteger)).to.equal(true);
				expect((to - from) % step).to.equal(0);
				expect((to - from) / step).to.be.within(2, 6);
			}
		}
	});

	it("labels the power axis with the exact whole-step values", () => {
		interface TestSvgNode {
			tagName: string;
			attributes: Record<string, string>;
			children: TestSvgNode[];
			textContent: string;
			setAttribute(name: string, value: string): void;
			appendChild(node: TestSvgNode): void;
		}
		const createNode = (tagName: string): TestSvgNode => {
			const node: TestSvgNode = {
				tagName,
				attributes: {},
				children: [],
				textContent: "",
				setAttribute(name, value) {
					this.attributes[name] = value;
				},
				appendChild(child) {
					this.children.push(child);
				},
			};
			return node;
		};
		const document = { createElementNS: (_namespace: string, tagName: string) => createNode(tagName) };
		interface TestJQueryElement {
			text(text: string): TestJQueryElement;
			html(): string;
		}
		const jq = (_selector: string): TestJQueryElement => {
			let value = "";
			const element: TestJQueryElement = {
				text(text: string): TestJQueryElement {
					value = text;
					return element;
				},
				html(): string {
					return value;
				},
			};
			return element;
		};
		let renderedSvg: TestSvgNode | undefined;
		const chart = {
			width: () => 640,
			height: () => 240,
			empty() {
				renderedSvg = undefined;
				return this;
			},
			append(svg: TestSvgNode) {
				renderedSvg = svg;
				return this;
			},
		};
		const root = {
			find(selector: string) {
				return selector === ".mlv-hleg" ? { html: (_html: string) => undefined } : chart;
			},
		};
		const widgets = loadWidgets({}, { document, $: jq });
		widgets.historyDraw(
			root,
			null,
			{
				temp: [
					[0, 20],
					[1000, 22],
				],
				target: [
					[0, 21],
					[1000, 22],
				],
				power: [
					[0, 300],
					[1000, 400],
				],
			},
			"24h",
		);
		const powerLabels = (renderedSvg?.children ?? [])
			.filter(node => node.tagName === "text" && node.textContent.endsWith(" W"))
			.map(node => node.textContent);
		expect(powerLabels).to.deep.equal(["0 W", "100 W", "200 W", "300 W", "400 W"]);
	});
});
