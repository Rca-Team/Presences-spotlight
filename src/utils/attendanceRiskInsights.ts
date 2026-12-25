import { isWorkingDayForSchool } from './workingDays.ts';

export const CBSE_ATTENDANCE_THRESHOLD = 75;
export const CONSECUTIVE_ABSENCE_THRESHOLD = 3;
export const CHRONIC_LATE_THRESHOLD = 3;
export const DEFAULT_LOOKBACK_WORKING_DAYS = 20;

export type AttendanceMarkStatus = 'present' | 'late' | 'absent';

export interface RiskStudent {
  id: string;
  name: string;
  classLabel: string;
}

export interface RiskAttendanceMark {
  studentId: string;
  date: string;
  status: AttendanceMarkStatus;
}

export interface ConsecutiveAbsenceRisk {
  studentId: string;
  name: string;
  classLabel: string;
  consecutiveAbsences: number;
  lastAbsentDate: string;
}

export interface ThresholdRisk {
  studentId: string;
  name: string;
  classLabel: string;
  attendanceRate: number;
  presentDays: number;
  lateDays: number;
  workingDays: number;
}

export interface ChronicLateRisk {
  studentId: string;
  name: string;
  classLabel: string;
  lateCount: number;
  attendedDays: number;
}

export interface AttendanceRiskInsights {
  lookbackWorkingDays: number;
  consecutiveAbsences: ConsecutiveAbsenceRisk[];
  belowThreshold: ThresholdRisk[];
  chronicLate: ChronicLateRisk[];
}

export function toDateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function listRecentWorkingDays(
  count: number,
  now: Date = new Date(),
  options?: { includeToday?: boolean },
): string[] {
  const includeToday = options?.includeToday ?? now.getHours() >= 15;
  const days: string[] = [];
  const cursor = new Date(now);
  cursor.setHours(12, 0, 0, 0);

  if (!includeToday) {
    cursor.setDate(cursor.getDate() - 1);
  }

  while (days.length < count) {
    if (isWorkingDayForSchool(cursor)) {
      days.push(toDateKey(cursor));
    }
    cursor.setDate(cursor.getDate() - 1);
    if (days.length === 0 && cursor.getFullYear() < now.getFullYear() - 1) break;
  }

  return days.reverse();
}

function indexMarks(marks: RiskAttendanceMark[]): Map<string, Map<string, AttendanceMarkStatus>> {
  const byStudent = new Map<string, Map<string, AttendanceMarkStatus>>();
  for (const mark of marks) {
    if (!mark.studentId || !mark.date) continue;
    let days = byStudent.get(mark.studentId);
    if (!days) {
      days = new Map();
      byStudent.set(mark.studentId, days);
    }
    const previous = days.get(mark.date);
    if (previous === 'present') continue;
    if (previous === 'late' && mark.status === 'absent') continue;
    days.set(mark.date, mark.status);
  }
  return byStudent;
}

function statusOnDay(
  days: Map<string, AttendanceMarkStatus> | undefined,
  date: string,
): AttendanceMarkStatus {
  return days?.get(date) ?? 'absent';
}

export function computeAttendanceRiskInsights(input: {
  students: RiskStudent[];
  marks: RiskAttendanceMark[];
  workingDays: string[];
}): AttendanceRiskInsights {
  const workingDays = input.workingDays.filter(Boolean);
  const marksByStudent = indexMarks(input.marks);
  const consecutiveAbsences: ConsecutiveAbsenceRisk[] = [];
  const belowThreshold: ThresholdRisk[] = [];
  const chronicLate: ChronicLateRisk[] = [];

  for (const student of input.students) {
    const days = marksByStudent.get(student.id);
    let streak = 0;
    let lastAbsentDate = '';

    for (let i = workingDays.length - 1; i >= 0; i--) {
      const date = workingDays[i];
      if (statusOnDay(days, date) === 'absent') {
        streak += 1;
        if (!lastAbsentDate) lastAbsentDate = date;
      } else {
        break;
      }
    }

    if (streak >= CONSECUTIVE_ABSENCE_THRESHOLD) {
      consecutiveAbsences.push({
        studentId: student.id,
        name: student.name,
        classLabel: student.classLabel,
        consecutiveAbsences: streak,
        lastAbsentDate,
      });
    }

    let presentDays = 0;
    let lateDays = 0;
    for (const date of workingDays) {
      const status = statusOnDay(days, date);
      if (status === 'present') presentDays += 1;
      else if (status === 'late') lateDays += 1;
    }

    const workingDayCount = workingDays.length;
    const attended = presentDays + lateDays;
    const attendanceRate = workingDayCount > 0 ? Math.round((attended / workingDayCount) * 1000) / 10 : 0;

    if (workingDayCount >= 4 && attendanceRate < CBSE_ATTENDANCE_THRESHOLD) {
      belowThreshold.push({
        studentId: student.id,
        name: student.name,
        classLabel: student.classLabel,
        attendanceRate,
        presentDays,
        lateDays,
        workingDays: workingDayCount,
      });
    }

    if (lateDays >= CHRONIC_LATE_THRESHOLD) {
      chronicLate.push({
        studentId: student.id,
        name: student.name,
        classLabel: student.classLabel,
        lateCount: lateDays,
        attendedDays: attended,
      });
    }
  }

  consecutiveAbsences.sort((a, b) => b.consecutiveAbsences - a.consecutiveAbsences || a.name.localeCompare(b.name));
  belowThreshold.sort((a, b) => a.attendanceRate - b.attendanceRate || a.name.localeCompare(b.name));
  chronicLate.sort((a, b) => b.lateCount - a.lateCount || a.name.localeCompare(b.name));

  return {
    lookbackWorkingDays: workingDays.length,
    consecutiveAbsences,
    belowThreshold,
    chronicLate,
  };
}
