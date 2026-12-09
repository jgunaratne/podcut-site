/** Feed durations ("6392", "45:10", "1:45:18") → Apple-style "1 hr 47 min" / "45 min". */
export function formatDuration(value) {
  if (value == null || value === '') return '';
  const parts = String(value).trim().split(':').map(Number);
  if (parts.some(Number.isNaN)) return String(value);
  const seconds = parts.reduce((acc, n) => acc * 60 + n, 0);
  if (!seconds) return '';
  const totalMin = Math.max(1, Math.round(seconds / 60));
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (!h) return `${m} min`;
  return m ? `${h} hr ${m} min` : `${h} hr`;
}
