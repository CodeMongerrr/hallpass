-- Owner: Backend. Demo school so the app opens with data: `pnpm db:migrate && pnpm db:seed`.
-- Safe to re-run (INSERT OR IGNORE). Classes 7-B and 8-A match the Telegram test groups.
-- Web logins (demo only, all password "hallpass-demo"):
--   admin@hallpass.test (admin), rao@hallpass.test, das@hallpass.test (teachers), riya@hallpass.test (student)
-- Join codes for /link in the groups: 7-B = HP7B42, 8-A = HP8A42.

INSERT OR IGNORE INTO schools (id, name, timezone, created_at) VALUES ('sch_demo', 'Hallpass Demo School', 'Asia/Kolkata', CAST(strftime('%s','now') AS INTEGER) * 1000);

INSERT OR IGNORE INTO policies (id, school_id, version, quiet_start, quiet_end, ladder, channels, approvals, created_at) VALUES
  ('pol_demo_1', 'sch_demo', 1, '21:00', '07:00',
   '[{"at":"T-48h","to":"student"},{"at":"T-24h","to":"student"},{"at":"overdue","to":["student","teacher"]},{"at":"overdue+48h","to":"guardian"}]',
   '["telegram"]', '["create_assignment","roster_import","leave_request"]', CAST(strftime('%s','now') AS INTEGER) * 1000);

INSERT OR IGNORE INTO grades (id, school_id, name) VALUES ('grd_7', 'sch_demo', 'Grade 7'), ('grd_8', 'sch_demo', 'Grade 8');
INSERT OR IGNORE INTO classes (id, school_id, grade_id, name, join_code) VALUES
  ('cls_7b', 'sch_demo', 'grd_7', '7-B', 'HP7B42'),
  ('cls_8a', 'sch_demo', 'grd_8', '8-A', 'HP8A42');

INSERT OR IGNORE INTO users (id, school_id, role, name, email, phone, locale, created_at) VALUES
  ('usr_admin', 'sch_demo', 'admin', 'Anita Menon', 'admin@hallpass.test', NULL, 'en', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('usr_rao', 'sch_demo', 'teacher', 'Ms. Rao', 'rao@hallpass.test', NULL, 'en', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('usr_das', 'sch_demo', 'teacher', 'Mr. Das', 'das@hallpass.test', NULL, 'en', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('usr_riya', 'sch_demo', 'student', 'Riya Sharma', 'riya@hallpass.test', NULL, 'en', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('usr_g_riya', 'sch_demo', 'guardian', 'Sunita Sharma', NULL, '9876543210', 'hi', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('usr_g_kabir', 'sch_demo', 'guardian', 'Vikram Khan', NULL, '9123456780', 'en', CAST(strftime('%s','now') AS INTEGER) * 1000);

-- Better Auth credentials. Hash is scrypt of "hallpass-demo" from better-auth/crypto.
INSERT OR IGNORE INTO auth_user (id, name, email, emailVerified, createdAt, updatedAt) VALUES
  ('usr_admin', 'Anita Menon', 'admin@hallpass.test', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('usr_rao', 'Ms. Rao', 'rao@hallpass.test', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('usr_das', 'Mr. Das', 'das@hallpass.test', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('usr_riya', 'Riya Sharma', 'riya@hallpass.test', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'));
INSERT OR IGNORE INTO auth_account (id, userId, accountId, providerId, password, createdAt, updatedAt)
  SELECT 'acc_' || id, id, id, 'credential',
    'e94e68db4ec55839a7caeb6a29e486fa:033001b2f84e121bca779a386775d7e6d43a6c408759a108c73904bb2d53658f4b214c1d5d06c0749e3ea98fe9c63f5cb025dd326b209a51c3f321efd4b51624',
    createdAt, updatedAt
  FROM auth_user WHERE id IN ('usr_admin', 'usr_rao', 'usr_das', 'usr_riya');

INSERT OR IGNORE INTO teacher_classes (school_id, teacher_id, class_id, subject) VALUES
  ('sch_demo', 'usr_rao', 'cls_7b', 'Maths'), ('sch_demo', 'usr_rao', 'cls_8a', 'Maths'),
  ('sch_demo', 'usr_das', 'cls_8a', 'Science'), ('sch_demo', 'usr_das', 'cls_7b', 'Science');

INSERT OR IGNORE INTO students (id, school_id, class_id, user_id, name, roster_key) VALUES
  ('stu_riya', 'sch_demo', 'cls_7b', 'usr_riya', 'Riya Sharma', 'riya sharma|cls_7b|9876543210'),
  ('stu_aarav', 'sch_demo', 'cls_7b', NULL, 'Aarav Shah', 'aarav shah|cls_7b|'),
  ('stu_kabir', 'sch_demo', 'cls_8a', NULL, 'Kabir Khan', 'kabir khan|cls_8a|9123456780');
INSERT OR IGNORE INTO student_guardians (school_id, student_id, guardian_id, relation, opted_in_at) VALUES
  ('sch_demo', 'stu_riya', 'usr_g_riya', 'mother', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('sch_demo', 'stu_kabir', 'usr_g_kabir', 'father', CAST(strftime('%s','now') AS INTEGER) * 1000);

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
    ('usr_rao', 'cls_8a', 'rm_8a', 'Maths', '10:45', '11:30'),
    ('usr_rao', 'cls_7b', 'rm_7b', 'Maths', '13:00', '13:45'),
    ('usr_das', 'cls_8a', 'rm_lab1', 'Science', '09:45', '10:30'),
    ('usr_das', 'cls_7b', 'rm_lab2', 'Science', '11:30', '12:15'),
    ('usr_das', 'cls_8a', 'rm_lab1', 'Science', '13:45', '14:30'))
  SELECT 'tt_' || t || '_' || d || '_' || replace(st, ':', ''), 'sch_demo', t, c, r, s, d, st, en FROM days, periods;

-- One published assignment per class, so the boards are not empty.
INSERT OR IGNORE INTO assignments (id, school_id, class_id, created_by, title, subject, instructions, due_at, state, created_at) VALUES
  ('asg_fractions', 'sch_demo', 'cls_7b', 'usr_rao', 'Fractions worksheet', 'Maths', 'Solve Q1 to Q10 on page 42. Show your working.', (CAST(strftime('%s','now','+2 days') AS INTEGER)) * 1000, 'published', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('asg_plants', 'sch_demo', 'cls_8a', 'usr_das', 'Plant cell diagram', 'Science', 'Draw and label a plant cell. Photo or PDF is fine.', (CAST(strftime('%s','now','+4 days') AS INTEGER)) * 1000, 'published', CAST(strftime('%s','now') AS INTEGER) * 1000);
INSERT OR IGNORE INTO assignment_targets (assignment_id, kind, target_id) VALUES ('asg_fractions', 'class', 'cls_7b'), ('asg_plants', 'class', 'cls_8a');
INSERT OR IGNORE INTO work_items (id, school_id, assignment_id, student_id, state, blocked_reason, last_activity_at) VALUES
  ('wi_riya_fr', 'sch_demo', 'asg_fractions', 'stu_riya', 'in_progress', NULL, CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('wi_aarav_fr', 'sch_demo', 'asg_fractions', 'stu_aarav', 'blocked', 'Stuck on Q3, does not know how to find a common denominator', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('wi_kabir_pl', 'sch_demo', 'asg_plants', 'stu_kabir', 'assigned', NULL, NULL);
