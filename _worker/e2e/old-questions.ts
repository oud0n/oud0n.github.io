import { apps, type App } from "../src/apps";

// The nine questions of the screen published before plan 13 (3b9b0f3, same code
// as 0eb6ff7), used to emulate the worker on either side of the switch.
export const oldApp: App = {
  ...apps[0],
  questions: [
    {
      id: "platform",
      ja: "どの環境で使っていますか",
      en: "Which platform are you using?",
      required: true,
      type: "choice",
      choices: [
        { value: "mac", ja: "Mac", en: "Mac" },
        { value: "windows", ja: "Windows", en: "Windows" },
        { value: "iphone", ja: "iPhone", en: "iPhone" },
        { value: "ipad", ja: "iPad", en: "iPad" },
        { value: "browser", ja: "ブラウザ版", en: "Browser" },
      ],
    },
    {
      id: "os",
      ja: "そのバージョン（例：macOS 27.2、iOS 27.1。ブラウザ版は OS とブラウザの名前も）",
      en: "Its version (e.g. macOS 27.2, iOS 27.1; for web, include the OS and browser names)",
      heading: { ja: "OS とそのバージョン", en: "OS and version" },
      required: true,
      type: "line",
      maxLength: 80,
    },
    {
      id: "summary",
      ja: "何が起きたか、一言で",
      en: "Summary",
      required: true,
      type: "line",
      maxLength: 80,
    },
    {
      id: "what",
      ja: "起きたことを詳しく",
      en: "Describe what happened",
      heading: { ja: "起きたこと", en: "What happened" },
      required: true,
      type: "multiline",
      maxLength: 2000,
    },
    {
      id: "steps",
      ja: "そこまでの操作の手順",
      en: "Steps to reproduce",
      required: true,
      type: "multiline",
      maxLength: 2000,
    },
    {
      id: "expected",
      ja: "本来どうなってほしかったか",
      en: "Expected behavior",
      required: false,
      type: "multiline",
      maxLength: 1000,
    },
    {
      id: "appVersion",
      ja: "アプリのバージョン（分からなければ空で可）",
      en: "App version (if known)",
      required: false,
      type: "line",
      maxLength: 40,
    },
    {
      id: "device",
      ja: "端末の機種（分かれば）",
      en: "Device model (if known)",
      required: false,
      type: "line",
      maxLength: 80,
    },
    {
      id: "logger",
      ja: "使った計測器・データの種類（分かれば）",
      en: "Logger or data type (if known)",
      required: false,
      type: "line",
      maxLength: 80,
    },
  ],
};
