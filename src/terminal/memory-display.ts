/**
 * How both dashboards read the host's memory. No Node imports: the web console
 * bundles this file too.
 */
export type MeterTone = 'normal' | 'warning' | 'critical';

export interface MemoryMetrics {
  memoryTotal: number;
  memoryNonFree: number;
  memoryUsed?: number;
  memoryCached?: number;
  memoryPressureLevel?: number;
}

export interface MemoryDisplay {
  used: number;
  total: number;
  percent: number | null;
  /** File cache, not part of `used`; missing when `used` is only the non-free figure. */
  cached?: number;
  tone: MeterTone;
}

/** Yellow from 70%, red from 90%. */
export function percentTone(percent: number | null): MeterTone {
  return percent !== null && percent >= 90 ? 'critical' : percent !== null && percent >= 70 ? 'warning' : 'normal';
}

/** Colour follows the system's pressure level; without one, the percentage thresholds. */
export function memoryDisplay(m: MemoryMetrics): MemoryDisplay {
  const measured = m.memoryUsed !== undefined && m.memoryCached !== undefined;
  const used = measured ? m.memoryUsed! : m.memoryNonFree;
  const percent = m.memoryTotal > 0 ? (used / m.memoryTotal) * 100 : null;
  const level = m.memoryPressureLevel;
  const tone = level === 4 ? 'critical' : level === 2 ? 'warning' : level === 1 ? 'normal' : percentTone(percent);
  return { used, total: m.memoryTotal, percent, ...(measured ? { cached: m.memoryCached! } : {}), tone };
}
