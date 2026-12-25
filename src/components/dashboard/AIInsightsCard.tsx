import React, { useCallback, useEffect, useState } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { AlertTriangle, Clock3, RefreshCw, UserX } from 'lucide-react';
import { loadAttendanceRiskInsights } from '@/utils/loadAttendanceRiskInsights';
import {
  CBSE_ATTENDANCE_THRESHOLD,
  type AttendanceRiskInsights,
} from '@/utils/attendanceRiskInsights';

interface AIInsightsCardProps {
  userId?: string;
}

const PREVIEW_LIMIT = 5;

const AIInsightsCard: React.FC<AIInsightsCardProps> = () => {
  const [insights, setInsights] = useState<AttendanceRiskInsights | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const next = await loadAttendanceRiskInsights();
      setInsights(next);
    } catch {
      setError('Attendance records could not be loaded for risk checks.');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const consecutive = insights?.consecutiveAbsences ?? [];
  const below = insights?.belowThreshold ?? [];
  const late = insights?.chronicLate ?? [];
  const totalFlags = consecutive.length + below.length + late.length;

  return (
    <Card className="border border-border/80 shadow-xs">
      <CardHeader className="p-4 pb-3">
        <div className="flex items-start justify-between gap-3">
          <div>
            <CardTitle className="text-sm sm:text-base font-bold text-foreground">
              Attendance risk
            </CardTitle>
            <CardDescription className="text-xs mt-1">
              Local checks from school attendance records
              {insights ? ` · last ${insights.lookbackWorkingDays} working days` : ''}
            </CardDescription>
          </div>
          <div className="flex items-center gap-2">
            <Badge variant="outline" className="text-[10px] font-semibold">
              {totalFlags} flagged
            </Badge>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => void refresh()}
              className="h-8 w-8 p-0"
              aria-label="Refresh attendance risk"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isLoading ? 'animate-spin' : ''}`} />
            </Button>
          </div>
        </div>
      </CardHeader>
      <CardContent className="p-4 pt-0 space-y-3">
        {isLoading && !insights ? (
          <>
            <Skeleton className="h-20 w-full rounded-xl" />
            <Skeleton className="h-20 w-full rounded-xl" />
          </>
        ) : error ? (
          <p className="text-xs text-muted-foreground py-4">{error}</p>
        ) : (
          <>
            <RiskSection
              icon={UserX}
              title="3+ consecutive absences"
              empty="No student is on a 3-day absence streak."
              tone="rose"
              count={consecutive.length}
              rows={consecutive.slice(0, PREVIEW_LIMIT).map((row) => ({
                key: row.studentId,
                primary: row.name,
                secondary: row.classLabel,
                metric: `${row.consecutiveAbsences} days`,
              }))}
            />
            <RiskSection
              icon={AlertTriangle}
              title={`Below ${CBSE_ATTENDANCE_THRESHOLD}% CBSE attendance`}
              empty="Every listed student is at or above the 75% CBSE line."
              tone="amber"
              count={below.length}
              rows={below.slice(0, PREVIEW_LIMIT).map((row) => ({
                key: row.studentId,
                primary: row.name,
                secondary: row.classLabel,
                metric: `${row.attendanceRate}%`,
              }))}
            />
            <RiskSection
              icon={Clock3}
              title="Chronic late arrivals"
              empty="No student has 3 or more late arrivals in this window."
              tone="orange"
              count={late.length}
              rows={late.slice(0, PREVIEW_LIMIT).map((row) => ({
                key: row.studentId,
                primary: row.name,
                secondary: row.classLabel,
                metric: `${row.lateCount} late`,
              }))}
            />
          </>
        )}
      </CardContent>
    </Card>
  );
};

function RiskSection({
  icon: Icon,
  title,
  empty,
  tone,
  count,
  rows,
}: {
  icon: React.ElementType;
  title: string;
  empty: string;
  tone: 'rose' | 'amber' | 'orange';
  count: number;
  rows: Array<{ key: string; primary: string; secondary: string; metric: string }>;
}) {
  const toneClass =
    tone === 'rose'
      ? 'bg-rose-500/10 text-rose-700 dark:text-rose-300'
      : tone === 'amber'
        ? 'bg-amber-500/10 text-amber-700 dark:text-amber-300'
        : 'bg-orange-500/10 text-orange-700 dark:text-orange-300';

  return (
    <div className="rounded-xl border border-border/70 bg-muted/20 p-3">
      <div className="flex items-center justify-between gap-2 mb-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className={`inline-flex h-7 w-7 items-center justify-center rounded-lg ${toneClass}`}>
            <Icon className="h-3.5 w-3.5" />
          </span>
          <p className="text-xs font-semibold text-foreground truncate">{title}</p>
        </div>
        <span className="text-xs font-bold tabular-nums text-foreground">{count}</span>
      </div>
      {rows.length === 0 ? (
        <p className="text-[11px] text-muted-foreground leading-relaxed">{empty}</p>
      ) : (
        <ul className="space-y-1.5">
          {rows.map((row) => (
            <li key={row.key} className="flex items-center justify-between gap-3 text-xs">
              <div className="min-w-0">
                <p className="font-medium text-foreground truncate">{row.primary}</p>
                <p className="text-[11px] text-muted-foreground truncate">{row.secondary}</p>
              </div>
              <span className="shrink-0 font-semibold tabular-nums text-foreground">{row.metric}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export default AIInsightsCard;
