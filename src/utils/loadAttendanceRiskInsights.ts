import { supabase } from '@/integrations/supabase/client';
import { fetchUnifiedStudentSnapshot } from '@/utils/attendanceStatsHelper';
import {
  computeAttendanceRiskInsights,
  DEFAULT_LOOKBACK_WORKING_DAYS,
  listRecentWorkingDays,
  toDateKey,
  type AttendanceRiskInsights,
  type RiskAttendanceMark,
  type RiskStudent,
} from '@/utils/attendanceRiskInsights';

function studentKey(row: {
  employee_id?: string | null;
  student_id?: string | null;
  user_id?: string | null;
  id?: string | null;
}): string {
  return String(row.employee_id || row.student_id || row.user_id || row.id || '').trim();
}

function classLabel(student: { class?: string; section?: string; category?: string }): string {
  if (student.class && student.section) return `${student.class}-${student.section}`;
  return student.category || student.class || 'Unassigned';
}

export async function loadAttendanceRiskInsights(
  lookbackWorkingDays = DEFAULT_LOOKBACK_WORKING_DAYS,
): Promise<AttendanceRiskInsights> {
  const workingDays = listRecentWorkingDays(lookbackWorkingDays);
  const snapshot = await fetchUnifiedStudentSnapshot();
  const roster = (snapshot.roster || snapshot.students || []).filter((student) => student.role !== 'teacher');

  const students: RiskStudent[] = [];
  const aliasToCanonical = new Map<string, string>();

  for (const student of roster) {
    const canonical = studentKey(student);
    if (!canonical) continue;
    students.push({
      id: canonical,
      name: student.name || 'Student',
      classLabel: classLabel(student),
    });
    for (const alias of [student.employee_id, student.user_id, student.id, student.admission_number]) {
      if (alias) aliasToCanonical.set(String(alias).trim().toLowerCase(), canonical);
    }
  }

  if (workingDays.length === 0 || students.length === 0) {
    return computeAttendanceRiskInsights({ students, marks: [], workingDays });
  }

  const start = `${workingDays[0]}T00:00:00`;
  const { data, error } = await supabase
    .from('attendance_records')
    .select('user_id, student_id, status, timestamp')
    .in('status', ['present', 'late', 'absent', 'unauthorized'])
    .gte('timestamp', start)
    .order('timestamp', { ascending: true })
    .limit(10000);

  if (error) throw error;

  const marks: RiskAttendanceMark[] = [];
  for (const row of data || []) {
    const rawKey = String(row.student_id || row.user_id || '').trim();
    if (!rawKey) continue;
    const canonical = aliasToCanonical.get(rawKey.toLowerCase()) || rawKey;
    const date = toDateKey(new Date(row.timestamp));
    const statusRaw = String(row.status || '').toLowerCase();
    const status = statusRaw.includes('late')
      ? 'late'
      : statusRaw.includes('absent')
        ? 'absent'
        : 'present';
    marks.push({ studentId: canonical, date, status });
  }

  return computeAttendanceRiskInsights({ students, marks, workingDays });
}
