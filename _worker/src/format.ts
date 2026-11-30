import { bilingual } from "./apps";
import type { Report } from "./validation";

// Format controls are rendered as visible code points in the body, not interpreted.
const invisible =
  /[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu;
const titleControls = /[\p{Cc}\u2028\u2029]/gu;
// Control characters are intentionally matched and removed from untrusted text.
// eslint-disable-next-line no-control-regex
const bodyControls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu;
// Text that would be empty once the characters below are dropped is no answer.
export function hasVisibleText(value: string): boolean {
  return value.replace(titleControls, "").replace(invisible, "").trim() !== "";
}
export function marker(submissionId: string): string {
  return `受付窓口から送信 / Sent via the report form（照合用 / ref: ${submissionId}）`;
}
// Answers are always fenced, so only a line outside a code block is ours.
export function hasMarker(body: string, submissionId: string): boolean {
  let fence = "";
  for (const line of body.replace(/\r\n?/g, "\n").split("\n")) {
    const run = /^`{3,}/.exec(line)?.[0] ?? "";
    if (fence) {
      if (run.length >= fence.length && line.trimEnd() === run) fence = "";
    } else if (run) fence = run;
    else if (line.trim() === marker(submissionId)) return true;
  }
  return false;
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
    const heading = question.heading ?? question;
    const display = choice ? bilingual(choice.ja, choice.en) : answer;
    return [
      `### ${bilingual(heading.ja, heading.en)}\n\n${codeBlock(display)}`,
    ];
  });
  body.push(marker(report.submissionId));
  return { title, body: body.join("\n\n") };
}
