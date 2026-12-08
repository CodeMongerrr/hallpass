// Owner: Backend. Teacher tracker: campus map, timetable, check-ins, cover.
// Where a teacher is = latest fresh check-in, else the timetable slot for "now".
// Live GPS is opt-in, duty hours only, and stored as a room match, not raw coordinates.
import { sqliteTable, text, integer, real, uniqueIndex, index } from "drizzle-orm/sqlite-core";

export const buildings = sqliteTable("buildings", {
  id: text("id").primaryKey(), schoolId: text("school_id").notNull(), name: text("name").notNull(),
  lat: real("lat"), lng: real("lng"), // optional: campus pin for multi-building schools
});

export const rooms = sqliteTable("rooms", {
  id: text("id").primaryKey(), schoolId: text("school_id").notNull(), buildingId: text("building_id").notNull(),
  name: text("name").notNull(), // "Lab 2", "Staff room"
  floor: integer("floor").notNull().default(0),
  // Floor-plan rectangle in map units (0..1000) for the SVG campus map.
  x: integer("x").notNull(), y: integer("y").notNull(), w: integer("w").notNull(), h: integer("h").notNull(),
  kind: text("kind", { enum: ["classroom", "lab", "staff", "office", "hall", "ground", "other"] }).notNull().default("classroom"),
}, (t) => [uniqueIndex("rooms_school_name").on(t.schoolId, t.name)]);

export const timetableSlots = sqliteTable("timetable_slots", {
  id: text("id").primaryKey(), schoolId: text("school_id").notNull(),
  teacherId: text("teacher_id").notNull(), classId: text("class_id"), roomId: text("room_id").notNull(),
  subject: text("subject"),
  weekday: integer("weekday").notNull(), // 1 = Monday
  start: text("start").notNull(), end: text("end").notNull(), // "09:40", school timezone
}, (t) => [index("tt_teacher_day").on(t.teacherId, t.weekday)]);

export const teacherCheckins = sqliteTable("teacher_checkins", {
  id: text("id").primaryKey(), schoolId: text("school_id").notNull(), teacherId: text("teacher_id").notNull(),
  roomId: text("room_id"), status: text("status", { enum: ["in_room", "free", "on_duty", "off_campus", "on_leave"] }).notNull(),
  source: text("source", { enum: ["telegram_text", "telegram_location", "web", "timetable", "admin"] }).notNull(),
  at: integer("at", { mode: "timestamp_ms" }).notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(), // stale check-ins fall back to timetable
}, (t) => [index("checkin_teacher_at").on(t.teacherId, t.at)]);

// A lesson moved to another room for one date. The timetable slot keeps its usual room; this row overrides it that day.
export const roomChanges = sqliteTable("room_changes", {
  id: text("id").primaryKey(), schoolId: text("school_id").notNull(),
  slotId: text("slot_id").notNull(), date: text("date").notNull(), roomId: text("room_id").notNull(),
  createdBy: text("created_by").notNull(), createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
}, (t) => [uniqueIndex("room_change_slot_date").on(t.slotId, t.date)]);

export const coverRequests = sqliteTable("cover_requests", {
  id: text("id").primaryKey(), schoolId: text("school_id").notNull(),
  absentTeacherId: text("absent_teacher_id").notNull(), slotId: text("slot_id").notNull(), date: text("date").notNull(),
  coverTeacherId: text("cover_teacher_id"),
  state: text("state", { enum: ["open", "proposed", "assigned", "declined", "cancelled"] }).notNull().default("open"),
  acceptedAt: integer("accepted_at", { mode: "timestamp_ms" }), // the covering teacher said yes; null while waiting
}, (t) => [uniqueIndex("cover_slot_date").on(t.slotId, t.date)]);
