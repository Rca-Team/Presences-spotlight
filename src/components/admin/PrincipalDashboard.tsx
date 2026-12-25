import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Avatar, AvatarImage, AvatarFallback } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { ProgressRing } from '@/components/ui/progress-ring';
import { ScrollArea } from '@/components/ui/scroll-area';
import { 
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter
} from '@/components/ui/dialog';
import { 
  Users, Clock, TrendingUp, CheckCircle2, UserX, RefreshCw,
  Search, FolderKanban, CalendarDays,
  QrCode, Bell, BarChart3,
  ArrowRight, ChevronRight, Mail,
  Building2, Eye, ShieldCheck, Sparkles, Send, ScanFace
} from 'lucide-react';
import { Link } from 'react-router-dom';
import { supabase } from '@/integrations/supabase/client';
import { useToast } from '@/hooks/use-toast';
import { format, eachDayOfInterval, subDays } from 'date-fns';
import { useRealtimeAttendance } from '@/hooks/useRealtimeAttendance';
import { useIsMobile } from '@/hooks/use-mobile';
import { cn } from '@/lib/utils';
import {
  fetchUnifiedStudentSnapshot,
  getCachedUnifiedStudentSnapshot,
  type UnifiedStudentSnapshot,
} from '@/utils/attendanceStatsHelper';
import { filterWorkingDaysForSchool } from '@/utils/workingDays';
import { 
  SCHOOL_NAME, 
  CLASSES,
  parseCategory,
  getCategoryLabel
} from '@/constants/schoolConfig';
import { normalizeCategory } from '@/utils/teacherAccess';
import {
  resolveStudentAdmissionId,
  resolveStudentClass,
  registerStudentIdentity,
} from '@/utils/studentIdentityResolver';
import { getCutoffTime, updateCutoffTime } from '@/services/attendance/AttendanceSettingsService';
import AIInsightsCard from '@/components/dashboard/AIInsightsCard';

const formatClassBadge = (rawCategory?: string | null): string | null => {
  if (!rawCategory || rawCategory === '?' || rawCategory === '—' || rawCategory === 'unknown') return null;
  const trimmed = rawCategory.trim();
  if (trimmed.toLowerCase() === 'teacher') return 'Teacher';
  if (trimmed.toLowerCase() === 'staff') return 'Staff';

  const normalized = normalizeCategory(trimmed);
  if (normalized) return `Class ${normalized}`;

  if (/^class\s+/i.test(trimmed)) {
    return trimmed;
  }
  return `Class ${trimmed}`;
};

interface StudentRecord {
  name: string;
  employee_id: string;
  category: string;
  image_url: string;
  status: 'present' | 'late' | 'absent';
  time?: string;
  user_id?: string;
}

interface LiveEntry {
  id: string;
  name: string;
  studentId?: string;
  category: string;
  status: string;
  time: string;
  imageUrl: string;
}

interface ClassBreakdownItem {
  key: string;
  label: string;
  total: number;
  present: number;
  late: number;
  absent: number;
  rate: number;
}

type StatusFilter = 'all' | 'present' | 'late' | 'absent';

interface PrincipalDashboardProps {
  onNavigateTab?: (tab: string) => void;
}

interface WeeklyTrendItem {
  date: string;
  day: string;
  fullDate: string;
  count: number;
}

const DASHBOARD_META_KEY = 'presences_overview_meta_v1';

let cachedWeeklyTrend: { data: WeeklyTrendItem[]; expiresAt: number } | null = null;
let cachedGatePassStats: { data: { totalToday: number; active: number; pending: number }; expiresAt: number } | null = null;
let cachedCutoffTime: string = '08:00';

try {
  if (typeof window !== 'undefined') {
    const raw = sessionStorage.getItem(DASHBOARD_META_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed.weeklyTrend && Array.isArray(parsed.weeklyTrend) && parsed.weeklyTrend.length > 0) {
        cachedWeeklyTrend = { data: parsed.weeklyTrend, expiresAt: Date.now() + 180_000 };
      }
      if (parsed.gatePassStats) {
        cachedGatePassStats = { data: parsed.gatePassStats, expiresAt: Date.now() + 180_000 };
      }
      if (parsed.cutoffTime) {
        cachedCutoffTime = parsed.cutoffTime;
      }
    }
  }
} catch {
  // Ignore storage read failures
}

function saveDashboardMeta(meta: {
  weeklyTrend?: WeeklyTrendItem[];
  gatePassStats?: { totalToday: number; active: number; pending: number };
  cutoffTime?: string;
}) {
  try {
    if (typeof window !== 'undefined') {
      const existingRaw = sessionStorage.getItem(DASHBOARD_META_KEY);
      const existing = existingRaw ? JSON.parse(existingRaw) : {};
      const updated = {
        ...existing,
        ...meta,
        savedAt: Date.now(),
      };
      sessionStorage.setItem(DASHBOARD_META_KEY, JSON.stringify(updated));
    }
  } catch {
    // Ignore storage write failures
  }
}

/**
 * Ultra-fast native SVG/CSS bar chart. Replaces the heavy 374 kB recharts dependency
 * to allow the Overview tab to render immediately (0ms) with zero chunk download lag.
 */
