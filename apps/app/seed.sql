-- Owner: Backend. Demo school so the app opens with data: `pnpm db:migrate && pnpm db:seed`.
-- Safe to re-run: it resets the demo school's staff links, timetable and people to the rows below, and leaves
-- anything else (new assignments, check-ins, audit) alone. Classes 7-B and 8-A match the Telegram test groups.
-- Web logins (demo only, all password "hallpass-demo"; staging uses its rotated password):
--   admin@hallpass.test (admin), coord@hallpass.test (coordinator, Grades 7 and 8), rao@hallpass.test (7-B Maths), das@hallpass.test (8-A Science),
--   khan@hallpass.test (Maths in 7-B and 8-A), riya@, aarav@ (7-B), meera@, kabir@ (8-A) students,
--   sunita@hallpass.test (parent of Riya and Meera), neha@hallpass.test (parent of Kabir).
-- POST /ops/demo/reset (ops token, dev and staging only) puts the demo school back to this file's state.
-- Test personas for `/as <persona>` in chat (ENVIRONMENT=dev only) use these stable user ids; see PERSONAS in api/repo.ts.
-- Join codes for /link in the groups: 7-B = HP7B42, 8-A = HP8A42.

INSERT INTO schools (id, name, timezone, created_at) VALUES ('sch_demo', 'Lodha World School', 'Asia/Kolkata', CAST(strftime('%s','now') AS INTEGER) * 1000)
  ON CONFLICT(id) DO UPDATE SET name = excluded.name, timezone = excluded.timezone;

-- School policy as agreed for the demo: duty hours 07:30-14:00.
INSERT INTO policies (id, school_id, version, quiet_start, quiet_end, duty_start, duty_end, ladder, channels, approvals, created_at) VALUES
  ('pol_demo_1', 'sch_demo', 1, '21:00', '07:00', '07:30', '14:00',
   '[{"at":"T-48h","to":"student"},{"at":"T-24h","to":"student"},{"at":"overdue","to":["student","teacher"]},{"at":"overdue+48h","to":"guardian"}]',
   '["telegram"]', '["create_assignment","roster_import","leave_request"]', CAST(strftime('%s','now') AS INTEGER) * 1000)
  ON CONFLICT(id) DO UPDATE SET duty_start = excluded.duty_start, duty_end = excluded.duty_end;
-- Agreed demo settings: attendance concern under 75% over 30 days or 3 absences in a row, lesson prompt 5 minutes
-- after a slot ends, parent languages English and Hindi, model spend capped at $1 a day.
UPDATE policies SET attendance_min_percent = 75, attendance_window_days = 30, attendance_absent_streak = 3,
  lesson_prompt_minutes = 5, parent_languages = '["en","hi"]', ai_daily_cap_usd = 1 WHERE id = 'pol_demo_1';

-- Converge an older seed: drop links that changed shape, and rows from an earlier version of this file.
DELETE FROM teacher_classes WHERE school_id = 'sch_demo';
DELETE FROM timetable_slots WHERE school_id = 'sch_demo' AND id LIKE 'tt_%';
DELETE FROM student_guardians WHERE school_id = 'sch_demo';
DELETE FROM users WHERE id = 'usr_g_meera';

INSERT OR IGNORE INTO grades (id, school_id, name) VALUES ('grd_7', 'sch_demo', 'Grade 7'), ('grd_8', 'sch_demo', 'Grade 8');
INSERT OR IGNORE INTO classes (id, school_id, grade_id, name, join_code) VALUES
  ('cls_7b', 'sch_demo', 'grd_7', '7-B', 'HP7B42'),
  ('cls_8a', 'sch_demo', 'grd_8', '8-A', 'HP8A42');

