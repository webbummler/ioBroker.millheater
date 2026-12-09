"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);
var utils_exports = {};
__export(utils_exports, {
  formatTimestamp: () => formatTimestamp,
  parseLocalDateTime: () => parseLocalDateTime,
  sanitizeLogMessage: () => sanitizeLogMessage
});
module.exports = __toCommonJS(utils_exports);
function sanitizeLogMessage(value, maxLength = 500) {
  const sanitized = value.replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]+/g, " ");
  const chars = Array.from(sanitized);
  return chars.length > maxLength ? `${chars.slice(0, maxLength).join("")}\u2026` : sanitized;
}
const TIMESTAMP_UNIT_MS = {
  milliseconds: 1,
  seconds: 1e3,
  minutes: 6e4
};
const LOCAL_DATE_TIME_FORMATTER = new Intl.DateTimeFormat("de-DE", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23"
});
function formatTimestamp(timestamp, unit) {
  if (!Number.isFinite(timestamp)) {
    return void 0;
  }
  const date = new Date(timestamp * TIMESTAMP_UNIT_MS[unit]);
  if (Number.isNaN(date.getTime())) {
    return void 0;
  }
  return LOCAL_DATE_TIME_FORMATTER.format(date).replace(/,\s*/, " ");
}
function parseLocalDateTime(value, unit) {
  const match = /^(\d{2})\.(\d{2})\.(\d{4}) (\d{2}):(\d{2})$/.exec(value);
  if (!match) {
    return void 0;
  }
  const [, dayText, monthText, yearText, hourText, minuteText] = match;
  const day = Number(dayText);
  const month = Number(monthText);
  const year = Number(yearText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const date = /* @__PURE__ */ new Date(0);
  date.setFullYear(year, month - 1, day);
  date.setHours(hour, minute, 0, 0);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day || date.getHours() !== hour || date.getMinutes() !== minute) {
    return void 0;
  }
  const timestamp = date.getTime() / TIMESTAMP_UNIT_MS[unit];
  return Number.isSafeInteger(timestamp) ? timestamp : void 0;
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  formatTimestamp,
  parseLocalDateTime,
  sanitizeLogMessage
});
//# sourceMappingURL=utils.js.map