const InteractiveTrendChart: React.FC<{ data: WeeklyTrendItem[]; isMobile: boolean }> = ({ data, isMobile }) => {
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const maxCount = useMemo(() => Math.max(...data.map(d => d.count), 10), [data]);
  const yTicks = useMemo(() => {
    const step = Math.ceil(maxCount / 4) || 5;
    return [0, step, step * 2, step * 3, step * 4];
  }, [maxCount]);
  const todayStr = useMemo(() => format(new Date(), 'yyyy-MM-dd'), []);

  if (!data || data.length === 0) {
    return (
      <div className="h-44 sm:h-48 flex items-center justify-center text-xs text-muted-foreground">
        Loading attendance trend...
      </div>
    );
  }

  const topTick = yTicks[4] || maxCount || 10;

  return (
    <div className="relative h-44 sm:h-48 w-full select-none pt-4 pb-1">
      {/* Background horizontal dashed grid lines */}
      <div className="absolute inset-x-8 top-4 bottom-8 flex flex-col justify-between pointer-events-none">
        {yTicks.slice().reverse().map((tick, i) => (
          <div key={i} className="flex items-center w-full">
            <span className="text-[10px] text-muted-foreground w-6 text-right pr-2 font-mono tabular-nums">
              {tick}
            </span>
            <div className="flex-1 border-b border-border/40 border-dashed" />
          </div>
        ))}
      </div>

      {/* Bars container */}
      <div className="relative h-full pl-8 pr-2 pb-6 flex items-end justify-around gap-2 sm:gap-4">
        {data.map((item, index) => {
          const isToday = item.date === todayStr;
          const isHovered = hoveredIndex === index;
          const heightPercent = topTick > 0 ? Math.max(8, Math.min(100, Math.round((item.count / topTick) * 100))) : 8;

          return (
            <div
              key={item.date}
              className="relative flex-1 flex flex-col items-center justify-end h-full group cursor-pointer max-w-[56px]"
              onMouseEnter={() => setHoveredIndex(index)}
              onMouseLeave={() => setHoveredIndex(null)}
              onClick={() => setHoveredIndex(hoveredIndex === index ? null : index)}
            >
              {/* Tooltip on hover */}
              {isHovered && (
                <div className="absolute -top-12 z-20 px-2.5 py-1.5 rounded-xl bg-popover text-popover-foreground text-[11px] font-semibold shadow-lg border border-border pointer-events-none whitespace-nowrap animate-in fade-in-50 zoom-in-95">
                  <span className="font-bold">{item.fullDate}</span>: <span className="font-mono text-primary font-black">{item.count}</span> present
                </div>
              )}

              {/* Bar count pill above bar */}
              <span className={cn(
                "text-[10px] font-mono font-bold mb-1 transition-opacity",
                isToday ? "text-primary opacity-100" : isHovered ? "text-foreground opacity-100" : "text-muted-foreground opacity-0 sm:opacity-75"
              )}>
                {item.count}
              </span>

              {/* The bar element */}
              <div className="w-full flex justify-center items-end h-[calc(100%-28px)]">
                <div
                  className={cn(
                    "w-full rounded-t-lg transition-all duration-300 relative",
                    isToday
                      ? "bg-primary shadow-sm shadow-primary/25"
                      : isHovered
                        ? "bg-primary/85"
                        : "bg-primary/55 group-hover:bg-primary/75"
                  )}
                  style={{ height: `${heightPercent}%`, minHeight: '8px' }}
                >
                  {isToday && (
                    <span className="absolute -top-1.5 left-1/2 -translate-x-1/2 w-2 h-2 rounded-full bg-primary ring-2 ring-background" />
                  )}
                </div>
              </div>

              {/* Day label */}
              <div className="mt-2 text-center">
                <span className={cn(
                  "text-[10px] sm:text-[11px] font-bold block transition-colors",
                  isToday ? "text-primary font-black" : isHovered ? "text-foreground" : "text-muted-foreground"
                )}>
                  {item.day}
                </span>
                {isToday && (
                  <span className="text-[8px] font-black uppercase text-primary tracking-tighter block -mt-0.5">
                    Today
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};

function deriveDashboardStateFromSnapshot(unified: UnifiedStudentSnapshot | null) {
  if (!unified) return null;
  const rawRoster = Array.isArray(unified.roster)
    ? unified.roster
    : Array.isArray((unified as any).students)
      ? (unified as any).students
      : [];
  if (rawRoster.length === 0) return null;

  let teacherTotal = 0;
  let teacherPresent = 0;

  const studentList: StudentRecord[] = rawRoster.map((u) => {
    const key = u.employee_id || u.name || u.id;
    const snap =
      unified.statusesByEmployeeId[key] ||
      (u.user_id ? unified.statusesByEmployeeId[u.user_id] : undefined) ||
      unified.statusesByEmployeeId[u.id];

    const status: 'present' | 'late' | 'absent' = snap?.status || 'absent';
    let time: string | undefined;
    if (snap?.time) {
      try {
        time = format(new Date(snap.time), 'hh:mm a');
      } catch {
        time = undefined;
      }
    }

    const isTeacher = u.category === 'Teacher' || u.role === 'teacher';
    if (isTeacher) {
      teacherTotal++;
      if (status === 'present' || status === 'late') teacherPresent++;
    }

    return {
      name: u.name,
      employee_id: u.employee_id,
      category: u.category || '6-A',
      image_url: u.image_url || '',
      status,
      time,
      user_id: u.user_id || undefined,
    };
  });

  studentList.sort((a, b) => {
    const order = { present: 0, late: 1, absent: 2 };
    if (order[a.status] !== order[b.status]) {
      return order[a.status] - order[b.status];
    }
    return a.name.localeCompare(b.name);
  });

  const classMap: Record<string, { total: number; present: number; late: number; absent: number }> = {};
  CLASSES.forEach((cls) => {
    classMap[`Class ${cls}`] = { total: 0, present: 0, late: 0, absent: 0 };
  });
  classMap['Teachers'] = { total: 0, present: 0, late: 0, absent: 0 };

  studentList.forEach((s) => {
    let targetGroup = 'Class 6';
    if (s.category === 'Teacher') {
      targetGroup = 'Teachers';
    } else {
      const parsed = parseCategory(s.category);
      if (parsed && classMap[`Class ${parsed.class}`]) {
        targetGroup = `Class ${parsed.class}`;
      }
    }

    if (!classMap[targetGroup]) {
      classMap[targetGroup] = { total: 0, present: 0, late: 0, absent: 0 };
    }

    classMap[targetGroup].total++;
    if (s.status === 'present') classMap[targetGroup].present++;
    else if (s.status === 'late') classMap[targetGroup].late++;
    else classMap[targetGroup].absent++;
  });

  const breakdownList: ClassBreakdownItem[] = Object.entries(classMap).map(([label, counts]) => {
    const attended = counts.present + counts.late;
    const rate = counts.total > 0 ? Math.round((attended / counts.total) * 100) : 0;
    return {
      key: label,
      label,
      total: counts.total,
      present: counts.present,
      late: counts.late,
      absent: counts.absent,
      rate,
    };
  });

  const entries: LiveEntry[] = (unified.recentCheckIns || []).map((c) => {
    let formattedTime = '';
    try {
      formattedTime = format(new Date(c.timestamp), 'hh:mm a');
    } catch {
      formattedTime = '';
    }
    return {
      id: c.id,
      name: c.name,
      studentId: c.studentId,
      category: c.category && c.category !== '—' && c.category !== '?' ? c.category : '',
      status: c.status,
      time: formattedTime,
      imageUrl: c.imageUrl || '',
    };
  });

  return {
    studentList,
    breakdownList,
    entries,
    overallStats: {
      totalRegistered: unified.totalRegistered,
      presentToday: unified.presentToday,
      lateToday: unified.lateToday,
      absentToday: unified.absentToday,
      attendanceRate: unified.attendanceRate,
      teacherTotal,
      teacherPresent,
    },
  };
}

const PrincipalDashboard: React.FC<PrincipalDashboardProps> = ({ onNavigateTab }) => {
  const { toast } = useToast();
  const isMobile = useIsMobile();

  // Instant 0ms hydration from cached unified snapshot so Dashboard opens with zero skeleton flash
  const initialDerived = useMemo(() => deriveDashboardStateFromSnapshot(getCachedUnifiedStudentSnapshot()), []);
  const [isLoading, setIsLoading] = useState<boolean>(!initialDerived);
  const [allStudents, setAllStudents] = useState<StudentRecord[]>(initialDerived?.studentList || []);
  const [liveEntries, setLiveEntries] = useState<LiveEntry[]>(initialDerived?.entries || []);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [selectedStudentForDetail, setSelectedStudentForDetail] = useState<StudentRecord | null>(null);

  const [overallStats, setOverallStats] = useState(
    initialDerived?.overallStats || {
      totalRegistered: 0,
      presentToday: 0,
      lateToday: 0,
      absentToday: 0,
      attendanceRate: 0,
      teacherTotal: 0,
      teacherPresent: 0,
    }
  );

  const [weeklyTrend, setWeeklyTrend] = useState<{ date: string; day: string; fullDate: string; count: number }[]>(
    cachedWeeklyTrend?.data || []
  );
  const [classBreakdowns, setClassBreakdowns] = useState<ClassBreakdownItem[]>(initialDerived?.breakdownList || []);
  const [gatePassStats, setGatePassStats] = useState(
    cachedGatePassStats?.data || { totalToday: 0, active: 0, pending: 0 }
  );
  const [lastRefreshed, setLastRefreshed] = useState(new Date());
  const [cutoffTime, setCutoffTime] = useState<string>(cachedCutoffTime || '08:00');
  const [isCutoffModalOpen, setIsCutoffModalOpen] = useState(false);
  const [customCutoffInput, setCustomCutoffInput] = useState(cachedCutoffTime || '08:00');
  const [isUpdatingCutoff, setIsUpdatingCutoff] = useState(false);

  const format12Hour = (time24: string) => {
    if (!time24) return '8:00 AM';
    const [hStr, mStr] = time24.split(':');
    const h = parseInt(hStr, 10);
    const m = parseInt(mStr || '0', 10);
    if (isNaN(h)) return '8:00 AM';
    const period = h >= 12 ? 'PM' : 'AM';
    const hour12 = h % 12 === 0 ? 12 : h % 12;
    const minuteStr = m < 10 ? `0${m}` : `${m}`;
    return `${hour12}:${minuteStr} ${period}`;
  };

  useEffect(() => {
    let isMounted = true;
    getCutoffTime().then(time => {
      if (isMounted && time) {
        cachedCutoffTime = time;
        setCutoffTime(time);
        setCustomCutoffInput(time);
        saveDashboardMeta({ cutoffTime: time });
      }
    });

    const handleCutoffChange = (e: Event) => {
      const custom = e as CustomEvent<{ time?: string }>;
      if (custom.detail?.time) {
        cachedCutoffTime = custom.detail.time;
        setCutoffTime(custom.detail.time);
        setCustomCutoffInput(custom.detail.time);
        saveDashboardMeta({ cutoffTime: custom.detail.time });
      }
    };

    window.addEventListener('presence:cutoff-time-changed', handleCutoffChange);
    return () => {
      isMounted = false;
      window.removeEventListener('presence:cutoff-time-changed', handleCutoffChange);
    };
  }, []);

  const handleSetCutoff = async (newTime: string) => {
    try {
      setIsUpdatingCutoff(true);
      await updateCutoffTime(newTime);
      cachedCutoffTime = newTime;
      setCutoffTime(newTime);
      setCustomCutoffInput(newTime);
      saveDashboardMeta({ cutoffTime: newTime });
      toast({
        title: 'Cutoff Time Updated',
        description: `School attendance cutoff updated to ${format12Hour(newTime)}. All kiosks & dashboards synchronized.`,
      });
      setIsCutoffModalOpen(false);
    } catch (error) {
      console.error('Failed to update cutoff time:', error);
      toast({
        variant: 'destructive',
        title: 'Error',
        description: 'Could not update cutoff time. Please try again.',
      });
    } finally {
      setIsUpdatingCutoff(false);
    }
  };

  const handleNavigate = (tabId: string) => {
    if (onNavigateTab) {
      onNavigateTab(tabId);
    } else {
      const url = new URL(window.location.href);
      url.searchParams.set('tab', tabId);
      window.history.pushState({}, '', url.toString());
      window.dispatchEvent(new PopStateEvent('popstate'));
    }
  };

  const dashboardDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fetchAllDataRef = useRef<(silent?: boolean) => Promise<void>>(() => Promise.resolve());

  const debouncedRefresh = useCallback(() => {
    if (dashboardDebounceRef.current) {
      clearTimeout(dashboardDebounceRef.current);
    }
    dashboardDebounceRef.current = setTimeout(() => {
      fetchAllDataRef.current(true);
      dashboardDebounceRef.current = null;
    }, 2500);
  }, []);

  const { isConnected } = useRealtimeAttendance({
    showNotifications: true,
    useSessionEventsOnly: false,
    onNewAttendance: (record) => {
      const name = record.student_name || record.device_info?.metadata?.name || 'Student';
      const studentId = resolveStudentAdmissionId(record);
      const category = resolveStudentClass(record) || record.category || '';
      const imageUrl = record.device_info?.metadata?.firebase_image_url || record.image_url || '';
      if (studentId || category) {
        registerStudentIdentity({
          userId: record.user_id,
          name,
          studentId,
          classSection: category,
        });
      }
      setLiveEntries(prev => [{
        id: record.id,
        name,
        studentId: studentId || undefined,
        category: category && category !== '—' && category !== '?' ? category : '',
        status: record.status,
        time: format(new Date(record.timestamp), 'hh:mm a'),
        imageUrl,
      }, ...prev].slice(0, 30));
      debouncedRefresh();
    }
  });

  const fetchAllData = useCallback(async (silent = false) => {
    if (!silent && !getCachedUnifiedStudentSnapshot()) setIsLoading(true);
    try {
      // 1. Fetch unified roster & attendance snapshot (shared in-flight promise across Admin tabs)
      const unified = await fetchUnifiedStudentSnapshot();
      const derived = deriveDashboardStateFromSnapshot(unified);

      if (derived) {
        setAllStudents(derived.studentList);
        setClassBreakdowns(derived.breakdownList);
        setOverallStats(derived.overallStats);
        if (derived.entries.length > 0) {
          setLiveEntries(derived.entries);
        }
      }

      // 2. Gate Pass Stats (cached for 60s across tab switches)
      if (!cachedGatePassStats || cachedGatePassStats.expiresAt <= Date.now() || silent) {
        try {
          const { data: gateSetting } = await supabase
            .from('attendance_settings')
            .select('value')
            .eq('key', 'school_gate_passes')
            .maybeSingle();

          const storedPasses: any[] = Array.isArray(gateSetting?.value) ? gateSetting.value : [];
          const activeCount = storedPasses.filter(p => p.status === 'approved' || p.status === 'pending_teacher' || p.status === 'pending_principal').length;
          const pendingCount = storedPasses.filter(p => p.status === 'pending_teacher' || p.status === 'pending_principal').length;

          const nextGateStats = {
            totalToday: storedPasses.length,
            active: activeCount,
            pending: pendingCount,
          };
          cachedGatePassStats = { data: nextGateStats, expiresAt: Date.now() + 60_000 };
          setGatePassStats(nextGateStats);
          saveDashboardMeta({ gatePassStats: nextGateStats });
        } catch (err) {
          console.warn('Gate pass fetch error:', err);
        }
      }

      setLastRefreshed(new Date());
    } catch (err) {
      console.error('Dashboard fetch error:', err);
      if (!silent) toast({ title: 'Error', description: 'Failed to load school snapshot', variant: 'destructive' });
    } finally {
      setIsLoading(false);
    }
  }, [toast]);

  fetchAllDataRef.current = fetchAllData;

  const fetchWeeklyTrend = useCallback(async () => {
    if (cachedWeeklyTrend && cachedWeeklyTrend.expiresAt > Date.now()) {
      setWeeklyTrend(cachedWeeklyTrend.data);
      return;
    }
    try {
      const todayDate = new Date();
      const lookbackStart = subDays(todayDate, 14);
      const workingDays = filterWorkingDaysForSchool(
        eachDayOfInterval({ start: lookbackStart, end: todayDate })
      ).slice(-7);

      const startDateStr = format(workingDays[0] || todayDate, 'yyyy-MM-dd');
      const endDateStr = format(todayDate, 'yyyy-MM-dd');

      const [weekAttRes, weekGateRes] = await Promise.all([
        supabase
          .from('attendance_records')
          .select('id, user_id, student_id, student_name, status, timestamp, device_info')
          .in('status', ['present', 'late', 'unauthorized'])
          .gte('timestamp', `${startDateStr}T00:00:00`)
          .lte('timestamp', `${endDateStr}T23:59:59`)
          .limit(1500),
        supabase
          .from('gate_entries')
          .select('student_id, entry_time')
          .gte('entry_time', `${startDateStr}T00:00:00`)
          .lte('entry_time', `${endDateStr}T23:59:59`)
          .eq('is_recognized', true)
          .limit(1500),
      ]);

      const safeDateStr = (rawDate: any, fmt: string) => {
        try {
          if (!rawDate) return '';
          const d = new Date(rawDate);
          if (isNaN(d.getTime())) return '';
          return format(d, fmt);
        } catch {
          return '';
        }
      };

      const dailyPresent: Record<string, Set<string>> = {};
      (weekAttRes.data || []).forEach(r => {
        const d = safeDateStr(r.timestamp, 'yyyy-MM-dd');
        if (!d) return;
        const m = (r.device_info as any)?.metadata || {};
        const key = r.student_id || m.employee_id || r.user_id || m.name || r.student_name;
        if (key) {
          if (!dailyPresent[d]) dailyPresent[d] = new Set();
          dailyPresent[d].add(String(key));
        }
      });

      (weekGateRes.data || []).forEach(g => {
        if (!g.student_id) return;
        const d = safeDateStr(g.entry_time, 'yyyy-MM-dd');
        if (!d) return;
        if (!dailyPresent[d]) dailyPresent[d] = new Set();
        dailyPresent[d].add(String(g.student_id));
      });

      const trendData = workingDays.map(d => {
        const dateStr = format(d, 'yyyy-MM-dd');
        const count = dailyPresent[dateStr]?.size || 0;
        return {
          date: dateStr,
          day: format(d, 'EEE'),
          fullDate: format(d, 'EEE, d MMM'),
          count,
        };
      });

      cachedWeeklyTrend = { data: trendData, expiresAt: Date.now() + 180_000 };
      setWeeklyTrend(trendData);
      saveDashboardMeta({ weeklyTrend: trendData });
    } catch (err) {
      console.warn('Weekly trend fetch error:', err);
    }
  }, []);

  useEffect(() => {
    void fetchAllData();
    void fetchWeeklyTrend();
  }, [fetchAllData, fetchWeeklyTrend]);

  useEffect(() => {
    const channel = supabase
      .channel('principal-glimpse-dashboard')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'attendance_records' }, debouncedRefresh)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'gate_entries' }, debouncedRefresh)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'attendance_settings' }, debouncedRefresh)
      .subscribe();

    return () => {
      if (dashboardDebounceRef.current) {
        clearTimeout(dashboardDebounceRef.current);
        dashboardDebounceRef.current = null;
      }
      supabase.removeChannel(channel);
    };
  }, [debouncedRefresh]);

  const filteredStudents = useMemo(() => {
    let list = allStudents;
    if (statusFilter !== 'all') list = list.filter(s => s.status === statusFilter);
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      list = list.filter(s => 
        s.name.toLowerCase().includes(q) || 
        s.employee_id.toLowerCase().includes(q) ||
        s.category.toLowerCase().includes(q)
      );
    }
    return list;
  }, [allStudents, statusFilter, searchQuery]);

  const [studentDisplayLimit, setStudentDisplayLimit] = useState(30);

  useEffect(() => {
    setStudentDisplayLimit(30);
  }, [searchQuery, statusFilter]);

  const displayedStudents = useMemo(() => {
    return filteredStudents.slice(0, studentDisplayLimit);
  }, [filteredStudents, studentDisplayLimit]);

  // Current active period calculation
  const currentPeriodInfo = useMemo(() => {
    const now = new Date();
    const hours = now.getHours();
    const minutes = now.getMinutes();
    const totalMinutes = hours * 60 + minutes;

    if (totalMinutes < 480) return { label: 'Pre-Assembly (Opens 08:00 AM)', isSchoolHours: false, period: 0 };
    if (totalMinutes > 840) return { label: 'School Dispersed', isSchoolHours: false, period: 8 };

    const offset = totalMinutes - 480;
    const periodNumber = Math.min(8, Math.floor(offset / 45) + 1);
    return { label: `Period ${periodNumber} in Session`, isSchoolHours: true, period: periodNumber };
  }, []);

  if (isLoading) {
    return (
      <div className="space-y-4 animate-pulse p-2">
        <div className="h-16 rounded-2xl bg-muted/60" />
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          {[1, 2, 3, 4].map(i => <Skeleton key={i} className="h-28 rounded-2xl" />)}
        </div>
        <div className="h-44 rounded-2xl bg-muted/50" />
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <Skeleton className="h-64 rounded-2xl" />
          <Skeleton className="h-64 rounded-2xl" />
        </div>
      </div>
    );
  }

  const statusFilterOptions: { key: StatusFilter; label: string; count: number }[] = [
    { key: 'all', label: 'All Students & Staff', count: allStudents.length },
    { key: 'present', label: 'Present Today', count: overallStats.presentToday },
    { key: 'late', label: 'Late Arrivals', count: overallStats.lateToday },
    { key: 'absent', label: 'Absent Today', count: overallStats.absentToday },
  ];

  return (
    <div className="space-y-5 max-w-[1400px] mx-auto pb-12">
      
      {/* 1. Welcoming School Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-1 border-b border-border/40">
        <div>
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-xl bg-blue-600/10 text-blue-600 dark:text-blue-400 flex items-center justify-center font-bold">
              <Building2 className="w-4 h-4" />
            </div>
            <h2 className="text-lg sm:text-xl font-black tracking-tight text-foreground">
              PM Shri KV NFC Vigyan Vihar
            </h2>
            <Badge variant="outline" className="text-[10px] font-bold px-2 py-0.5 border-blue-500/30 text-blue-600 dark:text-blue-400 bg-blue-500/5">
              Delhi Region
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground mt-1">
            School Attendance Overview • {format(new Date(), 'EEEE, d MMMM yyyy')}
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <Button
            size="sm"
            variant="outline"
            onClick={() => setIsCutoffModalOpen(true)}
            className="h-8 px-2.5 rounded-full text-xs font-semibold bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/30 hover:bg-amber-500/20 gap-1.5 transition-all shadow-xs cursor-pointer"
            title="Click to adjust attendance cutoff time for whole school"
          >
            <Clock className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
            <span>Cutoff: {format12Hour(cutoffTime)}</span>
            <span className="text-[10px] px-1.5 py-0.2 rounded bg-amber-500/20 font-mono font-bold">Adjust</span>
          </Button>

          {isConnected ? (
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20">
              <span className="h-2 w-2 rounded-full bg-emerald-500 animate-pulse" />
              Camera & Gate Active
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-muted text-muted-foreground border border-border">
              Offline / Standby
            </span>
          )}
        </div>
      </div>

      {/* 2. Today's Attendance Overview Hero Banner */}
      <Card className="overflow-hidden border border-border/80 bg-gradient-to-br from-card via-card to-blue-500/[0.03] shadow-sm">
        <CardContent className="p-4 sm:p-6">
          <div className="flex flex-col lg:flex-row items-start lg:items-center justify-between gap-5">
            
            {/* Progress Turnout */}
            <div className="flex items-center gap-4 sm:gap-5">
              <ProgressRing
                value={overallStats.attendanceRate}
                size={isMobile ? 'md' : 'lg'}
                color={overallStats.attendanceRate >= 80 ? 'success' : overallStats.attendanceRate >= 60 ? 'warning' : 'destructive'}
                thickness={isMobile ? 6 : 8}
              />
              <div>
                <p className="text-xs font-bold text-muted-foreground uppercase tracking-wider">
                  Today's School Attendance
                </p>
                <div className="flex items-baseline gap-2 mt-0.5">
                  <span className="text-3xl sm:text-4xl font-black tabular-nums tracking-tight text-foreground font-mono">
                    {overallStats.attendanceRate}%
                  </span>
                  <span className="text-xs font-semibold text-emerald-600 dark:text-emerald-400">
                    Turnout
                  </span>
                </div>
                <p className="text-xs text-muted-foreground mt-1">
                  <strong className="text-foreground">{overallStats.presentToday + overallStats.lateToday}</strong> present out of <strong className="text-foreground">{overallStats.totalRegistered}</strong> enrolled students & teachers.
                </p>
              </div>
            </div>

            {/* Quick Human Action Buttons */}
            <div className="w-full lg:w-auto flex flex-wrap items-center gap-2 pt-2 lg:pt-0 border-t lg:border-t-0 border-border/60">
              <Button 
                size="sm" 
                variant="outline" 
                onClick={() => setIsCutoffModalOpen(true)}
                className="text-xs h-9 px-3 gap-1.5 rounded-xl border-amber-500/30 bg-amber-500/5 hover:bg-amber-500/15 text-amber-700 dark:text-amber-300 font-semibold cursor-pointer"
              >
                <Clock className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" /> Cutoff: {format12Hour(cutoffTime)}
              </Button>
              <Button 
                size="sm" 
                variant="outline" 
                onClick={() => handleNavigate('notifications')}
                className="text-xs h-9 px-3 gap-1.5 rounded-xl border-border hover:bg-muted font-semibold"
              >
                <Send className="w-3.5 h-3.5 text-blue-600" /> Message Absent Parents
              </Button>
              <Button 
                size="sm" 
                variant="outline" 
                onClick={() => handleNavigate('reports')}
                className="text-xs h-9 px-3 gap-1.5 rounded-xl border-border hover:bg-muted font-semibold"
              >
                <BarChart3 className="w-3.5 h-3.5 text-emerald-600" /> Attendance Report
              </Button>
              <Button 
                size="sm" 
                variant="outline" 
                onClick={() => handleNavigate('timetable')}
                className="text-xs h-9 px-3 gap-1.5 rounded-xl border-border hover:bg-muted font-semibold"
              >
                <CalendarDays className="w-3.5 h-3.5 text-indigo-600" /> Timetable
              </Button>
              <Button 
                size="sm" 
                variant="outline" 
                onClick={() => handleNavigate('gatepass')}
                className="text-xs h-9 px-3 gap-1.5 rounded-xl border-border hover:bg-muted font-semibold"
              >
                <QrCode className="w-3.5 h-3.5 text-purple-600" /> Gate Passes ({gatePassStats.active})
              </Button>
              <Button
                asChild
                size="sm"
                variant="outline"
                className="text-xs h-9 px-3 gap-1.5 rounded-xl border-border hover:bg-muted font-semibold"
              >
                <Link to="/enrollment-monitor">
                  <ScanFace className="w-3.5 h-3.5 text-sky-600" /> Enrollment Monitor
                </Link>
              </Button>
            </div>

          </div>
        </CardContent>
      </Card>

      {/* 3. The 4 Big Friendly Attendance Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        <SimpleStatCard 
          label="Total Enrolled" 
          value={overallStats.totalRegistered} 
          icon={Users} 
          color="text-blue-600 dark:text-blue-400" 
          bgColor="bg-blue-500/10" 
          helper={`${overallStats.teacherTotal} Teachers registered`}
          onClick={() => {
            setStatusFilter('all');
            const el = document.getElementById('student-directory-section');
            el?.scrollIntoView({ behavior: 'smooth' });
          }}
        />
        <SimpleStatCard 
          label="In School Today" 
          value={overallStats.presentToday} 
          icon={CheckCircle2} 
          color="text-emerald-600 dark:text-emerald-400" 
          bgColor="bg-emerald-500/10" 
          helper="Arrived on time"
          onClick={() => {
            setStatusFilter('present');
            const el = document.getElementById('student-directory-section');
            el?.scrollIntoView({ behavior: 'smooth' });
          }}
        />
        <SimpleStatCard 
          label="Came Late" 
          value={overallStats.lateToday} 
          icon={Clock} 
          color="text-amber-600 dark:text-amber-400" 
          bgColor="bg-amber-500/10" 
          helper={`After ${format12Hour(cutoffTime)}`}
          onClick={() => {
            setStatusFilter('late');
            const el = document.getElementById('student-directory-section');
            el?.scrollIntoView({ behavior: 'smooth' });
          }}
        />
        <SimpleStatCard 
          label="Absent Today" 
          value={overallStats.absentToday} 
          icon={UserX} 
          color="text-rose-600 dark:text-rose-400" 
          bgColor="bg-rose-500/10" 
          helper="Not checked in"
          onClick={() => {
            setStatusFilter('absent');
            const el = document.getElementById('student-directory-section');
            el?.scrollIntoView({ behavior: 'smooth' });
          }}
        />
      </div>

      <AIInsightsCard />

      {/* 4. Class Attendance Overview & Real-Time Check-in Feed */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        
        {/* Class Attendance Overview */}
        <Card className="border border-border/80 shadow-xs">
          <CardHeader className="p-4 pb-2 flex flex-row items-center justify-between space-y-0">
            <div>
              <CardTitle className="text-sm sm:text-base font-bold flex items-center gap-2 text-foreground">
                <FolderKanban className="w-4 h-4 text-blue-600" />
                Attendance by Class
              </CardTitle>
              <CardDescription className="text-xs">Turnout percentage for each grade today</CardDescription>
            </div>
            <Button 
              variant="ghost" 
              size="sm" 
              onClick={() => handleNavigate('sections')}
              className="text-xs text-primary h-7 px-2 hover:bg-muted font-semibold"
            >
              All Classes <ArrowRight className="w-3 h-3 ml-1" />
            </Button>
          </CardHeader>
          <CardContent className="p-4 pt-2 space-y-2.5">
            {classBreakdowns.slice(0, 8).map((item) => (
              <div 
                key={item.key} 
                onClick={() => handleNavigate('sections')}
                className="cursor-pointer group flex items-center justify-between gap-3 text-xs p-2 rounded-xl hover:bg-muted/60 transition-colors border border-transparent hover:border-border/60"
              >
                <div className="flex items-center gap-2 min-w-[90px]">
                  <span className="font-bold text-foreground group-hover:text-primary transition-colors">
                    {item.label}
                  </span>
                </div>
                <div className="flex-1 max-w-[150px]">
                  <div className="h-2.5 w-full rounded-full bg-muted overflow-hidden">
                    <div 
                      className={cn(
                        "h-full rounded-full transition-all duration-500",
                        item.rate >= 80 ? "bg-emerald-500" : item.rate >= 60 ? "bg-amber-500" : "bg-rose-500"
                      )}
                      style={{ width: `${item.rate}%` }}
                    />
                  </div>
                </div>
                <div className="text-right tabular-nums min-w-[80px]">
                  <span className="font-bold text-foreground">{item.present + item.late}</span>
                  <span className="text-muted-foreground text-[11px]"> of {item.total}</span>
                  <span className={cn(
                    "ml-1.5 font-bold text-[11px]",
                    item.rate >= 80 ? "text-emerald-600 dark:text-emerald-400" : item.rate >= 60 ? "text-amber-600 dark:text-amber-400" : "text-rose-600 dark:text-rose-400"
                  )}>
                    ({item.rate}%)
                  </span>
                </div>
              </div>
            ))}
          </CardContent>
        </Card>

        {/* Real-time Live Gate & Camera Feed */}
        <Card className="overflow-hidden border border-border/80 shadow-xs flex flex-col">
          <CardHeader className="pb-2 px-4 pt-4 flex flex-row items-center justify-between">
            <div>
              <CardTitle className="text-sm sm:text-base font-bold flex items-center gap-2">
                <span className="relative flex h-2.5 w-2.5">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
                  <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-emerald-500" />
                </span>
                Live Student Check-ins
              </CardTitle>
              <CardDescription className="text-xs">Students recognized at the gate & cameras</CardDescription>
            </div>
            <Button 
              variant="ghost" 
              size="sm" 
              onClick={() => handleNavigate('students')}
              className="text-xs text-primary h-7 px-2 font-semibold"
            >
              All Students <ArrowRight className="w-3 h-3 ml-1" />
            </Button>
          </CardHeader>
          <CardContent className="p-0 flex-1">
            <ScrollArea className="h-[310px]">
              <AnimatePresence initial={false}>
                {liveEntries.length === 0 ? (
                  <div className="p-8 text-center text-muted-foreground">
                    <Clock className="w-8 h-8 mx-auto mb-2 opacity-40 text-muted-foreground" />
                    <p className="text-xs font-semibold">No attendance scans recorded yet today</p>
                    <p className="text-[11px] text-muted-foreground mt-0.5">Scans will show up here automatically when students arrive</p>
                  </div>
                ) : (
                  <div className="divide-y divide-border">
                    {liveEntries.map((entry, i) => (
                      <motion.div
                        key={entry.id}
                        initial={i === 0 ? { opacity: 0, x: -8 } : false}
                        animate={{ opacity: 1, x: 0 }}
                        transition={{ duration: 0.18 }}
                        className="flex items-center gap-3 px-4 py-2 hover:bg-muted/50 transition-colors"
                      >
                        <Avatar className="h-8 w-8 flex-shrink-0 border border-border">
                          <AvatarImage src={entry.imageUrl?.startsWith('data:') ? entry.imageUrl : ''} />
                          <AvatarFallback className="text-xs font-bold bg-muted">
                            {entry.name.charAt(0)}
                          </AvatarFallback>
                        </Avatar>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <p className="text-xs font-bold text-foreground truncate">{entry.name}</p>
                            {entry.studentId ? (
                              <span className="text-[10px] font-mono font-bold px-1.5 py-0.2 rounded bg-blue-500/10 text-blue-600 dark:text-blue-400 border border-blue-500/20">
                                ID: {entry.studentId}
                              </span>
                            ) : null}
                            {(() => {
                              const badgeLabel = formatClassBadge(entry.category);
                              return badgeLabel ? (
                                <span className="text-[10px] font-bold px-1.5 py-0.2 rounded bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-500/20">
                                  {badgeLabel}
                                </span>
                              ) : null;
                            })()}
                          </div>
                          <p className="text-[11px] text-muted-foreground mt-0.5">
                            Checked in at {entry.time}
                          </p>
                        </div>
                        <Badge 
                          variant="outline" 
                          className={cn(
                            "text-[10px] font-bold px-2 py-0.5",
                            entry.status === 'late'
                              ? "bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/30"
                              : "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/30"
                          )}
                        >
                          {entry.status === 'late' ? 'Late' : 'On Time'}
                        </Badge>
                      </motion.div>
                    ))}
                  </div>
                )}
              </AnimatePresence>
            </ScrollArea>
          </CardContent>
        </Card>
      </div>

      {/* 5. 7-Day Attendance Trend Chart */}
      <Card className="border border-border/80 shadow-xs">
        <CardHeader className="pb-1 sm:pb-2 px-4 sm:px-6 pt-4 sm:pt-5 flex flex-row items-center justify-between">
          <div>
            <CardTitle className="text-sm sm:text-base font-bold flex items-center gap-2 text-foreground">
              <TrendingUp className="w-4 h-4 text-primary" />
              Attendance Trend (Last 7 Working Days)
            </CardTitle>
            <CardDescription className="text-xs">How many students attended school each day</CardDescription>
          </div>
          <Button 
            variant="outline" 
            size="sm" 
            onClick={() => handleNavigate('reports')}
            className="text-xs h-8 gap-1.5 font-semibold"
          >
            <BarChart3 className="w-3.5 h-3.5" /> Full Reports
          </Button>
        </CardHeader>
        <CardContent className="px-1 sm:px-4 pb-3 sm:pb-4">
          <InteractiveTrendChart data={weeklyTrend} isMobile={isMobile} />
        </CardContent>
      </Card>

      {/* 6. Student Directory (Search & Attendance List) */}
      <Card id="student-directory-section" className="overflow-hidden border border-border/80 shadow-xs scroll-mt-20">
        <CardHeader className="pb-3 px-4 pt-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
          <div>
            <CardTitle className="text-sm sm:text-base font-bold flex items-center gap-2">
              <Users className="w-4 h-4 text-primary" />
              Student Attendance List ({filteredStudents.length})
            </CardTitle>
            <CardDescription className="text-xs">Search for any student and view today's check-in status</CardDescription>
          </div>
          
          <div className="relative w-full sm:w-72">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
            <input
              type="text"
              placeholder="Search by student name or roll number..."
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              className="w-full text-xs bg-muted/40 rounded-xl pl-9 pr-3 py-2 outline-none focus:ring-1 focus:ring-primary/40 border border-border transition-all"
            />
          </div>
        </CardHeader>

        {/* Filter Tabs */}
        <div className="px-4 pb-3 flex gap-2 overflow-x-auto no-scrollbar border-b border-border/50">
          {statusFilterOptions.map(opt => (
            <button
              key={opt.key}
              onClick={() => setStatusFilter(opt.key)}
              className={cn(
                "flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold transition-colors shrink-0",
                statusFilter === opt.key
                  ? "bg-primary text-primary-foreground shadow-xs"
                  : "bg-muted/70 text-muted-foreground hover:bg-muted hover:text-foreground"
              )}
            >
              {opt.label} <span className="tabular-nums opacity-85 font-mono">({opt.count})</span>
            </button>
          ))}
        </div>

        <CardContent className="p-0">
          <ScrollArea className="h-[360px]">
            <div className="divide-y divide-border">
              {filteredStudents.length === 0 ? (
                <div className="p-8 text-center text-muted-foreground text-xs">
                  No students found matching your search or filter
                </div>
              ) : (
                displayedStudents.map((student, i) => (
                  <div 
                    key={i} 
                    onClick={() => setSelectedStudentForDetail(student)}
                    className="cursor-pointer flex items-center gap-3 px-4 py-2.5 hover:bg-muted/50 transition-colors group"
                  >
                    <Avatar className="h-9 w-9 flex-shrink-0 border border-border">
                      <AvatarImage src={student.image_url} />
                      <AvatarFallback className="text-xs font-bold bg-muted">
                        {student.name.charAt(0)}
                      </AvatarFallback>
                    </Avatar>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <p className="text-xs sm:text-sm font-semibold truncate group-hover:text-primary transition-colors text-foreground">
                          {student.name}
                        </p>
                        <Badge variant="outline" className="text-[10px] font-semibold px-1.5 py-0 h-4">
                          {student.category}
                        </Badge>
                      </div>
                      <p className="text-[11px] text-muted-foreground">Roll / ID: {student.employee_id || 'N/A'}</p>
                    </div>
                    <div className="flex flex-col items-end gap-0.5 shrink-0">
                      <StatusDot status={student.status} showLabel />
                      {student.time && (
                        <span className="text-[11px] text-muted-foreground tabular-nums font-mono">{student.time}</span>
                      )}
                    </div>
                    <ChevronRight className="w-4 h-4 text-muted-foreground opacity-40 group-hover:opacity-100 transition-opacity ml-1" />
                  </div>
                ))
              )}
              {filteredStudents.length > studentDisplayLimit && (
                <div className="p-3 text-center border-t border-border/60">
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-xs text-primary hover:text-primary/80 h-8 font-semibold"
                    onClick={() => setStudentDisplayLimit(prev => prev + 40)}
                  >
                    Show more ({filteredStudents.length - studentDisplayLimit} remaining)
                  </Button>
                </div>
              )}
            </div>
          </ScrollArea>
        </CardContent>
      </Card>

      {/* 7. Student Detail Modal */}
      <Dialog open={!!selectedStudentForDetail} onOpenChange={(open) => !open && setSelectedStudentForDetail(null)}>
        <DialogContent className="sm:max-w-md">
          {selectedStudentForDetail && (
            <>
              <DialogHeader>
                <div className="flex items-center gap-3">
                  <Avatar className="h-12 w-12 border border-border">
                    <AvatarImage src={selectedStudentForDetail.image_url} />
                    <AvatarFallback className="text-base font-bold bg-muted">
                      {selectedStudentForDetail.name.charAt(0)}
                    </AvatarFallback>
                  </Avatar>
                  <div>
                    <DialogTitle className="text-base font-bold">{selectedStudentForDetail.name}</DialogTitle>
                    <DialogDescription className="text-xs">
                      {getCategoryLabel(selectedStudentForDetail.category)} • Roll Number: {selectedStudentForDetail.employee_id}
                    </DialogDescription>
                  </div>
                </div>
              </DialogHeader>

              <div className="space-y-3 py-2 text-xs">
                <div className="grid grid-cols-2 gap-2">
                  <div className="p-3 rounded-xl border bg-card">
                    <span className="text-[10px] text-muted-foreground block font-medium">Today's Status</span>
                    <div className="mt-1 flex items-center gap-1.5">
                      <StatusDot status={selectedStudentForDetail.status} showLabel />
                    </div>
                  </div>
                  <div className="p-3 rounded-xl border bg-card">
                    <span className="text-[10px] text-muted-foreground block font-medium">Arrival Time</span>
                    <span className="font-bold text-foreground mt-1 block">
                      {selectedStudentForDetail.time || 'Not Punched Today'}
                    </span>
                  </div>
                </div>

                <div className="p-3 rounded-xl border bg-card space-y-1.5">
                  <span className="text-[10px] font-bold text-muted-foreground uppercase tracking-wider block">
                    Student Details
                  </span>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Class & Section:</span>
                    <span className="font-semibold text-right">{normalizeCategory(selectedStudentForDetail.category) || selectedStudentForDetail.category}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Roll / ID:</span>
                    <span className="font-semibold text-right">{selectedStudentForDetail.employee_id}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Face Verification:</span>
                    <span className="font-semibold text-emerald-600 dark:text-emerald-400">Photo Enrolled</span>
                  </div>
                </div>
              </div>

              <DialogFooter className="flex-row gap-2 sm:justify-between">
                <Button 
                  variant="outline" 
                  size="sm" 
                  onClick={() => {
                    setSelectedStudentForDetail(null);
                    handleNavigate('students');
                  }}
                  className="flex-1 text-xs gap-1.5 font-semibold"
                >
                  <Eye className="w-3.5 h-3.5" /> Full Profile
                </Button>
                <Button 
                  size="sm" 
                  onClick={() => {
                    setSelectedStudentForDetail(null);
                    handleNavigate('notifications');
                  }}
                  className="flex-1 text-xs gap-1.5 font-semibold"
                >
                  <Bell className="w-3.5 h-3.5" /> Notify Parent
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>

      {/* Cutoff Time Real-Time Adjustment Dialog */}
      <Dialog open={isCutoffModalOpen} onOpenChange={setIsCutoffModalOpen}>
        <DialogContent className="sm:max-w-[480px] p-6 rounded-3xl">
          <DialogHeader>
            <div className="flex items-center gap-2">
              <div className="w-9 h-9 rounded-2xl bg-amber-500/10 text-amber-600 dark:text-amber-400 flex items-center justify-center font-bold">
                <Clock className="w-5 h-5" />
              </div>
              <div>
                <DialogTitle className="text-lg font-black tracking-tight">
                  Attendance Cutoff Time
                </DialogTitle>
                <DialogDescription className="text-xs text-muted-foreground mt-0.5">
                  Arrivals after this cutoff time are automatically marked as Late across the whole school.
                </DialogDescription>
              </div>
            </div>
          </DialogHeader>

          <div className="space-y-4 py-2">
            {/* Live Indicator Banner */}
            <div className="rounded-2xl border border-amber-500/30 bg-amber-500/5 p-3.5 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="relative flex h-2.5 w-2.5">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75" />
                  <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-amber-500" />
                </span>
                <span className="text-xs font-semibold text-foreground">Active School Cutoff:</span>
              </div>
              <Badge variant="outline" className="text-sm font-mono font-bold px-3 py-1 border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300">
                {format12Hour(cutoffTime)}
              </Badge>
            </div>

            {/* Quick 1-Click Presets */}
            <div>
              <label className="text-xs font-bold text-muted-foreground uppercase tracking-wider block mb-2">
                1-Click Presets
              </label>
              <div className="grid grid-cols-3 gap-2">
                {[
                  { time: '07:45', label: '7:45 AM' },
                  { time: '08:00', label: '8:00 AM (Default)' },
                  { time: '08:15', label: '8:15 AM' },
                  { time: '08:30', label: '8:30 AM' },
                  { time: '08:45', label: '8:45 AM' },
                  { time: '09:00', label: '9:00 AM' },
                ].map(preset => {
                  const isCurrent = cutoffTime === preset.time;
                  return (
                    <button
                      key={preset.time}
                      type="button"
                      disabled={isUpdatingCutoff}
                      onClick={() => handleSetCutoff(preset.time)}
                      className={cn(
                        "flex flex-col items-center justify-center p-2.5 rounded-xl border text-xs font-semibold transition-all cursor-pointer",
                        isCurrent 
                          ? "bg-amber-500 text-slate-950 font-bold border-amber-500 shadow-md shadow-amber-500/20" 
                          : "bg-card border-border/80 text-foreground hover:bg-muted/80 hover:border-amber-500/30"
                      )}
                    >
                      <span>{preset.label}</span>
                      {preset.time === '08:00' && !isCurrent && (
                        <span className="text-[9px] text-muted-foreground font-normal">Default</span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Custom Time Selector */}
            <div className="pt-2 border-t border-border/60">
              <label className="text-xs font-bold text-muted-foreground uppercase tracking-wider block mb-2">
                Or Custom Cutoff Time
              </label>
              <div className="flex items-center gap-2">
                <input
                  type="time"
                  value={customCutoffInput}
                  onChange={(e) => setCustomCutoffInput(e.target.value)}
                  className="flex-1 h-10 px-3 rounded-xl border border-input bg-background font-mono text-sm focus:outline-none focus:ring-2 focus:ring-amber-500/50"
                />
                <Button
                  onClick={() => handleSetCutoff(customCutoffInput)}
                  disabled={isUpdatingCutoff || customCutoffInput === cutoffTime}
                  className="h-10 px-4 rounded-xl bg-amber-600 hover:bg-amber-700 text-white font-bold text-xs"
                >
                  {isUpdatingCutoff ? 'Updating...' : 'Set Cutoff'}
                </Button>
              </div>
              <p className="text-[11px] text-muted-foreground mt-2">
                ⚡ Changes apply <strong>instantly</strong> across all face scanners, tablets, QR kiosks, and dashboards in the school without refreshing.
              </p>
            </div>
          </div>

          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setIsCutoffModalOpen(false)}
              className="rounded-xl text-xs h-9"
            >
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
};

// Friendly Stat Card for normal users
const SimpleStatCard: React.FC<{
  label: string;
  value: number;
  icon: React.ElementType;
  color: string;
  bgColor: string;
  helper?: string;
  onClick?: () => void;
}> = ({ label, value, icon: Icon, color, bgColor, helper, onClick }) => (
  <motion.div
    initial={{ opacity: 0.90, y: 8 }}
    animate={{ opacity: 1, y: 0 }}
    transition={{ type: 'spring', stiffness: 400, damping: 30, mass: 0.8 }}
    style={{ transform: 'translateZ(0)', willChange: 'transform, opacity' }}
    onClick={onClick}
    className={cn(
      "relative overflow-hidden rounded-2xl border border-border/80 bg-card p-4 sm:p-5 transition-all duration-200",
      onClick && "cursor-pointer hover:shadow-md hover:border-primary/40 active:scale-[0.99] group"
    )}
  >
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0 flex-1">
        <p className="text-xs font-semibold text-muted-foreground truncate">{label}</p>
        <div className="flex items-baseline gap-2 mt-1.5 flex-wrap">
          <span className="text-2xl sm:text-3xl font-extrabold tabular-nums tracking-tight text-foreground font-mono">
            {value}
          </span>
          {helper && (
            <span className={cn("text-[11px] font-semibold px-2 py-0.5 rounded-md bg-muted/60 whitespace-nowrap", color)}>
              {helper}
            </span>
          )}
        </div>
      </div>
      <div className={cn("rounded-xl p-2.5 shrink-0 shadow-xs", bgColor)}>
        <Icon className={cn("w-5 h-5", color)} />
      </div>
    </div>
  </motion.div>
);

// Clear, Friendly Status dot with human label
const StatusDot: React.FC<{ status: string; showLabel?: boolean }> = ({ status, showLabel }) => {
  const config = {
    present: { color: 'bg-emerald-500', label: 'Present', textColor: 'text-emerald-600 dark:text-emerald-400' },
    late: { color: 'bg-amber-500', label: 'Late', textColor: 'text-amber-600 dark:text-amber-400' },
    absent: { color: 'bg-rose-500', label: 'Absent', textColor: 'text-rose-600 dark:text-rose-400' },
  }[status] || { color: 'bg-muted-foreground', label: status, textColor: 'text-muted-foreground' };

  return (
    <div className="flex items-center gap-1.5">
      <span className={cn("w-2 h-2 rounded-full", config.color)} />
      {showLabel && <span className={cn("text-xs font-bold", config.textColor)}>{config.label}</span>}
    </div>
  );
};

export default PrincipalDashboard;
