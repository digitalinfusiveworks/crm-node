import * as R from "../utils/recruitmentRules";
export const PENDING_INTERVIEW_STATES = [
  "SCHEDULED",
  "CONFIRMED",
  "RESCHEDULED",
];
export function validInterviewStage(
  application: any,
  stage: string,
  type: string,
) {
  const reserved = [
    "APPLIED",
    "SCREENING",
    "SHORTLISTED",
    "SELECTED",
    "OFFER",
    "OFFER_ACCEPTED",
    "HIRED",
  ];
  if (!application.stages.includes(stage) || reserved.includes(stage))
    R.fail(400, "Choose an interview round from this application pipeline.");
  if (
    type === "Final" &&
    application.stages.includes("FINAL_INTERVIEW") &&
    stage !== "FINAL_INTERVIEW"
  )
    R.fail(400, "Choose Final interview as the round for a Final interview.");
}
export function interviewSelectionBlocker(interviews: any[] = []): string {
  if (!interviews.length) return "";
  if (interviews.some((i) => PENDING_INTERVIEW_STATES.includes(i.status)))
    return "Finish, cancel or mark no-show for all scheduled interviews before selecting the candidate.";
  const completed = interviews.filter((i) => i.status === "COMPLETED");
  if (!completed.length)
    return "No completed interview is available. Schedule and complete an interview before selecting the candidate.";
  if (completed.some((i) => !i.feedback?.length))
    return "Collect at least one assigned interviewer’s feedback for each completed interview before selecting the candidate.";
  return "";
}
export function validateInterviewStatus(
  interview: any,
  next: string,
  now = new Date(),
) {
  if (
    !PENDING_INTERVIEW_STATES.includes(interview.status) ||
    !["CONFIRMED", "COMPLETED", "CANCELLED", "NO_SHOW"].includes(next) ||
    next === interview.status
  )
    R.fail(409, "Invalid interview status change.");
  if (next === "NO_SHOW" && interview.feedback?.length)
    R.fail(
      409,
      "Feedback is already recorded. Complete or cancel this session instead.",
    );
  if (
    ["COMPLETED", "NO_SHOW"].includes(next) &&
    new Date(interview.start) > now
  )
    R.fail(
      400,
      "This interview has not started. Complete or mark no-show on or after its scheduled start.",
    );
}
export function syncInterviewStage(application: any) {
  if (
    ["SELECTED", "OFFER", "OFFER_ACCEPTED", "HIRED"].includes(application.stage)
  )
    return;
  let furthest = -1;
  for (const interview of application.interviews)
    if ([...PENDING_INTERVIEW_STATES, "COMPLETED"].includes(interview.status)) {
      const position = application.stages.indexOf(interview.stage);
      if (position > furthest) furthest = position;
    }
  if (furthest >= 0) application.stage = application.stages[furthest];
}
