import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeAttendanceRiskInsights,
  listRecentWorkingDays,
  type RiskAttendanceMark,
  type RiskStudent,
} from './attendanceRiskInsights.ts';

const students: RiskStudent[] = [
  { id: 's1', name: 'Asha', classLabel: '8-A' },
  { id: 's2', name: 'Rohan', classLabel: '8-A' },
  { id: 's3', name: 'Meera', classLabel: '9-B' },
];

const workingDays = [
  '2026-12-01',
  '2026-12-02',
  '2026-12-03',
  '2026-12-04',
  '2026-12-07',
  '2026-12-08',
  '2026-12-09',
  '2026-12-10',
];

describe('computeAttendanceRiskInsights', () => {
  it('flags students with 3 or more consecutive absences', () => {
    const marks: RiskAttendanceMark[] = [
      { studentId: 's1', date: '2026-12-01', status: 'present' },
      { studentId: 's1', date: '2026-12-02', status: 'present' },
      { studentId: 's1', date: '2026-12-03', status: 'present' },
      { studentId: 's1', date: '2026-12-04', status: 'present' },
      { studentId: 's1', date: '2026-12-07', status: 'present' },
      { studentId: 's2', date: '2026-12-01', status: 'present' },
      { studentId: 's2', date: '2026-12-02', status: 'present' },
      { studentId: 's2', date: '2026-12-03', status: 'present' },
      { studentId: 's2', date: '2026-12-04', status: 'present' },
      { studentId: 's2', date: '2026-12-07', status: 'present' },
      { studentId: 's2', date: '2026-12-08', status: 'late' },
    ];

    const result = computeAttendanceRiskInsights({ students, marks, workingDays });
    const asha = result.consecutiveAbsences.find((row) => row.studentId === 's1');
    const rohan = result.consecutiveAbsences.find((row) => row.studentId === 's2');
    const meera = result.consecutiveAbsences.find((row) => row.studentId === 's3');

    assert.equal(asha?.consecutiveAbsences, 3);
    assert.equal(rohan, undefined);
    assert.equal(meera?.consecutiveAbsences, 8);
  });

  it('flags students below the 75% CBSE attendance threshold', () => {
    const marks: RiskAttendanceMark[] = workingDays.flatMap((date, index) => {
      const rows: RiskAttendanceMark[] = [];
      if (index < 7) rows.push({ studentId: 's1', date, status: 'present' });
      if (index < 5) rows.push({ studentId: 's2', date, status: index === 4 ? 'late' : 'present' });
      return rows;
    });

    const result = computeAttendanceRiskInsights({ students, marks, workingDays });
    assert.equal(result.belowThreshold.some((row) => row.studentId === 's1'), false);
    const rohan = result.belowThreshold.find((row) => row.studentId === 's2');
    assert.ok(rohan);
    assert.equal(rohan?.attendanceRate, 62.5);
    assert.equal(result.belowThreshold.some((row) => row.studentId === 's3'), true);
  });

  it('flags chronic late arrivals from tracked late status', () => {
    const marks: RiskAttendanceMark[] = [
      { studentId: 's1', date: '2026-12-01', status: 'late' },
      { studentId: 's1', date: '2026-12-02', status: 'late' },
      { studentId: 's1', date: '2026-12-03', status: 'late' },
      { studentId: 's1', date: '2026-12-04', status: 'present' },
      { studentId: 's2', date: '2026-12-01', status: 'late' },
      { studentId: 's2', date: '2026-12-02', status: 'present' },
    ];

    const result = computeAttendanceRiskInsights({ students, marks, workingDays });
    assert.equal(result.chronicLate.some((row) => row.studentId === 's1'), true);
    assert.equal(result.chronicLate.find((row) => row.studentId === 's1')?.lateCount, 3);
    assert.equal(result.chronicLate.some((row) => row.studentId === 's2'), false);
  });

  it('treats a later present mark as overriding an earlier late mark on the same day', () => {
    const marks: RiskAttendanceMark[] = [
      { studentId: 's1', date: '2026-12-01', status: 'late' },
      { studentId: 's1', date: '2026-12-01', status: 'present' },
    ];
    const result = computeAttendanceRiskInsights({
      students: [students[0]],
      marks,
      workingDays: ['2026-12-01'],
    });
    assert.equal(result.chronicLate.length, 0);
  });
});

describe('listRecentWorkingDays', () => {
  it('skips Sundays and the second Saturday', () => {
    const days = listRecentWorkingDays(6, new Date('2026-12-14T16:00:00'), { includeToday: true });
    assert.equal(days.includes('2026-12-13'), false);
    assert.equal(days.includes('2026-12-12'), false);
    assert.equal(days.at(-1), '2026-12-14');
  });
});
