// A work item's attempts with their feedback, in real mode from the API (reloaded with the school), so the
// student's hand-in page and the teacher's review read the same attempts.
import { useEffect, useState } from "react";
import { ApiProblem, DEMO } from "./api";
import { remote } from "./remote";
import type { Feedback, Submission } from "../mocks/types";

/** Real mode: the work item's attempts with their feedback, reloaded whenever the school reloads. */
export function useAttempts(workItemId: string, syncAt: number | null) {
  const [data, setData] = useState<{ subs: Submission[] | null; feedback: Feedback[]; error: ApiProblem | null }>({ subs: null, feedback: [], error: null });
  useEffect(() => {
    if (DEMO || !workItemId) return;
    let live = true;
    remote.submissions(workItemId).then((list) => {
      if (!live) return;
      const kind = (mime: string | null): Submission["kind"] => (!mime ? "text" : mime.startsWith("image/") ? "photo" : mime.startsWith("audio/") ? "voice" : "pdf");
      setData({
        subs: list.map((x) => ({ id: x.id, workItemId: x.workItemId, attempt: x.attempt, at: Date.parse(x.createdAt), kind: kind(x.mime), text: x.text ?? undefined, fileKey: x.fileKey ?? undefined })),
        feedback: list.flatMap((x) => x.feedback.map((f) => ({ id: f.id, submissionId: f.submissionId, teacherId: f.teacherId, decision: f.decision, body: f.body, at: Date.parse(f.createdAt) }))),
        error: null,
      });
    }, (e) => live && setData({ subs: null, feedback: [], error: e instanceof ApiProblem ? e : new ApiProblem("Couldn't load the submission.", 0, "internal") }));
    return () => { live = false; };
  }, [workItemId, syncAt]);
  return data;
}

