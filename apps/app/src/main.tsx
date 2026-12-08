import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter, redirect, RouterProvider } from "react-router";
import { Shell, HOME } from "./ui/Shell";
import { getState } from "./lib/store";
import { Join, Landing, Login, NotFound, Register } from "./pages/public";
import { AdminAudit, AdminClasses, AdminPolicy, AdminPulse, AdminRoster, AdminTrace } from "./pages/admin";
import { TeacherBoard, TeacherBriefing, TeacherNew, TeacherReview, TeacherReviewList, TeacherSubmission } from "./pages/teacher";
import { StudentHome, StudentSubmit } from "./pages/student";
import { GuardianHome } from "./pages/guardian";
import { Tracker } from "./pages/tracker";
import "./index.css";

const router = createBrowserRouter([
  { path: "/", element: <Landing /> },
  { path: "/login", element: <Login /> },
  { path: "/register", element: <Register /> },
  { path: "/join", element: <Join /> },
  { path: "/app", loader: () => { const me = getState().me; return redirect(me ? HOME[me.role] : "/login"); } },
  {
    element: <Shell allow={["admin"]} />,
    children: [
      { path: "/admin", element: <AdminPulse /> },
      { path: "/admin/classes", element: <AdminClasses /> },
      { path: "/admin/roster", element: <AdminRoster /> },
      { path: "/admin/policy", element: <AdminPolicy /> },
      { path: "/admin/audit", element: <AdminAudit /> },
      { path: "/admin/audit/:cid", element: <AdminTrace /> },
    ],
  },
  { element: <Shell allow={["admin", "teacher"]} />, children: [{ path: "/tracker", element: <Tracker /> }] },
  {
    element: <Shell allow={["teacher"]} />,
    children: [
      { path: "/teacher", element: <TeacherBoard /> },
      { path: "/teacher/review", element: <TeacherReviewList /> },
      { path: "/teacher/review/:id", element: <TeacherReview /> },
      { path: "/teacher/new", element: <TeacherNew /> },
      { path: "/teacher/submissions/:id", element: <TeacherSubmission /> },
      { path: "/teacher/briefing", element: <TeacherBriefing /> },
    ],
  },
  { element: <Shell allow={["student"]} />, children: [{ path: "/student", element: <StudentHome /> }, { path: "/student/submit/:workId", element: <StudentSubmit /> }] },
  { element: <Shell allow={["guardian"]} />, children: [{ path: "/guardian", element: <GuardianHome /> }] },
  { path: "*", element: <NotFound /> },
]);

createRoot(document.getElementById("root")!).render(<StrictMode><RouterProvider router={router} /></StrictMode>);
