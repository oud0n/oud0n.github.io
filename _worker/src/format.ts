import { bilingual } from "./apps";
import type { Report } from "./validation";

// Format controls are rendered as visible code points in the body, not interpreted.
const invisible =
  /[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu;
const titleControls = /[\p{Cc}\u2028\u2029]/gu;
// Control characters are intentionally matched and removed from untrusted text.
// eslint-disable-next-line no-control-regex
const bodyControls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu;
export function marker(submissionId: string): string {
  return `受付窓口から送信 / Sent via the report form（照合用 / ref: ${submissionId}）`;
}
function visibleBody(value: string): string {
  return value
    .replace(/\r\n?/g, "\n")
    .replace(bodyControls, "")
    .replace(
      invisible,
      (char) =>
        `<U+${char.codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0")}>`,
    );
}
function codeBlock(value: string): string {
  const text = visibleBody(value);
  const longest = Math.max(
    3,
    ...(text.match(/`+/g) ?? []).map((run) => run.length),
  );
  const fence = "`".repeat(longest + 1);
  return `${fence}text\n${text}\n${fence}`;
}
export interface Formatted {
  title: string;
  body: string;
}
export function formatReport(report: Report): Formatted {
  const title = `${report.app.titlePrefix} ${report.answers.summary.replace(titleControls, "").replace(invisible, "")}`;
  const body = report.app.questions.flatMap((question) => {
    const answer = report.answers[question.id];
    if (!answer) return [];
    const choice =
      question.type === "choice"
        ? question.choices.find((option) => option.value === answer)
        : undefined;
    const display = choice ? bilingual(choice.ja, choice.en) : answer;
    return [
      `### ${bilingual(question.ja, question.en)}\n\n${codeBlock(display)}`,
    ];
  });
  body.push(marker(report.submissionId));
  return { title, body: body.join("\n\n") };
}
