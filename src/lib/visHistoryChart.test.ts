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
}

const TARGET = "control-status.set_temperature";
const TEMPERATURE = "control-status.ambient_temperature";
const POWER = "consumption.power";
const HOUR = 3600000;

// Load the VIS 1 widget script with a stand-in for the VIS runtime.
function loadWidgets(conn: Record<string, unknown>): Bindings {
	const source = readFileSync(join(__dirname, "../../src-vis/millheater.ts"), "utf8");
	const code = transpileModule(source, {
		compilerOptions: { module: ModuleKind.None, target: ScriptTarget.ES2015 },
	}).outputText;
	const vis = { language: "en", binds: {} as Record<string, Bindings>, conn };
	const texts = { "No recording": { en: "off %s" }, "No values": { en: "empty %s" } };
	runInNewContext(code, { vis, window: { millheaterTexts: texts }, $: {} });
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
		const widgets = loadWidgets({
			getObject: () => expect.fail("object not needed"),
			getHistory: (_id: string, _query: Query, callback: (error: unknown, result: Entry[]) => void) =>
				callback(null, early),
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
});
