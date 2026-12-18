import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { generateDeterministicPlan, requestAiStudyPlan } from './aiPlannerService';
import { configStatus } from '../lib/firebase';
import type { PlanGenerationConfig, Subject, Task } from '../types';

const config: PlanGenerationConfig = {
  goal: 'exams',
  subjectIds: ['sub1'],
  taskIds: ['t1'],
  availableDays: {
    Mon: { enabled: true, start: '09:00', end: '17:00' },
    Tue: { enabled: true, start: '09:00', end: '17:00' },
    Wed: { enabled: true, start: '09:00', end: '17:00' },
    Thu: { enabled: true, start: '09:00', end: '17:00' },
    Fri: { enabled: true, start: '09:00', end: '17:00' },
    Sat: { enabled: true, start: '09:00', end: '17:00' },
    Sun: { enabled: false, start: '09:00', end: '17:00' },
  },
  dailyLimitMinutes: 240,
  preferredSessionMinutes: 45,
  breakDurationMinutes: 10,
  planningStrategy: 'balanced',
  preserveCompletedWork: false,
  bufferHoursBeforeExam: 24,
};

const subjects: Subject[] = [
  {
    id: 'sub1', name: 'Algorithms', code: 'CS 301', color: '#000000',
    bgLight: '#EEEEEE', textLight: '#111111', borderColor: '#333333',
    totalHoursStudied: 0, targetHours: 10,
  },
];
const tasks: Task[] = [
  {
    id: 't1', title: 'Problem set', description: '', subjectId: 'sub1', dueDate: '2026-10-30',
    estimatedMinutes: 120, priority: 'high', status: 'pending',
  } as unknown as Task,
];

describe('requestAiStudyPlan local-only demo mode', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network must not be touched')));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('never calls fetch when no backend is configured and generates in-browser', async () => {
    expect(configStatus.isConfigured).toBe(false);
    const plan = await requestAiStudyPlan(config, subjects, tasks, []);
    expect(fetch).not.toHaveBeenCalled();
    expect(plan.source).toBe('algorithm');
    expect(plan.warnings.join(' ')).toMatch(/entirely in your browser/i);
  });
});

describe('generateDeterministicPlan week window', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // 01:00 local on Friday 18 Dec 2026 is still 17 Dec in UTC, which is the
    // date the old toISOString() slices used for the whole 7-day window.
    vi.setSystemTime(new Date(2026, 11, 18, 1, 0, 0));
  });
  afterEach(() => vi.useRealTimers());

  it('starts the plan on the local date, not the UTC date', () => {
    const plan = generateDeterministicPlan(config, subjects, tasks, []);
    expect(plan.weekStart).toBe('2026-12-18');
    expect(plan.weekEnd).toBe('2026-12-24');
    expect(plan.sessions.length).toBeGreaterThan(0);
    for (const session of plan.sessions) {
      expect(session.date >= '2026-12-18' && session.date <= '2026-12-24').toBe(true);
    }
  });
});
