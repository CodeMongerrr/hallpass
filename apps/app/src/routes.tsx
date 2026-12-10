// The route table, apart from main.tsx so tests can build a memory router over it (src/routes.test.tsx).
import type { ReactNode } from "react";
import type { Role } from "./mocks/types";
import { LIBRARY_BASE, LibraryPage, LibrarySectionPage } from "./pages/library";
import { TestEditor, TestsPage } from "./pages/tests";
import { redirect, type RouteObject, useRouteError } from "react-router";
import { ProblemNotice } from "./ui/kit";
import { Allow, Shell, HOME } from "./ui/Shell";
import { actions, getState } from "./lib/store";
import { Join, Login, NotFound, Register } from "./pages/public";
import { Landing } from "./pages/landing";
import { AdminAcademics, AdminClasses, AdminOperations, AdminOpsAttendance, AdminOpsTracker, AdminPolicy, AdminPulse, AdminRoster } from "./pages/admin";
import { Activity, ActivityDetails } from "./pages/activity";
import { AdminChannels } from "./pages/channels";
import { BriefingPage } from "./pages/briefing";
import { CoordClasses, CoordMap, CoordOverview, CoordTeachers } from "./pages/coordinator";
import { TeacherAssignment, TeacherClass, TeacherClasses, TeacherInbox, TeacherNew, TeacherOverview, TeacherReview, TeacherReviewList, TeacherSubmission, TeacherWork } from "./pages/teacher";
import { StudentSchedule } from "./pages/student-schedule";
import { StudentHome, StudentSubmit } from "./pages/student";
import { StudentDoubtsPage } from "./pages/doubts";
import { GuardianHome } from "./pages/guardian";
import { Tracker } from "./pages/tracker";
import { AdminPrivacy } from "./pages/privacy";

/** Last resort: a screen threw. Plain words and a way back instead of a stack trace or a blank page. */
function RouteError() {
  const e = useRouteError();
  console.error(e);
  return (
    <main className="mx-auto max-w-xl p-8">
      <ProblemNotice problem={{ title: "This page hit a problem and couldn't open. Reloading usually fixes it; if not, tell us what you clicked." }} onRetry={() => location.reload()} />
      <a href="/app" className="mt-4 inline-flex min-h-11 items-center underline">Go to my home page</a>
    </main>
  );
}

const only = (roles: Role[], pages: [string, ReactNode][]) => pages.map(([path, page]) => ({ path, element: <Allow roles={roles}>{page}</Allow> }));

export const routes: RouteObject[] = [
  { path: "/", element: <Landing />, errorElement: <RouteError /> },
  { path: "/login", element: <Login /> },
  { path: "/register", element: <Register /> },
  { path: "/join", element: <Join /> },
  { path: "/app", loader: async () => { await actions.boot(); const me = getState().me; return redirect(me ? HOME[me.role] : "/login"); } },
  {
    // One layout for every signed-in page, so moving between sections keeps the live socket and loaded data.
    element: <Shell />, errorElement: <RouteError />,
    children: [
      ...only(["admin"], [
        ["/admin", <AdminPulse />], ["/admin/people", <AdminClasses />], ["/admin/people/roster", <AdminRoster />],
        ["/admin/academics", <AdminAcademics />], ["/admin/operations", <AdminOperations />], ["/admin/operations/attendance", <AdminOpsAttendance />], ["/admin/operations/activity", <Activity />],
        ["/admin/operations/activity/:cid", <ActivityDetails />], ["/admin/operations/tracker", <AdminOpsTracker />], ["/admin/settings", <AdminPolicy />], ["/admin/settings/channels", <AdminChannels />], ["/admin/settings/privacy", <AdminPrivacy />],
        [LIBRARY_BASE.admin, <LibraryPage base={LIBRARY_BASE.admin} />], [`${LIBRARY_BASE.admin}/:id/:sectionId`, <LibrarySectionPage base={LIBRARY_BASE.admin} />],
      ]),
      ...only(["coordinator"], [
        ["/coordinator", <CoordOverview />], ["/coordinator/teachers", <CoordTeachers />], ["/coordinator/teachers/map", <CoordMap />], ["/coordinator/classes", <CoordClasses />],
      ]),
      ...only(["teacher"], [
        ["/teacher", <TeacherOverview />], ["/teacher/classes", <TeacherClasses />], ["/teacher/classes/:classId", <TeacherClass tab="roster" />],
        ["/teacher/classes/:classId/history", <TeacherClass tab="history" />], ["/teacher/classes/:classId/progress", <TeacherClass tab="progress" />], ["/teacher/classes/:classId/groups", <TeacherClass tab="groups" />], ["/teacher/work", <TeacherWork />], ["/teacher/work/briefs", <TeacherReviewList />],
        ["/teacher/work/new", <TeacherNew />], ["/teacher/work/:id", <TeacherAssignment tab="submissions" />], ["/teacher/work/:id/doubts", <TeacherAssignment tab="doubts" />], ["/teacher/work/:id/reminders", <TeacherAssignment tab="reminders" />], ["/teacher/work/review/:id", <TeacherReview />],
        ["/teacher/work/submission/:id", <TeacherSubmission />], ["/teacher/inbox", <TeacherInbox />],
        [LIBRARY_BASE.teacher, <LibraryPage base={LIBRARY_BASE.teacher} />], ["/teacher/work/tests", <TestsPage />], ["/teacher/work/tests/:id", <TestEditor />], [`${LIBRARY_BASE.teacher}/:id/:sectionId`, <LibrarySectionPage base={LIBRARY_BASE.teacher} />],
      ]),
      ...only(["admin", "coordinator", "teacher"], [["/tracker", <Tracker />], ["/briefing", <BriefingPage />]]),
      ...only(["student"], [["/student", <StudentHome />], ["/student/learning", <StudentHome view="learning" />], ["/student/learning/schedule", <StudentSchedule />], ["/student/doubts", <StudentDoubtsPage />], ["/student/submit/:workId", <StudentSubmit />]]),
      ...only(["guardian"], [["/guardian", <GuardianHome />], ["/guardian/children", <GuardianHome view="children" />], ["/guardian/updates", <GuardianHome view="updates" />]]),
    ],
  },
  // Old addresses from before the navigation change.
  ...["/admin/audit/:cid", "/admin/operations/audit/:cid"].map((path) => ({
    path, loader: ({ params }: { params: { cid?: string } }) => redirect(`/admin/operations/activity/${encodeURIComponent(params.cid ?? "")}`),
  })),
  ...([["/admin/audit", "/admin/operations/activity"], ["/admin/operations/audit", "/admin/operations/activity"], ["/admin/roster", "/admin/people/roster"], ["/admin/classes", "/admin/people"], ["/admin/policy", "/admin/settings"],
    ["/teacher/new", "/teacher/work/new"], ["/teacher/review", "/teacher/work/briefs"], ["/teacher/briefing", "/teacher"]] as const).map(([from, to]) => ({ path: from, loader: () => redirect(to) })),
  { path: "*", element: <NotFound /> },
];