INSERT OR REPLACE INTO users (id, school_id, role, name, email, phone, locale, created_at) VALUES
  ('usr_admin', 'sch_demo', 'admin', 'Anita Menon', 'admin@hallpass.test', NULL, 'en', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('usr_coord', 'sch_demo', 'coordinator', 'Priya Nair', 'coord@hallpass.test', NULL, 'en', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('usr_rao', 'sch_demo', 'teacher', 'Ms. Rao', 'rao@hallpass.test', NULL, 'en', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('usr_das', 'sch_demo', 'teacher', 'Mr. Das', 'das@hallpass.test', NULL, 'en', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('usr_riya', 'sch_demo', 'student', 'Riya Sharma', 'riya@hallpass.test', NULL, 'en', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('usr_aarav', 'sch_demo', 'student', 'Aarav Shah', 'aarav@hallpass.test', NULL, 'en', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('usr_khan', 'sch_demo', 'teacher', 'Mr. Khan', 'khan@hallpass.test', NULL, 'en', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('usr_meera', 'sch_demo', 'student', 'Meera Sharma', 'meera@hallpass.test', NULL, 'en', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('usr_kabir', 'sch_demo', 'student', 'Kabir Mehta', 'kabir@hallpass.test', NULL, 'en', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('usr_g_riya', 'sch_demo', 'guardian', 'Sunita Sharma', 'sunita@hallpass.test', '9876543210', 'hi', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('usr_g_kabir', 'sch_demo', 'guardian', 'Neha Mehta', 'neha@hallpass.test', '9123456780', 'en', CAST(strftime('%s','now') AS INTEGER) * 1000);

-- Better Auth credentials. Hash is scrypt of "hallpass-demo" from better-auth/crypto.
INSERT OR IGNORE INTO auth_user (id, name, email, emailVerified, createdAt, updatedAt)
  SELECT id, name, email, 1, strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now') FROM users WHERE school_id = 'sch_demo' AND email IS NOT NULL;
INSERT OR IGNORE INTO auth_account (id, userId, accountId, providerId, password, createdAt, updatedAt)
  SELECT 'acc_' || id, id, id, 'credential',
    'e94e68db4ec55839a7caeb6a29e486fa:033001b2f84e121bca779a386775d7e6d43a6c408759a108c73904bb2d53658f4b214c1d5d06c0749e3ea98fe9c63f5cb025dd326b209a51c3f321efd4b51624',
    createdAt, updatedAt
  FROM auth_user WHERE id IN (SELECT id FROM users WHERE school_id = 'sch_demo');

-- Priya Nair coordinates Grades 7 and 8.
INSERT OR IGNORE INTO coordinator_scopes (school_id, user_id, grade_id) VALUES ('sch_demo', 'usr_coord', 'grd_7'), ('sch_demo', 'usr_coord', 'grd_8');

INSERT OR IGNORE INTO teacher_classes (school_id, teacher_id, class_id, subject) VALUES
  ('sch_demo', 'usr_rao', 'cls_7b', 'Maths'), ('sch_demo', 'usr_das', 'cls_8a', 'Science'),
  ('sch_demo', 'usr_khan', 'cls_7b', 'Maths'), ('sch_demo', 'usr_khan', 'cls_8a', 'Maths');

INSERT OR REPLACE INTO students (id, school_id, class_id, user_id, name, roster_key) VALUES
  ('stu_riya', 'sch_demo', 'cls_7b', 'usr_riya', 'Riya Sharma', 'riya sharma|cls_7b|9876543210'),
  ('stu_aarav', 'sch_demo', 'cls_7b', 'usr_aarav', 'Aarav Shah', 'aarav shah|cls_7b|'),
  ('stu_meera', 'sch_demo', 'cls_8a', 'usr_meera', 'Meera Sharma', 'meera sharma|cls_8a|9876543210'),
  ('stu_kabir', 'sch_demo', 'cls_8a', 'usr_kabir', 'Kabir Mehta', 'kabir mehta|cls_8a|9123456780');
INSERT OR IGNORE INTO student_guardians (school_id, student_id, guardian_id, relation, opted_in_at) VALUES
  ('sch_demo', 'stu_riya', 'usr_g_riya', 'mother', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('sch_demo', 'stu_meera', 'usr_g_riya', 'mother', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('sch_demo', 'stu_kabir', 'usr_g_kabir', 'mother', CAST(strftime('%s','now') AS INTEGER) * 1000);

-- Floor plan in map units (0..1000). Main block on the left, science block on the right.
INSERT OR IGNORE INTO buildings (id, school_id, name, lat, lng) VALUES
  ('bld_main', 'sch_demo', 'Main block', NULL, NULL), ('bld_sci', 'sch_demo', 'Science block', NULL, NULL);
INSERT OR IGNORE INTO rooms (id, school_id, building_id, name, floor, x, y, w, h, kind) VALUES
  ('rm_7b', 'sch_demo', 'bld_main', 'Room 7-B', 0, 40, 60, 200, 140, 'classroom'),
  ('rm_8a', 'sch_demo', 'bld_main', 'Room 8-A', 0, 260, 60, 200, 140, 'classroom'),
  ('rm_staff', 'sch_demo', 'bld_main', 'Staff room', 0, 40, 220, 200, 120, 'staff'),
  ('rm_office', 'sch_demo', 'bld_main', 'Office', 0, 260, 220, 200, 120, 'office'),
  ('rm_hall', 'sch_demo', 'bld_main', 'Assembly hall', 1, 40, 60, 420, 280, 'hall'),
  ('rm_lab1', 'sch_demo', 'bld_sci', 'Lab 1', 0, 560, 60, 200, 140, 'lab'),
  ('rm_lab2', 'sch_demo', 'bld_sci', 'Lab 2', 0, 780, 60, 180, 140, 'lab'),
  ('rm_ground', 'sch_demo', 'bld_sci', 'Ground', 0, 560, 400, 400, 260, 'ground');

-- Monday to Friday, same periods each day.
INSERT OR IGNORE INTO timetable_slots (id, school_id, teacher_id, class_id, room_id, subject, weekday, start, "end")
  WITH days(d) AS (VALUES (1), (2), (3), (4), (5)),
  periods(t, c, r, s, st, en) AS (VALUES
    ('usr_rao', 'cls_7b', 'rm_7b', 'Maths', '09:00', '09:45'),
    ('usr_rao', 'cls_7b', 'rm_7b', 'Maths', '10:45', '11:30'),
    ('usr_rao', 'cls_7b', 'rm_7b', 'Maths', '13:00', '13:45'),
    ('usr_das', 'cls_8a', 'rm_lab1', 'Science', '09:45', '10:30'),
    ('usr_das', 'cls_8a', 'rm_lab2', 'Science', '11:30', '12:15'),
    ('usr_das', 'cls_8a', 'rm_lab1', 'Science', '13:45', '14:30'),
    ('usr_khan', 'cls_8a', 'rm_8a', 'Maths', '09:00', '09:45'),
    ('usr_khan', 'cls_7b', 'rm_7b', 'Maths', '11:30', '12:15'))
  SELECT 'tt_' || t || '_' || d || '_' || replace(st, ':', ''), 'sch_demo', t, c, r, s, d, st, en FROM days, periods;

-- Assignments in every state, and work in every state across the three students:
-- assigned, in_progress, blocked, submitted, revision_requested, completed. Due dates are relative to now.
INSERT OR IGNORE INTO assignments (id, school_id, class_id, created_by, title, subject, instructions, due_at, state, created_at) VALUES
  ('asg_fractions', 'sch_demo', 'cls_7b', 'usr_rao', 'Fractions worksheet', 'Maths', 'Solve Q1 to Q10 on page 42. Show your working.', CAST(strftime('%s','now','+2 days') AS INTEGER) * 1000, 'published', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('asg_geometry', 'sch_demo', 'cls_7b', 'usr_rao', 'Angles in triangles', 'Maths', 'Exercise 6.2, all parts. Diagrams in pencil.', CAST(strftime('%s','now','-1 days') AS INTEGER) * 1000, 'published', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('asg_decimals', 'sch_demo', 'cls_7b', 'usr_rao', 'Decimals practice', 'Maths', 'Worksheet B, questions 1 to 15.', CAST(strftime('%s','now','+5 days') AS INTEGER) * 1000, 'published', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('asg_mental', 'sch_demo', 'cls_7b', 'usr_rao', 'Mental maths quiz', 'Maths', 'Ten quick questions, no calculator.', CAST(strftime('%s','now','-3 days') AS INTEGER) * 1000, 'published', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('asg_ratios', 'sch_demo', 'cls_7b', 'usr_rao', 'Ratios project', 'Maths', 'Draft brief: compare recipe ratios at home.', CAST(strftime('%s','now','+9 days') AS INTEGER) * 1000, 'draft', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('asg_plants', 'sch_demo', 'cls_8a', 'usr_das', 'Plant cell diagram', 'Science', 'Draw and label a plant cell. Photo or PDF is fine.', CAST(strftime('%s','now','+4 days') AS INTEGER) * 1000, 'published', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('asg_circuits', 'sch_demo', 'cls_8a', 'usr_das', 'Simple circuits', 'Science', 'Build the circuit on page 88 and explain each part.', CAST(strftime('%s','now','-2 days') AS INTEGER) * 1000, 'published', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('asg_acids', 'sch_demo', 'cls_8a', 'usr_das', 'Acids and bases', 'Science', 'Answer the five questions at the end of chapter 5.', CAST(strftime('%s','now','+6 days') AS INTEGER) * 1000, 'published', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('asg_magnets', 'sch_demo', 'cls_8a', 'usr_das', 'Magnets lab report', 'Science', 'Lab report from Friday, waiting for approval.', CAST(strftime('%s','now','+8 days') AS INTEGER) * 1000, 'pending_approval', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('asg_algebra', 'sch_demo', 'cls_8a', 'usr_khan', 'Algebra basics', 'Maths', 'Exercise 3.1, questions 1 to 12.', CAST(strftime('%s','now','+3 days') AS INTEGER) * 1000, 'published', CAST(strftime('%s','now') AS INTEGER) * 1000);
INSERT OR IGNORE INTO assignment_targets (assignment_id, kind, target_id) VALUES ('asg_fractions', 'class', 'cls_7b'),
('asg_geometry', 'class', 'cls_7b'),
('asg_decimals', 'class', 'cls_7b'),
('asg_mental', 'class', 'cls_7b'),
('asg_ratios', 'class', 'cls_7b'),
('asg_plants', 'class', 'cls_8a'),
('asg_circuits', 'class', 'cls_8a'),
('asg_acids', 'class', 'cls_8a'),
('asg_magnets', 'class', 'cls_8a'),
('asg_algebra', 'class', 'cls_8a');
INSERT OR IGNORE INTO work_items (id, school_id, assignment_id, student_id, state, blocked_reason, last_activity_at) VALUES
  ('wi_riya_fr', 'sch_demo', 'asg_fractions', 'stu_riya', 'in_progress', NULL, CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('wi_aarav_fr', 'sch_demo', 'asg_fractions', 'stu_aarav', 'blocked', 'Stuck on Q3, does not know how to find a common denominator', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('wi_riya_geo', 'sch_demo', 'asg_geometry', 'stu_riya', 'submitted', NULL, CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('wi_aarav_geo', 'sch_demo', 'asg_geometry', 'stu_aarav', 'assigned', NULL, NULL),
  ('wi_riya_dec', 'sch_demo', 'asg_decimals', 'stu_riya', 'revision_requested', NULL, CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('wi_aarav_dec', 'sch_demo', 'asg_decimals', 'stu_aarav', 'completed', NULL, CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('wi_riya_men', 'sch_demo', 'asg_mental', 'stu_riya', 'completed', NULL, CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('wi_aarav_men', 'sch_demo', 'asg_mental', 'stu_aarav', 'submitted', NULL, CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('wi_meera_pl', 'sch_demo', 'asg_plants', 'stu_meera', 'assigned', NULL, NULL),
  ('wi_meera_ci', 'sch_demo', 'asg_circuits', 'stu_meera', 'submitted', NULL, CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('wi_meera_ac', 'sch_demo', 'asg_acids', 'stu_meera', 'blocked', 'Not sure what counts as a base at home', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('wi_meera_al', 'sch_demo', 'asg_algebra', 'stu_meera', 'in_progress', NULL, CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('wi_kabir_pl', 'sch_demo', 'asg_plants', 'stu_kabir', 'in_progress', NULL, CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('wi_kabir_ci', 'sch_demo', 'asg_circuits', 'stu_kabir', 'assigned', NULL, NULL),
  ('wi_kabir_ac', 'sch_demo', 'asg_acids', 'stu_kabir', 'assigned', NULL, NULL),
  ('wi_kabir_al', 'sch_demo', 'asg_algebra', 'stu_kabir', 'submitted', NULL, CAST(strftime('%s','now') AS INTEGER) * 1000);
INSERT OR IGNORE INTO submissions (id, school_id, work_item_id, attempt, text, file_key, transcript, created_at) VALUES
  ('sub_riya_geo', 'sch_demo', 'wi_riya_geo', 1, 'Answers attached, part c was hard.', NULL, NULL, CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('sub_riya_dec', 'sch_demo', 'wi_riya_dec', 1, 'Done all 15.', NULL, NULL, CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('sub_aarav_dec', 'sch_demo', 'wi_aarav_dec', 1, 'All done.', NULL, NULL, CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('sub_riya_men', 'sch_demo', 'wi_riya_men', 1, '9 out of 10 I think.', NULL, NULL, CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('sub_aarav_men', 'sch_demo', 'wi_aarav_men', 1, 'Finished.', NULL, NULL, CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('sub_meera_ci', 'sch_demo', 'wi_meera_ci', 1, 'Bulb lit up, explanation below.', NULL, NULL, CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('sub_kabir_al', 'sch_demo', 'wi_kabir_al', 1, 'All twelve done.', NULL, NULL, CAST(strftime('%s','now') AS INTEGER) * 1000);
INSERT OR IGNORE INTO feedback (id, school_id, submission_id, teacher_id, decision, body, created_at) VALUES
  ('fb_riya_dec', 'sch_demo', 'sub_riya_dec', 'usr_rao', 'revision', 'Q7 to Q9: line up the decimal points and redo.', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('fb_aarav_dec', 'sch_demo', 'sub_aarav_dec', 'usr_rao', 'complete', 'Neat work.', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('fb_riya_men', 'sch_demo', 'sub_riya_men', 'usr_rao', 'complete', 'Good, 9/10.', CAST(strftime('%s','now') AS INTEGER) * 1000);

-- The last ten days of attendance. Aarav is absent three days running and at 50%, so he is flagged.
INSERT OR IGNORE INTO attendance (id, school_id, subject_kind, subject_id, class_id, date, status, note, marked_by, source, supersedes_id, created_at)
  WITH days(k) AS (VALUES (1), (2), (3), (4), (5), (6), (7), (8), (9), (10)),
  kids(s, c, t) AS (VALUES ('stu_riya', 'cls_7b', 'usr_rao'), ('stu_aarav', 'cls_7b', 'usr_rao'), ('stu_meera', 'cls_8a', 'usr_das'), ('stu_kabir', 'cls_8a', 'usr_das'))
  SELECT 'att_' || s || '_' || k, 'sch_demo', 'student', s, c, date('now', '+330 minutes', '-' || k || ' days'),
    CASE WHEN s = 'stu_aarav' AND k IN (1, 2, 3, 6, 8) THEN 'absent' WHEN s = 'stu_kabir' AND k = 4 THEN 'late' ELSE 'present' END,
    NULL, t, 'web', NULL, CAST(strftime('%s','now') AS INTEGER) * 1000
  FROM days, kids;

-- One blocked doubt: Aarav is stuck on the fractions worksheet, and his work item waits on it.
INSERT OR IGNORE INTO doubts (id, school_id, class_id, student_id, assignment_id, question_ref, state, created_at, updated_at) VALUES
  ('dbt_aarav_fr', 'sch_demo', 'cls_7b', 'stu_aarav', 'asg_fractions', 'Q3', 'open', CAST(strftime('%s','now') AS INTEGER) * 1000, CAST(strftime('%s','now') AS INTEGER) * 1000);
INSERT OR IGNORE INTO doubt_messages (id, school_id, doubt_id, author_id, body, internal, created_at) VALUES
  ('dm_aarav_fr_1', 'sch_demo', 'dbt_aarav_fr', 'usr_aarav', 'I don''t know how to find a common denominator for Q3.', 0, CAST(strftime('%s','now') AS INTEGER) * 1000);
UPDATE work_items SET blocked_doubt_id = 'dbt_aarav_fr' WHERE id = 'wi_aarav_fr' AND state = 'blocked';

-- One lesson waiting for completion: today's first 7-B Maths period, already asked about (none on weekends).
INSERT OR IGNORE INTO lessons (id, school_id, class_id, slot_id, date, teacher_id, status, topic, asked_at, created_at)
  SELECT 'les_today_7b', 'sch_demo', 'cls_7b', id, date('now', '+330 minutes'), 'usr_rao', 'planned', 'Equivalent fractions',
    CAST(strftime('%s','now') AS INTEGER) * 1000, CAST(strftime('%s','now') AS INTEGER) * 1000
  FROM timetable_slots WHERE id = 'tt_usr_rao_' || strftime('%w', 'now', '+330 minutes') || '_0900';

;

-- Sunita's Updates page: two messages the school already sent about Riya, and last week's digest.
-- Fixed ids so a reset replaces them; the reset clears wi_* reminder decisions before replaying this.
INSERT OR REPLACE INTO reminder_decisions (id, school_id, work_item_id, rule, slot, decision, policy_version, outbox_id, at) VALUES
  ('rd_demo_riya_geo', 'sch_demo', 'wi_riya_geo', 'overdue_guardian', 'demo', 'send', 1, NULL, (CAST(strftime('%s','now') AS INTEGER) - 20 * 3600) * 1000),
  ('rd_demo_riya_dec', 'sch_demo', 'wi_riya_dec', 'blocked_guardian', 'demo', 'send', 1, NULL, (CAST(strftime('%s','now') AS INTEGER) - 2 * 86400) * 1000);

INSERT OR REPLACE INTO family_digests (id, school_id, guardian_id, student_id, week_of, text, language, source, note, todo, created_at, seen_at) VALUES
  ('fd_demo_riya', 'sch_demo', 'usr_g_riya', 'stu_riya', date('now', '-3 days'),
   'This week Riya handed in Angles in triangles and finished the Mental maths quiz. Ms. Rao asked her to redo Decimals practice, which is still open. The Fractions worksheet is due on Thursday.',
   'en', 'template', NULL, '["Ask Riya to show you her Decimals corrections","Check the Fractions worksheet goes in by Thursday"]',
   (CAST(strftime('%s','now') AS INTEGER) - 3 * 86400) * 1000, NULL);
