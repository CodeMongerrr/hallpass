CREATE TABLE `assignment_targets` (
	`assignment_id` text NOT NULL,
	`kind` text NOT NULL,
	`target_id` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `at_pk` ON `assignment_targets` (`assignment_id`,`kind`,`target_id`);--> statement-breakpoint
CREATE TABLE `assignments` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`class_id` text NOT NULL,
	`created_by` text NOT NULL,
	`title` text NOT NULL,
	`subject` text,
	`instructions` text NOT NULL,
	`due_at` integer NOT NULL,
	`state` text DEFAULT 'draft' NOT NULL,
	`source_document_id` text,
	`telegram_topic_id` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `audit_events` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`correlation_id` text NOT NULL,
	`actor_id` text,
	`actor_kind` text NOT NULL,
	`action` text NOT NULL,
	`resource_kind` text,
	`resource_id` text,
	`outcome` text NOT NULL,
	`detail` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `audit_school_at` ON `audit_events` (`school_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `audit_corr` ON `audit_events` (`correlation_id`);--> statement-breakpoint
CREATE TABLE `channel_identities` (
	`channel` text NOT NULL,
	`channel_user_id` text NOT NULL,
	`user_id` text NOT NULL,
	`school_id` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ci_pk` ON `channel_identities` (`channel`,`channel_user_id`);--> statement-breakpoint
CREATE TABLE `class_chats` (
	`channel` text NOT NULL,
	`chat_id` text NOT NULL,
	`school_id` text NOT NULL,
	`class_id` text NOT NULL,
	`is_forum` integer DEFAULT false NOT NULL,
	`linked_by` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `cc_pk` ON `class_chats` (`channel`,`chat_id`);--> statement-breakpoint
CREATE TABLE `classes` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`grade_id` text NOT NULL,
	`name` text NOT NULL,
	`join_code` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `classes_school_name` ON `classes` (`school_id`,`name`);--> statement-breakpoint
CREATE UNIQUE INDEX `classes_join` ON `classes` (`join_code`);--> statement-breakpoint
CREATE TABLE `documents` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`sha256` text NOT NULL,
	`file_key` text NOT NULL,
	`mime` text NOT NULL,
	`bytes` integer NOT NULL,
	`type` text NOT NULL,
	`owner_kind` text NOT NULL,
	`owner_id` text NOT NULL,
	`uploaded_by` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `docs_school_sha` ON `documents` (`school_id`,`sha256`);--> statement-breakpoint
CREATE TABLE `feedback` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`submission_id` text NOT NULL,
	`teacher_id` text NOT NULL,
	`decision` text NOT NULL,
	`body` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `grades` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`name` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `grades_school_name` ON `grades` (`school_id`,`name`);--> statement-breakpoint
CREATE TABLE `invites` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`role` text NOT NULL,
	`code_hash` text NOT NULL,
	`student_id` text,
	`class_id` text,
	`expires_at` integer NOT NULL,
	`used_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `invite_code` ON `invites` (`code_hash`);--> statement-breakpoint
CREATE TABLE `policies` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`version` integer NOT NULL,
	`quiet_start` text DEFAULT '21:00' NOT NULL,
	`quiet_end` text DEFAULT '07:00' NOT NULL,
	`ladder` text NOT NULL,
	`channels` text NOT NULL,
	`approvals` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `policy_version` ON `policies` (`school_id`,`version`);--> statement-breakpoint
CREATE TABLE `schools` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`timezone` text DEFAULT 'Asia/Kolkata' NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `student_group_members` (
	`group_id` text NOT NULL,
	`student_id` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sgm_pk` ON `student_group_members` (`group_id`,`student_id`);--> statement-breakpoint
CREATE TABLE `student_groups` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`class_id` text NOT NULL,
	`name` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `student_guardians` (
	`school_id` text NOT NULL,
	`student_id` text NOT NULL,
	`guardian_id` text NOT NULL,
	`relation` text,
	`opted_in_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sg_pk` ON `student_guardians` (`student_id`,`guardian_id`);--> statement-breakpoint
CREATE TABLE `students` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`class_id` text NOT NULL,
	`user_id` text,
	`name` text NOT NULL,
	`roster_key` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `students_class` ON `students` (`class_id`);--> statement-breakpoint
CREATE TABLE `submissions` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`work_item_id` text NOT NULL,
	`attempt` integer NOT NULL,
	`text` text,
	`file_key` text,
	`transcript` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sub_attempt` ON `submissions` (`work_item_id`,`attempt`);--> statement-breakpoint
CREATE TABLE `teacher_classes` (
	`school_id` text NOT NULL,
	`teacher_id` text NOT NULL,
	`class_id` text NOT NULL,
	`subject` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `tc_pk` ON `teacher_classes` (`teacher_id`,`class_id`,`subject`);--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`role` text NOT NULL,
	`name` text NOT NULL,
	`email` text,
	`phone` text,
	`locale` text DEFAULT 'en' NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `users_school_role` ON `users` (`school_id`,`role`);--> statement-breakpoint
CREATE TABLE `work_items` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`assignment_id` text NOT NULL,
	`student_id` text NOT NULL,
	`state` text DEFAULT 'assigned' NOT NULL,
	`blocked_reason` text,
	`last_activity_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `wi_pk` ON `work_items` (`assignment_id`,`student_id`);--> statement-breakpoint
CREATE TABLE `buildings` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`name` text NOT NULL,
	`lat` real,
	`lng` real
);
--> statement-breakpoint
CREATE TABLE `cover_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`absent_teacher_id` text NOT NULL,
	`slot_id` text NOT NULL,
	`date` text NOT NULL,
	`cover_teacher_id` text,
	`state` text DEFAULT 'open' NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `cover_slot_date` ON `cover_requests` (`slot_id`,`date`);--> statement-breakpoint
CREATE TABLE `rooms` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`building_id` text NOT NULL,
	`name` text NOT NULL,
	`floor` integer DEFAULT 0 NOT NULL,
	`x` integer NOT NULL,
	`y` integer NOT NULL,
	`w` integer NOT NULL,
	`h` integer NOT NULL,
	`kind` text DEFAULT 'classroom' NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `rooms_school_name` ON `rooms` (`school_id`,`name`);--> statement-breakpoint
CREATE TABLE `teacher_checkins` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`teacher_id` text NOT NULL,
	`room_id` text,
	`status` text NOT NULL,
	`source` text NOT NULL,
	`at` integer NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `checkin_teacher_at` ON `teacher_checkins` (`teacher_id`,`at`);--> statement-breakpoint
CREATE TABLE `timetable_slots` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`teacher_id` text NOT NULL,
	`class_id` text,
	`room_id` text NOT NULL,
	`subject` text,
	`weekday` integer NOT NULL,
	`start` text NOT NULL,
	`end` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `tt_teacher_day` ON `timetable_slots` (`teacher_id`,`weekday`);--> statement-breakpoint
CREATE TABLE `inbound_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`channel` text NOT NULL,
	`provider_message_id` text NOT NULL,
	`school_id` text,
	`correlation_id` text NOT NULL,
	`envelope` text NOT NULL,
	`status` text DEFAULT 'received' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`error` text,
	`received_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `inbound_dedupe` ON `inbound_messages` (`channel`,`provider_message_id`);--> statement-breakpoint
CREATE INDEX `inbound_status` ON `inbound_messages` (`status`);--> statement-breakpoint
CREATE TABLE `outbox` (
	`id` text PRIMARY KEY NOT NULL,
	`idem_key` text NOT NULL,
	`school_id` text NOT NULL,
	`correlation_id` text NOT NULL,
	`channel` text NOT NULL,
	`chat_id` text NOT NULL,
	`topic_id` text,
	`payload` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`provider_message_id` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`error` text,
	`not_before` integer,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `outbox_idem` ON `outbox` (`idem_key`);--> statement-breakpoint
CREATE INDEX `outbox_status` ON `outbox` (`status`,`not_before`);--> statement-breakpoint
CREATE TABLE `reminder_decisions` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`work_item_id` text NOT NULL,
	`rule` text NOT NULL,
	`slot` text NOT NULL,
	`decision` text NOT NULL,
	`policy_version` integer NOT NULL,
	`outbox_id` text,
	`at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `reminder_once` ON `reminder_decisions` (`work_item_id`,`rule`,`slot`);--> statement-breakpoint
CREATE TABLE `ai_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text,
	`correlation_id` text NOT NULL,
	`task` text NOT NULL,
	`model` text NOT NULL,
	`prompt_version` text NOT NULL,
	`input_tokens` integer,
	`output_tokens` integer,
	`cost_usd` real,
	`latency_ms` integer,
	`ok` integer NOT NULL,
	`error` text,
	`at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `ai_runs_school_at` ON `ai_runs` (`school_id`,`at`);--> statement-breakpoint
CREATE TABLE `proposals` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`correlation_id` text NOT NULL,
	`source` text NOT NULL,
	`source_id` text NOT NULL,
	`intent` text NOT NULL,
	`payload` text NOT NULL,
	`ambiguities` text NOT NULL,
	`state` text NOT NULL,
	`requested_by` text NOT NULL,
	`decided_by` text,
	`workflow_id` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `proposals_school_state` ON `proposals` (`school_id`,`state`);