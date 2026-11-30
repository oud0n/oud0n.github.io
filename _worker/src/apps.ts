export interface Choice {
  value: string;
  ja: string;
  en: string;
}
interface QuestionBase {
  id: string;
  ja: string;
  en: string;
  required: boolean;
  // Issue heading when it differs from the question text.
  heading?: { ja: string; en: string };
}
export type Question = QuestionBase &
  (
    | { type: "choice"; choices: readonly Choice[] }
    | { type: "line" | "multiline"; maxLength: number }
  );
export interface App {
  id: string;
  name: string;
  titlePrefix: string;
  labels: readonly string[];
  questions: readonly Question[];
}
export const apps: readonly App[] = [
  {
    id: "laploupe",
    name: "LapLoupe",
    titlePrefix: "[不具合 / Bug]",
    labels: ["via-intake"],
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
  },
];

export function bilingual(ja: string, en: string): string {
  return ja === en ? ja : `${ja} / ${en}`;
}
