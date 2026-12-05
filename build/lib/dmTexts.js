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
var dmTexts_exports = {};
__export(dmTexts_exports, {
  DM_TEXTS: () => DM_TEXTS
});
module.exports = __toCommonJS(dmTexts_exports);
const DM_TEXTS = {
  "Switch on": {
    en: "Switch on",
    de: "Einschalten",
    ru: "\u0412\u043A\u043B\u044E\u0447\u0438\u0442\u044C",
    pt: "Ligar",
    nl: "Inschakelen",
    fr: "Mettre en marche",
    it: "Accendi",
    es: "Encender",
    pl: "W\u0142\u0105cz",
    uk: "\u0423\u0432\u0456\u043C\u043A\u043D\u0443\u0442\u0438",
    "zh-cn": "\u5F00\u542F"
  },
  "Switch off": {
    en: "Switch off",
    de: "Ausschalten",
    ru: "\u0412\u044B\u043A\u043B\u044E\u0447\u0438\u0442\u044C",
    pt: "Desligar",
    nl: "Uitschakelen",
    fr: "Arr\xEAter",
    it: "Spegni",
    es: "Apagar",
    pl: "Wy\u0142\u0105cz",
    uk: "\u0412\u0438\u043C\u043A\u043D\u0443\u0442\u0438",
    "zh-cn": "\u5173\u95ED"
  },
  // {name} = device name, {mode} = operation mode the device is switched on in
  "Confirm on": {
    en: 'Switch on "{name}" ({mode})?',
    de: "\u201E{name}\u201C einschalten ({mode})?",
    ru: "\u0412\u043A\u043B\u044E\u0447\u0438\u0442\u044C \xAB{name}\xBB ({mode})?",
    pt: 'Ligar "{name}" ({mode})?',
    nl: '"{name}" inschakelen ({mode})?',
    fr: "Mettre en marche \xAB {name} \xBB ({mode}) ?",
    it: 'Accendere "{name}" ({mode})?',
    es: '\xBFEncender "{name}" ({mode})?',
    pl: "W\u0142\u0105czy\u0107 \u201E{name}\u201D ({mode})?",
    uk: "\u0423\u0432\u0456\u043C\u043A\u043D\u0443\u0442\u0438 \xAB{name}\xBB ({mode})?",
    "zh-cn": "\u5F00\u542F\u201C{name}\u201D\uFF08{mode}\uFF09\uFF1F"
  },
  "Confirm off": {
    en: 'Switch off "{name}"?',
    de: "\u201E{name}\u201C ausschalten?",
    ru: "\u0412\u044B\u043A\u043B\u044E\u0447\u0438\u0442\u044C \xAB{name}\xBB?",
    pt: 'Desligar "{name}"?',
    nl: '"{name}" uitschakelen?',
    fr: "Arr\xEAter \xAB {name} \xBB ?",
    it: 'Spegnere "{name}"?',
    es: '\xBFApagar "{name}"?',
    pl: "Wy\u0142\u0105czy\u0107 \u201E{name}\u201D?",
    uk: "\u0412\u0438\u043C\u043A\u043D\u0443\u0442\u0438 \xAB{name}\xBB?",
    "zh-cn": "\u5173\u95ED\u201C{name}\u201D\uFF1F"
  },
  On: {
    en: "On",
    de: "Ein",
    ru: "\u0412\u043A\u043B.",
    pt: "Ligado",
    nl: "Aan",
    fr: "Marche",
    it: "Acceso",
    es: "Encendido",
    pl: "W\u0142.",
    uk: "\u0423\u0432\u0456\u043C\u043A.",
    "zh-cn": "\u5F00"
  },
  Off: {
    en: "Off",
    de: "Aus",
    ru: "\u0412\u044B\u043A\u043B.",
    pt: "Desligado",
    nl: "Uit",
    fr: "Arr\xEAt",
    it: "Spento",
    es: "Apagado",
    pl: "Wy\u0142.",
    uk: "\u0412\u0438\u043C\u043A.",
    "zh-cn": "\u5173"
  },
  "Control individually": {
    en: "Control individually",
    de: "Einzeln regeln",
    ru: "\u0418\u043D\u0434\u0438\u0432\u0438\u0434\u0443\u0430\u043B\u044C\u043D\u043E\u0435 \u0443\u043F\u0440\u0430\u0432\u043B\u0435\u043D\u0438\u0435",
    pt: "Controlo individual",
    nl: "Afzonderlijk regelen",
    fr: "R\xE9glage individuel",
    it: "Regolazione individuale",
    es: "Control individual",
    pl: "Sterowanie indywidualne",
    uk: "\u0406\u043D\u0434\u0438\u0432\u0456\u0434\u0443\u0430\u043B\u044C\u043D\u0435 \u043A\u0435\u0440\u0443\u0432\u0430\u043D\u043D\u044F",
    "zh-cn": "\u5355\u72EC\u63A7\u5236"
  },
  "Weekly program": {
    en: "Weekly program",
    de: "Wochenprogramm",
    ru: "\u041D\u0435\u0434\u0435\u043B\u044C\u043D\u0430\u044F \u043F\u0440\u043E\u0433\u0440\u0430\u043C\u043C\u0430",
    pt: "Programa semanal",
    nl: "Weekprogramma",
    fr: "Programme hebdomadaire",
    it: "Programma settimanale",
    es: "Programa semanal",
    pl: "Program tygodniowy",
    uk: "\u0422\u0438\u0436\u043D\u0435\u0432\u0430 \u043F\u0440\u043E\u0433\u0440\u0430\u043C\u0430",
    "zh-cn": "\u6BCF\u5468\u8BA1\u5212"
  },
  "Independent device": {
    en: "Independent device",
    de: "Eigenst\xE4ndiges Ger\xE4t",
    ru: "\u0410\u0432\u0442\u043E\u043D\u043E\u043C\u043D\u043E\u0435 \u0443\u0441\u0442\u0440\u043E\u0439\u0441\u0442\u0432\u043E",
    pt: "Dispositivo independente",
    nl: "Zelfstandig apparaat",
    fr: "Appareil autonome",
    it: "Dispositivo autonomo",
    es: "Dispositivo independiente",
    pl: "Urz\u0105dzenie samodzielne",
    uk: "\u0410\u0432\u0442\u043E\u043D\u043E\u043C\u043D\u0438\u0439 \u043F\u0440\u0438\u0441\u0442\u0440\u0456\u0439",
    "zh-cn": "\u72EC\u7ACB\u8BBE\u5907"
  },
  "Operation mode": {
    en: "Operation mode",
    de: "Betriebsart",
    ru: "\u0420\u0435\u0436\u0438\u043C \u0440\u0430\u0431\u043E\u0442\u044B",
    pt: "Modo de funcionamento",
    nl: "Bedrijfsmodus",
    fr: "Mode de fonctionnement",
    it: "Modalit\xE0 operativa",
    es: "Modo de funcionamiento",
    pl: "Tryb pracy",
    uk: "\u0420\u0435\u0436\u0438\u043C \u0440\u043E\u0431\u043E\u0442\u0438",
    "zh-cn": "\u8FD0\u884C\u6A21\u5F0F"
  },
  "Room temperature": {
    en: "Room temperature",
    de: "Raumtemperatur",
    ru: "\u0422\u0435\u043C\u043F\u0435\u0440\u0430\u0442\u0443\u0440\u0430 \u0432 \u043F\u043E\u043C\u0435\u0449\u0435\u043D\u0438\u0438",
    pt: "Temperatura ambiente",
    nl: "Kamertemperatuur",
    fr: "Temp\xE9rature ambiante",
    it: "Temperatura ambiente",
    es: "Temperatura ambiente",
    pl: "Temperatura w pomieszczeniu",
    uk: "\u0422\u0435\u043C\u043F\u0435\u0440\u0430\u0442\u0443\u0440\u0430 \u0432 \u043F\u0440\u0438\u043C\u0456\u0449\u0435\u043D\u043D\u0456",
    "zh-cn": "\u5BA4\u6E29"
  },
  "Target temperature": {
    en: "Target temperature",
    de: "Solltemperatur",
    ru: "\u0417\u0430\u0434\u0430\u043D\u043D\u0430\u044F \u0442\u0435\u043C\u043F\u0435\u0440\u0430\u0442\u0443\u0440\u0430",
    pt: "Temperatura definida",
    nl: "Gewenste temperatuur",
    fr: "Temp\xE9rature de consigne",
    it: "Temperatura impostata",
    es: "Temperatura de consigna",
    pl: "Temperatura zadana",
    uk: "\u0417\u0430\u0434\u0430\u043D\u0430 \u0442\u0435\u043C\u043F\u0435\u0440\u0430\u0442\u0443\u0440\u0430",
    "zh-cn": "\u8BBE\u5B9A\u6E29\u5EA6"
  },
  "Heating power": {
    en: "Heating power",
    de: "Heizleistung",
    ru: "\u041C\u043E\u0449\u043D\u043E\u0441\u0442\u044C \u043D\u0430\u0433\u0440\u0435\u0432\u0430",
    pt: "Pot\xEAncia de aquecimento",
    nl: "Verwarmingsvermogen",
    fr: "Puissance de chauffage",
    it: "Potenza di riscaldamento",
    es: "Potencia de calefacci\xF3n",
    pl: "Moc grzewcza",
    uk: "\u041F\u043E\u0442\u0443\u0436\u043D\u0456\u0441\u0442\u044C \u043D\u0430\u0433\u0440\u0456\u0432\u0430\u043D\u043D\u044F",
    "zh-cn": "\u52A0\u70ED\u529F\u7387"
  },
  "Heating level": {
    en: "Heating level",
    de: "Heizstufe",
    ru: "\u0423\u0440\u043E\u0432\u0435\u043D\u044C \u043D\u0430\u0433\u0440\u0435\u0432\u0430",
    pt: "N\xEDvel de aquecimento",
    nl: "Verwarmingsniveau",
    fr: "Niveau de chauffage",
    it: "Livello di riscaldamento",
    es: "Nivel de calefacci\xF3n",
    pl: "Poziom ogrzewania",
    uk: "\u0420\u0456\u0432\u0435\u043D\u044C \u043D\u0430\u0433\u0440\u0456\u0432\u0430\u043D\u043D\u044F",
    "zh-cn": "\u52A0\u70ED\u6863\u4F4D"
  },
  Heating: {
    en: "Heating",
    de: "Heizt",
    ru: "\u041D\u0430\u0433\u0440\u0435\u0432",
    pt: "A aquecer",
    nl: "Verwarmt",
    fr: "Chauffe",
    it: "Riscalda",
    es: "Calentando",
    pl: "Grzeje",
    uk: "\u041D\u0430\u0433\u0440\u0456\u0432\u0430\u0454",
    "zh-cn": "\u52A0\u70ED\u4E2D"
  },
  "Not heating": {
    en: "Not heating",
    de: "Heizt nicht",
    ru: "\u041D\u0435 \u0433\u0440\u0435\u0435\u0442",
    pt: "N\xE3o est\xE1 a aquecer",
    nl: "Verwarmt niet",
    fr: "Ne chauffe pas",
    it: "Non riscalda",
    es: "No calienta",
    pl: "Nie grzeje",
    uk: "\u041D\u0435 \u043D\u0430\u0433\u0440\u0456\u0432\u0430\u0454",
    "zh-cn": "\u672A\u52A0\u70ED"
  },
  "Open window detected": {
    en: "Open window detected",
    de: "Offenes Fenster erkannt",
    ru: "\u041E\u0431\u043D\u0430\u0440\u0443\u0436\u0435\u043D\u043E \u043E\u0442\u043A\u0440\u044B\u0442\u043E\u0435 \u043E\u043A\u043D\u043E",
    pt: "Janela aberta detetada",
    nl: "Open raam gedetecteerd",
    fr: "Fen\xEAtre ouverte d\xE9tect\xE9e",
    it: "Finestra aperta rilevata",
    es: "Ventana abierta detectada",
    pl: "Wykryto otwarte okno",
    uk: "\u0412\u0438\u044F\u0432\u043B\u0435\u043D\u043E \u0432\u0456\u0434\u0447\u0438\u043D\u0435\u043D\u0435 \u0432\u0456\u043A\u043D\u043E",
    "zh-cn": "\u68C0\u6D4B\u5230\u5F00\u7A97"
  },
  "Open window detection active": {
    en: "Open window detection on, no open window",
    de: "Fenstererkennung an, kein offenes Fenster",
    ru: "\u041E\u0431\u043D\u0430\u0440\u0443\u0436\u0435\u043D\u0438\u0435 \u043E\u0442\u043A\u0440\u044B\u0442\u043E\u0433\u043E \u043E\u043A\u043D\u0430 \u0432\u043A\u043B\u044E\u0447\u0435\u043D\u043E, \u043E\u043A\u043D\u043E \u0437\u0430\u043A\u0440\u044B\u0442\u043E",
    pt: "Dete\xE7\xE3o de janela aberta ligada, nenhuma janela aberta",
    nl: "Openraamdetectie aan, geen open raam",
    fr: "D\xE9tection de fen\xEAtre ouverte activ\xE9e, aucune fen\xEAtre ouverte",
    it: "Rilevamento finestra aperta attivo, nessuna finestra aperta",
    es: "Detecci\xF3n de ventana abierta activada, ninguna ventana abierta",
    pl: "Wykrywanie otwartego okna w\u0142\u0105czone, brak otwartego okna",
    uk: "\u0412\u0438\u044F\u0432\u043B\u0435\u043D\u043D\u044F \u0432\u0456\u0434\u0447\u0438\u043D\u0435\u043D\u043E\u0433\u043E \u0432\u0456\u043A\u043D\u0430 \u0443\u0432\u0456\u043C\u043A\u043D\u0435\u043D\u043E, \u0432\u0456\u043A\u043D\u043E \u0437\u0430\u0447\u0438\u043D\u0435\u043D\u0435",
    "zh-cn": "\u5F00\u7A97\u68C0\u6D4B\u5DF2\u5F00\u542F\uFF0C\u672A\u68C0\u6D4B\u5230\u5F00\u7A97"
  },
  "Open window detection off": {
    en: "Open window detection off",
    de: "Fenstererkennung aus",
    ru: "\u041E\u0431\u043D\u0430\u0440\u0443\u0436\u0435\u043D\u0438\u0435 \u043E\u0442\u043A\u0440\u044B\u0442\u043E\u0433\u043E \u043E\u043A\u043D\u0430 \u0432\u044B\u043A\u043B\u044E\u0447\u0435\u043D\u043E",
    pt: "Dete\xE7\xE3o de janela aberta desligada",
    nl: "Openraamdetectie uit",
    fr: "D\xE9tection de fen\xEAtre ouverte d\xE9sactiv\xE9e",
    it: "Rilevamento finestra aperta disattivato",
    es: "Detecci\xF3n de ventana abierta desactivada",
    pl: "Wykrywanie otwartego okna wy\u0142\u0105czone",
    uk: "\u0412\u0438\u044F\u0432\u043B\u0435\u043D\u043D\u044F \u0432\u0456\u0434\u0447\u0438\u043D\u0435\u043D\u043E\u0433\u043E \u0432\u0456\u043A\u043D\u0430 \u0432\u0438\u043C\u043A\u043D\u0435\u043D\u043E",
    "zh-cn": "\u5F00\u7A97\u68C0\u6D4B\u5DF2\u5173\u95ED"
  },
  "Open window": {
    en: "Open window",
    de: "Offenes Fenster",
    ru: "\u041E\u0442\u043A\u0440\u044B\u0442\u043E\u0435 \u043E\u043A\u043D\u043E",
    pt: "Janela aberta",
    nl: "Open raam",
    fr: "Fen\xEAtre ouverte",
    it: "Finestra aperta",
    es: "Ventana abierta",
    pl: "Otwarte okno",
    uk: "\u0412\u0456\u0434\u0447\u0438\u043D\u0435\u043D\u0435 \u0432\u0456\u043A\u043D\u043E",
    "zh-cn": "\u5F00\u7A97"
  }
};
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  DM_TEXTS
});
//# sourceMappingURL=dmTexts.js.map
