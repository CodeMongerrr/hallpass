import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter, redirect, RouterProvider, useRouteError } from "react-router";
import { ProblemNotice } from "./ui/kit";
import { Shell, HOME } from "./ui/Shell";
import { actions, getState } from "./lib/store";
import { Join, Landing, Login, NotFound, Register } from "./pages/public";
import { AdminAudit, AdminClasses, AdminPolicy, AdminPulse, AdminRoster, AdminTrace } from "./pages/admin";
import { TeacherBoard, TeacherBriefing, TeacherNew, TeacherReview, TeacherReviewList, TeacherSubmission } from "./pages/teacher";
import { StudentHome, StudentSubmit } from "./pages/student";
import { GuardianHome } from "./pages/guardian";
import { Tracker } from "./pages/tracker";
import "./index.css";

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

const router = createBrowserRouter([
  { path: "/", element: <Landing />, errorElement: <RouteError /> },
  { path: "/login", element: <Login /> },
  { path: "/register", element: <Register /> },
  { path: "/join", element: <Join /> },
  { path: "/app", loader: async () => { await actions.boot(); const me = getState().me; return redirect(me ? HOME[me.role] : "/login"); } },
  {
    element: <Shell allow={["admin"]} />, errorElement: <RouteError />,
    children: [
      { path: "/admin", element: <AdminPulse /> },
      { path: "/admin/classes", element: <AdminClasses /> },
      { path: "/admin/roster", element: <AdminRoster /> },
      { path: "/admin/policy", element: <AdminPolicy /> },
      { path: "/admin/audit", element: <AdminAudit /> },
      { path: "/admin/audit/:cid", element: <AdminTrace /> },
    ],
  },
  { element: <Shell allow={["admin", "teacher"]} />, errorElement: <RouteError />, children: [{ path: "/tracker", element: <Tracker /> }] },
  {
    element: <Shell allow={["teacher"]} />, errorElement: <RouteError />,
    children: [
      { path: "/teacher", element: <TeacherBoard /> },
      { path: "/teacher/review", element: <TeacherReviewList /> },
      { path: "/teacher/review/:id", element: <TeacherReview /> },
      { path: "/teacher/new", element: <TeacherNew /> },
      { path: "/teacher/submissions/:id", element: <TeacherSubmission /> },
      { path: "/teacher/briefing", element: <TeacherBriefing /> },
    ],
  },
  { element: <Shell allow={["student"]} />, errorElement: <RouteError />, children: [{ path: "/student", element: <StudentHome /> }, { path: "/student/submit/:workId", element: <StudentSubmit /> }] },
  { element: <Shell allow={["guardian"]} />, errorElement: <RouteError />, children: [{ path: "/guardian", element: <GuardianHome /> }] },
  { path: "*", element: <NotFound /> },
]);

createRoot(document.getElementById("root")!).render(<StrictMode><RouterProvider router={router} /></StrictMode>);
