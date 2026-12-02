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
  // Guidance shown beside the field on the form; never part of the issue body.
  hint?: { ja: string; en: string };
  // Issue heading when it differs from the question name. No question sets it
  // now; format.ts still reads it and is outside this change.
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
        ja: "プラットフォーム",
        en: "Platform",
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
        id: "version",
        ja: "バージョン",
        en: "Version",
        hint: {
          ja: "アプリと OS のバージョン（ブラウザ版はブラウザの名前も）。分からなければ「不明」。例：LapLoupe 2.0、macOS 27.2",
          en: "App and OS versions (for the web version, also the browser name). If you don't know, write “unknown”. E.g. LapLoupe 2.0, macOS 27.2",
        },
        required: true,
        type: "line",
        maxLength: 80,
      },
      {
        id: "summary",
        ja: "タイトル",
        en: "Title",
        hint: {
          ja: "何が起きたか、一言で",
          en: "What happened, in a few words",
        },
        required: true,
        type: "line",
        maxLength: 80,
      },
      {
        id: "what",
        ja: "概要",
        en: "Description",
        hint: {
          ja: "何をしたら、どうなったか。分かれば、使った計測器やデータの種類、本来どうなってほしかったかも",
          en: "What you did and what happened. If you can, add the logger or data type and what you expected",
        },
        required: true,
        type: "multiline",
        maxLength: 2000,
      },
    ],
  },
];

export function bilingual(ja: string, en: string): string {
  return ja === en ? ja : `${ja} / ${en}`;
}
